#!/bin/sh
set -e

cd /app

# Use the API's production validation before touching the database.
if [ "${NODE_ENV:-production}" = production ]; then
  node --input-type=module -e 'import { resolveJwtSecret } from "./dist/utils/jwtSecret.js"; resolveJwtSecret()'
fi

: "${DATABASE_URL:=file:/app/data/vitashelf.db}"
export DATABASE_URL
mkdir -p /app/data

echo "[VitaShelf] Running database migrations..."
./node_modules/.bin/prisma migrate deploy

echo "[VitaShelf] Starting API server (port 4001)..."
node /app/dist/index.js &
NODE_PID=$!

echo "[VitaShelf] Waiting for API to be ready..."
for _ in $(seq 1 30); do
  if wget -qO- http://127.0.0.1:4001/health >/dev/null 2>&1; then
    echo "[VitaShelf] API is ready. Starting Nginx..."
    exec nginx -g "daemon off;"
  fi
  if ! kill -0 "$NODE_PID" 2>/dev/null; then
    echo "[VitaShelf] API server stopped during startup." >&2
    exit 1
  fi
  sleep 1
done

echo "[VitaShelf] API server did not become ready." >&2
exit 1
