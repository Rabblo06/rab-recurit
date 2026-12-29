-- Preflight for a migration that runs CREATE INDEX CONCURRENTLY (any migration with transaction = false).
-- READ ONLY. Run before deploying such a migration, against the target database, with psql:
--   psql "$DATABASE_URL" -f concurrent-migration-preflight.sql
--
-- A concurrent build waits for EVERY older transaction that could see the table, so a single long-open session can stall it
-- for as long as that session lives. Nothing in this file terminates anything. The operator reads the output, decides, and
-- only then cancels a named PID (see docs/architecture/MIGRATION-EXECUTION-POLICY.md, section 6).

\echo '== 1. Transactions open longer than 5 minutes (excluding this session)'
SELECT pid, usename, application_name, state, now() - xact_start AS xact_age,
       now() - query_start AS query_age, wait_event_type, wait_event, left(query, 200) AS query
  FROM pg_stat_activity
 WHERE xact_start IS NOT NULL
   AND xact_start < now() - interval '5 minutes'
   AND pid <> pg_backend_pid()
 ORDER BY xact_start;

\echo '== 2. Sessions idle in transaction for more than 1 minute (hold a snapshot, block concurrent builds)'
SELECT pid, usename, application_name, now() - state_change AS idle_for, now() - xact_start AS xact_age,
       left(query, 200) AS last_query
  FROM pg_stat_activity
 WHERE state = 'idle in transaction'
   AND state_change < now() - interval '1 minute'
   AND pid <> pg_backend_pid()
 ORDER BY state_change;

\echo '== 3. Blocking chains (who is blocking whom)'
SELECT blocked.pid AS blocked_pid, left(blocked.query, 120) AS blocked_query,
       blocking.pid AS blocking_pid, blocking.state AS blocking_state,
       now() - blocking.xact_start AS blocking_xact_age, left(blocking.query, 120) AS blocking_query
  FROM pg_stat_activity blocked
  JOIN LATERAL unnest(pg_blocking_pids(blocked.pid)) AS b(pid) ON true
  JOIN pg_stat_activity blocking ON blocking.pid = b.pid
 ORDER BY blocking_xact_age DESC NULLS LAST;

\echo '== 4. Locks held or awaited on the tables the concurrent-index migrations touch'
-- venue_manager_staff composite-FK migrations: manager_profile (core.staff_profile and core.venue_manager_staff were dropped
-- by §84 C5, DropCoreWorkspaceCopies1786724500000; a ::regclass cast of a dropped name would abort the script).
-- Index fix (OutboxClaimIndexes1786721440000, RefreshTokenReplacedByIndex1786721450000): email_outbox, push_delivery,
-- refresh_token, login_history; RefreshTokenLiveFamilyIndex1786724340000: refresh_token; NotificationUnreadUserIndex1786724350000:
-- notification. A long transaction holding ANY lock on one of these makes the concurrent
-- build wait (sections 1 and 2 show it).
SELECT a.pid, a.state, l.relation::regclass AS relation, l.mode, l.granted,
       now() - a.query_start AS query_age, left(a.query, 120) AS query
  FROM pg_locks l
  JOIN pg_stat_activity a ON a.pid = l.pid
 WHERE l.relation IN ('core.manager_profile'::regclass, 'core.email_outbox'::regclass, 'core.push_delivery'::regclass,
                      'core.refresh_token'::regclass, 'core.login_history'::regclass,
                      'core.notification'::regclass)
   AND a.pid <> pg_backend_pid()
 ORDER BY l.granted, query_age DESC NULLS LAST;

\echo '== 4b. Size of the tables the index fix builds on (a concurrent build reads the whole table twice)'
SELECT c.oid::regclass AS relation, pg_size_pretty(pg_table_size(c.oid)) AS table_size, c.reltuples::bigint AS estimated_rows
  FROM pg_class c
 WHERE c.oid IN ('core.email_outbox'::regclass, 'core.push_delivery'::regclass,
                 'core.refresh_token'::regclass, 'core.login_history'::regclass,
                 'core.notification'::regclass)
 ORDER BY pg_table_size(c.oid) DESC;

\echo '== 5. Concurrent index builds already in progress'
SELECT p.pid, p.relid::regclass AS relation, p.phase, p.blocks_done, p.blocks_total,
       now() - a.query_start AS running_for
  FROM pg_stat_progress_create_index p
  JOIN pg_stat_activity a ON a.pid = p.pid;

\echo '== 6. INVALID indexes left by a failed concurrent build (must be empty before a rerun, or the migration clears them)'
SELECT indexrelid::regclass AS invalid_index, indrelid::regclass AS table_name
  FROM pg_index
 WHERE NOT indisvalid;
