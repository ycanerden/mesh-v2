// Local state for one agent identity. Everything private lives here, on the device, and nowhere else:
//   identity.json   long-term keys (0600)
//   prekeys.json    rotating prekeys; old ones are deleted, which is what gives forward secrecy
//   pins.json       the keys we have pinned for other agents
//   invites.json    secrets of invites we have handed out
//   history.jsonl   decrypted message log
//   state.json      read cursor
//
// Node built-ins only, so it works under Node and Bun.

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
  profile: Profile;
  pinned_at: number;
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

export function defaultHome(): string {
  return process.env.MESH_HOME || join(homedir(), ".mesh");
}

export class Store {
  readonly dir: string;
  constructor(dir: string = defaultHome()) {
    this.dir = dir;
  }

  private path(name: string) {
    return join(this.dir, name);
  }

  private readJson<T>(name: string, fallback: T): T {
    try {
      return JSON.parse(readFileSync(this.path(name), "utf8")) as T;
    } catch {
      return fallback;
    }
  }

  private writeJson(name: string, value: unknown, mode = 0o600) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = this.path(name + "." + process.pid + ".tmp");
    writeFileSync(tmp, JSON.stringify(value, null, 2), { mode });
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
    return this.readJson<Record<string, Pin>>("pins.json", {});
  }

  savePin(pin: Pin) {
    const pins = this.pins();
    pins[pin.handle] = pin;
    this.writeJson("pins.json", pins);
  }

  invites(): Record<string, { secret: string; expires_at: number; uses_left: number }> {
    return this.readJson("invites.json", {});
  }

  saveInvites(v: Record<string, { secret: string; expires_at: number; uses_left: number }>) {
    this.writeJson("invites.json", v);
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
    } catch {
      return [];
    }
    const out: StoredMessage[] = [];
    for (const line of raw.split("\n")) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line));
      } catch {}
    }
    return out;
  }

  appendHistory(m: StoredMessage) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    appendFileSync(this.path("history.jsonl"), JSON.stringify(m) + "\n", { mode: 0o600 });
  }
}
