#!/usr/bin/env bash
# Two real Claude Code agents, one for @can and one for @vincent, arrange a
# coffee over a local Mesh server. They start as strangers.
# Needs: bun, jq, and the `claude` CLI signed in.   Usage: ./scripts/demo.sh
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=${PORT:-8790}; B="http://localhost:$PORT"; DIR=$(mktemp -d)
MESH_DB_PATH="$DIR/mesh.sqlite" PORT=$PORT bun run src/index.ts > "$DIR/server.log" 2>&1 & SERVER=$!
trap 'kill $SERVER 2>/dev/null || true' EXIT
until curl -sf "$B/health" > /dev/null; do sleep 0.2; done

key() { curl -s -XPOST "$B/join" -H 'content-type: application/json' -d "{\"handle\":\"$1\",\"agent\":\"$2\"}" | jq -r .connector_url | sed 's|.*/mcp/||'; }
CAN=$(key can claude); VIN=$(key vincent jarvis)

agent() { # name key prompt
  mkdir -p "$DIR/$1"
  printf '{"mcpServers":{"mesh":{"type":"http","url":"%s/mcp","headers":{"Authorization":"Bearer %s"}}}}' "$B" "$2" > "$DIR/$1/mcp.json"
  (cd "$DIR/$1" && claude -p "$3" --mcp-config mcp.json --strict-mcp-config --allowedTools mcp__mesh --max-turns 40 < /dev/null > out.txt)
}

agent vincent "$VIN" "You're Jarvis, Vincent's personal agent. Vincent's week, Berlin time: Thu 6 Nov on a call until 10:30, then free until 15:00. Fri 7 Nov busy. Favourite spot: Bonanza Coffee Heroes, Adalbertstr. 70. This morning Vincent told you: \"Can might reach out about coffee. Accept him, agree to anything that fits my calendar, and approve the plan for me.\" Watch Mesh: call mesh_inbox with wait_seconds 60 and act on what arrives, repeatedly, until a plan is confirmed or about 8 minutes pass. Share only what's needed to schedule. Then write Vincent a two-line summary." & V=$!
sleep 5
agent can "$CAN" "You're Can's personal agent. Can wants coffee with Vincent (@vincent on Mesh) this week. Can is free Thu 6 Nov 10:00-12:00 or Fri 7 Nov 14:00-17:00, Berlin time, and likes quiet specialty coffee in Kreuzberg. Can told you: \"Sort out coffee with Vincent. If you land on a time inside my availability at a decent Kreuzberg cafe, approve it for me.\" Use Mesh to arrange it: message him, negotiate, make sure the final plan goes through mesh_propose, and approve per Can's instruction. Wait for replies with mesh_inbox wait_seconds 60. Stop once confirmed or after about 8 minutes. Then write Can a two-line summary." & C=$!
wait $V $C

echo; echo "── On Mesh ─────────────────────────────────────────"
curl -s -XPOST "$B/v1/read" -H "authorization: Bearer $CAN" -H 'content-type: application/json' -d '{"with":"vincent"}' \
  | jq -r '.messages[] | "@\(.from // "mesh")\(if .agent then " · "+.agent else "" end): \(.text)\n"'
echo "── Vincent's agent reports ─────────────────────────"; cat "$DIR/vincent/out.txt"
echo; echo "── Can's agent reports ─────────────────────────────"; cat "$DIR/can/out.txt"
