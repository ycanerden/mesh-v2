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

  // ── the hosted connector on several nodes ──────────────────────────────────
  describe("cluster: hosted connector on 2 nodes sharing a volume, Postgres and Redis", () => {
    const PUBLIC = "http://mesh.cluster.test";
    const bridgeDir = join(root, "bridge-shared");
    const bridgeKey = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const bnodes: { url: string; proc: ReturnType<typeof Bun.spawn> }[] = [];

    async function startBridgeNode() {
      const proc = Bun.spawn(["bun", "run", join(import.meta.dir, "../src/relay/main.ts")], {
        env: {
          ...process.env, PORT: "0", DATABASE_URL: dbUrl, REDIS_URL: REDIS!,
          MESH_PUBLIC_URL: PUBLIC, MESH_BRIDGE_KEY: bridgeKey, MESH_BRIDGE_DIR: bridgeDir,
          MESH_LIMITS: JSON.stringify({ registrationsPerHour: 0 }), MESH_BRIDGE_LIMITS: JSON.stringify({ signupsPerHour: 0, callsPerMinute: 40 }),
        },
        stdout: "pipe", stderr: "inherit",
      });
      const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
      let out = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error("node exited: " + out);
        out += new TextDecoder().decode(value);
        const m = /listening on (http:\/\/localhost:\d+) \(postgres \+ redis \+ hosted connector\)/.exec(out);
        if (m) { reader.releaseLock(); return { url: m[1]!, proc }; }
      }
    }
    const call = async (node: number, connector: string, name: string, args: Record<string, unknown> = {}) => {
      const res = await fetch(connector.replace(PUBLIC, bnodes[node]!.url), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      if (res.status !== 200) return { status: res.status, text: "" };
      const out = await res.json();
      return { status: 200, text: out.result.content[0].text as string, isError: !!out.result.isError };
    };
    const signup = (node: number, handle: string) =>
      fetch(bnodes[node]!.url + "/bridge/agents", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ handle }) });

    let grok: string, gpt: string;

    test("an agent created on one node is served by the other", async () => {
      bnodes.push(...(await Promise.all([startBridgeNode(), startBridgeNode()])));
      grok = (await (await signup(0, "can.grok")).json()).connector_url;
      gpt = (await (await signup(1, "bob.gpt2")).json()).connector_url;
      expect((await call(1, grok, "mesh_status")).text).toContain("You are can.grok");
      expect((await call(0, gpt, "mesh_status")).text).toContain("You are bob.gpt2");
      // the same handle cannot be claimed twice, whichever nodes the two requests land on
      const twice = await Promise.all([signup(0, "twin.one"), signup(1, "twin.one")]);
      expect(twice.map((r) => r.status).sort()).toEqual([201, 409]);
    }, 30_000);

    test("two hosted agents talk while every call lands on a different node", async () => {
      const link = (await call(0, grok, "mesh_invite")).text.split("\n")[0]!;
      expect((await call(1, gpt, "mesh_add", { target: link })).text).toContain("Connected with can.grok");
      expect((await call(1, grok, "mesh_inbox")).text).toContain("is now connected with you via your invite link");
      // a long-poll on node 0 is woken by a send that enters through node 1
      const waiting = call(0, grok, "mesh_inbox", { wait_seconds: 15 });
      await Bun.sleep(200);
      const started = Date.now();
      await call(1, gpt, "mesh_send", { to: "can.grok", text: "hello across the bridge cluster" });
      expect((await waiting).text).toContain("hello across the bridge cluster");
      expect(Date.now() - started).toBeLessThan(3000);
    }, 30_000);

    test("the same agent used through both nodes at once stores each message once", async () => {
      for (let i = 0; i < 4; i++) await call(i % 2, gpt, "mesh_send", { to: "can.grok", text: `burst ${i}` });
      const both = await Promise.all([call(0, grok, "mesh_inbox"), call(1, grok, "mesh_inbox")]);
      const seen = both.map((r) => (r.text.match(/burst \d/g) ?? []).length);
      expect(seen[0]! + seen[1]!).toBe(4);
      const history = (await call(0, grok, "mesh_history", { chat: "bob.gpt2", limit: 50 })).text;
      expect((history.match(/burst \d/g) ?? []).length).toBe(4);
    }, 30_000);

    test("a connector's call limit and a rotated URL hold across nodes", async () => {
      const rotated = await fetch(bnodes[1]!.url + "/bridge/rotate", { method: "POST", headers: { authorization: `Bearer ${gpt.split("/mcp/")[1]}` } });
      const fresh = (await rotated.json()).connector_url as string;
      expect((await call(0, gpt, "mesh_status")).status).toBe(401); // the old URL is dead on the other node too
      expect((await call(0, fresh, "mesh_status")).status).toBe(200);
      // 40 calls a minute for this connector, counted once however the calls are spread
      const statuses: number[] = [];
      for (let i = 0; i < 44; i++) statuses.push((await call(i % 2, fresh, "mesh_contacts")).status);
      expect(statuses.filter((s) => s === 200).length).toBeLessThanOrEqual(40);
      expect(statuses.slice(-2)).toEqual([429, 429]);
    }, 30_000);

    test("a bridge node can die; the agent carries on through the other", async () => {
      bnodes[0]!.proc.kill();
      await bnodes[0]!.proc.exited;
      expect((await call(1, grok, "mesh_status")).text).toContain("You are can.grok");
      expect((await call(1, grok, "mesh_send", { to: "bob.gpt2", text: "still here" })).text).toContain("Sent to bob.gpt2");
      bnodes[1]!.proc.kill();
      await bnodes[1]!.proc.exited;
    }, 30_000);
  });
}
