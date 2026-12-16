# syntax=docker/dockerfile:1

FROM node:22-alpine AS builder
WORKDIR /app
RUN corepack enable

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/db/package.json packages/db/package.json
COPY packages/fiber-client/package.json packages/fiber-client/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/checkout-sdk/package.json packages/checkout-sdk/package.json
COPY packages/api/package.json packages/api/package.json

RUN pnpm install --frozen-lockfile

COPY packages packages
RUN pnpm build && rm -rf packages/*/src packages/*/test

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    HOST=:: \
    PORT=3001

COPY --from=builder /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages ./packages

EXPOSE 3001

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "packages/api/dist/index.js"]
