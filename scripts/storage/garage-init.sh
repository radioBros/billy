#!/bin/sh
# Provision Billy's Garage object store. Idempotent: safe to run on every deploy.
#   1. gives the single node its storage role (layout version 1)
#   2. imports the app access key from .env (MINIO_ACCESS_KEY / MINIO_SECRET_KEY)
#   3. creates the `billy-files` bucket and grants the key read/write/owner
#
# Usage (from anywhere):
#   scripts/storage/garage-init.sh                      # dev (docker-compose.yml)
#   COMPOSE="docker compose -f docker-compose.yml -f docker-compose.prod.yml" \
#     scripts/storage/garage-init.sh                    # production
# The garage service must be running. Key id format: GK + 24 hex; secret: 64 hex
# (generate with: echo "GK$(openssl rand -hex 12)"; openssl rand -hex 32).
set -eu
cd "$(dirname "$0")/../.."
COMPOSE="${COMPOSE:-docker compose}"
BUCKET="${BUCKET:-billy-files}"
KEY_NAME="${KEY_NAME:-billy-app}"
CAPACITY="${GARAGE_CAPACITY:-20G}"

env_value() { [ -f .env ] && grep -E "^$1=" .env | tail -n 1 | cut -d= -f2- | tr -d "\"'" || true; }
KEY_ID="${MINIO_ACCESS_KEY:-$(env_value MINIO_ACCESS_KEY)}"
KEY_SECRET="${MINIO_SECRET_KEY:-$(env_value MINIO_SECRET_KEY)}"
# Dev defaults (match the config + worker fallbacks). Production always sets its own.
KEY_ID="${KEY_ID:-GK000000000000000000000001}"
KEY_SECRET="${KEY_SECRET:-0000000000000000000000000000000000000000000000000000000000000001}"

echo "$KEY_ID" | grep -Eq '^GK[0-9a-f]{24}$' || { echo "garage-init: MINIO_ACCESS_KEY must be GK + 24 hex chars" >&2; exit 1; }
echo "$KEY_SECRET" | grep -Eq '^[0-9a-f]{64}$' || { echo "garage-init: MINIO_SECRET_KEY must be 64 hex chars" >&2; exit 1; }

g() { $COMPOSE exec -T -e RUST_LOG=warn garage /garage "$@"; }

i=0
until g status >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -ge 30 ] && { echo "garage-init: garage is not answering" >&2; exit 1; }
  sleep 2
done

if g layout show 2>/dev/null | grep -q "Current cluster layout version: 0"; then
  NODE_ID="$(g node id -q 2>/dev/null | cut -d@ -f1)"
  g layout assign -z dc1 -c "$CAPACITY" "$NODE_ID" >/dev/null
  g layout apply --version 1 >/dev/null
  echo "garage-init: layout applied ($CAPACITY)"
else
  echo "garage-init: layout already set"
fi

if g key info "$KEY_ID" >/dev/null 2>&1; then
  echo "garage-init: key already present"
else
  g key import --yes -n "$KEY_NAME" "$KEY_ID" "$KEY_SECRET" >/dev/null
  echo "garage-init: key imported"
fi

if g bucket info "$BUCKET" >/dev/null 2>&1; then
  echo "garage-init: bucket $BUCKET already present"
else
  g bucket create "$BUCKET" >/dev/null
  echo "garage-init: bucket $BUCKET created"
fi
g bucket allow --read --write --owner "$BUCKET" --key "$KEY_ID" >/dev/null
echo "garage-init: key has read/write/owner on $BUCKET"
