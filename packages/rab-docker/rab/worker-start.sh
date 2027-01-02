#!/bin/sh
# Worker start: rab-worker's ENTRYPOINT in every deploy compose file (["./worker-start.sh"], no compose init). Runs from
# /app (the image WORKDIR) as PID 1, then execs the image's tini: `exec /sbin/tini -s -- node packages/rab-worker/dist/main.js`.
# tini becomes PID 1 (signal forwarding, zombie reaping) and the Worker its child, so the Worker's watchdog SIGKILL (ignored
# by the kernel for PID 1) still works without compose's `init: true`.
#
# DATABASE (H250, owner decision 2027-01-02 05:55, the Twenty Helm way): like Twenty's worker, rab-worker starts only after
# the one-shot db-setup job completed (depends_on: service_completed_successfully) and NEVER receives the admin URL. This
# script:
#   1. refuses arguments, PG_DATABASE_PASSWORD and the retired PG_DATABASE_APP_PASSWORD, PG_ADMIN_URL (and its other names),
#      and any OTHER variable holding a postgres:// URL or a libpq password DSN (exit 64);
#   2. when PG_DATABASE_URL is empty (compose pins it ""), builds the crewflow_owner URL from db-setup's credential-free
#      hand-over (/run/crewflow/db-target/target, read-only) and the password derived from APP_SECRET (BEGIN crewflow
#      db-target URL below); then refuses an empty password, the admin login and any login but crewflow_owner by a pure
#      userinfo parse, before node runs (security review of PR #246, L2; exit 64). It never sets up the database;
#   3. sets PG_SSL_CA_CERT_PATH to the bundled db's CA when the URL's host is exactly `db` and neither it nor
#      PG_SSL_CA_CERT is set (the block below is identical in api-prestart.sh and db-setup.sh;
#      run-prestart-shell-tests.cjs compares them);
#   4. execs tini. The Worker itself retries a 28P01 first login for up to 120 s (core/runtime/owner-login-wait.ts), then
#      refuses; in production it refuses a PG_DATABASE_URL that does not log in as crewflow_owner or has a
#      transaction-pooler shape before connecting (runtime-db-config.ts checkRuntimeLogin), and a SUPERUSER / BYPASSRLS /
#      CREATEDB / REPLICATION / unmarked CREATEROLE login once connected (the boot gates).
# Exit 64 = refusal (fixed message), 70 = unexpected. Never prints a URL, a password, a host or a database name.
set -eu

refuse() {
  echo "worker-start: REFUSED - $1" >&2
  exit "${2:-64}"
}

# BEGIN crewflow database-URL refusal
# Security review of PR #230, L-1 (+ follow-up): the names of every variable that holds a database credential in a form the
# app or libpq would accept: a postgres URL (any case, after leading blanks or quotes, with a driver prefix or suffix such as
# jdbc:postgresql:// or postgresql+psycopg://), or a libpq keyword DSN with a password (password=... beside host= / hostaddr=
# / dbname= / user=). The caller's own PG_DATABASE_URL is left out (it has its own refusal). Names only, never a value. The
# block is identical in api-prestart.sh and worker-start.sh (run-prestart-shell-tests.cjs compares them).
crewflow_db_url_names() {
  crewflow_re_url="^[A-Za-z_][A-Za-z0-9_]*=[[:space:]\"']*([a-z]+:)?postgres(ql)?(\\+[A-Za-z0-9]+)?://"
  crewflow_re_pw="^[A-Za-z_][A-Za-z0-9_]*=(.*[[:space:]\"'])?password[[:space:]]*="
  crewflow_re_kw="(^|[[:space:]\"'=])(host|hostaddr|dbname|user)[[:space:]]*="
  {
    env | grep -iE "$crewflow_re_url"
    env | grep -iE "$crewflow_re_pw" | grep -iE "$crewflow_re_kw"
  } | grep -v '^PG_DATABASE_URL=' | cut -d= -f1 | sort -u
  unset crewflow_re_url crewflow_re_pw crewflow_re_kw
}
# END crewflow database-URL refusal

if [ "$#" -ne 0 ]; then
  refuse 'worker-start.sh takes no arguments (it starts the Worker only; one-off commands run from rab-api).'
fi
if [ -n "${PG_DATABASE_PASSWORD:-}" ]; then
  refuse 'PG_DATABASE_PASSWORD must never be set on the worker service: only compose reads it (the bundled db and its superuser URL for db-setup); the Worker connects only as crewflow_owner.'
fi
if [ -n "${PG_DATABASE_APP_PASSWORD:-}" ]; then
  refuse 'PG_DATABASE_APP_PASSWORD must never be set on the worker service: it is retired (H250): the crewflow_owner password is derived from APP_SECRET.'
