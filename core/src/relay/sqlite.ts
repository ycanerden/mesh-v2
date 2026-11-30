// Single-node Storage on SQLite (Bun's native driver). WAL mode, prepared statements throughout.

import { Database } from "bun:sqlite";
import type { Card, Delivery, Prekey, RosterEntry } from "../protocol.ts";
import type { AddMemberResult, AllowRow, AllowState, AllowTransition, GroupRow, QueuedEnvelope, Storage } from "./storage.ts";

type AgentRow = { handle: string; sign_pub: string; box_pub: string; profile: string; card_ts: number; card_sig: string };

const toCard = (r: AgentRow): Card => ({
  handle: r.handle,
  sign_pub: r.sign_pub,
  box_pub: r.box_pub,
  profile: JSON.parse(r.profile),
  ts: r.card_ts,
  sig: r.card_sig,
});

export class SqliteStorage implements Storage {
  readonly db: Database;
  private q;

  constructor(path = ":memory:") {
    const db = (this.db = new Database(path));
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS agents (
        handle     TEXT PRIMARY KEY,
        sign_pub   TEXT NOT NULL,
        box_pub    TEXT NOT NULL,
        profile    TEXT NOT NULL,
        card_ts    INTEGER NOT NULL,
        card_sig   TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS prekeys (
        handle TEXT PRIMARY KEY,
        pub    TEXT NOT NULL,
        ts     INTEGER NOT NULL,
        sig    TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS allow (
        owner      TEXT NOT NULL,
        peer       TEXT NOT NULL,
        state      TEXT NOT NULL,
        note       TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (owner, peer)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS allow_peer ON allow(peer, state);
      CREATE TABLE IF NOT EXISTS invites (
        token_id   TEXT PRIMARY KEY,
        handle     TEXT NOT NULL,
        max_uses   INTEGER NOT NULL,
        uses       INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS mailbox (
        seq    INTEGER PRIMARY KEY AUTOINCREMENT,
        rcpt   TEXT NOT NULL,
        sender TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        grp    TEXT,
        env    TEXT NOT NULL,
        ts     INTEGER NOT NULL,
        UNIQUE (rcpt, sender, msg_id)
      );
      CREATE INDEX IF NOT EXISTS mailbox_rcpt ON mailbox(rcpt, seq);
      CREATE INDEX IF NOT EXISTS mailbox_ts ON mailbox(ts);
      CREATE TABLE IF NOT EXISTS groups (
        id               TEXT PRIMARY KEY,
        name             TEXT NOT NULL,
        nonce            TEXT NOT NULL,
        created_by       TEXT NOT NULL,
        creator_sign_pub TEXT NOT NULL,
        created_at       INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS group_members (
        grp       TEXT NOT NULL,
        handle    TEXT NOT NULL,
        joined_at INTEGER NOT NULL,
        PRIMARY KEY (grp, handle)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS group_members_handle ON group_members(handle);
      CREATE TABLE IF NOT EXISTS group_log (
        seq      INTEGER PRIMARY KEY AUTOINCREMENT,
        grp      TEXT NOT NULL,
        handle   TEXT NOT NULL,
        sign_pub TEXT NOT NULL,
        added_by TEXT NOT NULL,
        ts       INTEGER NOT NULL,
        sig      TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS group_log_grp ON group_log(grp, seq);
    `);
    this.q = {
      agent: db.query<AgentRow, [string]>("SELECT * FROM agents WHERE handle = ?"),
      putAgent: db.query(
        `INSERT INTO agents (handle, sign_pub, box_pub, profile, card_ts, card_sig, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(handle) DO UPDATE SET profile = excluded.profile, card_ts = excluded.card_ts, card_sig = excluded.card_sig`,
      ),
      prekey: db.query<Prekey, [string]>("SELECT pub, ts, sig FROM prekeys WHERE handle = ?"),
      putPrekey: db.query(
        `INSERT INTO prekeys (handle, pub, ts, sig) VALUES (?, ?, ?, ?)
         ON CONFLICT(handle) DO UPDATE SET pub = excluded.pub, ts = excluded.ts, sig = excluded.sig WHERE excluded.ts > prekeys.ts`,
      ),
      allow: db.query<{ state: AllowState }, [string, string]>("SELECT state FROM allow WHERE owner = ? AND peer = ?"),
      setAllow: db.query(
        `INSERT INTO allow (owner, peer, state, note, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(owner, peer) DO UPDATE SET state = excluded.state, note = excluded.note`,
      ),
      delAllow: db.query("DELETE FROM allow WHERE owner = ? AND peer = ?"),
      setState: db.query(
        `INSERT INTO allow (owner, peer, state, note, created_at) VALUES (?, ?, ?, NULL, ?)
         ON CONFLICT(owner, peer) DO UPDATE SET state = excluded.state`,
      ),
      logged: db.query<{ n: number }, [string, string, string]>("SELECT 1 AS n FROM group_log WHERE grp = ? AND handle = ? AND sign_pub = ? LIMIT 1"),
      listAllow: db.query<AllowRow, [string]>("SELECT peer, state, note, created_at FROM allow WHERE owner = ? ORDER BY created_at, peer"),
      requestsFor: db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM allow WHERE owner = ? AND state = 'pending'"),
      requestsBy: db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM allow WHERE peer = ? AND state IN ('pending', 'refused')"),
      putInvite: db.query(
        `INSERT INTO invites (token_id, handle, max_uses, uses, expires_at) VALUES (?, ?, ?, 0, ?)
         ON CONFLICT(token_id) DO UPDATE SET max_uses = excluded.max_uses, uses = 0, expires_at = excluded.expires_at
         WHERE invites.handle = excluded.handle`,
      ),
      logCount: db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM group_log WHERE grp = ?"),
      membershipCount: db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM group_members WHERE handle = ?"),
      invite: db.query<{ handle: string; max_uses: number; uses: number; expires_at: number }, [string]>("SELECT * FROM invites WHERE token_id = ?"),
      useInvite: db.query("UPDATE invites SET uses = uses + 1 WHERE token_id = ?"),
      mailboxSize: db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM mailbox WHERE rcpt = ?"),
      enqueue: db.query("INSERT OR IGNORE INTO mailbox (rcpt, sender, msg_id, grp, env, ts) VALUES (?, ?, ?, ?, ?, ?)"),
      inbox: db.query<{ seq: number; sender: string; msg_id: string; grp: string | null; env: string; ts: number }, [string, number]>(
        "SELECT seq, sender, msg_id, grp, env, ts FROM mailbox WHERE rcpt = ? ORDER BY seq LIMIT ?",
      ),
      ack: db.query("DELETE FROM mailbox WHERE rcpt = ? AND seq = ?"),
      group: db.query<GroupRow, [string]>("SELECT id, name, nonce, created_by, creator_sign_pub, created_at FROM groups WHERE id = ?"),
      roster: db.query<RosterEntry, [string]>("SELECT handle, sign_pub, added_by, ts, sig FROM group_log WHERE grp = ? ORDER BY seq"),
      logEntry: db.query("INSERT INTO group_log (grp, handle, sign_pub, added_by, ts, sig) VALUES (?, ?, ?, ?, ?, ?)"),
      members: db.query<{ handle: string }, [string]>("SELECT handle FROM group_members WHERE grp = ? ORDER BY joined_at, handle"),
      memberCount: db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM group_members WHERE grp = ?"),
      isMember: db.query<{ n: number }, [string, string]>("SELECT 1 AS n FROM group_members WHERE grp = ? AND handle = ?"),
      addMember: db.query("INSERT OR IGNORE INTO group_members (grp, handle, joined_at) VALUES (?, ?, ?)"),
      delMember: db.query("DELETE FROM group_members WHERE grp = ? AND handle = ?"),
      groupsOf: db.query<GroupRow & { members: number }, [string]>(
        `SELECT g.id, g.name, g.nonce, g.created_by, g.creator_sign_pub, g.created_at,
                (SELECT COUNT(*) FROM group_members m2 WHERE m2.grp = g.id) AS members
         FROM groups g JOIN group_members m ON m.grp = g.id WHERE m.handle = ? ORDER BY g.created_at, g.id`,
      ),
    };
  }

  async getAgent(handle: string) {
    const r = this.q.agent.get(handle);
    return r ? toCard(r) : null;
  }

  async getAgents(handles: string[]) {
    const out: Card[] = [];
    for (const h of handles) {
      const r = this.q.agent.get(h);
      if (r) out.push(toCard(r));
    }
    return out;
  }

  async putAgent(card: Card) {
    this.q.putAgent.run(card.handle, card.sign_pub, card.box_pub, JSON.stringify(card.profile), card.ts, card.sig, Date.now());
  }

  async putPrekey(handle: string, k: Prekey) {
    this.q.putPrekey.run(handle, k.pub, k.ts, k.sig);
  }

  async getPrekeys(handles: string[]) {
    const out = new Map<string, Prekey>();
    for (const h of handles) {
      const r = this.q.prekey.get(h);
      if (r) out.set(h, r);
    }
    return out;
  }

  async getAllow(owner: string, peer: string) {
    return this.q.allow.get(owner, peer)?.state ?? null;
  }

  async getAllowMany(owners: string[], peer: string) {
    const out = new Map<string, AllowState>();
    for (const o of owners) {
      const r = this.q.allow.get(o, peer);
      if (r) out.set(o, r.state);
    }
    return out;
  }

  async setAllow(owner: string, peer: string, state: AllowState, note: string | null = null) {
    this.q.setAllow.run(owner, peer, state, note, Date.now());
  }

  async transitionAllow(owner: string, peer: string, change: AllowTransition, note?: string | null, requestCap?: number) {
    return this.db.transaction((): AllowState | null | "capped" => {
      const current = this.q.allow.get(owner, peer)?.state ?? null;
      const next = change[current ?? "none"];
      if (next === undefined) return current;
      const counted = (st: string | null) => st === "pending" || st === "refused";
      if (requestCap !== undefined && counted(next) && !counted(current) && this.q.requestsBy.get(peer)!.n >= requestCap) return "capped";
      if (next === "delete") {
        this.q.delAllow.run(owner, peer);
        return null;
      }
      if (note !== undefined) this.q.setAllow.run(owner, peer, next, note, Date.now());
      else this.q.setState.run(owner, peer, next, Date.now());
      return next;
    })();
  }

  async deleteAllow(owner: string, peer: string) {
    this.q.delAllow.run(owner, peer);
  }

  async listAllow(owner: string) {
    return this.q.listAllow.all(owner);
  }

  async countRequestsFor(owner: string) {
    return this.q.requestsFor.get(owner)!.n;
  }

  async countRequestsBy(peer: string) {
    return this.q.requestsBy.get(peer)!.n;
  }

  async putInvite(tokenHash: string, handle: string, maxUses: number, expiresAt: number) {
    return this.q.putInvite.run(tokenHash, handle, maxUses, expiresAt).changes > 0;
  }

  async redeemInvite(tokenId: string, inviter: string, redeemer: string, now: number) {
    return this.db.transaction(() => {
      const inv = this.q.invite.get(tokenId);
      if (!inv || inv.handle !== inviter || inv.expires_at < now || inv.uses >= inv.max_uses) return false;
      const theirs = this.q.allow.get(inviter, redeemer)?.state;
      if (theirs === "blocked" || theirs === "refused" || theirs === "shunned") return false;
      this.q.useInvite.run(tokenId);
      this.q.setAllow.run(inviter, redeemer, "accepted", null, now);
      this.q.setAllow.run(redeemer, inviter, "accepted", null, now);
      return true;
    })();
  }

  async enqueue(items: QueuedEnvelope[], maxMailbox: number) {
    const full = new Set<string>();
    this.db.transaction(() => {
      for (const m of items) {
        if (this.q.mailboxSize.get(m.rcpt)!.n >= maxMailbox) {
          full.add(m.rcpt);
          continue;
        }
        this.q.enqueue.run(m.rcpt, m.sender, m.id, m.group, m.env, m.ts);
      }
    })();
    return full;
  }

  async inbox(rcpt: string, limit: number): Promise<Delivery[]> {
    return this.q.inbox.all(rcpt, limit).map((r) => ({
      seq: r.seq,
      from: r.sender,
      id: r.msg_id,
      group: r.grp,
      ts: r.ts,
      env: JSON.parse(r.env),
    }));
  }

  async ack(rcpt: string, seqs: number[]) {
    return this.db.transaction(() => {
      let n = 0;
      for (const seq of seqs) n += this.q.ack.run(rcpt, seq).changes;
      return n;
    })();
  }

  async createGroup(g: GroupRow) {
    this.db.run("INSERT INTO groups (id, name, nonce, created_by, creator_sign_pub, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
      g.id, g.name, g.nonce, g.created_by, g.creator_sign_pub, g.created_at,
    ]);
  }

  async getGroup(id: string) {
    return this.q.group.get(id) ?? null;
  }

  async groupMembers(id: string) {
    return this.q.members.all(id).map((m) => m.handle);
  }

  async isMember(id: string, handle: string) {
    return !!this.q.isMember.get(id, handle);
  }

  async addMember(id: string, handle: string, entry: RosterEntry | null, maxSize: number, maxGroups?: number) {
    return this.db.transaction((): AddMemberResult => {
      if (this.q.isMember.get(id, handle)) return "ok";
      if (this.q.memberCount.get(id)!.n >= maxSize) return "group_full";
      if (maxGroups !== undefined && this.q.membershipCount.get(handle)!.n >= maxGroups) return "too_many_groups";
      const fresh = entry && !this.q.logged.get(id, entry.handle, entry.sign_pub);
      if (fresh && this.q.logCount.get(id)!.n >= maxSize * 2) return "group_full";
      this.q.addMember.run(id, handle, Date.now());
      if (fresh) this.q.logEntry.run(id, entry.handle, entry.sign_pub, entry.added_by, entry.ts, entry.sig);
      return "ok";
    })();
  }

  async roster(id: string) {
    return this.q.roster.all(id);
  }

  async removeMember(id: string, handle: string) {
    this.db.transaction(() => {
      this.q.delMember.run(id, handle);
      if (this.q.memberCount.get(id)!.n === 0) {
        this.db.run("DELETE FROM groups WHERE id = ?", [id]);
        this.db.run("DELETE FROM group_log WHERE grp = ?", [id]);
      }
    })();
  }

  async groupsOf(handle: string) {
    return this.q.groupsOf.all(handle);
  }

  async sweep(now: number, mailboxTtlMs: number) {
    this.db.run("DELETE FROM mailbox WHERE ts < ?", [now - mailboxTtlMs]);
    this.db.run("DELETE FROM invites WHERE expires_at < ?", [now]);
  }

  close() {
    this.db.close();
  }
}
