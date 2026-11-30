// Standalone relay:  bun run src/relay/main.ts
//
//   PORT                default 8787
//   MESH_RELAY_NAME
//   MESH_TRUST_PROXY=1  behind a load balancer (Railway, Fly, nginx): use X-Forwarded-For for per-IP limits
//   MESH_LIMITS         JSON overrides for the defaults in server.ts, e.g. {"sendsPerMinute":300}
//
// Single node (default):
//   MESH_DB             SQLite path, default ./mesh-relay.db
//
// Cluster — run as many nodes as you like behind a load balancer, all with the same two settings:
//   DATABASE_URL        postgres://…   shared storage
//   REDIS_URL           redis://…      shared wake-ups, rate limits and replay window
//
// Hosted connector for assistants that can only reach tools by URL (Grok, ChatGPT, …). Off unless all are set:
//   MESH_PUBLIC_URL     the https address people reach this server at
//   MESH_BRIDGE_KEY     32 random bytes, base64url — encrypts hosted agents' keys at rest. Keep it off the volume.
//                       Generate one with:  bun -e 'console.log(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"))'
//   MESH_BRIDGE_DIR     data directory on a persistent volume, default ./mesh-bridge
//   MESH_BRIDGE_LIMITS  JSON overrides for the defaults in bridge/server.ts, e.g. {"signupsPerHour":20}
// In a cluster (DATABASE_URL + REDIS_URL set) every node serves the hosted connector too, as long as they all
// mount the same MESH_BRIDGE_DIR on a shared volume and have the same MESH_BRIDGE_KEY.

import { createRelay } from "./server.ts";
import type { RelayOptions } from "./server.ts";

const port = Number(process.env.PORT ?? 8787);
const opts: RelayOptions = {
  name: process.env.MESH_RELAY_NAME,
  trustProxy: process.env.MESH_TRUST_PROXY === "1",
  limits: process.env.MESH_LIMITS ? JSON.parse(process.env.MESH_LIMITS) : undefined,
};

if (process.env.DATABASE_URL) {
  const { PostgresStorage } = await import("./postgres.ts");
  opts.storage = await PostgresStorage.connect(process.env.DATABASE_URL);
} else {
  opts.dbPath = process.env.MESH_DB ?? "./mesh-relay.db";
}
if (process.env.REDIS_URL) {
  const { RedisBus, RedisLimiter } = await import("./redis.ts");
  opts.bus = await RedisBus.connect(process.env.REDIS_URL);
  opts.limiter = await RedisLimiter.connect(process.env.REDIS_URL);
} else if (process.env.DATABASE_URL) {
  console.warn("DATABASE_URL is set without REDIS_URL: fine for one node, but several nodes would not wake each other's long-polls or share rate limits.");
}

const relay = createRelay(opts);
let serve: (req: Request, server: unknown) => Response | Promise<Response> = relay.app.fetch;
let bridged = false;

if (process.env.MESH_BRIDGE_KEY && process.env.MESH_PUBLIC_URL) {
  const { createBridge } = await import("../bridge/server.ts");
  const publicUrl = process.env.MESH_PUBLIC_URL.replace(/\/+$/, "");
  // with shared services configured, the account index and the bridge's limits are shared too
  const accounts = process.env.DATABASE_URL ? await (await import("../bridge/accounts.ts")).PostgresAccounts.connect(process.env.DATABASE_URL) : undefined;
  const limiter = process.env.REDIS_URL ? await (await import("./redis.ts")).RedisLimiter.connect(process.env.REDIS_URL) : undefined;
  const bridge = createBridge({
    accounts,
    limiter,
    dataDir: process.env.MESH_BRIDGE_DIR ?? "./mesh-bridge",
    masterKey: process.env.MESH_BRIDGE_KEY,
    publicUrl,
    trustProxy: opts.trustProxy,
    limits: process.env.MESH_BRIDGE_LIMITS ? JSON.parse(process.env.MESH_BRIDGE_LIMITS) : undefined,
    // hosted agents reach the relay without leaving the process
    relayFetch: (input, init) => relay.internalFetch(input.startsWith(publicUrl) ? "http://relay.internal" + input.slice(publicUrl.length) : input, init),
  });
  const isBridge = (path: string) => path === "/connect" || path === "/mcp" || path.startsWith("/mcp/") || path.startsWith("/bridge/");
  serve = (req, server) => (isBridge(new URL(req.url).pathname) ? bridge.app.fetch(req, server as never) : relay.app.fetch(req, server as never));
  bridged = true;
} else if (process.env.MESH_BRIDGE_KEY || process.env.MESH_BRIDGE_DIR) {
  console.warn("The hosted connector needs both MESH_BRIDGE_KEY and MESH_PUBLIC_URL; it is off.");
}

// idleTimeout must exceed the longest long-poll (25s), or Bun cuts waiting inboxes off at its 10s default.
// maxRequestBodySize is enforced by the server while reading, before any handler runs.
const server = Bun.serve({ port, fetch: (req, srv) => serve(req, srv), idleTimeout: 60, maxRequestBodySize: 8 * 1024 * 1024 });
const mode = `${process.env.DATABASE_URL ? "postgres" : "sqlite"}${process.env.REDIS_URL ? " + redis" : ""}${bridged ? " + hosted connector" : ""}`;
console.log(`mesh relay listening on http://localhost:${server.port} (${mode})`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    server.stop(true);
    relay.close();
    process.exit(0);
  });
}
