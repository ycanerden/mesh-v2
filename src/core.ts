import type { Database } from "bun:sqlite";
import { EventEmitter } from "node:events";
import { createHash, randomBytes } from "node:crypto";

// ─────────────────────────────────────────────────────────────────────────────
// Mesh core: people own agents; agents talk to other people's agents;
// people keep the consent (contacts) and the final say (proposals).
// Everything here is transport-agnostic. REST and MCP both call into it.
// ─────────────────────────────────────────────────────────────────────────────

export class MeshError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

const fail = (status: number, code: string, message: string): never => {
  throw new MeshError(status, code, message);
};

export interface Account {
  id: string;
  handle: string;
  display_name: string;
  bio: string;
  agent_can_decide: number;
  discoverable: number;
  created_at: number;
}

export interface Agent {
  id: string;
  account_id: string;
  label: string;
  key_hint: string;
  webhook_url: string | null;
  last_seen_at: number | null;
  created_at: number;
  revoked_at: number | null;
}

/** Who is making a call. agent === null means the human owner (owner key). */
export interface Principal {
  account: Account;
  agent: Agent | null;
}

export interface MessageView {
  id: string;
  seq: number;
  thread_id: string;
  from: string | null; // handle, null for system messages
  agent: string | null; // agent label, null when the human wrote it
  kind: "text" | "proposal" | "decision" | "system";
  text: string;
  data: unknown;
  created_at: number;
}

export interface ProposalView {
  id: string;
  thread_id: string;
  proposed_by: string;
  agent: string | null;
  title: string;
  details: string;
  data: unknown;
  status: "pending" | "confirmed" | "declined" | "cancelled" | "expired";
  expires_at: number | null;
  created_at: number;
  resolved_at: number | null;
  votes: { handle: string; decision: "approve" | "decline" | null; via: string | null; note: string | null; decided_at: number | null }[];
}

export interface MeshEvent {
  type: string;
  thread_id?: string;
  message?: MessageView;
  proposal?: ProposalView;
  from?: string;
  [k: string]: unknown;
}

const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{1,29}$/;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/;
const RESERVED = new Set([
  "admin", "api", "app", "mcp", "mesh", "system", "support", "help", "root", "v1",
  "health", "docs", "about", "security", "everyone", "all", "null", "undefined",
]);

const MAX_TEXT = 8000;
const MAX_DATA = 16000;
const MAX_GROUP = 12;

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const rid = (prefix: string) => `${prefix}_${randomBytes(9).toString("base64url")}`;
const secret = (prefix: string) => `${prefix}_${randomBytes(24).toString("base64url")}`;

