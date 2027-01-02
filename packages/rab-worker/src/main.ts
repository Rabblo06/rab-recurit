import { releaseEarlyBootSignalGuard } from '@rab/server/engine/utils/early-boot-signal-guard'; // MUST stay the first import
import 'dotenv/config';
import '@rab/server/engine/worker-shared/one-url-env'; // One-URL plan §2: derive only; the Worker never bootstraps
import '@rab/server/instrument';

import { Logger as NestLogger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Worker } from 'bullmq';
import Redis from 'ioredis';
import { hostname } from 'node:os';
import { performance } from 'node:perf_hooks';
import type { Client as PgClient } from 'pg';
import { DataSource } from 'typeorm';

import { AuditService } from '@rab/server/engine/core-modules/audit/audit.service';
import { EmailOutboxService } from '@rab/server/engine/core-modules/email/email-outbox.service';
import { EmailQueueService } from '@rab/server/engine/core-modules/email/email-queue.service';
import { EmailService } from '@rab/server/engine/core-modules/email/email.service';
import { EnvironmentService } from '@rab/server/engine/core-modules/environment/environment.service';
import { PushDeviceService } from '@rab/server/engine/core-modules/push/push-device.service';
import { PushQueueService } from '@rab/server/engine/core-modules/push/push-queue.service';
import { PushService } from '@rab/server/engine/core-modules/push/push.service';
import { SecretEncryptionService } from '@rab/server/engine/core-modules/secret-encryption/secret-encryption.service';
import { RealtimeEventService } from '@rab/server/engine/core-modules/realtime/realtime-event.service';
import { FileService } from '@rab/server/engine/core-modules/storage/file.service';
import { TenantContextService } from '@rab/server/engine/core-modules/tenant/tenant-context.service';
import { assertRuntimeDbRole } from '@rab/server/engine/utils/assert-runtime-db-role';
import { assertHwsStartupInvariants } from '@rab/server/database/typeorm/core/hws-startup-guard';
import { assertRuntimeDatabaseIdentity } from '@rab/server/database/typeorm/core/runtime-database-guard';
import { isProductionProcess, runDatabaseBootGates } from '@rab/server/database/boot-checks/database-boot-gates';
import { coreDataSourceOptions } from '@rab/server/database/typeorm/core/core.datasource';
import { installSessionRoleResetOnDataSource } from '@rab/server/database/postgres/session-role-reset';
import { securityReady, startSecurityPostureMonitoring } from '@rab/server/engine/core-modules/health/security-readiness';
import { assertRuntimeSearchPathPinned, createPgClient, createPgDataSource, pgClientConfig, probePgSessionAffinity, resolvePgEnvironmentCached, runtimeSearchPathPinned, setPgProcessRole } from '@rab/server/database/postgres/index';
import { AttendanceQrService } from '@rab/server/modules/attendance/services/attendance-qr.service';
import { QrImageService } from '@rab/server/modules/attendance/services/qr-image.service';
import { NotificationService } from '@rab/server/modules/notification/services/notification.service';
import { StorageReconcileCommand } from '@rab/server/command/storage-reconcile.command';
import {
  WORKSPACE_DAILY_CHECKS_CYCLE_DURATIONS_KEY,
  WORKSPACE_DAILY_CHECKS_HEARTBEAT_KEY,
  WORKSPACE_DAILY_CHECKS_STATS_KEY,
  WORKER_CYCLE_DURATIONS_KEY,
  WORKER_HEARTBEAT_KEY,
  WORKER_HEARTBEAT_TTL_SECONDS,
  WORKER_SCAN_TICKS_KEY,
  WORKER_STATS_KEY,
} from '@rab/server/engine/worker-shared/heartbeat.constants';
import { SHIFT_STATEMENT_QUEUE_NAME, ShiftStatementJobData } from '@rab/server/modules/payroll/constants/shift-statement';
import { boundedPublish, createQueueProducerConnection, QUEUE_PRODUCER_REDIS_OPTIONS } from '@rab/server/engine/worker-shared/queue-producer-connection';
import { maskRedisSecrets, QUEUE_CONNECTION_REDIS_OPTIONS, queueRedisUrl, redisProductionWarnings } from '@rab/server/engine/worker-shared/redis-connection-profiles';
import { retiredSecondFactorSettingsWarning } from '@rab/server/engine/worker-shared/retired-second-factor-settings';
import { parseWorkerShutdownTimeoutMs, WORKER_SHUTDOWN_HARD_EXIT_MARGIN_MS } from '@rab/server/engine/worker-shared/worker-shutdown-timeout.contract';
import { ReconnectingPgClient } from './core/database/reconnecting-pg-client';
import { BoundedProducerQueue } from './core/runtime/bounded-producer-queue';
import { createInstanceHeartbeat } from './core/runtime/instance-heartbeat';
import { resolveWatchdogStaleMs, startEventLoopWatchdog } from './core/runtime/event-loop-watchdog';
import { isOwnerPasswordMismatch, retryWhileOwnerPasswordStale } from './core/runtime/owner-login-wait';
import {
  BOOT_RESTART_DELAY_MS,
  BootRefusal,
  BootRestart,
  classifyBootFailure,
  createRefusalHold,
  OWNER_LOGIN_RETRY_MS,
  probeRedisOnce,
  retryTransientBootStep,
  SlowBootWait,
  startGatedWorkers,
} from './core/runtime/boot-supervisor';
import { enforceRuntimeIsolation } from './core/runtime/runtime-isolation';
import { type EmptyDatabaseClock, resolveEmptyDatabaseWaitMs, resolveSchemaWaitMs, waitForWorkerSchemaOn } from './core/runtime/schema-wait';
import { startWorkspaceDailyCheckLoops } from './queues/rab-maintenance/workspace-daily-checks.loops';
import { WORKER_SCAN_CONCURRENCY, WorkerRuntime } from './core/runtime/worker-runtime';
import { describeWorkerPoolDemand, workerPoolDemand } from './core/runtime/pool-demand';
import { WORKSPACE_DISCOVERY_CONCURRENCY } from './core/database/workspace-discovery';
import type { ScanLock } from './core/locking/scan-lock';
import { BullmqScheduler, closeWorkersBounded, createConsumerWorkers, firstRunDelayFromStamp, registerIntervalScans, startBullmqScheduler } from './core/scheduler/bullmq-scheduler';
import { dailyScansMissingStamp, recordDailyFirstSeen } from './core/scheduler/daily-first-seen';
import { redisClusterIntervalLease } from './core/scheduler/cluster-interval-lease';
import { ProcessorExplorer, ProcessorRegistrationError, validateHandlerRegistry } from './core/scheduler/processor-explorer';
import { pdfNativeMemoryPlan, prewarmRenderPool } from './queues/rab-reports/native/runtime/render-pool';
import { describePdfRendering, retiredPdfRendererWarning } from './queues/rab-reports/render-pdf.util';
import { assertQueueRegistryValid, CONSUMER_QUEUES, LEGACY_BULL_PREFIX } from './core/scheduler/queue-registry';
import { logLegacyRepeatableReport } from './core/scheduler/legacy-repeatable-check';
import { buildSchedulerPlan, resolveWorkerSchedulerRole } from './core/scheduler/scheduler-plan';
import { RedisPreflightError } from './core/scheduler/redis-preflight';
import { SCAN_JOBS } from './core/scheduler/scan-jobs';
import { COMBINED_SHIFT_SCAN_JOB, combinedMemberLock, createCombinedShiftScan, withCombinedShiftScan } from './queues/rab-shifts/shift-scan-combined.job';
import { WorkerDependencies } from './core/scheduler/worker-dependencies';
import { DispatchCoordinator } from './core/wake/dispatch-coordinator';
import { DispatchWakeListener } from './core/wake/dispatch-listener';
import { createNotificationQueueMonitor, NotificationQueueMonitor } from './core/wake/notification-queue-monitor';
import { AuditShipSweeper, auditShipSweepIntervalMs } from './core/audit-ship/audit-ship-sweep';
import { runScopedForOrg } from './core/database/scoped-job';
import { resolveBusinessScanPlanning } from '@rab/server/engine/worker-shared/business-scan-planning.contract';
import { resolveInviteAutoDeleteEnabled } from './queues/rab-maintenance/account-invite-cleanup.job';
import { buildDispatchBindings, DISPATCH_SCAN_JOBS, resolveDispatchConfig, withGlobalDispatch } from './core/wake/dispatch-wiring';
import { WorkerModule } from './worker.module';
import { WORKER_DIRECT_POOL_MAX_BUDGET } from '@rab/server/database/runtime/connection-budget';
import { registerDataSourcePoolMetrics } from '@rab/server/database/runtime/database-metrics';
import { AiTitleService } from '@rab/server/modules/ai/services/ai-title.service';
import { AiTurnRunnerService } from '@rab/server/modules/ai/services/ai-turn-runner.service';
import { TimerTriggerQueueService } from '@rab/server/engine/core-modules/timer-trigger/timer-trigger-queue.service';
import { redisTimerTriggerOutcomeRecorder } from './queues/rab-timer-triggers/timer-trigger-arming';

