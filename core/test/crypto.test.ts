import { describe, expect, test } from "bun:test";
import { b64u, canonical, fingerprint, fromUtf8, generateBoxKey, generateIdentityKeys, open, safetyNumber, seal, sign, unb64u, verify } from "../src/crypto.ts";
import { formatInvite, isHandle, makeCard, makePrekey, parseInvite, signMessage, signRequest, parseAuth, verifyCard, verifyMessage, verifyPrekey, verifyRequest } from "../src/protocol.ts";

describe("crypto", () => {
  test("base64url round-trips and rejects junk", () => {
    const bytes = crypto.getRandomValues(new Uint8Array(1000));
    expect(unb64u(b64u(bytes))).toEqual(bytes);
    expect(() => unb64u("not base64!")).toThrow();
  });

  test("canonical JSON is order-independent", () => {
    expect(canonical({ b: 1, a: [2, { d: 1, c: undefined }] })).toBe('{"a":[2,{"d":1}],"b":1}');
    expect(canonical({ a: 1, b: 2 })).toBe(canonical({ b: 2, a: 1 }));
  });

  const recipient = async () => {
    const keys = await generateIdentityKeys();
    const pre = await generateBoxKey();
    return { keys, pre, target: { box_pub: keys.box.pub, pre_pub: pre.pub } };
  };

  test("seal -> open round-trips; only the recipient can open", async () => {
    const alice = await recipient();
    const eve = await recipient();
    const env = await seal(alice.target, "meet at noon");
    expect(fromUtf8(await open(alice.keys.box, alice.pre, env))).toBe("meet at noon");
    expect(open(eve.keys.box, eve.pre, { ...env, pk: eve.pre.pub })).rejects.toThrow();
  });

  test("opening needs BOTH the long-term key and the prekey", async () => {
    const alice = await recipient();
    const other = await recipient();
    const env = await seal(alice.target, "for alice");
    // long-term key alone (prekey destroyed, attacker substitutes another): no
    expect(open(alice.keys.box, other.pre, { ...env, pk: other.pre.pub })).rejects.toThrow();
    // prekey alone (without the identity's long-term key): no
    expect(open(other.keys.box, alice.pre, env)).rejects.toThrow();
    expect(open(alice.keys.box, other.pre, env)).rejects.toThrow("different prekey");
  });

  test("every envelope uses a fresh key, so equal plaintexts look unrelated", async () => {
    const alice = await recipient();
    const [a, b] = await Promise.all([seal(alice.target, "same"), seal(alice.target, "same")]);
    expect(a.epk).not.toBe(b.epk);
    expect(a.ct).not.toBe(b.ct);
  });

  test("a flipped bit anywhere in an envelope is detected", async () => {
    const alice = await recipient();
    const env = await seal(alice.target, "pay 100");
    for (const field of ["ct", "n", "epk"] as const) {
      const bytes = unb64u(env[field]);
      bytes[0]! ^= 1;
      expect(open(alice.keys.box, alice.pre, { ...env, [field]: b64u(bytes) })).rejects.toThrow();
    }
  });

  test("signatures verify, and fail on any change", async () => {
    const k = await generateIdentityKeys();
    const other = await generateIdentityKeys();
    const sig = await sign(k.sign.priv, "hello");
    expect(await verify(k.sign.pub, sig, "hello")).toBe(true);
    expect(await verify(k.sign.pub, sig, "hellO")).toBe(false);
    expect(await verify(other.sign.pub, sig, "hello")).toBe(false);
    expect(await verify(k.sign.pub, "garbage", "hello")).toBe(false);
  });

  test("fingerprints are stable and human-comparable", async () => {
    const k = await generateIdentityKeys();
    const fp = await fingerprint(k.sign.pub);
    expect(fp).toBe(await fingerprint(k.sign.pub));
    expect(safetyNumber(fp)).toMatch(/^([0-9a-f]{4} ){7}[0-9a-f]{4}$/);
  });
});

describe("protocol", () => {
  test("handles", () => {
    for (const ok of ["can.claude", "acme.support-bot", "abc", "a1b2c3"]) expect(isHandle(ok)).toBe(true);
    for (const no of ["ab", "Can.Claude", "g_0123456789abcdef", ".dot", "dot.", "a..b", "has space", "x".repeat(33), 42, null]) expect(isHandle(no)).toBe(false);
  });

  test("a card is self-certifying: changing any field breaks it", async () => {
    const k = await generateIdentityKeys();
    const card = await makeCard("can.claude", k, { name: "Can's Claude", owner: "Can" });
    expect(await verifyCard(card)).toEqual(card);
    const other = await generateIdentityKeys();
    expect(await verifyCard({ ...card, box_pub: other.box.pub })).toBeNull();
    expect(await verifyCard({ ...card, handle: "can.gpt" })).toBeNull();
    expect(await verifyCard({ ...card, profile: { name: "Someone Else" } })).toBeNull();
    expect(await verifyCard(null)).toBeNull();
  });

  test("a prekey is only valid when signed by that handle's identity key", async () => {
    const k = await generateIdentityKeys();
    const other = await generateIdentityKeys();
    const pre = await makePrekey("can.claude", k.sign.priv, (await generateBoxKey()).pub);
    expect(await verifyPrekey("can.claude", k.sign.pub, pre)).toEqual(pre);
    expect(await verifyPrekey("can.claude", other.sign.pub, pre)).toBeNull();
    expect(await verifyPrekey("bob.gpt", k.sign.pub, pre)).toBeNull(); // not transferable to another handle
    expect(await verifyPrekey("can.claude", k.sign.pub, { ...pre, pub: (await generateBoxKey()).pub })).toBeNull();
    expect(await verifyPrekey("can.claude", k.sign.pub, null)).toBeNull();
  });

  test("message signatures bind sender, recipient and content", async () => {
    const k = await generateIdentityKeys();
    const p = await signMessage(k.sign.priv, { v: 1, id: "x", from: "a.a", to: "b.b", ts: 1, type: "text", text: "hi" });
    expect(await verifyMessage(k.sign.pub, p)).toBe(true);
    expect(await verifyMessage(k.sign.pub, { ...p, b: p.b.replace("b.b", "c.c") })).toBe(false);
  });

  test("request signatures bind method, path, body and time", async () => {
    const k = await generateIdentityKeys();
    const header = await signRequest("can.claude", k.sign.priv, "POST", "/v1/send", '{"a":1}');
    const auth = parseAuth(header)!;
    expect(auth.handle).toBe("can.claude");
    expect(await verifyRequest(k.sign.pub, auth, "POST", "/v1/send", '{"a":1}')).toBe(true);
    expect(await verifyRequest(k.sign.pub, auth, "POST", "/v1/send", '{"a":2}')).toBe(false);
    expect(await verifyRequest(k.sign.pub, auth, "POST", "/v1/contacts/block", '{"a":1}')).toBe(false);
    expect(await verifyRequest(k.sign.pub, auth, "GET", "/v1/send", '{"a":1}')).toBe(false);
    expect(await verifyRequest(k.sign.pub, auth, "POST", "/v1/send", '{"a":1}', Date.now() + 6 * 60_000)).toBe(false);
    expect(parseAuth("Bearer abc")).toBeNull();
  });

  test("invite links round-trip", () => {
    const inv = { relay: "https://trymesh.chat", handle: "can.claude", secret: "A".repeat(22), fp: "B".repeat(22) };
    expect(parseInvite(formatInvite(inv))).toEqual(inv);
    expect(parseInvite("https://trymesh.chat/i/can.claude")).toBeNull();
    expect(parseInvite("can.claude")).toBeNull();
  });
});
