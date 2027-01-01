#!/bin/sh
# Create (or re-password) Billy's MongoDB users, so mongod can run with --auth.
#   - MONGO_ROOT_USER / MONGO_ROOT_PASSWORD: root on `admin` (operators, backups)
#   - MONGO_APP_USER  / MONGO_APP_PASSWORD : readWrite + dbAdmin on `billy` only (api/worker)
# Values come from the environment or .env. Use hex passwords (openssl rand -hex 24)
# so the connection string needs no URL-encoding.
#
# Run it BEFORE restarting mongod with --auth (the prod overlay adds --auth):
#   COMPOSE="docker compose -f docker-compose.yml -f docker-compose.prod.yml" \
#     scripts/storage/mongo-enable-auth.sh
# Idempotent: existing users get their password and roles re-applied. Once auth is
# on it logs in as the root user to do so.
set -eu
cd "$(dirname "$0")/../.."
COMPOSE="${COMPOSE:-docker compose}"

env_value() { [ -f .env ] && grep -E "^$1=" .env | tail -n 1 | cut -d= -f2- | tr -d "\"'" || true; }
MONGO_ROOT_USER="${MONGO_ROOT_USER:-$(env_value MONGO_ROOT_USER)}"
MONGO_ROOT_PASSWORD="${MONGO_ROOT_PASSWORD:-$(env_value MONGO_ROOT_PASSWORD)}"
MONGO_APP_USER="${MONGO_APP_USER:-$(env_value MONGO_APP_USER)}"
MONGO_APP_PASSWORD="${MONGO_APP_PASSWORD:-$(env_value MONGO_APP_PASSWORD)}"
for v in MONGO_ROOT_USER MONGO_ROOT_PASSWORD MONGO_APP_USER MONGO_APP_PASSWORD; do
  eval "val=\${$v}"
  [ -n "$val" ] || { echo "mongo-enable-auth: $v is not set (.env)" >&2; exit 1; }
done
export MONGO_ROOT_USER MONGO_ROOT_PASSWORD MONGO_APP_USER MONGO_APP_PASSWORD

# Secrets travel as forwarded env vars (`-e NAME` without a value), never on a
# command line where `ps` would show them.
$COMPOSE exec -T -e MONGO_ROOT_USER -e MONGO_ROOT_PASSWORD -e MONGO_APP_USER -e MONGO_APP_PASSWORD \
  mongodb mongosh --quiet --norc --eval '
const e = process.env;
const admin = db.getSiblingDB("admin");
// Works in three states: auth off (today), auth on with users (re-run), and auth
// on with no user yet (fresh install: the localhost exception allows the first
// createUser, after which we log in as that root user).
const canList = () => { try { admin.runCommand({ usersInfo: 1 }); return true; } catch (err) { return false; } };
const login = () => { try { admin.auth(e.MONGO_ROOT_USER, e.MONGO_ROOT_PASSWORD); return true; } catch (err) { return false; } };
const exists = (d, user) => { try { return !!d.getUser(user); } catch (err) { return false; } };
const upsert = (dbName, user, pwd, roles) => {
  const d = db.getSiblingDB(dbName);
  if (exists(d, user)) { d.updateUser(user, { pwd, roles }); print(`mongo-enable-auth: updated ${user}@${dbName}`); }
  else { d.createUser({ user, pwd, roles }); print(`mongo-enable-auth: created ${user}@${dbName}`); }
};
if (!canList()) login();
upsert("admin", e.MONGO_ROOT_USER, e.MONGO_ROOT_PASSWORD, [{ role: "root", db: "admin" }]);
if (!canList() && !login()) { print("mongo-enable-auth: cannot log in as the root user"); quit(1); }
upsert("billy", e.MONGO_APP_USER, e.MONGO_APP_PASSWORD, [{ role: "readWrite", db: "billy" }, { role: "dbAdmin", db: "billy" }]);
print("mongo-enable-auth: done");
'