/**
 * ONE `rab-worker` process, multiple job categories — its own deployable
 * package (`packages/rab-worker`), separate from `rab-server` (this file
 * used to be `rab-server/src/queue-worker/main.ts`; that directory no
 * longer exists — see docs/HANDOFF.md for the migration). Shared engine +
 * domain code is imported from `@rab/server`'s compiled output (see that
 * package's own `package.json` `exports` map), never duplicated: there is
 * exactly ONE `TenantContextService`, ONE set of TypeORM entity classes,
 * ONE `NotificationService`, used identically by both processes.
 *
 * Deploys as a separate runtime from the API (same monorepo, different
 * package, different container command), never merged into request
 * handling, so nothing here competes with an HTTP request for CPU/DB-pool
 * budget. This file only bootstraps and coordinates; every category's
 * actual logic lives in its own `queues/rab-<domain>/*.job.ts` file, and
 * every business rule lives in the shared services the API also uses
 * (`WorkerModule` imports them; nothing here re-implements one).
 *
 * Worker credential isolation checkpoint (P2/P3, updated for Phase D): this process authenticates to
 * PostgreSQL only as a restricted, RLS-bound runtime login — `crewflow_app` (the API's identity) or
 * `crewflow_worker` (Phase D: a member of `crewflow_app` WITH INHERIT TRUE, SET FALSE, and the only
 * holder of the dispatch-claim grants). `assertRuntimeDbRole` accepts either under
 * `WORKER_CLAIM_MODE=per_scope` and ONLY `crewflow_worker` under `global` (assert-runtime-db-role.ts);
 * neither is an owner or BYPASSRLS role. It never reads, requires or initialises
 * `DATABASE_URL_UNPOOLED`. Two connections, one identity (whichever of the two it is):
 * `runtimeDataSource` (pooled, via the shared TypeORM module) for discovery,
 * scans and most cycles; `directDataSource` (a direct connection) only where a session advisory
 * lock needs connection affinity (final timesheet, shift-report scheduler). Workspace discovery
 * reads `core.worker_list_workspaces`, a narrow SECURITY DEFINER function (owned by the separate
 * NOLOGIN `rab_secure_owner`, granted EXECUTE to `crewflow_app`, which `crewflow_worker` inherits); token cleanup runs through
 * `core.worker_cleanup_auth_tokens` the same way. Neither function returns or touches a staff,
 * business or identity row. Account-invite cleanup and storage reconciliation's catalogue
 * enumeration also now run on `runtimeDataSource` — both were audited and found to need only
 * ordinary grants (never ownership or DDL), confirmed empirically before this move.
 *
 * Workspace schema provisioning (the one DDL-performing operation) no longer runs here (Part C4, owner decision
 * 2026-12-11): a workspace schema is built only on the server, inside its owner's own create request, and a FAILED or
 * stranded one is retried only by its owner. The Worker keeps the two daily, report-only workspace checks (schema drift,
 * core orphans), each on its own short-lived session that acts as `crewflow` (SET ROLE), from
 * queues/rab-maintenance/workspace-daily-checks.loops.ts. This process never reads `DATABASE_URL_UNPOOLED`.
 *
 * Business mutations (an email send, a shift reminder, a no-show flag, an offer
 * expiry, a report, a replacement request, a cancellation follow-up) run
 * through `TenantContextService` as the runtime login (above), bound to that SPECIFIC row's
 * real organisation/workspace — see `core/database/scoped-job.ts`. A job's
 * Redis/queue payload is never treated as authorisation: every job reloads
 * the authoritative row first.
 *
 * Lifecycle: no loop overlaps itself; on SIGTERM/SIGINT the worker stops
 * scheduling, lets BullMQ finish its active email jobs, waits (bounded) for
 * in-flight cycles — including a PDF render — and only then closes
 * Nest, Postgres and Redis. Report jobs hold per-report session advisory
 * locks, which Postgres releases automatically if the process is killed
 * before it can drain, so a hard kill can never wedge a report.
 */
const HEARTBEAT_INTERVAL_MS = 15_000;
// The scan intervals (19 when they moved; AI Phase 1 later appended `ai-retention`, now 20 — and the reasoning behind each
// cadence: 2 s dispatchers that back the request-time fast path, 1–5 min monitors, 24 h housekeeping, env-driven cleanups)
// and the consumer concurrencies (5 / 10 / 2 when they moved; AI Phase 1 added `rab-ai`, 4) moved VERBATIM to core/scheduler/scan-jobs.ts and core/scheduler/queue-registry.ts — the single registry both scheduler
// modes read, so interval mode and bullmq mode can never disagree about a cadence or a stats key.
// How long SIGTERM waits for in-flight cycles (a PDF render is seconds) before giving up and exiting anyway: XR-10,
// WORKER_SHUTDOWN_TIMEOUT_MS, default 30 000 ms, bounded 1 000..34 000 so the drain plus the hard-exit margin end inside the
// 45 s stop_grace_period (engine/worker-shared/worker-shutdown-timeout.contract.ts). Resolved once at boot, fail closed.
/**
 * Phase B (P6): explicit ceiling of `directDataSource` (it used to have none, so pg's default 10 applied, unrelated to the
 * runtime pool's setting). Holders, from the code: the five lock-holding scans (shift-report-scheduler, final-timesheet,
 * login-handoff-cleanup, outbox-retention, ai-retention) each pin at most ONE direct connection at a time for the length
 * of their lock, plus the brief discovery page transaction shift-report-scheduler and final-timesheet run on it before
 * taking a lock. 5 + 1 spare = 6. The value is the connection budget's own constant (connection-budget.ts), so the
 * startup budget check and this pool can never disagree. The scan lock and the storage-reconcile lock use their own
 * dedicated connections, not this pool.
 */
const WORKER_DIRECT_POOL_MAX = WORKER_DIRECT_POOL_MAX_BUDGET;

/**
 * Idle-quiet D (core/runtime/boot-supervisor.ts): a refused start-up no longer exits. Exiting made the restart policy re-run
 * the whole start-up, database checks included, about once a minute, forever. The hold logs nothing more, closes whatever
 * the start-up had opened (registered with `onRefusal` as each resource is created) and keeps the process up, idle and
 * unhealthy, until an operator restarts it.
 */
const refusalHold = createRefusalHold();

/**
 * Refuses to start: prints ONE sanitised reason, then unwinds to the refusal hold (never returns). A refusal is never
 * retried: an identity mismatch, posture drift, a forbidden variable, a bad configuration and every unknown error stay
 * final. Only `bootStep` retries, and only a database or Redis that is not reachable yet.
 */
function refuseStartup(error: unknown): never {
  if (error instanceof BootRefusal || error instanceof BootRestart) throw error; // already logged once
  const message = error instanceof Error ? error.message : 'unknown error';
  const prefix =
    error instanceof Error && error.name === 'RuntimeDbError'
      ? '[runtime-db-guard] refused: '
      : error instanceof Error && error.name === 'RuntimeSearchPathPinError'
        ? '[search-path-pin] refused: '
      : error instanceof Error && error.name === 'HwsStartupError'
        ? '[hws-startup-guard] refused: '
        : error instanceof Error && (error.name === 'PgConfigError' || error.name === 'PgSessionProbeError')
          ? '[pg-config] refused: '
        : error instanceof ProcessorRegistrationError || error instanceof RedisPreflightError
          ? '[worker-scheduler] refused: '
          : error instanceof Error && error.name === 'DispatchConfigError'
            ? '[worker-dispatch] refused: '
            : error instanceof Error && error.name === 'TimerTriggerConfigError'
              ? '[worker-timer-triggers] refused: '
            : error instanceof Error && error.name === 'InviteAutoDeleteConfigError'
              ? '[worker-retention] refused: '
            : error instanceof Error && error.name === 'ProvisioningIdentityError'
              ? '[workspace-daily-checks] refused: '
            : error instanceof Error && error.name === 'WatchdogConfigError'
              ? '[worker-watchdog] refused: '
            : error instanceof Error && error.name === 'RuntimeIsolationError'
              ? '[worker-isolation] refused: '
            : error instanceof Error && (error.name === 'SchemaWaitConfigError' || error.name === 'SchemaCompatibilityError')
              ? '[worker-schema-wait] refused: '
            : error instanceof Error && error.name === 'PdfNativeMemoryBudgetError'
              ? '[worker-pdf] refused: '
            : error instanceof Error && error.name === 'WorkerShutdownTimeoutError'
              ? '[worker-shutdown] refused: '
              : '';
  // eslint-disable-next-line no-console
  console.error(`${prefix}${message}`);
  throw new BootRefusal(error);
}

