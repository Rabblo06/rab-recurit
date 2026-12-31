#!/usr/bin/env bash
# Live-backend web E2E: the specs in playwright.live.config.ts against a REAL API, PostgreSQL and Redis — disposable ones only.
#
#   E2E_LIVE_WORK=<scratch dir> bash packages/rab-e2e-testing/live/run-live.sh [spec name ...]
#
# Needs in the environment (CI: .github/actions/disposable-postgres + the M2 harness fresh install +
# migration-security-test-env.cjs; locally: the same harness on crewflow-test-db 127.0.0.1:15436):
#   TEST_DATABASE_URL           crewflow_app (restricted runtime role, NOBYPASSRLS) — the ONLY URL the API processes get
#   TEST_DATABASE_ADMIN_URL     the disposable cluster's bootstrap superuser — the seed's fixture connection only (X3.5-S7:
#                               its deprecated name TEST_DATABASE_URL_UNPOOLED is still accepted; two different values are refused)
#   REDIS_URL                   a disposable Redis (CI: a service container; locally crewflow-test-redis 127.0.0.1:16391)
#   APP_SECRET                  random per run
#   E2E_DB_CONTAINER / E2E_DB_USER / E2E_DB_NAME  where devices-sessions-live reads session counts (docker exec psql, read-only)
# and the API built (`npx nx build rab-server`; the API runs from dist, exactly as deployed) plus @rab/shared and @rab/ui built.
#
# Two stacks, one after the other, because the specs pin two pairs of origins (overridable for local runs, CI uses the defaults):
#   console  API :3000 (E2E_API_PORT)    + Vite :5173 (E2E_WEB_PORT)    — smoke, qa_shift_workflow, table-toolbar-*, session-race, cookie-race, performance-baseline
#   qa       API :3999 (E2E_QA_API_PORT) + Vite :5174 (E2E_QA_WEB_PORT) — devices-sessions-live, ui-corrections-live
#   single   API :3997 (E2E_SINGLE_API_PORT) + the web app on http://issac.localhost:5175 (E2E_SINGLE_WEB_PORT) — one-address-session
#            (BUG-001), run once per browser project (single-chromium, single-firefox, single-webkit,
#            single-firefox-third-party-cookies-blocked). E2E_SINGLE_TOPOLOGY=edge (default), the production shape: the
#            web app is a PRODUCTION build (VITE_API_URL=/rest/v1) served by the real edge Worker code
#            (packages/rab-edge/src/worker.mjs, through its local adapter dev/serve-local.mjs), which forwards /rest/v1 to
#            the API with X-Forwarded-Host and a per-run CREWFLOW_EDGE_PROXY_SECRET the API is started with.
#            cross-site: Vite in dev mode calling http://localhost:<api port>/rest/v1, a different site (main's shape;
#            reproduces the bug). The browser must resolve issac.localhost to 127.0.0.1 (CI adds it to /etc/hosts;
#            Chromium and Firefox do it themselves).
# Each stack uses its own Redis logical database, so no two share rate-limit buckets.
#
# Rate limits are REAL (login/refresh 5 per minute per IP, the per-(email, IP) login limiter) and are never relaxed here.
# Every spec paces its own calls; before each spec file the runner waits out the throttle window (E2E_LIVE_COOLDOWN_SECONDS,
# default 65) so the previous file's calls never count against the next file's budget. The FIRST spec on a freshly started
# stack waits E2E_LIVE_FIRST_COOLDOWN_SECONDS (default 0; CI audit S4): nothing has called that stack's API yet (the seed
# runs before the API starts and uses its own Redis logical database, and live/warm-up.mjs answers every API request
# in the browser), and each stack's throttle counters live in its own Redis logical database. A local re-run against a
# Redis that a run used less than a minute ago should set E2E_LIVE_FIRST_COOLDOWN_SECONDS=65.
#
# E2E_LIVE_RAN_FILE (optional): appends `project<TAB>spec<TAB>pass|fail` per spec run (CI: e2e-web-live.yaml, so the
# web-live-shards job can prove the shards together ran the whole unsharded set once; live/live-shard.mjs).
#
# Exits non-zero when any spec fails or any piece of the stack does not start. Prints no secret.
set -uo pipefail
# The whole script is one function, parsed before it runs: editing this file during a run cannot change that run.
main() {

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
E2E_DIR="$(cd "$HERE/.." && pwd)"
ROOT="$(cd "$E2E_DIR/../.." && pwd)"
win() { if command -v cygpath > /dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }

: "${E2E_LIVE_WORK:?set E2E_LIVE_WORK to a scratch directory (logs, seeded identities)}"
# X3.5-S7 release 1: the admin URL comes from TEST_DATABASE_ADMIN_URL or its deprecated name TEST_DATABASE_URL_UNPOOLED, never two values.
if [ -n "${TEST_DATABASE_ADMIN_URL:-}" ] && [ -n "${TEST_DATABASE_URL_UNPOOLED:-}" ] && [ "$TEST_DATABASE_ADMIN_URL" != "$TEST_DATABASE_URL_UNPOOLED" ]; then
  echo "[e2e-live] refusing: TEST_DATABASE_ADMIN_URL and its deprecated name TEST_DATABASE_URL_UNPOOLED are set to different values"; exit 2
fi
if [ -z "${TEST_DATABASE_ADMIN_URL:-}" ] && [ -n "${TEST_DATABASE_URL_UNPOOLED:-}" ]; then
  echo "[e2e-live] TEST_DATABASE_URL_UNPOOLED is deprecated: rename it to TEST_DATABASE_ADMIN_URL (same value)"
  export TEST_DATABASE_ADMIN_URL="$TEST_DATABASE_URL_UNPOOLED"
fi
for v in TEST_DATABASE_URL TEST_DATABASE_ADMIN_URL REDIS_URL APP_SECRET; do
  [ -n "${!v:-}" ] || { echo "[e2e-live] $v is required"; exit 2; }
done
mkdir -p "$E2E_LIVE_WORK"
WORK="$(win "$(cd "$E2E_LIVE_WORK" && pwd)")"

export E2E_API_PORT="${E2E_API_PORT:-3000}" E2E_WEB_PORT="${E2E_WEB_PORT:-5173}"
export E2E_QA_API_PORT="${E2E_QA_API_PORT:-3999}" E2E_QA_WEB_PORT="${E2E_QA_WEB_PORT:-5174}"
export E2E_API_ORIGIN="http://127.0.0.1:${E2E_API_PORT}" E2E_WEB_ORIGIN="http://127.0.0.1:${E2E_WEB_PORT}"
export E2E_QA_API_ORIGIN="http://127.0.0.1:${E2E_QA_API_PORT}" E2E_QA_WEB_ORIGIN="http://127.0.0.1:${E2E_QA_WEB_PORT}"
export E2E_SINGLE_API_PORT="${E2E_SINGLE_API_PORT:-3997}" E2E_SINGLE_WEB_PORT="${E2E_SINGLE_WEB_PORT:-5175}"
export E2E_SINGLE_TOPOLOGY="${E2E_SINGLE_TOPOLOGY:-edge}"
export E2E_SINGLE_API_ORIGIN="http://127.0.0.1:${E2E_SINGLE_API_PORT}" E2E_SINGLE_WEB_ORIGIN="http://issac.localhost:${E2E_SINGLE_WEB_PORT}"
case "$E2E_SINGLE_TOPOLOGY" in edge|cross-site) ;; *) echo "[e2e-live] E2E_SINGLE_TOPOLOGY must be edge or cross-site"; exit 2 ;; esac
COOLDOWN="${E2E_LIVE_COOLDOWN_SECONDS:-65}"
FIRST_COOLDOWN="${E2E_LIVE_FIRST_COOLDOWN_SECONDS:-0}"

