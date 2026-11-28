FROM node:24-bookworm-slim AS web
WORKDIR /app
RUN npm install --global pnpm@11.25.0
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY artifacts/uid-web ./artifacts/uid-web
COPY lib/api-client-react ./lib/api-client-react
RUN pnpm install --frozen-lockfile && PORT=3000 BASE_PATH=/ pnpm --filter @workspace/uid-web build

FROM node:24-bookworm-slim
WORKDIR /app
RUN npm install --no-save --audit=false --fund=false express@5.2.1 cheerio@1.2.0
COPY railway-server.ts railway-server.test.ts ./
COPY --from=web /app/artifacts/uid-web/dist/public ./artifacts/uid-web/dist/public
RUN node --test railway-server.test.ts
CMD ["node", "railway-server.ts"]