/**
 * A start-up step that needs PostgreSQL or Redis (idle-quiet D). Not reachable yet (refused, reset, timed out, 57P0x, 53300,
 * 08xxx, a Neon quota / compute error, Redis loading or closed): THIS step alone is retried in-process, 1 s doubling to 60 s,
 * one line per attempt, forever; the steps before it are not re-run. Anything else is a refusal (refuseStartup).
 */
function bootStep<T>(step: string, run: () => Promise<T>, slow?: SlowBootWait): Promise<T> {
  return retryTransientBootStep(step, run, { slow, stopped: () => refusalHold.held }).catch(refuseStartup);
}

/**
 * The Worker's bounded wait for "schema current" (core/runtime/schema-wait.ts), on one short-lived boot-gate connection of
 * its own login, with the same expected-migration list and policy the pending-migration boot gate uses.
 */
/**
 * BUG-020: the empty-database wait's clock, at module scope so every re-run of the 'schema wait' step (bootStep after a
 * transient error) shares it: the CREWFLOW_WORKER_EMPTY_DB_WAIT_SECONDS limit is a hard total, never restarted. Monotonic.
 */
const emptyDatabaseClock: EmptyDatabaseClock = { firstSeenAt: null };

async function waitForWorkerSchema(pg: ReturnType<typeof resolvePgEnvironmentCached>): Promise<void> {
  const maxWaitMs = resolveSchemaWaitMs(process.env);
  const emptyDatabaseWaitMs = resolveEmptyDatabaseWaitMs(process.env);
  const dataSource = createPgDataSource(
    pg,
    { endpoint: 'primary', purpose: 'boot-gates', max: 1 },
    {
      name: 'worker-schema-wait',
      entities: [],
      subscribers: [],
      logging: false,
      migrations: coreDataSourceOptions.migrations,
      migrationsTableName: coreDataSourceOptions.migrationsTableName,
    },
  );
  await dataSource.initialize();
  try {
    const expected = dataSource.migrations.map((m) => m.name ?? m.constructor.name);
    const production = isProductionProcess('worker', process.env);
    // O3 T8a-WORKER: the same check gate 7 makes for the Worker, WITH the C3 upgrade evidence (schema-wait.ts
    // checkWorkerSchema) — so after a failed upgrade the wait lets the Worker start exactly when gate 7 does.
    await waitForWorkerSchemaOn((sql, params) => dataSource.query(sql, params) as Promise<unknown[]>, {
      expected,
      production,
      maxWaitMs,
      // BUG-020: a still-EMPTY database (no ledger, the API has not created the schema yet) is waited for, bounded; a limit
      // of 0 is no wait. Everything else is refused exactly as before (schema-wait.ts).
      emptyDatabaseWait: { maxWaitMs: emptyDatabaseWaitMs, clock: emptyDatabaseClock },
      now: () => performance.now(),
      // eslint-disable-next-line no-console
      log: (line) => console.log(line),
    });
  } finally {
    await dataSource.destroy().catch(() => undefined);
  }
}

