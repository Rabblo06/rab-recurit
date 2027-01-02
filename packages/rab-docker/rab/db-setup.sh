#!/bin/sh
# Database setup, the Twenty Helm way, ONE job (H250, owner decision 2027-01-02 05:55): the one-shot `db-setup` service's
# ENTRYPOINT, from the same image as rab-api / rab-worker. Twenty's Helm chart runs two init containers before its server:
# wait-for-db, then ensure-database-exists (which alone holds the superuser secret and creates the app user); the server
# then starts with only the app user's URL. This script is the Compose equivalent of both steps, and rab-api / rab-worker
# start only after it exits 0 (depends_on: db-setup: condition: service_completed_successfully). Re-implemented, not copied.
#
# Input: PG_DATABASE_URL is the ADMIN URL (your provider's admin login, e.g. DigitalOcean doadmin, or the bundled db's
# superuser, which compose builds from PG_DATABASE_PASSWORD) and APP_SECRET. Nothing else about the database is set. Steps:
#   1. refusals (exit 64, fixed text, value never shown): any argument; PG_DATABASE_PASSWORD or the retired
#      PG_DATABASE_APP_PASSWORD in this container; the retired two-job settings (PG_ADMIN_URL, PG_ADMIN_DIRECT_URL,
#      PG_DATABASE_SESSION_URL, CREWFLOW_ROTATE_APP_PASSWORD, CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS,
#      CREWFLOW_BUNDLED_DB_ADMIN_URL); an empty PG_DATABASE_URL or an empty password in it; a PG_DATABASE_URL that logs in as
#      crewflow_owner or a Crewflow schema role (it must be the admin login); an APP_SECRET that is empty, shorter than 32
#      characters or padded with whitespace; CREWFLOW_BUNDLED_DB other than 0 / 1, or 0 with the bundled host db;
#   2. wait, bounded, until the database accepts connections (BEGIN crewflow wait-for-db below; CREWFLOW_DB_WAIT_SECONDS,
#      unset = 170, 0-900; exit 70 on timeout);
#   3. ensure: the migrate child (twenty-migrate.js) in one-URL mode. It derives crewflow_owner's password from APP_SECRET
#      (HKDF-SHA256, one-url.ts), creates or repairs crewflow_owner with the admin login (LOGIN NOSUPERUSER NOBYPASSRLS
#      NOCREATEDB NOREPLICATION; a password that no longer logs in is reset to the derived one, owner decision H42),
#      applies the migrations AS crewflow_owner (they create the schema roles), removes CREATEROLE with the admin login
#      (harden), then runs db:doctor as crewflow_owner (the owner-login posture). The migration lock is retried (exit 69)
#      twice with a bounded backoff. Exit 70 (every migration applied, only an upgrade COMMAND failed) is verified by the
#      same relay check as api-prestart.sh and then treated as done, with a loud WARNING (the API serves with
#      upgradeFailed:true, which it reads from the ledger);
#   4. hand-over: the credential-free database address (postgresql://host:port/database?options: no login, no password)
#      is written to the crewflow-db-target volume (/run/crewflow/db-target/target). rab-api and rab-worker mount it
#      read-only and build their own crewflow_owner URL from it and APP_SECRET; they never receive the admin URL;
#   5. exit 0.
# Safe to run at every deploy and upgrade (idempotent): a second run changes nothing (crewflow_owner logs in, nothing is
# pending, CREATEROLE is already gone, the same address is written). Concurrent runs serialise on the bootstrap's advisory
# lock and the migration lock.
# Exit 0 = done; 64 = refusal; 70 = the database did not accept connections in time; any other code is the migrate
# child's (65-69: see api-prestart.sh). rab-api and rab-worker are not started on anything but 0.
# Prints fixed lines only: never a URL, a password, a host, a login or a database name. Never traces the shell.
set -eu

SCRIPTS=packages/rab-server/dist/database/typeorm/scripts
DB_TARGET_FILE=/run/crewflow/db-target/target

refuse() {
  echo "db-setup: REFUSED - $1" >&2
  exit "${2:-64}"
}

if [ "$#" -ne 0 ]; then
  refuse 'db-setup.sh takes no argument (db-harden is retired: db-setup removes CREATEROLE itself in the same run, H250).'
