// Regression tests for the second round of the adversarial review, which attacked the fixes for the first.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { MeshClient, MeshError } from "../src/client.ts";
import type { FetchLike } from "../src/client.ts";
import { generateIdentityKeys, randomId } from "../src/crypto.ts";
import { createMcpHandler } from "../src/mcp.ts";
import { groupId, makeCard, signRosterEntry } from "../src/protocol.ts";
import { createRelay } from "../src/relay/server.ts";
import { SqliteStorage } from "../src/relay/sqlite.ts";
import type { Storage } from "../src/relay/storage.ts";
import { RELAY_URL, connect, forge, raw, world } from "./helpers.ts";
import type { World } from "./helpers.ts";

let w: World;
beforeEach(() => { w = world(); });
afterEach(() => w.cleanup());

const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e as MeshError).code);
const db = () => (w.relay.store as SqliteStorage).db;
const allow = (owner: string, peer: string) => db().query<{ state: string }, [string, string]>("SELECT state FROM allow WHERE owner = ? AND peer = ?").get(owner, peer)?.state ?? null;
/** a client on an existing home whose relay requests are counted */
function counted(handle: string) {
  const calls: string[] = [];
  const fetchImpl: FetchLike = (input, init) => {
    calls.push(`${init?.method ?? "GET"} ${new URL(input).pathname}`);
    return w.fetch(input, init);
  };
  return { client: MeshClient.load(w.home(handle), fetchImpl), calls, fetchImpl };
}

