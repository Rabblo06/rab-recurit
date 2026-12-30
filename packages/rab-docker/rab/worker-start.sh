#!/bin/sh
# Worker start: rab-worker's ENTRYPOINT in every deploy compose file (["./worker-start.sh"], no compose init). Runs from
# /app (the image WORKDIR) as PID 1, then execs the image's tini: `exec /sbin/tini -s -- node packages/rab-worker/dist/main.js`.
# tini becomes PID 1 (signal forwarding, zombie reaping) and the Worker its child, so the Worker's watchdog SIGKILL (ignored
# by the kernel for PID 1) still works without compose's `init: true`.
#
# DATABASE (owner decision 2026-11-18, "change PR #125 option 2 to Twenty's way"): the Worker reads PG_DATABASE_URL, the
# crewflow_owner URL, straight from its environment, like Twenty's worker (twentyhq/twenty@eedb0a73
# packages/twenty-docker/helm/twenty/templates/deployment-worker.yaml:81-88). There is no target file, no password file and
# no derive step any more. This script:
#   1. refuses arguments, PG_DATABASE_PASSWORD and PG_DATABASE_APP_PASSWORD (compose only interpolates them), PG_ADMIN_URL
#      (and its other names), and any OTHER variable holding a postgres:// URL or a libpq password DSN (exit 64);
#   2. refuses an empty PG_DATABASE_URL, one whose crewflow_owner password is empty, and one whose login is not crewflow_owner
#      by a pure userinfo parse, before node runs (security review of PR #246, L2; exit 64). Since the one-URL plan §2 (PR 3)
#      a non-crewflow_owner login is accepted only as one-URL mode's admin login (plain, with a password, not a Crewflow
#      schema role, APP_SECRET set). The Worker then derives the crewflow_owner URL in node (one-url-env.ts) and connects
#      only as crewflow_owner. It never sets up the database;
#   3. sets PG_SSL_CA_CERT_PATH to the bundled db's CA when the URL's host is exactly `db` and neither it nor
#      PG_SSL_CA_CERT is set (the block below is identical in api-prestart.sh and db-setup.sh;
#      run-prestart-shell-tests.cjs compares them);
#   4. execs tini. The Worker itself retries a 28P01 first login (db-setup may still be setting the password) for up to
#      120 s (core/runtime/owner-login-wait.ts), and refuses, in production, a PG_DATABASE_URL that does not log in as
#      crewflow_owner or has a transaction-pooler shape before connecting (runtime-db-config.ts checkRuntimeLogin), and a
#      SUPERUSER / BYPASSRLS / CREATEDB / REPLICATION / unmarked CREATEROLE login once connected (the boot gates).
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
  refuse 'PG_DATABASE_APP_PASSWORD must never be set on the worker service: compose interpolates it into PG_DATABASE_URL and never passes it on.'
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
# $1: the database URL this process connects with (db-setup: PG_ADMIN_URL or PG_DATABASE_URL; rab-api / rab-worker:
# PG_DATABASE_URL, the crewflow_owner URL). Only its host is read.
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

if [ -z "${PG_DATABASE_URL:-}" ]; then
  refuse 'PG_DATABASE_URL is empty: it is the crewflow_owner URL (bundled db: set PG_DATABASE_APP_PASSWORD, openssl rand -hex 32; your own database: your crewflow_owner URL, direct host, sslmode require, verify-ca or verify-full (all verified fully)).'
fi
case "$PG_DATABASE_URL" in
  *://crewflow_owner:@*)
    refuse 'PG_DATABASE_URL has an empty crewflow_owner password: for the bundled db set PG_DATABASE_APP_PASSWORD (openssl rand -hex 32); with your own database put the crewflow_owner password in PG_DATABASE_URL. Value not shown.' ;;