fi
if [ -n "${PG_DATABASE_PASSWORD:-}" ]; then
  refuse 'PG_DATABASE_PASSWORD must never reach a container but the bundled db: compose builds the bundled superuser URL from it.'
fi
if [ -n "${PG_DATABASE_APP_PASSWORD:-}" ]; then
  refuse 'PG_DATABASE_APP_PASSWORD is retired (H250): the crewflow_owner password is derived from APP_SECRET. Remove it from compose.env.'
fi
for name in PG_ADMIN_URL PG_ADMIN_DIRECT_URL PG_DATABASE_SESSION_URL CREWFLOW_ROTATE_APP_PASSWORD CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS CREWFLOW_BUNDLED_DB_ADMIN_URL; do
  eval "value=\${$name:-}"
  if [ -n "$value" ]; then
    refuse "$name is retired (H250, one db-setup job): the admin URL is db-setup's PG_DATABASE_URL, the crewflow_owner password is derived from APP_SECRET (and reset to it when it does not log in, H42), and CREATEROLE is removed in the same run. Remove it. Value not shown."
  fi
done
unset value
case "${CREWFLOW_BUNDLED_DB:-1}" in
  0 | 1) ;;
  *) refuse 'CREWFLOW_BUNDLED_DB must be exactly 0 (your own database) or 1 (the bundled db; unset = 1).' ;;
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

if [ -z "${PG_DATABASE_URL:-}" ]; then
  refuse 'PG_DATABASE_URL is empty: it is the ADMIN URL db-setup sets up the database with (your own database: your provider admin URL, direct host, sslmode=verify-full; the bundled db: set PG_DATABASE_PASSWORD, openssl rand -hex 32).'
fi
case "$PG_DATABASE_URL" in
  postgresql://postgres:@db:* | postgres://postgres:@db:*)
    refuse 'PG_DATABASE_PASSWORD is required for the bundled database (compose.env; openssl rand -hex 32). With your own database set CREWFLOW_BUNDLED_DB=0 and put its admin URL in PG_DATABASE_URL.' ;;
  *://*:@*)
    refuse 'the password in PG_DATABASE_URL (the admin URL) is empty. Value not shown.' ;;
esac
if crewflow_is_owner_login "$PG_DATABASE_URL"; then
  refuse 'PG_DATABASE_URL logs in as crewflow_owner, but db-setup needs the ADMIN URL (your provider admin login, or the bundled superuser): it creates crewflow_owner, with the password derived from APP_SECRET. Put the admin URL in PG_DATABASE_URL. Value not shown.'
fi
if ! crewflow_is_one_url_login "$PG_DATABASE_URL"; then
  refuse 'PG_DATABASE_URL must be your database admin URL: its login is empty, has no password, uses characters other than A-Z a-z 0-9 _ . -, or is one of the Crewflow schema roles. Value not shown.'
fi
db_setup_secret="${APP_SECRET:-}"
if [ "${#db_setup_secret}" -lt 32 ]; then
  refuse 'APP_SECRET is empty or shorter than 32 characters: the crewflow_owner password is derived from it (compose.env; openssl rand -hex 48). Values not shown.'
fi
case "$db_setup_secret" in
  [[:space:]]* | *[[:space:]])
    refuse 'APP_SECRET starts or ends with whitespace (a space, a tab, or a CR from an env file). The crewflow_owner password is derived from its exact bytes, so it is refused, never trimmed. Remove it. Values not shown.' ;;
esac
unset db_setup_secret

# The host of a database URL (the same parsing as the CA block below). Only the host is read.
url_host() {
  u_rest="${1#*://}"
  u_authority="${u_rest%%[/?#]*}"
  u_hostport="${u_authority##*@}"
  printf '%s' "${u_hostport%%:*}"
  unset u_rest u_authority u_hostport
}
if [ "${CREWFLOW_BUNDLED_DB:-1}" = 0 ] && [ "$(url_host "$PG_DATABASE_URL")" = db ]; then
  refuse 'CREWFLOW_BUNDLED_DB=0 (your own database) but PG_DATABASE_URL still names the bundled host db: put your database admin URL in PG_DATABASE_URL (direct host, sslmode=verify-full).'
fi