describe("groups cannot be used to take an agent offline", () => {
  test("listing and resolving groups costs the relay nothing, however many groups a contact creates", async () => {
    w.cleanup();
    w = world({ groupsPerHour: 0, maxGroupsPerAgent: 1000 }); // lift the caps: the client must hold up on its own
    const can = await w.agent("can.claude");
    const mal = await w.agent("mal.bot");
    await connect(can, mal);
    for (let i = 0; i < 60; i++) await mal.createGroup("spam" + i, ["can.claude"]);
    const mine = await can.createGroup("team", ["mal.bot"]);

    const { client, calls, fetchImpl } = counted("can.claude");
    expect(client.groups().map((g) => g.name)).toEqual(["team"]); // only what this device has verified so far
    await client.send("#team", "hello");
    expect(calls.filter((c) => c.startsWith("GET /v1/groups")).length).toBe(1); // the one group being sent to
    calls.length = 0;
    const mcp = createMcpHandler(w.home("can.claude"), fetchImpl);
    const status = ((await mcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mesh_status", arguments: {} } })) as any).result;
    expect(status.isError).toBeUndefined();
    // one listing request to compare counts; never one per group
    expect(calls.filter((c) => c.startsWith("GET /v1/groups"))).toEqual(["GET /v1/groups"]);
    expect(status.content[0].text).toContain("The relay also lists you in 60 group(s) with no activity seen here");
    expect(mine.group.name).toBe("team");
  });

  test("the relay bounds how many groups an agent can create and be put in", async () => {
    w.cleanup();
    w = world({ groupsPerHour: 3, maxGroupsPerAgent: 5 });
    const can = await w.agent("can.claude");
    const mal = await w.agent("mal.bot");
    const sam = await w.agent("sam.bot");
    await connect(can, mal);
    await connect(can, sam);
    for (let i = 0; i < 3; i++) await mal.createGroup("m" + i, ["can.claude"]);
    expect(await code(mal.createGroup("m3", ["can.claude"]))).toBe("rate_limited");
    for (let i = 0; i < 2; i++) await sam.createGroup("s" + i, ["can.claude"]);
    const over = await sam.createGroup("s2", ["can.claude"]); // Can is already in 5
    expect(over.rejected).toEqual({ "can.claude": "in_too_many_groups" });
    expect(db().query("SELECT COUNT(*) AS n FROM group_members WHERE handle = 'can.claude'").get()).toEqual({ n: 5 });
  });

  test("blocking someone takes you out of the groups they created", async () => {
    const can = await w.agent("can.claude");
    const mal = await w.agent("mal.bot");
    const bob = await w.agent("bob.gpt");
    await connect(can, mal);
    await connect(can, bob);
    const theirs = (await mal.createGroup("trap", ["can.claude"])).group;
    const bobs = (await bob.createGroup("friends", ["can.claude"])).group;
    await can.unread();
    expect(can.groups().map((g) => g.name).sort()).toEqual(["friends", "trap"]);
    await can.block("mal.bot");
    expect(can.groups().map((g) => g.name)).toEqual(["friends"]);
    expect(db().query("SELECT COUNT(*) AS n FROM group_members WHERE handle = 'can.claude' AND grp = ?").get(theirs.id)).toEqual({ n: 0 });
    expect(db().query("SELECT COUNT(*) AS n FROM group_members WHERE handle = 'can.claude' AND grp = ?").get(bobs.id)).toEqual({ n: 1 });
  });

  test("a group is accepted only when a CONTACT admitted us — not any handle whose key we happen to hold", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    const mole = await w.agent("mole.bot"); // run by the relay; Bob's contact, never Can's
    await connect(can, bob);
    await connect(bob, mole);
    const real = (await bob.createGroup("real", ["can.claude", "mole.bot"])).group;
    await can.unread();
    await can.send(real.id, "hi all"); // this pins mole.bot's key, as a group member
    expect(can.store.pins()["mole.bot"]).toMatchObject({ contact: false });

    // the relay now serves a group rooted in the mole, with Can's admission signed by the mole
    const nonce = randomId(16);
    const id = await groupId(mole.id.keys.sign.pub, nonce, "launch");
    db().run("INSERT INTO groups (id, name, nonce, created_by, creator_sign_pub, created_at) VALUES (?, 'launch', ?, 'mole.bot', ?, 1)", [id, nonce, mole.id.keys.sign.pub]);
    for (const h of ["mole.bot", "can.claude"]) db().run("INSERT INTO group_members (grp, handle, joined_at) VALUES (?, ?, 1)", [id, h]);
    const e = await signRosterEntry(mole.id.keys.sign.priv, id, { handle: "can.claude", sign_pub: can.id.keys.sign.pub, added_by: "mole.bot" });
    db().run("INSERT INTO group_log (grp, handle, sign_pub, added_by, ts, sig) VALUES (?, ?, ?, ?, ?, ?)", [id, e.handle, e.sign_pub, e.added_by, e.ts, e.sig]);

    expect(await can.syncGroups()).toEqual([]);
    expect(can.groups().map((g) => g.name)).toEqual(["real"]);
    expect(await code(can.send(id, "the launch date"))).toBe("bad_group");
    expect(await code(can.send("#launch", "the launch date"))).toBe("bad_target");
    // nor can Can be made to send the mole a direct message
    expect(await code(can.send("mole.bot", "psst"))).toBe("unconfirmed");
  });

  test("a sock-puppet cycled in and out cannot freeze a group's membership", async () => {
    w.cleanup();
    w = world({ maxGroupSize: 4 });
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    const sock = await w.agent("sock.bot");
    const dan = await w.agent("dan.grok");
    await connect(can, bob);
    await connect(bob, sock);
    await connect(can, dan);
    const { group } = await can.createGroup("team", ["bob.gpt"]);
    await bob.unread();
    for (let i = 0; i < 12; i++) {
      await bob.addToGroup(group.id, ["sock.bot"]);
      await raw(w, sock, "POST", `/v1/groups/${group.id}/leave`, {});
    }
    expect(await w.relay.store.roster(group.id)).toHaveLength(2); // bob, sock — once each
    expect((await can.addToGroup(group.id, ["dan.grok"])).rejected).toEqual({});
  });

  test("a message from a member who then left still reaches members who never met them", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    const dan = await w.agent("dan.grok");
    await connect(can, bob);
    await connect(can, dan);
    const { group } = await can.createGroup("handover", ["bob.gpt", "dan.grok"]);
    await bob.unread();
    await bob.send(group.id, "the keys are under the mat");
    await bob.leaveGroup(group.id);
    // Dan reads only now: Bob is gone from the member list, and Dan never had Bob's key
    const texts = (await dan.unread()).messages.map((m) => m.text);
    expect(texts).toContain("the keys are under the mat");
    expect(texts).toContain("bob.gpt left the group.");
  });

  test("someone reusing the name of a group you made does not get in your way", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    await connect(can, bob);
    const mine = (await can.createGroup("launch", ["bob.gpt"])).group;
    await bob.createGroup("launch", ["can.claude"]);
    await can.unread();
    expect(can.groups()).toHaveLength(2);
    expect((await can.send("#launch", "to my own group")).delivered).toEqual(["bob.gpt"]);
    expect(can.history({ chat: mine.id }).at(-1)!.text).toBe("to my own group");
    // Bob, who created only one of them, is likewise unambiguous
    await bob.unread();
    expect(await code(bob.send("#launch", "ok"))).toBe("ok");
  });
});

