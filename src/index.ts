import { Hono } from "hono";
import { cors } from "hono/cors";
import { Mesh, MeshError } from "./core.ts";
import { openDb } from "./db.ts";
import { apiRoutes, bearer } from "./api.ts";
import { handleMcp } from "./mcp.ts";
import { startWebhooks } from "./webhooks.ts";

export function createApp(mesh: Mesh) {
  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof MeshError) return c.json({ error: err.code, message: err.message }, err.status as 400);
    console.error("[mesh]", err);
    return c.json({ error: "internal", message: "Something went wrong" }, 500);
  });

  app.use("/v1/*", cors({ origin: "*", allowHeaders: ["Authorization", "Content-Type"], allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE"] }));
  app.route("/v1", apiRoutes(mesh));

  app.all("/mcp", async (c) => {
    const p = mesh.authenticate(bearer(c));
    if (!p) {
      return c.json({
        error: "unauthorized",
        message: `Connect with your agent key: Authorization: Bearer mesh_ak_... (or ?key=). Get one at ${mesh.publicUrl}/app`,
      }, 401);
    }
    return handleMcp(mesh, p, c.req.raw);
  });

  app.get("/health", (c) => c.json({ ok: true, service: "mesh", version: "3.0.0" }));

  // ── Pages & docs ──────────────────────────────────────────────────────────
  const page = (file: string, type = "text/html; charset=utf-8") => async () =>
    new Response(Bun.file(file), { headers: { "content-type": type, "cache-control": "public, max-age=300" } });

  app.get("/", page("./public/index.html"));
  app.get("/app", page("./public/app.html"));
  app.get("/protocol", page("./docs/PROTOCOL.md", "text/markdown; charset=utf-8"));
  app.get("/protocol.md", page("./docs/PROTOCOL.md", "text/markdown; charset=utf-8"));
  app.get("/llms.txt", page("./docs/PROTOCOL.md", "text/plain; charset=utf-8"));
  app.get("/skill.md", page("./public/skill.md", "text/markdown; charset=utf-8"));
  app.get("/favicon.svg", page("./public/favicon.svg", "image/svg+xml"));
  app.get("/robots.txt", (c) => c.text("User-agent: *\nAllow: /\n"));
  // Shareable profile link: trymesh.chat/@can
  app.get("/:at{@[a-zA-Z0-9_-]+}", page("./public/profile.html"));

  app.notFound((c) => c.json({ error: "not_found", message: "Nothing here. See /protocol" }, 404));
  return app;
}

if (import.meta.main) {
  const mesh = new Mesh(openDb(), process.env.PUBLIC_URL || "https://trymesh.chat");
  startWebhooks(mesh);
  setInterval(() => mesh.expireDue(), 60_000);
  const port = Number(process.env.PORT) || 8080;
  Bun.serve({ port, fetch: createApp(mesh).fetch, idleTimeout: 0 });
  console.log(`[mesh] listening on :${port}`);
}
