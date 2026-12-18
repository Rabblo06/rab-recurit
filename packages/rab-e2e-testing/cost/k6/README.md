# k6 load harness (release gate)

The owner's k6 load test (`lib.js`, `journey.js`, `hold.js`, `staircase.js`, `age-sessions`), brought into the cost
harness and extended to the release gate of the 2026-12-17 brief (Step 8). It runs ONLY against a disposable stack it
builds itself: an empty PostgreSQL database built the owner-login way, seeded test data with a random password per run,
two API replicas and one Worker from the commit under test.

| file                                                                            | what it is                                                                                                                            |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `lib.js`                                                                        | shared helpers: env, criteria, thresholds, the correctness counters, logins (mobile bearer, web cookie), summary                      |
| `journey.js`                                                                    | the realistic read mix: 80 % staff on the phone app (bearer), 20 % managers on the web console (cookie + Origin + session fence)      |
| `hold.js`                                                                       | a sustained hold (default the 900-user release hold), fresh or aged sessions                                                          |
| `staircase.js`                                                                  | finds the ceiling, step by step (a measurement, not a gate)                                                                           |
| `rush.js`                                                                       | the shift-start rush: 400 users open the app together, then 600                                                                       |
| `writes.js`                                                                     | create, send, accept, confirm, check-in, clock-in, clock-out, correction, payroll approval, cancel; every action tapped twice at once |
| `isolation.js`                                                                  | two agencies, an agency switch while a request is in flight, cross-agency reads and writes, revocation seen by another API replica    |
| `age-sessions.mjs`                                                              | 10-day sessions: each session refreshed 320 times for real (Node, before the hold)                                                    |
| `harness/run.mjs`                                                               | the orchestrator: builds the stack, runs the scenarios N times, counts the database, writes the report                                |
| `harness/guard.mjs`                                                             | the fail-closed target checks (below)                                                                                                 |
| `harness/stack.mjs`, `proxy.mjs`, `counters.mjs`, `verify-db.mjs`, `report.mjs` | stack, byte-counting proxy (and fault injection), database counters, database invariants, report                                      |
| `harness/local-up.sh`, `local-down.sh`                                          | a local disposable PostgreSQL + Redis (two memory-capped containers)                                                                  |

## Safety

- **Disposable targets only, fail closed.** `harness/guard.mjs` refuses to start when any database or Redis URL in the
  environment (`HARNESS_ADMIN_URL`, `DATABASE_URL`, `PG_DATABASE_URL`, `MIGRATION_SECURITY_ADMIN_URL`, `REDIS_URL`, ...)
  points anywhere but loopback or a CI service-container name (`postgres`, `disposable-postgres`, `redis`), or carries a
  libpq `host=` override. Then it requires the cluster superuser AND `crewflow.disposable_cluster=on` set by whoever started
  the server (its command line or configuration file, the evidence `setup/migrator-role.ts` accepts), and the application
  database marked `crewflow.disposable_test_database=true` in the catalog. The k6 scripts themselves only accept an
  `http://` loopback (or `host.docker.internal`) API URL. Nothing prints a URL (a database URL holds a password).
- **No product change.** No product code, SQL, migration, allow-list or baseline is touched. Rate limits stay on: each
  virtual user presents its own `CF-Connecting-IP`, which the API honours only from `TRUSTED_PROXY_CIDRS` (loopback, plus a
  private Docker Desktop range when given). `RAB_DISABLE_RATE_LIMIT` is not used.
- **Secrets stay out of k6 and out of the artifacts.** Passwords are random per run (the `disposable-postgres` action or
  `local-up.sh`); the QR tokens for the write scenarios are signed by the harness, so k6 never sees `APP_SECRET`. The
  report and the k6 summaries hold numbers only; API / Worker logs (LOGGER e-mails with their links), seeded identities and
  session tokens stay in `HARNESS_WORK`, which must be outside every checkout.
- **Containers.** Locally: `<prefix>-pg` (320 MB), `<prefix>-redis` (64 MB) and the k6 container `<prefix>-k6` (128 MB,
  `--rm`), all removed by exact name (`local-down.sh`), never a prune. The API and the Worker run as node processes.

## Running

In GitHub Actions: **load-harness** (manual, `workflow_dispatch` only; profile `release`: 900 users, every scenario, 3
runs) and **ci-cost-audit** (optional pull-request check, profile `pr`: never fails a PR except on a harness error).

Locally (Docker running; `yarn install`, then the libraries, `rab-server` and `rab-worker` built):

