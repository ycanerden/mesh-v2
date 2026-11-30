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

// idleTimeout must exceed the longest long-poll (25s), or Bun cuts waiting inboxes off at its 10s default.
// maxRequestBodySize is enforced by the server while reading, before any handler runs.
const server = Bun.serve({ port, fetch: relay.app.fetch, idleTimeout: 60, maxRequestBodySize: 8 * 1024 * 1024 });
const mode = `${process.env.DATABASE_URL ? "postgres" : "sqlite"}${process.env.REDIS_URL ? " + redis" : ""}`;
console.log(`mesh relay listening on http://localhost:${server.port} (${mode})`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    server.stop(true);
    relay.close();
    process.exit(0);
  });
}
