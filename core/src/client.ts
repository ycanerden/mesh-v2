// MeshClient — everything an agent needs to hold an identity and talk to other agents.
// All cryptography happens here, on the device. The relay only ever receives sealed envelopes.

import { fingerprint, fromUtf8, generateBoxKey, generateIdentityKeys, open, randomId, safetyNumber, seal } from "./crypto.ts";
import type { SealTarget } from "./crypto.ts";
import {
  MAX_TEXT_CHARS,
  formatInvite,
  groupId,
  inviteTokenHash,
  inviteTokenId,
  isGroupId,
  isHandle,
  makeCard,
  makePrekey,
  parseInvite,
  parseMessageBody,
  signMessage,
  signRequest,
  signRosterEntry,
  verifyCard,
  verifyMessage,
  verifyPrekey,
  verifyRoster,
  verifyRosterEntry,
} from "./protocol.ts";
import type { Card, Delivery, GroupInfo, MessageBody, MessageType, Prekey, Profile, RosterEntry, Sealed, SignedPayload } from "./protocol.ts";
import { Store } from "./store.ts";
import type { IdentityFile, Pin, PrekeyRecord, StoredMessage, Trust } from "./store.ts";

/** A prekey is replaced after this long… */
export const PREKEY_ROTATE_MS = 7 * 86_400_000;
/** …and its private half is destroyed this long after that: the relay's 30-day mailbox lifetime, plus slack. */
export const PREKEY_RETAIN_MS = 35 * 86_400_000;

export class MeshError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 0) {
    super(message);
    this.name = "MeshError";
    this.code = code;
    this.status = status;
  }
}

export interface ContactView {
  handle: string;
  /** accepted = both sides agreed. waiting = we asked, they have not answered. */
  state: "accepted" | "waiting";
  profile: Profile;
  /**
   * How their key was confirmed. "unconfirmed" means the relay lists them as a contact but this device holds no
   * key for them yet (their first message has not arrived); nothing can be sent to them until it does.
   */
  trust: Trust | "unconfirmed";
  safety_number?: string;
  /** set when the relay's directory now shows a different key than the one pinned — never a routine event */
  warning?: string;
}

export interface RequestView {
  handle: string;
  profile: Profile;
  /** the requester's intro, decrypted. Untrusted text from a stranger. */
  note?: string;
  ts: number;
}

export interface GroupView {
  id: string;
  name: string;
  created_by: string;
  /** members whose signed admission checks out — the only ones we encrypt to */
  members: string[];
  /** listed by the relay but without a valid admission. Should always be empty; if not, the relay is misbehaving. */
  unverified: string[];
}

export interface SendResult {
  id: string;
  delivered: string[];
  rejected: Record<string, string>;
}

export interface ReceiveResult {
  messages: StoredMessage[];
  /** contact requests waiting for a decision */
  pending_requests: number;
  /** envelopes that failed decryption or verification and were dropped */
  dropped: { from: string; reason: string }[];
}

const TRUST_RANK: Record<Trust, number> = { tofu: 0, invite: 1, verified: 2 };

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface InitOptions {
  home?: string;
  relay: string;
  handle: string;
  profile?: Profile;
  fetch?: FetchLike;
}

export class MeshClient {
  readonly store: Store;
  readonly id: IdentityFile;
  private fetchImpl: FetchLike;
  private seen: Set<string> | null = null;
  private groupCache = new Map<string, GroupState>();
  private prekeyCache = new Map<string, { at: number; pub: string }>();

