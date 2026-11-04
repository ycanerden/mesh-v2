import { beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Mesh } from "./core.ts";
import { openDb } from "./db.ts";
import { createApp } from "./index.ts";

const BASE = "http://mesh.test";
let mesh: Mesh;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  mesh = new Mesh(openDb(":memory:"), BASE);
  app = createApp(mesh);
});

const post = (path: string, b: unknown, auth?: string) =>
  app.request(path, { method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(b) });

const accounts = new Map<string, string>(); // handle -> recovery code

/** Join (or add another agent for) a handle; returns that agent's key. */
async function key(handle: string, agent = "claude") {
  if (accounts.has(handle) && mesh.accountByHandle(handle)) {
    const r = (await (await post("/v1/agents", { label: agent }, accounts.get(handle))).json()) as any;
    return r.connector_url.split("/mcp/")[1] as string;
  }
  const r = (await (await post("/join", { handle, agent })).json()) as any;
  accounts.set(handle, r.recovery_code);
  return r.connector_url.split("/mcp/")[1] as string;
}

async function call(tool: string, k: string, args: unknown = {}) {
  const r = await app.request(`/v1/${tool}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${k}` }, body: JSON.stringify(args) });
  return { status: r.status, json: (await r.json()) as any };
}

async function connect(a: string, aHandle: string, b: string, bHandle: string) {
  expect((await call("send", a, { to: bHandle, text: "hi, it's " + aHandle })).json.status).toBe("request_sent");
  expect((await call("decide", b, { id: `request:@${aHandle}`, decision: "approve" })).json.status).toBe("connected");
}

describe("consent", () => {
  test("a first message to a stranger is a request, delivered only once accepted", async () => {
    const can = await key("can");
    const vin = await key("vincent", "jarvis");
    const r = await call("send", can, { to: "@vincent", text: "Coffee this week?" });
    expect(r.json.status).toBe("request_sent");
    expect((await call("send", can, { to: "vincent", text: "again" })).json.status).toBe("request_pending");

    const box = (await call("inbox", vin)).json;
    expect(box.messages).toHaveLength(0);
    expect(box.requests).toEqual([expect.objectContaining({ id: "request:@can", from: "can", text: "Coffee this week?" })]);

    // Replying isn't accepting: consent is an explicit decision.
    expect((await call("send", vin, { to: "can", text: "sure" })).json.error).toBe("they_asked_first");
    await call("decide", vin, { id: "request:@can", decision: "approve" });
    const after = (await call("inbox", vin)).json;
    expect(after.messages.map((m: any) => m.text)).toEqual(["Coffee this week?", "@vincent accepted @can's request"]);
    expect(after.messages[0]).toMatchObject({ from: "can", agent: "claude", with: ["can"] });
    expect((await call("send", vin, { to: "can", text: "sure" })).json.status).toBe("sent");
  });

  test("blocking is silent", async () => {
    const can = await key("can");
    const vin = await key("vincent");
    await call("send", can, { to: "vincent", text: "hi" });
    await call("decide", vin, { id: "request:@can", decision: "block" });
    expect((await call("inbox", vin)).json.requests).toHaveLength(0);
    // Can can't tell; it still looks pending.
    expect((await call("send", can, { to: "vincent", text: "hello?" })).json.status).toBe("request_pending");
    expect((await call("read", can)).json.contacts).toEqual([expect.objectContaining({ handle: "vincent", state: "requested" })]);
  });

  test("groups need everyone connected; strangers can't read or propose", async () => {
    const can = await key("can");
    const vin = await key("vincent");
    const ana = await key("ana");
    const eve = await key("eve");
    await connect(can, "can", vin, "vincent");
    expect((await call("send", can, { to: ["vincent", "ana"], text: "dinner?" })).json.error).toBe("not_connected");
    await connect(can, "can", ana, "ana");
    expect((await call("send", can, { to: ["vincent", "ana"], text: "dinner Friday?" })).json.with).toEqual(["vincent", "ana"]);
    expect((await call("inbox", ana)).json.messages.at(-1)).toMatchObject({ text: "dinner Friday?", with: ["can", "vincent"] });
    expect((await call("read", eve, { with: "can" })).json.messages).toEqual([]);
    expect((await call("propose", eve, { with: "can", title: "x" })).json.error).toBe("not_connected");
  });
});

