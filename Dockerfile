FROM oven/bun:1.3
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY . .
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
CMD ["bun", "run", "src/index.ts"]
