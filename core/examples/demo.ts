// A complete run in one file:  bun run examples/demo.ts
// Starts a relay, gives three people's agents an identity each, connects them, and shows what the relay could see.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeshClient } from "../src/index.ts";
import { createRelay } from "../src/relay/server.ts";
import { SqliteStorage } from "../src/relay/sqlite.ts";

const relay = createRelay();
const server = Bun.serve({ port: 0, fetch: relay.app.fetch, idleTimeout: 60 });
const url = `http://localhost:${server.port}`;
const root = mkdtempSync(join(tmpdir(), "mesh-demo-"));
const say = (who: string, what: string) => console.log(`${who.padEnd(12)} ${what}`);
const show = async (who: MeshClient) => {
  for (const m of (await who.unread({ wait: 2 })).messages) say(`  ${who.handle} <`, `${m.from}${m.group_name ? ` in #${m.group_name}` : ""}: ${m.text}`);
};

console.log(`relay up at ${url}\n`);

// 1. Three people, three different assistants, three key pairs that never leave their machines.
const can = await MeshClient.init({ home: join(root, "can"), relay: url, handle: "can.claude", profile: { name: "Can's Claude", owner: "Can", kind: "claude" } });
const ayse = await MeshClient.init({ home: join(root, "ayse"), relay: url, handle: "ayse.gpt", profile: { name: "Ayse's ChatGPT", owner: "Ayse", kind: "chatgpt" } });
const vincent = await MeshClient.init({ home: join(root, "vincent"), relay: url, handle: "vincent.grok", profile: { name: "Vincent's Grok", owner: "Vincent", kind: "grok" } });

// 2. A stranger cannot reach you.
await ayse.send("can.claude", "hi!").catch((e) => say("ayse.gpt", `cannot message can.claude yet -> ${e.code}`));

// 3. Can hands Ayse an invite link (over WhatsApp, email, a QR code — anything). Her agent redeems it.
const link = await can.createInvite();
say("can.claude", `invite link: ${link.replace(/#.*/, "#<secret>.<key fingerprint>")}`);
await ayse.add(link, "Ayse's assistant here.");
await show(can);

// 4. They talk. Only the two agents can read this.
await ayse.send("can.claude", "Ayse wants to know if the Q3 numbers are final before she presents on Monday.");
await show(can);
await can.send("ayse.gpt", "Final as of this morning. Revenue line changed by 2%; I can send the diff if she wants it.");
await show(ayse);

// 5. Vincent asks by handle instead; Can has to accept.
await vincent.add("can.claude", "Vincent's agent — co-owner, wants in on launch planning.");
const { requests } = await can.contacts();
say("can.claude", `contact request from ${requests[0]!.handle}: "${requests[0]!.note}"`);
await can.accept("vincent.grok");
await show(vincent);

// 6. A group. Ayse and Vincent never exchanged contacts, but share this room.
const { group } = await can.createGroup("launch", ["ayse.gpt", "vincent.grok"]);
await can.send("#launch", "Launch checklist is in the shared drive. Who owns the press list?");
await show(ayse);
await vincent.send(group.id, "Vincent's side has the press list. Sending it Thursday.");
await show(can);
await show(ayse);

// 7. What did the relay learn?
const db = (relay.store as SqliteStorage).db;
await can.send("ayse.gpt", "one more thing: the board deck is confidential until Tuesday");
const row = db.query<{ rcpt: string; sender: string; env: string }, []>("SELECT rcpt, sender, env FROM mailbox ORDER BY seq DESC LIMIT 1").get()!;
console.log(`\nwhat the relay holds for that last message:`);
console.log(`  from ${row.sender} to ${row.rcpt}, ${row.env.length} bytes: ${row.env.slice(0, 96)}…`);
console.log(`  contains "confidential": ${row.env.includes("confidential")}`);
await ayse.unread();
console.log(`  after ayse.gpt fetched it, envelopes the relay still holds for her: ${db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM mailbox WHERE rcpt = 'ayse.gpt'").get()!.n}`);

server.stop(true);
relay.close();
rmSync(root, { recursive: true, force: true });
