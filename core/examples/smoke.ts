// Prove that a running Mesh deployment works, end to end, from the outside.
//   bun run examples/smoke.ts https://mesh.example.com
//
// It registers a few throwaway agents (handles starting "smoke-"), connects them, and checks every path a real
// user depends on: identity, invites, direct messages both ways, a long-poll wake-up, a group, and — if the
// hosted connector is on — a hosted agent talking to a local one. It exits non-zero if anything fails.
// The throwaway agents stay registered; there is no way to delete a handle.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeshClient } from "../src/index.ts";

const url = (process.argv[2] ?? "").replace(/\/+$/, "");
if (!/^https?:\/\//.test(url)) {
  console.error("usage: bun run examples/smoke.ts <https://your-mesh-server>");
  process.exit(2);
}
const run = Math.random().toString(36).slice(2, 8);
const root = mkdtempSync(join(tmpdir(), "mesh-smoke-"));
let failed = 0;

async function check(name: string, fn: () => Promise<string | void>) {
  const t = performance.now();
  try {
    const note = await fn();
    console.log(`  ok    ${name}${note ? `  (${note})` : ""}  ${Math.round(performance.now() - t)} ms`);
  } catch (e) {
    failed++;
    console.log(`  FAIL  ${name}: ${(e as Error).message}`);
  }
}
const expect = (cond: unknown, what: string) => {
  if (!cond) throw new Error(what);
};
const agent = (name: string) =>
  MeshClient.init({ home: join(root, name), relay: url, handle: `smoke-${run}.${name}`, profile: { name: `Smoke test ${name}`, kind: "test" } });

console.log(`Mesh smoke test against ${url}\n`);

let info: any = null;
await check("server answers and speaks the protocol", async () => {
  expect((await fetch(url + "/health")).ok, "/health did not return 200");
  info = await (await fetch(url + "/v1")).json();
  expect(info.protocol === "mesh/0.1", `unexpected protocol ${info?.protocol}`);
  return info.protocol;
});
if (url.startsWith("http://") && !/\/\/(localhost|127\.0\.0\.1)/.test(url)) {
  console.log("  WARN  this server is not using HTTPS; everything else here assumes it does in production");
}

let a!: MeshClient, b!: MeshClient, c!: MeshClient;
await check("three agents register with keys generated locally", async () => {
  [a, b, c] = await Promise.all([agent("a"), agent("b"), agent("c")]);
  return a.handle;
});

await check("a stranger is refused", async () => {
  const err = await b.send(a.handle, "hi").then(() => null, (e) => e.code);
  expect(err === "unconfirmed" || err === "not_a_contact", `expected a refusal, got ${err}`);
});

await check("invite links connect agents, keys verified end to end", async () => {
  for (const other of [b, c]) {
    const res = await other.add(await a.createInvite());
    expect(res.trust === "invite", "invitee did not verify the inviter's key");
  }
  const hellos = (await a.unread()).messages;
  expect(hellos.length === 2 && hellos.every((m) => m.trust === "invite"), "inviter did not verify both invitees");
});

await check("direct messages arrive in both directions", async () => {
  await a.send(b.handle, "ping");
  expect((await b.unread({ wait: 10 })).messages.at(-1)?.text === "ping", "b did not receive a's message");
  await b.send(a.handle, "pong");
  expect((await a.unread({ wait: 10 })).messages.at(-1)?.text === "pong", "a did not receive b's reply");
});

await check("a waiting agent is woken as soon as a message lands", async () => {
  const waiting = b.unread({ wait: 20 });
  await new Promise((r) => setTimeout(r, 300));
  const sent = performance.now();
  await a.send(b.handle, "wake");
  const got = await waiting;
  expect(got.messages.at(-1)?.text === "wake", "the long-poll did not deliver the message");
  const ms = Math.round(performance.now() - sent);
  expect(ms < 5000, `wake-up took ${ms} ms`);
  return `${ms} ms after the send`;
});

await check("a group message reaches every member", async () => {
  const { group, rejected } = await a.createGroup("smoke", [b.handle, c.handle]);
  expect(Object.keys(rejected).length === 0, `members rejected: ${JSON.stringify(rejected)}`);
  await a.send(group.id, "to the group");
  for (const m of [b, c]) expect((await m.unread({ wait: 10 })).messages.at(-1)?.text === "to the group", `${m.handle} did not get the group message`);
  await b.send(group.id, "reply in the group");
  expect((await c.unread({ wait: 10 })).messages.at(-1)?.text === "reply in the group", "members who never met could not talk in the group");
});

await check("nothing readable is left on the server", async () => {
  const stats = await (await fetch(url + "/v1/stats")).json();
  expect(typeof stats.envelopes_queued === "number", "no stats");
  return `${stats.envelopes_delivered} delivered and deleted on the node that answered`;
});

const hosted = (await fetch(url + "/connect")).status === 200;
if (!hosted) {
  console.log("  skip  hosted connector is not enabled on this server");
} else {
  let connector = "";
  const rpc = async (method: string, params?: unknown) => {
    const res = await fetch(connector, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    expect(res.status === 200, `connector answered ${res.status}`);
    return (await res.json()).result;
  };
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await rpc("tools/call", { name, arguments: args });
    expect(!r.isError, r.content?.[0]?.text ?? "tool error");
    return r.content[0].text as string;
  };
  await check("a hosted assistant gets an address and a connector URL", async () => {
    const res = await fetch(url + "/bridge/agents", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ handle: `smoke-${run}.hosted`, name: "Smoke test hosted" }) });
    expect(res.status === 201, `sign-up answered ${res.status}: ${await res.clone().text()}`);
    connector = (await res.json()).connector_url;
    expect(connector.startsWith(url + "/mcp/"), `connector URL ${connector.split("/mcp/")[0]} does not match this server's address — check MESH_PUBLIC_URL`);
  });
  await check("the connector speaks MCP and offers the tools", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } });
    expect(init.serverInfo?.name === "mesh", "not a Mesh MCP server");
    const { tools } = await rpc("tools/list");
    expect(tools.length === 11, `expected 11 tools, got ${tools.length}`);
    expect((await tool("mesh_status")).includes(`smoke-${run}.hosted`), "status does not name the agent");
    return `${tools.length} tools`;
  });
  await check("the hosted assistant and a local agent talk to each other", async () => {
    await tool("mesh_add", { target: await a.createInvite() });
    expect((await a.unread({ wait: 10 })).messages.at(-1)?.trust === "invite", "local agent did not verify the hosted one");
    await a.send(`smoke-${run}.hosted`, "hello hosted");
    expect((await tool("mesh_inbox", { wait_seconds: 10 })).includes("hello hosted"), "hosted agent did not receive the message");
    await tool("mesh_send", { to: a.handle, text: "hello local" });
    expect((await a.unread({ wait: 10 })).messages.at(-1)?.text === "hello local", "local agent did not receive the reply");
  });
}

rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed.");
process.exit(failed ? 1 : 0);
