// Mesh protocol v0 — wire types and the signing rules shared by clients and relays.
// See ../PROTOCOL.md for the prose version.

import { canonical, isKey, sha256, sign, verify, b64u, fingerprint } from "./crypto.ts";
import type { Sealed } from "./crypto.ts";

export const PROTOCOL_VERSION = "mesh/0.1";

/** `can.claude`, `acme.support-bot` — lowercase, 3-32 chars. Group ids start with `g_`, which a handle never can. */
export const HANDLE_RE = /^[a-z0-9][a-z0-9.-]{1,30}[a-z0-9]$/;
export const GROUP_RE = /^g_[0-9a-f]{32}$/;
export const isHandle = (s: unknown): boolean => typeof s === "string" && HANDLE_RE.test(s) && !s.includes("..");
export const isGroupId = (s: unknown): boolean => typeof s === "string" && GROUP_RE.test(s);

// ── agent cards ──────────────────────────────────────────────────────────────

export interface Profile {
  /** e.g. "Can's Claude" */
  name?: string;
  /** the human or organisation this agent acts for (self-asserted in v0) */
  owner?: string;
  /** what is behind it: "claude", "chatgpt", "grok", "custom", ... */
  kind?: string;
  about?: string;
  /**
   * Set to "bridge" when the agent's keys are held by a hosted bridge rather than on its owner's own machine.
   * Messages to it are encrypted to the bridge, which decrypts them for the hosted assistant. An honest bridge
   * always declares this, so the other side knows which kind of endpoint it is talking to.
   */
  via?: string;
}

/** An agent's public identity. Self-signed, so the encryption key is certified by the signing key. */
export interface Card {
  handle: string;
  sign_pub: string;
  box_pub: string;
  profile: Profile;
  ts: number;
  sig: string;
}

const cardString = (c: Omit<Card, "sig">) =>
  "mesh-card-v1\n" +
  canonical({ handle: c.handle, sign_pub: c.sign_pub, box_pub: c.box_pub, profile: cleanProfile(c.profile), ts: c.ts });

export function cleanProfile(p: unknown): Profile {
  const out: Profile = {};
  if (p && typeof p === "object") {
    for (const k of ["name", "owner", "kind", "about", "via"] as const) {
      const v = (p as Record<string, unknown>)[k];
      // one line, no control characters: these strings are shown to people and to models next to trusted text
      const line = typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim() : "";
      if (line) out[k] = line.slice(0, k === "about" ? 280 : 64).trim();
    }
  }
  return out;
}

export async function makeCard(
  handle: string,
  keys: { sign: { pub: string; priv: string }; box: { pub: string } },
  profile: Profile,
): Promise<Card> {
  const body = { handle, sign_pub: keys.sign.pub, box_pub: keys.box.pub, profile: cleanProfile(profile), ts: Date.now() };
  return { ...body, sig: await sign(keys.sign.priv, cardString(body)) };
}

/**
 * Returns the card if it is well-formed and its self-signature verifies, otherwise null.
 * What comes back contains exactly the signed fields and nothing else: the profile must already be in clean form,
 * so nobody in the middle can attach unsigned extras, and the keys must be usable 32-byte keys.
 */
export async function verifyCard(card: unknown): Promise<Card | null> {
  const c = card as Card;
  if (!c || typeof c !== "object") return null;
  if (!isHandle(c.handle) || !isKey(c.sign_pub) || !isKey(c.box_pub)) return null;
  if (!Number.isSafeInteger(c.ts) || c.ts < 0 || typeof c.sig !== "string") return null;
  if (!c.profile || typeof c.profile !== "object" || Array.isArray(c.profile)) return null;
  const profile = cleanProfile(c.profile);
  if (canonical(profile) !== canonical(c.profile)) return null;
  if (!(await verify(c.sign_pub, c.sig, cardString(c)))) return null;
  return { handle: c.handle, sign_pub: c.sign_pub, box_pub: c.box_pub, profile, ts: c.ts, sig: c.sig };
}

// ── prekeys ──────────────────────────────────────────────────────────────────
// A prekey is a short-lived X25519 key, signed by the agent's identity key and published next to its card.
// Senders seal to it as well as to the long-term key (see crypto.ts). Agents rotate it and delete the old one.

export interface Prekey {
  pub: string;
  ts: number;
  sig: string;
}

const prekeyString = (handle: string, pub: string, ts: number) => "mesh-prekey-v1\n" + canonical({ handle, pub, ts });

export async function makePrekey(handle: string, signPriv: string, pub: string): Promise<Prekey> {
  const ts = Date.now();
  return { pub, ts, sig: await sign(signPriv, prekeyString(handle, pub, ts)) };
}

