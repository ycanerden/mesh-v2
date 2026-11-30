// The relay's only stateful dependencies, as interfaces.
//
// A relay node is otherwise stateless: requests are authenticated by signature, not by session, so any node
// can serve any request. To run more than one node, implement these two interfaces against shared services:
//
//   Storage  ->  Postgres (postgres.ts).   Every mailbox query is keyed by recipient, so the mailbox
//                partitions cleanly by recipient handle.
//   Bus      ->  Redis pub/sub (redis.ts). Wakes a long-poll that is parked on another node.
//   Limiter  ->  Redis (redis.ts).         Rate limits and the replay window, shared by all nodes.
//
// sqlite.ts and the in-memory classes below are the single-node versions of the same three.

import type { Card, Delivery, Prekey, RosterEntry } from "../protocol.ts";

/**
 * allow(owner, peer): does OWNER accept messages from PEER?
 *
 *   accepted   yes
 *   pending    PEER asked; OWNER has not decided
 *   blocked    OWNER blocked a PEER it had accepted. PEER's messages are dropped but look delivered.
 *   refused    OWNER blocked a PEER whose request was outstanding. To PEER it stays an unanswered request,
 *              and still counts as one against PEER's cap.
 *   shunned    OWNER blocked a PEER that had not asked (or has since withdrawn). To PEER there is nothing at all.
 *
 * The rule that keeps consent sound: a row only ever becomes "accepted" through OWNER's own signed request.
 * Nothing PEER does can move it there.
 */
export type AllowState = "accepted" | "pending" | "blocked" | "refused" | "shunned";

export type AddMemberResult = "ok" | "group_full" | "too_many_groups";

/** What a state (or the absence of a row) should become. States not listed are left alone. */
export type AllowTransition = Partial<Record<AllowState | "none", AllowState | "delete">>;

export interface AllowRow {
  peer: string;
  state: AllowState;
  /** sealed intro note attached to a pending request (opaque JSON) */
  note: string | null;
  created_at: number;
}

export interface GroupRow {
  id: string;
  name: string;
  nonce: string;
  created_by: string;
  creator_sign_pub: string;
  created_at: number;
}

export interface QueuedEnvelope {
  rcpt: string;
  sender: string;
  id: string;
  group: string | null;
  /** serialized sealed envelope — opaque to the relay */
  env: string;
  ts: number;
}

export interface Storage {
  // agents
  getAgent(handle: string): Promise<Card | null>;
  getAgents(handles: string[]): Promise<Card[]>;
  /** Insert, or refresh the profile/signature of an existing card. Keys never change. */
  putAgent(card: Card): Promise<void>;

  /** Publish an agent's current prekey, replacing the previous one. Ignored if it is not newer. */
  putPrekey(handle: string, prekey: Prekey): Promise<void>;
  getPrekeys(handles: string[]): Promise<Map<string, Prekey>>;

  // consent graph
  getAllow(owner: string, peer: string): Promise<AllowState | null>;
  /** For one sender, the state each of `owners` holds towards it. Missing = no relationship. */
  getAllowMany(owners: string[], peer: string): Promise<Map<string, AllowState>>;
  setAllow(owner: string, peer: string, state: AllowState, note?: string | null): Promise<void>;
  /**
   * Read a row and change it in one atomic step, according to its current state. Returns the state afterwards
   * (null if there is no row). Every change to a row that depends on what the row currently says goes through
   * here: a read followed by a separate write would let, say, a block that lands in between be overwritten.
   * `note` is stored when given.
   *
   * With `requestCap`, a change that would give PEER one more open request (a row going from nothing or shunned to
   * pending or refused) is refused with "capped" when PEER already has that many — checked in the same atomic
   * step, so a burst of parallel requests cannot slip past the cap.
   */
  transitionAllow(owner: string, peer: string, change: AllowTransition, note?: string | null, requestCap?: number): Promise<AllowState | null | "capped">;
  deleteAllow(owner: string, peer: string): Promise<void>;
  listAllow(owner: string): Promise<AllowRow[]>;
  /** requests waiting on `owner` to decide */
  countRequestsFor(owner: string): Promise<number>;
  /** requests `peer` has sent that are unanswered from its point of view (pending or refused) */
  countRequestsBy(peer: string): Promise<number>;

  // invites
  /** Store an invite under the hash of its token id. false if that hash already belongs to another agent. */
  putInvite(tokenHash: string, handle: string, maxUses: number, expiresAt: number): Promise<boolean>;
  /** Atomically: check the invite is live and the redeemer is not blocked, count the use, connect both sides. */
  redeemInvite(tokenHash: string, inviter: string, redeemer: string, now: number): Promise<boolean>;