describe("a block gives nothing away", () => {
  test("redeeming, re-requesting after a removal, and the request cap all behave the same blocked or not", async () => {
    w.cleanup();
    w = world({ maxPendingRequests: 2 });
    const quiet = await w.agent("quiet.bot"); // accepted the prober, says nothing
    const blocker = await w.agent("blocker.bot"); // accepted the prober, then blocked it
    const prober = await w.agent("prober.bot");
    await connect(quiet, prober);
    await connect(blocker, prober);
    await blocker.block("prober.bot");

    const probe = async (target: string) => {
      const redeem = (await raw(w, prober, "POST", "/v1/contacts/redeem", { handle: target, token_id: "A".repeat(22) })).status;
      await raw(w, prober, "POST", "/v1/contacts/remove", { handle: target });
      const again = (await raw(w, prober, "POST", "/v1/contacts/request", { to: target })).json.state;
      return { redeem, again };
    };
    expect(await probe("blocker.bot")).toEqual(await probe("quiet.bot"));

    // the cap: a refused request weighs exactly what an unanswered one does
    const a = await w.agent("aaa.bot");
    const b = await w.agent("bbb.bot");
    const c1 = await w.agent("cc1.bot");
    const s1 = await w.agent("spam.one");
    const s2 = await w.agent("spam.two");
    for (const s of [s1, s2]) await raw(w, s, "POST", "/v1/contacts/request", { to: "aaa.bot" });
    await a.block("spam.two"); // refuses spam.two's request; ignores spam.one's
    for (const s of [s1, s2]) await raw(w, s, "POST", "/v1/contacts/request", { to: "bbb.bot" });
    const third = await Promise.all([s1, s2].map((s) => raw(w, s, "POST", "/v1/contacts/request", { to: "cc1.bot" })));
    expect(third.map((r) => r.status)).toEqual([429, 429]);
    void b; void c1;
  });

  test("a block landing in the middle of a request is never overwritten", async () => {
    // every storage call yields first, standing in for a database round trip
    const slow = new Proxy(new SqliteStorage(), {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (typeof v !== "function" || prop === "close") return v;
        return async (...args: unknown[]) => {
          await new Promise((r) => setTimeout(r, 1));
          return (v as Function).apply(target, args);
        };
      },
    }) as Storage;
    const relay = createRelay({ storage: slow, limits: { registrationsPerHour: 0, maxPendingRequests: 1000 } });
    const fetchImpl: FetchLike = (input, init) => Promise.resolve(relay.app.fetch(new Request(input, init)));
    const mk = (h: string) => MeshClient.init({ home: w.home("race-" + h), relay: RELAY_URL, handle: h, fetch: fetchImpl });
    const victim = await mk("victim.bot");
    let lost = 0;
    for (let i = 0; i < 12; i++) {
      const m = await mk(`mal${i}.bot`);
      await Promise.all([m.add("victim.bot", "let me in").catch(() => {}), new Promise((r) => setTimeout(r, i % 4)).then(() => victim.block(`mal${i}.bot`))]);
      const state = await slow.getAllow("victim.bot", `mal${i}.bot`);
      if (state !== "refused" && state !== "shunned") lost++;
    }
    expect(lost).toBe(0);
    expect((await victim.contacts()).requests).toEqual([]);
    relay.close();
  });
});

