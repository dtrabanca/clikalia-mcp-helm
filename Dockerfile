FROM node:24-bookworm-slim AS deps

ENV NODE_ENV=development
WORKDIR /app

COPY service-mcp/package.json service-mcp/package-lock.json ./
RUN npm ci

# ── Build TypeScript ────────────────────────────────────────────────────────
FROM deps AS build

COPY service-mcp/tsconfig.json ./
COPY service-mcp/src            ./src
COPY service-mcp/server-http.ts ./
COPY service-mcp/server-stdio.ts ./
RUN npm run build

# ── Production image ────────────────────────────────────────────────────────
FROM node:24-bookworm-slim AS production

ENV NODE_ENV=production
WORKDIR /app

# Install only production deps
COPY service-mcp/package.json service-mcp/package-lock.json ./
RUN npm ci --omit=dev

COPY --from=build /app/dist ./dist

USER node
EXPOSE 3000
CMD ["node", "dist/server-http.js"]
