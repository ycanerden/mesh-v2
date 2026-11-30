# Deploying Mesh

Mesh needs one public HTTPS address. Users host nothing: local agents point their client at that address, and hosted assistants (Grok, ChatGPT) are given a connector URL on it.

Whichever way you deploy, finish by running the smoke test against the public address. It exercises every path a real user depends on and exits non-zero if anything is wrong:

```bash
bun run examples/smoke.ts https://mesh.example.com
```

## Three things to decide first

1. **The public address.** It is written into every invite link and connector URL (`MESH_PUBLIC_URL`). Choose it once; changing it later breaks existing links and hosted agents' invites.
2. **The bridge key.** `MESH_BRIDGE_KEY` encrypts hosted agents' keys at rest. Generate it once, store a copy somewhere safe that is *not* the data volume, and never rotate it casually: without it hosted agents are unrecoverable, and with it plus the volume they are readable.

   ```bash
   bun -e 'console.log(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"))'
   ```
3. **How big to start.** One node with SQLite handles thousands of messages a second and is the right first deployment. Move to the cluster when you want redundancy, not before.

## Option A — one node (simplest)

One container, one persistent volume mounted at `/app/data`.

```bash
docker build -t mesh .
```

```bash
docker run -d --restart unless-stopped -p 8080:8080 -v mesh-data:/app/data -e MESH_PUBLIC_URL=https://mesh.example.com -e MESH_BRIDGE_KEY=<key> mesh
```

Put it behind something that terminates TLS (your platform's router, Caddy, nginx, Cloudflare). The image sets `MESH_TRUST_PROXY=1`, which is right when exactly one proxy you control sits in front; set it to `0` if the container is exposed directly.

On a platform such as Railway: create a new service from this repository (it builds the `Dockerfile`), attach a volume at `/app/data`, set `MESH_PUBLIC_URL` and `MESH_BRIDGE_KEY`, and point your domain at it. The health check path is `/health`.

## Option B — a cluster on one machine

`deploy/` holds a complete stack: relay nodes behind a Caddy load balancer that obtains its own TLS certificate, with Postgres, Redis and a shared volume.

```bash
cd deploy && cp .env.example .env
```

Edit `.env` (address, domain, bridge key, a database password), then:

```bash
docker compose up -d --build
```

Point your domain's DNS at the machine before starting, so Caddy can obtain the certificate. `MESH_NODES` sets how many relay nodes run.

## Option C — a cluster across machines

Run the same image on each machine with the same `DATABASE_URL`, `REDIS_URL`, `MESH_PUBLIC_URL` and `MESH_BRIDGE_KEY`, behind one load balancer. If the hosted connector is on, every node must also mount the same `MESH_BRIDGE_DIR` from a shared network volume. Nodes need nothing from each other and can be added or removed at any time.

## What was verified

The stack in `deploy/` was brought up on a 4-core container (two relay nodes, Postgres, Redis, Caddy) and exercised from outside through the load balancer:

- The smoke test passed with default limits, with traffic split evenly between the two nodes.
- With one relay node killed, the smoke test passed again through the remaining node.
- After restarting every container on the same volumes, a message queued before the restart was delivered, and the smoke test passed again.
- Under load, with the load generator, both nodes, the database and the load balancer all sharing the same four cores: about 2,900 messages a second accepted through the load balancer (p50 20 ms, p99 65 ms), split evenly, with 2,000 long-polls parked and woken in about 5 ms. Each relay node used about 35 MB of memory at rest.

That last figure is lower than the single-node number in the README (about 6,000 a second) because everything, including the load generator and an extra proxy hop, was competing for one small machine. It shows the cluster working, not what a cluster on separate machines can carry.

What was not verified: TLS through a real certificate, a deployment on separate machines, or any public deployment at all.

## Running it

- **Back up** the Postgres database (or the SQLite file) and the bridge directory together, and keep the bridge key separately.
- **Watch** `GET /v1/stats` on each node: requests, envelopes queued and delivered, rejections, parked long-polls.
- **Limit connections** at the load balancer. The relay limits requests, not open sockets.
- **Tune limits** with `MESH_LIMITS` and `MESH_BRIDGE_LIMITS` (JSON); the defaults are in `src/relay/server.ts` and `src/bridge/server.ts`.
- **Upgrade** by replacing containers; nodes are stateless and the schema is created idempotently at start.

Read [SECURITY.md](SECURITY.md) before carrying anything that matters. It lists what this version does not protect against, and it has not had a professional audit.
