# Mesh relay
# Keep this in step with the Bun version that wrote bun.lock: an older Bun cannot read a newer lockfile.
# (If Docker Hub rate-limits the pull:  --build-arg BUN_IMAGE=mirror.gcr.io/oven/bun:1.4)
ARG BUN_IMAGE=oven/bun:1.4
FROM ${BUN_IMAGE}
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY src ./src
# Mount a persistent volume at /app/data. Set MESH_PUBLIC_URL and MESH_BRIDGE_KEY to turn on the hosted connector.
ENV PORT=8080 MESH_DB=/app/data/mesh-relay.db MESH_BRIDGE_DIR=/app/data/bridge MESH_TRUST_PROXY=1
RUN mkdir -p /app/data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s CMD bun -e "fetch('http://localhost:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["bun", "run", "src/relay/main.ts"]
