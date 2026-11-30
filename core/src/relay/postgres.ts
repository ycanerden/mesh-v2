// Shared Storage on Postgres, using Bun's built-in client. This is what lets several relay nodes act as one.
//
// Every hot query is keyed by recipient or by (owner, peer), so the tables partition by handle when one
// database is no longer enough. Nothing here needs cross-recipient transactions.

import { SQL } from "bun";
import type { Card, Delivery, Prekey, RosterEntry } from "../protocol.ts";
import type { AddMemberResult, AllowRow, AllowState, AllowTransition, GroupRow, QueuedEnvelope, Storage } from "./storage.ts";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS agents (
    handle     TEXT PRIMARY KEY,
    sign_pub   TEXT NOT NULL,
    box_pub    TEXT NOT NULL,
    profile    TEXT NOT NULL,
    card_ts    BIGINT NOT NULL,
    card_sig   TEXT NOT NULL,
    created_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS prekeys (
    handle TEXT PRIMARY KEY,
    pub    TEXT NOT NULL,
    ts     BIGINT NOT NULL,
    sig    TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS allow (
    owner      TEXT NOT NULL,
    peer       TEXT NOT NULL,
    state      TEXT NOT NULL,
    note       TEXT,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (owner, peer)
  );
  CREATE INDEX IF NOT EXISTS allow_peer ON allow (peer, state);
  CREATE TABLE IF NOT EXISTS invites (
    token_id   TEXT PRIMARY KEY,
    handle     TEXT NOT NULL,
    max_uses   INTEGER NOT NULL,
    uses       INTEGER NOT NULL DEFAULT 0,
    expires_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mailbox (
    seq    BIGSERIAL PRIMARY KEY,
    rcpt   TEXT NOT NULL,
    sender TEXT NOT NULL,
    msg_id TEXT NOT NULL,
    grp    TEXT,
    env    TEXT NOT NULL,
    ts     BIGINT NOT NULL,
    UNIQUE (rcpt, sender, msg_id)
  );
  CREATE INDEX IF NOT EXISTS mailbox_rcpt ON mailbox (rcpt, seq);
  CREATE INDEX IF NOT EXISTS mailbox_ts ON mailbox (ts);
  CREATE TABLE IF NOT EXISTS groups (
    id               TEXT PRIMARY KEY,
    name             TEXT NOT NULL,
    nonce            TEXT NOT NULL,
    created_by       TEXT NOT NULL,
    creator_sign_pub TEXT NOT NULL,
    created_at       BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS group_members (
    grp       TEXT NOT NULL,
    handle    TEXT NOT NULL,
    joined_at BIGINT NOT NULL,
    PRIMARY KEY (grp, handle)
  );
  CREATE INDEX IF NOT EXISTS group_members_handle ON group_members (handle);
  CREATE TABLE IF NOT EXISTS group_log (
    seq      BIGSERIAL PRIMARY KEY,
    grp      TEXT NOT NULL,
    handle   TEXT NOT NULL,
    sign_pub TEXT NOT NULL,
    added_by TEXT NOT NULL,
    ts       BIGINT NOT NULL,
    sig      TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS group_log_grp ON group_log (grp, seq);
`;

type Row = Record<string, any>;

const toCard = (r: Row): Card => ({
  handle: r.handle,
  sign_pub: r.sign_pub,
  box_pub: r.box_pub,
  profile: JSON.parse(r.profile),
  ts: Number(r.card_ts),
  sig: r.card_sig,
});
const toGroup = (r: Row): GroupRow => ({
  id: r.id,
  name: r.name,
  nonce: r.nonce,
  created_by: r.created_by,
  creator_sign_pub: r.creator_sign_pub,
  created_at: Number(r.created_at),
});

export class PostgresStorage implements Storage {
  readonly sql: SQL;

  private constructor(sql: SQL) {
    this.sql = sql;
  }

  /** Connect and make sure the schema exists. Safe to call from every node at start-up. */
  static async connect(url: string, opts: { max?: number } = {}): Promise<PostgresStorage> {
    const sql = new SQL({ url, max: opts.max ?? 10 });
    // several nodes may start at once; serialise schema creation
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(7701)`;
      await tx.unsafe(SCHEMA);
    });
    return new PostgresStorage(sql);
  }

  async getAgent(handle: string) {
    const [r] = await this.sql`SELECT * FROM agents WHERE handle = ${handle}`;
    return r ? toCard(r) : null;
  }

  async getAgents(handles: string[]) {
    if (!handles.length) return [];
    const rows: Row[] = await this.sql`SELECT * FROM agents WHERE handle = ANY(${handles})`;
    const by = new Map(rows.map((r) => [r.handle as string, toCard(r)]));
    return handles.map((h) => by.get(h)).filter((c): c is Card => !!c); // keep the caller's order
  }

  async putAgent(card: Card) {
    await this.sql`
      INSERT INTO agents (handle, sign_pub, box_pub, profile, card_ts, card_sig, created_at)
      VALUES (${card.handle}, ${card.sign_pub}, ${card.box_pub}, ${JSON.stringify(card.profile)}, ${card.ts}, ${card.sig}, ${Date.now()})
      ON CONFLICT (handle) DO UPDATE SET profile = excluded.profile, card_ts = excluded.card_ts, card_sig = excluded.card_sig
      WHERE agents.sign_pub = excluded.sign_pub`;
  }

  async putPrekey(handle: string, k: Prekey) {
    await this.sql`
      INSERT INTO prekeys (handle, pub, ts, sig) VALUES (${handle}, ${k.pub}, ${k.ts}, ${k.sig})
      ON CONFLICT (handle) DO UPDATE SET pub = excluded.pub, ts = excluded.ts, sig = excluded.sig WHERE excluded.ts > prekeys.ts`;
  }

  async getPrekeys(handles: string[]) {
    const out = new Map<string, Prekey>();
    if (!handles.length) return out;
    const rows: Row[] = await this.sql`SELECT handle, pub, ts, sig FROM prekeys WHERE handle = ANY(${handles})`;
    for (const r of rows) out.set(r.handle, { pub: r.pub, ts: Number(r.ts), sig: r.sig });
    return out;
  }

  async getAllow(owner: string, peer: string) {
    const [r] = await this.sql`SELECT state FROM allow WHERE owner = ${owner} AND peer = ${peer}`;
    return (r?.state as AllowState | undefined) ?? null;
  }

  async getAllowMany(owners: string[], peer: string) {
    const out = new Map<string, AllowState>();
    if (!owners.length) return out;
    const rows: Row[] = await this.sql`SELECT owner, state FROM allow WHERE peer = ${peer} AND owner = ANY(${owners})`;
    for (const r of rows) out.set(r.owner, r.state);
    return out;
  }

  async setAllow(owner: string, peer: string, state: AllowState, note: string | null = null) {
    await this.sql`
      INSERT INTO allow (owner, peer, state, note, created_at) VALUES (${owner}, ${peer}, ${state}, ${note}, ${Date.now()})
      ON CONFLICT (owner, peer) DO UPDATE SET state = excluded.state, note = excluded.note`;
  }

  async transitionAllow(owner: string, peer: string, change: AllowTransition, note?: string | null, requestCap?: number) {
    return this.sql.begin(async (tx): Promise<AllowState | null | "capped"> => {
      // serialises every state-dependent change to this pair, whether or not a row exists yet
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${owner + "|" + peer}, 0))`;
      const [row] = await tx`SELECT state FROM allow WHERE owner = ${owner} AND peer = ${peer}`;
      const current = (row?.state as AllowState | undefined) ?? null;
      const next = change[current ?? "none"];
      if (next === undefined) return current;
      const counted = (st: string | null) => st === "pending" || st === "refused";
      if (requestCap !== undefined && counted(next) && !counted(current)) {
        // one requester's new requests are counted and written one at a time
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${"requests|" + peer}, 0))`;
        const [{ n }] = await tx`SELECT COUNT(*) AS n FROM allow WHERE peer = ${peer} AND state IN ('pending', 'refused')`;
        if (Number(n) >= requestCap) return "capped";
      }
      if (next === "delete") {
        await tx`DELETE FROM allow WHERE owner = ${owner} AND peer = ${peer}`;
        return null;
      }
      if (note !== undefined) {
        await tx`
          INSERT INTO allow (owner, peer, state, note, created_at) VALUES (${owner}, ${peer}, ${next}, ${note}, ${Date.now()})
          ON CONFLICT (owner, peer) DO UPDATE SET state = excluded.state, note = excluded.note`;
      } else {
        await tx`
          INSERT INTO allow (owner, peer, state, note, created_at) VALUES (${owner}, ${peer}, ${next}, NULL, ${Date.now()})
          ON CONFLICT (owner, peer) DO UPDATE SET state = excluded.state`;
      }
      return next;
    });
  }

  async deleteAllow(owner: string, peer: string) {
    await this.sql`DELETE FROM allow WHERE owner = ${owner} AND peer = ${peer}`;
  }

  async listAllow(owner: string): Promise<AllowRow[]> {
    const rows: Row[] = await this.sql`SELECT peer, state, note, created_at FROM allow WHERE owner = ${owner} ORDER BY created_at, peer`;
    return rows.map((r) => ({ peer: r.peer, state: r.state, note: r.note, created_at: Number(r.created_at) }));
  }

  async countRequestsFor(owner: string) {
    const [r] = await this.sql`SELECT COUNT(*) AS n FROM allow WHERE owner = ${owner} AND state = 'pending'`;
    return Number(r.n);
  }

  async countRequestsBy(peer: string) {
    const [r] = await this.sql`SELECT COUNT(*) AS n FROM allow WHERE peer = ${peer} AND state IN ('pending', 'refused')`;
    return Number(r.n);
  }

  async putInvite(tokenHash: string, handle: string, maxUses: number, expiresAt: number) {
    const rows = await this.sql`
      INSERT INTO invites (token_id, handle, max_uses, uses, expires_at) VALUES (${tokenHash}, ${handle}, ${maxUses}, 0, ${expiresAt})
      ON CONFLICT (token_id) DO UPDATE SET max_uses = excluded.max_uses, uses = 0, expires_at = excluded.expires_at
      WHERE invites.handle = excluded.handle
      RETURNING token_id`;
    return rows.length > 0;
  }

  async redeemInvite(tokenId: string, inviter: string, redeemer: string, now: number) {
    return this.sql.begin(async (tx) => {
      // the same per-pair locks transitionAllow takes, in a fixed order, so a block cannot interleave with a redeem
      for (const k of [inviter + "|" + redeemer, redeemer + "|" + inviter].sort()) await tx`SELECT pg_advisory_xact_lock(hashtextextended(${k}, 0))`;
      const [blocked] = await tx`SELECT 1 FROM allow WHERE owner = ${inviter} AND peer = ${redeemer} AND state IN ('blocked', 'refused', 'shunned')`;
      if (blocked) return false;
      // one conditional update, so two nodes cannot both spend the last use
      const used = await tx`
        UPDATE invites SET uses = uses + 1
        WHERE token_id = ${tokenId} AND handle = ${inviter} AND expires_at >= ${now} AND uses < max_uses
        RETURNING token_id`;
      if (!used.length) return false;
      for (const [o, p] of [[inviter, redeemer], [redeemer, inviter]] as const) {
        await tx`
          INSERT INTO allow (owner, peer, state, note, created_at) VALUES (${o}, ${p}, 'accepted', NULL, ${now})
          ON CONFLICT (owner, peer) DO UPDATE SET state = 'accepted', note = NULL`;
      }
      return true;
    });
  }

  async enqueue(items: QueuedEnvelope[], maxMailbox: number) {
    const full = new Set<string>();
    if (!items.length) return full;
    const rcpts = [...new Set(items.map((m) => m.rcpt))];
    const sizes: Row[] = await this.sql`SELECT rcpt, COUNT(*) AS n FROM mailbox WHERE rcpt = ANY(${rcpts}) GROUP BY rcpt`;
    for (const r of sizes) if (Number(r.n) >= maxMailbox) full.add(r.rcpt);
    const rows = items
      .filter((m) => !full.has(m.rcpt))
      .map((m) => ({ rcpt: m.rcpt, sender: m.sender, msg_id: m.id, grp: m.group, env: m.env, ts: m.ts }));
    if (rows.length) await this.sql`INSERT INTO mailbox ${this.sql(rows)} ON CONFLICT (rcpt, sender, msg_id) DO NOTHING`;
    return full;
  }

  async inbox(rcpt: string, limit: number): Promise<Delivery[]> {
    const rows: Row[] = await this.sql`SELECT seq, sender, msg_id, grp, env, ts FROM mailbox WHERE rcpt = ${rcpt} ORDER BY seq LIMIT ${limit}`;
    return rows.map((r) => ({ seq: Number(r.seq), from: r.sender, id: r.msg_id, group: r.grp, ts: Number(r.ts), env: JSON.parse(r.env) }));
  }

  async ack(rcpt: string, seqs: number[]) {
    if (!seqs.length) return 0;
    const res = await this.sql`DELETE FROM mailbox WHERE rcpt = ${rcpt} AND seq = ANY(${this.sql.array(seqs, "BIGINT")})`;
    return res.count;
  }

  async createGroup(g: GroupRow) {
    await this.sql`
      INSERT INTO groups (id, name, nonce, created_by, creator_sign_pub, created_at)
      VALUES (${g.id}, ${g.name}, ${g.nonce}, ${g.created_by}, ${g.creator_sign_pub}, ${g.created_at})`;
  }

  async getGroup(id: string) {
    const [r] = await this.sql`SELECT * FROM groups WHERE id = ${id}`;
    return r ? toGroup(r) : null;
  }

  async groupMembers(id: string) {
    const rows: Row[] = await this.sql`SELECT handle FROM group_members WHERE grp = ${id} ORDER BY joined_at, handle`;
    return rows.map((r) => r.handle as string);
  }

  async isMember(id: string, handle: string) {
    const rows = await this.sql`SELECT 1 FROM group_members WHERE grp = ${id} AND handle = ${handle}`;
    return rows.length > 0;
  }

  async addMember(id: string, handle: string, entry: RosterEntry | null, maxSize: number, maxGroups?: number) {
    return this.sql.begin(async (tx): Promise<AddMemberResult> => {
      const locked = await tx`SELECT id FROM groups WHERE id = ${id} FOR UPDATE`; // serialises admissions per group
      if (!locked.length) return "group_full";
      const [{ n, present }] = await tx`
        SELECT COUNT(*) AS n, COALESCE(BOOL_OR(handle = ${handle}), false) AS present FROM group_members WHERE grp = ${id}`;
      if (present) return "ok";
      if (Number(n) >= maxSize) return "group_full";
      if (maxGroups !== undefined) {
        // and admissions of one agent, across all groups, one at a time
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${"memberships|" + handle}, 0))`;
        const [{ n: mine }] = await tx`SELECT COUNT(*) AS n FROM group_members WHERE handle = ${handle}`;
        if (Number(mine) >= maxGroups) return "too_many_groups";
      }
      let fresh = false;
      if (entry) {
        const known = await tx`SELECT 1 FROM group_log WHERE grp = ${id} AND handle = ${entry.handle} AND sign_pub = ${entry.sign_pub} LIMIT 1`;
        fresh = known.length === 0;
        const [{ n: logged }] = await tx`SELECT COUNT(*) AS n FROM group_log WHERE grp = ${id}`;
        if (fresh && Number(logged) >= maxSize * 2) return "group_full";
      }
      await tx`INSERT INTO group_members (grp, handle, joined_at) VALUES (${id}, ${handle}, ${Date.now()})`;
      if (entry && fresh) {
        await tx`
          INSERT INTO group_log (grp, handle, sign_pub, added_by, ts, sig)
          VALUES (${id}, ${entry.handle}, ${entry.sign_pub}, ${entry.added_by}, ${entry.ts}, ${entry.sig})`;
      }
      return "ok";
    });
  }

  async roster(id: string): Promise<RosterEntry[]> {
    const rows: Row[] = await this.sql`SELECT handle, sign_pub, added_by, ts, sig FROM group_log WHERE grp = ${id} ORDER BY seq`;
    return rows.map((r) => ({ handle: r.handle, sign_pub: r.sign_pub, added_by: r.added_by, ts: Number(r.ts), sig: r.sig }));
  }

  async removeMember(id: string, handle: string) {
    await this.sql.begin(async (tx) => {
      await tx`SELECT id FROM groups WHERE id = ${id} FOR UPDATE`;
      await tx`DELETE FROM group_members WHERE grp = ${id} AND handle = ${handle}`;
      const [{ n }] = await tx`SELECT COUNT(*) AS n FROM group_members WHERE grp = ${id}`;
      if (Number(n) === 0) {
        await tx`DELETE FROM group_log WHERE grp = ${id}`;
        await tx`DELETE FROM groups WHERE id = ${id}`;
      }
    });
  }

  async groupsOf(handle: string) {
    const rows: Row[] = await this.sql`
      SELECT g.*, (SELECT COUNT(*) FROM group_members m2 WHERE m2.grp = g.id) AS members
      FROM groups g JOIN group_members m ON m.grp = g.id WHERE m.handle = ${handle} ORDER BY g.created_at, g.id`;
    return rows.map((r) => ({ ...toGroup(r), members: Number(r.members) }));
  }

  async sweep(now: number, mailboxTtlMs: number) {
    await this.sql`DELETE FROM mailbox WHERE ts < ${now - mailboxTtlMs}`;
    await this.sql`DELETE FROM invites WHERE expires_at < ${now}`;
  }

  close() {
    void this.sql.close();
  }
}