  // mailbox
  /** Queue envelopes. Idempotent on (rcpt, sender, id). Returns the recipients whose mailbox was full. */
  enqueue(items: QueuedEnvelope[], maxMailbox: number): Promise<Set<string>>;
  inbox(rcpt: string, limit: number): Promise<Delivery[]>;
  /**
   * Delete exactly these delivered envelopes. Acknowledgement is by id, never "everything up to N": on a
   * concurrent store an older sequence number can become visible after a newer one was already read.
   */
  ack(rcpt: string, seqs: number[]): Promise<number>;

  // groups
  createGroup(group: GroupRow): Promise<void>;
  getGroup(id: string): Promise<GroupRow | null>;
  /** current members */
  groupMembers(id: string): Promise<string[]>;
  isMember(id: string, handle: string): Promise<boolean>;
  /**
   * Admit a member and append their signed roster entry (null for the creator). An identity that already has an
   * entry in the log is re-admitted without a new one — the old signature still proves it — so cycling a member
   * in and out costs nothing. false if the group is at `maxSize`, or 2 x `maxSize` distinct identities have ever
   * been admitted: the log is downloaded and verified by every member, so it cannot be unbounded.
   *
   * With `maxGroups`, admission is refused with "too_many_groups" when the member is already in that many — again
   * counted and written in one atomic step.
   */
  addMember(id: string, handle: string, entry: RosterEntry | null, maxSize: number, maxGroups?: number): Promise<AddMemberResult>;
  /** The append-only admission log, oldest first. Entries outlive membership so later chains stay verifiable. */
  roster(id: string): Promise<RosterEntry[]>;
  /** Removes the member; deletes the group when it becomes empty. */
  removeMember(id: string, handle: string): Promise<void>;
  groupsOf(handle: string): Promise<(GroupRow & { members: number })[]>;

  /** Drop expired envelopes and invites. */
  sweep(now: number, mailboxTtlMs: number): Promise<void>;
  close(): void;
}

/** Cross-node wakeups for parked long-polls. */
export interface Bus {
  /** Something new is waiting for `handle`. */
  publish(handle: string): void;
  /** Resolve when something is published for `handle`, the timeout passes, or the signal aborts. */
  wait(handle: string, ms: number, signal?: AbortSignal): Promise<void>;
  close(): void;
}

export class MemoryBus implements Bus {
  private waiters = new Map<string, Set<() => void>>();

  publish(handle: string) {
    const set = this.waiters.get(handle);
    if (!set) return;
    this.waiters.delete(handle);
    for (const fn of set) fn();
  }

  wait(handle: string, ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      let set = this.waiters.get(handle);
      if (!set) this.waiters.set(handle, (set = new Set()));
      const mine = set;
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        mine.delete(done);
        if (mine.size === 0 && this.waiters.get(handle) === mine) this.waiters.delete(handle);
        resolve();
      };
      const timer = setTimeout(done, ms);
      mine.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  /** number of parked long-polls — useful for metrics */
  get size(): number {
    let n = 0;
    for (const s of this.waiters.values()) n += s.size;
    return n;
  }

  close() {
    for (const h of [...this.waiters.keys()]) this.publish(h);
  }
}

/** Rate limits and single-use checks. Shared across nodes in a cluster, or the limits multiply by the node count. */
export interface Limiter {
  /** Count `cost` against `key` in the current window. false when that would exceed `max`. max <= 0 disables. */
  hit(key: string, max: number, windowMs: number, cost?: number): Promise<boolean>;
  /** true the first time `key` is seen within `ttlMs`, false after. Used to make signed writes single-use. */
  once(key: string, ttlMs: number): Promise<boolean>;
  close(): void;
}

export class MemoryLimiter implements Limiter {
  private windows = new Map<string, { start: number; n: number }>();
  private used = new Map<string, number>();
  private timer: ReturnType<typeof setInterval>;

  constructor() {
    this.timer = setInterval(() => this.sweep(), 60_000);
    this.timer.unref?.();
  }

  async hit(key: string, max: number, windowMs: number, cost = 1) {
    if (max <= 0) return true;
    const now = Date.now();
    let w = this.windows.get(key);
    if (!w || now - w.start >= windowMs) this.windows.set(key, (w = { start: now, n: 0 }));
    if (w.n + cost > max) return false;
    w.n += cost;
    return true;
  }

  async once(key: string, ttlMs: number) {
    const now = Date.now();
    const exp = this.used.get(key);
    if (exp !== undefined && exp > now) return false;
    this.used.set(key, now + ttlMs);
    return true;
  }

  sweep(now = Date.now()) {
    for (const [k, w] of this.windows) if (now - w.start > 3_600_000) this.windows.delete(k);
    for (const [k, exp] of this.used) if (exp < now) this.used.delete(k);
  }

  close() {
    clearInterval(this.timer);
  }
}
