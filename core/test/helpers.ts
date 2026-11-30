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