# Loopback databases and Redis only: never a remote host.
for v in TEST_DATABASE_URL TEST_DATABASE_ADMIN_URL REDIS_URL; do
  host="$(node -e 'try{process.stdout.write(new URL(process.env[process.argv[1]]).hostname)}catch{process.stdout.write("?")}' "$v")"
  case "$host" in 127.0.0.1|localhost) ;; *) echo "[e2e-live] refusing: $v is not a loopback host"; exit 2 ;; esac
done
# Logical databases E2E_LIVE_REDIS_DB_OFFSET+1..+3 (offset default 0: CI's own service container; locally pick a free range).
redis_db() { node -e 'const u=new URL(process.env.REDIS_URL);u.pathname="/"+(Number(process.env.E2E_LIVE_REDIS_DB_OFFSET||0)+Number(process.argv[1]));process.stdout.write(u.toString())' "$1"; }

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

port_free() { ! curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$1/"; }
for p in "$E2E_API_PORT" "$E2E_WEB_PORT" "$E2E_QA_API_PORT" "$E2E_QA_WEB_PORT" "$E2E_SINGLE_API_PORT" "$E2E_SINGLE_WEB_PORT"; do
  port_free "$p" || { echo "[e2e-live] refusing: 127.0.0.1:$p is already in use (never reuse another stack)"; exit 2; }
done
[ -f "$ROOT/packages/rab-server/dist/main.js" ] || { echo "[e2e-live] packages/rab-server/dist/main.js is missing: build the server first"; exit 2; }

if [ "${E2E_LIVE_REUSE_SEED:-}" = 1 ] && [ -f "$WORK/live.env" ]; then
  echo "[e2e-live] reusing the seed already in $WORK (local re-runs only)"
else
  echo "[e2e-live] seeding synthetic organisations"
  (cd "$ROOT" && NODE_ENV=test REDIS_URL="$(redis_db 3)" E2E_LIVE_OUT="$WORK" PG_DATABASE_URL='' DATABASE_URL='' DATABASE_URL_UNPOOLED='' \
    node node_modules/ts-node/dist/bin.js --transpile-only -P packages/rab-server/tsconfig.spec.json packages/rab-e2e-testing/live/seed-live-e2e.ts) \
    > "$WORK/seed.log" 2>&1 || { echo "[e2e-live] seed failed"; tail -40 "$WORK/seed.log"; exit 1; }
  grep '\[e2e-live-seed\]' "$WORK/seed.log"
fi
# shellcheck disable=SC1091
source "$WORK/live.env"
if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::add-mask::${E2E_SEED_PASSWORD}"; echo "::add-mask::${E2E_MANAGER_PASSWORD}"; fi
export QA_UI="$WORK/qa-ui.json" QA_IDENTITIES="$WORK/qa-identities.json"

# The API from the BUILT server (dist/main.js), validated at boot like any deployment: development runtime on a loopback
# database, connected as crewflow_app only through PG_DATABASE_URL (Phase B; no deprecated names, no
# DATABASE_URL_UNPOOLED and no DB_TARGET: main.js refuses to start if a privileged URL or command authority is present), email to the log driver, local file storage in the scratch dir. cwd = the scratch dir, so no .env is read.
start_api() { # name port web_origin redis_db [edge_proxy_secret]
  local name="$1" port="$2" web="$3" db="$4"
  mkdir -p "$WORK/$name-storage"
  (cd "$WORK" && exec env -u DATABASE_URL -u DATABASE_DIRECT_URL -u DATABASE_URL_UNPOOLED -u TEST_DATABASE_ADMIN_URL -u TEST_DATABASE_URL_UNPOOLED -u TEST_DATABASE_URL -u TEST_DATABASE_CREWFLOW_URL -u CREWFLOW_BOOTSTRAP_PASSWORD -u CREWFLOW_APP_BOOTSTRAP_PASSWORD -u MIGRATION_SECURITY_ADMIN_URL -u DB_TARGET -u ALLOW_PRODUCTION_DB_COMMANDS \
    NODE_ENV=development RAB_RUNTIME_ENV=development \
    PG_DATABASE_URL="$TEST_DATABASE_URL" REDIS_URL="$(redis_db "$db")" APP_SECRET="$APP_SECRET" PORT="$port" \
    APP_URL="$web" ACCOUNTS_URL="$web" CORS_ORIGINS="$web,${web/127.0.0.1/localhost}" \
    EMAIL_DRIVER=LOGGER STORAGE_DRIVER=LOCAL STORAGE_LOCAL_ROOT="$WORK/$name-storage" SENTRY_DSN= \
    CREWFLOW_EDGE_PROXY_SECRET="${5:-}" \
    node "$(win "$ROOT")/packages/rab-server/dist/main.js") > "$WORK/api-$name.log" 2>&1 &
  PIDS+=($!)
}
start_web() { # name port api_url [proxy_target]
  # Vite gets no database URL, bootstrap password or app secret either: only the public API URL it builds into the page
  # (and, for the one-address stack, the API it proxies /rest to, keeping the browser's Host: vite.config.ts).
  (cd "$ROOT/packages/rab-front" && exec env -u PG_DATABASE_URL -u DATABASE_URL -u DATABASE_URL_UNPOOLED -u TEST_DATABASE_URL -u TEST_DATABASE_ADMIN_URL -u TEST_DATABASE_URL_UNPOOLED -u TEST_DATABASE_CREWFLOW_URL     -u CREWFLOW_BOOTSTRAP_PASSWORD -u CREWFLOW_APP_BOOTSTRAP_PASSWORD -u MIGRATION_SECURITY_ADMIN_URL -u APP_SECRET     VITE_API_URL="$3" VITE_API_PROXY_TARGET="${4:-}" node "$(win "$ROOT")/node_modules/vite/bin/vite.js" --port "$2" --strictPort --host 127.0.0.1) > "$WORK/web-$1.log" 2>&1 &
  PIDS+=($!)
}
# BUG-001 edge topology: a production build of the web app (VITE_API_URL=/rest/v1; vite.config.ts refuses anything else)
# served by the real edge Worker handler through its local adapter, which forwards /rest/v1 to the API. The adapter gets
# the per-run secret through its environment only (PROXY_SECRET), never on its command line.
build_edge_web() { # out_dir
  (cd "$ROOT/packages/rab-front" && exec env -u PG_DATABASE_URL -u DATABASE_URL -u DATABASE_URL_UNPOOLED -u TEST_DATABASE_URL -u TEST_DATABASE_ADMIN_URL -u TEST_DATABASE_URL_UNPOOLED -u TEST_DATABASE_CREWFLOW_URL -u CREWFLOW_BOOTSTRAP_PASSWORD -u CREWFLOW_APP_BOOTSTRAP_PASSWORD -u MIGRATION_SECURITY_ADMIN_URL -u APP_SECRET -u VITE_API_PROXY_TARGET \
    VITE_API_URL=/rest/v1 node "$(win "$ROOT")/node_modules/vite/bin/vite.js" build --mode production --outDir "$1" --emptyOutDir) > "$WORK/web-build-single.log" 2>&1 \
    || { echo "[e2e-live] the production web build failed"; tail -40 "$WORK/web-build-single.log"; exit 1; }
}
start_edge() { # name port assets_dir api_origin secret
  (cd "$ROOT" && exec env -i PATH="$PATH" ${SYSTEMROOT:+SYSTEMROOT="$SYSTEMROOT"} PROXY_SECRET="$5" \
    node "$(win "$ROOT")/packages/rab-edge/dev/serve-local.mjs" --port "$2" --assets "$3" --api "$4") > "$WORK/web-$1.log" 2>&1 &
  PIDS+=($!)
}
wait_for() { # url name
  for _ in $(seq 1 300); do curl -sf -o /dev/null --max-time 2 "$1" && return 0; sleep 1; done
  echo "[e2e-live] $2 did not start"; tail -60 "$WORK/$2.log"; exit 1
}

stop_stack() {
  cleanup
  PIDS=()
  for p in "$@"; do for _ in $(seq 1 30); do port_free "$p" && break; sleep 1; done; done
}
run_spec() { # spec cooldown_seconds [project]
  if [ "$2" -gt 0 ]; then
    echo "[e2e-live] waiting ${2}s for the auth throttle window before $1"
    sleep "$2"
  else
    echo "[e2e-live] no cooldown before $1: first spec on a freshly started stack, whose API nothing has called yet"
  fi
  echo "[e2e-live] ---- $1"
  # The Playwright process gets no database URL, bootstrap password or app secret. One spec does read the database:
  # devices-sessions-live counts a QA user's usable sessions with `docker exec <E2E_DB_CONTAINER> psql -U <E2E_DB_USER>`,
  # i.e. through the disposable container's local socket as that cluster's bootstrap SUPERUSER (CI: ci_bootstrap on the
  # throwaway disposable-postgres; locally: rab on crewflow-test-db), because the count must see past RLS. The query is
  # one SELECT inside BEGIN READ ONLY ... ROLLBACK and nothing else uses that access. --workers=1.
  (cd "$E2E_DIR" && unset TEST_DATABASE_URL TEST_DATABASE_ADMIN_URL TEST_DATABASE_URL_UNPOOLED TEST_DATABASE_CREWFLOW_URL CREWFLOW_BOOTSTRAP_PASSWORD CREWFLOW_APP_BOOTSTRAP_PASSWORD MIGRATION_SECURITY_ADMIN_URL APP_SECRET     && E2E_LIVE_HTML_REPORT="$ROOT/test-results/e2e-live/report/$1${3:+-$3}" E2E_LIVE_OUTPUT_DIR="$ROOT/test-results/e2e-live/results/$1${3:+-$3}"     node "$ROOT/node_modules/@playwright/test/cli.js" test -c playwright.live.config.ts --workers=1 ${3:+--project="$3"} "web/$1.spec.ts")
}

# performance-baseline is a measurement, gated off for ordinary local runs; the live job runs it (and keeps its JSON).
export RUN_PERF_BASELINE=true
# The spec lists come from live/live-specs.json, the same file playwright.live.config.ts (and so the coverage check) reads.
live_specs() { node -e 'process.stdout.write(require(process.argv[1])[process.argv[2]].join(" "))' "$(win "$HERE")/live-specs.json" "$1"; }
read -r -a CONSOLE_SPECS <<< "$(live_specs console)"
read -r -a QA_SPECS <<< "$(live_specs qa)"
read -r -a SINGLE_SPECS <<< "$(live_specs single)"
[ "${#CONSOLE_SPECS[@]}" -gt 0 ] && [ "${#QA_SPECS[@]}" -gt 0 ] && [ "${#SINGLE_SPECS[@]}" -gt 0 ] || { echo "[e2e-live] could not read live/live-specs.json"; exit 2; }
# BUG-001: the single stack runs its specs once per browser project (one invocation each, so the auth pacing restarts with
# the throttle window). Which projects: live/live-specs.json "singleProjects"[E2E_LIVE_BROWSERS]. all (the default):
# Chromium, Firefox, WebKit and Firefox with third-party cookies blocked (main, nightly, before release, labelled PRs).
# chromium: the Chromium project only (every other PR; owner decision 2026-12-24, plan section 6g). Anything else refuses.
BROWSERS="${E2E_LIVE_BROWSERS:-all}"
case "$BROWSERS" in chromium|all) ;; *) echo "[e2e-live] E2E_LIVE_BROWSERS must be chromium or all"; exit 2 ;; esac
read -r -a SINGLE_PROJECTS <<< "$(node -e 'process.stdout.write(require(process.argv[1]).singleProjects[process.argv[2]].join(" "))' "$(win "$HERE")/live-specs.json" "$BROWSERS")"
[ "${#SINGLE_PROJECTS[@]}" -gt 0 ] || { echo "[e2e-live] live/live-specs.json has no singleProjects.$BROWSERS"; exit 2; }
echo "[e2e-live] browsers: $BROWSERS (single stack projects: ${SINGLE_PROJECTS[*]})"
if [ "$#" -gt 0 ]; then # a subset, e.g. `run-live.sh smoke ui-corrections-live`
  want=" $* "; c=(); q=(); g=()
  for x in "${CONSOLE_SPECS[@]}"; do [[ "$want" == *" $x "* ]] && c+=("$x"); done
  for x in "${QA_SPECS[@]}"; do [[ "$want" == *" $x "* ]] && q+=("$x"); done
  for x in "${SINGLE_SPECS[@]}"; do [[ "$want" == *" $x "* ]] && g+=("$x"); done
  [ $(( ${#c[@]} + ${#q[@]} + ${#g[@]} )) -eq "$#" ] || { echo "[e2e-live] unknown spec name in: $*"; exit 2; }
  CONSOLE_SPECS=("${c[@]}"); QA_SPECS=("${q[@]}"); SINGLE_SPECS=("${g[@]}")
fi
failed=()
ran=0
# One stack at a time (memory): console, qa, then single. Each stack has its own Redis logical database.
for stack in console qa single; do
  proxy=""; probe=""; projects=(""); edge_secret=""
  if [ "$stack" = console ]; then specs=("${CONSOLE_SPECS[@]}"); api_port="$E2E_API_PORT"; web_port="$E2E_WEB_PORT"; api="$E2E_API_ORIGIN"; web="$E2E_WEB_ORIGIN"; db=1; api_url="$api/rest/v1"
  elif [ "$stack" = qa ]; then specs=("${QA_SPECS[@]}"); api_port="$E2E_QA_API_PORT"; web_port="$E2E_QA_WEB_PORT"; api="$E2E_QA_API_ORIGIN"; web="$E2E_QA_WEB_ORIGIN"; db=2; api_url="$api/rest/v1"
  else
    specs=("${SINGLE_SPECS[@]}"); api_port="$E2E_SINGLE_API_PORT"; web_port="$E2E_SINGLE_WEB_PORT"; api="$E2E_SINGLE_API_ORIGIN"; web="$E2E_SINGLE_WEB_ORIGIN"; db=4
    projects=("${SINGLE_PROJECTS[@]}")
    # curl reaches the web app on loopback; the warm-up (Chromium) and the specs use issac.localhost.
    probe="http://127.0.0.1:${web_port}"
    if [ "$E2E_SINGLE_TOPOLOGY" = edge ]; then
      edge_secret="$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))')"
      if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::add-mask::${edge_secret}"; fi
    else api_url="http://localhost:${api_port}/rest/v1"; fi
  fi
  [ "${#specs[@]}" -gt 0 ] || continue
  if [ -n "$edge_secret" ]; then
    echo "[e2e-live] building the web app for the $stack stack (production mode, VITE_API_URL=/rest/v1)"
    build_edge_web "$WORK/$stack-web"
    echo "[e2e-live] starting the $stack stack (API :$api_port, edge Worker :$web_port forwarding /rest/v1 to the API)"
    start_api "$stack" "$api_port" "$web" "$db" "$edge_secret"
    start_edge "$stack" "$web_port" "$WORK/$stack-web" "$api" "$edge_secret"
  else
    echo "[e2e-live] starting the $stack stack (API :$api_port, Vite :$web_port${proxy:+, /rest proxied to the API})"
    start_api "$stack" "$api_port" "$web" "$db"
    start_web "$stack" "$web_port" "$api_url" "$proxy"
  fi
  wait_for "$api/healthz" "api-$stack"
  wait_for "${probe:-$web}/" "web-$stack"
  grep -h '\[runtime-db-guard\]' "$WORK/api-$stack.log" | sed -E 's/ cluster=[0-9]+//'
  (cd "$E2E_DIR" && node live/warm-up.mjs "$web") || { echo "[e2e-live] the $stack console never rendered its sign-in screen"; tail -40 "$WORK/web-$stack.log"; exit 1; }
  wait_s="$FIRST_COOLDOWN"
  for spec in "${specs[@]}"; do
    for project in "${projects[@]}"; do
      ran=$((ran + 1))
      if run_spec "$spec" "$wait_s" "$project"; then result=pass; else result=fail; failed+=("$spec${project:+ ($project)}"); fi
      # CI speed Step 2.3 (live/live-shard.mjs check): one line per spec run, the project being the stack for console/qa.
      if [ -n "${E2E_LIVE_RAN_FILE:-}" ]; then printf '%s\t%s\t%s\n' "${project:-$stack}" "$spec" "$result" >> "$E2E_LIVE_RAN_FILE"; fi
      wait_s="$COOLDOWN"
    done
  done
  stop_stack "$api_port" "$web_port"
done
if [ "${#failed[@]}" -gt 0 ]; then echo "[e2e-live] FAILED: ${failed[*]}"; exit 1; fi
echo "[e2e-live] all $ran live spec files passed"
}

main "$@"