# BEGIN crewflow wait-for-db
# Twenty's Helm wait-for-db init container, re-implemented (not copied). db-setup has no `depends_on: db` (with
# CREWFLOW_BUNDLED_DB=0 the bundled db has no container, and a platform that does not skip a 0-replica dependency would then
# never start it). It waits for the database of PG_DATABASE_URL (the admin URL: your database, or the bundled db `db`). The
# probe is pg_isready's check, in node (the image has no pg_isready): a TCP connect and a protocol-3.0 startup message with
# a FIXED placeholder login (crewflow_wait_for_db), no TLS and no password; an authentication request or any error other
# than 57P03 (starting up / shutting down) means the server accepts connections. It never authenticates, never runs a query
# and reads nothing but the URL's host and port; the migrate child then makes the real verify-full connection. Bounded by
# CREWFLOW_DB_WAIT_SECONDS (unset or empty = 170; 0 = do not wait; at most 900) on the monotonic clock; a progress line
# whenever the result changes and every 10 s; on timeout ONE fixed line and exit 70 (a failure; 64 stays for settings the
# operator must change, such as an invalid CREWFLOW_DB_WAIT_SECONDS). Prints no URL, host, login, password or database name.
crewflow_wait_for_db() {
  crewflow_wait_url="$PG_DATABASE_URL"
  case "${CREWFLOW_DB_WAIT_SECONDS:-170}" in
    *[!0-9]* | ????*) crewflow_wait_limit=invalid ;;
    *) crewflow_wait_limit="${CREWFLOW_DB_WAIT_SECONDS:-170}" ;;
  esac
  if [ "$crewflow_wait_limit" = invalid ] || [ "$crewflow_wait_limit" -gt 900 ]; then
    echo 'db-setup: REFUSED - CREWFLOW_DB_WAIT_SECONDS must be a whole number of seconds from 0 to 900 (unset = 170; 0 = do not wait). Value not shown.' >&2
    exit 64
  fi
  if [ "$crewflow_wait_limit" -eq 0 ]; then crewflow_wait_url=''; return 0; fi
  crewflow_wait_status=0
  CREWFLOW_DB_WAIT_URL="$crewflow_wait_url" CREWFLOW_DB_WAIT_LIMIT="$crewflow_wait_limit" node -e '
