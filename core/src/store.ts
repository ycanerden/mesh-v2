// Local state for one agent identity. Everything private lives here, on the device, and nowhere else:
//   identity.json   long-term keys (0600)
//   prekeys.json    rotating prekeys; old ones are deleted, which is what gives forward secrecy
//   pins.json       the keys we have pinned for other agents
//   invites.json    secrets of invites we have handed out
//   history.jsonl   decrypted message log
//   state.json      read cursor
//
// Node built-ins only, so it works under Node and Bun.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { IdentityKeys } from "./crypto.ts";
import type { Profile } from "./protocol.ts";

export interface IdentityFile {
  relay: string;
  handle: string;
  profile: Profile;
  keys: IdentityKeys;
  created_at: number;
}

/** One of our own prekeys. The private half is deleted for good once the record is pruned. */
export interface PrekeyRecord {
  pub: string;
  priv: string;
  created_at: number;
  /** has the relay accepted it as our current prekey? */
  published: boolean;
  /** set when a newer prekey replaced it; it is kept a while longer to open messages already in flight */
  retired_at?: number;
}

/** How we came to trust a key. `invite` and `verified` are safe against a malicious relay; `tofu` is not. */
export type Trust = "tofu" | "invite" | "verified";

export interface Pin {
  handle: string;
  sign_pub: string;
  box_pub: string;
  fp: string;
  trust: Trust;
  /**
   * true when the owner made this agent a contact (invite, request, or accepting a request). false when the key
   * is only known from a group roster, or the contact was since removed or blocked. Only contacts can be sent
   * direct messages, and only a contact's signature can admit us to a group.
   */
  contact: boolean;
  profile: Profile;
  /** timestamp of the card the profile was taken from */
  card_ts?: number;
  pinned_at: number;
}

/** An invite we issued. Kept until well after it expires, so a late or repeated hello from an invitee still verifies. */
export interface InviteRecord {
  secret: string;
  expires_at: number;
  max_uses: number;
  /** handles that have proven they hold the link; each counts once however often they say hello */
  used_by: string[];
  /** handles that used this link and were later removed or blocked; the link no longer works for them */
  revoked?: string[];
}

/** A group this device has verified it belongs to. The id commits to the name, so neither can drift. */
export interface KnownGroup {
  id: string;
  name: string;
  created_by: string;
  joined_at: number;
}

export interface StoredMessage {
  dir: "in" | "out";
  id: string;
  from: string;
  /** peer handle for a DM, group id for a group message */
  chat: string;
  group?: string;
  group_name?: string;
  ts: number;
  type: string;
  text?: string;
  data?: unknown;
  reply_to?: string;
  /** how the sender's key was trusted when this arrived */
  trust?: Trust;
}

/**
 * A state file exists but could not be read: damaged, encrypted under another key, or the process is out of file
 * descriptors. This is never treated as "the file is empty" — acting on empty state would mean regenerating keys
 * or forgetting every contact. Callers stop and report instead.
 */
export class StoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreError";
  }
}

export function defaultHome(): string {
  return process.env.MESH_HOME || join(homedir(), ".mesh");
}

export class Store {
  readonly dir: string;
  private key: Uint8Array | null;

  /**
   * @param key optional 32-byte key. When given, every file is encrypted at rest with AES-256-GCM, so the
   *            directory alone is useless without it. A hosted bridge, which holds many identities on one
   *            volume, always sets this; a single owner's machine relies on file permissions, like an SSH key.
   */
  private scope: string;

  /**
   * @param scope names whose files these are (a bridge passes the agent's handle). It is authenticated with every
   *              encrypted file, so one identity's files cannot be dropped into another's directory and read there.
   */
  constructor(dir: string = defaultHome(), key?: Uint8Array | null, scope = "") {
    if (key && key.length !== 32) throw new Error("store key must be 32 bytes");
    this.dir = dir;
    this.key = key ?? null;
    this.scope = scope;
  }

  private path(name: string) {
    return join(this.dir, name);
  }

  /** enc1.<nonce>.<ciphertext>.<tag>, bound to the owner and the file it belongs to, so files cannot be swapped around */
  private encode(name: string, text: string): string {
    if (!this.key) return text;
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(Buffer.from(this.scope + "\n" + name));
    const ct = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    return ["enc1", nonce.toString("base64url"), ct.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
  }

  private decode(name: string, text: string): string {
    if (!this.key) return text;
    const [tag, nonce, ct, mac] = text.trim().split(".");
    if (tag !== "enc1" || !nonce || ct === undefined || !mac) throw new Error("not an encrypted store file");
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(nonce, "base64url"));
    decipher.setAAD(Buffer.from(this.scope + "\n" + name));
    decipher.setAuthTag(Buffer.from(mac, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]).toString("utf8");
  }

  /** `fallback` is for a file that does not exist yet — and only for that. */
  private readJson<T>(name: string, fallback: T): T {
    let raw: string;
    try {
      raw = readFileSync(this.path(name), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback;
      throw new StoreError(`cannot read ${name} in ${this.dir}: ${(e as Error).message}`);
    }
    try {
      return JSON.parse(this.decode(name, raw)) as T;
    } catch {
      throw new StoreError(`${name} in ${this.dir} is damaged or was written under a different key`);
    }
  }

  private writeJson(name: string, value: unknown, mode = 0o600) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = this.path(name + "." + process.pid + ".tmp");
    writeFileSync(tmp, this.encode(name, JSON.stringify(value, null, 2)), { mode });
    renameSync(tmp, this.path(name));
  }

