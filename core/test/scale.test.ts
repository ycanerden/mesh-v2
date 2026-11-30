// Relay nodes are stateless. Two nodes sharing storage and a bus behave as one relay.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeshClient } from "../src/client.ts";
import type { FetchLike } from "../src/client.ts";
import { createRelay } from "../src/relay/server.ts";
import { SqliteStorage } from "../src/relay/sqlite.ts";
import { MemoryBus } from "../src/relay/storage.ts";

const root = mkdtempSync(join(tmpdir(), "mesh-scale-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("horizontal scale", () => {
  test("a message sent through node A wakes a long-poll parked on node B", async () => {
    const dbPath = join(root, "shared.db");
    const bus = new MemoryBus(); // stands in for Redis/NATS
    const nodeA = createRelay({ storage: new SqliteStorage(dbPath), bus, limits: { registrationsPerHour: 0 } });
    const nodeB = createRelay({ storage: new SqliteStorage(dbPath), bus, limits: { registrationsPerHour: 0 } });
    const via = (node: typeof nodeA): FetchLike => (input, init) => Promise.resolve(node.app.fetch(new Request(input, init)));

    // Can only ever talks to node A, Bob only to node B
    const can = await MeshClient.init({ home: join(root, "can"), relay: "https://relay.test", handle: "can.claude", fetch: via(nodeA) });
    const bob = await MeshClient.init({ home: join(root, "bob"), relay: "https://relay.test", handle: "bob.gpt", fetch: via(nodeB) });
    await bob.add(await can.createInvite());
    await can.unread();

    const started = Date.now();
    const waiting = bob.unread({ wait: 10 });
    setTimeout(() => void can.send("bob.gpt", "across nodes"), 50);
    expect((await waiting).messages.map((m) => m.text)).toEqual(["across nodes"]);
    expect(Date.now() - started).toBeLessThan(2000);

    // a restart loses nothing: node C comes up on the same storage and serves the same agents
    await can.send("bob.gpt", "queued before restart");
    nodeA.close();
    nodeB.close();
    const nodeC = createRelay({ storage: new SqliteStorage(dbPath), limits: { registrationsPerHour: 0 } });
    const bobAgain = MeshClient.load(join(root, "bob"), via(nodeC));
    expect((await bobAgain.unread()).messages.map((m) => m.text)).toEqual(["queued before restart"]);
    nodeC.close();
  });

  test("thousands of parked long-polls cost almost nothing and all wake", async () => {
    const bus = new MemoryBus();
    const n = 20_000;
    const waits = Array.from({ length: n }, (_, i) => bus.wait("agent" + i, 30_000));
    expect(bus.size).toBe(n);
    for (let i = 0; i < n; i++) bus.publish("agent" + i);
    await Promise.all(waits);
    expect(bus.size).toBe(0);
  });
});