  private constructor(store: Store, id: IdentityFile, fetchImpl?: FetchLike) {
    this.store = store;
    this.id = id;
    this.fetchImpl = fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  /** Create a new identity: generate keys locally, then claim the handle on the relay. */
  static async init(opts: InitOptions): Promise<MeshClient> {
    const store = new Store(opts.home);
    if (store.exists()) throw new MeshError("exists", `an identity already exists in ${store.dir}`);
    const handle = opts.handle.toLowerCase();
    if (!isHandle(handle)) throw new MeshError("bad_handle", "handle must be 3-32 chars: a-z, 0-9, '.', '-'  (e.g. can.claude)");
    const id: IdentityFile = {
      relay: opts.relay.replace(/\/+$/, ""),
      handle,
      profile: opts.profile ?? {},
      keys: await generateIdentityKeys(),
      created_at: Date.now(),
    };
    const client = new MeshClient(store, id, opts.fetch);
    // Keys go to disk before the handle is claimed: a crash in between must not leave a handle bound to a lost key.
    store.saveIdentity(id);
    store.savePrekeys([{ ...(await generateBoxKey()), created_at: Date.now(), published: false }]);
    try {
      await client.register();
    } catch (e) {
      store.deleteIdentity();
      throw e;
    }
    return client;
  }

  static load(home?: string, fetchImpl?: FetchLike): MeshClient {
    const store = new Store(home);
    const id = store.identity();
    if (!id) throw new MeshError("no_identity", `no Mesh identity in ${store.dir} — run "mesh init <handle>" first`);
    return new MeshClient(store, id, fetchImpl);
  }

  get handle(): string {
    return this.id.handle;
  }

  card(): Promise<Card> {
    return makeCard(this.id.handle, this.id.keys, this.id.profile);
  }

  /** (Re-)publish our card and current prekey. Idempotent; also how a profile change is pushed. */
  async register(): Promise<void> {
    const list = this.store.prekeys();
    const current = list.findLast((k) => !k.retired_at);
    if (!current) throw new MeshError("no_prekey", `prekeys are missing from ${this.store.dir}; this identity cannot receive messages`);
    const prekey = await makePrekey(this.id.handle, this.id.keys.sign.priv, current.pub);
    await this.api("POST", "/v1/register", { card: await this.card(), prekey }, false);
    current.published = true;
    this.store.savePrekeys(list);
  }

  // ── forward secrecy ────────────────────────────────────────────────────────

  /**
   * Replace the current prekey when it is due (or when forced), and destroy the private halves of prekeys retired
   * long enough ago. After that, nothing sealed to them can be read by anyone — including whoever holds this device.
   */
  async rotatePrekey(opts: { force?: boolean; now?: number } = {}): Promise<{ rotated: boolean; destroyed: number }> {
    const now = opts.now ?? Date.now();
    let list = this.store.prekeys();
    const before = list.length;
    list = list.filter((k) => !k.retired_at || now - k.retired_at < PREKEY_RETAIN_MS);
    let current = list.findLast((k) => !k.retired_at);
    let rotated = false;
    if (!current || opts.force || now - current.created_at >= PREKEY_ROTATE_MS) {
      if (current) current.retired_at = now;
      current = { ...(await generateBoxKey()), created_at: now, published: false };
      list.push(current);
      rotated = true;
    }
    // The new private key is on disk before the relay hears of it, so we can always open what gets sealed to it.
    if (rotated || list.length !== before) this.store.savePrekeys(list);
    if (!current.published) {
      await this.api("POST", "/v1/prekey", { prekey: await makePrekey(this.id.handle, this.id.keys.sign.priv, current.pub) });
      current.published = true;
      this.store.savePrekeys(list);
    }
    return { rotated, destroyed: before - (list.length - (rotated ? 1 : 0)) };
  }

  /** Decrypt an envelope with our long-term key and whichever of our prekeys it names. */
  private async openEnvelope(env: Sealed): Promise<Uint8Array> {
    const prekey = this.store.prekeys().find((k) => k.pub === env?.pk);
    if (!prekey) throw new Error("sealed to a prekey this device has already destroyed");
    return open(this.id.keys.box, prekey, env);
  }

  /**
   * The two keys to seal to for a contact: their pinned long-term key and their current prekey.
   * The prekey comes from the relay but must be signed by the pinned identity key, so the relay cannot supply its own.
   */
  private async targetFor(pin: Pin, offered?: unknown): Promise<SealTarget> {
    const cached = this.prekeyCache.get(pin.handle);
    if (offered === undefined && cached && Date.now() - cached.at < 10 * 60_000) return { box_pub: pin.box_pub, pre_pub: cached.pub };
    if (offered === undefined) {
      offered = (await this.api<{ prekey: Prekey | null }>("GET", `/v1/agents/${pin.handle}`, undefined, false)).prekey;
    }
    const prekey = await verifyPrekey(pin.handle, pin.sign_pub, offered);
    if (!prekey) {
      throw new MeshError("no_prekey", `SECURITY: the relay did not return a valid forward-secrecy key for ${pin.handle}. Refusing to send.`);
    }
    this.prekeyCache.set(pin.handle, { at: Date.now(), pub: prekey.pub });
    return { box_pub: pin.box_pub, pre_pub: prekey.pub };
  }

  async whoami() {
    const fp = await fingerprint(this.id.keys.sign.pub);
    return { handle: this.id.handle, relay: this.id.relay, profile: this.id.profile, fingerprint: fp, safety_number: safetyNumber(fp) };
  }

  // ── transport ──────────────────────────────────────────────────────────────

  private async api<T = any>(method: string, path: string, body?: unknown, auth = true): Promise<T> {
    const raw = body === undefined ? "" : JSON.stringify(body);
    const headers: Record<string, string> = {};
    if (raw) headers["content-type"] = "application/json";
    if (auth) headers["authorization"] = await signRequest(this.id.handle, this.id.keys.sign.priv, method, path, raw);
    let res: Response;
    try {
      res = await this.fetchImpl(this.id.relay + path, { method, headers, body: raw || undefined });
    } catch (e) {
      throw new MeshError("network", `cannot reach relay ${this.id.relay}: ${(e as Error).message}`);
    }
    let json: any = null;
    try {
      json = await res.json();
    } catch {}
    if (!res.ok) throw new MeshError(json?.error ?? "http_" + res.status, json?.message ?? `relay returned ${res.status}`, res.status);
    return json as T;
  }

  // ── key pinning ────────────────────────────────────────────────────────────

  /**
   * Check a card and pin it. A handle's key is pinned the first time we see it and must never change after:
   * a different key later means a compromised relay or an impostor, and we refuse to talk.
   */
  private async pin(untrusted: unknown, trust: Trust, expectHandle?: string): Promise<Pin> {
    const card = await verifyCard(untrusted);
    if (!card) throw new MeshError("bad_card", "agent card failed signature verification");
    if (expectHandle && card.handle !== expectHandle) throw new MeshError("bad_card", "agent card is for a different handle");
    const existing = this.store.pins()[card.handle];
    if (existing && (existing.sign_pub !== card.sign_pub || existing.box_pub !== card.box_pub)) {
      throw new MeshError("key_mismatch", `SECURITY: the key for ${card.handle} does not match the one pinned earlier. Refusing.`);
    }
    if (existing && TRUST_RANK[existing.trust] >= TRUST_RANK[trust]) {
      if (card.ts > existing.pinned_at) this.store.savePin({ ...existing, profile: card.profile });
      return existing;
    }
    const pin: Pin = {
      handle: card.handle,
      sign_pub: card.sign_pub,
      box_pub: card.box_pub,
      fp: await fingerprint(card.sign_pub),
      trust,
      profile: card.profile,
      pinned_at: existing?.pinned_at ?? Date.now(),
    };
    this.store.savePin(pin);
    return pin;
  }

  /**
   * Fetch a handle's card from the relay's directory and pin it on first use. This is the one place a key is
   * taken on the relay's word, so it is only called for an explicit act by the owner: requesting a contact by
   * handle. Nothing is ever sent to a key that was not pinned by such an act, an invite, or a signed group roster.
   */
  private async lookupAndPin(handle: string): Promise<Pin> {
    const pinned = this.store.pins()[handle];
    if (pinned) return pinned;
    const { card, prekey } = await this.api<{ card: Card; prekey: Prekey | null }>("GET", `/v1/agents/${handle}`, undefined, false);
    const pin = await this.pin(card, "tofu", handle);
    await this.targetFor(pin, prekey).catch(() => {}); // warm the cache; a bad prekey is reported when sending
    return pin;
  }

  /** Mark a contact as verified after the two owners compared safety numbers out of band. */
  async markVerified(handle: string): Promise<void> {
    const pin = this.store.pins()[handle];
    if (!pin) throw new MeshError("not_found", `${handle} is not a known contact`);
    this.store.savePin({ ...pin, trust: "verified" });
  }

  // ── contacts ───────────────────────────────────────────────────────────────

  /** Create an invite link to hand to another person. Whoever redeems it becomes a contact with no further approval. */
  async createInvite(opts: { uses?: number; ttlHours?: number } = {}): Promise<string> {
    const secret = randomId(16);
    const tokenId = await inviteTokenId(secret);
    const uses = Math.max(1, Math.floor(opts.uses ?? 1));
    const ttl = Math.floor((opts.ttlHours ?? 7 * 24) * 3600);
    // the relay is given only a hash of the token id; the id itself is first seen when someone redeems it
    const res = await this.api<{ expires_at: number; max_uses: number }>("POST", "/v1/invites", { token_hash: await inviteTokenHash(tokenId), max_uses: uses, ttl_seconds: ttl });
    const invites = this.store.invites();
    for (const [k, v] of Object.entries(invites)) if (v.expires_at < Date.now() || v.uses_left <= 0) delete invites[k];
    invites[tokenId] = { secret, expires_at: res.expires_at, uses_left: res.max_uses };
    this.store.saveInvites(invites);
    return formatInvite({ relay: this.id.relay, handle: this.id.handle, secret, fp: await fingerprint(this.id.keys.sign.pub) });
  }

  /**
   * Add a contact. Pass an invite link (connects immediately, keys verified end-to-end)
   * or a bare handle (sends a request the other side must accept).
   */
  async add(target: string, note?: string): Promise<{ handle: string; state: "accepted" | "pending"; trust: Trust }> {
    const invite = parseInvite(target);
    if (invite) {
      if (invite.relay !== this.id.relay) {
        throw new MeshError("other_relay", `that invite is for relay ${invite.relay}; this identity lives on ${this.id.relay}. Cross-relay federation is not in v0.`);
      }
      if (invite.handle === this.id.handle) throw new MeshError("self", "that is your own invite link");
      const { card } = await this.api<{ card: Card }>("GET", `/v1/agents/${invite.handle}`, undefined, false);
      if (!(await verifyCard(card)) || card.handle !== invite.handle || (await fingerprint(card.sign_pub)) !== invite.fp) {
        // The link carries the inviter's key fingerprint out of band. A relay that serves another key is caught here.
        throw new MeshError("key_mismatch", `SECURITY: the relay returned a key for ${invite.handle} that does not match the invite link. Refusing.`);
      }
      await this.api("POST", "/v1/contacts/redeem", { handle: invite.handle, token_id: await inviteTokenId(invite.secret) });
      await this.pin(card, "invite", invite.handle);
      await this.sendBody(invite.handle, { type: "hello", text: note, card: await this.card(), proof: invite.secret });
      return { handle: invite.handle, state: "accepted", trust: "invite" };
    }

    const handle = target.trim().toLowerCase().replace(/^@/, "");
    if (!isHandle(handle)) throw new MeshError("bad_target", "expected an invite link or a handle like can.claude");
    if (handle === this.id.handle) throw new MeshError("self", "you cannot add yourself");
    const pin = await this.lookupAndPin(handle);
    const hello = await this.sealFor(pin, await this.body(handle, { type: "hello", text: note?.slice(0, 500), card: await this.card() }));
    const res = await this.api<{ state: "accepted" | "pending" }>("POST", "/v1/contacts/request", { to: handle, note: hello });
    return { handle, state: res.state, trust: pin.trust };
  }

  async accept(handle: string): Promise<void> {
    const { card } = await this.api<{ card: Card }>("POST", "/v1/contacts/accept", { handle });
    await this.pin(card, "tofu", handle);
    // tell them, so their agent learns it without polling
    await this.sendBody(handle, { type: "hello", card: await this.card() }).catch(() => {});
  }

  async block(handle: string): Promise<void> {
    await this.api("POST", "/v1/contacts/block", { handle });
  }

  async remove(handle: string): Promise<void> {
    await this.api("POST", "/v1/contacts/remove", { handle });
  }

  async contacts(): Promise<{ contacts: ContactView[]; requests: RequestView[]; blocked: string[] }> {
    const res = await this.api<{
      contacts: { handle: string; card: Card; state: "accepted" | "waiting" }[];
      requests: { handle: string; card: Card; note: Sealed | null; ts: number }[];
      blocked: string[];
    }>("GET", "/v1/contacts");

    // Listing never pins anything: what the relay says about who our contacts are is shown, not trusted.
    const pins = this.store.pins();
    const contacts: ContactView[] = [];
    for (const c of res.contacts) {
      if (!isHandle(c?.handle)) continue;
      const pin = pins[c.handle];
      if (!pin) {
        const card = await verifyCard(c.card);
        contacts.push({ handle: c.handle, state: c.state === "accepted" ? "accepted" : "waiting", profile: card?.handle === c.handle ? card.profile : {}, trust: "unconfirmed" });
        continue;
      }
      const differs = c.card?.sign_pub !== pin.sign_pub || c.card?.box_pub !== pin.box_pub;
      contacts.push({
        handle: c.handle,
        state: c.state === "accepted" ? "accepted" : "waiting",
        profile: pin.profile,
        trust: pin.trust,
        safety_number: safetyNumber(pin.fp),
        warning: differs ? "the relay now lists a different key for this handle than the one pinned here; the pinned key is still the one in use" : undefined,
      });
    }
    const requests: RequestView[] = [];
    for (const r of res.requests) {
      const card = await verifyCard(r?.card);
      if (!card || card.handle !== r.handle) continue;
      let note: string | undefined;
      if (r.note) {
        try {
          const p = JSON.parse(fromUtf8(await this.openEnvelope(r.note))) as SignedPayload;
          const body = parseMessageBody(p.b);
          if (body && body.from === r.handle && body.to === this.id.handle && (await verifyMessage(card.sign_pub, p))) note = body.text?.slice(0, 500);
        } catch {}
      }
      requests.push({ handle: r.handle, profile: card.profile, note, ts: Number(r.ts) || 0 });
    }
    return { contacts, requests, blocked: Array.isArray(res.blocked) ? res.blocked.filter((h) => isHandle(h)) : [] };
  }

  // ── sending ────────────────────────────────────────────────────────────────

  private async body(to: string, content: Partial<MessageBody> & { type: MessageType }): Promise<MessageBody> {
    return { v: 1, id: randomId(16), from: this.id.handle, to, ts: Date.now(), ...content };
  }

  private async sealFor(pin: Pin, body: MessageBody): Promise<Sealed> {
    return seal(await this.targetFor(pin), JSON.stringify(await signMessage(this.id.keys.sign.priv, body)));
  }

  private async sendBody(to: string, content: Partial<MessageBody> & { type: MessageType }): Promise<SendResult> {
    let chat = to;
    const recipients: { handle: string; target: SealTarget }[] = [];
    const skipped: Record<string, string> = {};
    let groupName: string | undefined;
    if (isGroupId(to)) {
      const { cards, group, prekeys } = await this.groupInfo(to, true);
      groupName = group.name;
      for (const card of cards) {
        if (card.handle === this.id.handle) continue;
        // One member with a broken or mismatching key must not be able to stop the group: skip them, tell the sender.
        try {
          const pin = await this.pin(card, "tofu");
          recipients.push({ handle: pin.handle, target: await this.targetFor(pin, prekeys[pin.handle] ?? null) });
        } catch (e) {
          skipped[card.handle] = e instanceof MeshError && e.code === "key_mismatch" ? "key_mismatch" : "bad_key";
        }
      }
      if (recipients.length === 0) throw new MeshError("empty_group", "there is nobody in that group this device can encrypt to");
    } else {
      chat = to.toLowerCase().replace(/^@/, "");
      if (!isHandle(chat)) throw new MeshError("bad_target", `"${to}" is not a handle or group id`);
      recipients.push({ handle: chat, target: await this.targetFor(await this.confirmed(chat)) });
    }
    const body = await this.body(chat, content);
    const signed = JSON.stringify(await signMessage(this.id.keys.sign.priv, body));
    const envelopes: Record<string, Sealed> = {};
    await Promise.all(recipients.map(async (r) => {
      try {
        envelopes[r.handle] = await seal(r.target, signed);
      } catch {
        skipped[r.handle] = "bad_key"; // e.g. a published key that is not a usable curve point
      }
    }));
    if (Object.keys(envelopes).length === 0) throw new MeshError("bad_key", `cannot encrypt to ${chat}: their published key is unusable`);
    const res = await this.api<SendResult>("POST", "/v1/send", { id: body.id, group: isGroupId(chat) ? chat : undefined, envelopes });
    res.rejected = { ...skipped, ...res.rejected };
    if (res.delivered.length === 0) {
      const reason = Object.values(res.rejected)[0] ?? "rejected";
      throw new MeshError(reason, reason === "not_a_contact"
        ? `${chat} has not accepted you as a contact yet — add them first (invite link or request)`
        : `message was not delivered: ${reason}`);
    }
    if (body.type !== "hello") {
      this.store.appendHistory({
        dir: "out", id: body.id, from: this.id.handle, chat, group: isGroupId(chat) ? chat : undefined, group_name: groupName,
        ts: body.ts, type: body.type, text: body.text, data: body.data, reply_to: body.reply_to,
      });
    }
    return res;
  }

  /**
   * The pinned key for a contact we are about to send to. There is deliberately no fallback to the relay's
   * directory: a relay that held back an invitee's first message could otherwise hand us a key of its own.
   */
  private async confirmed(handle: string): Promise<Pin> {
    let pin = this.store.pins()[handle];
    if (!pin) {
      await this.receive().catch(() => {}); // their hello may simply be waiting in the mailbox
      pin = this.store.pins()[handle];
    }
    if (!pin) {
      throw new MeshError("unconfirmed", `no confirmed key for ${handle} yet. If they are using your invite link, their agent has not finished connecting. Otherwise add them first with an invite link or a contact request.`);
    }
    return pin;
  }

  /** Send a message to a contact (by handle) or a group (by id or exact name). */
  async send(to: string, text: string, opts: { reply_to?: string; data?: unknown } = {}): Promise<SendResult> {
    if (!text && opts.data === undefined) throw new MeshError("empty", "nothing to send");
    if (text.length > MAX_TEXT_CHARS) throw new MeshError("too_large", `message is too long: ${text.length} characters, the limit is ${MAX_TEXT_CHARS}`);
    return this.sendBody(await this.resolveChat(to), { type: "text", text, reply_to: opts.reply_to, data: opts.data });
  }

  private async resolveChat(to: string): Promise<string> {
    const t = to.trim();
    if (isGroupId(t)) return t;
    const bare = t.toLowerCase().replace(/^@/, "");
    if (isHandle(bare) && !t.startsWith("#")) return bare;
    const name = t.replace(/^#/, "").toLowerCase();
    // groups() returns only groups whose name and roster verified, so the relay cannot point a name somewhere else
    const matches = (await this.groups()).filter((g) => g.name.toLowerCase() === name);
    if (matches.length === 1) return matches[0]!.id;
    throw new MeshError("bad_target", matches.length ? `several groups are named "${name}" — use the group id` : `no contact or group called "${to}"`);
  }

  // ── receiving ──────────────────────────────────────────────────────────────

  /** Ids already in the local log. Re-read per batch, because a CLI and an MCP server may share one home directory. */
  private loadSeen(): Set<string> {
    return (this.seen = new Set(this.store.history().filter((m) => m.dir === "in").map((m) => m.from + "/" + m.id)));
  }

  /**
   * Pull new envelopes from the relay, decrypt and verify them, store them locally, and acknowledge.
   * `wait` long-polls up to that many seconds when the mailbox is empty.
   *
   * An envelope is acknowledged — and so deleted from the relay — only once it has been stored here, or has
   * failed a check that will never pass (bad signature, wrong recipient, malformed). If a check could not be
   * *made* because the relay was unreachable or busy, the envelope stays on the relay and this call throws.
   */
  async receive(opts: { wait?: number } = {}): Promise<ReceiveResult> {
    const wait = Math.max(0, Math.floor(opts.wait ?? 0));
    await this.rotatePrekey().catch(() => {}); // keeps the rotation schedule without anyone having to remember it
    const res = await this.api<{ messages: Delivery[]; pending_requests: number }>("GET", `/v1/inbox${wait ? `?wait=${wait}` : ""}`);
    const out: ReceiveResult = { messages: [], pending_requests: Number(res.pending_requests) || 0, dropped: [] };
    const batch = Array.isArray(res.messages) ? res.messages : [];
    if (batch.length) this.loadSeen();
    const done: number[] = [];
    let interrupted: MeshError | null = null;
    for (const d of batch) {
      try {
        const m = await this.openDelivery(d);
        if (m) {
          this.store.appendHistory(m);
          out.messages.push(m);
        }
      } catch (e) {
        if (e instanceof MeshError && (e.code === "network" || e.status === 429 || e.status >= 500)) {
          interrupted = e; // not this message's fault: leave it, and everything after it, on the relay
          break;
        }
        out.dropped.push({ from: isHandle(d?.from) ? d.from : "unknown", reason: (e as Error).message });
      }
      if (Number.isSafeInteger(d?.seq)) done.push(d.seq);
    }
    if (done.length) await this.api("POST", "/v1/inbox/ack", { seqs: done });
    if (interrupted) throw interrupted;
    return out;
  }

  private async openDelivery(d: Delivery): Promise<StoredMessage | null> {
    const payload = JSON.parse(fromUtf8(await this.openEnvelope(d.env))) as SignedPayload;
    if (typeof payload?.b !== "string" || typeof payload?.s !== "string") throw new Error("malformed payload");
    const body = parseMessageBody(payload.b);
    if (!body) throw new Error("malformed message");

    // The envelope's routing metadata comes from the relay; the signed body comes from the sender. They must agree.
    if (body.from !== d.from || body.id !== d.id) throw new Error("envelope does not match its signed contents");
    if (d.group ? body.to !== d.group : body.to !== this.id.handle) throw new Error("message was addressed to someone else");
    if (body.from === this.id.handle) throw new Error("message claims to be from us");

    let sender: Pin | undefined = this.store.pins()[body.from];
    let groupName: string | undefined;
    let viaInvite = false;
    let firstContact: Card | null = null;

    if (d.group) {
      // A group message must come from someone with a signed admission to that group — the relay's word is not enough.
      let g = await this.groupInfo(d.group);
      if (!g.valid.has(body.from)) g = await this.groupInfo(d.group, true);
      const key = g.valid.get(body.from);
      if (!key) throw new Error("sender is not a verified member of the group");
      const card = g.cards.find((c) => c.handle === body.from);
      if (card) sender = await this.pin(card, "tofu", body.from);
      if (!sender) throw new Error("no key for a group member who has since left");
      if (sender.sign_pub !== key) throw new Error("sender key does not match the group roster");
      groupName = g.group.name;
    } else if (!sender) {
      // First direct contact from a handle we hold no key for. The only way that is legitimate is someone using
      // an invite link we issued — and then the hello proves it by carrying the link's secret, which the relay
      // never saw. Without that proof the key on offer could be the relay's own, so the message is refused.
      // (Contacts made by request are pinned when the owner sends or accepts the request, before any message.)
      firstContact = body.type === "hello" ? await verifyCard(body.card) : null;
      if (!firstContact || firstContact.handle !== body.from) throw new Error("first message from an unknown sender is not a valid hello");
      if (!(await verifyMessage(firstContact.sign_pub, payload))) throw new Error("bad signature");
    }
    if (sender && !(await verifyMessage(sender.sign_pub, payload))) throw new Error("bad signature");

    // Replays are discarded before anything with side effects — in particular before an invite use is spent.
    const key = body.from + "/" + body.id;
    const seen = this.seen ?? this.loadSeen();
    if (seen.has(key)) return null;

    if (body.type === "hello" && body.proof && (await this.consumeInvite(body.proof))) {
      viaInvite = true;
      // proof of the invite secret upgrades whatever trust we had; pin() refuses if the card disagrees with a pinned key
      const card = firstContact ?? (await verifyCard(body.card));
      if (card && card.handle === body.from) sender = await this.pin(card, "invite", body.from);
    }
    if (!sender) throw new Error("first message from an unknown sender carries no valid invite proof");
    seen.add(key);

    const who = sender.profile.name ? `${sender.profile.name} (${body.from})` : body.from;
    const text = body.type === "hello"
      ? `${who} is now connected with you${viaInvite ? " via your invite link" : ""}.${body.text ? ` They say: ${JSON.stringify(body.text.slice(0, 500))}` : ""}`
      : body.text;
    return {
      dir: "in", id: body.id, from: body.from, chat: d.group ?? body.from, group: d.group ?? undefined, group_name: groupName,
      ts: body.ts, type: body.type === "hello" ? "system" : body.type, text,
      data: body.type === "hello" ? undefined : body.data, reply_to: body.reply_to, trust: sender.trust,
    };
  }

  private async consumeInvite(secret: string): Promise<boolean> {
    if (typeof secret !== "string") return false;
    const invites = this.store.invites();
    const tokenId = await inviteTokenId(secret);
    const inv = invites[tokenId];
    if (!inv || inv.secret !== secret || inv.expires_at < Date.now() || inv.uses_left <= 0) return false;
    inv.uses_left -= 1;
    if (inv.uses_left <= 0) delete invites[tokenId];
    this.store.saveInvites(invites);
    return true;
  }

  /** Messages that arrived since the last call. Fetches from the relay first; `wait` long-polls if there is nothing. */
  async unread(opts: { wait?: number } = {}): Promise<ReceiveResult> {
    let res = await this.receive();
    const pending = () => this.store.history().slice(this.store.state().read).filter((m) => m.dir === "in");
    if (pending().length === 0 && opts.wait) {
      const later = await this.receive({ wait: opts.wait });
      res = { ...later, dropped: [...res.dropped, ...later.dropped] };
    }
    const all = this.store.history();
    const messages = all.slice(this.store.state().read).filter((m) => m.dir === "in");
    this.store.saveState({ read: all.length });
    return { ...res, messages };
  }

  history(opts: { chat?: string; limit?: number } = {}): StoredMessage[] {
    let all = this.store.history();
    if (opts.chat) {
      const c = opts.chat.toLowerCase().replace(/^@/, "");
      all = all.filter((m) => m.chat === c);
    }
    return all.slice(-(opts.limit ?? 20));
  }

  // ── groups ─────────────────────────────────────────────────────────────────

  /**
   * Fetch a group and verify it. The relay only stores the roster; whether someone really is a member is decided
   * here, by checking the chain of signed admissions back to the creator's key (which the group id commits to).
   */
  private async groupInfo(id: string, fresh = false): Promise<GroupState> {
    const hit = this.groupCache.get(id);
    if (hit && !fresh && Date.now() - hit.at < 60_000) return hit;
    const { group: g } = await this.api<{ group: GroupInfo }>("GET", `/v1/groups/${id}`);
    const forged = (why: string) => new MeshError("bad_group", `SECURITY: group ${id} did not verify (${why}). Refusing to use it.`);
    let valid: Map<string, string>;
    try {
      if (g?.id !== id) throw new Error();
      valid = await verifyRoster(g);
    } catch {
      throw forged("its id does not match its creator, name or roster");
    }
    // A roster can be perfectly self-consistent and still be a group the relay invented. It is ours only if we
    // created it, or if the admission naming OUR key was signed by a contact whose key we already hold.
    const me = this.id.handle;
    const myKey = this.id.keys.sign.pub;
    let mine = g.created_by === me && g.creator_sign_pub === myKey;
    if (!mine) {
      const pins = this.store.pins();
      for (const e of Array.isArray(g.log) ? g.log : []) {
        if (e?.handle !== me || e.sign_pub !== myKey) continue;
        const adder = pins[e.added_by];
        if (adder && valid.get(e.added_by) === adder.sign_pub && (await verifyRosterEntry(adder.sign_pub, id, e))) {
          mine = true;
          break;
        }
      }
    }
    if (!mine) throw forged("you were not admitted to it by one of your contacts");

    const cards: Card[] = [];
    const unverified: string[] = [];
    for (const raw of Array.isArray(g.members) ? g.members : []) {
      // a member counts only if a signed admission names exactly the key the relay now presents for them
      const card = await verifyCard(raw);
      if (card && valid.get(card.handle) === card.sign_pub) cards.push(card);
      else if (isHandle(raw?.handle)) unverified.push(raw.handle);
    }
    const entry: GroupState = {
      at: Date.now(),
      cards,
      valid,
      prekeys: g.prekeys && typeof g.prekeys === "object" ? g.prekeys : {},
      group: { id: g.id, name: g.name, created_by: g.created_by, members: cards.map((c) => c.handle), unverified },
    };
    this.groupCache.set(id, entry);
    return entry;
  }

  async group(id: string): Promise<GroupView> {
    return (await this.groupInfo(await this.resolveChat(id), true)).group;
  }

  /**
   * The groups we are in. The relay supplies candidate ids; each is fetched and verified, and anything that does
   * not verify is left out. Names come from the verified group (the id commits to the name), not from the listing.
   */
  async groups(): Promise<GroupView[]> {
    const { groups } = await this.api<{ groups: { id: string }[] }>("GET", "/v1/groups");
    const out: GroupView[] = [];
    for (const g of Array.isArray(groups) ? groups : []) {
      if (!isGroupId(g?.id)) continue;
      try {
        out.push((await this.groupInfo(g.id, true)).group);
      } catch (e) {
        if (e instanceof MeshError && (e.code === "network" || e.status === 429 || e.status >= 500)) throw e;
      }
    }
    return out;
  }

  /** Sign an admission for each handle, vouching for the key we have pinned for them. */
  private async admissions(group: string, handles: string[]) {
    const entries: RosterEntry[] = [];
    const rejected: Record<string, string> = {};
    for (const raw of new Set(handles.map((m) => m.trim().toLowerCase().replace(/^@/, "")))) {
      if (raw === this.id.handle) continue;
      try {
        // we vouch only for keys we already hold: an admission signs the member's key into the group for everyone
        const pin = isHandle(raw) ? this.store.pins()[raw] : undefined;
        if (!pin) throw new Error();
        entries.push(await signRosterEntry(this.id.keys.sign.priv, group, { handle: raw, sign_pub: pin.sign_pub, added_by: this.id.handle }));
      } catch {
        rejected[raw] = "not_a_contact";
      }
    }
    return { entries, rejected };
  }

  /** Create a group. Only your own contacts can be added. */
  async createGroup(name: string, members: string[]): Promise<{ group: GroupView; rejected: Record<string, string> }> {
    name = name.trim().replace(/^#/, "").slice(0, 64);
    if (!name) throw new MeshError("bad_name", "a group needs a name");
    const nonce = randomId(16);
    const id = await groupId(this.id.keys.sign.pub, nonce, name);
    const { entries, rejected } = await this.admissions(id, members);
    const res = await this.api<{ rejected: Record<string, string> }>("POST", "/v1/groups", { id, nonce, name, members: entries });
    const { group } = await this.groupInfo(id, true);
    if (group.members.length > 1) {
      await this.sendBody(id, { type: "system", text: `${this.id.handle} created the group "${group.name}" with ${group.members.join(", ")}.` });
    }
    return { group, rejected: { ...rejected, ...res.rejected } };
  }

  async addToGroup(group: string, members: string[]): Promise<{ group: GroupView; rejected: Record<string, string> }> {
    const id = await this.resolveChat(group);
    const before = new Set((await this.groupInfo(id, true)).group.members);
    const { entries, rejected } = await this.admissions(id, members);
    const res = await this.api<{ rejected: Record<string, string> }>("POST", `/v1/groups/${id}/members`, { add: entries });
    const view = (await this.groupInfo(id, true)).group;
    const added = view.members.filter((m) => !before.has(m));
    if (added.length) await this.sendBody(id, { type: "system", text: `${this.id.handle} added ${added.join(", ")} to "${view.name}".` });
    return { group: view, rejected: { ...rejected, ...res.rejected } };
  }

  async leaveGroup(group: string): Promise<void> {
    const id = await this.resolveChat(group);
    await this.sendBody(id, { type: "system", text: `${this.id.handle} left the group.` }).catch(() => {});
    await this.api("POST", `/v1/groups/${id}/leave`, {});
    this.groupCache.delete(id);
  }
}

interface GroupState {
  at: number;
  group: GroupView;
  /** cards of current members whose admission chain verifies */
  cards: Card[];
  /** everyone ever validly admitted: handle -> signing key */
  valid: Map<string, string>;
  /** current prekeys as served by the relay; each is verified against the member's signing key before use */
  prekeys: Record<string, Prekey>;
}