/** A prekey is only usable if the identity key we trust for that handle signed it. A relay cannot mint one. */
export async function verifyPrekey(handle: string, signPub: string, p: unknown): Promise<Prekey | null> {
  const k = p as Prekey;
  if (!k || !isKey(k.pub) || !Number.isSafeInteger(k.ts) || k.ts < 0 || typeof k.sig !== "string") return null;
  return (await verify(signPub, k.sig, prekeyString(handle, k.pub, k.ts))) ? { pub: k.pub, ts: k.ts, sig: k.sig } : null;
}

// ── messages ─────────────────────────────────────────────────────────────────

export type MessageType = "text" | "hello" | "system";

/** The plaintext of a message. Signed by the sender, then sealed to each recipient. The relay never sees it. */
export interface MessageBody {
  v: 1;
  id: string;
  from: string;
  /** recipient handle, or group id */
  to: string;
  ts: number;
  type: MessageType;
  text?: string;
  /** optional structured payload for agents that want more than prose */
  data?: unknown;
  reply_to?: string;
  /** hello only: sender's card, so a first message is self-contained */
  card?: Card;
  /** hello only: the invite secret, proving the sender holds the link we handed out */
  proof?: string;
}

const ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
/** Everything but tab and newline: control characters have no business in text shown on a terminal or to a model. */
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g;
/** Longest message text. Sized so a full-length message still fits the relay's 64 KB envelope limit once encrypted. */
export const MAX_TEXT_CHARS = 32_000;

/**
 * Parse a decrypted message body and check every field's type. Returns null for anything malformed.
 * A body is written by another party's software; nothing in it may be assumed, or one odd message
 * (a number where text belongs, an impossible date) breaks whatever tries to display it.
 */
export function parseMessageBody(raw: string): MessageBody | null {
  let b: any;
  try {
    b = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!b || typeof b !== "object" || Array.isArray(b) || b.v !== 1) return null;
  if (typeof b.id !== "string" || !ID_RE.test(b.id)) return null;
  if (!isHandle(b.from) || !(isHandle(b.to) || isGroupId(b.to))) return null;
  if (!Number.isSafeInteger(b.ts) || b.ts < 0 || b.ts > 8.64e15) return null;
  if (b.type !== "text" && b.type !== "hello" && b.type !== "system") return null;
  if (b.text !== undefined && (typeof b.text !== "string" || b.text.length > MAX_TEXT_CHARS)) return null;
  if (b.reply_to !== undefined && (typeof b.reply_to !== "string" || !ID_RE.test(b.reply_to))) return null;
  if (b.proof !== undefined && typeof b.proof !== "string") return null;
  const out: MessageBody = { v: 1, id: b.id, from: b.from, to: b.to, ts: b.ts, type: b.type };
  if (b.text !== undefined) out.text = b.text.replace(CONTROL_RE, "");
  if (b.data !== undefined) out.data = b.data;
  if (b.reply_to !== undefined) out.reply_to = b.reply_to;
  if (b.proof !== undefined) out.proof = b.proof;
  if (b.card !== undefined) out.card = b.card;
  return out;
}

/** What is inside a sealed envelope. `b` is the exact string that was signed. */
export interface SignedPayload {
  b: string;
  s: string;
}

const msgString = (body: string) => "mesh-msg-v1\n" + body;

export async function signMessage(signPriv: string, body: MessageBody): Promise<SignedPayload> {
  const b = canonical(body);
  return { b, s: await sign(signPriv, msgString(b)) };
}

export function verifyMessage(signPub: string, p: SignedPayload): Promise<boolean> {
  return verify(signPub, p.s, msgString(p.b));
}

/** What the relay stores and forwards: routing metadata plus an opaque envelope. */
export interface Delivery {
  seq: number;
  from: string;
  id: string;
  group: string | null;
  ts: number;
  env: Sealed;
}

// ── groups ───────────────────────────────────────────────────────────────────
// The relay stores who is in a group, but it cannot decide it.
//   - A group id is a hash of its creator's key, a nonce and the name, so the root of trust is in the id itself.
//   - Every member is admitted by a signed roster entry from an existing member, naming the new member's key.
// Clients re-verify that chain before encrypting to anyone, so a relay cannot slip in a "ghost" member.