fi
# PG_ADMIN_URL (owner decisions 2026-11-17 and 2026-11-18, Twenty's model): the database admin URL belongs ONLY to the
# one-shot db-setup service (never-in-runtime-env.ts; the in-process guard refuses it as well), and so do its retired name
# and db-setup's bundled-db superuser URL. The compose files pin PG_ADMIN_URL to "" here (owner decision L-2): empty is
# allowed, any value refused.
for name in PG_ADMIN_URL PG_ADMIN_DIRECT_URL PG_DATABASE_ADMIN_URL CREWFLOW_BUNDLED_DB_ADMIN_URL; do
  eval "value=\${$name:-}"
  if [ -n "$value" ]; then refuse "$name must never be set on the worker service: it is a database admin URL, read only by the one-shot db-setup service (which creates crewflow_owner). The Worker connects only as crewflow_owner. Value not shown."; fi
done
# Security review of PR #230, L-1: an admin URL under ANY other name. No variable but the Worker's own PG_DATABASE_URL may
# hold a PostgreSQL URL here.
for forbidden in $(crewflow_db_url_names); do
  refuse "$forbidden holds a PostgreSQL URL or a libpq password DSN: the worker service holds exactly one database credential, PG_DATABASE_URL (the crewflow_owner URL). Value not shown."
done

# BEGIN crewflow bundled-db CA
# $1: the database URL this process connects with (db-setup: PG_DATABASE_URL, the admin URL; rab-api / rab-worker:
# PG_DATABASE_URL, the crewflow_owner URL they built from the db-setup hand-over). Only its host is read.
crewflow_bundled_db_ca() {
  db_rest="${1#*://}"
  db_authority="${db_rest%%[/?#]*}"
  db_hostport="${db_authority##*@}"
  db_host="${db_hostport%%:*}"
  if [ "$db_host" = db ] && [ -z "${PG_SSL_CA_CERT_PATH:-}" ] && [ -z "${PG_SSL_CA_CERT:-}" ]; then
    export PG_SSL_CA_CERT_PATH=/run/crewflow/db-ca/ca.crt
  fi
  unset db_rest db_authority db_hostport db_host
}
# END crewflow bundled-db CA

# Part C2 test seam (the search_path trap, engine/core-modules/tenant/business-tables.ts): refused outside NODE_ENV=test, as
# in api-prestart.sh and runtime-db-config.ts TEST_SEAM_VARS.
if [ "${NODE_ENV:-}" != test ] && [ -n "${CREWFLOW_TEST_SEARCH_PATH_TRAP:-}" ]; then
  refuse 'CREWFLOW_TEST_SEARCH_PATH_TRAP is a test seam: it is allowed only with NODE_ENV=test. Remove it.'
fi