```bash
HARNESS_CONTAINER_PREFIX=crewtest-x bash packages/rab-e2e-testing/cost/k6/harness/local-up.sh
set -a; source "<the secrets dir it printed>/harness.env"; set +a
HARNESS_WORK=<a scratch dir outside the checkout> \
  node packages/rab-e2e-testing/cost/k6/harness/run.mjs --profile smoke --out <a results dir>
HARNESS_CONTAINER_PREFIX=crewtest-x bash packages/rab-e2e-testing/cost/k6/harness/local-down.sh
```

On Windows / macOS (Docker Desktop) k6 reaches the API through `host.docker.internal`; set
`HARNESS_TRUSTED_PROXY_CIDRS` to the private range the connections arrive from if the per-user IPs are not honoured
(the run then hits the login throttle and says so). The `release` profile is for the workflow, not a laptop.

Profiles (`harness/run.mjs`): `smoke` (every scenario once, small: 20-user hold, 40 then 60-user rush), `pr` (one 20-user
hold, report only), `release` (900-user holds fresh and aged, 400 then 600-user rush, writes, isolation, the three faults,
3 runs). `--scenarios`, `--runs`, `--vus`, `--staff-accounts`, `--idle-seconds`, `--report-only` override.

## What every report contains

`report.md` / `report.json`, one row per scenario and run:

- latency p50 / p95 / p99, request rate, error rate, per-endpoint latency (k6 summaries in `k6/`);
- **SQL statements per request**: `pg_stat_statements` top-level calls in the application database over the window,
  divided by k6 requests (nested statements inside SECURITY DEFINER functions are counted separately; `track = all`, as
  the cost harness);
- **database bytes per request**: PostgreSQL wire bytes through `harness/proxy.mjs`, down (database to apps) and up;
  plus transactions, rows written, WAL bytes and Redis bytes;
- **idle bytes per hour** (and statements, transactions, WAL per hour): API A, API B and the Worker running, no users;
- correctness: wrong access, lost committed actions, duplicate business effects, harness gaps; for write and fault windows
  also the database invariants (`verify-db.mjs`) and the e-mail outbox after a drain;
- the spread over the runs (min / median / max) and the release-gate verdict.

Release gate, every run: p95 < 500 ms, p99 < 1 s, errors < 1 % (and failed write actions < 1 %), zero wrong access, zero
lost committed actions, zero duplicate business effects. The fault scenarios gate correctness only (availability while a
dependency is down is reported). Undelivered e-mails count as lost only when the drain budget covered the Worker's
300 s dispatch sweep; otherwise the run is reported inconclusive, never passed.

## Scenarios

- **hold-fresh / hold-aged**: `hold.js` with sessions from a login (fresh) or from `age-sessions.mjs` (each session
  refreshed 320 times for real: 10 days of 45-minute refreshes; staff through the mobile body refresh, managers through
  the `rab_rt` cookie with a trusted Origin).
- **rush**: the shift-start rush; every user runs the app's opening burst at once, 400 at t=0 and 200 more a minute later,
  then keeps polling.
- **writes**: per booking the full chain (create shift and send, read back, accept, confirm, send to a second member,
  check-in, clock-in, clock-out, correction, payroll approval, cancel). Every action is fired twice at once (a duplicate
  tap); either both answer and the effect exists once, or one is refused (409 / 422) and the effect exists once. Read-backs
  through the API plus `verify-db.mjs` in the database.
- **isolation**: agency A1 (the console agency at volume) and A2 (another agency). A manager of A1 switches to A2 while a
  long A1 list is still running: the in-flight answer holds only A1 rows (or a 401), the new session sees no A1 row, and
  the old session id with the new cookie is refused. A2 reads and cancels A1 records by id: 404 each, no effect.
  Revocation: a session signed out on API A is refused by API B on its next request (mobile bearer and web cookie).
- **fault-redis-cache / fault-redis-queue / fault-worker-restart**: `writes.js` while one dependency is cut for a while
  (the proxy closes every connection of that link and refuses new ones), then restored; or the Worker is stopped and
  started again. Correctness and the database invariants are gated, availability is reported.

Topology note: until a build supports `REDIS_QUEUE_URL`, the API reaches Redis (cache, rate limits and the BullMQ
producer) through one link and the Worker through another. On such a build "Redis cache failure" cuts the API's whole
Redis link and "queue outage" cuts the Worker's; the report says which topology ran.

## Harness SQL (all of it; test infrastructure only)