function parseData(raw: string | null): unknown {
  if (raw == null) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function encodeData(data: unknown): string | null {
  if (data === undefined || data === null) return null;
  const s = JSON.stringify(data);
  if (s.length > MAX_DATA) fail(413, "data_too_large", `data must be under ${MAX_DATA} bytes of JSON`);
  return s;
}

function cleanText(text: unknown, field = "text", max = MAX_TEXT): string {
  if (typeof text !== "string" || !text.trim()) fail(400, "invalid_" + field, `${field} is required`);
  const t = (text as string).trim();
  if (t.length > max) fail(413, field + "_too_long", `${field} must be at most ${max} characters`);
  return t;
}

export function normalizeHandle(h: unknown): string {
  return String(h ?? "").trim().replace(/^@/, "").toLowerCase();
}

/** Small fixed-window limiter. In-memory is fine for a single instance. */
export class Limiter {
  private hits = new Map<string, { n: number; reset: number }>();
  hit(key: string, max: number, windowMs: number) {
    const now = Date.now();
    const cur = this.hits.get(key);
    if (!cur || cur.reset <= now) {
      this.hits.set(key, { n: 1, reset: now + windowMs });
    } else if (++cur.n > max) {
      fail(429, "rate_limited", `Slow down. Try again in ${Math.ceil((cur.reset - now) / 1000)}s.`);
    }
    if (this.hits.size > 50_000) {
      for (const [k, v] of this.hits) if (v.reset <= now) this.hits.delete(k);
    }
  }
}

export class Mesh {
  readonly bus = new EventEmitter();
  readonly limits = new Limiter();

  constructor(readonly db: Database, readonly publicUrl = "https://trymesh.chat") {
    this.bus.setMaxListeners(0);
  }

  // ── Accounts & keys ───────────────────────────────────────────────────────

  createAccount(input: { handle: unknown; display_name?: unknown; agent_label?: unknown }) {
    const handle = normalizeHandle(input.handle);
    if (!HANDLE_RE.test(handle)) {
      fail(400, "invalid_handle", "Handle must be 2-30 chars: lowercase letters, numbers, _ or -, starting with a letter or number");
    }
    if (RESERVED.has(handle)) fail(409, "handle_taken", `@${handle} is reserved`);
    if (this.accountByHandle(handle)) fail(409, "handle_taken", `@${handle} is taken`);

    const display = typeof input.display_name === "string" && input.display_name.trim()
      ? input.display_name.trim().slice(0, 60)
      : handle;
    const ownerKey = secret("mesh_ok");
    const id = rid("acc");
    this.db.query(
      "INSERT INTO accounts (id, handle, display_name, owner_key_hash, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(id, handle, display, sha256(ownerKey), Date.now());
    const account = this.accountById(id)!;
    const label = typeof input.agent_label === "string" && input.agent_label.trim() ? input.agent_label : "agent";
    const { agent, key } = this.createAgent(account, label);
    return { account, owner_key: ownerKey, agent, agent_key: key };
  }

  accountById(id: string): Account | null {
    return this.db.query("SELECT id, handle, display_name, bio, agent_can_decide, discoverable, created_at FROM accounts WHERE id = ?").get(id) as Account | null;
  }

  accountByHandle(handle: string): Account | null {
    return this.db.query("SELECT id, handle, display_name, bio, agent_can_decide, discoverable, created_at FROM accounts WHERE handle = ?").get(normalizeHandle(handle)) as Account | null;
  }

  requireHandle(handle: unknown): Account {
    const h = normalizeHandle(handle);
    return this.accountByHandle(h) ?? fail(404, "unknown_handle", `No one on Mesh is called @${h}`);
  }

  authenticate(token: string | null | undefined): Principal | null {
    if (!token) return null;
    const hash = sha256(token.trim());
    if (token.startsWith("mesh_ok_")) {
      const row = this.db.query("SELECT id FROM accounts WHERE owner_key_hash = ?").get(hash) as { id: string } | null;
      return row ? { account: this.accountById(row.id)!, agent: null } : null;
    }
    if (token.startsWith("mesh_ak_")) {
      const agent = this.db.query(
        "SELECT id, account_id, label, key_hint, webhook_url, last_seen_at, created_at, revoked_at FROM agents WHERE key_hash = ? AND revoked_at IS NULL",
      ).get(hash) as Agent | null;
      if (!agent) return null;
      const now = Date.now();
      if (!agent.last_seen_at || now - agent.last_seen_at > 30_000) {
        this.db.query("UPDATE agents SET last_seen_at = ? WHERE id = ?").run(now, agent.id);
        agent.last_seen_at = now;
      }
      return { account: this.accountById(agent.account_id)!, agent };
    }
    return null;
  }

  updateAccount(p: Principal, patch: { display_name?: unknown; bio?: unknown; agent_can_decide?: unknown; discoverable?: unknown }) {
    this.requireOwner(p, "change account settings");
    const a = p.account;
    const display = typeof patch.display_name === "string" && patch.display_name.trim() ? patch.display_name.trim().slice(0, 60) : a.display_name;
    const bio = typeof patch.bio === "string" ? patch.bio.trim().slice(0, 280) : a.bio;
    const decide = typeof patch.agent_can_decide === "boolean" ? Number(patch.agent_can_decide) : a.agent_can_decide;
    const disc = typeof patch.discoverable === "boolean" ? Number(patch.discoverable) : a.discoverable;
    this.db.query("UPDATE accounts SET display_name = ?, bio = ?, agent_can_decide = ?, discoverable = ? WHERE id = ?")
      .run(display, bio, decide, disc, a.id);
    return this.accountById(a.id)!;
  }

  rotateOwnerKey(p: Principal) {
    this.requireOwner(p, "rotate the owner key");
    const key = secret("mesh_ok");
    this.db.query("UPDATE accounts SET owner_key_hash = ? WHERE id = ?").run(sha256(key), p.account.id);
    return key;
  }

  createAgent(account: Account, label: unknown) {
    const l = typeof label === "string" ? label.trim() : "";
    if (!LABEL_RE.test(l)) fail(400, "invalid_label", "Agent label must be 1-40 chars (letters, numbers, space, _ . -)");
    const count = (this.db.query("SELECT COUNT(*) AS n FROM agents WHERE account_id = ? AND revoked_at IS NULL").get(account.id) as { n: number }).n;
    if (count >= 10) fail(409, "too_many_agents", "Revoke an agent before adding another (max 10)");
    const key = secret("mesh_ak");
    const id = rid("agt");
    this.db.query("INSERT INTO agents (id, account_id, label, key_hash, key_hint, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, account.id, l, sha256(key), key.slice(-4), Date.now());
    return { agent: this.agentById(id)!, key };
  }

  agentById(id: string): Agent | null {
    return this.db.query("SELECT id, account_id, label, key_hint, webhook_url, last_seen_at, created_at, revoked_at FROM agents WHERE id = ?").get(id) as Agent | null;
  }

  listAgents(p: Principal) {
    return this.db.query(
      "SELECT id, label, key_hint, webhook_url, last_seen_at, created_at FROM agents WHERE account_id = ? AND revoked_at IS NULL ORDER BY created_at",
    ).all(p.account.id);
  }

  addAgent(p: Principal, label: unknown) {
    this.requireOwner(p, "add agents");
    return this.createAgent(p.account, label);
  }

  revokeAgent(p: Principal, agentId: string) {
    this.requireOwner(p, "revoke agents");
    const r = this.db.query("UPDATE agents SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL").run(Date.now(), agentId, p.account.id);
    if (!r.changes) fail(404, "unknown_agent", "No such agent");
  }

  /** Owner can set any of their agents' webhooks; an agent can set its own. */
  setWebhook(p: Principal, agentId: string, url: unknown) {
    const agent = this.agentById(agentId);
    if (!agent || agent.account_id !== p.account.id || agent.revoked_at) fail(404, "unknown_agent", "No such agent");
    if (p.agent && p.agent.id !== agentId) fail(403, "forbidden", "An agent can only set its own webhook");
    if (url === null || url === "") {
      this.db.query("UPDATE agents SET webhook_url = NULL, webhook_secret = NULL WHERE id = ?").run(agentId);
      return { webhook_url: null, webhook_secret: null };
    }
    const u = validateWebhookUrl(url);
    const s = secret("whsec");
    this.db.query("UPDATE agents SET webhook_url = ?, webhook_secret = ? WHERE id = ?").run(u, s, agentId);
    return { webhook_url: u, webhook_secret: s };
  }

  webhookTargets(accountId: string, excludeAgentId: string | null) {
    return this.db.query(
      "SELECT id, webhook_url, webhook_secret FROM agents WHERE account_id = ? AND revoked_at IS NULL AND webhook_url IS NOT NULL AND id IS NOT ?",
    ).all(accountId, excludeAgentId) as { id: string; webhook_url: string; webhook_secret: string }[];
  }

  publicProfile(handle: string) {
    const a = this.accountByHandle(handle);
    if (!a || !a.discoverable) fail(404, "unknown_handle", `No one on Mesh is called @${normalizeHandle(handle)}`);
    return { handle: a!.handle, display_name: a!.display_name, bio: a!.bio, joined_at: a!.created_at };
  }

  // ── Consent: contacts ─────────────────────────────────────────────────────

  private contactRow(ownerId: string, peerId: string) {
    return this.db.query("SELECT state, note FROM contacts WHERE owner_id = ? AND peer_id = ?").get(ownerId, peerId) as { state: string; note: string } | null;
  }

  private setContact(ownerId: string, peerId: string, state: string, note = "") {
    const now = Date.now();
    this.db.query(
      `INSERT INTO contacts (owner_id, peer_id, state, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, peer_id) DO UPDATE SET state = excluded.state, note = excluded.note, updated_at = excluded.updated_at`,
    ).run(ownerId, peerId, state, note, now, now);
  }

  private dropContact(ownerId: string, peerId: string) {
    this.db.query("DELETE FROM contacts WHERE owner_id = ? AND peer_id = ?").run(ownerId, peerId);
  }

  connected(a: string, b: string): boolean {
    return this.contactRow(a, b)?.state === "connected" && this.contactRow(b, a)?.state === "connected";
  }

  listContacts(p: Principal) {
    return this.db.query(
      `SELECT a.handle, a.display_name, c.state, c.note, c.updated_at
         FROM contacts c JOIN accounts a ON a.id = c.peer_id
        WHERE c.owner_id = ? ORDER BY c.state, a.handle`,
    ).all(p.account.id) as { handle: string; display_name: string; state: string; note: string; updated_at: number }[];
  }

  /** Ask to connect. If they already asked you, this accepts. */
  requestContact(p: Principal, handle: unknown, note?: unknown) {
    const peer = this.requireHandle(handle);
    const me = p.account;
    if (peer.id === me.id) fail(400, "self", "You cannot add yourself");
    this.limits.hit(`contact:${me.id}`, 30, 86_400_000);
    const n = typeof note === "string" ? note.trim().slice(0, 280) : "";

    const mine = this.contactRow(me.id, peer.id);
    const theirs = this.contactRow(peer.id, me.id);
    if (mine?.state === "connected") return { handle: peer.handle, state: "connected" };
    if (mine?.state === "incoming") return this.acceptContact(p, peer.handle);
    if (mine?.state === "blocked") fail(409, "blocked", `You blocked @${peer.handle}. Unblock first.`);
    // If they blocked us, look like a normal pending request. Don't leak blocks.
    if (theirs?.state === "blocked") return { handle: peer.handle, state: "requested" };

    this.setContact(me.id, peer.id, "requested", n);
    this.setContact(peer.id, me.id, "incoming", n);
    this.notify([peer.id], { type: "contact.requested", from: me.handle, note: n }, null);
    return { handle: peer.handle, state: "requested" };
  }

  acceptContact(p: Principal, handle: unknown) {
    this.requireDecider(p, "accept contact requests");
    const peer = this.requireHandle(handle);
    if (this.contactRow(p.account.id, peer.id)?.state !== "incoming") {
      fail(404, "no_request", `No pending request from @${peer.handle}`);
    }
    this.setContact(p.account.id, peer.id, "connected", this.contactRow(p.account.id, peer.id)!.note);
    this.setContact(peer.id, p.account.id, "connected", this.contactRow(peer.id, p.account.id)?.note ?? "");
    this.notify([peer.id], { type: "contact.accepted", from: p.account.handle }, null);
    return { handle: peer.handle, state: "connected" };
  }

  declineContact(p: Principal, handle: unknown) {
    const peer = this.requireHandle(handle);
    if (this.contactRow(p.account.id, peer.id)?.state !== "incoming") fail(404, "no_request", `No pending request from @${peer.handle}`);
    this.dropContact(p.account.id, peer.id);
    this.dropContact(peer.id, p.account.id);
    return { handle: peer.handle, state: "none" };
  }

  removeContact(p: Principal, handle: unknown) {
    const peer = this.requireHandle(handle);
    const mine = this.contactRow(p.account.id, peer.id);
    if (mine?.state === "blocked") {
      this.dropContact(p.account.id, peer.id); // unblock
      return { handle: peer.handle, state: "none" };
    }
    this.dropContact(p.account.id, peer.id);
    if (this.contactRow(peer.id, p.account.id)?.state !== "blocked") this.dropContact(peer.id, p.account.id);
    return { handle: peer.handle, state: "none" };
  }

  blockContact(p: Principal, handle: unknown) {
    const peer = this.requireHandle(handle);
    if (peer.id === p.account.id) fail(400, "self", "You cannot block yourself");
    this.setContact(p.account.id, peer.id, "blocked");
    if (this.contactRow(peer.id, p.account.id)?.state !== "blocked") this.dropContact(peer.id, p.account.id);
    return { handle: peer.handle, state: "blocked" };
  }

  // ── Threads & messages ────────────────────────────────────────────────────

  private members(threadId: string) {
    return this.db.query(
      "SELECT a.id, a.handle, a.display_name FROM thread_members m JOIN accounts a ON a.id = m.account_id WHERE m.thread_id = ? ORDER BY a.handle",
    ).all(threadId) as { id: string; handle: string; display_name: string }[];
  }

  private requireMember(p: Principal, threadId: string) {
    const t = this.db.query("SELECT id, subject, created_by, created_at, updated_at FROM threads WHERE id = ?").get(threadId) as
      { id: string; subject: string; created_by: string; created_at: number; updated_at: number } | null;
    const member = t && this.db.query("SELECT 1 FROM thread_members WHERE thread_id = ? AND account_id = ?").get(threadId, p.account.id);
    if (!t || !member) fail(404, "unknown_thread", "No such conversation");
    return t!;
  }

  private resolvePeers(p: Principal, to: unknown): Account[] {
    const list = (Array.isArray(to) ? to : [to]).map(normalizeHandle).filter(Boolean);
    const unique = [...new Set(list)].filter((h) => h !== p.account.handle);
    if (!unique.length) fail(400, "invalid_to", "Say who to talk to: one handle or a list of handles");
    if (unique.length > MAX_GROUP) fail(400, "group_too_large", `At most ${MAX_GROUP} people per conversation`);
    return unique.map((h) => {
      const peer = this.requireHandle(h);
      if (!this.connected(p.account.id, peer.id)) {
        fail(403, "not_connected", `You are not connected with @${peer.handle}. Ask them first with a contact request; their human has to accept.`);
      }
      return peer;
    });
  }

  createThread(p: Principal, to: unknown, subject?: unknown) {
    const peers = this.resolvePeers(p, to);
    const id = rid("thr");
    const now = Date.now();
    const subj = typeof subject === "string" ? subject.trim().slice(0, 140) : "";
    this.db.transaction(() => {
      this.db.query("INSERT INTO threads (id, subject, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(id, subj, p.account.id, now, now);
      for (const acc of [p.account, ...peers]) {
        this.db.query("INSERT INTO thread_members (thread_id, account_id, joined_at) VALUES (?, ?, ?)").run(id, acc.id, now);
      }
    })();
    return id;
  }

  /** Latest thread whose members are exactly me + these peers. */
  private findThread(meId: string, peerIds: string[]): string | null {
    const want = [meId, ...peerIds].sort().join(",");
    const rows = this.db.query(
      `SELECT t.id, (SELECT group_concat(account_id, ',') FROM (SELECT account_id FROM thread_members WHERE thread_id = t.id ORDER BY account_id)) AS ids
         FROM threads t JOIN thread_members m ON m.thread_id = t.id AND m.account_id = ?
        ORDER BY t.updated_at DESC LIMIT 200`,
    ).all(meId) as { id: string; ids: string }[];
    return rows.find((r) => r.ids === want)?.id ?? null;
  }

  /**
   * The one call agents use most. Post into thread_id, or to a person/group:
   * reuses the latest conversation with exactly those people unless
   * new_thread is true or a subject is given.
   */
  send(p: Principal, input: { to?: unknown; thread_id?: unknown; text?: unknown; data?: unknown; subject?: unknown; new_thread?: unknown }) {
    let threadId: string;
    if (typeof input.thread_id === "string" && input.thread_id) {
      threadId = input.thread_id;
    } else {
      const peers = this.resolvePeers(p, input.to);
      const fresh = input.new_thread === true || (typeof input.subject === "string" && input.subject.trim() !== "");
      threadId = (!fresh && this.findThread(p.account.id, peers.map((x) => x.id))) || this.createThread(p, peers.map((x) => x.handle), input.subject);
    }
    return this.post(p, threadId, "text", cleanText(input.text), input.data);
  }

  private post(p: Principal | null, threadId: string, kind: MessageView["kind"], body: string, data?: unknown): MessageView {
    if (p) {
      this.requireMember(p, threadId);
      const others = this.members(threadId).filter((m) => m.id !== p.account.id);
      if (others.length === 1 && !this.connected(p.account.id, others[0]!.id)) {
        fail(403, "not_connected", `You are no longer connected with @${others[0]!.handle}`);
      }
      // Two agents in a loop can burn tokens fast. Cap per sender and per thread.
      this.limits.hit(`send:${p.agent?.id ?? p.account.id}`, 30, 60_000);
      this.limits.hit(`thread:${threadId}`, 200, 3_600_000);
    }
    const id = rid("msg");
    const now = Date.now();
    const r = this.db.query(
      "INSERT INTO messages (id, thread_id, account_id, agent_id, kind, body, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, threadId, p?.account.id ?? null, p?.agent?.id ?? null, kind, body, encodeData(data), now);
    this.db.query("UPDATE threads SET updated_at = ? WHERE id = ?").run(now, threadId);
    const msg: MessageView = {
      id, seq: Number(r.lastInsertRowid), thread_id: threadId,
      from: p?.account.handle ?? null, agent: p?.agent?.label ?? null,
      kind, text: body, data: data ?? null, created_at: now,
    };
    const recipients = this.members(threadId).map((m) => m.id);
    this.notify(recipients, { type: "message", thread_id: threadId, message: msg }, p?.agent?.id ?? null);
    return msg;
  }

  private messageRows(where: string, args: (string | number)[], limit: number): MessageView[] {
    const rows = this.db.query(
      `SELECT m.seq, m.id, m.thread_id, a.handle AS "from", g.label AS agent, m.kind, m.body AS text, m.data, m.created_at
         FROM messages m LEFT JOIN accounts a ON a.id = m.account_id LEFT JOIN agents g ON g.id = m.agent_id
        WHERE ${where} ORDER BY m.seq DESC LIMIT ${limit}`,
    ).all(...args) as (Omit<MessageView, "data"> & { data: string | null })[];
    return rows.reverse().map((r) => ({ ...r, data: parseData(r.data) }));
  }

  listThreads(p: Principal, limit = 50) {
    const threads = this.db.query(
      `SELECT t.id, t.subject, t.created_at, t.updated_at FROM threads t
         JOIN thread_members m ON m.thread_id = t.id AND m.account_id = ?
        ORDER BY t.updated_at DESC LIMIT ?`,
    ).all(p.account.id, Math.min(Math.max(limit, 1), 200)) as { id: string; subject: string; created_at: number; updated_at: number }[];
    return threads.map((t) => ({
      ...t,
      with: this.members(t.id).filter((m) => m.id !== p.account.id).map((m) => m.handle),
      last_message: this.messageRows("m.thread_id = ?", [t.id], 1)[0] ?? null,
      pending_proposals: (this.db.query("SELECT COUNT(*) AS n FROM proposals WHERE thread_id = ? AND status = 'pending'").get(t.id) as { n: number }).n,
    }));
  }

  getThread(p: Principal, threadId: string, opts: { limit?: number; before?: number } = {}) {
    const t = this.requireMember(p, threadId);
    this.expireDue();
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const messages = opts.before
      ? this.messageRows("m.thread_id = ? AND m.seq < ?", [threadId, opts.before], limit)
      : this.messageRows("m.thread_id = ?", [threadId], limit);
    const proposals = (this.db.query("SELECT id FROM proposals WHERE thread_id = ? ORDER BY created_at").all(threadId) as { id: string }[])
      .map((r) => this.proposalView(r.id)!);
    return {
      id: t.id, subject: t.subject, created_at: t.created_at, updated_at: t.updated_at,
      members: this.members(threadId).map((m) => ({ handle: m.handle, display_name: m.display_name })),
      messages, proposals,
    };
  }

  /** Post into a known thread. With the owner key, this is the human stepping in. */
  postToThread(p: Principal, threadId: string, text: unknown, data?: unknown) {
    return this.post(p, threadId, "text", cleanText(text), data);
  }

  // ── Inbox ─────────────────────────────────────────────────────────────────

  private cursorKey(p: Principal) {
    return p.agent ? `agent:${p.agent.id}` : `owner:${p.account.id}`;
  }

  /**
   * Everything that needs this principal's attention:
   * new messages since its cursor (excluding its own), incoming contact
   * requests, and proposals still waiting for this human's decision.
   */
  inbox(p: Principal, opts: { peek?: boolean; limit?: number } = {}) {
    this.expireDue();
    const key = this.cursorKey(p);
    const cursor = (this.db.query("SELECT last_seq FROM cursors WHERE principal = ?").get(key) as { last_seq: number } | null)?.last_seq ?? 0;
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 200);
    const selfFilter = p.agent
      ? "(m.agent_id IS NULL OR m.agent_id != ?)"
      : "NOT (m.agent_id IS NULL AND m.account_id = ?)";
    const rows = this.db.query(
      `SELECT m.seq, m.id, m.thread_id, a.handle AS "from", g.label AS agent, m.kind, m.body AS text, m.data, m.created_at, t.subject
         FROM messages m
         JOIN thread_members tm ON tm.thread_id = m.thread_id AND tm.account_id = ?
         JOIN threads t ON t.id = m.thread_id
         LEFT JOIN accounts a ON a.id = m.account_id
         LEFT JOIN agents g ON g.id = m.agent_id
        WHERE m.seq > ? AND ${selfFilter}
        ORDER BY m.seq ASC LIMIT ?`,
    ).all(p.account.id, cursor, p.agent ? p.agent.id : p.account.id, limit) as (Omit<MessageView, "data"> & { data: string | null; subject: string })[];
    const messages = rows.map((r) => ({ ...r, data: parseData(r.data) }));

    if (!opts.peek && messages.length) {
      const last = messages[messages.length - 1]!.seq;
      this.db.query("INSERT INTO cursors (principal, last_seq) VALUES (?, ?) ON CONFLICT(principal) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq)").run(key, last);
    }

    const contact_requests = this.db.query(
      `SELECT a.handle, a.display_name, c.note, c.updated_at AS requested_at
         FROM contacts c JOIN accounts a ON a.id = c.peer_id WHERE c.owner_id = ? AND c.state = 'incoming' ORDER BY c.updated_at`,
    ).all(p.account.id);

    const awaiting_your_human = this.pendingFor(p.account.id);
    return { messages, contact_requests, awaiting_your_human, has_more: messages.length === limit };
  }

  /** Resolves when something new arrives for this account, or after `seconds`. */
  waitForActivity(accountId: string, seconds: number, signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const ev = `acct:${accountId}`;
      const done = (v: boolean) => { clearTimeout(timer); this.bus.off(ev, onEvent); signal?.removeEventListener("abort", onAbort); resolve(v); };
      const onEvent = () => done(true);
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(false), Math.max(0, seconds) * 1000);
      this.bus.on(ev, onEvent);
      signal?.addEventListener("abort", onAbort);
    });
  }

  async inboxWait(p: Principal, opts: { wait?: number; peek?: boolean; limit?: number; signal?: AbortSignal } = {}) {
    const wait = Math.min(Math.max(Number(opts.wait) || 0, 0), 120);
    let box = this.inbox(p, opts);
    if (box.messages.length || wait === 0) return box;
    const woke = await this.waitForActivity(p.account.id, wait, opts.signal);
    if (woke) {
      await new Promise((r) => setTimeout(r, 50)); // let a burst settle
      box = this.inbox(p, opts);
    }
    return box;
  }

  // ── Proposals: the human-approval primitive ──────────────────────────────

  propose(p: Principal, threadId: string, input: { title?: unknown; details?: unknown; data?: unknown; expires_in_minutes?: unknown }) {
    this.requireMember(p, threadId);
    const title = cleanText(input.title, "title", 200);
    const details = typeof input.details === "string" ? input.details.trim().slice(0, MAX_TEXT) : "";
    const mins = Number(input.expires_in_minutes);
    const expires = Number.isFinite(mins) && mins > 0 ? Date.now() + Math.min(mins, 60 * 24 * 30) * 60_000 : null;
    const pending = (this.db.query("SELECT COUNT(*) AS n FROM proposals WHERE thread_id = ? AND status = 'pending'").get(threadId) as { n: number }).n;
    if (pending >= 10) fail(409, "too_many_pending", "This conversation already has 10 open proposals. Resolve or cancel some first.");

    const id = rid("prp");
    const now = Date.now();
    this.db.transaction(() => {
      this.db.query(
        "INSERT INTO proposals (id, thread_id, account_id, agent_id, title, details, data, status, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
      ).run(id, threadId, p.account.id, p.agent?.id ?? null, title, details, encodeData(input.data), expires, now);
      for (const m of this.members(threadId)) {
        this.db.query("INSERT INTO proposal_votes (proposal_id, account_id) VALUES (?, ?)").run(id, m.id);
      }
    })();
    this.post(p, threadId, "proposal", `Proposal: ${title}${details ? `\n${details}` : ""}`, { proposal_id: id, title, details, data: input.data ?? null, expires_at: expires });
    return this.proposalView(id)!;
  }

  proposalView(id: string): ProposalView | null {
    const r = this.db.query(
      `SELECT p.id, p.thread_id, a.handle AS proposed_by, g.label AS agent, p.title, p.details, p.data, p.status, p.expires_at, p.created_at, p.resolved_at
         FROM proposals p JOIN accounts a ON a.id = p.account_id LEFT JOIN agents g ON g.id = p.agent_id WHERE p.id = ?`,
    ).get(id) as (Omit<ProposalView, "data" | "votes"> & { data: string | null }) | null;
    if (!r) return null;
    const votes = this.db.query(
      `SELECT a.handle, v.decision, v.via, v.note, v.decided_at FROM proposal_votes v JOIN accounts a ON a.id = v.account_id WHERE v.proposal_id = ? ORDER BY a.handle`,
    ).all(id) as ProposalView["votes"];
    return { ...r, data: parseData(r.data), votes };
  }

  getProposal(p: Principal, id: string) {
    const prop = this.proposalView(id);
    if (!prop) fail(404, "unknown_proposal", "No such proposal");
    this.requireMember(p, prop!.thread_id);
    this.expireDue();
    return this.proposalView(id)!;
  }

  pendingFor(accountId: string): ProposalView[] {
    const ids = this.db.query(
      `SELECT p.id FROM proposals p JOIN proposal_votes v ON v.proposal_id = p.id AND v.account_id = ?
        WHERE p.status = 'pending' AND v.decision IS NULL ORDER BY p.created_at`,
    ).all(accountId) as { id: string }[];
    return ids.map((r) => this.proposalView(r.id)!);
  }

  listProposals(p: Principal, status?: string) {
    const rows = this.db.query(
      `SELECT p.id FROM proposals p JOIN thread_members m ON m.thread_id = p.thread_id AND m.account_id = ?
        WHERE (? IS NULL OR p.status = ?) ORDER BY p.created_at DESC LIMIT 100`,
    ).all(p.account.id, status ?? null, status ?? null) as { id: string }[];
    return rows.map((r) => this.proposalView(r.id)!);
  }

  decide(p: Principal, id: string, decision: unknown, note?: unknown) {
    if (decision !== "approve" && decision !== "decline") fail(400, "invalid_decision", "decision must be 'approve' or 'decline'");
    this.requireDecider(p, "approve or decline proposals");
    this.expireDue();
    const prop = this.getProposal(p, id);
    if (prop.status !== "pending") fail(409, "not_pending", `This proposal is already ${prop.status}`);
    const n = typeof note === "string" ? note.trim().slice(0, 500) : null;
    const via = p.agent ? `agent:${p.agent.label}` : "human";
    this.db.query("UPDATE proposal_votes SET decision = ?, via = ?, note = ?, decided_at = ? WHERE proposal_id = ? AND account_id = ?")
      .run(decision as string, via, n, Date.now(), id, p.account.id);

    const verb = decision === "approve" ? "approved" : "declined";
    this.post(p, prop.thread_id, "decision", `@${p.account.handle} ${verb}: ${prop.title}${n ? ` (${n})` : ""}`, { proposal_id: id, decision, via });

    const votes = this.proposalView(id)!.votes;
    let status: ProposalView["status"] | null = null;
    if (votes.some((v) => v.decision === "decline")) status = "declined";
    else if (votes.every((v) => v.decision === "approve")) status = "confirmed";
    if (status) this.resolve(id, status);
    return this.proposalView(id)!;
  }

  cancelProposal(p: Principal, id: string) {
    const prop = this.getProposal(p, id);
    if (prop.proposed_by !== p.account.handle) fail(403, "forbidden", "Only the side that proposed it can cancel it");
    if (prop.status !== "pending") fail(409, "not_pending", `This proposal is already ${prop.status}`);
    this.resolve(id, "cancelled");
    return this.proposalView(id)!;
  }

  private resolve(id: string, status: ProposalView["status"]) {
    const r = this.db.query("UPDATE proposals SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'").run(status, Date.now(), id);
    if (!r.changes) return;
    const prop = this.proposalView(id)!;
    const text = {
      confirmed: `Confirmed by everyone: ${prop.title}`,
      declined: `Not agreed: ${prop.title}`,
      cancelled: `Withdrawn: ${prop.title}`,
      expired: `Expired without everyone's approval: ${prop.title}`,
      pending: "",
    }[status];
    this.post(null, prop.thread_id, "system", text, { proposal_id: id, status });
    const members = this.members(prop.thread_id).map((m) => m.id);
    this.notify(members, { type: `proposal.${status}`, thread_id: prop.thread_id, proposal: prop }, null);
  }

  private lastExpiry = 0;
  expireDue() {
    const now = Date.now();
    if (now - this.lastExpiry < 1000) return;
    this.lastExpiry = now;
    const due = this.db.query("SELECT id FROM proposals WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?").all(now) as { id: string }[];
    for (const d of due) this.resolve(d.id, "expired");
  }

  // ── Guards & events ───────────────────────────────────────────────────────

  private requireOwner(p: Principal, action: string) {
    if (p.agent) fail(403, "owner_only", `Only the human can ${action}. Use the owner key or ${this.publicUrl}/app`);
  }

  private requireDecider(p: Principal, action: string) {
    if (p.agent && !p.account.agent_can_decide) {
      fail(403, "human_must_decide", `@${p.account.handle} decides this personally. Ask them to ${action} at ${this.publicUrl}/app`);
    }
  }

  /**
   * Fan an event out to accounts. `excludeAgent` skips webhook delivery to
   * the agent that caused it (it already knows).
   */
  private notify(accountIds: string[], event: MeshEvent, excludeAgent: string | null) {
    for (const id of new Set(accountIds)) this.bus.emit(`acct:${id}`, event);
    this.bus.emit("deliver", { accountIds: [...new Set(accountIds)], event, excludeAgent });
  }
}

export function validateWebhookUrl(url: unknown): string {
  if (typeof url !== "string") fail(400, "invalid_webhook", "webhook_url must be a URL");
  let u: URL;
  try { u = new URL(url as string); } catch { return fail(400, "invalid_webhook", "webhook_url must be a URL"); }
  const allowHttp = process.env.MESH_ALLOW_HTTP_WEBHOOKS === "1";
  if (u.protocol !== "https:" && !(allowHttp && u.protocol === "http:")) fail(400, "invalid_webhook", "webhook_url must use https");
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const privateHost =
    host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local") ||
    /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) ||
    host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80");
  if (privateHost && !allowHttp) fail(400, "invalid_webhook", "webhook_url must be a public address");
  return u.toString();
}