async function bootstrap(): Promise<void> {
  // Phase B (B1): this is the Worker jobs process (application_name `crewflow-worker…`; a transaction-pooler URL shape is
  // refused because it holds session advisory locks). Declared before any DataSource exists; the configuration
  // (PG_DATABASE_URL, legacy names, URL policy, TLS) is refused here, before anything connects.
  setPgProcessRole('worker');
  const pg = (() => {
    try {
      return resolvePgEnvironmentCached(process.env, { processRole: 'worker' });
    } catch (error) {
      return refuseStartup(error);
    }
  })();
  // Owner-login architecture (no root launcher): the Worker itself now reports the container isolation it received (H6,
  // CREWFLOW_RUNTIME_ISOLATION warn|enforce) and runs the event-loop watchdog the launcher used to provide (a stalled
  // event loop is SIGKILLed so the restart policy replaces it; refused as PID 1, where the kernel ignores the kill — run
  // the container with init: true). Both before any connection.
  try {
    enforceRuntimeIsolation(process.env, console);
    startEventLoopWatchdog({ staleMs: resolveWatchdogStaleMs(process.env) });
  } catch (error) {
    refuseStartup(error);
  }
  // RUNTIME boundary: the database identity (both the application and owner-role connections) is verified BEFORE any
  // queue consumer, connection or job starts.
  // DB-SETUP §4: after an APP_SECRET rotation the API resets crewflow_owner's password on its next start; until then this
  // first login fails with 28P01. That one failure is retried, bounded (120 s, one fixed message; past the bound it logs its
  // own message once and the step keeps waiting, see below); anything else refuses at once. Every boot gate below still
  // runs after it succeeds.
  // Idle-quiet D: an unreachable database is waited for in-process (bootStep). A 28P01 that outlasts the owner-password wait's
  // own 120 s bound (its expiry message is logged once) no longer exits: on a platform that ignores depends_on, db-setup may
  // simply not have run yet, so the identity step keeps waiting, every 5 min (security review F6 of #383: not every minute,
  // which would keep the database awake), one line per attempt, and recovers by itself once crewflow_owner logs in. Every
  // identity / marker / environment refusal is still final.
  let ownerPasswordWaitExpired = false;
  await bootStep(
    'database identity',
    () =>
      ownerPasswordWaitExpired
        ? assertRuntimeDatabaseIdentity('worker')
        : retryWhileOwnerPasswordStale(() => assertRuntimeDatabaseIdentity('worker'), {
            exit: () => {
              ownerPasswordWaitExpired = true;
              throw Object.assign(new Error('crewflow_owner login still refused after the owner-password wait'), { driverCode: '28P01' });
            },
          }),
    { when: isOwnerPasswordMismatch, reason: 'crewflow_owner login refused (db-setup may not have stored its password yet)', delayMs: OWNER_LOGIN_RETRY_MS },
  );
  // Owner-login architecture: the Worker NEVER migrates (the API start or the release step does). While the only schema
  // finding is "pending" — that migration still running — it waits, bounded (CREWFLOW_WORKER_SCHEMA_WAIT_SECONDS), instead
  // of the boot gate refusing it; anything else is refused exactly as before, by the wait or by the boot gates below.
  // BUG-020: a database that is still EMPTY (db-setup ran, the API has not created the schema yet) is waited for too, for
  // at most CREWFLOW_WORKER_EMPTY_DB_WAIT_SECONDS in total (default and ceiling 600); past it the Worker refuses, one line.
  await bootStep('schema wait', () => waitForWorkerSchema(pg));
  // ---- Phase B (A2): database boot gates (role, version, extensions, deployment identity, FORCE RLS, TLS, pending
  // migrations), before any queue consumer or pool. ----
  // Idle-quiet D: one attempt per call (the gates' own bounded retry would otherwise nest inside bootStep's backoff); an
  // unreachable database comes back as a 'connect' gate error carrying the driver code, which bootStep retries.
  const gateReport = await bootStep('database boot gates', () => runDatabaseBootGates('worker', { retry: { attempts: 1 } }));
  // ---- end Phase B (A2) ----
  // Phase B (P4): the session-lock connection must be session-stable — a live two-connection probe (pg-session-probe.ts),
  // run even when PG_DATABASE_URL_IS_DIRECT=true. Strong evidence, not proof; the URL denylist already ran above.
  await bootStep('session-lock probe', () =>
    probePgSessionAffinity(pgClientConfig(pg, { endpoint: 'lock', purpose: 'probe', statementTimeoutMs: 5_000, queryTimeoutMs: 5_000 }), {
      label: 'the Worker session-lock connection',
    }),
  );
  const logger = new NestLogger('RabWorker');
  // Step 6, owner decision 5d: a production Redis without a password (private network only) or with a short password warns.
  for (const warning of redisProductionWarnings(process.env)) logger.warn(warning);
  // Owner rules R.1 (26 Dec): a retired server-wide second-factor switch still set is a warning, never a refusal.
  const retiredSecondFactorWarning = retiredSecondFactorSettingsWarning(process.env);
  if (retiredSecondFactorWarning) logger.warn(retiredSecondFactorWarning);

  // Trimmed like queueRedisUrl() trims, so a trailing newline in a secret file never looks like a separate queue Redis.
  const redisUrl = process.env.REDIS_URL?.trim();
  if (!redisUrl) {
    refuseStartup(new Error('REDIS_URL is required — the worker must not start without it'));
  }

  // Idle-quiet D: wait for Redis with a fail-fast probe client (no offline queue, no reconnect of its own) and bootStep's
  // backoff. The main client below queues commands while disconnected, so its ping would hang without a word.
  // Step 6: REDIS_URL keeps the Worker's coordination state (heartbeats, stats, scan ticks and outcomes, leases, scheduler
  // status: every reader of those, in the API and here, uses REDIS_URL) and the realtime PUBLISH. The QUEUE Redis
  // (REDIS_QUEUE_URL when set, else the same REDIS_URL) holds BullMQ only: consumer and scan queues, job schedulers, wakes.
  const queueUrl = queueRedisUrl(process.env);
  await bootStep('redis', () => probeRedisOnce(() => new Redis(redisUrl, { ...QUEUE_PRODUCER_REDIS_OPTIONS, lazyConnect: true, retryStrategy: () => null })));
  if (queueUrl !== redisUrl) {
    await bootStep('queue redis', () => probeRedisOnce(() => new Redis(queueUrl, { ...QUEUE_PRODUCER_REDIS_OPTIONS, lazyConnect: true, retryStrategy: () => null })));
  }
  // Profile (b): BullMQ needs maxRetriesPerRequest null on Worker connections; enableReadyCheck waits for the AOF load.
  const redis = new Redis(redisUrl, { ...QUEUE_CONNECTION_REDIS_OPTIONS });
  refusalHold.onRefusal(() => redis.disconnect());
  await redis.ping();
  // The BullMQ connection: the same client when REDIS_QUEUE_URL is unset (today's single Redis), else its own (profile b).
  const queueRedis = queueUrl === redisUrl ? redis : new Redis(queueUrl, { ...QUEUE_CONNECTION_REDIS_OPTIONS });
  if (queueRedis !== redis) {
    refusalHold.onRefusal(() => queueRedis.disconnect());
    await queueRedis.ping();
  }
  // Realtime outbox publisher — ITS OWN connection (`.duplicate()`, ioredis's own documented way
  // to clone a client's connection options into an independent connection), never the BullMQ/
  // heartbeat `redis` above. Not because PUBLISH itself needs isolation (it's an ordinary command,
  // safe on any connection) — it's kept separate so this job's connection lifecycle (and any future
  // retry/backoff tuning specific to Pub/Sub) never couples to BullMQ's own connection semantics.
  // Lead follow-up (C-report §6.1): a FAIL-FAST client (no offline queue, bounded commandTimeout — Agent C's
  // QUEUE_PRODUCER_REDIS_OPTIONS) instead of `redis.duplicate()` (which inherited `maxRetriesPerRequest: null` + the offline
  // queue: a PUBLISH during an outage hung, wedging the publisher, then flushed late after a re-claim). A failed PUBLISH
  // marks the event `retry` (fenced on its claim token, 15 s backoff) and the cycle moves on.
  const realtimePublisherRedis = new Redis(redisUrl, { ...QUEUE_PRODUCER_REDIS_OPTIONS });
  // ioredis reconnects on its own; without a listener every failed reconnect during a Redis outage printed
  // "[ioredis] Unhandled error event" (found by the Lane A outage harness). A failed PUBLISH still fails its cycle.
  realtimePublisherRedis.on('error', () => undefined);
  refusalHold.onRefusal(() => realtimePublisherRedis.disconnect());
  // D-Q1 missed-tick record (rab:worker:scan-ticks): best-effort writes on their own fail-fast client (same options).
  const scanTicksRedis = new Redis(redisUrl, { ...QUEUE_PRODUCER_REDIS_OPTIONS });
  scanTicksRedis.on('error', () => undefined);
  refusalHold.onRefusal(() => scanTicksRedis.disconnect());

  // abortOnError false: Nest's default calls process.exit(1) itself when TypeORM cannot connect (after TypeORM's own retries).
  // Not retried in-process (security review F3 of #383): the providers of a failed attempt cannot be closed. A transient
  // failure holds (unhealthy, idle, everything closed) and exits after BOOT_RESTART_DELAY_MS, so a fresh process starts and
  // waits in-process at the steps above; at most one restart per delay. Anything else is a refusal.
  const appContext = await NestFactory.createApplicationContext(WorkerModule, { logger: ['error', 'warn', 'log'], abortOnError: false }).catch(
    (error: unknown) => {
      if (classifyBootFailure(error) === 'transient') {
        // eslint-disable-next-line no-console
        console.error(
          `[worker-boot] application context: not reachable (${error instanceof Error ? error.name : 'unknown error'}); the Worker holds, unhealthy and running no job, and restarts in ${BOOT_RESTART_DELAY_MS / 1000} s`,
        );
        throw new BootRestart(error);
      }
      return refuseStartup(error);
    },
  );
  refusalHold.onRefusal(() => appContext.close());
  // The worker's tenant-scoped work runs on this DataSource — it must be the restricted, RLS-bound role, exactly like the API.
  // Worker credential isolation checkpoint: the worker authenticates as a restricted runtime login — `crewflow_app` (like the
  // API) or, since Phase D, `crewflow_worker` (inherits crewflow_app; REQUIRED under WORKER_CLAIM_MODE=global) — checked by
  // assertRuntimeDbRole below. Two pools, one identity, NEITHER of which is ever the privileged `DATABASE_URL_UNPOOLED`
  // identity — see this file's own top doc comment.
  //   runtimeDataSource — pooled runtime login (via the shared TypeORM module). Discovery, scans, token/invite
  //                       cleanup, storage-catalogue enumeration, email.
  //   directDataSource  — direct connection, same login (the factory's lock endpoint: PG_DATABASE_URL; the Worker refuses
  //                       the legacy DATABASE_DIRECT_URL / DATABASE_URL, never-in-runtime-env.ts). Used ONLY where a session advisory lock
  //                       needs connection affinity (the five lock-holding scans).
  const runtimeDataSource = appContext.get(DataSource);
  await bootStep('runtime role check', () => assertRuntimeDbRole(runtimeDataSource, 'worker'));
  // H144 (a): the runtime pool's sessions must really start with the search_path pin (a pooler may drop startup options).
  await bootStep('runtime search_path pin', () => assertRuntimeSearchPathPinned('Worker runtime pool', (sql) => runtimeDataSource.query(sql)));
  // Owner-login architecture (Agent 3's pool safety): this pool comes from TypeOrmModule.forRoot, not the connection
  // factory, so RESET ROLE on checkout is installed here explicitly (idempotent).
  installSessionRoleResetOnDataSource(runtimeDataSource);
  // Owner decision 2026-11-05 ("the Worker starts too, like Twenty"): after a failed upgrade gate 7 accepts an in-order
  // pending tail on a stopped UPGRADE for the Worker and logs the ONE loud partly-upgraded WARNING naming the first pending
  // migration (above, `[db-boot-gates] WARNING`); every consumer and scan then starts normally — a job that needs the
  // missing schema fails and retries under its own rules.
  // Agent 3's external security audit sink and semantic posture monitor (boot baseline from the gates above). An invalid
  // audit-sink configuration refuses to start; posture drift is acted on below, once the runtime exists.
  const securityMonitoring = (() => {
    try {
      const monitoring = startSecurityPostureMonitoring({ dataSource: runtimeDataSource, baseline: gateReport.semanticBaseline, processLabel: 'worker process' });
      refusalHold.onRefusal(() => monitoring.stop());
      return monitoring;
    } catch (error) {
      return refuseStartup(error);
    }
  })();
  // HWS runtime cutover (Part 26): same invariant check as the API (same coreDataSourceOptions, same TenantContextService),
  // run against the worker's own runtimeDataSource — it's the one whose entity metadata and migrationsTableName matter.
  // Part C4: on every start (HWS is the only mode).
  await bootStep('HWS invariants', () => assertHwsStartupInvariants(runtimeDataSource));
  // Phase B: same timeouts as before (30 s statement and query, 10 s connect, keep-alive), now from the factory, with an
  // explicit TLS object, application_name `crewflow-worker-lock`, idle-in-transaction timeout and an explicit max.
  const directDataSource = createPgDataSource(
    pg,
    // Recruit §8 (S8-2): the same session search_path as the runtime pool (runtime-search-path.ts).
    { endpoint: 'lock', purpose: 'lock', max: WORKER_DIRECT_POOL_MAX, pinnedSearchPath: runtimeSearchPathPinned() },
    { schema: 'core', entities: [], synchronize: false },
  );
  await bootStep('session-lock pool', () => directDataSource.initialize());
  refusalHold.onRefusal(() => directDataSource.destroy());
  // Phase B (B5): pool metrics for the session-lock pool (internal metrics only; no credential, no tenant data).
  registerDataSourcePoolMetrics('worker-direct', directDataSource);
  await bootStep('session-lock role check', () => assertRuntimeDbRole(directDataSource, 'worker-direct'));
  // H144 (a): the same boot check on the direct session-lock pool.
  await bootStep('session-lock search_path pin', () => assertRuntimeSearchPathPinned('Worker session-lock pool', (sql) => directDataSource.query(sql)));

  const environmentService = appContext.get(EnvironmentService);
  const schedulerMode = environmentService.get('WORKER_SCHEDULER');
  // O3 C2 (owner decision 2026-11-05, "exactly like Twenty"): interval (development/test only) | register (bullmq, this
  // Worker registers the schedulers — development) | consume (bullmq + DISABLE_CRON_JOBS_REGISTRATION=true — production:
  // the API registers them at start-up; this Worker never upserts/removes one and never starts an interval timer).
  // Re-checked here, fail closed, behind env.validation.ts.
  const schedulerRole = (() => {
    try {
      return resolveWorkerSchedulerRole({ get: (key: string) => environmentService.get(key as never) });
    } catch (error) {
      return refuseStartup(error);
    }
  })();
  const realtimePublish = (channel: string, message: string) =>
    boundedPublish(realtimePublisherRedis, 'realtime publish', () => realtimePublisherRedis.publish(channel, message));
  // Approved Shift Statement producer (legacy `bull` prefix): the dispatcher adapter publishes through it.
  // Lead follow-up (C-report §6.1): its OWN fail-fast producer connection (never the blocking main `redis`) and a bounded
  // `add`: a publish that cannot reach Redis rejects within seconds; the dispatcher counts `publishFailed` and the committed
  // claim is re-queued by its lease (per_scope) / re-claimed via its pointer (global) — the runner is never wedged.
  const shiftStatementQueue = new BoundedProducerQueue<ShiftStatementJobData>(
    SHIFT_STATEMENT_QUEUE_NAME,
    createQueueProducerConnection(queueUrl),
    'shift-statement publish',
    (queue, reason) => logger.warn(`fair ticket unavailable on ${queue}, published without a priority (FIFO): ${maskRedisSecrets(reason)}`),
  );
  appContext.get(WorkerDependencies).provide({
    logger,
    runtimeDataSource,
    directDataSource,
    tenantContext: appContext.get(TenantContextService),
    auditService: appContext.get(AuditService),
    notificationService: appContext.get(NotificationService),
    environmentService,
    realtimeEventService: appContext.get(RealtimeEventService),
    emailService: appContext.get(EmailService),
    emailQueue: appContext.get(EmailQueueService),
    emailOutboxService: appContext.get(EmailOutboxService),
    pushService: appContext.get(PushService),
    pushQueue: appContext.get(PushQueueService),
    pushDeviceService: appContext.get(PushDeviceService),
    secretEncryptionService: appContext.get(SecretEncryptionService),
    fileService: appContext.get(FileService),
    attendanceQrService: appContext.get(AttendanceQrService),
    qrImageService: appContext.get(QrImageService),
    storageReconcileCommand: appContext.get(StorageReconcileCommand),
    realtimePublish,
    shiftStatementQueue,
    // Phase D-Q4b: trigger outcome counters on the fail-fast client (a Redis outage rejects at once, never queues).
    timerTriggerOutcomes: redisTimerTriggerOutcomeRecorder(scanTicksRedis),
    timerTriggers: appContext.get(TimerTriggerQueueService),
    // #502 review L2: the audit-event consumer reuses this process's boot-time sink (one sink, one A12 warning).
    securityAuditSink: securityMonitoring.sink,
  });

  // Processor discovery (BullMQ migration M2): every scan and consumer handler is a `@Process` method on a `@Processor`
  // provider. A duplicate handler, a scheduled job with no handler, an unknown queue or an orphan handler refuses to
  // start here — before any consumer, scheduler or loop exists.
  const registry = (() => {
    try {
      const found = appContext.get(ProcessorExplorer).explore();
      validateHandlerRegistry(found);
      return found;
    } catch (error) {
      return refuseStartup(error);
    }
  })();
  // Phase D (D1/D2): WORKER_CLAIM_MODE / WORKER_DISPATCH_MODE (+ backstop, reconcile, batch). Defaults (per_scope + poll)
  // install nothing: the registry and every interval below stay exactly as before. Re-checked here, fail closed.
  const dispatchConfig = (() => {
    try {
      return resolveDispatchConfig({ get: (key: string) => environmentService.get(key as never) });
    } catch (error) {
      return refuseStartup(error);
    }
  })();
  // XR-10: the SIGTERM drain budget, resolved at boot (never at shutdown, where a bad value used to become NaN and skip the
  // drain). Validated by env.validation.ts for both processes and re-checked here, fail closed: an invalid or out-of-range
  // value refuses to start.
  const shutdownTimeoutMs = (() => {
    try {
      return parseWorkerShutdownTimeoutMs(environmentService.get('WORKER_SHUTDOWN_TIMEOUT_MS'));
    } catch (error) {
      return refuseStartup(error);
    }
  })();
  // Phase D wave 2 retention gate: WORKER_INVITE_AUTO_DELETE_ENABLED (default false), read through the same accessor as
  // WORKER_CLAIM_MODE and re-checked here, fail closed (an invalid value, or true in production before the owner's
  // approval, refuses to start). Logged once at startup; the maintenance processor re-reads it on every cycle.
  const inviteAutoDelete = (() => {
    try {
      return resolveInviteAutoDeleteEnabled({ get: (key: string) => environmentService.get(key as never) });
    } catch (error) {
      return refuseStartup(error);
    }
  })();
  logger.log(
    inviteAutoDelete
      ? 'account-invite cleanup: WORKER_INVITE_AUTO_DELETE_ENABLED=true — automatic deletion of expired invited accounts is ENABLED (non-production only)'
      : 'account-invite cleanup: automatic invite deletion is disabled (WORKER_INVITE_AUTO_DELETE_ENABLED=false) — the cleanup cycle does nothing (no invite is expired, no account is deleted)',
  );
  // PDF renderer P1: every report kind renders natively (PDF_RENDERER is retired: a leftover value only logs a warning).
  // Start the render threads now (PDF_NATIVE_PREWARM), in the background — never awaited, so neither boot nor the health
  // heartbeat waits on the pool; an invalid PDF_NATIVE_PREWARM throws here and refuses to start, and so does a pool whose
  // threads' heap caps would not fit PDF_NATIVE_MEMORY_BUDGET_MB (review M-3, fail closed).
  try {
    logger.log(describePdfRendering());
    const retiredRenderer = retiredPdfRendererWarning();
    if (retiredRenderer) logger.warn(retiredRenderer);
    const plan = pdfNativeMemoryPlan();
    logger.log(`native PDF render pool: ${plan.size} thread(s) × ${plan.heapLimitMb} MB heap cap ≤ PDF_NATIVE_MEMORY_BUDGET_MB=${plan.budgetMb}`);
    prewarmRenderPool();
  } catch (error) {
    refuseStartup(error);
  }
  // O3 C2: the scan schedule from the ONE plan builder the API's start-up registration (register-schedulers.ts) uses too, so
  // both compute identical cadences. Unchanged rules: event mode's four dispatch scans tick at WORKER_DISPATCH_BACKSTOP_SECONDS;
  // push-dispatch only with PUSH_ENABLED=true, realtime-outbox-publish only with REALTIME_ENABLED=true (Phase A); every scan
  // interval must resolve; WORKER_SHIFT_SCAN_MODE (Phase D-Q4a, default separate) — an unknown value, or combined mode with a
  // common tick under 30 s, refuses to start. Fail closed before any consumer, scheduler or loop exists.
  const schedulerPlan = (() => {
    try {
      return buildSchedulerPlan({ get: (key: string) => environmentService.get(key as never) }, dispatchConfig);
    } catch (error) {
      return refuseStartup(error);
    }
  })();
  const { intervalOf, isEnabled, shiftScanMode } = schedulerPlan;

  // D-Q1: the queue registry must be complete and valid (every queue's options explicit and acceptable to BullMQ) before
  // any consumer exists — fail closed.
  try {
    assertQueueRegistryValid();
  } catch (error) {
    refuseStartup(error);
  }
  // Phase D-Q4b: WORKER_TIMER_TRIGGERS (off | shadow | on, default off) and WORKER_TIMER_TRIGGER_KINDS, re-checked here,
  // fail closed. The producer service resolved them already (one source); `off` = no trigger consumer, no arming.
  const timerTriggers = (() => {
    try {
      return appContext.get(TimerTriggerQueueService).settings;
    } catch (error) {
      return refuseStartup(error);
    }
  })();
  logger.log(
    timerTriggers.mode === 'off'
      ? 'timer triggers: WORKER_TIMER_TRIGGERS=off — no trigger consumer, no arming (the backstop scans run unchanged)'
      : `timer triggers: WORKER_TIMER_TRIGGERS=${timerTriggers.mode} kinds=${timerTriggers.kinds.join(',')} — consumer concurrency 2; the backstop scans run unchanged`,
  );
  // The consumers — one Worker each, both modes, legacy `bull` prefix, options from the queue registry (5 / 10 / 2 / 4, and
  // D-Q4b's timer triggers 2 only when WORKER_TIMER_TRIGGERS is not off).
  // X1.1: the crewflow-audit-events consumer only when this process has a security audit sink (CREWFLOW_AUDIT_SINK is not
  // none — production requires stdout); without one nothing is ever produced, so no extra BullMQ Worker polls Redis.
  const auditSinkMode = securityMonitoring.sink.mode;
  logger.log(
    auditSinkMode === 'none'
      ? 'security audit events: CREWFLOW_AUDIT_SINK=none — no audit-event consumer (nothing is shipped off-host)'
      : `security audit events: CREWFLOW_AUDIT_SINK=${auditSinkMode} — audit-event consumer concurrency 2 (best effort, BullMQ retries)`,
  );
  const consumers = createConsumerWorkers(
    registry,
    queueRedis,
    logger,
    (def) => (def.key !== 'timerTriggers' || timerTriggers.mode !== 'off') && (def.key !== 'auditEvents' || auditSinkMode !== 'none'),
    false,
  );
  // Security review F1 of #383: created STOPPED (autorun false); they run only after the last start-up gate (startGatedWorkers,
  // below). A refusal before that closes them unstarted; the hold stops job processors first (F2).
  refusalHold.onRefusal(() => Promise.all([...consumers.values()].map((worker) => worker.close())), { stopsJobs: true });
  // XP-08 / XD-06: the pool against the most database work this process can start at once — one boot line, no behaviour
  // change (measure the `db pool primary: … waiting=` line under a burst before resizing; see pool-demand.ts).
  try {
    const demandInput = {
      consumers: [...consumers.keys()].map((key) => ({ name: CONSUMER_QUEUES[key].name, concurrency: CONSUMER_QUEUES[key].concurrency })),
      scanSlots: WORKER_SCAN_CONCURRENCY,
      perScanParallel: WORKSPACE_DISCOVERY_CONCURRENCY,
      poolMax: pg.pool.max,
    };
    const demand = workerPoolDemand(demandInput);
    (demand.exceedsPool ? logger.warn.bind(logger) : logger.log.bind(logger))(describeWorkerPoolDemand(demandInput, demand));
  } catch (error) {
    // A diagnostic line never stops the Worker.
    logger.warn(`db pool demand: not computed (${maskRedisSecrets(error instanceof Error ? error.message : String(error))})`);
  }

  const runtime = new WorkerRuntime(redis, {
    // interval: whole-object stats writes, exactly as before. bullmq: per-field writes (replicas take turns).
    statsWrite: schedulerMode === 'bullmq' ? 'fields' : 'whole',
    durationsKey: WORKER_CYCLE_DURATIONS_KEY,
    // D-Q1 missed-tick record: when each scan's trigger last fired, whatever the outcome (rab:worker:scan-ticks).
    ticksKey: WORKER_SCAN_TICKS_KEY,
    // Its own fail-fast client: during a Redis outage a tick write is rejected at once, never queued in the blocking
    // main client's offline queue (CodeRabbit on #34).
    ticksRedis: scanTicksRedis,
  });
  // Per-instance heartbeat file — a no-op unless CREWFLOW_INSTANCE_HEALTH_FILE is set (the Worker bundle sets it). The
  // global Redis key below can be refreshed by another replica; see instance-heartbeat.ts.
  refusalHold.onRefusal(() => runtime.beginShutdown(), { stopsJobs: true });
  const instanceHeartbeat = createInstanceHeartbeat('jobs', runtime);
  let scheduler: BullmqScheduler | null = null;
  // Phase D-Q4a Lane A: the scan lock as soon as startBullmqScheduler opens it (onScanLock), before its first scan Worker.
  let memberScanLock: ScanLock | null = null;

  // Phase D (D1): global claim mode. The four dispatch scans call the coordinator (reconciliation sweep when due + global
  // claim through core.worker_claim_*); wake-ups (event mode) run through runtime.runOnce so they take a scan slot, are
  // counted in the loop's stats/metrics and are drained on shutdown. per_scope: `scanRegistry === registry`.
  let coordinator: DispatchCoordinator | null = null;
  let scanRegistry = registry;
  if (dispatchConfig.claimMode === 'global') {
    const deps = appContext.get(WorkerDependencies).get();
    const defByQueue = new Map(SCAN_JOBS.filter((d) => d.jobName in DISPATCH_SCAN_JOBS).map((d) => [DISPATCH_SCAN_JOBS[d.jobName]!, d]));
    coordinator = new DispatchCoordinator(buildDispatchBindings(deps, registry, SCAN_JOBS, isEnabled), {
      claimer: runtimeDataSource,
      batch: dispatchConfig.claimBatch,
      reconcileMs: dispatchConfig.reconcileSeconds * 1000,
      logger,
      // OD-1: repeated claims (claim_count > 1) and claims over 20 join the queue's own cycle metrics (rab:worker:cycle-durations
      // + the 15-min log line); the claim-count alert itself is the coordinator's throttled warning.
      onRunStats: (queue, stats) => {
        const jobName = defByQueue.get(queue)!.jobName;
        runtime.metrics.increment(jobName, 'claims', stats.claimed);
        runtime.metrics.increment(jobName, 'claimsRepeated', stats.repeatedClaims);
        runtime.metrics.increment(jobName, 'claimsOver20', stats.highClaimCount);
      },
      // `trigger`: 'wake' (NOTIFY hint, claim follow-up) or 'reconcile' (#24 follow-up reconciliation sweep).
      executeWake: (queue, run, trigger) => {
        const def = defByQueue.get(queue)!;
        return runtime.runOnce({
          name: `${def.name} (${trigger})`,
          intervalMs: 0,
          statKeys: { lastRunAt: def.statKeys.lastRunAt, failures: def.statKeys.failures },
          metricKey: `${def.jobName}:${trigger}`,
          run: () => run(),
        });
      },
    });
    scanRegistry = withGlobalDispatch(registry, coordinator);
    logger.log(
      `dispatch: WORKER_CLAIM_MODE=global WORKER_DISPATCH_MODE=${dispatchConfig.dispatchMode} queues=${coordinator.queues.join(',') || 'none'} ` +
        `batch=${dispatchConfig.claimBatch} reconcile=${dispatchConfig.reconcileSeconds}s` +
        (dispatchConfig.dispatchMode === 'event' ? ` backstop=${dispatchConfig.backstopSeconds}s` : ''),
    );
  }

  // Phase D-Q4a: combined mode only. The four members are not registered (isScanJobEnabled); `shift-scan-combined` is,
  // and runs the shared walk + each member's own processing as its own runtime cycle. Lane A: each member's processing
  // also takes that member's own scan lock once the bullmq scheduler exists. separate (default): nothing installed here.
  if (shiftScanMode === 'combined') {
    const combinedDef = SCAN_JOBS.find((d) => d.jobName === COMBINED_SHIFT_SCAN_JOB)!;
    const combined = createCombinedShiftScan(() => appContext.get(WorkerDependencies).get(), {
      intervalOf,
      tickMs: intervalOf(combinedDef),
      runtime,
      // Lane A: the member's own scan lock, from onScanLock (set before any scan Worker exists); fail closed
      // (skipped-locked) if a job ever arrives before it. Interval mode: no member lock, as today.
      memberLock: combinedMemberLock(schedulerMode === 'bullmq' ? 'bullmq' : 'interval', () => memberScanLock ?? scheduler?.scanLock),
    });
    scanRegistry = withCombinedShiftScan(scanRegistry, combined);
    logger.log(`shift scans: WORKER_SHIFT_SCAN_MODE=combined tick=${intervalOf(combinedDef) / 1000}s members=shift-monitor,attendance-monitor,shift-report-scheduler,final-timesheet`);
  }

  // Heartbeat: unchanged in both modes (the liveness signal Admin Health and invitation sends read).
  // Security review F5 of #383: a held Worker never writes its heartbeat file again (the hold removed it).
  const beat = () => {
    if (refusalHold.held) return;
    if (scheduler?.consumersRunning()) runtime.markConsumersReady();
    instanceHeartbeat.beat();
    redis.set(WORKER_HEARTBEAT_KEY, Date.now().toString(), 'EX', WORKER_HEARTBEAT_TTL_SECONDS).then(() => {
      if (!refusalHold.held) instanceHeartbeat.markRedisOk();
    }, () => {
      // Best-effort — a missed heartbeat just makes the next Health tab read report Down/stale, which is correct.
    });
  };
  beat();
  runtime.interval(beat, HEARTBEAT_INTERVAL_MS);
  // Security readiness: the Worker has no readiness endpoint, so on posture drift it shuts down (exit 1). Its restart then
  // meets the boot-time semantic check, which refuses while the drift is there — it never keeps running jobs on a database
  // whose security objects changed under it.
  // Security review F4 of #383: `shutdown` exists only once the start-up completed; drift found before that (a later step
  // still waiting) holds the Worker instead: no job processor was started, none will be.
  let shutdownOnDrift: ((signal: string, exitCode?: number) => Promise<void>) | null = null;
  runtime.interval(() => {
    if (!securityReady()) {
      if (shutdownOnDrift) {
        logger.error('SECURITY: the database security posture changed since boot (posture monitor) — shutting the Worker down');
        void shutdownOnDrift('SECURITY-POSTURE-DRIFT', 1);
      } else {
        void refusalHold.hold('SECURITY: the database security posture changed during start-up (posture monitor) — the Worker holds, running no job');
      }
    }
  }, HEARTBEAT_INTERVAL_MS);

  // ---- The daily workspace checks (schema drift, core orphans) on their own runtime. ----
  // Part C4: the Worker no longer provisions. The two daily, report-only checks have their own runtime (stats, heartbeat and
  // cycle-duration keys, rab:workspace-daily-checks:*, read by Admin health's card and the queue page) and their own drain
  // on shutdown.
  const provisioningRuntime = new WorkerRuntime(redis, {
    statsKey: WORKSPACE_DAILY_CHECKS_STATS_KEY,
    mirrorKey: WORKER_STATS_KEY,
    durationsKey: WORKSPACE_DAILY_CHECKS_CYCLE_DURATIONS_KEY,
  });
  refusalHold.onRefusal(() => provisioningRuntime.beginShutdown(), { stopsJobs: true });
  const provisioningBeat = () => {
    redis.set(WORKSPACE_DAILY_CHECKS_HEARTBEAT_KEY, Date.now().toString(), 'EX', 30).catch(() => undefined);
  };
  provisioningBeat();
  provisioningRuntime.interval(provisioningBeat, 15_000);
  // The daily loops themselves are registered after the scheduler and wake-listener gates (below).
  // ---- end daily checks ----

  if (schedulerRole !== 'interval') {
    // ONE cluster-wide job scheduler per scan; this replica consumes whichever ticks it wins. Redis preflight
    // (noeviction, API support) and the dedicated scan-lock connection come first — any failure refuses to start.
    // O3 C2: `consume` (DISABLE_CRON_JOBS_REGISTRATION=true, production) never registers — the API did at start-up; this
    // Worker only verifies, read-only, that every enabled scheduler exists. `register` keeps today's reconcile loop.
    const prefix = schedulerPlan.prefix;
    if (schedulerRole === 'consume') logger.log('bullmq scheduler: consume only (DISABLE_CRON_JOBS_REGISTRATION=true) - the API registers the job schedulers at start-up');
    // Phase F-5: one READ-ONLY line (SCAN/TYPE/ZSCAN/HEXISTS, counts only) on legacy repeatable-job entries bullmq 6 refuses,
    // logged before the scheduler starts so a later refusal already says why. Report only: never throws, never refuses.
    await logLegacyRepeatableReport(queueRedis, [LEGACY_BULL_PREFIX, prefix], logger, (text) => maskRedisSecrets(text));
    scheduler = await bootStep('bullmq scheduler', () => startBullmqScheduler({
      redis,
      queueRedis,
      redisUrl: queueUrl,
      coordinationRedisUrl: redisUrl,
      // Phase B: the factory's lock endpoint as an explicit pg config (target, TLS object, application_name, startup
      // options; pooler denylist applied), with ScanLock's own 5 s timeouts.
      lockConnection: pgClientConfig(pg, { endpoint: 'lock', purpose: 'scan-lock', statementTimeoutMs: 5_000, queryTimeoutMs: 5_000 }),
      prefix,
      reconcileMs: environmentService.get('WORKER_SCHEDULER_RECONCILE_SECONDS') * 1000,
      runtime,
      registry: scanRegistry,
      jobs: SCAN_JOBS, // ALL scans: a disabled scan's scheduler is removed on reconcile, re-added when re-enabled
      intervalOf,
      isEnabled,
      logger,
      onScanLock: (lock) => {
        memberScanLock = lock;
      },
      registerSchedulers: schedulerRole === 'register',
      // Security review F1 of #383: created STOPPED; run only after the last start-up gate (startGatedWorkers, below).
      autorunScanWorkers: false,
      // Perf step 7: the outbox safety sweeps back off to the maintenance window (null while planning is off).
      maintenanceWindowMs: schedulerPlan.maintenanceWindowMs,
    }));
    const started = scheduler;
    refusalHold.onRefusal(
      () => {
        started.manager.stop();
        return Promise.all(started.scanWorkers.map((worker) => worker.close()));
      },
      { stopsJobs: true },
    );
    refusalHold.onRefusal(async () => {
      await started.manager.close();
      await started.scanLock.close();
    });
    beat();
  } else {
    // interval (development and test only — O3 C2: refused in production and with DISABLE_CRON_JOBS_REGISTRATION=true): the
    // historical behaviour — every ENABLED loop on this process's own timer, in the original order, registered exactly once.
    // Phase D (D3): the daily scans (firstRunAfterInterval) are timed from their persisted cluster stamp — a restart neither
    // re-runs them nor postpones an overdue one. An unreadable stats hash → one full interval (never an extra run).
    // D-Q5a (audit §13 #9): a daily scan whose stamp is MISSING (Redis lost its data) is timed from the first boot that
    // found it missing (recordDailyFirstSeen: SET NX, one value for every replica, expires after two intervals), not from
    // each restart — so a Worker restarting more often than daily still runs it within one interval of that boot. A present
    // stamp always wins; an unreadable stats hash, or Redis failing / hanging on the record, → one full interval as before.
    const stamps: Record<string, string> | null = await redis.hgetall(WORKER_STATS_KEY).catch(() => null);
    const firstSeen = stamps
      ? await recordDailyFirstSeen(redis, dailyScansMissingStamp(SCAN_JOBS, stamps, intervalOf, isEnabled), Date.now())
      : new Map<string, number>();
    const firstRunDelayOf = (def: (typeof SCAN_JOBS)[number], intervalMs: number) =>
      firstRunDelayFromStamp(stamps?.[def.statKeys.lastRunAt], intervalMs, Date.now(), firstSeen.get(def.statKeys.lastRunAt));
    const { disabled } = registerIntervalScans(runtime, scanRegistry, SCAN_JOBS, intervalOf, isEnabled, firstRunDelayOf);
    if (disabled.length) logger.log(`interval scheduler: not registered (disabled by their enable switch): ${disabled.join(', ')}`);
  }

  // Phase D (D2): event mode — ONE dedicated LISTEN session (the factory's direct `lock` endpoint, session-affine; the
  // connection budget's listener row), identity-verified on every new session, re-LISTEN + catch-up after each reconnect.
  // NOTIFY is only a hint: the backstop ticks above run regardless. A first LISTEN that fails refuses to start.
  let wakeListener: DispatchWakeListener<PgClient> | null = null;
  if (coordinator && dispatchConfig.dispatchMode === 'event') {
    const wakeCoordinator = coordinator;
    // Security review F3 of #383: a NEW connection and listener per attempt; a failed attempt stops (closes) its own.
    const listener = await bootStep('wake listener', async () => {
      const listenConnection = new ReconnectingPgClient(
        {
          ...pgClientConfig(pg, { endpoint: 'lock', purpose: 'wake-listener', statementTimeoutMs: 5_000, queryTimeoutMs: 5_000 }),
          keepAlive: true,
        },
        { label: 'wake-listener', logger, initialBackoffMs: 1_000, maxBackoffMs: 30_000 },
      );
      const attempt = new DispatchWakeListener<PgClient>(listenConnection, {
        onWake: (queue) => wakeCoordinator.wake(queue),
        onConnected: () => wakeCoordinator.wakeAll(),
        verifyIdentity: async (client) => {
          const shim = { query: async (sql: string, params?: unknown[]) => (await client.query(sql, params)).rows } as unknown as DataSource;
          await assertRuntimeDbRole(shim, 'worker-wake-listener');
        },
        logger,
      });
      try {
        await attempt.start();
      } catch (error) {
        await attempt.stop().catch(() => undefined);
        throw error;
      }
      return attempt;
    });
    wakeListener = listener;
    refusalHold.onRefusal(() => listener.stop());
  }

  // The daily workspace checks (set up above): registered only now, after every other start-up gate (Redis preflight,
  // wake-listener identity). Their own identity gate (session probe + SET ROLE crewflow on one short-lived session) runs
  // inside this step, before any loop is registered: a login that cannot act as crewflow refuses to start here.
  await bootStep('workspace daily checks', () => startWorkspaceDailyCheckLoops({
    pg: {
      clientConfig: (request) => pgClientConfig(pg, request),
      createClient: (request) => createPgClient(pg, request),
      probeSessionAffinity: (config, options) => probePgSessionAffinity(config, options),
    },
    endpoint: 'primary',
    runtime: provisioningRuntime,
    logger,
    actAsCrewflow: true,
    // H144 option (ii): the orphan-check sessions are pinned like the runtime pools, and the gate checks it once.
    ...(runtimeSearchPathPinned()
      ? { orphanSearchPathPin: { assertPinned: (label: string, query: (sql: string) => Promise<unknown>) => assertRuntimeSearchPathPinned(label, query, true) } }
      : {}),
    // XR-12: the daily drift and orphan checks run once per interval for the whole cluster (not at every start, not per replica).
    dailyLease: redisClusterIntervalLease(redis, `${hostname()}:${process.pid}`),
  }));
  logger.log('workspace daily checks: schema drift and core orphans, once a day for the cluster; workspace schemas are built only on the server (Part C4)');

  // Phase D wave 2 — OD-2: event mode only (poll mode constructs nothing and never queries it). Samples
  // pg_notification_queue_usage() at the backstop cadence on the existing runtime pool (cluster-wide value; no new
  // connection), reports it in the stats hash (Admin Health) + the instance heartbeat file, warns > 0.1, errors > 0.5.
  const notificationQueueMonitor: NotificationQueueMonitor | null = createNotificationQueueMonitor(dispatchConfig, runtimeDataSource, {
    logger,
    onSample: (sample) =>
      runtime.setGauges({
        notificationQueueUsage: sample.usage === null ? 'unknown' : sample.usage.toFixed(6),
        notificationQueueLevel: sample.level,
        notificationQueueSampledAt: sample.at,
      }),
  });
  if (notificationQueueMonitor) {
    await notificationQueueMonitor.sample();
    notificationQueueMonitor.start();
    refusalHold.onRefusal(() => notificationQueueMonitor.stop());
  }

  // #432 (SQL-REVIEW §85.9, owner decisions W1 (A) / W3 / W8, O5 / O6 / O8): the DURABLE audit shipping sweep
  // (core/audit-ship/audit-ship-sweep.ts). With a sink: each maintenance slot it ships what is still pending in
  // core.audit_ship_pending (written by the audit_log / login_history triggers in the audited transaction) straight from
  // PostgreSQL to this process's sink — no Redis on the path — and acks it after the sink accepted it; claims use FOR UPDATE
  // SKIP LOCKED, so replicas never ship the same row at once. With sink `none` (never production) it does nothing: the daily
  // retention job's `audit-ship-unshipped` step clears pending rows older than the definer's 24 h floor (O5 (a)). Cadence:
  // #431's maintenance window (W8).
  const auditShipIntervalMs = (() => {
    try {
      return auditShipSweepIntervalMs(resolveBusinessScanPlanning({ get: (key: string) => environmentService.get(key as never) }));
    } catch (error) {
      return refuseStartup(error);
    }
  })();
  const auditShipSweeper = new AuditShipSweeper(
    {
      sinkMode: auditSinkMode,
      sink: securityMonitoring.sink,
      withTransaction: (fn) => runtimeDataSource.transaction((manager) => fn(manager)),
      runForOrganisation: (organisationId, fn) =>
        runScopedForOrg(appContext.get(TenantContextService), organisationId, null, (manager) => fn(manager), { readOnly: true }),
      logger,
    },
    auditShipIntervalMs,
  );
  refusalHold.onRefusal(() => auditShipSweeper.stop());
  logger.log(
    auditSinkMode === 'none'
      ? 'security audit events: CREWFLOW_AUDIT_SINK=none — no outbox sweep; the daily retention job clears pending rows older than 24 h'
      : `security audit events: durable outbox sweep every ${auditShipIntervalMs / 60_000} min on the maintenance slots (core.audit_ship_pending; ALERT when the oldest pending row is over 2 h)`,
  );

  // Security review F1 of #383: every start-up gate has passed (identity, schema, boot gates and posture, session probe, Redis,
  // runtime role, HWS, Redis preflight, wake-listener identity, daily-check identity). Only now does any consumer or scan
  // Worker take a job. Never when held.
  if (refusalHold.held) throw new BootRefusal(null);
  startGatedWorkers([...consumers.values(), ...(scheduler?.scanWorkers ?? [])], {
    held: () => refusalHold.held,
    onError: (error) => logger.error(`BullMQ worker stopped running: ${maskRedisSecrets(error instanceof Error ? error.message : String(error))}`),
  });
  auditShipSweeper.start(); // after the last start-up gate, like every job processor
  beat();

  // eslint-disable-next-line no-console
  console.log(`rab-worker ready${schedulerMode === 'bullmq' ? ' (scheduler=bullmq)' : ''}`);

  // Every consumer Worker (email, push, shift statements and — AI Phase 1 — rab-ai), from the one registry.
  const consumerWorkers: Worker[] = [...consumers.values()];
  const aiTurns = appContext.get(AiTurnRunnerService);
  const aiTitles = appContext.get(AiTitleService);
  let shutdownStarted = false;
  const shutdown = async (signal: string, exitCode = 0): Promise<void> => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    const timeoutMs = shutdownTimeoutMs;
    const startedAt = Date.now();
    // eslint-disable-next-line no-console
    console.log(`Worker received ${signal}, shutting down (waiting up to ${timeoutMs}ms for in-flight work)`);
    // Hard stop: never hang a deploy on a stuck cycle. Advisory locks are session-scoped, so exiting releases them.
    const hardExit = setTimeout(() => {
      // eslint-disable-next-line no-console
      console.error('Worker shutdown exceeded its deadline — exiting');
      process.exit(1);
    }, timeoutMs + WORKER_SHUTDOWN_HARD_EXIT_MARGIN_MS);
    hardExit.unref();
    try {
      runtime.beginShutdown(); // 1. no new cycle can start (interval timers stop; a bullmq job delivered now is skipped)
      securityMonitoring.stop();
      provisioningRuntime.beginShutdown(); // the daily workspace checks too
      // Phase D: no new wake-up or claim run; the LISTEN session closes (its in-flight runs are runtime cycles → drained below).
      coordinator?.stop();
      notificationQueueMonitor?.stop();
      await auditShipSweeper.stop(); // the run in flight commits or rolls back on its own; no new run
      await wakeListener?.stop().catch(() => undefined);
      // AI Phase 1: in-flight AI turns stop calling the model now and finalise as AI_WORKER_INTERRUPTED (no partial re-run).
      const abortedTurns = aiTurns.abortAll();
      if (abortedTurns) logger.log(`aborting ${abortedTurns} in-flight AI turn(s) for shutdown`);
      // AI Phase 2: in-flight title calls stop too (the fallback title stays; no retry).
      const abortedTitles = aiTitles.abortAll();
      if (abortedTitles) logger.log(`aborting ${abortedTitles} in-flight AI title call(s) for shutdown`);
      if (scheduler) {
        // 2. bullmq: stop the periodic reconcile (schedulers are NEVER removed on shutdown — the next replica keeps them),
        // then every Worker (scan + consumer) stops fetching and finishes its active job, in parallel, inside the drain
        // budget; a Worker still busy at the deadline is force-closed and its job is left in Redis for stalled recovery.
        scheduler.manager.stop();
        const { timedOut } = await closeWorkersBounded([...scheduler.scanWorkers, ...consumerWorkers], timeoutMs, logger);
        if (timedOut) {
          // Budget spent with jobs still running: exit now (well inside the hard-exit deadline). Session advisory locks
          // die with the connections; the active BullMQ jobs stay in Redis and are recovered by another replica.
          await runtime.flushMetrics();
          process.exit(1);
        }
      } else {
        for (const worker of consumerWorkers) await worker.close(); // 2. BullMQ stops taking jobs and waits for the active ones
      }
      await shiftStatementQueue.closeBounded();
      const remaining = scheduler ? Math.max(0, timeoutMs - (Date.now() - startedAt)) : timeoutMs;
      const [{ drained, pending }, provisioningDrain] = await Promise.all([runtime.drain(remaining), provisioningRuntime.drain(remaining)]); // 3. in-flight cycles (a PDF render, an email claim, a daily workspace check)
      if (!drained) logger.warn(`${pending} cycle(s) still running after ${timeoutMs}ms — closing anyway (their locks release with the connection)`);
      if (!provisioningDrain.drained) logger.warn(`${provisioningDrain.pending} daily workspace check(s) still running — closing anyway (report only; the next day's run repeats it)`);
      await provisioningRuntime.flushMetrics();
      await runtime.flushMetrics();
      if (scheduler) {
        await scheduler.manager.close();
        await scheduler.scanLock.close(); // releases every scan lock this replica held (session-scoped)
      }
      await appContext.close(); // 4. Nest providers: BullMQ queue, Redis clients, runtime pool
      await directDataSource.destroy();
      await realtimePublisherRedis.quit().catch(() => realtimePublisherRedis.disconnect());
      await scanTicksRedis.quit().catch(() => scanTicksRedis.disconnect());
      if (queueRedis !== redis) await queueRedis.quit().catch(() => queueRedis.disconnect());
      await redis.quit();
      // eslint-disable-next-line no-console
      console.log('Worker shut down cleanly');
      process.exit(exitCode);
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error('Worker shutdown failed:', error);
      process.exit(1);
    }
  };

  shutdownOnDrift = shutdown;
  releaseEarlyBootSignalGuard(); // synchronous swap: there is no window with neither handler installed
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

bootstrap().catch((error) => {
  // Idle-quiet D: a refusal (already logged by refuseStartup) or an unexpected start-up error (logged here, once) both end in
  // the refusal hold: up, idle, unhealthy, every opened resource closed. Never an exit the restart policy would loop on.
  if (error instanceof BootRestart) {
    void refusalHold.hold(null, { exitAfterMs: BOOT_RESTART_DELAY_MS });
    return;
  }
  if (!(error instanceof BootRefusal)) {
    // eslint-disable-next-line no-console
    console.error('Worker failed to start:', error);
  }
  void refusalHold.hold(null);
});
