// Load test against a running relay, over real HTTP connections.
//   bun run examples/loadtest.ts <relay-url> [agents=200] [messages=20000] [concurrency=64] [parked=2000]
//
// Start the relay with limits lifted, e.g.
//   MESH_LIMITS='{"requestsPerMinutePerIp":0,"registrationsPerHour":0,"sendsPerMinute":0,"envelopesPerMinute":0,"requestsPerMinute":0,"lookupsPerMinute":0}' bun run relay
//
// Requests are signed up front, so the client's own crypto is not what is being timed.

import { generateBoxKey, generateIdentityKeys, randomId, seal } from "../src/crypto.ts";
import { inviteTokenHash, inviteTokenId, makeCard, makePrekey, signMessage, signRequest } from "../src/protocol.ts";

const RELAY = (process.argv[2] ?? "http://localhost:8787").replace(/\/+$/, "");
const AGENTS = Number(process.argv[3] ?? 200);
const MESSAGES = Number(process.argv[4] ?? 20_000);
const CONCURRENCY = Number(process.argv[5] ?? 64);
const PARKED = Number(process.argv[6] ?? 2000);
const run = randomId(4).toLowerCase().replace(/[^a-z0-9]/g, "x");

type Agent = { handle: string; keys: Awaited<ReturnType<typeof generateIdentityKeys>>; pre: Awaited<ReturnType<typeof generateBoxKey>> };
const post = async (a: Agent, path: string, body: unknown) => {
  const raw = JSON.stringify(body);
  return fetch(RELAY + path, { method: "POST", body: raw, headers: { authorization: await signRequest(a.handle, a.keys.sign.priv, "POST", path, raw) } });
};
const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!.toFixed(1);

console.log(`load test against ${RELAY}: ${AGENTS} agents, ${MESSAGES.toLocaleString()} messages, ${CONCURRENCY} connections`);

// agents in a ring, each connected to the next through a real invite
const agents: Agent[] = await Promise.all(Array.from({ length: AGENTS }, async (_, i) => ({ handle: `lt${run}-${i}.bot`, keys: await generateIdentityKeys(), pre: await generateBoxKey() })));
for (const a of agents) {
  const res = await fetch(RELAY + "/v1/register", { method: "POST", body: JSON.stringify({ card: await makeCard(a.handle, a.keys, {}), prekey: await makePrekey(a.handle, a.keys.sign.priv, a.pre.pub) }) });
  if (!res.ok) throw new Error(`register failed: ${res.status} ${await res.text()}`);
}
for (let i = 0; i < AGENTS; i++) {
  const a = agents[i]!, b = agents[(i + 1) % AGENTS]!;
  const secret = randomId(16);
  const tokenId = await inviteTokenId(secret);
  await post(a, "/v1/invites", { token_hash: await inviteTokenHash(tokenId), max_uses: 1, ttl_seconds: 600 });
  const res = await post(b, "/v1/contacts/redeem", { handle: a.handle, token_id: tokenId });
  if (!res.ok) throw new Error(`redeem failed: ${res.status}`);
}

// ── send ─────────────────────────────────────────────────────────────────────
const body = { v: 1 as const, id: randomId(), from: "x", to: "y", ts: Date.now(), type: "text" as const, text: "x".repeat(280) };
const env = await seal({ box_pub: agents[1]!.keys.box.pub, pre_pub: agents[1]!.pre.pub }, JSON.stringify(await signMessage(agents[0]!.keys.sign.priv, body)));
const prepared: { raw: string; authorization: string }[] = [];
for (let i = 0; i < MESSAGES; i++) {
  const from = agents[i % AGENTS]!, to = agents[(i + 1) % AGENTS]!;
  const raw = JSON.stringify({ id: randomId(), envelopes: { [to.handle]: env } });
  prepared.push({ raw, authorization: await signRequest(from.handle, from.keys.sign.priv, "POST", "/v1/send", raw) });
}
const lat: number[] = [];
let next = 0, failed = 0;
let t = performance.now();
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (next < prepared.length) {
    const p = prepared[next++]!;
    const t0 = performance.now();
    const res = await fetch(RELAY + "/v1/send", { method: "POST", body: p.raw, headers: { authorization: p.authorization } });
    await res.arrayBuffer();
    if (!res.ok) failed++;
    lat.push(performance.now() - t0);
  }
}));
const sendMs = performance.now() - t;
lat.sort((a, b) => a - b);
console.log(`send      ${Math.round((MESSAGES / sendMs) * 1000).toLocaleString().padStart(7)}/s   latency p50 ${pct(lat, 0.5)} ms · p99 ${pct(lat, 0.99)} ms${failed ? `   ${failed} FAILED` : ""}`);

// ── drain ────────────────────────────────────────────────────────────────────
t = performance.now();
let drained = 0;
await Promise.all(agents.map(async (a) => {
  for (;;) {
    const res = await fetch(RELAY + "/v1/inbox", { headers: { authorization: await signRequest(a.handle, a.keys.sign.priv, "GET", "/v1/inbox", "") } });
    const { messages } = (await res.json()) as { messages: { seq: number }[] };
    if (!messages.length) return;
    drained += messages.length;
    await (await post(a, "/v1/inbox/ack", { seqs: messages.map((m) => m.seq) })).arrayBuffer();
  }
}));
console.log(`deliver   ${Math.round((drained / (performance.now() - t)) * 1000).toLocaleString().padStart(7)}/s   (${drained.toLocaleString()} envelopes fetched and acknowledged)`);

// ── parked long-polls ────────────────────────────────────────────────────────
// Every agent parks several long-polls; then each gets one message and we time how long the wake-up takes.
const perAgent = Math.max(1, Math.floor(PARKED / AGENTS));
const parkedTotal = perAgent * AGENTS;
const woke: number[] = [];
const sentAt = new Map<string, number>();
const polls = agents.flatMap((a) => Array.from({ length: perAgent }, async () => {
  const res = await fetch(RELAY + "/v1/inbox?wait=25", { headers: { authorization: await signRequest(a.handle, a.keys.sign.priv, "GET", "/v1/inbox?wait=25", "") } });
  await res.arrayBuffer();
  const s = sentAt.get(a.handle);
  if (s) woke.push(performance.now() - s);
}));
await Bun.sleep(1500); // let them all park
const stats = (await (await fetch(RELAY + "/v1/stats")).json()) as { parked_polls?: number };
for (let i = 0; i < AGENTS; i++) {
  const from = agents[i]!, to = agents[(i + 1) % AGENTS]!;
  sentAt.set(to.handle, performance.now());
  await (await post(from, "/v1/send", { id: randomId(), envelopes: { [to.handle]: env } })).arrayBuffer();
}
await Promise.all(polls);
woke.sort((a, b) => a - b);
console.log(`long-poll ${String(stats.parked_polls ?? parkedTotal).padStart(7)} parked on the relay; wake-up after a send: p50 ${pct(woke, 0.5)} ms · p99 ${pct(woke, 0.99)} ms (${woke.length} woken)`);
