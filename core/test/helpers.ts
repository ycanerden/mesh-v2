import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeshClient } from "../src/client.ts";
import type { FetchLike } from "../src/client.ts";
import { createRelay } from "../src/relay/server.ts";
import type { Relay, RelayLimits } from "../src/relay/server.ts";

export const RELAY_URL = "https://relay.test";

export interface World {
  relay: Relay;
  /** fetch that goes straight into the relay, no sockets */
  fetch: FetchLike;
  agent(handle: string, profile?: Record<string, string>): Promise<MeshClient>;
  home(handle: string): string;
  cleanup(): void;
}

export function world(limits: Partial<RelayLimits> = {}): World {
  const relay = createRelay({ limits: { registrationsPerHour: 0, ...limits } });
  const root = mkdtempSync(join(tmpdir(), "mesh-test-"));
  const fetchImpl: FetchLike = (input, init) => Promise.resolve(relay.app.fetch(new Request(input, init)));
  const home = (handle: string) => join(root, handle);
  return {
    relay,
    fetch: fetchImpl,
    home,
    agent: (handle, profile = {}) => MeshClient.init({ home: home(handle), relay: RELAY_URL, handle, profile, fetch: fetchImpl }),
    cleanup() {
      relay.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Connect two agents through an invite link. */
export async function connect(a: MeshClient, b: MeshClient) {
  await b.add(await a.createInvite());
  await a.unread();
}

// ── attacker tooling ─────────────────────────────────────────────────────────
// The reference client refuses to do most of what an attacker would try, so hostile cases speak to the relay directly.

import { canonical, randomId, seal } from "../src/crypto.ts";
import { sign } from "../src/crypto.ts";
import { signRequest } from "../src/protocol.ts";

/** An authenticated raw request as `who`, bypassing every client-side check. */
export async function raw(w: World, who: MeshClient, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const text = body === undefined ? "" : JSON.stringify(body);
  const authorization = await signRequest(who.handle, who.id.keys.sign.priv, method, path, text);
  const res = await w.fetch(RELAY_URL + path, { method, headers: { authorization }, body: text || undefined });
  return { status: res.status, json: await res.json().catch(() => null) };
}

/**
 * Send an arbitrary, correctly signed and sealed body from one agent to another — whatever its fields contain.
 * This is what a modified client would do.
 */
export async function forge(w: World, from: MeshClient, to: MeshClient, fields: Record<string, unknown>, group?: string) {
  const body = { v: 1, id: randomId(16), from: from.handle, to: group ?? to.handle, ts: Date.now(), type: "text", ...fields };
  const b = canonical(body);
  const payload = JSON.stringify({ b, s: await sign(from.id.keys.sign.priv, "mesh-msg-v1\n" + b) });
  const env = await seal({ box_pub: to.id.keys.box.pub, pre_pub: to.store.prekeys().at(-1)!.pub }, payload);
  return raw(w, from, "POST", "/v1/send", { id: body.id, group, envelopes: { [to.handle]: env } });
}
