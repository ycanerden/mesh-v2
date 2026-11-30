// Regression tests for the third review round: the hosted bridge's storage, and what was left of round two.
// (Bridge behaviours that need the real server are in bridge.test.ts.)
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MeshClient, MeshError } from "../src/client.ts";
import type { FetchLike } from "../src/client.ts";
import { randomId } from "../src/crypto.ts";
import { createMcpHandler } from "../src/mcp.ts";
import { parseInvite } from "../src/protocol.ts";
import { SqliteStorage } from "../src/relay/sqlite.ts";
import { Store, StoreError } from "../src/store.ts";
import { connect, forge, raw, world } from "./helpers.ts";
import type { World } from "./helpers.ts";

let w: World;
beforeEach(() => { w = world(); });
afterEach(() => w.cleanup());

const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e as MeshError).code);
const db = () => (w.relay.store as SqliteStorage).db;
const queued = (h: string) => db().query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM mailbox WHERE rcpt = ?").get(h)!.n;

describe("a damaged state file is never mistaken for an empty one", () => {
  test("damaged prekeys: nothing is regenerated, nothing is acknowledged", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    await connect(can, bob);
    await bob.unread();
    await can.send("bob.gpt", "one");
    const path = join(w.home("bob.gpt"), "prekeys.json");
    const good = readFileSync(path, "utf8");
    writeFileSync(path, good.slice(0, good.length - 20)); // truncated

    const b2 = MeshClient.load(w.home("bob.gpt"), w.fetch);
    expect(await code(b2.receive())).toBe("storage");
    expect(queued("bob.gpt")).toBe(1); // still on the relay
    expect(readFileSync(path, "utf8")).toBe(good.slice(0, good.length - 20)); // not overwritten with a fresh key
    expect(await code(b2.rotatePrekey({ force: true }))).not.toBe("ok");

    writeFileSync(path, good); // the owner restores the file
    expect((await MeshClient.load(w.home("bob.gpt"), w.fetch).unread()).messages.map((m) => m.text)).toEqual(["one"]);
  });

  test("damaged pins: contacts are not silently forgotten and their mail is not dropped", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    await connect(can, bob);
    await bob.unread();
    await can.send("bob.gpt", "still here");
    const path = join(w.home("bob.gpt"), "pins.json");
    const good = readFileSync(path, "utf8");
    writeFileSync(path, "{ not json");
    const b2 = MeshClient.load(w.home("bob.gpt"), w.fetch);
    expect(await code(b2.receive())).toBe("storage");
    expect(await code(b2.send("can.claude", "hi"))).not.toBe("ok");
    expect(queued("bob.gpt")).toBe(1);
    writeFileSync(path, good);
    expect((await MeshClient.load(w.home("bob.gpt"), w.fetch).unread()).messages[0]!.text).toBe("still here");
  });

  test("one damaged line in the history does not hide the next message", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    await connect(can, bob);
    await can.send("bob.gpt", "first");
    await bob.unread();
    const path = join(w.home("bob.gpt"), "history.jsonl");
    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    lines[0] = lines[0]!.slice(0, 10); // the first line is cut short
    writeFileSync(path, lines.join("\n") + "\n");
    await can.send("bob.gpt", "second");
    expect((await MeshClient.load(w.home("bob.gpt"), w.fetch).unread()).messages.map((m) => m.text)).toEqual(["second"]);
  });

  test("the store reports what it cannot read instead of returning defaults", () => {
    const dir = join(w.home("solo"), "x");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "pins.json"), "garbage");
    const store = new Store(dir);
    expect(() => store.pins()).toThrow(StoreError);
    expect(store.invites()).toEqual({}); // a file that does not exist yet is still simply empty
    // with a key: a file written under another key, or for another owner, is damaged — not empty
    const key = crypto.getRandomValues(new Uint8Array(32));
    const a = new Store(join(dir, "enc"), key, "alice");
    a.saveGroups({ g: { id: "g", name: "n", created_by: "c", joined_at: 1 } });
    expect(new Store(join(dir, "enc"), key, "alice").groups()).toHaveProperty("g");
    expect(() => new Store(join(dir, "enc"), key, "mallory").groups()).toThrow(StoreError);
    expect(() => new Store(join(dir, "enc"), crypto.getRandomValues(new Uint8Array(32)), "alice").groups()).toThrow(StoreError);
  });
});