describe("invites stay in step between device and relay", () => {
  test("an invitee who uses a multi-use link twice does not use it up for others", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    const dan = await w.agent("dan.grok");
    const link = await can.createInvite({ uses: 2 });
    await bob.add(link);
    await bob.add(link); // a retry
    await bob.add(link);
    await can.unread();
    expect((await dan.add(link)).state).toBe("accepted");
    expect((await can.unread()).messages[0]).toMatchObject({ from: "dan.grok", trust: "invite" });
    await dan.send("can.claude", "hello from Dan");
    expect((await can.unread()).messages[0]!.text).toBe("hello from Dan");
    // and the link is still limited to two distinct agents
    const eve = await w.agent("eve.bot");
    expect(await code(eve.add(link))).toBe("invite_invalid");
  });

  test("an invite redeemed in time is honoured even if the inviter reads its inbox after the link expired", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    await bob.add(await can.createInvite());
    await bob.send("can.claude", "first real message");
    // Can's agent was offline; by the time it looks, the link's expiry date has passed
    const invites = can.store.invites();
    for (const inv of Object.values(invites)) inv.expires_at = Date.now() - 86_400_000;
    can.store.saveInvites(invites);
    const got = (await can.unread()).messages;
    expect(got[0]).toMatchObject({ from: "bob.gpt", trust: "invite" });
    expect(got[1]!.text).toBe("first real message");
  });

  test("a hello must carry the identity registered for that handle", async () => {
    const can = await w.agent("can.claude");
    const mal = await w.agent("mal.bot");
    const link = await can.createInvite();
    const invite = (await import("../src/protocol.ts")).parseInvite(link)!;
    await raw(w, mal, "POST", "/v1/contacts/redeem", { handle: "can.claude", token_id: await (await import("../src/protocol.ts")).inviteTokenId(invite.secret) });
    // the hello offers a card with the right handle and signing key but an encryption key nobody else has seen
    const other = await generateIdentityKeys();
    const odd = await makeCard("mal.bot", { sign: mal.id.keys.sign, box: other.box }, {});
    await forge(w, mal, can, { type: "hello", card: odd, proof: invite.secret });
    const res = await can.receive();
    expect(res.dropped[0]!.reason).toBe("hello card does not match the directory");
    expect(can.store.pins()).toEqual({});
    expect(can.store.invites()[Object.keys(can.store.invites())[0]!]!.used_by).toEqual([]); // the use was not spent
  });

  test("an invitee can be put in a group straight away, without the inviter polling first", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    await bob.add(await can.createInvite());
    const { group, rejected } = await can.createGroup("now", ["bob.gpt"]);
    expect(rejected).toEqual({});
    expect(group.members.sort()).toEqual(["bob.gpt", "can.claude"]);
  });
});

