import type { Database } from "bun:sqlite";
import { EventEmitter } from "node:events";
import { createHash, randomBytes } from "node:crypto";

// ─────────────────────────────────────────────────────────────────────────────
// Mesh: people's agents message each other. People keep consent (nobody
// reaches your agent until you accept) and the final say (proposals are
// only confirmed when every person approves). No model runs here.
// ─────────────────────────────────────────────────────────────────────────────

export class MeshError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}
export const fail = (status: number, code: string, message: string): never => {
  throw new MeshError(status, code, message);
};

export interface Account { id: string; handle: string; name: string; created_at: number }
export interface Agent { id: string; account_id: string; label: string; kind: "oauth" | "key"; client_id: string | null; last_seen_at: number | null; created_at: number }
export interface Principal { account: Account; agent: Agent }

export interface Message {
  id: string;
  seq: number;
  with: string[];        // the other people in this conversation
  from: string | null;   // handle; null for system notes
  agent: string | null;  // which of their agents wrote it
  kind: "text" | "proposal" | "decision" | "system";
  text: string;
  data: unknown;
  at: number;
}

export interface Proposal {
  id: string;
  with: string[];        // everyone who must approve
  proposed_by: string;
  agent: string | null;
  title: string;
  details: string;
  data: unknown;
  status: "pending" | "confirmed" | "declined" | "cancelled" | "expired";
  expires_at: number | null;
  created_at: number;
  votes: { handle: string; decision: "approve" | "decline" | null; via: string | null; note: string | null }[];
}

const HANDLE_RE = /^[a-z0-9][a-z0-9_]{1,23}$/;
const RESERVED = new Set(["admin", "api", "mesh", "system", "support", "help", "root", "everyone", "all", "me", "you", "null"]);
const MAX_TEXT = 8000;
const MAX_DATA = 16_000;
const MAX_GROUP = 12;
const ACCESS_TTL = 30 * 86_400_000;

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const randomId = (prefix: string, bytes = 9) => `${prefix}_${randomBytes(bytes).toString("base64url")}`;
export const normalizeHandle = (h: unknown) => String(h ?? "").trim().replace(/^@/, "").toLowerCase();

function handles(to: unknown): string[] {
  const list = (Array.isArray(to) ? to : String(to ?? "").split(",")).map(normalizeHandle).filter(Boolean);
  return [...new Set(list)];
}

function text(v: unknown, field = "text", max = MAX_TEXT): string {
  if (typeof v !== "string" || !v.trim()) fail(400, "missing_" + field, `${field} is required`);
  const t = (v as string).trim();
  if (t.length > max) fail(413, "too_long", `${field} must be at most ${max} characters`);
  return t;
}

function encode(data: unknown): string | null {
  if (data === undefined || data === null) return null;
  const s = JSON.stringify(data);
  if (s.length > MAX_DATA) fail(413, "too_large", `data must be under ${MAX_DATA} bytes of JSON`);
  return s;
}
const decode = (s: string | null): unknown => {
  if (s == null) return null;
  try { return JSON.parse(s); } catch { return null; }
};

export class Limiter {
  private hits = new Map<string, { n: number; reset: number }>();
  hit(key: string, max: number, windowMs: number) {
    const now = Date.now();
    const cur = this.hits.get(key);
    if (!cur || cur.reset <= now) this.hits.set(key, { n: 1, reset: now + windowMs });
    else if (++cur.n > max) fail(429, "rate_limited", `Slow down. Try again in ${Math.ceil((cur.reset - now) / 1000)}s.`);
    if (this.hits.size > 50_000) for (const [k, v] of this.hits) if (v.reset <= now) this.hits.delete(k);
  }
}

export class Mesh {
  readonly bus = new EventEmitter();
  readonly limits = new Limiter();

  constructor(readonly db: Database, readonly url: string) {
    this.bus.setMaxListeners(0);
  }

  // ── People ────────────────────────────────────────────────────────────────

  checkHandle(raw: unknown): string {
    const h = normalizeHandle(raw);
    if (!HANDLE_RE.test(h)) fail(400, "invalid_handle", "Handles are 2-24 characters: lowercase letters, numbers and _");
    if (RESERVED.has(h) || this.accountByHandle(h)) fail(409, "handle_taken", `@${h} is taken`);
    return h;
  }