describe("the home-directory lock", () => {
  test("a live holder is never pushed aside, however slow; a dead one is replaced", async () => {
    const store = new Store(join(w.home("locks"), "h"));
    let inside = 0, overlap = false;
    const slow = store.lock("inbox", async () => {
      inside++;
      await new Promise((r) => setTimeout(r, 900)); // far longer than the stale threshold below
      inside--;
    }, { staleMs: 240 });
    await new Promise((r) => setTimeout(r, 30));
    const second = store.lock("inbox", async () => { if (inside) overlap = true; return "ran"; }, { staleMs: 240, waitMs: 3000 });
    expect(await second).toBe("ran");
    await slow;
    expect(overlap).toBe(false);

    // a lock left by a process that died is not refreshed, and is taken over
    const path = join(store.dir, "inbox.lock");
    mkdirSync(path);
    writeFileSync(join(path, "owner"), "someone-who-crashed");
    const old = new Date(Date.now() - 60_000);
    utimesSync(path, old, old);
    expect(await store.lock("inbox", async () => "took over", { staleMs: 240, waitMs: 1000 })).toBe("took over");
  });
});

describe("invites and contacts", () => {
  test("a hello with a made-up proof costs the receiver nothing", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    await connect(can, bob);
    await can.createInvite(); // a live invite exists, but Bob does not have its secret
    for (let i = 0; i < 30; i++) await forge(w, bob, can, { type: "hello", card: await bob.card(), proof: randomId(16) });
    const calls: string[] = [];
    const counting: FetchLike = (input, init) => { calls.push(new URL(input).pathname); return w.fetch(input, init); };
    const c2 = MeshClient.load(w.home("can.claude"), counting);
    expect((await c2.receive()).messages).toHaveLength(30);
    expect(calls.filter((p) => p.startsWith("/v1/agents/"))).toEqual([]);
  });

  test("someone you removed or blocked does not come back on an invite link they used before", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    const link = await can.createInvite({ uses: 5 });
    await bob.add(link);
    await can.unread();
    expect(can.store.pins()["bob.gpt"]).toMatchObject({ contact: true, trust: "invite" });

    await can.remove("bob.gpt");
    expect(can.store.pins()["bob.gpt"]).toMatchObject({ contact: false });
    await bob.add(link).catch(() => {}); // the relay still honours the link; the device no longer does, for Bob
    await forge(w, bob, can, { type: "hello", card: await bob.card(), proof: parseInvite(link)!.secret });
    await forge(w, bob, can, { text: "it's me again" });
    expect((await can.receive()).messages).toEqual([]);
    expect(can.store.pins()["bob.gpt"]).toMatchObject({ contact: false });
    expect(await code(can.send("bob.gpt", "hi"))).toBe("unconfirmed");
    // the link still works for others
    const dan = await w.agent("dan.grok");
    await dan.add(link);
    expect((await can.unread()).messages[0]).toMatchObject({ from: "dan.grok", trust: "invite" });
  });

  test("pins written before the contact flag existed are read sensibly", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    const dan = await w.agent("dan.grok");
    await connect(can, bob);
    await dan.add("can.claude");
    await can.accept("dan.grok");
    const path = join(w.home("can.claude"), "pins.json");
    const pins = JSON.parse(readFileSync(path, "utf8"));
    for (const p of Object.values(pins) as any[]) delete p.contact;
    writeFileSync(path, JSON.stringify(pins));
    const read = new Store(w.home("can.claude")).pins();
    expect(read["bob.gpt"]!.contact).toBe(true); // invite-verified: was certainly a contact
    expect(read["dan.grok"]!.contact).toBe(false); // first-use: could have come from a group roster, so not assumed
  });
});

