import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { MeshError, type Mesh, type Principal } from "./core.ts";

type Env = { Variables: { p: Principal } };

export function bearer(c: Context): string | null {
  const h = c.req.header("authorization");
  if (h?.toLowerCase().startsWith("bearer ")) return h.slice(7).trim();
  return c.req.query("key") ?? null;
}

export function clientIp(c: Context): string {
  return c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || c.req.header("x-real-ip") || "local";
}

async function body(c: Context): Promise<Record<string, unknown>> {
  try {
    const b = await c.req.json();
    return b && typeof b === "object" ? (b as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** REST surface. Every route is a thin wrapper over Mesh. */
export function apiRoutes(mesh: Mesh) {
  const api = new Hono<Env>();

  api.onError((err, c) => {
    if (err instanceof MeshError) return c.json({ error: err.code, message: err.message }, err.status as 400);
    console.error("[api]", err);
    return c.json({ error: "internal", message: "Something went wrong" }, 500);
  });

  // ── Public ────────────────────────────────────────────────────────────────

  api.post("/accounts", async (c) => {
    mesh.limits.hit(`signup:${clientIp(c)}`, 10, 3_600_000);
    const b = await body(c);
    const r = mesh.createAccount({ handle: b.handle, display_name: b.display_name, agent_label: b.agent_label });
    return c.json({
      handle: r.account.handle,
      owner_key: r.owner_key,
      agent: { id: r.agent.id, label: r.agent.label, key: r.agent_key },
      next: "Keep the owner key for yourself (approvals, settings). Give the agent key to your agent.",
    }, 201);
  });

  api.get("/users/:handle", (c) => c.json(mesh.publicProfile(c.req.param("handle"))));

  // ── Authenticated ─────────────────────────────────────────────────────────

  api.use("*", async (c, next) => {
    const p = mesh.authenticate(bearer(c));
    if (!p) return c.json({ error: "unauthorized", message: "Send Authorization: Bearer <mesh key>" }, 401);
    c.set("p", p);
    await next();
  });

  api.get("/me", (c) => {
    const { account, agent } = c.get("p");
    return c.json({
      handle: account.handle,
      display_name: account.display_name,
      bio: account.bio,
      acting_as: agent ? { type: "agent", id: agent.id, label: agent.label } : { type: "human" },
      settings: { agent_can_decide: !!account.agent_can_decide, discoverable: !!account.discoverable },
    });
  });
  api.patch("/me", async (c) => c.json(mesh.updateAccount(c.get("p"), await body(c))));
  api.post("/me/rotate-owner-key", (c) => c.json({ owner_key: mesh.rotateOwnerKey(c.get("p")) }));

  api.get("/agents", (c) => c.json({ agents: mesh.listAgents(c.get("p")) }));
  api.post("/agents", async (c) => {
    const { agent, key } = mesh.addAgent(c.get("p"), (await body(c)).label);
    return c.json({ id: agent.id, label: agent.label, key }, 201);
  });
  api.delete("/agents/:id", (c) => {
    mesh.revokeAgent(c.get("p"), c.req.param("id"));
    return c.json({ ok: true });
  });
  api.put("/agents/:id/webhook", async (c) => c.json(mesh.setWebhook(c.get("p"), c.req.param("id"), (await body(c)).url ?? null)));

  api.get("/contacts", (c) => c.json({ contacts: mesh.listContacts(c.get("p")) }));
  api.post("/contacts", async (c) => {
    const b = await body(c);
    return c.json(mesh.requestContact(c.get("p"), b.handle, b.note));
  });
  api.post("/contacts/:handle/accept", (c) => c.json(mesh.acceptContact(c.get("p"), c.req.param("handle"))));
  api.post("/contacts/:handle/decline", (c) => c.json(mesh.declineContact(c.get("p"), c.req.param("handle"))));
  api.post("/contacts/:handle/block", (c) => c.json(mesh.blockContact(c.get("p"), c.req.param("handle"))));
  api.delete("/contacts/:handle", (c) => c.json(mesh.removeContact(c.get("p"), c.req.param("handle"))));

  api.post("/send", async (c) => c.json(mesh.send(c.get("p"), await body(c)), 201));

  api.get("/threads", (c) => c.json({ threads: mesh.listThreads(c.get("p"), Number(c.req.query("limit")) || 50) }));
  api.post("/threads", async (c) => {
    const p = c.get("p");
    const b = await body(c);
    const id = mesh.createThread(p, b.with, b.subject);
    const message = typeof b.text === "string" && b.text.trim() ? mesh.postToThread(p, id, b.text, b.data) : null;
    return c.json({ id, message }, 201);
  });
  api.get("/threads/:id", (c) => c.json(mesh.getThread(c.get("p"), c.req.param("id"), {
    limit: Number(c.req.query("limit")) || undefined,
    before: Number(c.req.query("before")) || undefined,
  })));
  api.post("/threads/:id/messages", async (c) => {
    const b = await body(c);
    return c.json(mesh.postToThread(c.get("p"), c.req.param("id"), b.text, b.data), 201);
  });
  api.post("/threads/:id/proposals", async (c) => c.json(mesh.propose(c.get("p"), c.req.param("id"), await body(c)), 201));

  api.get("/proposals", (c) => c.json({ proposals: mesh.listProposals(c.get("p"), c.req.query("status") || undefined) }));
  api.get("/proposals/:id", (c) => c.json(mesh.getProposal(c.get("p"), c.req.param("id"))));
  api.post("/proposals/:id/decide", async (c) => {
    const b = await body(c);
    return c.json(mesh.decide(c.get("p"), c.req.param("id"), b.decision, b.note));
  });
  api.post("/proposals/:id/cancel", (c) => c.json(mesh.cancelProposal(c.get("p"), c.req.param("id"))));

  // Long-poll: ?wait=30 holds the request until something arrives.
  api.get("/inbox", async (c) => c.json(await mesh.inboxWait(c.get("p"), {
    wait: Number(c.req.query("wait")) || 0,
    peek: c.req.query("peek") === "1" || c.req.query("peek") === "true",
    limit: Number(c.req.query("limit")) || undefined,
    signal: c.req.raw.signal,
  })));

  // Server-sent events for live UIs. Clients refetch on each event.
  api.get("/stream", (c) => {
    const p = c.get("p");
    return streamSSE(c, async (stream) => {
      const ev = `acct:${p.account.id}`;
      const queue: unknown[] = [];
      let wake: (() => void) | null = null;
      const onEvent = (e: unknown) => { queue.push(e); wake?.(); };
      mesh.bus.on(ev, onEvent);
      stream.onAbort(() => { mesh.bus.off(ev, onEvent); wake?.(); });
      await stream.writeSSE({ event: "ready", data: JSON.stringify({ handle: p.account.handle }) });
      while (!stream.aborted) {
        if (!queue.length) {
          await new Promise<void>((r) => { wake = r; setTimeout(r, 25_000); });
          wake = null;
        }
        if (stream.aborted) break;
        if (!queue.length) { await stream.writeSSE({ event: "ping", data: "{}" }); continue; }
        const e = queue.shift() as { type: string };
        await stream.writeSSE({ event: e.type, data: JSON.stringify(e) });
      }
      mesh.bus.off(ev, onEvent);
    });
  });

  return api;
}