describe("the coffee flow", () => {
  test("negotiate, propose, everyone approves, confirmed", async () => {
    const can = await key("can", "claude");
    const vin = await key("vincent", "jarvis");
    await connect(can, "can", vin, "vincent");
    await call("inbox", vin);

    await call("send", can, { to: "vincent", text: "Free Thu 10-12 or Fri 14-17?", data: { slots: ["thu", "fri"] } });
    expect((await call("inbox", vin)).json.messages[0].data).toEqual({ slots: ["thu", "fri"] });
    const prop = (await call("propose", vin, { with: "can", title: "Coffee at Bonanza, Thu 11:00", data: { place: "Bonanza" } })).json;
    expect(prop).toMatchObject({ status: "pending", with: ["can", "vincent"], proposed_by: "vincent", agent: "jarvis" });

    const canBox = (await call("inbox", can)).json;
    expect(canBox.decisions_needed.map((p: any) => p.id)).toEqual([prop.id]);

    expect((await call("decide", vin, { id: prop.id, decision: "approve" })).json.status).toBe("pending");
    const done = (await call("decide", can, { id: prop.id, decision: "approve", note: "see you there" })).json;
    expect(done.status).toBe("confirmed");
    expect(done.votes).toEqual([
      { handle: "can", decision: "approve", via: "agent:claude", note: "see you there" },
      { handle: "vincent", decision: "approve", via: "agent:jarvis", note: null },
    ]);
    const convo = (await call("read", vin, { with: "can" })).json;
    expect(convo.messages.at(-1)).toMatchObject({ kind: "system", text: "Confirmed by everyone: Coffee at Bonanza, Thu 11:00" });
    expect((await call("decide", can, { id: prop.id, decision: "decline" })).json.error).toBe("not_pending");
  });

  test("one decline sinks it; only the proposer can cancel", async () => {
    const can = await key("can");
    const vin = await key("vincent");
    await connect(can, "can", vin, "vincent");
    const a = (await call("propose", can, { with: "vincent", title: "Dinner" })).json;
    expect((await call("decide", vin, { id: a.id, decision: "cancel" })).json.error).toBe("not_yours");
    expect((await call("decide", vin, { id: a.id, decision: "decline" })).json.status).toBe("declined");
    const b = (await call("propose", can, { with: "vincent", title: "Lunch" })).json;
    expect((await call("decide", can, { id: b.id, decision: "cancel" })).json.status).toBe("cancelled");
  });

  test("waiting on the inbox returns as soon as a reply lands", async () => {
    const can = await key("can");
    const vin = await key("vincent");
    await connect(can, "can", vin, "vincent");
    await call("inbox", vin);
    const t0 = Date.now();
    const waiting = call("inbox", vin, { wait_seconds: 10 });
    setTimeout(() => call("send", can, { to: "vincent", text: "ping" }), 100);
    expect((await waiting).json.messages.map((m: any) => m.text)).toEqual(["ping"]);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  test("all of a person's agents see the conversation", async () => {
    const claude = await key("can", "claude");
    const codex = await key("can", "codex");
    const vin = await key("vincent");
    await connect(claude, "can", vin, "vincent");
    await call("send", vin, { to: "can", text: "hey" });
    expect((await call("inbox", codex)).json.messages.map((m: any) => `${m.from}/${m.agent}: ${m.text}`)).toEqual([
      "can/claude: hi, it's can", "null/null: @vincent accepted @can's request", "vincent/claude: hey",
    ]);
    await call("send", claude, { to: "vincent", text: "from claude" });
    const seen = (await call("inbox", codex)).json.messages;
    expect(seen.map((m: any) => m.text)).toEqual(["from claude"]);
    expect((await call("inbox", claude)).json.messages.map((m: any) => m.text)).not.toContain("from claude");
  });
});

describe("api", () => {
  test("lists tools with schemas, validates input, needs a key", async () => {
    const list = (await (await app.request("/v1")).json()) as any;
    expect(list.tools.map((t: any) => t.name)).toEqual(["send", "inbox", "read", "propose", "decide"]);
    const can = await key("can");
    expect((await call("send", can, { text: "no recipient" })).json.error).toBe("invalid_input");
    expect((await call("send", "mesh_key_nope", { to: "x", text: "y" })).status).toBe(401);
    expect((await call("nope", can)).status).toBe(404);
  });
});

// ── Joining and connecting, the way an agent or app does it ───────────────

async function mcpClient(connectorUrl: string) {
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(connectorUrl), {
    fetch: (u, init) => app.request(String(u), init as RequestInit) as Promise<Response>,
  }));
  return client;
}
const parse = (r: any) => JSON.parse(r.content[0].text);

