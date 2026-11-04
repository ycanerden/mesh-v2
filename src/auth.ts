import type { Context, Hono } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { cors } from "hono/cors";
import { createHash } from "node:crypto";
import { MeshError, randomId, sha256, normalizeHandle, type Account, type Mesh } from "./core.ts";
import { accountPage, claimPage, consentPage, errorPage, signInPage } from "./pages.ts";

// OAuth 2.1 authorization server for MCP clients (Claude, ChatGPT, Claude Code...):
// discovery → dynamic client registration → /authorize (sign in, pick handle,
// consent) → PKCE code → /token. Each connected client becomes one named agent.

export interface GoogleIdentity { sub: string; email: string; name: string }
export interface AuthConfig {
  googleClientId?: string;
  devLogin: boolean;
  verifyGoogle?: (credential: string) => Promise<GoogleIdentity | null>;
}

const SESSION_COOKIE = "mesh_session";
const SESSION_TTL = 30 * 86_400_000;

export async function verifyGoogleIdToken(clientId: string, credential: string): Promise<GoogleIdentity | null> {
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) return null;
  const t = (await res.json()) as Record<string, string | boolean>;
  const issOk = t.iss === "accounts.google.com" || t.iss === "https://accounts.google.com";
  if (t.aud !== clientId || !issOk || String(t.email_verified) !== "true") return null;
  return { sub: String(t.sub), email: String(t.email), name: String(t.name || t.email) };
}

const safeNext = (n: unknown, fallback = "/account") => (typeof n === "string" && n.startsWith("/") && !n.startsWith("//") ? n : fallback);

