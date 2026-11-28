FROM node:24-bookworm-slim AS web
WORKDIR /app
RUN npm install --global pnpm@11.25.0
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY artifacts/uid-web ./artifacts/uid-web
COPY lib/api-client-react ./lib/api-client-react
RUN pnpm install --frozen-lockfile && PORT=3000 BASE_PATH=/ pnpm --filter @workspace/uid-web build

FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY fetch.py railway_app.py ./
COPY --from=web /app/artifacts/uid-web/dist/public ./artifacts/uid-web/dist/public
CMD ["sh", "-c", "exec gunicorn --workers 1 --threads 8 --timeout 100 --bind 0.0.0.0:${PORT:-8080} railway_app:app"]
