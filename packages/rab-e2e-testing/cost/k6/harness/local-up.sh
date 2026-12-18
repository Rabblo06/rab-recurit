#!/usr/bin/env bash
# local-up.sh: a disposable PostgreSQL + Redis for a LOCAL k6 harness run (k6/README.md "Local run"). Two containers,
# loopback ports only, memory-capped; nothing else on the machine is touched.
#
#   bash packages/rab-e2e-testing/cost/k6/harness/local-up.sh        then   source "<secrets dir>/harness.env"
#
#   HARNESS_CONTAINER_PREFIX  container names <prefix>-pg / <prefix>-redis / <prefix>-k6 (default crewflow-k6)
#   HARNESS_SECRETS_DIR       where the random per-run passwords go: OUTSIDE every checkout (default <tmp>/<prefix>)
#   HARNESS_PG_PORT / HARNESS_REDIS_PORT   loopback ports (default 25480 / 26480)
#   HARNESS_PG_MEMORY / HARNESS_REDIS_MEMORY   container limits (default 320m / 64m); with smaller limits also lower
#   HARNESS_PG_SHARED_BUFFERS (default 64MB) and HARNESS_REDIS_MAXMEMORY (default 48mb)
#   HARNESS_PG_MAJOR          15 | 16 | 17 | 18 (default 16): the digest-pinned image from .github/ci-images/postgres-<major>
#
# The cluster is started with crewflow.disposable_cluster=on (the marker harness/guard.mjs requires before any run) and
# pg_stat_statements preloaded with track = all. Remove both containers with local-down.sh (by exact name).
set -euo pipefail
# Git Bash on Windows would rewrite the "^/name$" filters and the in-container paths below as host paths.
export MSYS_NO_PATHCONV=1
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../../../.." && pwd)"
prefix="${HARNESS_CONTAINER_PREFIX:-crewflow-k6}"
[[ "$prefix" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "local-up: bad HARNESS_CONTAINER_PREFIX" >&2; exit 1; }
major="${HARNESS_PG_MAJOR:-16}"
[[ "$major" =~ ^1[5-8]$ ]] || { echo "local-up: HARNESS_PG_MAJOR must be 15-18" >&2; exit 1; }
pg_port="${HARNESS_PG_PORT:-25480}"
redis_port="${HARNESS_REDIS_PORT:-26480}"
pg_image="$(bash "$repo/.github/ci-images/ref.sh" "postgres-$major")"
redis_image="$(bash "$repo/.github/ci-images/ref.sh" redis)"
secrets="${HARNESS_SECRETS_DIR:-$(node -p "require('path').join(require('os').tmpdir(), '$prefix')")}"
# Never inside a checkout: the directory holds passwords.
node -e '
const p = require("path"); const s = p.resolve(process.argv[1]);
for (const root of [process.argv[2], process.env.COST_MAIN_CHECKOUT || "C:/Rab-recruit"]) {
  const r = p.relative(p.resolve(root), s);
  if (!r.startsWith("..") && !p.isAbsolute(r)) { console.error("local-up: HARNESS_SECRETS_DIR must be outside every checkout"); process.exit(1); }
}' "$secrets" "$repo"
mkdir -p "$secrets"
chmod 700 "$secrets" 2>/dev/null || true

for n in "$prefix-pg" "$prefix-redis"; do
  if [ -n "$(docker ps -a --filter "name=^/${n}\$" --format '{{.Names}}')" ]; then
    echo "local-up: container $n already exists; run local-down.sh first" >&2
    exit 1
  fi
done

rand() { node -e 'process.stdout.write(require("crypto").randomBytes(48).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, 40))'; }
su_pw="$(rand)"
owner_pw="$(rand)"
app_secret="$(rand)$(rand)"
umask 077
printf '%s' "$su_pw" > "$secrets/su-pw"
winpath() { if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s' "$1"; fi; }

docker run -d --name "$prefix-pg" --memory "${HARNESS_PG_MEMORY:-320m}" --shm-size 128m \
  -p "127.0.0.1:${pg_port}:5432" \
  -e POSTGRES_USER=harness_su -e POSTGRES_DB=postgres -e POSTGRES_PASSWORD_FILE=/run/harness/su-pw \
  -v "$(winpath "$secrets/su-pw"):/run/harness/su-pw:ro" \
  "$pg_image" postgres \
  -c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.track=all -c pg_stat_statements.max=10000 \
  -c crewflow.disposable_cluster=on -c max_locks_per_transaction=2048 -c max_connections=120 -c shared_buffers="${HARNESS_PG_SHARED_BUFFERS:-64MB}" >/dev/null
docker run -d --name "$prefix-redis" --memory "${HARNESS_REDIS_MEMORY:-64m}" -p "127.0.0.1:${redis_port}:6379" \
  "$redis_image" redis-server --save '' --appendonly no --maxmemory "${HARNESS_REDIS_MAXMEMORY:-48mb}" --maxmemory-policy noeviction >/dev/null

for i in $(seq 1 60); do
  if docker exec "$prefix-pg" pg_isready -U harness_su -d postgres -h 127.0.0.1 >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$prefix-pg" pg_isready -U harness_su -d postgres -h 127.0.0.1 >/dev/null

cat > "$secrets/harness.env" <<ENV
export HARNESS_CONTAINER_PREFIX='$prefix'
export HARNESS_PG_CONTAINER='$prefix-pg'
export HARNESS_ADMIN_URL='postgres://harness_su:${su_pw}@127.0.0.1:${pg_port}/postgres'
export HARNESS_REDIS_URL='redis://127.0.0.1:${redis_port}'
export CREWFLOW_OWNER_BOOTSTRAP_PASSWORD='${owner_pw}'
export APP_SECRET='${app_secret}'
ENV
echo "local-up: $prefix-pg (127.0.0.1:$pg_port) and $prefix-redis (127.0.0.1:$redis_port) are up."
echo "local-up: source \"$secrets/harness.env\" (passwords: never commit or paste it), then run harness/run.mjs."
