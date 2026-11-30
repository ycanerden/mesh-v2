# Mesh relay
FROM oven/bun:1.3
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY src ./src
# Mount a persistent volume at /app/data. Set MESH_PUBLIC_URL and MESH_BRIDGE_KEY to turn on the hosted connector.
ENV PORT=8080 MESH_DB=/app/data/mesh-relay.db MESH_BRIDGE_DIR=/app/data/bridge MESH_TRUST_PROXY=1
RUN mkdir -p /app/data
EXPOSE 8080
CMD ["bun", "run", "src/relay/main.ts"]