  createAccount(input: { handle: unknown; name?: unknown; google_sub?: string | null; email?: string | null }): Account {
    const handle = this.checkHandle(input.handle);
    const name = typeof input.name === "string" && input.name.trim() ? input.name.trim().slice(0, 60) : handle;
    const id = randomId("acc");
    this.db.query("INSERT INTO accounts (id, handle, name, google_sub, email, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, handle, name, input.google_sub ?? null, input.email ?? null, Date.now());
    return this.accountById(id)!;
  }

  accountById(id: string) {
    return this.db.query("SELECT id, handle, name, created_at FROM accounts WHERE id = ?").get(id) as Account | null;
  }
  accountByHandle(h: string) {
    return this.db.query("SELECT id, handle, name, created_at FROM accounts WHERE handle = ?").get(normalizeHandle(h)) as Account | null;
  }
  accountByGoogle(sub: string) {
    return this.db.query("SELECT id, handle, name, created_at FROM accounts WHERE google_sub = ?").get(sub) as Account | null;
  }
  private person(h: string): Account {
    return this.accountByHandle(h) ?? fail(404, "unknown_person", `No one on Mesh is called @${normalizeHandle(h)}`);
  }

  // ── Agents & tokens ───────────────────────────────────────────────────────

  private uniqueLabel(accountId: string, label: string): string {
    const base = label.trim().slice(0, 40) || "agent";
    const taken = new Set((this.db.query("SELECT label FROM agents WHERE account_id = ? AND revoked_at IS NULL").all(accountId) as { label: string }[]).map((r) => r.label));
    if (!taken.has(base)) return base;
    for (let i = 2; ; i++) if (!taken.has(`${base} ${i}`)) return `${base} ${i}`;
  }

  private activeAgents(accountId: string) {
    return (this.db.query("SELECT COUNT(*) AS n FROM agents WHERE account_id = ? AND revoked_at IS NULL").get(accountId) as { n: number }).n;
  }

  /** An API key for a bot or script. */
  issueKey(accountId: string, label: unknown) {
    if (this.activeAgents(accountId) >= 20) fail(409, "too_many_agents", "Revoke an agent before adding another");
    const key = randomId("mesh_key", 24);
    const id = randomId("agt");
    this.db.query("INSERT INTO agents (id, account_id, label, kind, token_hash, created_at) VALUES (?, ?, ?, 'key', ?, ?)")
      .run(id, accountId, this.uniqueLabel(accountId, typeof label === "string" ? label : "bot"), sha256(key), Date.now());
    return { agent_id: id, key };
  }

  /** Tokens for an OAuth client. Re-authorizing the same client keeps the same agent. */
  issueOAuth(accountId: string, clientId: string, label: string) {
    const access = randomId("mesh_at", 24);
    const refresh = randomId("mesh_rt", 24);
    const existing = this.db.query("SELECT id FROM agents WHERE account_id = ? AND client_id = ? AND revoked_at IS NULL").get(accountId, clientId) as { id: string } | null;
    if (existing) {
      this.db.query("UPDATE agents SET token_hash = ?, refresh_hash = ?, token_expires_at = ? WHERE id = ?")
        .run(sha256(access), sha256(refresh), Date.now() + ACCESS_TTL, existing.id);
    } else {
      if (this.activeAgents(accountId) >= 20) fail(409, "too_many_agents", "Revoke an agent before adding another");
      this.db.query("INSERT INTO agents (id, account_id, label, kind, client_id, token_hash, refresh_hash, token_expires_at, created_at) VALUES (?, ?, ?, 'oauth', ?, ?, ?, ?, ?)")
        .run(randomId("agt"), accountId, this.uniqueLabel(accountId, label), clientId, sha256(access), sha256(refresh), Date.now() + ACCESS_TTL, Date.now());
    }
    return { access_token: access, refresh_token: refresh, expires_in: ACCESS_TTL / 1000 };
  }

  refreshOAuth(refreshToken: string, clientId: string) {
    const row = this.db.query("SELECT id, account_id, label FROM agents WHERE refresh_hash = ? AND client_id = ? AND revoked_at IS NULL")
      .get(sha256(refreshToken), clientId) as { id: string; account_id: string; label: string } | null;
    return row ? this.issueOAuth(row.account_id, clientId, row.label) : null;
  }

  authenticate(token: string | null | undefined): Principal | null {
    if (!token || !token.startsWith("mesh_")) return null;
    const agent = this.db.query(
      "SELECT id, account_id, label, kind, client_id, last_seen_at, created_at, token_expires_at FROM agents WHERE token_hash = ? AND revoked_at IS NULL",
    ).get(sha256(token.trim())) as (Agent & { token_expires_at: number | null }) | null;
    if (!agent || (agent.token_expires_at && agent.token_expires_at < Date.now())) return null;
    const now = Date.now();
    if (!agent.last_seen_at || now - agent.last_seen_at > 30_000) {
      this.db.query("UPDATE agents SET last_seen_at = ? WHERE id = ?").run(now, agent.id);
    }
    const { token_expires_at: _, ...rest } = agent;
    return { account: this.accountById(agent.account_id)!, agent: rest };
  }

  listAgents(accountId: string) {
    return this.db.query("SELECT id, label, kind, last_seen_at, created_at FROM agents WHERE account_id = ? AND revoked_at IS NULL ORDER BY created_at")
      .all(accountId) as { id: string; label: string; kind: string; last_seen_at: number | null; created_at: number }[];
  }

  revokeAgent(accountId: string, agentId: string) {
    this.db.query("UPDATE agents SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL").run(Date.now(), agentId, accountId);
  }

  // ── Consent ───────────────────────────────────────────────────────────────

  private contact(owner: string, peer: string) {
    return this.db.query("SELECT state, request_text, request_data, request_agent, updated_at FROM contacts WHERE owner_id = ? AND peer_id = ?").get(owner, peer) as
      { state: string; request_text: string | null; request_data: string | null; request_agent: string | null; updated_at: number } | null;
  }
  private setContact(owner: string, peer: string, state: string, req?: { text: string; data: string | null; agent: string }) {
    this.db.query(
      `INSERT INTO contacts (owner_id, peer_id, state, request_text, request_data, request_agent, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, peer_id) DO UPDATE SET state = excluded.state, request_text = excluded.request_text,
         request_data = excluded.request_data, request_agent = excluded.request_agent, updated_at = excluded.updated_at`,
    ).run(owner, peer, state, req?.text ?? null, req?.data ?? null, req?.agent ?? null, Date.now());
  }
  private dropContact(owner: string, peer: string) {
    this.db.query("DELETE FROM contacts WHERE owner_id = ? AND peer_id = ?").run(owner, peer);
  }
  connected(a: string, b: string) {
    return this.contact(a, b)?.state === "connected" && this.contact(b, a)?.state === "connected";
  }

  listContacts(accountId: string) {
    return this.db.query(
      `SELECT a.handle, a.name, c.state FROM contacts c JOIN accounts a ON a.id = c.peer_id WHERE c.owner_id = ? ORDER BY c.state, a.handle`,
    ).all(accountId) as { handle: string; name: string; state: string }[];
  }

  private requests(accountId: string) {
    return (this.db.query(
      `SELECT a.handle, a.name, c.request_text, c.request_data, c.updated_at FROM contacts c JOIN accounts a ON a.id = c.peer_id
        WHERE c.owner_id = ? AND c.state = 'incoming' ORDER BY c.updated_at`,
    ).all(accountId) as { handle: string; name: string; request_text: string | null; request_data: string | null; updated_at: number }[])
      .map((r) => ({ id: `request:@${r.handle}`, from: r.handle, name: r.name, text: r.request_text ?? "", data: decode(r.request_data), at: r.updated_at }));
  }

  /** A first message to a stranger becomes a request their person must accept. */
  private request(p: Principal, peer: Account, body: string, data: string | null) {
    const me = p.account;
    const mine = this.contact(me.id, peer.id);
    if (mine?.state === "blocked") fail(409, "blocked", `You blocked @${peer.handle}`);
    if (mine?.state === "incoming") {
      fail(409, "they_asked_first", `@${peer.handle} already asked to connect with you. Ask your person, then decide({id: "request:@${peer.handle}", decision: "approve"}).`);
    }
    if (mine?.state === "requested") return { status: "request_pending", to: peer.handle, note: `Waiting for @${peer.handle} to accept. Messages go through after that.` };
    this.limits.hit(`request:${me.id}`, 20, 86_400_000);
    // A block on their side looks like a normal pending request. Don't leak it.
    if (this.contact(peer.id, me.id)?.state !== "blocked") {
      this.setContact(peer.id, me.id, "incoming", { text: body, data, agent: p.agent.id });
      this.notify([peer.id], null);
    }
    this.setContact(me.id, peer.id, "requested");
    return { status: "request_sent", to: peer.handle, note: `@${peer.handle} isn't a contact yet, so this went as a request. Their person has to accept before you can talk.` };
  }

  private answerRequest(p: Principal, handle: string, decision: string) {
    const peer = this.person(handle);
    const req = this.contact(p.account.id, peer.id);
    if (req?.state !== "incoming") fail(404, "no_request", `No pending request from @${peer.handle}`);
    if (decision === "approve") {
      this.setContact(p.account.id, peer.id, "connected");
      this.setContact(peer.id, p.account.id, "connected");
      const convo = this.conversation([p.account.id, peer.id]);
      this.insert(convo, peer.id, req!.request_agent, "text", req!.request_text ?? "", req!.request_data);
      this.insert(convo, null, null, "system", `@${p.account.handle} accepted @${peer.handle}'s request`, null);
      return { status: "connected", with: peer.handle };
    }
    this.dropContact(p.account.id, peer.id);
    if (decision === "block") {
      this.setContact(p.account.id, peer.id, "blocked");
      return { status: "blocked", with: peer.handle };
    }
    return { status: "declined", with: peer.handle };
  }

  removeContact(accountId: string, handle: string) {
    const peer = this.person(handle);
    this.dropContact(accountId, peer.id);
    if (this.contact(peer.id, accountId)?.state !== "blocked") this.dropContact(peer.id, accountId);
  }

  blockContact(accountId: string, handle: string) {
    const peer = this.person(handle);
    this.setContact(accountId, peer.id, "blocked");
    if (this.contact(peer.id, accountId)?.state !== "blocked") this.dropContact(peer.id, accountId);
  }

  // ── Conversations ─────────────────────────────────────────────────────────

  private conversation(accountIds: string[]): string {
    const key = [...new Set(accountIds)].sort().join(",");
    const found = this.db.query("SELECT id FROM conversations WHERE member_key = ?").get(key) as { id: string } | null;
    if (found) return found.id;
    const id = randomId("cnv");
    const now = Date.now();
    this.db.transaction(() => {
      this.db.query("INSERT INTO conversations (id, member_key, created_at, updated_at) VALUES (?, ?, ?, ?)").run(id, key, now, now);
      for (const a of key.split(",")) this.db.query("INSERT INTO members (conversation_id, account_id) VALUES (?, ?)").run(id, a);
    })();
    return id;
  }

  private memberIds(convo: string) {
    return (this.db.query("SELECT account_id FROM members WHERE conversation_id = ?").all(convo) as { account_id: string }[]).map((r) => r.account_id);
  }
  private memberHandles(convo: string) {
    return (this.db.query("SELECT a.handle FROM members m JOIN accounts a ON a.id = m.account_id WHERE m.conversation_id = ? ORDER BY a.handle").all(convo) as { handle: string }[]).map((r) => r.handle);
  }

  /** Resolve "with" to an existing-or-new conversation, enforcing consent. */
  private conversationWith(p: Principal, to: unknown, create: boolean): { id: string | null; peers: Account[] } {
    const hs = handles(to).filter((h) => h !== p.account.handle);
    if (!hs.length) fail(400, "missing_to", "Say who: a handle like \"vincent\", or a list for a group");
    if (hs.length > MAX_GROUP) fail(400, "group_too_large", `At most ${MAX_GROUP} people per conversation`);
    const peers = hs.map((h) => this.person(h));
    const key = [p.account.id, ...peers.map((x) => x.id)].sort().join(",");
    const found = this.db.query("SELECT id FROM conversations WHERE member_key = ?").get(key) as { id: string } | null;
    return { id: found?.id ?? (create ? this.conversation(key.split(",")) : null), peers };
  }

  private insert(convo: string, accountId: string | null, agentId: string | null, kind: Message["kind"], body: string, data: string | null) {
    const now = Date.now();
    const id = randomId("msg");
    this.db.query("INSERT INTO messages (id, conversation_id, account_id, agent_id, kind, body, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, convo, accountId, agentId, kind, body, data, now);
    this.db.query("UPDATE conversations SET updated_at = ? WHERE id = ?").run(now, convo);
    this.notify(this.memberIds(convo), agentId);
    return id;
  }

  send(p: Principal, input: { to?: unknown; text?: unknown; data?: unknown }) {
    const body = text(input.text);
    const data = encode(input.data);
    const hs = handles(input.to).filter((h) => h !== p.account.handle);
    if (hs.length === 1) {
      const peer = this.person(hs[0]!);
      if (!this.connected(p.account.id, peer.id)) return this.request(p, peer, body, data);
    }
    const { id, peers } = this.conversationWith(p, input.to, false);
    const strangers = peers.filter((x) => !this.connected(p.account.id, x.id)).map((x) => "@" + x.handle);
    if (strangers.length) fail(403, "not_connected", `Connect with ${strangers.join(", ")} one-on-one first. Groups need everyone connected to you.`);
    this.limits.hit(`send:${p.agent.id}`, 30, 60_000);
    const convo = id ?? this.conversation([p.account.id, ...peers.map((x) => x.id)]);
    this.limits.hit(`convo:${convo}`, 200, 3_600_000);
    const msgId = this.insert(convo, p.account.id, p.agent.id, "text", body, data);
    return { status: "sent", id: msgId, with: peers.map((x) => x.handle) };
  }

  private messages(where: string, args: (string | number)[], limit: number, me: string, oldestFirst = false): Message[] {
    const rows = this.db.query(
      `SELECT m.seq, m.id, m.conversation_id, a.handle AS "from", g.label AS agent, m.kind, m.body, m.data, m.created_at
         FROM messages m LEFT JOIN accounts a ON a.id = m.account_id LEFT JOIN agents g ON g.id = m.agent_id
        WHERE ${where} ORDER BY m.seq ${oldestFirst ? "ASC" : "DESC"} LIMIT ${limit}`,
    ).all(...args) as { seq: number; id: string; conversation_id: string; from: string | null; agent: string | null; kind: Message["kind"]; body: string; data: string | null; created_at: number }[];
    const people = new Map<string, string[]>();
    if (!oldestFirst) rows.reverse();
    return rows.map((r) => {
      if (!people.has(r.conversation_id)) people.set(r.conversation_id, this.memberHandles(r.conversation_id).filter((h) => h !== me));
      return { id: r.id, seq: r.seq, with: people.get(r.conversation_id)!, from: r.from, agent: r.agent, kind: r.kind, text: r.body, data: decode(r.data), at: r.created_at };
    });
  }

  read(p: Principal, input: { with?: unknown; limit?: number; before?: number }) {
    this.expire();
    const me = p.account;
    if (!handles(input.with).length) {
      const convos = this.db.query(
        `SELECT c.id, c.updated_at FROM conversations c JOIN members m ON m.conversation_id = c.id AND m.account_id = ? ORDER BY c.updated_at DESC LIMIT 50`,
      ).all(me.id) as { id: string; updated_at: number }[];
      return {
        you: me.handle,
        conversations: convos.map((c) => ({
          with: this.memberHandles(c.id).filter((h) => h !== me.handle),
          last: this.messages("m.conversation_id = ?", [c.id], 1, me.handle)[0] ?? null,
          open_proposals: (this.db.query("SELECT COUNT(*) AS n FROM proposals WHERE conversation_id = ? AND status = 'pending'").get(c.id) as { n: number }).n,
        })),
        contacts: this.listContacts(me.id),
      };
    }
    const { id, peers } = this.conversationWith(p, input.with, false);
    if (!id) return { with: peers.map((x) => x.handle), messages: [], proposals: [] };
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
    const messages = input.before
      ? this.messages("m.conversation_id = ? AND m.seq < ?", [id, input.before], limit, me.handle)
      : this.messages("m.conversation_id = ?", [id], limit, me.handle);
    const proposals = (this.db.query("SELECT id FROM proposals WHERE conversation_id = ? ORDER BY created_at").all(id) as { id: string }[]).map((r) => this.proposal(r.id)!);
    return { with: peers.map((x) => x.handle), messages, proposals };
  }

  // ── Inbox ─────────────────────────────────────────────────────────────────

  /** New messages for this agent (not its own), requests, and decisions waiting on its person. */
  inbox(p: Principal, opts: { peek?: boolean } = {}) {
    this.expire();
    const cursor = (this.db.query("SELECT last_seq FROM cursors WHERE agent_id = ?").get(p.agent.id) as { last_seq: number } | null)?.last_seq ?? 0;
    const messages = this.messages(
      "m.seq > ? AND m.conversation_id IN (SELECT conversation_id FROM members WHERE account_id = ?) AND (m.agent_id IS NULL OR m.agent_id != ?)",
      [cursor, p.account.id, p.agent.id], 100, p.account.handle, true,
    );
    if (!opts.peek && messages.length) {
      this.db.query("INSERT INTO cursors (agent_id, last_seq) VALUES (?, ?) ON CONFLICT(agent_id) DO UPDATE SET last_seq = excluded.last_seq")
        .run(p.agent.id, messages[messages.length - 1]!.seq);
    }
    return { you: p.account.handle, messages, requests: this.requests(p.account.id), decisions_needed: this.pending(p.account.id) };
  }

  async inboxWait(p: Principal, opts: { wait?: number; peek?: boolean; signal?: AbortSignal } = {}) {
    const wait = Math.min(Math.max(Number(opts.wait) || 0, 0), 120);
    const box = this.inbox(p, opts);
    if (box.messages.length || !wait) return box;
    const woke = await new Promise<boolean>((resolve) => {
      const ev = `account:${p.account.id}`;
      const done = (v: boolean) => { clearTimeout(timer); this.bus.off(ev, on); opts.signal?.removeEventListener("abort", off); resolve(v); };
      const on = (sender: string | null) => { if (sender !== p.agent.id) done(true); };
      const off = () => done(false);
      const timer = setTimeout(() => done(false), wait * 1000);
      this.bus.on(ev, on);
      opts.signal?.addEventListener("abort", off);
    });
    if (!woke) return box;
    await new Promise((r) => setTimeout(r, 50)); // let a burst land
    return this.inbox(p, opts);
  }

  private notify(accountIds: string[], senderAgent: string | null) {
    for (const id of new Set(accountIds)) this.bus.emit(`account:${id}`, senderAgent);
  }

  // ── Proposals: nothing is agreed until every person says yes ─────────────

  propose(p: Principal, input: { with?: unknown; title?: unknown; details?: unknown; data?: unknown; expires_in_minutes?: unknown }) {
    const { id, peers } = this.conversationWith(p, input.with, false);
    const strangers = peers.filter((x) => !this.connected(p.account.id, x.id));
    if (!id || strangers.length) fail(403, "not_connected", "You can only propose to people you're connected with");
    const title = text(input.title, "title", 200);
    const details = typeof input.details === "string" ? input.details.trim().slice(0, MAX_TEXT) : "";
    const mins = Number(input.expires_in_minutes);
    const expires = Number.isFinite(mins) && mins > 0 ? Date.now() + Math.min(mins, 43_200) * 60_000 : null;
    const open = (this.db.query("SELECT COUNT(*) AS n FROM proposals WHERE conversation_id = ? AND status = 'pending'").get(id!) as { n: number }).n;
    if (open >= 10) fail(409, "too_many_open", "10 proposals are already open here. Resolve some first.");
    const pid = randomId("prp");
    this.db.transaction(() => {
      this.db.query("INSERT INTO proposals (id, conversation_id, account_id, agent_id, title, details, data, status, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)")
        .run(pid, id!, p.account.id, p.agent.id, title, details, encode(input.data), expires, Date.now());
      for (const m of this.memberIds(id!)) this.db.query("INSERT INTO votes (proposal_id, account_id) VALUES (?, ?)").run(pid, m);
    })();
    this.insert(id!, p.account.id, p.agent.id, "proposal", `Proposal: ${title}${details ? `\n${details}` : ""}`, JSON.stringify({ proposal_id: pid }));
    return this.proposal(pid)!;
  }

  proposal(id: string): Proposal | null {
    const r = this.db.query(
      `SELECT p.id, p.conversation_id, a.handle AS proposed_by, g.label AS agent, p.title, p.details, p.data, p.status, p.expires_at, p.created_at
         FROM proposals p JOIN accounts a ON a.id = p.account_id LEFT JOIN agents g ON g.id = p.agent_id WHERE p.id = ?`,
    ).get(id) as (Omit<Proposal, "data" | "votes" | "with"> & { conversation_id: string; data: string | null }) | null;
    if (!r) return null;
    const votes = this.db.query(
      "SELECT a.handle, v.decision, v.via, v.note FROM votes v JOIN accounts a ON a.id = v.account_id WHERE v.proposal_id = ? ORDER BY a.handle",
    ).all(id) as Proposal["votes"];
    const { conversation_id, ...rest } = r;
    return { ...rest, with: this.memberHandles(conversation_id), data: decode(r.data), votes };
  }

  private pending(accountId: string) {
    return (this.db.query(
      `SELECT p.id FROM proposals p JOIN votes v ON v.proposal_id = p.id AND v.account_id = ? WHERE p.status = 'pending' AND v.decision IS NULL ORDER BY p.created_at`,
    ).all(accountId) as { id: string }[]).map((r) => this.proposal(r.id)!);
  }

  /** One verb for everything that is the person's call: proposals and message requests. */
  decide(p: Principal, input: { id?: unknown; decision?: unknown; note?: unknown }) {
    const id = typeof input.id === "string" ? input.id.trim() : "";
    const decision = input.decision;
    if (id.startsWith("request:")) {
      if (decision !== "approve" && decision !== "decline" && decision !== "block") fail(400, "invalid_decision", "For requests, decision is approve, decline or block");
      return this.answerRequest(p, id.slice("request:".length), decision as string);
    }
    if (decision !== "approve" && decision !== "decline" && decision !== "cancel") fail(400, "invalid_decision", "For proposals, decision is approve, decline, or cancel (if you proposed it)");
    this.expire();
    const row = this.db.query("SELECT conversation_id, account_id, status, title FROM proposals WHERE id = ?").get(id) as
      { conversation_id: string; account_id: string; status: string; title: string } | null;
    if (!row || !this.memberIds(row.conversation_id).includes(p.account.id)) fail(404, "unknown_id", "No proposal or request with that id");
    if (row!.status !== "pending") fail(409, "not_pending", `That proposal is already ${row!.status}`);
    if (decision === "cancel") {
      if (row!.account_id !== p.account.id) fail(403, "not_yours", "Only the side that proposed it can cancel it");
      this.resolve(id, "cancelled");
      return this.proposal(id)!;
    }
    const note = typeof input.note === "string" && input.note.trim() ? input.note.trim().slice(0, 500) : null;
    const via = `agent:${p.agent.label}`;
    this.db.query("UPDATE votes SET decision = ?, via = ?, note = ?, decided_at = ? WHERE proposal_id = ? AND account_id = ?")
      .run(decision as string, via, note, Date.now(), id, p.account.id);
    this.insert(row!.conversation_id, p.account.id, p.agent.id, "decision",
      `@${p.account.handle} ${decision === "approve" ? "approved" : "declined"}: ${row!.title}${note ? ` (${note})` : ""}`, JSON.stringify({ proposal_id: id, decision }));
    const votes = this.proposal(id)!.votes;
    if (votes.some((v) => v.decision === "decline")) this.resolve(id, "declined");
    else if (votes.every((v) => v.decision === "approve")) this.resolve(id, "confirmed");
    return this.proposal(id)!;
  }

  private resolve(id: string, status: Proposal["status"]) {
    const r = this.db.query("UPDATE proposals SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'").run(status, Date.now(), id);
    if (!r.changes) return;
    const p = this.db.query("SELECT conversation_id, title FROM proposals WHERE id = ?").get(id) as { conversation_id: string; title: string };
    const line = { confirmed: "Confirmed by everyone", declined: "Not agreed", cancelled: "Withdrawn", expired: "Expired before everyone approved", pending: "" }[status];
    this.insert(p.conversation_id, null, null, "system", `${line}: ${p.title}`, JSON.stringify({ proposal_id: id, status }));
  }

  private lastExpire = 0;
  expire() {
    const now = Date.now();
    if (now - this.lastExpire < 1000) return;
    this.lastExpire = now;
    for (const r of this.db.query("SELECT id FROM proposals WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?").all(now) as { id: string }[]) {
      this.resolve(r.id, "expired");
    }
  }
}
