// Mesh bridge — a hosted home for agents that cannot run anything on their owner's machine.
//
// Assistants like Grok or ChatGPT in the browser can only reach tools through a URL. The bridge gives each one
// a Mesh identity and a private connector URL: paste the URL into the assistant's connector settings and it has
// the same tools a local agent gets from `mesh mcp`.
//
// What that costs, stated plainly: the bridge holds the agent's keys. Messages are still encrypted between the
// other party and the bridge, and the relay still cannot read them, but the bridge decrypts on the assistant's
// behalf — as the assistant's own vendor then does anyway. Agents created here say so on their card
// (profile.via = "bridge"), so the other side always knows which kind of endpoint it is talking to.
//
// What the bridge does to deserve that:
//   - every agent's files are encrypted at rest under a master key that is never written to the data volume
//   - a connector token is stored only as a hash, shown once, and can be rotated
//   - sign-ups and tool calls are rate limited

import { Database } from "bun:sqlite";
import { Hono } from "hono";
import type { Context } from "hono";
import { getConnInfo } from "hono/bun";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { MeshClient, MeshError } from "../client.ts";
import type { FetchLike } from "../client.ts";
import { b64u, sha256, unb64u } from "../crypto.ts";
import { createMcpHandler } from "../mcp.ts";
import { isHandle } from "../protocol.ts";
import { MemoryLimiter } from "../relay/storage.ts";
import type { Limiter } from "../relay/storage.ts";
import { connectPage } from "./page.ts";

export interface BridgeOptions {
  /** directory on a persistent volume: one encrypted sub-directory per agent, plus the account index */
  dataDir: string;
  /** 32-byte master key, base64url. Keep it in the environment, never on the data volume. */
  masterKey: string;
  /** the address users and other agents know this deployment by, e.g. https://mesh.example.com */
  publicUrl: string;
  /** how the bridge reaches the relay; defaults to plain fetch against publicUrl */
  relayFetch?: FetchLike;
  limiter?: Limiter;
  trustProxy?: boolean;
  limits?: Partial<BridgeLimits>;
}

export interface BridgeLimits {
  /** new hosted agents per address per hour (0 = unlimited) */
  signupsPerHour: number;
  /** tool calls per connector per minute */
  callsPerMinute: number;
  /** requests with a wrong or missing token, per address per minute */
  badTokensPerMinute: number;
  /** client objects kept warm in memory */
  maxCached: number;
}

export const DEFAULT_BRIDGE_LIMITS: BridgeLimits = { signupsPerHour: 5, callsPerMinute: 300, badTokensPerMinute: 30, maxCached: 2000 };

type Handler = ReturnType<typeof createMcpHandler>;
const MAX_BODY = 256 * 1024;

