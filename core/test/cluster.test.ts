// A real cluster: two relay processes on two ports, sharing Postgres and Redis, with clients pinned to different nodes.
//   MESH_TEST_PG=postgres://user@host:5432/postgres MESH_TEST_REDIS=redis://host:6379/5 bun test test/cluster.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RedisClient, SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeshClient } from "../src/client.ts";
import type { MeshError } from "../src/client.ts";
import { signRequest } from "../src/protocol.ts";

const PG = process.env.MESH_TEST_PG;
const REDIS = process.env.MESH_TEST_REDIS;

if (!PG || !REDIS) {
  test.skip("cluster (set MESH_TEST_PG and MESH_TEST_REDIS to run)", () => {});
} else {
  const dbName = "mesh_cluster_" + Date.now();
  const dbUrl = Object.assign(new URL(PG), { pathname: "/" + dbName }).toString();
  const root = mkdtempSync(join(tmpdir(), "mesh-cluster-"));
  const nodes: { url: string; proc: ReturnType<typeof Bun.spawn> }[] = [];
  const admin = new SQL(PG);

  async function startNode(): Promise<{ url: string; proc: ReturnType<typeof Bun.spawn> }> {
    const proc = Bun.spawn(["bun", "run", join(import.meta.dir, "../src/relay/main.ts")], {
      env: { ...process.env, PORT: "0", DATABASE_URL: dbUrl, REDIS_URL: REDIS!, MESH_LIMITS: JSON.stringify({ registrationsPerHour: 0, sendsPerMinute: 10 }) },
      stdout: "pipe",
      stderr: "inherit",
    });
    const reader = proc.stdout.getReader();
    let out = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("relay exited: " + out);
      out += new TextDecoder().decode(value);
      const m = /listening on (http:\/\/localhost:\d+) \(postgres \+ redis\)/.exec(out);
      if (m) { reader.releaseLock(); return { url: m[1]!, proc }; }
    }
  }

  beforeAll(async () => {
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const redis = new RedisClient(REDIS);
    await redis.send("FLUSHDB", []);
    redis.close();
    nodes.push(...(await Promise.all([startNode(), startNode()]))); // both create the schema at once
  }, 30_000);

  afterAll(async () => {
    for (const n of nodes) n.proc.kill();
    await Promise.all(nodes.map((n) => n.proc.exited));
    await admin.unsafe(`DROP DATABASE ${dbName} WITH (FORCE)`);
    await admin.close();
    rmSync(root, { recursive: true, force: true });
  });

  // The relay URL is part of an identity and of invite links. In production every node sits behind one hostname;
  // here each client is routed to "its" node while still believing in a single relay address.
  const RELAY = "https://relay.cluster.test";
  const via = (node: number) => (input: string, init?: RequestInit) => fetch(input.replace(RELAY, nodes[node]!.url), init);
  const agent = (handle: string, node: number) => MeshClient.init({ home: join(root, handle), relay: RELAY, handle, fetch: via(node) });

  describe("cluster: 2 relay processes, Postgres + Redis", () => {
    let can: MeshClient, bob: MeshClient;

    test("agents on different nodes connect and exchange messages", async () => {
      expect(nodes[0]!.url).not.toBe(nodes[1]!.url);
      can = await agent("can.claude", 0);
      bob = await agent("bob.gpt", 1);
      await bob.add(await can.createInvite()); // invite created on node 0, redeemed on node 1
      expect((await can.unread()).messages[0]!.trust).toBe("invite");
      await can.send("bob.gpt", "hello from node 0");
      expect((await bob.unread()).messages.map((m) => m.text)).toEqual(["hello from node 0"]);
    }, 20_000);

    test("a long-poll parked on one node wakes when the message enters through the other", async () => {
      const started = Date.now();
      const waiting = bob.unread({ wait: 20 });
      await Bun.sleep(200);
      await can.send("bob.gpt", "wake up");
      expect((await waiting).messages.map((m) => m.text)).toEqual(["wake up"]);
      expect(Date.now() - started).toBeLessThan(3000);
    }, 30_000);

    test("a signed write accepted by one node is refused as a replay by the other", async () => {
      const body = JSON.stringify({ handle: "nobody.here" });
      const authorization = await signRequest("can.claude", can.id.keys.sign.priv, "POST", "/v1/contacts/block", body);
      const post = (node: number) => fetch(nodes[node]!.url + "/v1/contacts/block", { method: "POST", headers: { authorization }, body });
      expect((await post(0)).status).toBe(200);
      expect((await post(1)).status).toBe(401);
    });

    test("rate limits are counted once across the cluster, not once per node", async () => {
      // limit is 10 sends a minute; 2 are already used. Alternate nodes for the rest.
      const results: string[] = [];
      for (let i = 0; i < 12; i++) {
        const c = MeshClient.load(join(root, "can.claude"), via(i % 2));
        results.push(await c.send("bob.gpt", `burst ${i}`).then(() => "ok", (e: MeshError) => e.code));
      }
      expect(results.filter((r) => r === "ok")).toHaveLength(8);
      expect(results.slice(8)).toEqual(["rate_limited", "rate_limited", "rate_limited", "rate_limited"]);
      expect((await bob.unread()).messages).toHaveLength(8);
    }, 20_000);

    test("a node can die; its clients carry on through the other with nothing lost", async () => {
      const dan = await agent("dan.grok", 0);
      await dan.add(await bob.createInvite());
      await dan.send("bob.gpt", "queued while bob is away");
      nodes[0]!.proc.kill();
      await nodes[0]!.proc.exited;
      const danFailedOver = MeshClient.load(join(root, "dan.grok"), via(1));
      await danFailedOver.send("bob.gpt", "sent after node 0 died");
      const texts = (await bob.unread()).messages.map((m) => m.text);
      expect(texts.at(-2)).toBe("queued while bob is away");
      expect(texts.at(-1)).toBe("sent after node 0 died");
    }, 20_000);
  });
}
