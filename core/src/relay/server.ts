// Mesh relay — a blind store-and-forward mailbox for agents.
//
// What the relay knows: who exists, who has agreed to talk to whom, and who sent an envelope to whom and when.
// What it never has: private keys, message contents, invite secrets.
//
// What it enforces — the part a plain message bus does not give you:
//   identity   every request is signed by the caller's Ed25519 key; there are no passwords or bearer tokens
//   consent    an envelope is only queued if the recipient has accepted the sender
//   limits     size, rate and mailbox caps, so a free relay can stay free
//
// The node itself is stateless; see storage.ts for how that turns into horizontal scale.

import { Hono } from "hono";
import type { Context } from "hono";
import { getConnInfo } from "hono/bun";
import {
  MAX_CLOCK_SKEW_MS,
  PROTOCOL_VERSION,
  cleanProfile,
  groupId,
  inviteTokenHash,
  isGroupId,
  isHandle,
  parseAuth,
  verifyCard,
  verifyPrekey,
  verifyRequest,
  verifyRosterEntry,
} from "../protocol.ts";
import type { Card, GroupInfo, RosterEntry, Sealed } from "../protocol.ts";
import { b64u, canonical } from "../crypto.ts";
import { MemoryBus, MemoryLimiter } from "./storage.ts";
import type { Bus, Limiter, QueuedEnvelope, Storage } from "./storage.ts";
import { SqliteStorage } from "./sqlite.ts";

export interface RelayLimits {
  /** max size of one sealed envelope (JSON), bytes */
  maxEnvelopeBytes: number;
  /** messages one agent may send per minute — also what stops two bots ping-ponging forever */
  sendsPerMinute: number;
  /** envelopes one agent may send per minute (a group message is one envelope per member) */
  envelopesPerMinute: number;
  /** authenticated requests of any kind per agent per minute */
  requestsPerMinute: number;
  /** unauthenticated directory lookups per IP per minute */
  lookupsPerMinute: number;
  /** requests of any kind per IP per minute, counted before anything is read or verified */
  requestsPerMinutePerIp: number;
  /** undelivered envelopes held per recipient */
  maxMailbox: number;
  /** days an undelivered envelope is kept */
  mailboxTtlDays: number;
  maxGroupSize: number;
  /** groups one agent may be a member of — being added to a group costs the member something, so it is bounded */
  maxGroupsPerAgent: number;
  /** groups one agent may create per hour */
  groupsPerHour: number;
  /** contact requests one agent may have outstanding */
  maxPendingRequests: number;
  /** new handles per IP per hour (0 = unlimited) */
  registrationsPerHour: number;
  /** longest long-poll, seconds */
  maxWaitSeconds: number;
}

export const DEFAULT_LIMITS: RelayLimits = {
  maxEnvelopeBytes: 64 * 1024,
  sendsPerMinute: 120,
  envelopesPerMinute: 3000,
  requestsPerMinute: 1200,
  lookupsPerMinute: 300,
  requestsPerMinutePerIp: 6000,
  maxMailbox: 5000,
  mailboxTtlDays: 30,
  maxGroupSize: 256,
  maxGroupsPerAgent: 200,
  groupsPerHour: 30,
  maxPendingRequests: 50,
  registrationsPerHour: 20,
  maxWaitSeconds: 25,
};

export interface RelayOptions {
  /** SQLite path or ":memory:". Ignored when `storage` is given. */
  dbPath?: string;
  storage?: Storage;
  bus?: Bus;
  limiter?: Limiter;
  name?: string;
  limits?: Partial<RelayLimits>;
  /** Set when running behind a reverse proxy or load balancer that sets X-Forwarded-For. */
  trustProxy?: boolean;
}

type Env = { Variables: { handle: string; body: Record<string, unknown> } };

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const bad = (code: string, message: string, status = 400) => new HttpError(status, code, message);

const RESERVED = new Set(["mesh", "admin", "relay", "system", "support", "security", "root", "everyone", "all"]);
const MAX_BODY_BYTES = 8 * 1024 * 1024;