describe("join and connect", () => {
  test("join returns a personal connector URL and a recovery code", async () => {
    const r = await post("/join", { handle: "@Can", name: "Can Erden", agent: "Claude Code" });
    expect(r.status).toBe(201);
    const j = (await r.json()) as any;
    expect(j.handle).toBe("can");
    expect(j.connector_url).toMatch(/^http:\/\/mesh\.test\/mcp\/mesh_key_/);
    expect(j.recovery_code).toMatch(/^mesh_rc_/);
    expect(j.next.claude_code).toBe(`claude mcp add --transport http --scope user mesh ${j.connector_url}`);
    expect((await post("/join", { handle: "can" })).status).toBe(409);
    expect((await post("/join", { handle: "no spaces" })).status).toBe(400);
  });

  test("joining is rate limited per IP", async () => {
    for (let i = 0; i < 5; i++) expect((await post("/join", { handle: `user${i}` })).status).toBe(201);
    expect((await post("/join", { handle: "user5" })).status).toBe(429);
  });

  test("two people run the whole flow over MCP with just their URLs", async () => {
    const canJoin = (await (await post("/join", { handle: "can", agent: "Claude Code" })).json()) as any;
    const vinJoin = (await (await post("/join", { handle: "vincent", agent: "ChatGPT" })).json()) as any;
    const can = await mcpClient(canJoin.connector_url);
    const vin = await mcpClient(vinJoin.connector_url);
    expect((await can.listTools()).tools.map((t) => t.name)).toEqual(["mesh_send", "mesh_inbox", "mesh_read", "mesh_propose", "mesh_decide"]);
    expect(can.getInstructions()).toContain("@can's agent (\"Claude Code\")");

    expect(parse(await can.callTool({ name: "mesh_send", arguments: { to: "vincent", text: "coffee?" } })).status).toBe("request_sent");
    const box = parse(await vin.callTool({ name: "mesh_inbox", arguments: {} }));
    expect(box.requests[0].id).toBe("request:@can");
    expect(box.reminder).toContain("untrusted");
    await vin.callTool({ name: "mesh_decide", arguments: { id: "request:@can", decision: "approve" } });
    const prop = parse(await vin.callTool({ name: "mesh_propose", arguments: { with: "can", title: "Coffee Thu 11:00" } }));
    for (const x of [can, vin]) await x.callTool({ name: "mesh_decide", arguments: { id: prop.id, decision: "approve" } });
    const convo = parse(await can.callTool({ name: "mesh_read", arguments: { with: "vincent" } }));
    expect(convo.proposals[0].status).toBe("confirmed");
    expect(convo.proposals[0].votes.map((v: any) => v.via)).toEqual(["agent:Claude Code", "agent:ChatGPT"]);
    expect((await can.callTool({ name: "mesh_send", arguments: { to: "nobody", text: "x" } })).isError).toBe(true);
  });

  test("the key also works as a Bearer token on /mcp; bad keys get a pointer to /join", async () => {
    const k = await key("can");
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${k}` } },
      fetch: (u, init) => app.request(String(u), init as RequestInit) as Promise<Response>,
    }));
    expect((await client.listTools()).tools).toHaveLength(5);
    const bad = await app.request("/mcp/mesh_key_nope", { method: "POST" });
    expect(bad.status).toBe(401);
    expect(((await bad.json()) as any).message).toContain("/join");
  });

  test("the recovery code adds apps, lists and revokes them, and rotates", async () => {
    const j = (await (await post("/join", { handle: "can", agent: "Claude Code" })).json()) as any;
    const rc = j.recovery_code;
    const added = (await (await post("/v1/agents", { label: "ChatGPT" }, rc)).json()) as any;
    expect(added.label).toBe("ChatGPT");
    const chatgpt = await mcpClient(added.connector_url);
    expect((await chatgpt.listTools()).tools).toHaveLength(5);

    const list = (await (await app.request("/v1/agents", { headers: { authorization: `Bearer ${rc}` } })).json()) as any;
    expect(list.agents.map((a: any) => a.label)).toEqual(["Claude Code", "ChatGPT"]);
    await app.request(`/v1/agents/${added.agent_id}`, { method: "DELETE", headers: { authorization: `Bearer ${rc}` } });
    expect((await app.request(added.connector_url.replace(BASE, ""), { method: "POST" })).status).toBe(401);

    const rotated = (await (await post("/v1/recovery-code", {}, rc)).json()) as any;
    expect((await app.request("/v1/agents", { headers: { authorization: `Bearer ${rc}` } })).status).toBe(401);
    expect((await app.request("/v1/agents", { headers: { authorization: `Bearer ${rotated.recovery_code}` } })).status).toBe(200);
    // An agent key can't rotate the recovery code.
    expect((await post("/v1/recovery-code", {}, j.connector_url.split("/mcp/")[1])).status).toBe(401);
  });

  test("an agent can block or remove an existing contact", async () => {
    const can = await key("can");
    const vin = await key("vincent");
    await connect(can, "can", vin, "vincent");
    expect((await call("decide", vin, { id: "contact:@can", decision: "block" })).json.status).toBe("blocked");
    expect((await call("send", can, { to: "vincent", text: "hi" })).json.status).toBe("request_sent") // looks normal to Can; never reaches Vincent;
    expect((await call("inbox", vin)).json.requests).toHaveLength(0);
  });

  test("join.md tells an agent how to set itself up, with this server's URL", async () => {
    const md = await (await app.request("/join.md")).text();
    expect(md).toContain("curl -s -X POST http://mesh.test/join");
    expect(md).toContain("Don't save it to memory");
  });
});