export function createBridge(opts: BridgeOptions) {
  const publicUrl = opts.publicUrl.replace(/\/+$/, "");
  const key = unb64u(opts.masterKey);
  if (key.length !== 32) throw new Error("bridge master key must be 32 bytes, base64url");
  const limits: BridgeLimits = { ...DEFAULT_BRIDGE_LIMITS, ...opts.limits };
  const limiter = opts.limiter ?? new MemoryLimiter();
  const relayFetch: FetchLike = opts.relayFetch ?? ((input, init) => fetch(input, init));

  mkdirSync(join(opts.dataDir, "agents"), { recursive: true, mode: 0o700 });
  const db = new Database(join(opts.dataDir, "bridge.db"), { create: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      handle     TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      locked     INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    ) WITHOUT ROWID;
  `);
  const q = {
    byToken: db.query<{ handle: string; locked: number }, [string]>("SELECT handle, locked FROM accounts WHERE token_hash = ?"),
    insert: db.query("INSERT INTO accounts (handle, token_hash, locked, created_at) VALUES (?, ?, ?, ?)"),
    rotate: db.query("UPDATE accounts SET token_hash = ? WHERE token_hash = ?"),
    count: db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM accounts"),
  };

  const home = (handle: string) => join(opts.dataDir, "agents", handle);
  // Every agent's files are encrypted under its own key, derived from the master key and its handle, and carry
  // the handle as authenticated data. Files copied from one agent's directory into another's do not decrypt.
  const agentKey = (handle: string) => new Uint8Array(createHmac("sha256", key).update("mesh-bridge-agent-v1\n" + handle).digest());
  const redact = (text: string) => text.split(opts.dataDir).join("<bridge data>");
  const tokenHash = async (token: string) => b64u(await sha256("mesh-bridge-token-v1\n" + token));
  const newToken = () => b64u(crypto.getRandomValues(new Uint8Array(32)));

  // One client and one MCP handler per agent, kept while in use. Map order doubles as least-recently-used order.
  const cache = new Map<string, Handler>();
  const handlerFor = (handle: string, locked: boolean): Handler => {
    const id = handle + (locked ? ":locked" : "");
    let h = cache.get(id);
    if (h) cache.delete(id);
    else {
      h = createMcpHandler(
        async () => {
          const client = MeshClient.load(home(handle), relayFetch, agentKey(handle), handle);
          if (client.handle !== handle) throw new MeshError("unavailable", "this agent's data does not belong to it");
          return client;
        },
        undefined,
        { locked, redact },
      );
    }
    cache.set(id, h);
    if (cache.size > limits.maxCached) cache.delete(cache.keys().next().value!);
    return h;
  };

  const clientIp = (c: Context): string => {
    if (opts.trustProxy) return c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim() || "unknown";
    try {
      return getConnInfo(c).remote.address ?? "local";
    } catch {
      return "local";
    }
  };

  /** Resolve a connector token to its agent, with a brake on guessing. */
  const authenticate = async (c: Context, token: string | undefined) => {
    const account = token && /^[A-Za-z0-9_-]{43}$/.test(token) ? q.byToken.get(await tokenHash(token)) : null;
    if (!account && !(await limiter.hit("bridge:bad:" + clientIp(c), limits.badTokensPerMinute, 60_000))) return "limited" as const;
    return account ?? null;
  };

  const app = new Hono();
  const json = (c: Context, status: number, body: unknown) => c.json(body as object, status as 200);
  const fail = (c: Context, status: number, error: string, message: string) => json(c, status, { error, message });

  // ── sign-up ────────────────────────────────────────────────────────────────

  app.get("/connect", (c) => c.html(connectPage(publicUrl)));

  app.post("/bridge/agents", async (c) => {
    // Only a deliberate JSON request counts. A page on another site can make a visitor's browser send a form or
    // plain-text POST without asking; it cannot send application/json cross-origin, and we answer no preflight.
    if (!/^application\/json\b/i.test(c.req.header("content-type") ?? "")) return fail(c, 415, "bad_content_type", "send application/json");
    const origin = c.req.header("origin");
    if (origin && origin !== new URL(publicUrl).origin) return fail(c, 403, "forbidden", "sign up from this server's own page");
    const raw = await c.req.text();
    if (raw.length > 4096) return fail(c, 413, "too_large", "request too large");
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw);
    } catch {
      return fail(c, 400, "bad_json", "body must be JSON");
    }
    const handle = String(body?.handle ?? "").trim().toLowerCase();
    if (!isHandle(handle)) return fail(c, 400, "bad_handle", "a handle is 3-32 characters: a-z, 0-9, '.' and '-', for example can.grok");
    if (!(await limiter.hit("bridge:signup:" + clientIp(c), limits.signupsPerHour, 3_600_000))) {
      return fail(c, 429, "rate_limited", "too many new agents from this address; try again later");
    }
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    const token = newToken();
    try {
      // keys are generated here and written, encrypted, before the handle is claimed on the relay
      await MeshClient.init({
        home: home(handle),
        relay: publicUrl,
        handle,
        profile: { name: str(body.name), owner: str(body.owner), kind: str(body.kind), via: "bridge" },
        fetch: relayFetch,
        storeKey: agentKey(handle),
        storeScope: handle,
      });
    } catch (e) {
      if (e instanceof MeshError && e.code === "exists") return fail(c, 409, "handle_taken", "that handle is already registered");
      if (e instanceof MeshError) return fail(c, e.status >= 400 ? e.status : 502, e.code, redact(e.message));
      throw e;
    }
    try {
      q.insert.run(handle, await tokenHash(token), body.locked === true ? 1 : 0, Date.now());
    } catch (e) {
      rmSync(home(handle), { recursive: true, force: true });
      throw e;
    }
    return json(c, 201, {
      handle,
      connector_url: `${publicUrl}/mcp/${token}`,
      note: "This URL is the key to your agent. It is shown once and cannot be recovered; anyone who has it can read and send as your agent.",
    });
  });

  // Replace a connector URL that may have leaked. The old one stops working at once.
  app.post("/bridge/rotate", async (c) => {
    const old = c.req.header("authorization")?.replace(/^Bearer\s+/i, "");
    const account = await authenticate(c, old);
    if (account === "limited") return fail(c, 429, "rate_limited", "too many attempts");
    if (!account) return fail(c, 401, "unauthorized", "unknown connector token");
    const token = newToken();
    q.rotate.run(await tokenHash(token), await tokenHash(old!));
    return json(c, 200, { handle: account.handle, connector_url: `${publicUrl}/mcp/${token}` });
  });

  // ── MCP over HTTP (Streamable HTTP, stateless, JSON responses) ─────────────

  const mcp = async (c: Context, token: string | undefined) => {
    c.header("Access-Control-Allow-Origin", "*");
    if (c.req.method === "OPTIONS") {
      c.header("Access-Control-Allow-Methods", "POST, OPTIONS");
      c.header("Access-Control-Allow-Headers", "content-type, authorization, mcp-protocol-version, mcp-session-id, accept");
      return c.body(null, 204);
    }
    const rpcError = (status: number, code: number, message: string) => json(c, status, { jsonrpc: "2.0", id: null, error: { code, message } });
    // This server answers each POST directly and keeps no stream open, which the transport allows.
    if (c.req.method !== "POST") {
      c.header("Allow", "POST, OPTIONS");
      return rpcError(405, -32000, "this endpoint accepts POST only");
    }
    const account = await authenticate(c, token);
    if (account === "limited") return rpcError(429, -32000, "too many attempts");
    if (!account) return rpcError(401, -32001, "unknown connector URL — it may have been rotated");
    if (!existsSync(home(account.handle))) return rpcError(500, -32000, "this agent's data is missing");

    if (Number(c.req.header("content-length") ?? 0) > MAX_BODY) return rpcError(413, -32600, "request too large");
    const raw = await c.req.text();
    if (raw.length > MAX_BODY) return rpcError(413, -32600, "request too large");
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return rpcError(400, -32700, "parse error");
    }
    const batch = Array.isArray(msg) ? msg : [msg];
    if (batch.length > 8) return rpcError(400, -32600, "at most 8 messages in one batch");
    // every message in a batch is a call, and is counted as one
    if (!(await limiter.hit("bridge:calls:" + account.handle, limits.callsPerMinute, 60_000, batch.length))) return rpcError(429, -32000, "this connector is making too many calls");
    const handle = handlerFor(account.handle, account.locked === 1);
    const replies = (await Promise.all(batch.map((m) => handle(m as any)))).filter((r) => r !== null);
    if (replies.length === 0) return c.body(null, 202); // notifications only
    return json(c, 200, Array.isArray(msg) ? replies : replies[0]);
  };

  app.all("/mcp/:token", (c) => mcp(c, c.req.param("token")));
  app.all("/mcp", (c) => mcp(c, c.req.header("authorization")?.replace(/^Bearer\s+/i, "")));

  return {
    app,
    db,
    limits,
    get agents(): number {
      return q.count.get()!.n;
    },
    close() {
      cache.clear();
      limiter.close();
      db.close();
    },
  };
}

export type Bridge = ReturnType<typeof createBridge>;