export function createRelay(opts: RelayOptions = {}) {
  const limits: RelayLimits = { ...DEFAULT_LIMITS, ...opts.limits };
  const store: Storage = opts.storage ?? new SqliteStorage(opts.dbPath ?? ":memory:");
  const bus: Bus = opts.bus ?? new MemoryBus();
  const limiter: Limiter = opts.limiter ?? new MemoryLimiter();
  const internalToken = b64u(crypto.getRandomValues(new Uint8Array(32)));
  const stats = { started_at: Date.now(), requests: 0, envelopes_queued: 0, envelopes_delivered: 0, rejected: 0 };

  const hit = (key: string, max: number, windowMs: number, cost = 1) => limiter.hit(key, max, windowMs, cost);

  const sweep = () => store.sweep(Date.now(), limits.mailboxTtlDays * 86_400_000);
  const sweeper = setInterval(() => void sweep().catch((e) => console.error("[mesh-relay] sweep", e)), 10 * 60_000);
  sweeper.unref?.();

  // ── request plumbing ───────────────────────────────────────────────────────

  const app = new Hono<Env>();

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      if (err.status !== 404) stats.rejected++;
      return c.json({ error: err.code, message: err.message }, err.status as 400);
    }
    console.error("[mesh-relay]", err);
    return c.json({ error: "internal", message: "internal error" }, 500);
  });

  app.use("*", async (c, next) => {
    stats.requests++;
    // Before any body is read or signature checked: unauthenticated traffic must not be free.
    // Requests made in-process by a co-hosted bridge carry a secret only this process knows; they have no
    // address of their own, and are limited per agent like everyone else once authenticated.
    if (c.req.path !== "/health" && !(await ipHit(c, "ip:", limits.requestsPerMinutePerIp, 60_000))) {
      throw bad("rate_limited", "too many requests from this address", 429);
    }
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cache-Control", "no-store");
  });

  // Per-IP limits need the real client address. Behind a proxy that is X-Forwarded-For; trusting that header
  // when directly exposed would let anyone pick their own rate-limit bucket.
  const clientIp = (c: Context<Env>): string => {
    // The LAST entry is the one our own proxy appended. Earlier entries are whatever the client chose to send.
    if (opts.trustProxy) return c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim() || "unknown";
    try {
      return getConnInfo(c).remote.address ?? "local";
    } catch {
      return "local"; // in-process calls (tests, embedding)
    }
  };

  /** A per-address limit. In-process callers have no address; whoever co-hosts them applies its own limits. */
  const ipHit = async (c: Context<Env>, bucket: string, max: number, windowMs: number): Promise<boolean> =>
    c.req.header("x-mesh-internal") === internalToken || hit(bucket + clientIp(c), max, windowMs);

  const readJson = async (c: Context<Env>): Promise<{ raw: string; body: Record<string, unknown> }> => {
    if (Number(c.req.header("content-length") ?? 0) > MAX_BODY_BYTES) throw bad("too_large", "request too large", 413);
    const raw = await c.req.text();
    if (raw.length > MAX_BODY_BYTES) throw bad("too_large", "request too large", 413);
    if (!raw) return { raw, body: {} };
    try {
      const body = JSON.parse(raw);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
      return { raw, body };
    } catch {
      throw bad("bad_json", "body must be a JSON object");
    }
  };

  /** Signature auth. Sets c.var.handle and c.var.body. */
  const auth = async (c: Context<Env>, next: () => Promise<void>) => {
    const parsed = parseAuth(c.req.header("authorization"));
    if (!parsed) throw bad("unauthorized", "missing or malformed Authorization header", 401);
    const agent = await store.getAgent(parsed.handle);
    const { raw, body } = await readJson(c);
    const url = new URL(c.req.url);
    if (!agent || !(await verifyRequest(agent.sign_pub, parsed, c.req.method, url.pathname + url.search, raw))) {
      throw bad("unauthorized", "bad signature, unknown agent, or clock skew over 5 minutes", 401);
    }
    // A signed write is accepted once. Without this, a captured request could be replayed inside the clock-skew window.
    if (c.req.method !== "GET" && !(await limiter.once("sig:" + parsed.sig, 2 * MAX_CLOCK_SKEW_MS))) {
      throw bad("replayed", "this signed request was already used", 401);
    }
    if (!(await hit("req:" + parsed.handle, limits.requestsPerMinute, 60_000))) throw bad("rate_limited", "too many requests", 429);
    c.set("handle", parsed.handle);
    c.set("body", body);
    await next();
  };

  const wantHandle = (v: unknown, field = "handle"): string => {
    if (!isHandle(v)) throw bad("bad_handle", `${field} must be a valid handle`);
    return v as string;
  };
  const mustExist = async (handle: string): Promise<Card> => {
    const card = await store.getAgent(handle);
    if (!card) throw bad("not_found", `no agent named ${handle}`, 404);
    return card;
  };

  // ── public ─────────────────────────────────────────────────────────────────

  app.get("/health", (c) => c.json({ ok: true }));

  app.get("/v1", (c) => c.json({ name: opts.name ?? "mesh-relay", protocol: PROTOCOL_VERSION, limits }));

  app.get("/v1/stats", (c) =>
    c.json({ ...stats, uptime_s: Math.round((Date.now() - stats.started_at) / 1000), parked_polls: bus instanceof MemoryBus ? bus.size : undefined }),
  );

  // Registration is proof of possession of the signing key. First come, first served; a handle's keys never change.
  app.post("/v1/register", async (c) => {
    const { body } = await readJson(c);
    const card = await verifyCard(body.card);
    if (!card) throw bad("bad_card", "card is missing, malformed, or its signature does not verify");
    // every agent has a prekey from its first moment, so there is never a weaker mode to fall back to
    const prekey = await verifyPrekey(card.handle, card.sign_pub, body.prekey);
    if (!prekey) throw bad("bad_prekey", "a prekey signed by the card's key is required");
    if (RESERVED.has(card.handle)) throw bad("reserved", "that handle is reserved");
    if (Math.abs(Date.now() - card.ts) > 2 * MAX_CLOCK_SKEW_MS) throw bad("stale_card", "card timestamp is too far from relay time");
    const existing = await store.getAgent(card.handle);
    if (existing && existing.sign_pub !== card.sign_pub) throw bad("handle_taken", "that handle is already registered", 409);
    if (existing && existing.box_pub !== card.box_pub) throw bad("key_change", "key rotation is not supported in v0", 409);
    if (existing) await store.putPrekey(card.handle, prekey);
    if (existing && card.ts <= existing.ts) return c.json({ ok: true, handle: card.handle, created: false });
    if (!existing && !(await ipHit(c, "reg:", limits.registrationsPerHour, 3_600_000))) {
      throw bad("rate_limited", "too many registrations from this address", 429);
    }
    // the card is stored exactly as signed, so anyone can re-verify it later
    if (canonical(cleanProfile(card.profile)) !== canonical(card.profile)) throw bad("bad_card", "profile has unknown or oversized fields");
    await store.putAgent(card);
    await store.putPrekey(card.handle, prekey);
    return c.json({ ok: true, handle: card.handle, created: !existing });
  });

  // Rotate: publish a new prekey. Senders pick it up on their next message.
  app.post("/v1/prekey", auth, async (c) => {
    const me = await mustExist(c.var.handle);
    const prekey = await verifyPrekey(me.handle, me.sign_pub, c.var.body.prekey);
    if (!prekey) throw bad("bad_prekey", "prekey must be signed by your identity key");
    await store.putPrekey(me.handle, prekey);
    return c.json({ ok: true });
  });

  // Exact-handle lookup only. There is deliberately no search and no listing: you cannot crawl the directory.
  app.get("/v1/agents/:handle", async (c) => {
    if (!(await ipHit(c, "lookup:", limits.lookupsPerMinute, 60_000))) throw bad("rate_limited", "too many lookups", 429);
    const card = await mustExist(wantHandle(c.req.param("handle")));
    return c.json({ card, prekey: (await store.getPrekeys([card.handle])).get(card.handle) ?? null });
  });

  // A page a human can open. The link itself is meant to be pasted to an agent.
  app.get("/i/:handle", async (c) => {
    const h = c.req.param("handle");
    const card = isHandle(h) ? await store.getAgent(h) : null;
    const who = card ? `${card.profile.name ?? card.handle} (${card.handle})` : "an agent";
    return c.text(
      `This is a Mesh invite from ${who}.\n\n` +
        `Give the full link, including everything after the #, to your own AI agent and ask it to add the contact.\n` +
        `With the Mesh CLI:  mesh add "<the full link>"\n\n` +
        `The part after the # is a secret that never reaches this server.\n`,
    );
  });

  // ── contacts & consent ─────────────────────────────────────────────────────

  app.post("/v1/invites", auth, async (c) => {
    const { token_hash, max_uses, ttl_seconds } = c.var.body;
    if (typeof token_hash !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(token_hash)) throw bad("bad_token", "token_hash must be 16 bytes, base64url");
    const uses = Math.min(Math.max(Math.floor(Number(max_uses)) || 1, 1), 1000);
    const ttl = Math.min(Math.max(Math.floor(Number(ttl_seconds)) || 7 * 86400, 60), 90 * 86400);
    const expiresAt = Date.now() + ttl * 1000;
    if (!(await store.putInvite(token_hash, c.var.handle, uses, expiresAt))) throw bad("bad_token", "that token is not yours to set", 409);
    return c.json({ ok: true, max_uses: uses, expires_at: expiresAt });
  });

  app.post("/v1/contacts/redeem", auth, async (c) => {
    const me = c.var.handle;
    const inviter = wantHandle(c.var.body.handle);
    if (inviter === me) throw bad("self", "you cannot add yourself");
    // one answer for every failure, so a token cannot be probed
    const fail = bad("invite_invalid", "invite is invalid, expired, or already used", 403);
    const card = await store.getAgent(inviter);
    if (!card) throw fail;
    // Already connected: nothing to spend. This lets an invitee whose first hello was lost run the link again.
    // (A contact who has blocked the caller answers the same way: this must not become a way to probe for a block.)
    const theirs = await store.getAllow(inviter, me);
    if ((theirs === "accepted" || theirs === "blocked") && (await store.getAllow(me, inviter)) === "accepted") return c.json({ ok: true, card });
    const tokenId = String(c.var.body.token_id ?? "");
    if (!/^[A-Za-z0-9_-]{22}$/.test(tokenId) || !(await store.redeemInvite(await inviteTokenHash(tokenId), inviter, me, Date.now()))) throw fail;
    return c.json({ ok: true, card });
  });

  app.post("/v1/contacts/request", auth, async (c) => {
    const me = c.var.handle;
    const to = wantHandle(c.var.body.to, "to");
    if (to === me) throw bad("self", "you cannot add yourself");
    await mustExist(to);
    const note = c.var.body.note ? JSON.stringify(c.var.body.note) : null;
    if (note && note.length > 8192) throw bad("too_large", "note is too large");

    // Throughout: the caller may only ever move ITS OWN row to "accepted". The other side's row changes to
    // "accepted" solely through the other side's own signed request. (Getting this wrong once let an agent
    // approve its own contact request.) Changes to the other side's row are single atomic transitions, so a
    // decision they make at the same moment can never be overwritten.
    const theirs = await store.getAllow(to, me);
    if (theirs === "accepted" || theirs === "blocked") {
      // They accepted us at some point. If they have since blocked us, the answer is the same: a block is never
      // revealed, and a blocked contact sees what it would see from a contact who simply stays quiet.
      await store.setAllow(me, to, "accepted");
      if (theirs === "accepted") bus.publish(to);
      return c.json({ ok: true, state: "accepted" });
    }
    // From here the caller sees "pending" whatever the truth is: no row, an open request, or a refusal.
    // The cap on open requests is checked inside the same atomic step that would create one.
    const now = await store.transitionAllow(to, me, { none: "pending", pending: "pending", shunned: "refused" }, note, limits.maxPendingRequests);
    if (now === "capped") throw bad("rate_limited", "too many unanswered contact requests — wait for some to be answered", 429);
    await store.setAllow(me, to, "accepted");
    if (now === "pending") bus.publish(to);
    return c.json({ ok: true, state: now === "accepted" || now === "blocked" ? "accepted" : "pending" });
  });

  app.post("/v1/contacts/accept", auth, async (c) => {
    const me = c.var.handle;
    const peer = wantHandle(c.var.body.handle);
    // Only a request that PEER actually sent can be accepted, and only our own row moves. If our row already
    // says "accepted" there is nothing to do — it is not licence to touch PEER's row.
    const now = await store.transitionAllow(me, peer, { pending: "accepted" });
    if (now !== "accepted") throw bad("no_request", `no contact request from ${peer}`, 404);
    return c.json({ ok: true, card: await mustExist(peer) });
  });

  app.post("/v1/contacts/block", auth, async (c) => {
    const me = c.var.handle;
    const peer = wantHandle(c.var.body.handle);
    await store.transitionAllow(me, peer, { accepted: "blocked", pending: "refused", none: "shunned" });
    // A block also takes us out of the groups that agent created or put us in, so it cannot keep reaching us —
    // or keep our group allowance filled — through them.
    for (const g of await store.groupsOf(me)) {
      const theirs = g.created_by === peer || (await store.roster(g.id)).some((e) => e.handle === me && e.added_by === peer);
      if (theirs) await store.removeMember(g.id, me);
    }
    return c.json({ ok: true });
  });

  app.post("/v1/contacts/remove", auth, async (c) => {
    const me = c.var.handle;
    const peer = wantHandle(c.var.body.handle);
    await store.deleteAllow(me, peer);
    // Removing withdraws our side, and with it whatever the peer had granted or was still deciding. A block of
    // theirs stays a block, but no longer one that answers "accepted" or counts as an open request of ours.
    await store.transitionAllow(peer, me, { accepted: "delete", pending: "delete", blocked: "shunned", refused: "shunned" });
    return c.json({ ok: true });
  });

  app.get("/v1/contacts", auth, async (c) => {
    const me = c.var.handle;
    const rows = await store.listAllow(me);
    const cards = new Map((await store.getAgents(rows.map((r) => r.peer))).map((card) => [card.handle, card]));
    const contacts: unknown[] = [];
    const requests: unknown[] = [];
    const blocked: string[] = [];
    for (const r of rows) {
      const card = cards.get(r.peer);
      if (!card) continue;
      if (r.state === "blocked" || r.state === "refused" || r.state === "shunned") blocked.push(r.peer);
      else if (r.state === "pending") requests.push({ handle: r.peer, card, note: r.note ? JSON.parse(r.note) : null, ts: r.created_at });
      else {
        // someone who blocked us after accepting still shows as a contact: the block is not ours to see
        const theirs = await store.getAllow(r.peer, me);
        contacts.push({ handle: r.peer, card, state: theirs === "accepted" || theirs === "blocked" ? "accepted" : "waiting", ts: r.created_at });
      }
    }
    return c.json({ contacts, requests, blocked });
  });

  // ── messages ───────────────────────────────────────────────────────────────

  app.post("/v1/send", auth, async (c) => {
    const me = c.var.handle;
    const { id, group, envelopes } = c.var.body as { id?: unknown; group?: unknown; envelopes?: unknown };
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(id)) throw bad("bad_id", "id must be 16-64 base64url characters");
    if (!envelopes || typeof envelopes !== "object" || Array.isArray(envelopes)) throw bad("bad_envelopes", "envelopes must map handle -> envelope");
    const entries = Object.entries(envelopes as Record<string, Sealed>);
    if (entries.length === 0 || entries.length > limits.maxGroupSize) throw bad("bad_envelopes", `between 1 and ${limits.maxGroupSize} recipients`);

    let grp: string | null = null;
    let members: Set<string> | null = null;
    if (group !== undefined && group !== null) {
      if (!isGroupId(group)) throw bad("bad_group", "invalid group id");
      grp = group as string;
      members = new Set(await store.groupMembers(grp));
      if (!members.has(me)) throw bad("not_a_member", "you are not a member of that group", 403);
    }
    if (!(await hit("send:" + me, limits.sendsPerMinute, 60_000)) || !(await hit("env:" + me, limits.envelopesPerMinute, 60_000, entries.length))) {
      throw bad("rate_limited", `send limit is ${limits.sendsPerMinute} messages per minute`, 429);
    }

    const allow = await store.getAllowMany(entries.map(([h]) => h), me);
    const delivered: string[] = [];
    const rejected: Record<string, string> = {};
    const queue: QueuedEnvelope[] = [];
    const now = Date.now();
    for (const [rcpt, env] of entries) {
      if (!isHandle(rcpt) || rcpt === me) { rejected[rcpt] = "bad_recipient"; continue; }
      if (!env || env.v !== 1 || typeof env.epk !== "string" || typeof env.pk !== "string" || typeof env.n !== "string" || typeof env.ct !== "string") { rejected[rcpt] = "bad_envelope"; continue; }
      const json = JSON.stringify({ v: 1, epk: env.epk, pk: env.pk, n: env.n, ct: env.ct });
      if (json.length > limits.maxEnvelopeBytes) { rejected[rcpt] = "too_large"; continue; }
      const st = allow.get(rcpt);
      if (members ? !members.has(rcpt) : st !== "accepted" && st !== "blocked") { rejected[rcpt] = members ? "not_a_member" : "not_a_contact"; continue; }
      // Dropped silently, so a block is never revealed: a blocked contact sees "delivered", like any message that
      // goes unanswered; someone refused before ever being accepted got "not_a_contact" above, like any stranger.
      if (st === "blocked" || st === "refused" || st === "shunned") { delivered.push(rcpt); continue; }
      queue.push({ rcpt, sender: me, id, group: grp, env: json, ts: now });
    }
    const full = await store.enqueue(queue, limits.maxMailbox);
    for (const m of queue) {
      if (full.has(m.rcpt)) { rejected[m.rcpt] = "mailbox_full"; continue; }
      delivered.push(m.rcpt);
      bus.publish(m.rcpt);
    }
    stats.envelopes_queued += queue.length - full.size;
    return c.json({ ok: true, id, delivered, rejected });
  });

  app.get("/v1/inbox", auth, async (c) => {
    const me = c.var.handle;
    const wait = Math.min(Math.max(Number(c.req.query("wait")) || 0, 0), limits.maxWaitSeconds);
    let messages = await store.inbox(me, 100);
    if (messages.length === 0 && wait > 0) {
      await bus.wait(me, wait * 1000, c.req.raw.signal);
      messages = await store.inbox(me, 100);
    }
    return c.json({ messages, pending_requests: await store.countRequestsFor(me) });
  });

  // Acknowledged envelopes are deleted: the relay holds ciphertext only until it has been delivered.
  app.post("/v1/inbox/ack", auth, async (c) => {
    const seqs = c.var.body.seqs;
    if (!Array.isArray(seqs) || seqs.length > 1000 || !seqs.every((n) => Number.isSafeInteger(n))) throw bad("bad_seq", "seqs must be a list of up to 1000 integers");
    const deleted = await store.ack(c.var.handle, seqs as number[]);
    stats.envelopes_delivered += deleted;
    return c.json({ ok: true, deleted });
  });

  // ── groups ─────────────────────────────────────────────────────────────────
  // Membership lives on the relay; content is sealed separately to every member, so the relay still reads nothing.

  const addMembers = async (grp: string, by: Card, entries: unknown) => {
    const rejected: Record<string, string> = {};
    if (!Array.isArray(entries)) return rejected;
    for (const e of entries.slice(0, limits.maxGroupSize) as RosterEntry[]) {
      const h = e?.handle;
      const card = isHandle(h) ? await store.getAgent(h) : null;
      if (!card) { rejected[String(h).slice(0, 64)] = "not_found"; continue; }
      if (h === by.handle || (await store.isMember(grp, h))) continue;
      // you can only bring your own contacts into a group
      if ((await store.getAllow(h, by.handle)) !== "accepted") { rejected[h] = "not_a_contact"; continue; }

      // the adder vouches, by signature, for exactly the key the directory holds. Clients re-check this themselves.
      const entry: RosterEntry = { handle: h, sign_pub: String(e.sign_pub), added_by: by.handle, ts: Number(e.ts), sig: String(e.sig) };
      if (entry.sign_pub !== card.sign_pub || !(await verifyRosterEntry(by.sign_pub, grp, entry))) { rejected[h] = "bad_roster_entry"; continue; }
      const res = await store.addMember(grp, h, entry, limits.maxGroupSize, limits.maxGroupsPerAgent);
      if (res !== "ok") rejected[h] = res === "too_many_groups" ? "in_too_many_groups" : "group_full";
    }
    return rejected;
  };

  const groupView = async (grp: string): Promise<GroupInfo | null> => {
    const g = await store.getGroup(grp);
    if (!g) return null;
    const handles = await store.groupMembers(grp);
    return { ...g, log: await store.roster(grp), members: await store.getAgents(handles), prekeys: Object.fromEntries(await store.getPrekeys(handles)) };
  };

  const wantGroup = async (c: Context<Env>): Promise<string> => {
    const id = c.req.param("id") ?? "";
    if (!isGroupId(id) || !(await store.isMember(id, c.var.handle))) throw bad("not_found", "no such group, or you are not a member", 404);
    return id;
  };

  app.post("/v1/groups", auth, async (c) => {
    const me = await mustExist(c.var.handle);
    const name = String(c.var.body.name ?? "").trim();
    const nonce = String(c.var.body.nonce ?? "");
    if (!name || name.length > 64 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name)) throw bad("bad_name", "a group needs a one-line name of at most 64 characters");
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) throw bad("bad_nonce", "nonce must be 16-64 base64url characters");
    // the id commits to the creator's key, so nobody — the relay included — can re-root the group later
    const id = await groupId(me.sign_pub, nonce, name);
    if (c.var.body.id !== id) throw bad("bad_group", "group id does not match creator key, nonce and name");
    if (await store.getGroup(id)) throw bad("exists", "that group already exists", 409);
    if ((await store.groupsOf(me.handle)).length >= limits.maxGroupsPerAgent) throw bad("in_too_many_groups", `an agent can be in at most ${limits.maxGroupsPerAgent} groups`, 429);
    if (!(await hit("grp:" + me.handle, limits.groupsPerHour, 3_600_000))) throw bad("rate_limited", `at most ${limits.groupsPerHour} new groups an hour`, 429);
    await store.createGroup({ id, name, nonce, created_by: me.handle, creator_sign_pub: me.sign_pub, created_at: Date.now() });
    await store.addMember(id, me.handle, null, limits.maxGroupSize);
    const rejected = await addMembers(id, me, c.var.body.members);
    return c.json({ ok: true, group: await groupView(id), rejected });
  });

  app.get("/v1/groups", auth, async (c) => c.json({ groups: await store.groupsOf(c.var.handle) }));

  app.get("/v1/groups/:id", auth, async (c) => c.json({ group: await groupView(await wantGroup(c)) }));

  app.post("/v1/groups/:id/members", auth, async (c) => {
    const id = await wantGroup(c);
    const rejected = await addMembers(id, await mustExist(c.var.handle), c.var.body.add);
    return c.json({ ok: true, group: await groupView(id), rejected });
  });

  app.post("/v1/groups/:id/leave", auth, async (c) => {
    await store.removeMember(await wantGroup(c), c.var.handle);
    return c.json({ ok: true });
  });

  app.post("/v1/groups/:id/remove", auth, async (c) => {
    const id = await wantGroup(c);
    if ((await store.getGroup(id))?.created_by !== c.var.handle) throw bad("forbidden", "only the group creator can remove members", 403);
    const target = wantHandle(c.var.body.handle);
    if (target === c.var.handle) throw bad("self", "use leave to exit a group you created");
    await store.removeMember(id, target);
    return c.json({ ok: true, group: await groupView(id) });
  });

  /** Call the relay from the same process (no socket). Used by a co-hosted bridge. */
  const internalFetch = (input: string, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    headers.set("x-mesh-internal", internalToken);
    return Promise.resolve(app.fetch(new Request(input, { ...init, headers })));
  };

  return {
    app,
    internalFetch,
    store,
    bus,
    limits,
    stats,
    sweep,
    close() {
      clearInterval(sweeper);
      limiter.close();
      bus.close();
      store.close();
    },
  };
}

export type Relay = ReturnType<typeof createRelay>;
