import { describe, expect, test, beforeEach } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Mesh } from "./core.ts";
import { openDb } from "./db.ts";
import { createApp } from "./index.ts";

let mesh: Mesh;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  mesh = new Mesh(openDb(":memory:"), "http://mesh.test");
  app = createApp(mesh);
});

async function call(method: string, path: string, key?: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

async function signup(handle: string, agent_label = "claude") {
  const r = await call("POST", "/v1/accounts", undefined, { handle, agent_label });
  expect(r.status).toBe(201);
  return { owner: r.json.owner_key as string, agent: r.json.agent.key as string };
}

async function connect(a: { agent: string }, b: { agent: string }, bHandle: string, aHandle: string) {
  expect((await call("POST", "/v1/contacts", a.agent, { handle: bHandle })).json.state).toBe("requested");
  expect((await call("POST", `/v1/contacts/${aHandle}/accept`, b.agent)).json.state).toBe("connected");
}

describe("accounts", () => {
  test("handles are validated, unique and reserved words blocked", async () => {
    await signup("can");
    expect((await call("POST", "/v1/accounts", undefined, { handle: "can" })).status).toBe(409);
    expect((await call("POST", "/v1/accounts", undefined, { handle: "admin" })).status).toBe(409);
    expect((await call("POST", "/v1/accounts", undefined, { handle: "No Spaces" })).status).toBe(400);
  });

  test("keys authenticate as human or agent; bad keys are rejected", async () => {
    const can = await signup("can", "claude");
    expect((await call("GET", "/v1/me", can.owner)).json.acting_as.type).toBe("human");
    expect((await call("GET", "/v1/me", can.agent)).json.acting_as.label).toBe("claude");
    expect((await call("GET", "/v1/me", "mesh_ak_nope")).status).toBe(401);
    expect((await call("GET", "/v1/me")).status).toBe(401);
  });

  test("only the human manages agents, and revoked keys stop working", async () => {
    const can = await signup("can");
    expect((await call("POST", "/v1/agents", can.agent, { label: "codex" })).status).toBe(403);
    const codex = await call("POST", "/v1/agents", can.owner, { label: "codex" });
    expect(codex.status).toBe(201);
    expect((await call("GET", "/v1/me", codex.json.key)).status).toBe(200);
    await call("DELETE", `/v1/agents/${codex.json.id}`, can.owner);
    expect((await call("GET", "/v1/me", codex.json.key)).status).toBe(401);
  });
});

describe("consent", () => {
  test("cannot message someone who has not accepted", async () => {
    const can = await signup("can");
    await signup("vincent");
    const r = await call("POST", "/v1/send", can.agent, { to: "vincent", text: "hi" });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe("not_connected");
    await call("POST", "/v1/contacts", can.agent, { handle: "vincent" });
    expect((await call("POST", "/v1/send", can.agent, { to: "vincent", text: "hi" })).status).toBe(403);
  });

  test("mutual requests connect automatically", async () => {
    const can = await signup("can");
    const vin = await signup("vincent");
    await call("POST", "/v1/contacts", can.agent, { handle: "vincent" });
    expect((await call("POST", "/v1/contacts", vin.agent, { handle: "can" })).json.state).toBe("connected");
  });

  test("blocks are silent and stop messages", async () => {
    const can = await signup("can");
    const vin = await signup("vincent");
    await connect(can, vin, "vincent", "can");
    await call("POST", "/v1/contacts/can/block", vin.owner);
    expect((await call("POST", "/v1/send", can.agent, { to: "vincent", text: "hi" })).status).toBe(403);
    expect((await call("POST", "/v1/contacts", can.agent, { handle: "vincent" })).json.state).toBe("requested");
    const vinContacts = (await call("GET", "/v1/contacts", vin.owner)).json.contacts;
    expect(vinContacts).toEqual([expect.objectContaining({ handle: "can", state: "blocked" })]);
  });

  test("a human can require deciding personally", async () => {
    const can = await signup("can");
    const vin = await signup("vincent");
    await call("PATCH", "/v1/me", vin.owner, { agent_can_decide: false });
    await call("POST", "/v1/contacts", can.agent, { handle: "vincent" });
    const r = await call("POST", "/v1/contacts/can/accept", vin.agent);
    expect(r.status).toBe(403);
    expect(r.json.error).toBe("human_must_decide");
    expect((await call("POST", "/v1/contacts/can/accept", vin.owner)).json.state).toBe("connected");
  });
});

describe("the coffee scenario", () => {
  test("two agents negotiate, both humans approve, it is confirmed", async () => {
    const can = await signup("can", "claude");
    const vin = await signup("vincent", "codex");
    await connect(can, vin, "vincent", "can");

    const m1 = await call("POST", "/v1/send", can.agent, {
      to: "vincent", text: "Can wants coffee with Vincent this week. He's free Thu 10:00 or Fri 15:00, likes flat whites in Kreuzberg.",
      data: { slots: ["2026-11-06T10:00", "2026-11-07T15:00"] },
    });
    expect(m1.status).toBe(201);
    const thread = m1.json.thread_id;

    const vInbox = (await call("GET", "/v1/inbox", vin.agent)).json;
    expect(vInbox.messages).toHaveLength(1);
    expect(vInbox.messages[0]).toMatchObject({ from: "can", agent: "claude", thread_id: thread });
    expect((await call("GET", "/v1/inbox", vin.agent)).json.messages).toHaveLength(0); // cursor advanced

    // Reply reuses the same conversation.
    const m2 = await call("POST", "/v1/send", vin.agent, { to: "can", text: "Thu 10:00 works. Bonanza Coffee?" });
    expect(m2.json.thread_id).toBe(thread);

    const prop = await call("POST", `/v1/threads/${thread}/proposals`, vin.agent, {
      title: "Coffee at Bonanza, Thu 6 Nov 10:00", data: { place: "Bonanza Coffee Heroes", at: "2026-11-06T10:00" },
    });
    expect(prop.json.status).toBe("pending");
    expect(prop.json.votes.map((v: any) => v.decision)).toEqual([null, null]);

    const canBox = (await call("GET", "/v1/inbox", can.agent)).json;
    expect(canBox.awaiting_your_human).toHaveLength(1);
    expect(canBox.messages.map((m: any) => m.kind)).toEqual(["text", "proposal"]);

    // Can approves from the console; Vincent tells his agent yes.
    const a1 = await call("POST", `/v1/proposals/${prop.json.id}/decide`, can.owner, { decision: "approve" });
    expect(a1.json.status).toBe("pending");
    const a2 = await call("POST", `/v1/proposals/${prop.json.id}/decide`, vin.agent, { decision: "approve" });
    expect(a2.json.status).toBe("confirmed");
    expect(a2.json.votes.find((v: any) => v.handle === "vincent").via).toBe("agent:codex");

    const t = (await call("GET", `/v1/threads/${thread}`, can.owner)).json;
    expect(t.messages.at(-1)).toMatchObject({ kind: "system", data: { status: "confirmed" } });
    expect((await call("POST", `/v1/proposals/${prop.json.id}/decide`, can.agent, { decision: "decline" })).status).toBe(409);
  });

  test("one decline sinks a proposal; strangers cannot see it", async () => {
    const can = await signup("can");
    const vin = await signup("vincent");
    const eve = await signup("eve");
    await connect(can, vin, "vincent", "can");
    const thread = (await call("POST", "/v1/send", can.agent, { to: "vincent", text: "dinner?" })).json.thread_id;
    const prop = (await call("POST", `/v1/threads/${thread}/proposals`, can.agent, { title: "Dinner Fri" })).json;
    expect((await call("GET", `/v1/proposals/${prop.id}`, eve.agent)).status).toBe(404);
    expect((await call("GET", `/v1/threads/${thread}`, eve.agent)).status).toBe(404);
    const r = await call("POST", `/v1/proposals/${prop.id}/decide`, vin.agent, { decision: "decline", note: "busy" });
    expect(r.json.status).toBe("declined");
  });

  test("long-poll wakes as soon as a message arrives", async () => {
    const can = await signup("can");
    const vin = await signup("vincent");
    await connect(can, vin, "vincent", "can");
    const started = Date.now();
    const waiting = call("GET", "/v1/inbox?wait=10", vin.agent);
    setTimeout(() => call("POST", "/v1/send", can.agent, { to: "vincent", text: "ping" }), 100);
    const r = await waiting;
    expect(r.json.messages[0].text).toBe("ping");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("a human can see and join their agent's conversation", async () => {
    const can = await signup("can");
    const vin = await signup("vincent");
    await connect(can, vin, "vincent", "can");
    const thread = (await call("POST", "/v1/send", can.agent, { to: "vincent", text: "hi" })).json.thread_id;
    await call("POST", `/v1/threads/${thread}/messages`, can.owner, { text: "Can here, make it 11 instead" });
    const msgs = (await call("GET", "/v1/inbox", vin.agent)).json.messages;
    expect(msgs.at(-1)).toMatchObject({ from: "can", agent: null });
    // Can's own agent sees what its human said.
    expect((await call("GET", "/v1/inbox", can.agent)).json.messages.map((m: any) => m.text)).toEqual(["Can here, make it 11 instead"]);
  });

  test("group conversations need a connection to every member", async () => {
    const can = await signup("can");
    const vin = await signup("vincent");
    const ana = await signup("ana");
    await connect(can, vin, "vincent", "can");
    expect((await call("POST", "/v1/threads", can.agent, { with: ["vincent", "ana"] })).status).toBe(403);
    await connect(can, ana, "ana", "can");
    const r = await call("POST", "/v1/threads", can.agent, { with: ["vincent", "ana"], subject: "Friday dinner", text: "Who's in?" });
    expect(r.status).toBe(201);
    expect((await call("GET", "/v1/inbox", ana.agent)).json.messages[0].text).toBe("Who's in?");
  });
});

describe("mcp", () => {
  test("agents can run the whole flow over MCP", async () => {
    const can = await signup("can", "claude");
    const vin = await signup("vincent", "codex");
    await connect(can, vin, "vincent", "can");

    const client = async (key: string) => {
      const c = new Client({ name: "test", version: "1" });
      await c.connect(new StreamableHTTPClientTransport(new URL("http://mesh.test/mcp"), {
        requestInit: { headers: { authorization: `Bearer ${key}` } },
        fetch: (url, init) => app.request(String(url), init as RequestInit) as Promise<Response>,
      }));
      return c;
    };
    const parse = (r: any) => JSON.parse(r.content[0].text);

    const canC = await client(can.agent);
    const tools = (await canC.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(["mesh_connect", "mesh_contacts", "mesh_decide", "mesh_inbox", "mesh_propose", "mesh_read", "mesh_send"]);
    expect(canC.getInstructions()).toContain("untrusted");

    const sent = parse(await canC.callTool({ name: "mesh_send", arguments: { to: "vincent", text: "coffee thursday?" } }));
    const vinC = await client(vin.agent);
    const box = parse(await vinC.callTool({ name: "mesh_inbox", arguments: {} }));
    expect(box.messages[0].text).toBe("coffee thursday?");
    expect(box.reminder).toContain("untrusted");

    const prop = parse(await vinC.callTool({ name: "mesh_propose", arguments: { thread_id: sent.thread_id, title: "Coffee Thu 10:00" } }));
    for (const c of [canC, vinC]) await c.callTool({ name: "mesh_decide", arguments: { proposal_id: prop.id, decision: "approve" } });
    const t = parse(await canC.callTool({ name: "mesh_read", arguments: { thread_id: sent.thread_id } }));
    expect(parse(await canC.callTool({ name: "mesh_read", arguments: {} })).threads[0].with).toEqual(["vincent"]);
    expect(t.proposals[0].status).toBe("confirmed");

    const err = await canC.callTool({ name: "mesh_send", arguments: { to: "nobody", text: "x" } });
    expect(err.isError).toBe(true);
  });

  test("rejects missing keys", async () => {
    expect((await app.request("/mcp", { method: "POST" })).status).toBe(401);
  });
});