# BEGIN crewflow owner-login check
# Security review of PR #246, L2: a pure userinfo parse of a database URL ($1), before any node process runs. Returns 0 only
# when the URL's login is crewflow_owner (or its percent-encoded underscore form, crewflow%5Fowner / crewflow%5fowner); a URL
# without userinfo is not crewflow_owner. Never connects, never prints or keeps the value. The block is identical in
# api-prestart.sh, worker-start.sh and db-setup.sh (run-prestart-shell-tests.cjs compares them).
crewflow_is_owner_login() {
  ol_rest="${1#*://}"
  ol_authority="${ol_rest%%[/?#]*}"
  case "$ol_authority" in
    *@*)
      ol_login="${ol_authority%@*}"
      ol_login="${ol_login%%:*}"
      ;;
    *) ol_login='' ;;
  esac
  case "$ol_login" in
    crewflow_owner | crewflow%5Fowner | crewflow%5fowner) ol_rc=0 ;;
    *) ol_rc=1 ;;
  esac
  unset ol_rest ol_authority ol_login
  if [ "$ol_rc" = 0 ]; then
    unset ol_rc
    return 0
  fi
  unset ol_rc
  return 1
}
# END crewflow owner-login check
# BEGIN crewflow one-URL login check
# One-URL plan §2 (Stream 2 PR 3): a pure userinfo parse of a database URL ($1), before any node process runs. Returns 0 only
# when the URL can be one-URL mode's admin login: a non-empty login of plain characters (A-Z a-z 0-9 _ . -, so no
# percent-escape can hide a name), with a non-empty password, that is NOT crewflow_owner and NOT one of the Crewflow schema
# roles in any letter case (crewflow, crewflow_app, crewflow_worker, rab_owner, rab_app, rab_secure_owner). The node side
# (database/owner-login/one-url.ts) decides the rest before connecting: the pooler shape (owner decision H41), APP_SECRET, the
# rebuilt crewflow_owner URL. Never connects, never prints or keeps the value. The block is identical in api-prestart.sh,
# worker-start.sh and db-setup.sh (run-prestart-shell-tests.cjs compares them).
crewflow_is_one_url_login() {
  ou_rest="${1#*://}"
  ou_authority="${ou_rest%%[/?#]*}"
  case "$ou_authority" in
    *@*) ou_userinfo="${ou_authority%@*}" ;;
    *) ou_userinfo='' ;;
  esac
  ou_login="${ou_userinfo%%:*}"
  case "$ou_userinfo" in
    *:*) ou_password="${ou_userinfo#*:}" ;;
    *) ou_password='' ;;
  esac
  ou_rc=1
  if [ -n "$ou_login" ] && [ -n "$ou_password" ]; then
    # The schema roles are compared in any letter case (a look-alike such as Crewflow_App is refused too).
    case "$(printf '%s' "$ou_login" | tr '[:upper:]' '[:lower:]')" in
      *[!a-z0-9_.-]*) ou_rc=1 ;;
      crewflow_owner | crewflow | crewflow_app | crewflow_worker | rab_owner | rab_app | rab_secure_owner) ou_rc=1 ;;
      *) ou_rc=0 ;;
    esac
  fi
  unset ou_rest ou_authority ou_userinfo ou_login ou_password
  if [ "$ou_rc" = 0 ]; then
    unset ou_rc
    return 0
  fi
  unset ou_rc
  return 1
}
# END crewflow one-URL login check
# BEGIN crewflow db-target URL
# H250 (owner decision 2027-01-02 05:55, the Twenty Helm way): rab-api and rab-worker never receive the admin URL. When their
# PG_DATABASE_URL is empty (compose pins it ""), they build their own crewflow_owner URL: the credential-free database
# address the one-shot db-setup job handed over (/run/crewflow/db-target/target, the crewflow-db-target volume, mounted
# read-only here), the login crewflow_owner and the password derived from APP_SECRET (owner-url-from-target.js; its stdout
# goes into this command substitution, never into argv or the log). A missing, empty, unreadable or malformed hand-over (a
# login or password in it, a role option, a transaction-pooler shape, another scheme) or a weak APP_SECRET refuses (64)
# with one fixed line. Values are never printed. The block is identical in api-prestart.sh and worker-start.sh
# (run-prestart-shell-tests.cjs compares them).
crewflow_db_target_url() {
  dt_status=0
  dt_url=$(node packages/rab-server/dist/database/typeorm/scripts/owner-login/owner-url-from-target.js /run/crewflow/db-target/target) || dt_status=$?
  if [ "$dt_status" -ne 0 ]; then
    unset dt_url dt_status
    refuse 'the crewflow_owner URL could not be built from the db-setup hand-over (see the [db-target] line above). Values not shown.'
  fi
  case "$dt_url" in
    postgres://crewflow_owner:?*@* | postgresql://crewflow_owner:?*@*) ;;
    *)
      unset dt_url dt_status
      refuse 'the crewflow_owner URL built from the db-setup hand-over has an unexpected shape. Values not shown.'
      ;;
  esac
  PG_DATABASE_URL=$dt_url
  export PG_DATABASE_URL
  unset dt_url dt_status
}
# END crewflow db-target URL
# H250: PG_DATABASE_URL empty (compose pins it "") = build it from the db-setup hand-over and APP_SECRET. A crewflow_owner URL
# given directly (dev, tests) is used as it is. Anything else, the admin login above all, is refused (exit 64).
if [ -z "${PG_DATABASE_URL:-}" ]; then
  crewflow_db_target_url
  echo "worker-start: PG_DATABASE_URL built from the db-setup hand-over: crewflow_owner, password derived from APP_SECRET (values not shown)"
fi
case "$PG_DATABASE_URL" in
  *://crewflow_owner:@*)
    refuse 'PG_DATABASE_URL has an empty crewflow_owner password. Leave PG_DATABASE_URL unset on rab-worker (compose pins it ""): the Worker builds its crewflow_owner URL from the db-setup hand-over and APP_SECRET. Value not shown.' ;;
esac
if ! crewflow_is_owner_login "$PG_DATABASE_URL"; then
  if crewflow_is_one_url_login "$PG_DATABASE_URL"; then
    refuse 'PG_DATABASE_URL is a database admin login. The admin URL belongs ONLY to the one-shot db-setup job (H250); the Worker connects only as crewflow_owner and never receives the admin URL. Leave PG_DATABASE_URL unset on rab-worker (compose pins it ""): the Worker builds its crewflow_owner URL from the db-setup hand-over and APP_SECRET. Value not shown.'
  fi
  refuse 'PG_DATABASE_URL does not log in as crewflow_owner. Leave it unset on rab-worker (compose pins it ""): the Worker builds its crewflow_owner URL from the db-setup hand-over and APP_SECRET. Value not shown.'
fi
export PG_DATABASE_URL
crewflow_bundled_db_ca "$PG_DATABASE_URL"
exec /sbin/tini -s -- node packages/rab-worker/dist/main.js
