import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { Mesh, MeshError, type Principal } from "./core.ts";
import { openDb } from "./db.ts";
import { authRoutes, type AuthConfig } from "./auth.ts";
import { tools, instructions, type ToolName } from "./tools.ts";

const bearer = (c: Context) => {
  const h = c.req.header("authorization");
  return h?.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : null;
};

function asResult(v: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(v) }] };
}

function mcpServer(mesh: Mesh, p: Principal) {
  const server = new McpServer({ name: "mesh", version: "4.0.0" }, { instructions: instructions(p) });
  for (const [name, t] of Object.entries(tools)) {
    server.registerTool(`mesh_${name}`, { description: t.description, inputSchema: t.input }, async (args: any, extra: { signal: AbortSignal }) => {
      try {
        return asResult(await t.run(mesh, p, args, extra.signal));
      } catch (e) {
        if (e instanceof MeshError) return { ...asResult({ error: e.code, message: e.message }), isError: true };
        throw e;
      }
    });
  }
  return server;
}

export function createApp(mesh: Mesh, cfg: AuthConfig) {
  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof MeshError) return c.json({ error: err.code, message: err.message }, err.status as 400);
    console.error("[mesh]", err);
    return c.json({ error: "internal", message: "Something went wrong" }, 500);
  });

  authRoutes(app, mesh, cfg);

  // ── MCP: the connector ────────────────────────────────────────────────────
  app.all("/mcp", async (c) => {
    const p = mesh.authenticate(bearer(c));
    if (!p) {
      return c.json({ error: "unauthorized", message: "Sign in to connect. Your MCP client will open the sign-in page." }, 401, {
        "WWW-Authenticate": `Bearer resource_metadata="${mesh.url}/.well-known/oauth-protected-resource/mcp"`,
      });
    }
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcpServer(mesh, p).connect(transport);
    // Some clients omit Accept: text/event-stream, which the SDK would reject.
    let req = c.req.raw;
    const accept = req.headers.get("accept") ?? "";
    if (!accept.includes("text/event-stream") || !accept.includes("application/json")) {
      const headers = new Headers(req.headers);
      headers.set("accept", "application/json, text/event-stream");
      // @ts-ignore duplex is required to forward a streaming body
      req = new Request(req.url, { method: req.method, headers, body: req.body, duplex: "half" });
    }
    return transport.handleRequest(req);
  });

  // ── HTTP API: the same five tools, for bots and scripts ──────────────────
  app.use("/v1/*", cors({ origin: "*", allowHeaders: ["Authorization", "Content-Type"], allowMethods: ["GET", "POST"] }));
  app.get("/v1", (c) => c.json({
    tools: Object.entries(tools).map(([name, t]) => ({
      name, endpoint: `POST ${mesh.url}/v1/${name}`, description: t.description, input: z.toJSONSchema(z.object(t.input)),
    })),
  }));
  app.post("/v1/:tool", async (c) => {
    const name = c.req.param("tool") as ToolName;
    const t = tools[name];
    if (!t) return c.json({ error: "unknown_tool", message: `Tools: ${Object.keys(tools).join(", ")}` }, 404);
    const p = mesh.authenticate(bearer(c));
    if (!p) return c.json({ error: "unauthorized", message: "Send Authorization: Bearer <API key>. Create one at /account." }, 401);
    const parsed = z.object(t.input).safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: "invalid_input", message: z.prettifyError(parsed.error) }, 400);
    return c.json(await t.run(mesh, p, parsed.data, c.req.raw.signal));
  });

  // ── Pages ────────────────────────────────────────────────────────────────
  const file = (path: string, type: string) => () => new Response(Bun.file(path), { headers: { "content-type": type, "cache-control": "public, max-age=300" } });
  app.get("/", file("./public/index.html", "text/html; charset=utf-8"));
  app.get("/protocol", file("./docs/PROTOCOL.md", "text/markdown; charset=utf-8"));
  app.get("/llms.txt", file("./docs/PROTOCOL.md", "text/plain; charset=utf-8"));
  app.get("/favicon.svg", file("./public/favicon.svg", "image/svg+xml"));
  app.get("/robots.txt", (c) => c.text("User-agent: *\nAllow: /\nDisallow: /account\n"));
  app.get("/health", (c) => c.json({ ok: true }));
  app.notFound((c) => c.json({ error: "not_found", message: "See /protocol" }, 404));
  return app;
}

if (import.meta.main) {
  const port = Number(process.env.PORT) || 8080;
  const prod = process.env.NODE_ENV === "production";
  const url = (process.env.PUBLIC_URL || (prod ? "https://trymesh.chat" : `http://localhost:${port}`)).replace(/\/$/, "");
  const devLogin = process.env.MESH_DEV_LOGIN === "1" || (!prod && !process.env.GOOGLE_CLIENT_ID);
  if (prod && devLogin) console.warn("[mesh] WARNING: development sign-in is on in production. Anyone can sign in as anyone.");
  const mesh = new Mesh(openDb(), url);
  setInterval(() => mesh.expire(), 60_000);
  Bun.serve({ port, idleTimeout: 0, fetch: createApp(mesh, { googleClientId: process.env.GOOGLE_CLIENT_ID, devLogin }).fetch });
  console.log(`[mesh] ${url} (sign-in: ${process.env.GOOGLE_CLIENT_ID ? "Google" : ""}${devLogin ? " dev" : ""})`);
}