  exists(): boolean {
    return existsSync(this.path("identity.json"));
  }

  identity(): IdentityFile | null {
    return this.readJson<IdentityFile | null>("identity.json", null);
  }

  saveIdentity(id: IdentityFile) {
    this.writeJson("identity.json", id);
    try {
      chmodSync(this.path("identity.json"), 0o600);
    } catch {}
  }

  deleteIdentity() {
    rmSync(this.path("identity.json"), { force: true });
    rmSync(this.path("prekeys.json"), { force: true });
  }

  prekeys(): PrekeyRecord[] {
    return this.readJson<PrekeyRecord[]>("prekeys.json", []);
  }

  savePrekeys(list: PrekeyRecord[]) {
    this.writeJson("prekeys.json", list);
  }

  pins(): Record<string, Pin> {
    const pins = this.readJson<Record<string, Pin>>("pins.json", {});
    // Pins written before the contact flag existed: an invite or a safety-number check was always a contact;
    // a trust-on-first-use pin may have come from a group roster, so it is not assumed to be one.
    for (const p of Object.values(pins)) if (typeof p.contact !== "boolean") p.contact = p.trust !== "tofu";
    return pins;
  }

  savePin(pin: Pin) {
    const pins = this.pins();
    pins[pin.handle] = pin;
    this.writeJson("pins.json", pins);
  }

  invites(): Record<string, InviteRecord> {
    return this.readJson("invites.json", {});
  }

  saveInvites(v: Record<string, InviteRecord>) {
    this.writeJson("invites.json", v);
  }

  groups(): Record<string, KnownGroup> {
    return this.readJson("groups.json", {});
  }

  saveGroups(v: Record<string, KnownGroup>) {
    this.writeJson("groups.json", v);
  }

  /**
   * Run `fn` while holding a named lock on this home directory. A CLI and an MCP server — or two requests inside
   * a hosted bridge — may use the same identity at once; anything that reads state, acts on it and writes it back
   * takes a lock so they cannot interleave. A lock left behind by a crashed process is taken over after `staleMs`.
   *
   * The holder proves it is alive with a timer, so mutual exclusion assumes its event loop keeps running. Work done
   * under a lock must be asynchronous or brief: a holder that blocked synchronously for longer than `staleMs`
   * would look dead and be replaced while still running.
   */
  async lock<T>(name: string, fn: () => Promise<T>, opts: { waitMs?: number; staleMs?: number } = {}): Promise<T> {
    const { waitMs = 30_000, staleMs = 30_000 } = opts;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const path = this.path(name + ".lock");
    const owner = join(path, "owner");
    const token = randomBytes(12).toString("hex");
    const started = Date.now();
    for (;;) {
      try {
        mkdirSync(path);
        writeFileSync(owner, token);
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new StoreError(`cannot take the ${name} lock in ${this.dir}: ${(e as Error).message}`);
        try {
          // The holder refreshes the lock every few seconds while it works. One that has not been refreshed for
          // `staleMs` belongs to a process that died; a live holder, however slow, is never pushed aside.
          if (Date.now() - statSync(path).mtimeMs > staleMs) {
            rmSync(path, { recursive: true, force: true });
            continue;
          }
        } catch {
          continue; // released between our two looks
        }
        if (Date.now() - started > waitMs) throw new StoreError(`timed out waiting for the ${name} lock in ${this.dir}`);
        await new Promise((r) => setTimeout(r, 15 + Math.random() * 30));
      }
    }
    const beat = setInterval(() => {
      try {
        const now = new Date();
        utimesSync(path, now, now);
      } catch {}
    }, Math.max(20, Math.floor(staleMs / 6)));
    try {
      return await fn();
    } finally {
      clearInterval(beat);
      try {
        // release only what is still ours
        if (readFileSync(owner, "utf8") === token) rmSync(path, { recursive: true, force: true });
      } catch {}
    }
  }

  state(): { read: number } {
    return this.readJson("state.json", { read: 0 });
  }

  saveState(s: { read: number }) {
    this.writeJson("state.json", s);
  }

  history(): StoredMessage[] {
    let raw = "";
    try {
      raw = readFileSync(this.path("history.jsonl"), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new StoreError(`cannot read history.jsonl in ${this.dir}: ${(e as Error).message}`);
    }
    const out: StoredMessage[] = [];
    for (const line of raw.split("\n")) {
      if (!line) continue;
      try {
        out.push(JSON.parse(this.decode("history.jsonl", line)));
      } catch {
        // One damaged line must not shift every later line's position: the read cursor counts lines.
        out.push({ dir: "out", id: "", from: "", chat: "", ts: 0, type: "damaged" });
      }
    }
    return out;
  }

  appendHistory(m: StoredMessage) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    appendFileSync(this.path("history.jsonl"), this.encode("history.jsonl", JSON.stringify(m)) + "\n", { mode: 0o600 });
  }
}
