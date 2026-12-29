#!/usr/bin/env bash
# W1 (web speed, measure): Lighthouse on /login, /, /shifts, /offers and /payroll against the live `single` stack, the
# production shape the live e2e uses (packages/rab-e2e-testing/live/run-live.sh): a PRODUCTION build of the web app
# (VITE_API_URL=/rest/v1) served by the real edge Worker code (packages/rab-edge/dev/serve-local.mjs) on
# http://issac.localhost:<port>, forwarding /rest/v1 to the built API (dist/main.js) on a disposable PostgreSQL and Redis.
#
#   E2E_LIVE_WORK=<scratch dir> LIGHTHOUSE_CLI=<.../lighthouse/cli/index.js> LIGHTHOUSE_OUT=<dir> \
#     bash packages/rab-front/perf/lighthouse-live.sh
#
# Needs the same environment as run-live.sh (TEST_DATABASE_URL, TEST_DATABASE_ADMIN_URL, REDIS_URL, APP_SECRET; loopback
# only), the API built, @rab/shared and @rab/ui built, Playwright's Chromium installed and issac.localhost resolving to
# 127.0.0.1. Measurement only (.github/workflows/perf-web-lighthouse.yaml, never a required check). Every process gets the
# same scrubbed environment run-live.sh gives it; the rate limits stay real (perf/lighthouse.mjs paces itself). Prints no
# secret.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
win() { if command -v cygpath > /dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }

: "${E2E_LIVE_WORK:?set E2E_LIVE_WORK to a scratch directory (logs, seeded identities)}"
: "${LIGHTHOUSE_CLI:?set LIGHTHOUSE_CLI to a pinned lighthouse/cli/index.js installed outside the workspace}"
: "${LIGHTHOUSE_OUT:?set LIGHTHOUSE_OUT to the report directory}"
for v in TEST_DATABASE_URL TEST_DATABASE_ADMIN_URL REDIS_URL APP_SECRET; do
  [ -n "${!v:-}" ] || { echo "[lighthouse-live] $v is required"; exit 2; }
done
for v in TEST_DATABASE_URL TEST_DATABASE_ADMIN_URL REDIS_URL; do
  host="$(node -e 'try{process.stdout.write(new URL(process.env[process.argv[1]]).hostname)}catch{process.stdout.write("?")}' "$v")"
  case "$host" in 127.0.0.1|localhost) ;; *) echo "[lighthouse-live] refusing: $v is not a loopback host"; exit 2 ;; esac
done
mkdir -p "$E2E_LIVE_WORK" "$LIGHTHOUSE_OUT"
WORK="$(win "$(cd "$E2E_LIVE_WORK" && pwd)")"
API_PORT="${E2E_SINGLE_API_PORT:-3997}" WEB_PORT="${E2E_SINGLE_WEB_PORT:-5175}"
API="http://127.0.0.1:${API_PORT}" WEB="http://issac.localhost:${WEB_PORT}"
redis_db() { node -e 'const u=new URL(process.env.REDIS_URL);u.pathname="/"+process.argv[1];process.stdout.write(u.toString())' "$1"; }