esac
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
# rebuilt crewflow_owner URL. Never connects, never prints or keeps the value. The block is identical in api-prestart.sh and
# worker-start.sh (run-prestart-shell-tests.cjs compares them).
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
# BEGIN crewflow one-URL swap
# Security review of #493, L1: in one-URL mode this script derives the crewflow_owner URL itself (one-url-owner-url.js reads
# the environment only; its stdout goes into this command substitution, never into argv or the log) and exports it, with
# the admin URL's SHA-256 in CREWFLOW_ONE_URL_SOURCE_DIGEST, BEFORE the final exec. tini, main.js and the Worker therefore
# start with crewflow_owner in their environment, never the admin URL (/proc/<pid>/environ keeps a process's start
# environment). Any failure or unexpected shape refuses (64). Values are never printed.
crewflow_one_url_swap() {
  ou_status=0
  ou_line=$(node packages/rab-server/dist/database/typeorm/scripts/owner-login/one-url-owner-url.js) || ou_status=$?
  if [ "$ou_status" -ne 0 ]; then
    unset ou_line ou_status
    refuse 'one-URL mode: the crewflow_owner URL could not be derived (see the [one-url] line above). Values not shown. Refusing to start.'
  fi
  ou_digest=${ou_line%%:*}
  ou_url=${ou_line#*:}
  ou_ok=0
  case "$ou_digest" in
    *[!0-9a-f]*) ;;
    *) if [ "${#ou_digest}" -eq 64 ]; then ou_ok=1; fi ;;
  esac
  case "$ou_url" in
    postgres://crewflow_owner:?*@* | postgresql://crewflow_owner:?*@*) ;;
    *) ou_ok=0 ;;
  esac
  if [ "$ou_ok" != 1 ]; then
    unset ou_line ou_digest ou_url ou_ok ou_status
    refuse 'one-URL mode: the derived crewflow_owner URL has an unexpected shape. Values not shown. Refusing to start.'
  fi
  PG_DATABASE_URL=$ou_url
  CREWFLOW_ONE_URL_SOURCE_DIGEST=$ou_digest
  export PG_DATABASE_URL CREWFLOW_ONE_URL_SOURCE_DIGEST
  unset ou_line ou_digest ou_url ou_ok ou_status
}
# END crewflow one-URL swap
# One-URL plan §2 (SECURITY TRADE-OFF, PR 3): a non-crewflow_owner login is accepted ONLY as one-URL mode's admin login (the
# check above); every node process then swaps it for the derived crewflow_owner URL before reading it (one-url-env.ts).
ONE_URL_MODE=false
if ! crewflow_is_owner_login "$PG_DATABASE_URL"; then
  if ! crewflow_is_one_url_login "$PG_DATABASE_URL"; then
    refuse 'PG_DATABASE_URL does not log in as crewflow_owner, and its login cannot be your database admin login (one-URL mode): the login is empty, has no password, uses characters other than A-Z a-z 0-9 _ . -, or is one of the Crewflow schema roles. Put your provider admin URL in PG_DATABASE_URL as it is (one-URL mode), or the crewflow_owner URL. Value not shown.'
  fi
  one_url_secret="${APP_SECRET:-}"
  if [ "${#one_url_secret}" -lt 32 ]; then
    refuse 'PG_DATABASE_URL is your database admin login (one-URL mode), and the crewflow_owner password is derived from APP_SECRET, which is empty or shorter than 32 characters. Set APP_SECRET (openssl rand -hex 48). Values not shown.'
  fi
  case "$one_url_secret" in
    [[:space:]]* | *[[:space:]])
      refuse 'PG_DATABASE_URL is your database admin login (one-URL mode), and APP_SECRET starts or ends with whitespace (a space, a tab, or a CR from an env file). The crewflow_owner password is derived from its exact bytes, so it is refused, never trimmed. Remove it. Values not shown. Refusing to start.' ;;
  esac
  unset one_url_secret
  ONE_URL_MODE=true
  echo "worker-start: one-URL mode: PG_DATABASE_URL is your database admin login; the Worker never sets up the database: it derives the crewflow_owner URL and connects only as crewflow_owner, waiting for the API start to set it up (values not shown)"
fi
export PG_DATABASE_URL
crewflow_bundled_db_ca "$PG_DATABASE_URL"
# Security review of #493, L1: the Worker starts with the derived crewflow_owner URL only.
if [ "$ONE_URL_MODE" = true ]; then crewflow_one_url_swap; fi
exec /sbin/tini -s -- node packages/rab-worker/dist/main.js
