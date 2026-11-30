// One conformance suite, run against every Storage implementation.
// Postgres runs when MESH_TEST_PG points at a server where databases can be created, e.g.
//   MESH_TEST_PG=postgres://mesh@127.0.0.1:5432/postgres bun test
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { PostgresStorage } from "../src/relay/postgres.ts";
import { SqliteStorage } from "../src/relay/sqlite.ts";
import type { Storage } from "../src/relay/storage.ts";
import type { Card } from "../src/protocol.ts";

const PG = process.env.MESH_TEST_PG;

const card = (handle: string): Card => ({ handle, sign_pub: "S-" + handle, box_pub: "B-" + handle, profile: { name: handle }, ts: 1, sig: "sig" });
const env = (rcpt: string, sender: string, id: string, group: string | null = null) => ({ rcpt, sender, id, group, env: JSON.stringify({ v: 1, epk: "e", pk: "p", n: "n", ct: id }), ts: Date.now() });

function conformance(name: string, open: () => Promise<Storage>, close: (s: Storage) => Promise<void>) {
  describe(`Storage: ${name}`, () => {
    let s: Storage;
    beforeAll(async () => { s = await open(); });
    afterAll(() => close(s));

    test("agents: insert, read back in caller order, keys never change", async () => {
      await s.putAgent(card("aaa"));
      await s.putAgent(card("bbb"));
      expect(await s.getAgent("aaa")).toEqual(card("aaa"));
      expect(await s.getAgent("zzz")).toBeNull();
      expect((await s.getAgents(["bbb", "nope", "aaa"])).map((c) => c.handle)).toEqual(["bbb", "aaa"]);
      await s.putAgent({ ...card("aaa"), profile: { name: "renamed" }, ts: 2, sig: "sig2" });
      expect(await s.getAgent("aaa")).toMatchObject({ profile: { name: "renamed" }, ts: 2, sign_pub: "S-aaa" });
    });

    test("prekeys: one current prekey per agent, replaced only by a newer one", async () => {
      await s.putPrekey("aaa", { pub: "P1", ts: 10, sig: "s1" });
      await s.putPrekey("aaa", { pub: "P2", ts: 20, sig: "s2" });
      await s.putPrekey("aaa", { pub: "P0", ts: 5, sig: "s0" }); // an old one replayed
      await s.putPrekey("bbb", { pub: "PB", ts: 1, sig: "sb" });
      expect(Object.fromEntries(await s.getPrekeys(["aaa", "bbb", "zzz"]))).toEqual({ aaa: { pub: "P2", ts: 20, sig: "s2" }, bbb: { pub: "PB", ts: 1, sig: "sb" } });
    });

    test("consent graph", async () => {
      expect(await s.getAllow("aaa", "bbb")).toBeNull();
      await s.setAllow("aaa", "bbb", "pending", "note");
      await s.setAllow("ccc", "bbb", "pending");
      expect(await s.getAllow("aaa", "bbb")).toBe("pending");
      expect(await s.countRequestsFor("aaa")).toBe(1);
      expect(await s.countRequestsBy("bbb")).toBe(2);
      expect(await s.listAllow("aaa")).toMatchObject([{ peer: "bbb", state: "pending", note: "note" }]);
      await s.setAllow("aaa", "bbb", "accepted");
      expect(Object.fromEntries(await s.getAllowMany(["aaa", "ccc", "ddd"], "bbb"))).toEqual({ aaa: "accepted", ccc: "pending" });
      await s.deleteAllow("ccc", "bbb");
      expect(await s.getAllow("ccc", "bbb")).toBeNull();
    });

    test("invites are spent exactly as many times as allowed, even when raced", async () => {
      expect(await s.putInvite("tok1", "aaa", 3, Date.now() + 60_000)).toBe(true);
      expect(await s.putInvite("tok1", "mallory", 99, Date.now() + 60_000)).toBe(false); // someone else's token cannot be overwritten
      const racers = Array.from({ length: 20 }, (_, i) => s.redeemInvite("tok1", "aaa", "racer" + i, Date.now()));
      expect((await Promise.all(racers)).filter(Boolean)).toHaveLength(3);
      expect(await s.redeemInvite("tok1", "bbb", "x", Date.now())).toBe(false); // wrong inviter
      await s.putInvite("tok2", "aaa", 1, Date.now() - 1);
      expect(await s.redeemInvite("tok2", "aaa", "late", Date.now())).toBe(false); // expired
      await s.putInvite("tok3", "aaa", 1, Date.now() + 60_000);
      await s.setAllow("aaa", "enemy", "blocked");
      await s.setAllow("aaa", "pest", "refused");
      expect(await s.redeemInvite("tok3", "aaa", "enemy", Date.now())).toBe(false); // blocked
      expect(await s.redeemInvite("tok3", "aaa", "pest", Date.now())).toBe(false); // refused
      expect(await s.redeemInvite("tok3", "aaa", "friend", Date.now())).toBe(true);
      expect(await s.getAllow("aaa", "friend")).toBe("accepted");
      expect(await s.getAllow("friend", "aaa")).toBe("accepted");
    });

    test("a block racing an invite redemption is never undone by it", async () => {
      let undone = 0;
      for (let i = 0; i < 25; i++) {
        const [inv, who] = ["inviter" + i, "guest" + i];
        await s.putInvite("race" + i, inv, 1, Date.now() + 60_000);
        const block = s.transitionAllow(inv, who, { accepted: "blocked", pending: "refused", none: "shunned" });
        const [redeemed] = await Promise.all(i % 2 ? [s.redeemInvite("race" + i, inv, who, Date.now()), block] : [block.then(() => s.redeemInvite("race" + i, inv, who, Date.now())), block]);
        const state = await s.getAllow(inv, who);
        // whichever came first, the inviter's row ends as a block
        if (state !== "blocked" && state !== "shunned") undone++;
        void redeemed;
      }
      expect(undone).toBe(0);
    });

    test("mailbox: ordered, idempotent, capped, acknowledged by id", async () => {
      expect([...(await s.enqueue([env("rcp", "aaa", "m1"), env("rcp", "aaa", "m2"), env("rcp", "bbb", "m1")], 10))]).toEqual([]);
      await s.enqueue([env("rcp", "aaa", "m1")], 10); // duplicate id from the same sender
      const box = await s.inbox("rcp", 100);
      expect(box.map((d) => `${d.from}/${d.id}`)).toEqual(["aaa/m1", "aaa/m2", "bbb/m1"]);
      expect(box[0]!.env).toEqual({ v: 1, epk: "e", pk: "p", n: "n", ct: "m1" });
      expect(box.every((d) => typeof d.seq === "number" && typeof d.ts === "number")).toBe(true);
      expect((await s.inbox("rcp", 2)).length).toBe(2);

      // acking the newest must not delete an older one that was never delivered
      expect(await s.ack("rcp", [box[2]!.seq])).toBe(1);
      expect((await s.inbox("rcp", 100)).map((d) => d.id)).toEqual(["m1", "m2"]);
      expect(await s.ack("other", [box[0]!.seq])).toBe(0); // someone else's seq
      expect(await s.ack("rcp", [box[0]!.seq, box[1]!.seq])).toBe(2);
      expect(await s.inbox("rcp", 100)).toEqual([]);

      await s.enqueue([env("small", "aaa", "1"), env("small", "aaa", "2")], 2);
      expect([...(await s.enqueue([env("small", "aaa", "3"), env("roomy", "aaa", "3")], 2))]).toEqual(["small"]);
      expect((await s.inbox("roomy", 10)).length).toBe(1);
    });

    test("groups: membership, roster log, size cap, cleanup", async () => {
      const g = { id: "g_" + "1".repeat(32), name: "team", nonce: "n", created_by: "aaa", creator_sign_pub: "S-aaa", created_at: 5 };
      await s.createGroup(g);
      expect(await s.getGroup(g.id)).toEqual(g);
      expect(await s.addMember(g.id, "aaa", null, 3)).toBe("ok");
      const entry = (h: string) => ({ handle: h, sign_pub: "S-" + h, added_by: "aaa", ts: 7, sig: "sig-" + h });
      // concurrent admissions never overshoot the cap
      const results = await Promise.all(["bbb", "ccc", "ddd", "eee"].map((h) => s.addMember(g.id, h, entry(h), 3)));
      expect(results.filter((r) => r === "ok")).toHaveLength(2);
      expect((await s.groupMembers(g.id)).length).toBe(3);
      expect(await s.roster(g.id)).toHaveLength(2);
      expect((await s.roster(g.id))[0]).toMatchObject({ added_by: "aaa", ts: 7 });
      expect(await s.isMember(g.id, "aaa")).toBe(true);
      expect(await s.isMember(g.id, "zzz")).toBe(false);
      expect(await s.groupsOf("aaa")).toMatchObject([{ id: g.id, name: "team", members: 3 }]);

      const [first] = (await s.groupMembers(g.id)).filter((h) => h !== "aaa");
      await s.removeMember(g.id, first!);
      expect(await s.roster(g.id)).toHaveLength(2); // the log outlives membership
      for (const h of await s.groupMembers(g.id)) await s.removeMember(g.id, h);
      expect(await s.getGroup(g.id)).toBeNull();
      expect(await s.roster(g.id)).toEqual([]);
    });

    test("the admission log cannot be grown without bound by cycling a member", async () => {
      const g = { id: "g_" + "2".repeat(32), name: "cycle", nonce: "n", created_by: "aaa", creator_sign_pub: "S-aaa", created_at: 5 };
      await s.createGroup(g);
      await s.addMember(g.id, "aaa", null, 2);
      const entry = { handle: "bbb", sign_pub: "S-bbb", added_by: "aaa", ts: 7, sig: "sig" };
      // cycling the same identity in and out adds nothing: its first admission still proves it
      for (let i = 0; i < 20; i++) {
        expect(await s.addMember(g.id, "bbb", { ...entry, ts: 7 + i }, 2)).toBe("ok");
        await s.removeMember(g.id, "bbb");
      }
      expect(await s.roster(g.id)).toHaveLength(1);
      // distinct identities are what is bounded: 2 x maxSize ever admitted
      let admitted = 1;
      for (let i = 0; i < 10; i++) {
        if ((await s.addMember(g.id, "sock" + i, { ...entry, handle: "sock" + i, sign_pub: "S-sock" + i }, 2)) === "ok") admitted++;
        await s.removeMember(g.id, "sock" + i);
      }
      expect(admitted).toBe(4);
      expect(await s.roster(g.id)).toHaveLength(4);
      expect(await s.addMember(g.id, "bbb", entry, 2)).toBe("ok"); // someone already in the log can still come back
    });

    test("caps are enforced in the same step as the write, so a parallel burst cannot pass them", async () => {
      // 40 different agents are asked by one requester at once, with room for 5 open requests
      const burst = await Promise.all(Array.from({ length: 40 }, (_, i) => s.transitionAllow("cap-target" + i, "greedy", { none: "pending" }, null, 5)));
      expect(burst.filter((r) => r === "pending")).toHaveLength(5);
      expect(burst.filter((r) => r === "capped")).toHaveLength(35);
      expect(await s.countRequestsBy("greedy")).toBe(5);
      // re-asking someone already asked is not a new request, so it is not capped
      expect(await s.transitionAllow("cap-target" + burst.indexOf("pending"), "greedy", { none: "pending", pending: "pending" }, "again", 5)).toBe("pending");

      // one agent is added to 12 groups at once, with an allowance of 3
      const ids = Array.from({ length: 12 }, (_, i) => "g_" + i.toString(16).padStart(2, "0").repeat(16));
      for (const id of ids) {
        await s.createGroup({ id, name: "x", nonce: "n", created_by: "owner", creator_sign_pub: "S", created_at: 1 });
        await s.addMember(id, "owner" + id, null, 10);
      }
      const adds = await Promise.all(ids.map((id) => s.addMember(id, "popular", { handle: "popular", sign_pub: "S-p", added_by: "owner", ts: 1, sig: "s" }, 10, 3)));
      expect(adds.filter((r) => r === "ok")).toHaveLength(3);
      expect(adds.filter((r) => r === "too_many_groups")).toHaveLength(9);
      expect((await s.groupsOf("popular")).length).toBe(3);
    });

    test("consent transitions are atomic and depend on the current state", async () => {
      const t = (change: Parameters<Storage["transitionAllow"]>[2], note?: string | null) => s.transitionAllow("ttt", "uuu", change, note);
      expect(await t({ pending: "accepted" })).toBeNull(); // no row, no rule for "none": nothing happens
      expect(await t({ none: "pending" }, "note-1")).toBe("pending");
      expect((await s.listAllow("ttt"))[0]).toMatchObject({ peer: "uuu", state: "pending", note: "note-1" });
      expect(await t({ none: "shunned", pending: "refused" })).toBe("refused");
      expect((await s.listAllow("ttt"))[0]!.note).toBe("note-1"); // a transition without a note keeps the old one
      expect(await t({ none: "pending", pending: "pending", shunned: "refused" }, "note-2")).toBe("refused"); // refused is left alone
      expect(await s.countRequestsBy("uuu")).toBe(1); // a refused request still counts as outstanding
      expect(await t({ refused: "shunned" })).toBe("shunned");
      expect(await s.countRequestsBy("uuu")).toBe(0);
      expect(await t({ shunned: "delete" })).toBeNull();
      expect(await s.getAllow("ttt", "uuu")).toBeNull();

      // 40 racers: half request, half block. Whatever the interleaving, a block is never overwritten by a request.
      const racers = Array.from({ length: 40 }, (_, i) =>
        i % 2 ? s.transitionAllow("race", "peer" + (i >> 2), { none: "pending", pending: "pending", shunned: "refused" }, "n")
              : s.transitionAllow("race", "peer" + (i >> 2), { accepted: "blocked", pending: "refused", none: "shunned" }));
      await Promise.all(racers);
      for (const row of await s.listAllow("race")) expect(["refused", "shunned"]).toContain(row.state);
    });

    test("sweep drops expired envelopes and invites only", async () => {
      await s.enqueue([{ ...env("sweep", "aaa", "old"), ts: Date.now() - 100_000 }, env("sweep", "aaa", "new")], 10);
      await s.putInvite("gone", "aaa", 1, Date.now() - 1);
      await s.sweep(Date.now(), 50_000);
      expect((await s.inbox("sweep", 10)).map((d) => d.id)).toEqual(["new"]);
      expect(await s.redeemInvite("gone", "aaa", "anyone", 0)).toBe(false);
    });
  });
}

conformance("sqlite", async () => new SqliteStorage(), async (s) => s.close());

if (PG) {
  const dbName = "mesh_conf_" + Date.now();
  const admin = new SQL(PG);
  conformance(
    "postgres",
    async () => {
      await admin.unsafe(`CREATE DATABASE ${dbName}`);
      const url = new URL(PG);
      url.pathname = "/" + dbName;
      return PostgresStorage.connect(url.toString());
    },
    async (s) => {
      await (s as PostgresStorage).sql.close();
      await admin.unsafe(`DROP DATABASE ${dbName}`);
      await admin.close();
    },
  );
} else {
  test.skip("Storage: postgres (set MESH_TEST_PG to run)", () => {});
}