PIDS=()
cleanup() {
  for pid in "${PIDS[@]:-}"; do
    [ -n "$pid" ] || continue
    if [ -r "/proc/$pid/winpid" ]; then taskkill //F //T //PID "$(cat "/proc/$pid/winpid")" > /dev/null 2>&1 || true; fi
    kill "$pid" > /dev/null 2>&1 || true
  done
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM
for p in "$API_PORT" "$WEB_PORT"; do
  ! curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$p/" || { echo "[lighthouse-live] refusing: 127.0.0.1:$p is already in use"; exit 2; }
done
[ -f "$ROOT/packages/rab-server/dist/main.js" ] || { echo "[lighthouse-live] packages/rab-server/dist/main.js is missing: build the server first"; exit 2; }

echo "[lighthouse-live] seeding synthetic organisations"
(cd "$ROOT" && NODE_ENV=test REDIS_URL="$(redis_db 3)" E2E_LIVE_OUT="$WORK" PG_DATABASE_URL='' DATABASE_URL='' DATABASE_URL_UNPOOLED='' \
  node node_modules/ts-node/dist/bin.js --transpile-only -P packages/rab-server/tsconfig.spec.json packages/rab-e2e-testing/live/seed-live-e2e.ts) \
  > "$WORK/seed.log" 2>&1 || { echo "[lighthouse-live] seed failed"; tail -40 "$WORK/seed.log"; exit 1; }
# shellcheck disable=SC1091
source "$WORK/live.env"
if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::add-mask::${E2E_SEED_PASSWORD}"; echo "::add-mask::${E2E_MANAGER_PASSWORD}"; fi

edge_secret="$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))')"
if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::add-mask::${edge_secret}"; fi

echo "[lighthouse-live] building the web app (production mode, VITE_API_URL=/rest/v1)"
(cd "$ROOT/packages/rab-front" && exec env -u PG_DATABASE_URL -u DATABASE_URL -u DATABASE_URL_UNPOOLED -u TEST_DATABASE_URL -u TEST_DATABASE_ADMIN_URL -u TEST_DATABASE_URL_UNPOOLED -u TEST_DATABASE_CREWFLOW_URL -u CREWFLOW_BOOTSTRAP_PASSWORD -u CREWFLOW_APP_BOOTSTRAP_PASSWORD -u MIGRATION_SECURITY_ADMIN_URL -u APP_SECRET -u VITE_API_PROXY_TARGET \
  VITE_API_URL=/rest/v1 node "$(win "$ROOT")/node_modules/vite/bin/vite.js" build --mode production --outDir "$WORK/web" --emptyOutDir) > "$WORK/web-build.log" 2>&1 \
  || { echo "[lighthouse-live] the production web build failed"; tail -40 "$WORK/web-build.log"; exit 1; }

echo "[lighthouse-live] starting the API :$API_PORT and the edge Worker :$WEB_PORT"
mkdir -p "$WORK/storage"
(cd "$WORK" && exec env -u DATABASE_URL -u DATABASE_DIRECT_URL -u DATABASE_URL_UNPOOLED -u TEST_DATABASE_ADMIN_URL -u TEST_DATABASE_URL_UNPOOLED -u TEST_DATABASE_URL -u TEST_DATABASE_CREWFLOW_URL -u CREWFLOW_BOOTSTRAP_PASSWORD -u CREWFLOW_APP_BOOTSTRAP_PASSWORD -u MIGRATION_SECURITY_ADMIN_URL -u DB_TARGET -u ALLOW_PRODUCTION_DB_COMMANDS \
  NODE_ENV=development RAB_RUNTIME_ENV=development \
  PG_DATABASE_URL="$TEST_DATABASE_URL" REDIS_URL="$(redis_db 4)" APP_SECRET="$APP_SECRET" PORT="$API_PORT" \
  APP_URL="$WEB" ACCOUNTS_URL="$WEB" CORS_ORIGINS="$WEB" \
  EMAIL_DRIVER=LOGGER STORAGE_DRIVER=LOCAL STORAGE_LOCAL_ROOT="$WORK/storage" SENTRY_DSN= \
  CREWFLOW_EDGE_PROXY_SECRET="$edge_secret" \
  node "$(win "$ROOT")/packages/rab-server/dist/main.js") > "$WORK/api.log" 2>&1 &
PIDS+=($!)
(cd "$ROOT" && exec env -i PATH="$PATH" ${SYSTEMROOT:+SYSTEMROOT="$SYSTEMROOT"} PROXY_SECRET="$edge_secret" \
  node "$(win "$ROOT")/packages/rab-edge/dev/serve-local.mjs" --port "$WEB_PORT" --assets "$WORK/web" --api "$API") > "$WORK/web.log" 2>&1 &
PIDS+=($!)
wait_for() { # url log
  for _ in $(seq 1 300); do curl -sf -o /dev/null --max-time 2 "$1" && return 0; sleep 1; done
  echo "[lighthouse-live] $2 did not start"; tail -60 "$WORK/$2.log"; exit 1
}
wait_for "$API/healthz" api
wait_for "http://127.0.0.1:${WEB_PORT}/" web

# The Lighthouse process gets the seeded synthetic sign-in only: no database URL, bootstrap password or app secret.
(cd "$ROOT/packages/rab-front" && exec env -u PG_DATABASE_URL -u DATABASE_URL -u DATABASE_URL_UNPOOLED -u TEST_DATABASE_URL -u TEST_DATABASE_ADMIN_URL -u TEST_DATABASE_URL_UNPOOLED -u TEST_DATABASE_CREWFLOW_URL -u CREWFLOW_BOOTSTRAP_PASSWORD -u CREWFLOW_APP_BOOTSTRAP_PASSWORD -u MIGRATION_SECURITY_ADMIN_URL -u APP_SECRET -u E2E_MANAGER_PASSWORD \
  node perf/lighthouse.mjs --base "$WEB" --sign-in --out "$LIGHTHOUSE_OUT" --lighthouse "$LIGHTHOUSE_CLI" ${LIGHTHOUSE_RUNS:+--runs "$LIGHTHOUSE_RUNS"})
