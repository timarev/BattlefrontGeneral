# Battlefront General: the LLM harness and its admin panel on port 5300.
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src src
RUN npm run build

# `docker build --target test .` type-checks and runs the tests; the default
# target skips this stage
FROM build AS test
COPY scripts scripts
COPY tests tests
RUN npm run typecheck && npm test

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=5300
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --chown=node:node --from=build /app/dist ./dist
COPY --chown=node:node migrations ./migrations
COPY --chown=node:node public ./public
ENV MIGRATIONS_DIR=/app/migrations PUBLIC_DIR=/app/public
USER node
EXPOSE 5300
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=5 \
  CMD wget -qO- http://localhost:5300/api/health || exit 1
CMD ["node", "dist/index.mjs"]
