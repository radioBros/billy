#!/usr/bin/env bash
# Daily incremental backup of Billy's MongoDB with restic.
#
# Every run streams a fresh `mongodump --archive` straight into restic. restic
# splits it into content-defined chunks and stores only the chunks it has not
# seen before, so each daily snapshot is a full, restorable dump while the
# repository only grows by what changed. Snapshots are encrypted (AES-256) with
# the password in RESTIC_PASSWORD_FILE. Only the database is backed up; stored
# files (Garage) are not (use backup.sh for a full backup).
#
# Env (the Mongo login is read from ./.env):
#   RESTIC_REPOSITORY      repository path or URL   (default: ./data/db-backups)
#   RESTIC_PASSWORD_FILE   repository password file (required; keep a copy off the host)
#   MONGO_ROOT_USER / MONGO_ROOT_PASSWORD   MongoDB root login (admin db)
#   COMPOSE                compose command (default: prod, both compose files)
#   KEEP_DAILY / KEEP_WEEKLY / KEEP_MONTHLY   retention (default 14 / 8 / 12)
#
# Run daily from a systemd timer or cron as a user that can run docker (README,
# "Database backups"). The first run creates the repository.
#
# Restore (replaces the billy database; take a fresh backup first):
#   restic -r "$RESTIC_REPOSITORY" snapshots --tag billy-db
#   restic -r "$RESTIC_REPOSITORY" dump <snapshot-id|latest> billy-mongo.archive \
#     | $COMPOSE exec -T -e U -e P mongodb sh -c \
#       'mongorestore -u "$U" -p "$P" --authenticationDatabase admin --archive --drop'
set -euo pipefail
cd "$(dirname "$0")/../.."

COMPOSE="${COMPOSE:-docker compose -f docker-compose.yml -f docker-compose.prod.yml}"
export RESTIC_REPOSITORY="${RESTIC_REPOSITORY:-$PWD/data/db-backups}"
: "${RESTIC_PASSWORD_FILE:?set RESTIC_PASSWORD_FILE (restic repository password file)}"
export RESTIC_PASSWORD_FILE
KEEP_DAILY="${KEEP_DAILY:-14}"
KEEP_WEEKLY="${KEEP_WEEKLY:-8}"
KEEP_MONTHLY="${KEEP_MONTHLY:-12}"

env_value() { [ -f .env ] && grep -E "^$1=" .env | tail -n 1 | cut -d= -f2- | tr -d "\"'" || true; }
# Forwarded to the container as env vars (`-e U -e P`), never put on a command line.
U="${MONGO_ROOT_USER:-$(env_value MONGO_ROOT_USER)}"
P="${MONGO_ROOT_PASSWORD:-$(env_value MONGO_ROOT_PASSWORD)}"
[ -n "$U" ] && [ -n "$P" ] || { echo "db-backup: MONGO_ROOT_USER / MONGO_ROOT_PASSWORD not set" >&2; exit 1; }
export U P

command -v restic >/dev/null || { echo "db-backup: restic is not installed" >&2; exit 1; }
if ! restic cat config >/dev/null 2>&1; then
  echo "db-backup: creating repository $RESTIC_REPOSITORY"
  restic init
fi

# --stdin-from-command: restic runs the dump itself and discards the snapshot
# when the command exits non-zero, so a failed dump never looks like a backup.
# shellcheck disable=SC2086 # COMPOSE is a command with arguments
restic backup --quiet --tag billy-db --host billy \
  --stdin-from-command --stdin-filename billy-mongo.archive -- \
  $COMPOSE exec -T -e U -e P mongodb \
  sh -c 'mongodump -u "$U" -p "$P" --authenticationDatabase admin --archive --quiet'

restic forget --quiet --tag billy-db --host billy \
  --keep-daily "$KEEP_DAILY" --keep-weekly "$KEEP_WEEKLY" --keep-monthly "$KEEP_MONTHLY" --prune
restic check --quiet

latest=$(restic snapshots --tag billy-db --host billy --latest 1 --json | tr -d '\n')
echo "db-backup: ok $(date -u +%FT%TZ) latest=${latest:0:160}"
