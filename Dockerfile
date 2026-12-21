# -- Builder stage --
FROM oven/bun:1 AS builder
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# -- Runtime stage --
FROM oven/bun:1-slim
WORKDIR /app

RUN mkdir -p data && chown bun:bun data

COPY --from=builder /app/node_modules ./node_modules
COPY package.json ./
COPY src/ ./src/
COPY public/ ./public/

USER bun

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "const r = await fetch('http://127.0.0.1:' + (process.env.PORT || '3000') + '/api/health'); if (!r.ok || !(await r.json()).ok) process.exit(1)"]

CMD ["bun", "src/index.ts"]