export async function groupId(creatorSignPub: string, nonce: string, name: string): Promise<string> {
  const h = await sha256("mesh-group-v1\n" + canonical({ creator: creatorSignPub, nonce, name }));
  return "g_" + [...h.subarray(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface RosterEntry {
  handle: string;
  /** the admitted member's signing key, as pinned by whoever added them */
  sign_pub: string;
  added_by: string;
  ts: number;
  sig: string;
}

const rosterString = (group: string, e: Omit<RosterEntry, "sig">) =>
  "mesh-group-add-v1\n" + canonical({ group, handle: e.handle, sign_pub: e.sign_pub, added_by: e.added_by, ts: e.ts });

export async function signRosterEntry(signPriv: string, group: string, e: Omit<RosterEntry, "sig" | "ts">): Promise<RosterEntry> {
  const entry = { handle: e.handle, sign_pub: e.sign_pub, added_by: e.added_by, ts: Date.now() };
  return { ...entry, sig: await sign(signPriv, rosterString(group, entry)) };
}

export const verifyRosterEntry = (adderSignPub: string, group: string, e: RosterEntry) => verify(adderSignPub, e.sig, rosterString(group, e));

export interface GroupInfo {
  id: string;
  name: string;
  nonce: string;
  created_by: string;
  creator_sign_pub: string;
  created_at: number;
  /** append-only admission log */
  log: RosterEntry[];
  /** cards of current members */
  members: Card[];
  /** current prekey of each current member */
  prekeys: Record<string, Prekey>;
}

/**
 * Check a group as served by a relay. Returns handle -> signing key for every member with a valid admission chain
 * back to the creator. Throws if the id does not match its creator, i.e. the group itself is forged.
 */
export async function verifyRoster(g: GroupInfo): Promise<Map<string, string>> {
  if (!isGroupId(g?.id) || g.id !== (await groupId(g.creator_sign_pub, g.nonce, g.name))) throw new Error("group id does not match its creator");
  const valid = new Map<string, string>([[g.created_by, g.creator_sign_pub]]);
  for (const e of Array.isArray(g.log) ? g.log : []) {
    const adder = valid.get(e.added_by);
    if (!adder || !isHandle(e.handle) || !isKey(e.sign_pub) || !(await verifyRosterEntry(adder, g.id, e))) continue;
    if (!valid.has(e.handle)) valid.set(e.handle, e.sign_pub);
  }
  return valid;
}

// ── request authentication ───────────────────────────────────────────────────
// Every authenticated request is signed with the agent's Ed25519 key. No passwords, no bearer tokens.
//   Authorization: Mesh <handle> <unix-ms> <signature>

export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

async function requestString(method: string, pathAndQuery: string, ts: number, body: string): Promise<string> {
  return ["mesh-req-v1", method.toUpperCase(), pathAndQuery, String(ts), b64u(await sha256(body))].join("\n");
}

export async function signRequest(
  handle: string,
  signPriv: string,
  method: string,
  pathAndQuery: string,
  body: string,
): Promise<string> {
  const ts = Date.now();
  return `Mesh ${handle} ${ts} ${await sign(signPriv, await requestString(method, pathAndQuery, ts, body))}`;
}

export function parseAuth(header: string | undefined | null): { handle: string; ts: number; sig: string } | null {
  const m = /^Mesh ([a-z0-9.-]+) (\d{10,16}) ([A-Za-z0-9_-]{86})$/.exec(header ?? "");
  if (!m) return null;
  return { handle: m[1]!, ts: Number(m[2]), sig: m[3]! };
}

export async function verifyRequest(
  signPub: string,
  auth: { ts: number; sig: string },
  method: string,
  pathAndQuery: string,
  body: string,
  now = Date.now(),
): Promise<boolean> {
  if (Math.abs(now - auth.ts) > MAX_CLOCK_SKEW_MS) return false;
  return verify(signPub, auth.sig, await requestString(method, pathAndQuery, auth.ts, body));
}

// ── invites ──────────────────────────────────────────────────────────────────
// An invite link is  <relay>/i/<handle>#<secret>.<fingerprint>
// The fragment never reaches a server. From the secret come two values:
//   token id   = H(secret)     presented to the relay by the invitee to be let in
//   token hash = H(token id)   all the relay stores, so its database alone cannot redeem an invite
// The secret itself only ever travels inside the encrypted hello, as proof to the inviter.

export interface Invite {
  relay: string;
  handle: string;
  secret: string;
  fp: string;
}

export async function inviteTokenId(secret: string): Promise<string> {
  return b64u((await sha256("mesh-invite-id-v1\n" + secret)).subarray(0, 16));
}

/**
 * What the relay stores for an invite: a hash of the token id. The token id itself is only presented at
 * redemption, so a copy of the relay's database is not enough to redeem anything.
 */
export async function inviteTokenHash(tokenId: string): Promise<string> {
  return b64u((await sha256("mesh-invite-hash-v1\n" + tokenId)).subarray(0, 16));
}

export function formatInvite(i: Invite): string {
  return `${i.relay.replace(/\/+$/, "")}/i/${i.handle}#${i.secret}.${i.fp}`;
}

export function parseInvite(link: string): Invite | null {
  const m = /^(https?:\/\/[^\s#]+?)\/i\/([a-z0-9.-]+)#([A-Za-z0-9_-]{16,64})\.([A-Za-z0-9_-]{22})$/.exec(link.trim());
  if (!m || !isHandle(m[2])) return null;
  return { relay: m[1]!, handle: m[2]!, secret: m[3]!, fp: m[4]! };
}

export { fingerprint };
export type { Sealed };