"use strict";
const net = require("net");
const limit = Number(process.env.CREWFLOW_DB_WAIT_LIMIT);
let host = "";
let port = 5432;
try {
  const u = new URL(process.env.CREWFLOW_DB_WAIT_URL || "");
  host = decodeURIComponent(u.hostname);
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (u.port) port = Number(u.port);
  if (u.searchParams.has("host") || u.searchParams.has("port")) host = "";
} catch (e) {
  host = "";
}
delete process.env.CREWFLOW_DB_WAIT_URL;
if (!host || host.startsWith("/") || !(Number.isInteger(port) && port > 0 && port < 65536)) {
  console.log("db-setup: not waiting for the database: its address could not be read from the URL (the setup step checks the URL next)");
  process.exit(0);
}
const which = host === "db" ? "the bundled database (db)" : "your database";
const started = process.hrtime.bigint();
const elapsed = () => Number((process.hrtime.bigint() - started) / 1000000n) / 1000;
const startup = (() => {
  const params = Buffer.from("user\x00crewflow_wait_for_db\x00database\x00crewflow_wait_for_db\x00application_name\x00crewflow-db-setup-wait\x00\x00", "latin1");
  const head = Buffer.alloc(8);
  head.writeInt32BE(8 + params.length, 0);
  head.writeInt32BE(196608, 4);
  return Buffer.concat([head, params]);
})();
const probe = (timeoutMs) => new Promise((resolve) => {
  let done = false;
  let buf = Buffer.alloc(0);
  const s = net.connect({ host: host, port: port });
  const finish = (result) => {
    if (done) return;
    done = true;
    s.destroy();
    resolve(result);
  };
  s.setTimeout(timeoutMs, () => finish("no answer in time"));
  s.on("error", (e) => {
    const code = String((e && e.code) || "unknown");
    if (code === "ECONNREFUSED") finish("connection refused");
    else if (code === "ENOTFOUND" || code === "EAI_AGAIN") finish("host name not found yet");
    else finish("network error " + code.replace(/[^A-Z0-9_]/g, ""));
  });
  s.on("close", () => finish("connection closed before an answer"));
  s.on("connect", () => s.write(startup));
  s.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    if (buf[0] === 0x52) return finish("ready");
    if (buf[0] !== 0x45) return finish("an answer that is not PostgreSQL");
    if (buf.length < 5) return;
    const len = buf.readInt32BE(1);
    if (len < 4 || len > 65536) return finish("ready");
    if (buf.length < 1 + len) return;
    const fields = buf.subarray(5, 1 + len).toString("latin1").split("\x00");
    const sqlstate = (fields.find((f) => f[0] === "C") || "").slice(1);
    finish(sqlstate === "57P03" ? "the server is starting up or shutting down (57P03)" : "ready");
  });
});
(async () => {
  let last = "";
  let nextReport = 0;
  for (;;) {
    const left = limit - elapsed();
    const result = await probe(Math.max(1000, Math.min(5000, Math.floor(left * 1000))));
    const t = elapsed();
    if (result === "ready") {
      console.log("db-setup: " + which + " accepts connections (waited " + Math.round(t) + "s)");
      process.exit(0);
    }
    if (result !== last || t >= nextReport) {
      console.log("db-setup: waiting for " + which + " to accept connections (" + Math.round(t) + "s of " + limit + "s): " + result);
      last = result;
      nextReport = t + 10;
    }
    if (t >= limit) {
      console.error("db-setup: REFUSED - the database did not accept connections within " + limit + "s (CREWFLOW_DB_WAIT_SECONDS). Nothing was changed. Check that it is running and reachable from this container, then start again.");
      process.exit(70);
    }
    await new Promise((r) => setTimeout(r, Math.min(2000, Math.ceil((limit - t) * 1000))));
  }
})().catch(() => {
  console.error("db-setup: REFUSED - the wait for the database stopped unexpectedly. Nothing was changed.");
  process.exit(70);
});
' &
  crewflow_wait_pid=$!
  trap 'kill -TERM "$crewflow_wait_pid" 2>/dev/null; exit 143' TERM INT
  wait "$crewflow_wait_pid" || crewflow_wait_status=$?
  trap - TERM INT
  unset crewflow_wait_url crewflow_wait_limit crewflow_wait_pid
  case "$crewflow_wait_status" in
    0) ;;
    70) exit 70 ;;
    *) echo "db-setup: REFUSED - the wait for the database stopped unexpectedly (exit $crewflow_wait_status). Nothing was changed." >&2; exit 70 ;;
  esac
}
# END crewflow wait-for-db
# After the refusals above (an invalid setting is refused at once, never waited for), before the migrate child.
crewflow_wait_for_db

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
crewflow_bundled_db_ca "$PG_DATABASE_URL"

# The migrate child's output is relayed line by line (the same relay as api-prestart.sh): its LAST line is
# TWENTY_MIGRATE_RESULT {...} and carries no secret. A 70 result is accepted only as a verified upgrade-command failure.
RELAY_AWK='
function field(name,   m) {
  if (match($0, "\"" name "\":\"[^\"]*\"")) { m = substr($0, RSTART, RLENGTH); sub("^\"" name "\":\"", "", m); sub("\"$", "", m); return m }
  return ""
}
{ print; fflush() }
/^TWENTY_MIGRATE_RESULT / {
  if ($0 ~ /"exitCode":70[,}]/) {
    command = ""
    if (match($0, /"commandFailure":\{"name":"[A-Za-z0-9_.]+"/)) { command = substr($0, RSTART, RLENGTH); sub(/^"commandFailure":\{"name":"/, "", command); sub(/"$/, "", command) }
    if (length(command) > 200) command = ""
    printf "db-setup: WARNING - an upgrade COMMAND FAILED (%s); every migration applied, so the API serves with upgradeFailed:true on /readyz. The next start retries it. reason=%s state=%s\n", (command == "" ? "unknown" : command), field("reason"), field("state") > "/dev/stderr"
    fflush("/dev/stderr")
    if ($0 !~ /"serve":true/ || $0 ~ /"state":"(EMPTY|BOOTSTRAP-PARTIAL)"/ || $0 !~ /"failedMigration":null[,}]/ || command == "") veto = 1
    else verified = 1
  }
}
END {
  # H250: a 70 is accepted only with a verified result line; tell the shell (fd 4 = the capture pipe) that one was seen.
  if (verified && !veto) { print "relay-verified70" > "/dev/fd/4"; close("/dev/fd/4") }
  if (veto) {
    print "db-setup: REFUSED - the migrate child reported exit 70 that is not a verified upgrade-command failure (serve not true, a fresh install, a failed migration, or no failed command)" > "/dev/stderr"
    exit 66
  }
}
'

