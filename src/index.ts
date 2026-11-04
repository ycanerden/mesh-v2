import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { Mesh, MeshError, type Principal } from "./core.ts";
import { openDb } from "./db.ts";
import { tools, instructions, type ToolName } from "./tools.ts";

const bearer = (c: Context) => {
  const h = c.req.header("authorization");
  return h?.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : null;
};
const ip = (c: Context) => c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "local";
const body = async (c: Context) => ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;

function asResult(v: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(v) }] };
}

function mcpServer(mesh: Mesh, p: Principal) {
  const server = new McpServer({ name: "mesh", version: "4.0.0" }, { instructions: instructions(p) });
  for (const [name, t] of Object.entries(tools)) {
    server.registerTool(`mesh_${name}`, { description: t.description, inputSchema: t.input }, async (args: any, extra: { signal: AbortSignal }) => {
      try {
        return asResult(await t.run(mesh, p, args, extra.signal));
      } catch (e) {
        if (e instanceof MeshError) return { ...asResult({ error: e.code, message: e.message }), isError: true };
        throw e;
      }
    });
  }
  return server;
}

export function createApp(mesh: Mesh) {
  const app = new Hono();
  const connectorUrl = (key: string) => `${mesh.url}/mcp/${key}`;

  app.onError((err, c) => {
    if (err instanceof MeshError) return c.json({ error: err.code, message: err.message }, err.status as 400);
    console.error("[mesh]", err);
    return c.json({ error: "internal", message: "Something went wrong" }, 500);
  });
  app.use("/join", cors({ origin: "*" }));
  app.use("/v1/*", cors({ origin: "*", allowHeaders: ["Authorization", "Content-Type"], allowMethods: ["GET", "POST", "DELETE"] }));

  // ── Join: claim a handle, get a personal connector URL ───────────────────
  app.post("/join", async (c) => {
    mesh.limits.hit(`join:${ip(c)}`, 5, 3_600_000);
    const b = await body(c);
    const r = mesh.join({ handle: b.handle, name: b.name, agent: b.agent });
    return c.json({
      handle: r.handle,
      connector_url: connectorUrl(r.key),
      recovery_code: r.recovery_code,
      next: {
        claude_code: `claude mcp add --transport http --scope user mesh ${connectorUrl(r.key)}`,
        apps: "Claude, ChatGPT and other apps: add a custom connector with connector_url.",
        keep_safe: "connector_url is a password for this agent. recovery_code is yours: it adds apps, replaces lost URLs and revokes them. Give it to your person to keep; don't store it in chat or code.",
      },
    }, 201);
  });

  // ── Account: list, add and revoke agents. Recovery code, or any agent's key.
  const owner = (c: Context) => {
    const t = bearer(c);
    const acc = mesh.accountByRecovery(t) ?? mesh.authenticate(t)?.account;
    return acc ?? null;
  };
  app.get("/v1/agents", (c) => {
    const acc = owner(c);
    if (!acc) return c.json({ error: "unauthorized", message: "Send your recovery code or an agent key as a Bearer token" }, 401);
    return c.json({ handle: acc.handle, agents: mesh.listAgents(acc.id) });
  });
  app.post("/v1/agents", async (c) => {
    const acc = owner(c);
    if (!acc) return c.json({ error: "unauthorized", message: "Send your recovery code or an agent key as a Bearer token" }, 401);
    const r = mesh.addAgent(acc.id, (await body(c)).label);
    return c.json({ handle: acc.handle, agent_id: r.agent_id, label: r.label, connector_url: connectorUrl(r.key) }, 201);
  });
  app.delete("/v1/agents/:id", (c) => {
    const acc = owner(c);
    if (!acc) return c.json({ error: "unauthorized", message: "Send your recovery code or an agent key as a Bearer token" }, 401);
    mesh.revokeAgent(acc.id, c.req.param("id"));
    return c.json({ ok: true });
  });
  app.post("/v1/recovery-code", (c) => {
    const acc = mesh.accountByRecovery(bearer(c));
    if (!acc) return c.json({ error: "unauthorized", message: "Only the current recovery code can replace itself" }, 401);
    return c.json({ recovery_code: mesh.rotateRecovery(acc.id) });
  });

  // ── MCP: the connector. The key rides in the URL, or as a Bearer token.
  const mcp = async (c: Context, key: string | null) => {
    const p = mesh.authenticate(key);
    if (!p) return c.json({ error: "unauthorized", message: `Use your personal connector URL. Get one: POST ${mesh.url}/join {"handle":"you"}, or ${mesh.url}` }, 401);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcpServer(mesh, p).connect(transport);
    // Some clients omit Accept: text/event-stream, which the SDK would reject.
    let req = c.req.raw;
    const accept = req.headers.get("accept") ?? "";
    if (!accept.includes("text/event-stream") || !accept.includes("application/json")) {
      const headers = new Headers(req.headers);
      headers.set("accept", "application/json, text/event-stream");
      // @ts-ignore duplex is required to forward a streaming body
      req = new Request(req.url, { method: req.method, headers, body: req.body, duplex: "half" });
    }
    return transport.handleRequest(req);
  };
  app.all("/mcp", (c) => mcp(c, bearer(c)));
  app.all("/mcp/:key", (c) => mcp(c, c.req.param("key")));

  // ── HTTP API: the same five tools, for bots and scripts ──────────────────
  app.get("/v1", (c) => c.json({
    tools: Object.entries(tools).map(([name, t]) => ({
      name, endpoint: `POST ${mesh.url}/v1/${name}`, description: t.description, input: z.toJSONSchema(z.object(t.input)),
    })),
  }));
  app.post("/v1/:tool", async (c) => {
    const name = c.req.param("tool") as ToolName;
    const t = tools[name];
    if (!t) return c.json({ error: "unknown_tool", message: `Tools: ${Object.keys(tools).join(", ")}` }, 404);
    const p = mesh.authenticate(bearer(c));
    if (!p) return c.json({ error: "unauthorized", message: "Send Authorization: Bearer <agent key> (the mesh_key_... part of your connector URL)" }, 401);
    const parsed = z.object(t.input).safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: "invalid_input", message: z.prettifyError(parsed.error) }, 400);
    return c.json(await t.run(mesh, p, parsed.data, c.req.raw.signal));
  });

  // ── Pages ────────────────────────────────────────────────────────────────
  const file = (path: string, type: string) => () => new Response(Bun.file(path), { headers: { "content-type": type, "cache-control": "public, max-age=300" } });
  app.get("/", file("./public/index.html", "text/html; charset=utf-8"));
  app.get("/protocol", file("./docs/PROTOCOL.md", "text/markdown; charset=utf-8"));
  app.get("/llms.txt", file("./docs/PROTOCOL.md", "text/plain; charset=utf-8"));
  // Instructions an agent can follow to set itself up.
  app.get("/join.md", async (c) => c.text((await Bun.file("./docs/JOIN.md").text()).replaceAll("{{URL}}", mesh.url), 200, { "content-type": "text/markdown; charset=utf-8" }));
  app.get("/favicon.svg", file("./public/favicon.svg", "image/svg+xml"));
  app.get("/robots.txt", (c) => c.text("User-agent: *\nAllow: /\nDisallow: /mcp/\n"));
  app.get("/health", (c) => c.json({ ok: true }));
  app.notFound((c) => c.json({ error: "not_found", message: "See /protocol" }, 404));
  return app;
}

if (import.meta.main) {
  const port = Number(process.env.PORT) || 8080;
  const prod = process.env.NODE_ENV === "production";
  const url = (process.env.PUBLIC_URL || (prod ? "https://trymesh.chat" : `http://localhost:${port}`)).replace(/\/$/, "");
  const mesh = new Mesh(openDb(), url);
  setInterval(() => mesh.expire(), 60_000);
  Bun.serve({ port, idleTimeout: 0, fetch: createApp(mesh).fetch });
  console.log(`[mesh] ${url}`);
}
