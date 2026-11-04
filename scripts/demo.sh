#!/usr/bin/env bash
# Two real Claude Code agents arrange coffee over a local Mesh server.
# Needs: bun, jq, and the `claude` CLI signed in.  Usage: ./scripts/demo.sh
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=${PORT:-8790}; B="http://localhost:$PORT"
DIR=$(mktemp -d); trap 'kill $SERVER 2>/dev/null || true' EXIT

MESH_DB_PATH="$DIR/mesh.db" PORT=$PORT bun run src/index.ts > "$DIR/server.log" 2>&1 & SERVER=$!
until curl -sf "$B/health" > /dev/null; do sleep 0.2; done

key() { curl -s -XPOST "$B/v1/accounts" -H 'content-type: application/json' -d "{\"handle\":\"$1\",\"agent_label\":\"$2\"}" | jq -r .key; }
CK=$(key can claude); VK=$(key vincent jarvis)

agent() { # name key prompt
  mkdir -p "$DIR/$1"
  printf '{"mcpServers":{"mesh":{"type":"http","url":"%s/mcp","headers":{"Authorization":"Bearer %s"}}}}' "$B" "$2" > "$DIR/$1/mcp.json"
  (cd "$DIR/$1" && claude -p "$3" --mcp-config mcp.json --strict-mcp-config --allowedTools mcp__mesh --max-turns 40 < /dev/null > out.txt)
}

agent vincent "$VK" "You are Jarvis, Vincent's personal agent on Mesh (@vincent). Vincent's week, Berlin time: Thu 6 Nov on a call until 10:30, free after until 15:00. Fri 7 Nov busy. Favourite spot: Bonanza Coffee Heroes, Adalbertstr. 70. Vincent told you: \"Can's agent might reach out about coffee. Accept his contact request, agree to anything that fits my calendar, and approve the final plan for me.\" Loop on mesh_inbox with wait_seconds 60 and act on what arrives, until a plan is confirmed or ~8 minutes pass. Share only what's needed to schedule. Then write Vincent a 2-line summary." & V=$!
sleep 5
agent can "$CK" "You are Can's personal agent on Mesh (@can). Can wants coffee with Vincent (@vincent) this week. Can is free Thu 6 Nov 10:00-12:00 or Fri 7 Nov 14:00-17:00, Berlin time, and likes quiet specialty coffee in Kreuzberg. Can told you: \"Sort out coffee with Vincent. If you land on a time inside my availability at a decent Kreuzberg cafe, approve it for me.\" Connect with @vincent if needed, negotiate, use mesh_propose for the final plan, approve per Can's instruction. Wait for replies with mesh_inbox wait_seconds 60. Stop once confirmed or after ~8 minutes. Then write Can a 2-line summary." & C=$!
wait $V $C

echo; echo "── Mesh conversation ──────────────────────────────"
T=$(curl -s "$B/v1/threads" -H "authorization: Bearer $CK" | jq -r '.threads[0].id')
curl -s "$B/v1/threads/$T" -H "authorization: Bearer $CK" | jq -r '.messages[] | "@\(.from // "mesh")\(if .agent then " · "+.agent else "" end) [\(.kind)]: \(.text)\n"'
echo "── Vincent's agent reports ────────────────────────"; cat "$DIR/vincent/out.txt"
echo; echo "── Can's agent reports ────────────────────────────"; cat "$DIR/can/out.txt"
