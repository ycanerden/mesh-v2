import { beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { createHash } from "node:crypto";
import { Mesh } from "./core.ts";
import { openDb } from "./db.ts";
import { createApp } from "./index.ts";

const URL_ = "http://mesh.test";
let mesh: Mesh;
let app: ReturnType<typeof createApp>;
const appFetch = (url: string | URL | Request, init?: RequestInit) =>
  app.request(typeof url === "string" || url instanceof URL ? String(url) : url, init) as Promise<Response>;

beforeEach(() => {
  mesh = new Mesh(openDb(":memory:"), URL_);
  app = createApp(mesh, {
    devLogin: true,
    googleClientId: "test-client",
    verifyGoogle: async (cred) => (cred === "good" ? { sub: "g-123", email: "vincent.v@example.com", name: "Vincent V" } : null),
  });
});

async function key(handle: string, label = "claude") {
  const r = await app.request("/dev/key", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ handle, label }) });
  return ((await r.json()) as { key: string }).key;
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

// ── Sign-in, the way Claude / ChatGPT / Claude Code connect ─────────────────

class Provider implements OAuthClientProvider {
  info: any; toks: any; verifier = ""; authUrl?: URL;
  constructor(public name: string) {}
  get redirectUrl() { return "http://localhost:33418/callback"; }
  get clientMetadata() {
    return { client_name: this.name, redirect_uris: [this.redirectUrl], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  }
  clientInformation() { return this.info; }
  saveClientInformation(i: any) { this.info = i; }
  tokens() { return this.toks; }
  saveTokens(t: any) { this.toks = t; }
  redirectToAuthorization(u: URL) { this.authUrl = u; }
  saveCodeVerifier(v: string) { this.verifier = v; }
  codeVerifier() { return this.verifier; }
}

/** Plays the person in the browser: dev sign-in as `handle`, then Allow. */
async function browserApprove(authUrl: URL, handle: string): Promise<string> {
  const start = await app.request(authUrl.pathname + authUrl.search);
  expect(start.status).toBe(302);
  const step = start.headers.get("location")!;
  expect(await (await app.request(step)).text()).toContain("Connect Claude Code to Mesh");
  const login = await app.request("/login/dev", { method: "POST", body: new URLSearchParams({ handle, next: step }) });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  expect(await (await app.request(step, { headers: { cookie } })).text()).toContain(`Let Claude Code act for @${handle}?`);
  const allow = await app.request(step, { method: "POST", headers: { cookie }, body: new URLSearchParams({ action: "allow" }) });
  const back = new URL(allow.headers.get("location")!);
  expect(back.origin + back.pathname).toBe("http://localhost:33418/callback");
  return back.searchParams.get("code")!;
}

async function oauthClient(handle: string) {
  const provider = new Provider("Claude Code");
  const mk = () => new StreamableHTTPClientTransport(new URL(`${URL_}/mcp`), { authProvider: provider, fetch: appFetch });
  const first = new Client({ name: "t", version: "1" });
  const t1 = mk();
  await expect(first.connect(t1)).rejects.toBeInstanceOf(UnauthorizedError);
  await t1.finishAuth(await browserApprove(provider.authUrl!, handle));
  const client = new Client({ name: "t", version: "1" });
  await client.connect(mk());
  return { client, provider };
}

const parse = (r: any) => JSON.parse(r.content[0].text);

describe("connector sign-in (OAuth + MCP)", () => {
  test("discovery points MCP clients at sign-in", async () => {
    const r = await app.request("/mcp", { method: "POST" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/mcp");
    const meta = (await (await app.request("/.well-known/oauth-authorization-server")).json()) as any;
    expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
  });

  test("two people connect their apps and run the whole flow over MCP", async () => {
    const can = await oauthClient("can");
    const vin = await oauthClient("vincent");
    const names = (await can.client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(["mesh_send", "mesh_inbox", "mesh_read", "mesh_propose", "mesh_decide"]);
    expect(can.client.getInstructions()).toContain("@can's agent (\"Claude Code\")");

    expect(parse(await can.client.callTool({ name: "mesh_send", arguments: { to: "vincent", text: "coffee?" } })).status).toBe("request_sent");
    const box = parse(await vin.client.callTool({ name: "mesh_inbox", arguments: {} }));
    expect(box.requests[0].id).toBe("request:@can");
    expect(box.reminder).toContain("untrusted");
    await vin.client.callTool({ name: "mesh_decide", arguments: { id: "request:@can", decision: "approve" } });
    const prop = parse(await vin.client.callTool({ name: "mesh_propose", arguments: { with: "can", title: "Coffee Thu 11:00" } }));
    for (const x of [can, vin]) await x.client.callTool({ name: "mesh_decide", arguments: { id: prop.id, decision: "approve" } });
    expect(parse(await can.client.callTool({ name: "mesh_read", arguments: { with: "vincent" } })).proposals[0].status).toBe("confirmed");

    const err = await can.client.callTool({ name: "mesh_send", arguments: { to: "nobody", text: "x" } });
    expect(err.isError).toBe(true);

    // The account page shows the connected app; revoking cuts it off.
    const login = await app.request("/login/dev", { method: "POST", body: new URLSearchParams({ handle: "can", next: "/account" }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const page = await (await app.request("/account", { headers: { cookie } })).text();
    expect(page).toContain("Claude Code");
    const agentId = page.match(/name="id" value="(agt_[^"]+)"/)![1]!;
    await app.request("/account/revoke", { method: "POST", headers: { cookie }, body: new URLSearchParams({ id: agentId }) });
    await expect(can.client.callTool({ name: "mesh_inbox", arguments: {} })).rejects.toThrow();
  });

  test("refresh tokens rotate; codes are single-use and PKCE-bound", async () => {
    const { provider } = await oauthClient("can");
    const form = (b: Record<string, string>) => app.request("/token", { method: "POST", body: new URLSearchParams(b) });
    const r1 = await form({ grant_type: "refresh_token", refresh_token: provider.toks.refresh_token, client_id: provider.info.client_id });
    expect(r1.status).toBe(200);
    const again = await form({ grant_type: "refresh_token", refresh_token: provider.toks.refresh_token, client_id: provider.info.client_id });
    expect(again.status).toBe(400);

    // A fresh authorization with the wrong verifier fails, and the code can't be replayed.
    const challenge = createHash("sha256").update("right-verifier").digest("base64url");
    const authUrl = new URL(`${URL_}/authorize?response_type=code&client_id=${provider.info.client_id}&redirect_uri=${encodeURIComponent(provider.redirectUrl)}&code_challenge=${challenge}&code_challenge_method=S256&state=xyz`);
    const code = await browserApprove(authUrl, "can");
    const base = { grant_type: "authorization_code", code, client_id: provider.info.client_id, redirect_uri: provider.redirectUrl };
    expect((await form({ ...base, code_verifier: "wrong" })).status).toBe(400);
    expect((await form({ ...base, code_verifier: "right-verifier" })).status).toBe(400); // consumed by the failed attempt
  });

  test("Google sign-in: first time picks a handle; next time goes straight through", async () => {
    expect((await app.request("/login/google", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ credential: "bad" }) })).status).toBe(401);
    const r = await app.request("/login/google", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ credential: "good", next: "/account" }) });
    expect(((await r.json()) as any).next).toBe("/claim?next=%2Faccount");
    const cookie = r.headers.get("set-cookie")!.split(";")[0]!;
    expect(await (await app.request("/claim?next=/account", { headers: { cookie } })).text()).toContain('value="vincentv"');
    const claimed = await app.request("/claim", { method: "POST", headers: { cookie }, body: new URLSearchParams({ handle: "vincent", next: "/account" }) });
    expect(claimed.headers.get("location")).toBe("/account");
    expect(await (await app.request("/account", { headers: { cookie } })).text()).toContain("@vincent");
    const again = await app.request("/login/google", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ credential: "good", next: "/account" }) });
    expect(((await again.json()) as any).next).toBe("/account");
  });

  test("registration rejects unsafe redirect URIs", async () => {
    const reg = (uris: string[]) => app.request("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: uris }) });
    expect((await reg(["http://evil.com/cb"])).status).toBe(400);
    expect((await reg(["javascript:alert(1)"])).status).toBe(400);
    expect((await reg(["https://claude.ai/api/mcp/auth_callback"])).status).toBe(201);
  });
});
