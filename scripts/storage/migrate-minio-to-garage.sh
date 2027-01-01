#!/bin/sh
# One-off: copy every object of the old MinIO store (./data/minio) into Garage,
# then prove the copy is complete (same keys, sizes and MD5 ETags).
#
# ./data/minio is never written to: a temporary MinIO runs on a COPY of it, so the
# original stays a ready rollback. Garage must be running and provisioned first
# (scripts/storage/garage-init.sh). Old root credentials are read from .env
# (MINIO_ROOT_USER / MINIO_ROOT_PASSWORD), the Garage key from MINIO_ACCESS_KEY /
# MINIO_SECRET_KEY.
#
#   COMPOSE="docker compose -f docker-compose.yml -f docker-compose.prod.yml" \
#     scripts/storage/migrate-minio-to-garage.sh
set -eu
cd "$(dirname "$0")/../.."
COMPOSE="${COMPOSE:-docker compose}"
BUCKET="${BUCKET:-billy-files}"
# The MinIO server image the stack ran before Garage: the copy already cached on
# the host (Docker Hub no longer serves minio/minio), else the last community
# release from quay.io.
if [ -z "${LEGACY_IMAGE:-}" ]; then
  if docker image inspect minio/minio >/dev/null 2>&1; then LEGACY_IMAGE=minio/minio
  else LEGACY_IMAGE=quay.io/minio/minio:RELEASE.2025-09-07T16-13-09Z; fi
fi
NETWORK="${NETWORK:-billy_internal}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/billy-minio-migrate.XXXXXX")"
NAME="billy-minio-legacy"

env_value() { [ -f .env ] && grep -E "^$1=" .env | tail -n 1 | cut -d= -f2- | tr -d "\"'" || true; }
OLD_USER="${MINIO_ROOT_USER:-$(env_value MINIO_ROOT_USER)}"
OLD_PASS="${MINIO_ROOT_PASSWORD:-$(env_value MINIO_ROOT_PASSWORD)}"
OLD_USER="${OLD_USER:-billy-admin}"; OLD_PASS="${OLD_PASS:-change-me-in-env}"
NEW_KEY="${MINIO_ACCESS_KEY:-$(env_value MINIO_ACCESS_KEY)}"
NEW_SECRET="${MINIO_SECRET_KEY:-$(env_value MINIO_SECRET_KEY)}"
NEW_KEY="${NEW_KEY:-GK000000000000000000000001}"
NEW_SECRET="${NEW_SECRET:-0000000000000000000000000000000000000000000000000000000000000001}"
export OLD_USER OLD_PASS NEW_KEY NEW_SECRET

cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT INT TERM

[ -d data/minio ] || { echo "migrate: ./data/minio not found — nothing to migrate" >&2; exit 1; }
cp -a data/minio "$WORK/minio"

# The password is forwarded from the environment, never put on a command line.
MINIO_ROOT_PASSWORD="$OLD_PASS"; export MINIO_ROOT_PASSWORD
docker run -d --name "$NAME" --network "$NETWORK" \
  -e MINIO_ROOT_USER="$OLD_USER" -e MINIO_ROOT_PASSWORD \
  -v "$WORK/minio:/data" "$LEGACY_IMAGE" server /data >/dev/null

i=0
until docker exec "$NAME" mc ready local >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -ge 30 ] && { echo "migrate: legacy MinIO did not start" >&2; exit 1; }
  sleep 2
done

docker exec -e OLD_USER -e OLD_PASS -e NEW_KEY -e NEW_SECRET "$NAME" sh -c '
  mc alias set old http://localhost:9000 "$OLD_USER" "$OLD_PASS" >/dev/null &&
  mc alias set new http://garage:3900 "$NEW_KEY" "$NEW_SECRET" --api S3v4 --path on >/dev/null' \
  || { echo "migrate: could not log in to one of the stores" >&2; exit 1; }

docker exec "$NAME" mc mirror --overwrite "old/$BUCKET" "new/$BUCKET"
docker exec "$NAME" mc ls --recursive --json "old/$BUCKET" > "$WORK/old.json"
docker exec "$NAME" mc ls --recursive --json "new/$BUCKET" > "$WORK/new.json"

python3 - "$WORK/old.json" "$WORK/new.json" <<'PY'
import json, sys
def load(path):
    out = {}
    for line in open(path):
        line = line.strip()
        if not line:
            continue
        r = json.loads(line)
        if r.get("type") == "file":
            out[r["key"]] = (r["size"], r.get("etag", "").strip('"'))
    return out
old, new = load(sys.argv[1]), load(sys.argv[2])
missing = sorted(set(old) - set(new))
def same(a, b):
    # A multipart ETag ("…-N") is not an MD5: compare sizes only for those.
    if "-" in a[1] or "-" in b[1]:
        return a[0] == b[0]
    return a == b
differ = sorted(k for k in old if k in new and not same(old[k], new[k]))
print(f"migrate: MinIO objects {len(old)}, Garage objects {len(new)}, missing {len(missing)}, different {len(differ)}")
for k in missing + differ:
    print("  !", k, old.get(k), new.get(k))
sys.exit(1 if missing or differ else 0)
PY
echo "migrate: every object copied and verified (key, size, MD5)"