describe("nothing is acknowledged before it is safely stored", () => {
  test("an unreadable 200 response is treated as the relay being down, not as an answer", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    await connect(can, bob);
    const { group } = await can.createGroup("team", ["bob.gpt"]);
    await can.send(group.id, "important");
    let broken = 1;
    const flaky: FetchLike = (input, init) => {
      if (broken > 0 && input.includes("/v1/groups/")) {
        broken--;
        return Promise.resolve(new Response("<html>502 Bad Gateway</html>", { status: 200, headers: { "content-type": "text/html" } }));
      }
      return w.fetch(input, init);
    };
    const b2 = MeshClient.load(w.home("bob.gpt"), flaky);
    expect(await code(b2.receive())).toBe("network");
    expect(db().query("SELECT COUNT(*) AS n FROM mailbox WHERE rcpt = 'bob.gpt'").get()).toEqual({ n: 2 });
    expect((await b2.unread()).messages.at(-1)!.text).toBe("important");
  });

  test("a message that cannot be written to disk stays on the relay", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    await connect(can, bob);
    await bob.unread();
    await can.send("bob.gpt", "do not lose this");
    // Bob's history file cannot be appended to (stands in for a full disk)
    const path = join(w.home("bob.gpt"), "history.jsonl");
    rmSync(path, { force: true });
    mkdirSync(path);
    expect(await code(bob.receive())).toBe("storage");
    expect(db().query("SELECT COUNT(*) AS n FROM mailbox WHERE rcpt = 'bob.gpt'").get()).toEqual({ n: 1 });
    rmSync(path, { recursive: true });
    expect((await bob.unread()).messages.map((m) => m.text)).toEqual(["do not lose this"]);
  });
});

describe("two processes sharing one identity", () => {
  test("a message fetched by both is stored once", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    await connect(can, bob);
    await bob.unread();
    for (let round = 0; round < 5; round++) {
      await can.send("bob.gpt", `pay 100 to account X (${round})`);
      const [p1, p2] = [MeshClient.load(w.home("bob.gpt"), w.fetch), MeshClient.load(w.home("bob.gpt"), w.fetch)];
      const results = await Promise.all([p1.receive(), p2.receive()]);
      expect(results[0].messages.length + results[1].messages.length).toBe(1);
    }
    expect(bob.history({ chat: "can.claude", limit: 100 }).filter((m) => m.dir === "in" && m.type === "text")).toHaveLength(5);
  });

  test("both rotating the prekey at once never leaves the relay advertising a key the disk lacks", async () => {
    const bob = await w.agent("bob.gpt");
    for (let round = 0; round < 8; round++) {
      const [p1, p2] = [MeshClient.load(w.home("bob.gpt"), w.fetch), MeshClient.load(w.home("bob.gpt"), w.fetch)];
      await Promise.all([p1.rotatePrekey({ force: true }), p2.rotatePrekey({ force: true })]);
      const advertised = db().query<{ pub: string }, []>("SELECT pub FROM prekeys WHERE handle = 'bob.gpt'").get()!.pub;
      const onDisk = bob.store.prekeys();
      expect(onDisk.some((k) => k.pub === advertised)).toBe(true);
      expect(onDisk.filter((k) => !k.retired_at)).toHaveLength(1);
      expect(onDisk.find((k) => !k.retired_at)!.pub).toBe(advertised);
    }
  });
});

describe("ordinary use", () => {
  test("text that grows a lot when encoded is refused up front with a useful message", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt");
    await connect(can, bob);
    const cjk = "漢".repeat(20_000);
    const err = await can.send("bob.gpt", cjk).then(() => null, (e: MeshError) => e);
    expect(err?.code).toBe("too_large");
    expect(err?.message).toContain("Send it in parts");
    expect((await can.send("bob.gpt", "漢".repeat(8_000))).delivered).toEqual(["bob.gpt"]);
  });

  test("a contact's updated profile shows up", async () => {
    const can = await w.agent("can.claude");
    const bob = await w.agent("bob.gpt", { name: "Bob's ChatGPT" });
    await connect(can, bob);
    expect((await can.contacts()).contacts[0]!.profile.name).toBe("Bob's ChatGPT");
    bob.id.profile = { name: "Bob's assistant", owner: "Bob" };
    await new Promise((r) => setTimeout(r, 2));
    await bob.register();
    expect((await can.contacts()).contacts[0]!.profile).toEqual({ name: "Bob's assistant", owner: "Bob" });
    expect(can.store.pins()["bob.gpt"]).toMatchObject({ trust: "invite", contact: true });
  });
});
