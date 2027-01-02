# 900-user load check (H241)

A manual, non-gating CI job (`.github/workflows/perf-load-900.yaml`) that runs the owner's own k6 kit at 900 users and
compares the result with the owner's 26 Dec runs. It is not a gate: nothing needs it, branch protection never lists it,
and it has no pull_request or push trigger. It lives outside `system/perf/`, so a change here does not start
ci-perf-smoke.

## What is here

| File | What it is |
|---|---|
| `kit/lib.js`, `kit/journey.js`, `kit/hold.js`, `kit/PROFILE.md` | The owner's `crewflow-loadtest` kit, **unchanged** (the 17 Dec copy, the newest one found; byte-identical to the zip). 80 % staff on the phone app, 20 % managers on the web console, reads only. `hold.js`: 60 s ramp, 5 min hold, 30 s ramp-down. Edit nothing in `kit/`; if the owner sends a newer copy, replace the files. |
| `mint-tokens.mjs` | Signs every test account in once, before the run, and writes the tokens in the shape the kit reads with `TOKENS_FILE`. |
| `report.mjs` | Turns the run into the job summary: database time per request, p95, p99, 429 / 503 counts, top statements, next to the 26 Dec numbers. |

## What one run does

1. Builds the workspace libraries and the API (`dist/main.js`), starts a disposable PostgreSQL (16, 17 or 18) and
   builds its database the owner-login way, as ci-perf-smoke does.
2. Loads `pg_stat_statements` on that disposable cluster (test-only SQL: `ALTER SYSTEM SET shared_preload_libraries`,
   a container restart, `CREATE EXTENSION` in the `postgres` database, never the app's).
3. Seeds the live E2E fixture (which holds the kit's own accounts) and, with `staff_accounts=per-user`, one staff
   account per virtual user (`seed-volume.mjs --staff <vus> --shifts 1000`).
4. Starts the API once only to sign the accounts in (rate limits off, caches off), then restarts it with the settings
   under test. The kit runs with `TOKENS_FILE`, its own feature for pre-made sign-ins, so no login is measured.
5. Resets the statement counters, runs `k6 run kit/hold.js` (k6 v1.4.2, the kit's version, checksum-verified) with
   every request written to a gzipped CSV, then reads the counters back.
6. Writes the report to the job summary and uploads the k6 results, the report and the top statements.

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `vus` | 900 | People with the app open, held for 5 minutes |
| `caches` | on | `on` = all six cache flags true (26 Dec "on"); `off` = all six false (26 Dec "off"); `defaults` = main's values (`AUTH_CONTEXT_CACHE_ENABLED` and `USER_SESSION_SNAPSHOT_CACHE_ENABLED` are still off there) |
| `postgres` | 16 | Disposable cluster major (26 Dec ran 16) |
| `rate_limits` | off | `off` = `RAB_DISABLE_RATE_LIMIT=true`, as the kit ran |
| `staff_accounts` | per-user | `per-user` = one staff account per virtual user; `kit` = the kit's 3 shared staff accounts, as on 26 Dec |
| `cpus` | 2 | `2` = PostgreSQL, Redis and the API pinned to cores 0-1, k6 on the rest (the 26 Dec box had 2 cores); `all` = no pinning |
| `script` | `kit/hold.js` | Another kit script, if the owner adds one |

The six cache flags: `USER_SESSION_CACHE_ENABLED`, `USER_SESSION_SNAPSHOT_CACHE_ENABLED`, `AUTH_CONTEXT_CACHE_ENABLED`,
`CORE_ENTITY_CACHE_ENABLED`, `WORKSPACE_METADATA_CACHE_ENABLED`, `NOTIFICATION_UNREAD_CACHE_ENABLED`.

## The numbers

- **Database time per request** = the sum of `total_exec_time` in `pg_stat_statements` for the app's database, over the
  run, divided by the number of k6 requests. Counters are reset just before k6 starts.
- **p95 / p99 / error rate**: the kit's own summary (`kit/lib.js` `holdSummary`), the same figures its 26 Dec runs printed.
- **429 / 503 / other statuses**: counted from every request row of the k6 CSV.
- **26 Dec** (owner, main 0c3f9a9c, a 2-core box with local PostgreSQL 16 + Redis): caches off 15.0 ms per request and
  p95 339 ms; all six on 9.2 ms and 91 ms.

## Not like-for-like

- A shared GitHub runner is not the owner's box: a different CPU, disk and neighbours. Pinning to two cores narrows the
  gap but does not close it. Compare database time per request first; it depends least on the machine.
- API only: no workflow starts the built Worker today, and the kit's reads do not need it. The 26 Dec runs had the Worker
  running too.
- All traffic comes from one IP (127.0.0.1). With `rate_limits=on`, bearer reads are limited per user, so the kit's 4
  shared manager accounts (about 45 virtual users each) get 429s on their own. That says nothing about venue Wi-Fi; the
  venue Wi-Fi sign-in case is H243.
- `staff_accounts=per-user` adds 900 staff and 1,000 shifts to the database the kit ran against; `kit` is the closer match.

## What is never uploaded or printed

The API and seed logs (`EMAIL_DRIVER=LOGGER` writes whole e-mail bodies with their links), the account lists, the seed
output and the tokens. The token file is written 0600 and deleted as soon as k6 finishes. A failure prints only
filtered error lines.

## Running it

GitHub offers manual dispatch only for workflows on the default branch: Actions → perf-load-900 → Run workflow. Once for
`caches=off` and once for `caches=on` gives the 26 Dec pair.
