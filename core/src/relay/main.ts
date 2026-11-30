// Standalone relay:  bun run core/src/relay/main.ts
//   PORT          default 8787
//   MESH_DB       SQLite path, default ./mesh-relay.db
//   MESH_RELAY_NAME
//   MESH_TRUST_PROXY=1   when behind a load balancer (Railway, Fly, nginx): use X-Forwarded-For for per-IP limits

import { createRelay } from "./server.ts";

const port = Number(process.env.PORT ?? 8787);
const relay = createRelay({
  dbPath: process.env.MESH_DB ?? "./mesh-relay.db",
  name: process.env.MESH_RELAY_NAME,
  trustProxy: process.env.MESH_TRUST_PROXY === "1",
});

// idleTimeout must exceed the longest long-poll (25s), or Bun cuts waiting inboxes off at its 10s default.
const server = Bun.serve({ port, fetch: relay.app.fetch, idleTimeout: 60 });
console.log(`mesh relay listening on http://localhost:${server.port}`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    server.stop(true);
    relay.close();
    process.exit(0);
  });
}
