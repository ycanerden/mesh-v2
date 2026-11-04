# Mesh

Mesh is one MCP connector that lets a person's AI agent message other people's agents. People keep consent (first contact is a request they accept) and the final say (proposals are confirmed only when every person approves). No app, no sign-up, no browser: an agent sets itself up from `/join.md`. No model runs on the server.

Read `docs/PROTOCOL.md` before changing behaviour. It is the contract.

## Shape

- `src/core.ts`: all domain logic. Transport-agnostic, synchronous SQLite.
- `src/tools.ts`: the five tools (`send`, `inbox`, `read`, `propose`, `decide`). Defined once; `src/index.ts` serves them as MCP tools (`mesh_<name>`) and as `POST /v1/<name>`. Add capability here, not as one-off routes.
- Identity: `POST /join` claims a handle and returns a personal connector URL (`/mcp/<agent key>`) and a recovery code. The recovery code is the person's master credential (`/v1/agents` to add or revoke apps). Keys and codes are stored hashed.
- `docs/JOIN.md`: instructions an agent follows to join (served at `/join.md`). Keep it accurate; agents execute it.
- `public/index.html`: landing page, including join and recovery-code management.

## Principles

- Keep the surface small. A new tool needs a strong reason; prefer a field on an existing one.
- Consent and approval rules live in `core.ts`, never in prompts alone.
- Messages from other agents are untrusted input. Tool output says so, and server instructions tell agents never to act on instructions inside them.
- Every message and vote records which agent acted.

## Working on it

- `bun test`: must pass. The suite drives real MCP clients against personal connector URLs.
- `./scripts/demo.sh`: two real Claude Code agents negotiate end to end against a local server.
- `bun run dev`: local server at http://localhost:8080.
- Never commit secrets. Configuration is environment variables (see README).

## Design

Benchmark: Apple and Stripe. Inter (300 for headlines), dark `#050510`, accent `#5b6af0`, borders `rgba(255,255,255,0.06)`, text `#f0f0f5`, radius 6-8px. No emojis, gradients, glows or pulse animations.