Run by `stack.mjs` on the disposable cluster as its superuser, in the `postgres` database:

```sql
show shared_preload_libraries
ALTER SYSTEM SET shared_preload_libraries = 'pg_stat_statements'   -- only when not preloaded; then the container restarts
CREATE EXTENSION IF NOT EXISTS pg_stat_statements
show pg_stat_statements.track
ALTER SYSTEM SET pg_stat_statements.track = 'all'                   -- only when not already 'all'
select pg_reload_conf()
select 1 from pg_roles where rolname = 'crewflow_owner'
```

plus the committed provider SQL `packages/rab-docker/postgres-init/owner-login/01-crewflow-owner.sql`, unchanged, through
`psql` in the cluster's container when `crewflow_owner` does not exist yet; then `twenty-mode-check.ts ci-db`, the
`seed-live-e2e.ts` fixture and `system/perf/seed-volume.mjs`, all unchanged.

`guard.mjs`:

```sql
select (select rolsuper from pg_roles where rolname = current_user) su,
       current_setting('crewflow.disposable_cluster', true) marker,
       exists (select 1 from pg_file_settings f
                where f.name = 'crewflow.disposable_cluster' and f.setting = 'on' and f.error is null) file_marker,
       coalesce(pg_read_file('postmaster.opts', true), '') ~ '"-c" "crewflow[.]disposable_cluster=on"' command_line_marker
select exists (select 1 from pg_db_role_setting s, unnest(s.setconfig) c
                where s.setdatabase = (select oid from pg_database where datname = $1) and s.setrole = 0
                  and c = 'crewflow.disposable_test_database=true') marker
```

`counters.mjs` (superuser, `postgres` database):

```sql
select coalesce(sum(s.calls) filter (where s.toplevel), 0)::bigint as calls,
       coalesce(sum(s.calls) filter (where not s.toplevel), 0)::bigint as nested,
       coalesce(sum(s.rows) filter (where s.toplevel), 0)::bigint as rows,
       coalesce(sum(s.shared_blks_hit + s.shared_blks_read), 0)::bigint as blks
  from pg_stat_statements s
 where s.dbid = (select oid from pg_database where datname = $1)
select dealloc from pg_stat_statements_info
select xact_commit, xact_rollback, tup_returned, tup_fetched, tup_inserted, tup_updated, tup_deleted, blks_read, blks_hit
  from pg_stat_database where datname = $1
select pg_current_wal_lsn()::text as lsn
select pg_wal_lsn_diff($1::pg_lsn, $2::pg_lsn) as d
```

`run.mjs` (superuser, application database; read-only lookups of the seeded ids; `<S>` = the seeded workspace schema,
checked against `^[a-z_][a-z0-9_]*$`):

```sql
select now() as t
select lower(u.email) as email, p.id from "<S>".staff_profile p join core."user" u on u.id = p.user_id where lower(u.email) = any($1::text[])
select id from "<S>".venue where workspace_id = $1 order by name
select id from "<S>".job_role where workspace_id = $1 and name = 'Bartender'
select id from "<S>".shift where workspace_id = $1 and starts_at > now() + interval '2 days' order by starts_at limit 20
select id from "<S>".staff_profile where workspace_id = $1 order by created_at limit 20
```

`verify-db.mjs` (superuser, application database, read-only):

```sql
select count(*)::int as n from core.email_outbox where created_at >= $1 and status in ('PENDING', 'QUEUED', 'PROCESSING', 'RETRY')
select a.shift_id, a.staff_profile_id, count(*)::int as n
  from "<S>".shift_assignment a join "<S>".shift s on s.id = a.shift_id
 where s.notes = 'k6 load harness' and s.created_at >= $1
 group by a.shift_id, a.staff_profile_id having count(*) > 1
select shift_assignment_id, count(*)::int as n from "<S>".attendance group by shift_assignment_id having count(*) > 1
select status, count(*)::int as n from core.email_outbox where created_at >= $1 group by status
```

## What came from the owner's files, and what did not

The JS (`lib.js`, `journey.js`, `hold.js`, `staircase.js`, `age-sessions`) is adapted from the owner's load test.
Not carried over: the host paths of the machine it ran on, the superuser name, database name and password-file path in
its shell scripts, the sourcing of the seed password files, a hard-coded Origin, an example staging URL, and the shell
runners (`run-*.sh`, `ab-sessioncheck.sh`, which dropped and created a product index on the database under test). The
results files stay with the owner. No token or credential was in the JS itself.