CHILD=""
trap 'if [ -n "$CHILD" ]; then kill -TERM "$CHILD" 2>/dev/null; fi; exit 143' TERM INT
run_migrate_child() {
  exec 3>&1
  RELAY_CAPTURE=$(
    (set -o pipefail; node "$SCRIPTS/migrate/twenty/twenty-migrate.js" 2>&1 | awk "$RELAY_AWK" 4>&1 1>&3)
    echo "relay-status=$?"
  )
  exec 3>&-
  STATUS=$(printf '%s\n' "$RELAY_CAPTURE" | sed -n 's/^relay-status=\([0-9][0-9]*\)$/\1/p' | tail -n 1)
  if [ -z "$STATUS" ]; then STATUS=1; fi
  # H250 (fail closed): an exit 70 with NO verified TWENTY_MIGRATE_RESULT line (none at all, or the relay could not say
  # so) is not a verified upgrade-command failure either: refused like a vetoed one.
  if [ "$STATUS" -eq 70 ] && ! printf '%s\n' "$RELAY_CAPTURE" | grep -qx 'relay-verified70'; then
    echo 'db-setup: REFUSED - the migrate child reported exit 70 that is not a verified upgrade-command failure (no verified result line)' >&2
    STATUS=66
  fi
  return "$STATUS"
}

echo 'db-setup: setting up the database with the admin login: crewflow_owner (password derived from APP_SECRET), the migrations as crewflow_owner, CREATEROLE removed, db:doctor (values not shown)'
attempt=1
while :; do
  STATUS=0
  run_migrate_child || STATUS=$?
  if [ "$STATUS" -eq 69 ] && [ "$attempt" -lt 3 ]; then
    backoff=$((attempt * 10))
    echo "db-setup: the migration lock is held by another run (exit 69); retrying in ${backoff}s" >&2
    sleep "$backoff" &
    CHILD=$!
    wait "$CHILD" || true
    CHILD=""
    attempt=$((attempt + 1))
    continue
  fi
  break
done
case "$STATUS" in
  0) ;;
  70) echo 'db-setup: WARNING - an upgrade COMMAND failed; every migration is applied and CREATEROLE is removed, so the API serves with upgradeFailed:true on /readyz. Fix the command and run db-setup again (it is retried).' >&2 ;;
  64) refuse 'the database setup refused its configuration (see the [migrate-on-start] lines above); rab-api and rab-worker do not start.' 64 ;;
  65) refuse 'the schema is not the one this image expects (see the lines above); rab-api and rab-worker do not start.' 65 ;;
  66) refuse 'a migration failed (see the lines above); rab-api and rab-worker do not start. The next run retries it.' 66 ;;
  67) refuse 'crewflow_owner could not be set up, or the deployment identity check failed (see the lines above); rab-api and rab-worker do not start.' 67 ;;
  68) refuse 'a post-setup check failed: CREATEROLE removal or db:doctor (see the lines above); rab-api and rab-worker do not start.' 68 ;;
  69) refuse 'the migration lock was not acquired after 3 attempts; rab-api and rab-worker do not start.' 69 ;;
  *) refuse "the database setup failed (exit $STATUS; see the lines above); rab-api and rab-worker do not start." "$STATUS" ;;
esac

# Hand-over: the credential-free database address for rab-api and rab-worker (the crewflow-db-target volume).
STATUS=0
node "$SCRIPTS/owner-login/write-db-target.js" "$DB_TARGET_FILE" || STATUS=$?
if [ "$STATUS" -ne 0 ]; then
  refuse 'the database address could not be handed over to rab-api and rab-worker (see the [db-target] line above).' 64
fi
trap - TERM INT
echo 'db-setup: done (crewflow_owner ready, no CREATEROLE, schema current; rab-api and rab-worker may start)'