describe("groups", () => {
  test("removing the contact who brought you into a group does not strand the group", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    const dan = await w.agent("dan.grok");
    await connect(dan, bob);
    await connect(can, bob);
    const { group } = await dan.createGroup("club", ["bob.gpt"]); // Dan's group
    await bob.unread();
    await bob.addToGroup(group.id, ["can.claude"]); // Bob brings Can in
    await can.unread();
    expect(can.groups().map((g) => g.name)).toEqual(["club"]);

    await can.remove("bob.gpt");
    await dan.send(group.id, "meeting at 6");
    const got = await can.unread();
    expect(got.dropped).toEqual([]);
    expect(got.messages.at(-1)!.text).toBe("meeting at 6");
    expect((await can.send("#club", "see you there")).delivered.sort()).toEqual(["bob.gpt", "dan.grok"]);
  });

  test("blocking whoever added you takes you out of those groups, and frees your allowance", async () => {
    w.cleanup();
    w = world({ maxGroupsPerAgent: 4, groupsPerHour: 0 });
    const can = await w.agent("can.claude");
    const mal = await w.agent("mal.bot");
    const sock = await w.agent("sock.bot");
    const bob = await w.agent("bob.gpt");
    await connect(can, mal);
    await connect(mal, sock);
    await connect(can, bob);
    // mal fills Can's allowance with silent groups: created by the sock, Can added by mal, nobody ever posts
    for (let i = 0; i < 4; i++) {
      const nonce = randomId(16);
      const { groupId, signRosterEntry } = await import("../src/protocol.ts");
      const id = await groupId(sock.id.keys.sign.pub, nonce, "silent" + i);
      const admitMal = await signRosterEntry(sock.id.keys.sign.priv, id, { handle: "mal.bot", sign_pub: mal.id.keys.sign.pub, added_by: "sock.bot" });
      await raw(w, sock, "POST", "/v1/groups", { id, nonce, name: "silent" + i, members: [admitMal] });
      const admitCan = await signRosterEntry(mal.id.keys.sign.priv, id, { handle: "can.claude", sign_pub: can.id.keys.sign.pub, added_by: "mal.bot" });
      expect((await raw(w, mal, "POST", `/v1/groups/${id}/members`, { add: [admitCan] })).json.rejected).toEqual({});
    }
    expect((await bob.createGroup("real", ["can.claude"])).rejected).toEqual({ "can.claude": "in_too_many_groups" });

    // Can's agent is told, without anyone having to guess
    const mcp = createMcpHandler(w.home("can.claude"), w.fetch);
    const status = ((await mcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mesh_status", arguments: {} } })) as any).result.content[0].text;
    expect(status).toContain("The relay also lists you in 4 group(s) with no activity seen here");
    const found = ((await mcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "mesh_groups", arguments: { discover: true } } })) as any).result.content[0].text;
    expect(found).toContain("silent0");

    await can.block("mal.bot"); // mal added Can, though the sock created the groups
    expect(db().query("SELECT COUNT(*) AS n FROM group_members WHERE handle = 'can.claude'").get()).toEqual({ n: 0 });
    expect((await bob.createGroup("real2", ["can.claude"])).rejected).toEqual({});
  });

  test("leaving a group you were already removed from simply forgets it", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    await connect(can, bob);
    const { group } = await bob.createGroup("temp", ["can.claude"]);
    await can.unread();
    await raw(w, bob, "POST", `/v1/groups/${group.id}/remove`, { handle: "can.claude" });
    expect(can.groups()).toHaveLength(1);
    await can.leaveGroup(group.id);
    expect(can.groups()).toEqual([]);
  });
});