function validRedirect(uri: unknown): boolean {
  if (typeof uri !== "string") return false;
  try {
    const u = new URL(uri);
    if (u.hash) return false;
    if (u.protocol === "https:") return true;
    if (u.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    return !["javascript:", "data:", "file:", "vbscript:", "blob:"].includes(u.protocol); // native app schemes
  } catch {
    return false;
  }
}

/** Exact match, except loopback redirects may use any port (RFC 8252). */
function redirectMatches(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  try {
    const u = new URL(uri);
    if (u.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return false;
    return registered.some((r) => {
      const v = new URL(r);
      return v.protocol === "http:" && v.hostname === u.hostname && v.pathname === u.pathname;
    });
  } catch {
    return false;
  }
}

function withParams(uri: string, params: Record<string, string | undefined>) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

async function form(c: Context): Promise<Record<string, string>> {
  const type = c.req.header("content-type") ?? "";
  if (type.includes("application/json")) {
    const j = await c.req.json().catch(() => ({}));
    return Object.fromEntries(Object.entries(j ?? {}).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));
  }
  const b = await c.req.parseBody().catch(() => ({}));
  return Object.fromEntries(Object.entries(b).filter(([, v]) => typeof v === "string")) as Record<string, string>;
}

export function authRoutes(app: Hono, mesh: Mesh, cfg: AuthConfig) {
  const db = mesh.db;
  const url = mesh.url;
  const secure = url.startsWith("https://");
  const verify = cfg.verifyGoogle ?? ((cred: string) => verifyGoogleIdToken(cfg.googleClientId!, cred));

  // ── Sessions (browser only, for sign-in and /account) ───────────────────

  type Session = { token_hash: string; account_id: string | null; google_sub: string | null; email: string | null; name: string | null };
  const startSession = (c: Context, s: Omit<Session, "token_hash">) => {
    const token = randomId("ses", 24);
    db.query("INSERT INTO sessions (token_hash, account_id, google_sub, email, name, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(sha256(token), s.account_id, s.google_sub, s.email, s.name, Date.now() + SESSION_TTL);
    setCookie(c, SESSION_COOKIE, token, { httpOnly: true, secure, sameSite: "Lax", path: "/", maxAge: SESSION_TTL / 1000 });
  };
  const session = (c: Context): Session | null => {
    const t = getCookie(c, SESSION_COOKIE);
    if (!t) return null;
    return db.query("SELECT token_hash, account_id, google_sub, email, name FROM sessions WHERE token_hash = ? AND expires_at > ?").get(sha256(t), Date.now()) as Session | null;
  };
  const signedIn = (c: Context): Account | null => {
    const s = session(c);
    return s?.account_id ? mesh.accountById(s.account_id) : null;
  };
  const signIn = (c: Context, next: string, client?: string) =>
    c.html(signInPage({ next, googleClientId: cfg.googleClientId, devLogin: cfg.devLogin, client }));

  // ── Discovery & registration ──────────────────────────────────────────────

  const open = cors({ origin: "*", allowHeaders: ["Content-Type", "Authorization", "mcp-protocol-version"], allowMethods: ["GET", "POST", "OPTIONS"] });
  for (const path of ["/.well-known/*", "/register", "/token"]) app.use(path, open);

  const resourceMeta = (c: Context) => c.json({
    resource: `${url}/mcp`, authorization_servers: [url], scopes_supported: ["mesh"], bearer_methods_supported: ["header"], resource_name: "Mesh",
  });
  app.get("/.well-known/oauth-protected-resource", resourceMeta);
  app.get("/.well-known/oauth-protected-resource/mcp", resourceMeta);
  app.get("/.well-known/oauth-authorization-server", (c) => c.json({
    issuer: url,
    authorization_endpoint: `${url}/authorize`,
    token_endpoint: `${url}/token`,
    registration_endpoint: `${url}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["mesh"],
  }));

  app.post("/register", async (c) => {
    mesh.limits.hit(`register:${c.req.header("x-forwarded-for") ?? "local"}`, 30, 3_600_000);
    const b = (await c.req.json().catch(() => null)) as { redirect_uris?: unknown; client_name?: unknown } | null;
    const uris = Array.isArray(b?.redirect_uris) ? b!.redirect_uris : [];
    if (!uris.length || !uris.every(validRedirect)) {
      return c.json({ error: "invalid_redirect_uri", error_description: "redirect_uris must be https, http://localhost, or an app scheme" }, 400);
    }
    const name = typeof b!.client_name === "string" && b!.client_name.trim() ? b!.client_name.trim().slice(0, 60) : "MCP client";
    const id = randomId("cli", 12);
    const now = Date.now();
    db.query("INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)").run(id, name, JSON.stringify(uris), now);
    return c.json({
      client_id: id, client_id_issued_at: Math.floor(now / 1000), client_name: name, redirect_uris: uris,
      token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
    }, 201);
  });

  const client = (id: unknown) => {
    const r = db.query("SELECT client_id, client_name, redirect_uris FROM oauth_clients WHERE client_id = ?").get(String(id ?? "")) as
      { client_id: string; client_name: string; redirect_uris: string } | null;
    return r ? { id: r.client_id, name: r.client_name, redirects: JSON.parse(r.redirect_uris) as string[] } : null;
  };

  // ── Authorize: sign in → pick a handle (first time) → consent ────────────

  app.get("/authorize", (c) => {
    const q = c.req.query();
    const cl = client(q.client_id);
    if (!cl) return c.html(errorPage("This app isn't registered with Mesh. Remove the connector and add it again."), 400);
    const redirect = q.redirect_uri ?? (cl.redirects.length === 1 ? cl.redirects[0] : undefined);
    if (!redirect || !redirectMatches(cl.redirects, redirect)) return c.html(errorPage("The app's redirect address doesn't match its registration."), 400);
    const back = (error: string, error_description: string) => c.redirect(withParams(redirect, { error, error_description, state: q.state }));
    if (q.response_type !== "code") return back("unsupported_response_type", "Only response_type=code is supported");
    if (!q.code_challenge || q.code_challenge_method !== "S256") return back("invalid_request", "PKCE with S256 is required");
    const rid = randomId("req", 12);
    db.query("DELETE FROM oauth_requests WHERE expires_at < ?").run(Date.now());
    db.query("INSERT INTO oauth_requests (id, params, expires_at) VALUES (?, ?, ?)")
      .run(rid, JSON.stringify({ client_id: cl.id, redirect_uri: redirect, code_challenge: q.code_challenge, state: q.state }), Date.now() + 15 * 60_000);
    return c.redirect(`/authorize/${rid}`);
  });

  const pendingRequest = (rid: string) => {
    const r = db.query("SELECT params FROM oauth_requests WHERE id = ? AND expires_at > ?").get(rid, Date.now()) as { params: string } | null;
    return r ? (JSON.parse(r.params) as { client_id: string; redirect_uri: string; code_challenge: string; state?: string }) : null;
  };

  app.get("/authorize/:rid", (c) => {
    const rid = c.req.param("rid");
    const req = pendingRequest(rid);
    const cl = req && client(req.client_id);
    if (!req || !cl) return c.html(errorPage("This sign-in link expired. Start again from your app."), 400);
    const s = session(c);
    if (!s) return signIn(c, `/authorize/${rid}`, cl.name);
    if (!s.account_id) return c.redirect(`/claim?next=${encodeURIComponent(`/authorize/${rid}`)}`);
    return c.html(consentPage({ requestId: rid, client: cl.name, handle: mesh.accountById(s.account_id)!.handle }));
  });

  app.post("/authorize/:rid", async (c) => {
    const rid = c.req.param("rid");
    const req = pendingRequest(rid);
    const me = signedIn(c);
    if (!req) return c.html(errorPage("This sign-in link expired. Start again from your app."), 400);
    if (!me) return c.redirect(`/authorize/${rid}`);
    db.query("DELETE FROM oauth_requests WHERE id = ?").run(rid);
    const { action } = await form(c);
    if (action !== "allow") return c.redirect(withParams(req.redirect_uri, { error: "access_denied", state: req.state }));
    const code = randomId("code", 24);
    db.query("INSERT INTO oauth_codes (code_hash, client_id, account_id, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(sha256(code), req.client_id, me.id, req.redirect_uri, req.code_challenge, Date.now() + 5 * 60_000);
    return c.redirect(withParams(req.redirect_uri, { code, state: req.state, iss: url }));
  });

  // ── Token ────────────────────────────────────────────────────────────────

  app.post("/token", async (c) => {
    const b = await form(c);
    const basic = c.req.header("authorization")?.match(/^Basic (.+)$/i)?.[1];
    const clientId = b.client_id || (basic ? Buffer.from(basic, "base64").toString().split(":")[0] : "");
    const bad = (error: string, error_description: string) => c.json({ error, error_description }, 400, { "cache-control": "no-store" });
    const cl = client(clientId);
    if (!cl) return bad("invalid_client", "Unknown client");

    let tokens: { access_token: string; refresh_token: string; expires_in: number } | null = null;
    if (b.grant_type === "authorization_code") {
      const row = db.query("SELECT client_id, account_id, redirect_uri, code_challenge, expires_at FROM oauth_codes WHERE code_hash = ?").get(sha256(b.code ?? "")) as
        { client_id: string; account_id: string; redirect_uri: string; code_challenge: string; expires_at: number } | null;
      db.query("DELETE FROM oauth_codes WHERE code_hash = ?").run(sha256(b.code ?? "")); // single use
      if (!row || row.expires_at < Date.now() || row.client_id !== cl.id) return bad("invalid_grant", "Code is invalid or expired");
      if (b.redirect_uri && b.redirect_uri !== row.redirect_uri) return bad("invalid_grant", "redirect_uri mismatch");
      const challenge = createHash("sha256").update(b.code_verifier ?? "").digest("base64url");
      if (challenge !== row.code_challenge) return bad("invalid_grant", "PKCE verification failed");
      tokens = mesh.issueOAuth(row.account_id, cl.id, cl.name);
    } else if (b.grant_type === "refresh_token") {
      tokens = mesh.refreshOAuth(b.refresh_token ?? "", cl.id);
      if (!tokens) return bad("invalid_grant", "Refresh token is invalid or revoked");
    } else {
      return bad("unsupported_grant_type", "Use authorization_code or refresh_token");
    }
    return c.json({ ...tokens, token_type: "Bearer", scope: "mesh" }, 200, { "cache-control": "no-store" });
  });

  // ── Sign-in methods ───────────────────────────────────────────────────────

  app.post("/login/google", async (c) => {
    if (!cfg.googleClientId) return c.json({ message: "Google sign-in isn't configured" }, 404);
    const b = await form(c);
    const who = b.credential ? await verify(b.credential) : null;
    if (!who) return c.json({ message: "Google sign-in failed. Try again." }, 401);
    const acc = mesh.accountByGoogle(who.sub);
    startSession(c, { account_id: acc?.id ?? null, google_sub: who.sub, email: who.email, name: who.name });
    const next = safeNext(b.next);
    return c.json({ next: acc ? next : `/claim?next=${encodeURIComponent(next)}` });
  });

  app.post("/login/dev", async (c) => {
    if (!cfg.devLogin) return c.html(errorPage("Development sign-in is disabled."), 404);
    const b = await form(c);
    const h = normalizeHandle(b.handle);
    let acc = mesh.accountByHandle(h);
    if (!acc) {
      try { acc = mesh.createAccount({ handle: h }); }
      catch (e) { return c.html(signInPage({ next: safeNext(b.next), devLogin: true, googleClientId: cfg.googleClientId, error: (e as Error).message }), 400); }
    }
    startSession(c, { account_id: acc.id, google_sub: null, email: null, name: null });
    return c.redirect(safeNext(b.next));
  });

  app.get("/claim", (c) => {
    const s = session(c);
    const next = safeNext(c.req.query("next"));
    if (!s?.google_sub) return c.redirect(next);
    if (s.account_id) return c.redirect(next);
    const suggestion = normalizeHandle((s.email ?? "").split("@")[0]).replace(/[^a-z0-9_]/g, "").slice(0, 24);
    return c.html(claimPage({ next, suggestion }));
  });

  app.post("/claim", async (c) => {
    const s = session(c);
    const b = await form(c);
    const next = safeNext(b.next);
    if (!s?.google_sub || s.account_id) return c.redirect(next);
    try {
      const acc = mesh.createAccount({ handle: b.handle, name: s.name, google_sub: s.google_sub, email: s.email });
      db.query("UPDATE sessions SET account_id = ? WHERE token_hash = ?").run(acc.id, s.token_hash);
      return c.redirect(next);
    } catch (e) {
      if (!(e instanceof MeshError)) throw e;
      return c.html(claimPage({ next, suggestion: normalizeHandle(b.handle), error: e.message }), 400);
    }
  });

  app.post("/logout", async (c) => {
    const s = session(c);
    if (s) db.query("DELETE FROM sessions WHERE token_hash = ?").run(s.token_hash);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.redirect(safeNext((await form(c)).next, "/"));
  });

  // ── Account: who acts for you, who can reach you ─────────────────────────

  const renderAccount = (c: Context, me: Account, newKey?: { label: string; key: string }) =>
    c.html(accountPage({ handle: me.handle, name: me.name, url, agents: mesh.listAgents(me.id), contacts: mesh.listContacts(me.id), newKey }));

  app.get("/account", (c) => {
    const s = session(c);
    if (!s) return signIn(c, "/account");
    if (!s.account_id) return c.redirect("/claim?next=/account");
    return renderAccount(c, mesh.accountById(s.account_id)!);
  });
  app.post("/account/revoke", async (c) => {
    const me = signedIn(c);
    if (!me) return c.redirect("/account");
    mesh.revokeAgent(me.id, (await form(c)).id ?? "");
    return c.redirect("/account");
  });
  app.post("/account/key", async (c) => {
    const me = signedIn(c);
    if (!me) return c.redirect("/account");
    const label = (await form(c)).label || "bot";
    const { key } = mesh.issueKey(me.id, label);
    return renderAccount(c, me, { label, key });
  });
  app.post("/account/contact", async (c) => {
    const me = signedIn(c);
    if (!me) return c.redirect("/account");
    const b = await form(c);
    if (b.action === "block") mesh.blockContact(me.id, b.handle ?? "");
    else mesh.removeContact(me.id, b.handle ?? "");
    return c.redirect("/account");
  });

  // For local development and scripts only: an account and API key in one call.
  app.post("/dev/key", async (c) => {
    if (!cfg.devLogin) return c.json({ error: "not_found" }, 404);
    const b = await form(c);
    const acc = mesh.accountByHandle(b.handle ?? "") ?? mesh.createAccount({ handle: b.handle });
    return c.json({ handle: acc.handle, ...mesh.issueKey(acc.id, b.label || "bot") });
  });
}
