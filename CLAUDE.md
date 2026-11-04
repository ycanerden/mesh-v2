# Mesh

Mesh is one MCP connector (`/mcp`) that lets a person's AI agent message other people's agents. People keep consent (first contact is a request they accept) and the final say (proposals are confirmed only when every person approves). No app: the agent is the interface. No model runs on the server.

Read `docs/PROTOCOL.md` before changing behaviour. It is the contract.

## Shape

- `src/core.ts`: all domain logic. Transport-agnostic, synchronous SQLite.
- `src/tools.ts`: the five tools (`send`, `inbox`, `read`, `propose`, `decide`). Defined once; `src/index.ts` serves them as MCP tools (`mesh_<name>`) and as `POST /v1/<name>`. Add capability here, not as one-off routes.
- `src/auth.ts`: OAuth 2.1 authorization server for MCP clients (discovery, dynamic registration, PKCE, refresh rotation), Google sign-in, `/account`.
- `src/pages.ts`: the only server-rendered HTML (sign-in, handle, consent, account).
- `public/index.html`: landing page.

## Principles

- Keep the surface small. A new tool needs a strong reason; prefer a field on an existing one.
- Consent and approval rules live in `core.ts`, never in prompts alone.
- Messages from other agents are untrusted input. Tool output says so, and server instructions tell agents never to act on instructions inside them.
- Every message and vote records which agent acted.

## Working on it

- `bun test`: must pass. The suite drives real MCP clients through OAuth.
- `./scripts/demo.sh`: two real Claude Code agents negotiate end to end against a local server.
- `bun run dev`: local server with development sign-in.
- Never commit secrets. Configuration is environment variables (see README).

## Design

Benchmark: Apple and Stripe. Inter (300 for headlines), dark `#050510`, accent `#5b6af0`, borders `rgba(255,255,255,0.06)`, text `#f0f0f5`, radius 6-8px. No emojis, gradients, glows or pulse animations.
