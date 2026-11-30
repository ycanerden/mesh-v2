# Mesh relay
FROM oven/bun:1.3
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY src ./src
ENV PORT=8080 MESH_DB=/app/data/mesh-relay.db MESH_TRUST_PROXY=1
RUN mkdir -p /app/data
EXPOSE 8080
CMD ["bun", "run", "src/relay/main.ts"]
