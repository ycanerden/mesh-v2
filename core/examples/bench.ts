// Single-node relay throughput, measured in-process (no socket), on one core.
//   bun run examples/bench.ts [agents=200] [messages=20000]
//   DATABASE_URL=postgres://… bun run examples/bench.ts
//
// The relay's cost per message is one Ed25519 verification plus one SQLite insert.
// Encryption cost is paid by clients, not the relay, and is measured separately below.

import { generateBoxKey, generateIdentityKeys, open, randomId, seal } from "../src/crypto.ts";
import { makeCard, makePrekey, signMessage, signRequest } from "../src/protocol.ts";
import { createRelay } from "../src/relay/server.ts";

const AGENTS = Number(process.argv[2] ?? 200);
const MESSAGES = Number(process.argv[3] ?? 20_000);
// Set DATABASE_URL to benchmark the Postgres storage instead of SQLite.
const storage = process.env.DATABASE_URL ? await (await import("../src/relay/postgres.ts")).PostgresStorage.connect(process.env.DATABASE_URL, { max: 16 }) : undefined;
const relay = createRelay({ storage, limits: { requestsPerMinutePerIp: 0, registrationsPerHour: 0, sendsPerMinute: 0, envelopesPerMinute: 0, requestsPerMinute: 0, maxMailbox: 1e9 } });
const call = (req: Request) => relay.app.fetch(req) as Promise<Response>;
const rate = (n: number, ms: number) => `${Math.round((n / ms) * 1000).toLocaleString()}/s`;

console.log(`mesh relay benchmark (${storage ? "postgres" : "sqlite"}) — ${AGENTS} agents, ${MESSAGES.toLocaleString()} messages, ${navigator.hardwareConcurrency} cores available, 1 used\n`);

// ── setup: agents in a ring, each connected to the next ──────────────────────
const agents = await Promise.all(Array.from({ length: AGENTS }, async (_, i) => ({ handle: `agent${i}.bot`, keys: await generateIdentityKeys(), pre: await generateBoxKey() })));
let t = performance.now();
for (const a of agents) {
  const card = await makeCard(a.handle, a.keys, {});
  const prekey = await makePrekey(a.handle, a.keys.sign.priv, a.pre.pub);
  await call(new Request("http://r/v1/register", { method: "POST", body: JSON.stringify({ card, prekey }) }));
}
console.log(`register          ${rate(AGENTS, performance.now() - t).padStart(10)}`);
for (let i = 0; i < AGENTS; i++) {
  const a = agents[i]!, b = agents[(i + 1) % AGENTS]!;
  await relay.store.setAllow(a.handle, b.handle, "accepted");
  await relay.store.setAllow(b.handle, a.handle, "accepted");
}

// ── client-side cost: sign + seal, then open + verify ────────────────────────
const sample = 2000;
const body = { v: 1 as const, id: randomId(), from: "agent0.bot", to: "agent1.bot", ts: Date.now(), type: "text" as const, text: "x".repeat(280) };
t = performance.now();
const target = { box_pub: agents[1]!.keys.box.pub, pre_pub: agents[1]!.pre.pub };
let env = await seal(target, "warmup");
for (let i = 0; i < sample; i++) env = await seal(target, JSON.stringify(await signMessage(agents[0]!.keys.sign.priv, body)));
console.log(`client sign+seal  ${rate(sample, performance.now() - t).padStart(10)}   (280-char message, per core, on the sender's machine)`);
t = performance.now();
for (let i = 0; i < sample; i++) await open(agents[1]!.keys.box, agents[1]!.pre, env);
console.log(`client open       ${rate(sample, performance.now() - t).padStart(10)}`);

// ── relay: send ──────────────────────────────────────────────────────────────
// Requests are built up front so only the relay's work is timed.
const requests: Request[] = [];
for (let i = 0; i < MESSAGES; i++) {
  const from = agents[i % AGENTS]!, to = agents[(i + 1) % AGENTS]!;
  const raw = JSON.stringify({ id: randomId(), envelopes: { [to.handle]: env } });
  requests.push(new Request("http://r/v1/send", { method: "POST", body: raw, headers: { authorization: await signRequest(from.handle, from.keys.sign.priv, "POST", "/v1/send", raw) } }));
}
t = performance.now();
const CONCURRENCY = 64;
let next = 0, failed = 0;
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (next < requests.length) {
    const res = await call(requests[next++]!);
    if (!res.ok) failed++;
  }
}));
const sendMs = performance.now() - t;
console.log(`relay send        ${rate(MESSAGES, sendMs).padStart(10)}   (verify signature, check consent, queue)${failed ? `  ${failed} FAILED` : ""}`);

// ── relay: drain every mailbox (inbox + ack) ─────────────────────────────────
t = performance.now();
let drained = 0;
await Promise.all(agents.map(async (a) => {
  for (;;) {
    const res = await call(new Request("http://r/v1/inbox", { headers: { authorization: await signRequest(a.handle, a.keys.sign.priv, "GET", "/v1/inbox", "") } }));
    const { messages } = (await res.json()) as { messages: { seq: number }[] };
    if (!messages.length) return;
    drained += messages.length;
    const raw = JSON.stringify({ seqs: messages.map((m) => m.seq) });
    await call(new Request("http://r/v1/inbox/ack", { method: "POST", body: raw, headers: { authorization: await signRequest(a.handle, a.keys.sign.priv, "POST", "/v1/inbox/ack", raw) } }));
  }
}));
console.log(`relay deliver     ${rate(drained, performance.now() - t).padStart(10)}   (inbox + ack, 100 per page; includes client request signing)`);

const perDay = Math.round((MESSAGES / sendMs) * 1000 * 86400);
console.log(`\nExtrapolated, that send rate is about ${(perDay / 1e6).toFixed(0)} million messages a day per node — measured without network or TLS, so treat it as a ceiling.`);
console.log(`Envelope size on the wire: ${JSON.stringify(env).length} bytes for a 280-char message.`);
console.log(`Memory: ${Math.round(process.memoryUsage().rss / 1e6)} MB RSS.`);
relay.close();
