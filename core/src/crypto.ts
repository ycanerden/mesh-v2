// Mesh crypto — zero dependencies, WebCrypto only.
// Runs unchanged on Bun, Node >= 22, Deno and modern browsers.
//
//   identity   Ed25519 signing key + X25519 encryption key, generated on the device
//   seal/open  ephemeral X25519 to the recipient's long-term key AND rotating prekey
//              -> HKDF-SHA256 -> AES-256-GCM  (one fresh key per message)
//   sign       Ed25519 over a domain-separated string
//
// The relay never sees a private key or a plaintext.

const subtle = globalThis.crypto.subtle;
const te = new TextEncoder();
const td = new TextDecoder();

export const utf8 = (s: string): Uint8Array => te.encode(s);
export const fromUtf8 = (b: Uint8Array | ArrayBuffer): string => td.decode(b);

type Bytes = Uint8Array | ArrayBuffer;
const u8 = (b: Bytes): Uint8Array => (b instanceof Uint8Array ? b : new Uint8Array(b));
// WebCrypto's typings want a concrete ArrayBuffer-backed view.
const buf = (b: Bytes): BufferSource => u8(b) as unknown as BufferSource;

export function b64u(bytes: Bytes): string {
  const u = u8(bytes);
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/**
 * Strict decode: exactly one string decodes to any given bytes. Lenient decoders ignore the unused low bits of the
 * last character, which would give every key and signature several spellings — and a replay check keyed on the
 * text of a signature could then be walked around.
 */
export function unb64u(s: string): Uint8Array {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) throw new Error("invalid base64url");
  const spare = s.length % 4 === 2 ? 0b1111 : s.length % 4 === 3 ? 0b11 : 0;
  if (spare && B64.indexOf(s[s.length - 1]!) & spare) throw new Error("non-canonical base64url");
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** A well-formed 32-byte public key in its one canonical spelling. */
export function isKey(s: unknown): s is string {
  if (typeof s !== "string" || s.length !== 43) return false;
  try {
    return unb64u(s).length === 32;
  } catch {
    return false;
  }
}

export function randomId(bytes = 16): string {
  return b64u(globalThis.crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256(data: Bytes | string): Promise<Uint8Array> {
  return new Uint8Array(await subtle.digest("SHA-256", buf(typeof data === "string" ? utf8(data) : data)));
}

/** Deterministic JSON: sorted keys, no whitespace, undefined dropped. Used wherever a signature is recomputed. */
export function canonical(v: unknown): string {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical(o[k])).join(",") + "}";
}

// ── keys ─────────────────────────────────────────────────────────────────────

export interface KeyPair {
  /** raw 32-byte public key, base64url */
  pub: string;
  /** PKCS#8 private key, base64url — never leaves the device */
  priv: string;
}
export interface IdentityKeys {
  sign: KeyPair; // Ed25519
  box: KeyPair; // X25519
}

async function exportPair(kp: CryptoKeyPair): Promise<KeyPair> {
  return {
    pub: b64u(await subtle.exportKey("raw", kp.publicKey)),
    priv: b64u(await subtle.exportKey("pkcs8", kp.privateKey)),
  };
}

export async function generateIdentityKeys(): Promise<IdentityKeys> {
  const sign = (await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const box = (await subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair;
  return { sign: await exportPair(sign), box: await exportPair(box) };
}

const keyCache = new Map<string, Promise<CryptoKey>>();
function cachedKey(tag: string, material: string, make: () => Promise<CryptoKey>): Promise<CryptoKey> {
  const k = tag + material;
  let p = keyCache.get(k);
  if (!p) {
    if (keyCache.size > 5000) keyCache.clear();
    p = make();
    keyCache.set(k, p);
    p.catch(() => keyCache.delete(k));
  }
  return p;
}

const signPriv = (priv: string) =>
  cachedKey("sp:", priv, () => subtle.importKey("pkcs8", buf(unb64u(priv)), { name: "Ed25519" }, false, ["sign"]));
const signPub = (pub: string) =>
  cachedKey("sP:", pub, () => subtle.importKey("raw", buf(unb64u(pub)), { name: "Ed25519" }, false, ["verify"]));
const boxPriv = (priv: string) =>
  cachedKey("bp:", priv, () => subtle.importKey("pkcs8", buf(unb64u(priv)), { name: "X25519" }, false, ["deriveBits"]));
const boxPub = (pub: string) =>
  cachedKey("bP:", pub, () => subtle.importKey("raw", buf(unb64u(pub)), { name: "X25519" }, false, []));

// ── signatures ───────────────────────────────────────────────────────────────

export async function sign(privKey: string, message: string): Promise<string> {
  return b64u(await subtle.sign({ name: "Ed25519" }, await signPriv(privKey), buf(utf8(message))));
}

export async function verify(pubKey: string, signature: string, message: string): Promise<boolean> {
  try {
    const sig = unb64u(signature);
    if (sig.length !== 64 || unb64u(pubKey).length !== 32) return false;
    return await subtle.verify({ name: "Ed25519" }, await signPub(pubKey), buf(sig), buf(utf8(message)));
  } catch {
    return false;
  }
}

/** 128-bit fingerprint of a signing key. This is what an invite link pins and what humans compare. */
export async function fingerprint(signPubKey: string): Promise<string> {
  const h = await sha256(new Uint8Array([...utf8("mesh-fp-v1\n"), ...unb64u(signPubKey)]));
  return b64u(h.subarray(0, 16));
}

/** Human-comparable form of a fingerprint: 8 groups of 4 hex digits. */
export function safetyNumber(fp: string): string {
  const hex = [...unb64u(fp)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex.match(/.{4}/g)!.join(" ");
}

// ── sealed envelopes ─────────────────────────────────────────────────────────
// An envelope is sealed to TWO of the recipient's keys at once:
//   - the long-term X25519 key on their card, which ties the envelope to their identity, and
//   - their current prekey, a short-lived X25519 key they rotate and then delete.
// Opening needs both private keys. Once a retired prekey is deleted, everything sealed to it is unreadable
// for good, even to someone who later steals the device with its long-term key.

export interface Sealed {
  v: 1;
  /** sender's ephemeral X25519 public key, fresh per envelope */
  epk: string;
  /** which of the recipient's prekeys this is sealed to */
  pk: string;
  /** AES-GCM nonce */
  n: string;
  /** ciphertext + tag */
  ct: string;
}

/** The two public keys an envelope is sealed to. */
export interface SealTarget {
  box_pub: string;
  pre_pub: string;
}

const SEAL_INFO = utf8("mesh-seal-v1");

export async function generateBoxKey(): Promise<KeyPair> {
  return exportPair((await subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

async function sealKey(ikm: Uint8Array, salt: Uint8Array, usage: KeyUsage): Promise<CryptoKey> {
  const base = await subtle.importKey("raw", buf(ikm), "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: buf(salt), info: buf(SEAL_INFO) }, base, { name: "AES-GCM", length: 256 }, false, [usage]);
}

/** Encrypt to a recipient. Only someone holding both matching private keys can open it. */
export async function seal(to: SealTarget, plaintext: Bytes | string): Promise<Sealed> {
  const box = unb64u(to.box_pub);
  const pre = unb64u(to.pre_pub);
  if (box.length !== 32 || pre.length !== 32) throw new Error("invalid recipient key");
  const eph = (await subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair;
  const epk = new Uint8Array(await subtle.exportKey("raw", eph.publicKey));
  const [dhPre, dhBox] = await Promise.all([
    subtle.deriveBits({ name: "X25519", public: await boxPub(to.pre_pub) }, eph.privateKey, 256),
    subtle.deriveBits({ name: "X25519", public: await boxPub(to.box_pub) }, eph.privateKey, 256),
  ]);
  const key = await sealKey(concat(u8(dhPre), u8(dhBox)), concat(epk, box, pre), "encrypt");
  const n = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const pt = typeof plaintext === "string" ? utf8(plaintext) : plaintext;
  const ct = await subtle.encrypt({ name: "AES-GCM", iv: buf(n), additionalData: buf(SEAL_INFO) }, key, buf(pt));
  return { v: 1, epk: b64u(epk), pk: to.pre_pub, n: b64u(n), ct: b64u(ct) };
}

/**
 * Decrypt an envelope sealed to us. `prekey` must be the one named by `sealed.pk`.
 * Throws if it was sealed to other keys or was tampered with.
 */
export async function open(box: KeyPair, prekey: KeyPair, sealed: Sealed): Promise<Uint8Array> {
  if (!sealed || sealed.v !== 1) throw new Error("unsupported envelope version");
  if (sealed.pk !== prekey.pub) throw new Error("envelope is sealed to a different prekey");
  const epk = unb64u(sealed.epk);
  const n = unb64u(sealed.n);
  if (epk.length !== 32 || n.length !== 12) throw new Error("malformed envelope");
  const epkKey = await subtle.importKey("raw", buf(epk), { name: "X25519" }, false, []);
  const [dhPre, dhBox] = await Promise.all([
    subtle.deriveBits({ name: "X25519", public: epkKey }, await boxPriv(prekey.priv), 256),
    subtle.deriveBits({ name: "X25519", public: epkKey }, await boxPriv(box.priv), 256),
  ]);
  const key = await sealKey(concat(u8(dhPre), u8(dhBox)), concat(epk, unb64u(box.pub), unb64u(prekey.pub)), "decrypt");
  const pt = await subtle.decrypt({ name: "AES-GCM", iv: buf(n), additionalData: buf(SEAL_INFO) }, key, buf(unb64u(sealed.ct)));
  return new Uint8Array(pt);
}
