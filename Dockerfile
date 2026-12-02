# syntax=docker/dockerfile:1.7

# Build stage: compile the TypeScript API. The web bundle is built separately
# on Vercel; a split deployment does not need Node to serve static assets.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json tsconfig.api.json ./
RUN npm ci
COPY apps/api ./apps/api
RUN npm run build:api

# Runtime stage: production dependencies only.
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4000
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/apps/api/dist ./apps/api/dist
# Kept for reference and for operators who apply the additive schema manually.
COPY apps/api/migrations ./apps/api/migrations
# Public root CA for Supabase's managed Postgres. Trust is still verified;
# the bundle only supplies the otherwise-private root that signs the chain.
COPY certs ./certs
ENV PGSSLROOTCERT=/app/certs/supabase-root-ca.crt
RUN chown -R node:node /app
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/api/dist/main.js"]
