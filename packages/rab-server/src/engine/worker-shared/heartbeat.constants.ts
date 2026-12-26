/** Shared between rab-worker's main.ts (writer) and AdminPanelService (reader) — kept in its own side-effect-free file since main.ts self-bootstraps on import. */
export const WORKER_HEARTBEAT_KEY = 'rab:worker:heartbeat';
export const WORKER_HEARTBEAT_TTL_SECONDS = 30;

/**
 * Plain hash (`HSET`) of the jobs process's loop timestamps (`last<Loop>At`, epoch ms) and failure counters
 * (`<loop>Failures`), plus `startedAt`. Separate from `WORKER_HEARTBEAT_KEY` deliberately: that key's value is parsed with
 * `Number(value)` by its readers, so turning it into a JSON blob would silently break every "is the worker stale" check.
 * Readers: `OutboxOperationsService.queueHealth` (Admin queue health, HGETALL), the Worker bundle integration harness and
 * E2E 5.3 (`lastWorkspaceProvisioningAt`).
 *
 * BullMQ migration (2026-10-24): field names and meanings are unchanged. In `WORKER_SCHEDULER=interval` (default) the jobs
 * process still HSETs its whole in-memory object on every settle. In `bullmq` mode it writes only the fields a cycle
 * changed (so replicas that take turns never overwrite a fresher timestamp), failure counters become cluster-wide
 * HINCRBY totals, and a `<loop>Skipped` counter appears for scans skipped because another run held the scan lock.
 * The daily workspace checks never write `startedAt` here (the retired provisioner overwrote the jobs process's own start
 * time): they mirror ONLY their loop fields (`lastWorkspaceProvisioningAt`, `workspaceProvisioningFailures`, drift) for these
 * readers, and write their full stats to `WORKSPACE_DAILY_CHECKS_STATS_KEY`.
 */
export const WORKER_STATS_KEY = 'rab:worker:stats';

/**
 * The Worker's daily workspace checks (schema drift, core orphans): heartbeat and full stats hash (its own `startedAt` + loop
 * fields). One-URL plan §1 B3: renamed from the retired provisioner's `rab:workspace-provisioner:*` keys (the provisioner
 * that used to write them is gone since Part C4). The Admin health card that reads the heartbeat keeps its API key
 * `provisioner` until rab-front renames it; the old keys expire (heartbeat TTL 30 s) or are left unread (stats hashes).
 */
export const WORKSPACE_DAILY_CHECKS_HEARTBEAT_KEY = 'rab:workspace-daily-checks:heartbeat';
export const WORKSPACE_DAILY_CHECKS_STATS_KEY = 'rab:workspace-daily-checks:stats';

/**
 * M1 per-loop cycle-duration summaries (one hash field per loop, JSON of p50/p95/p99/max ms + outcome counters; no
 * configuration or business data). 7-day TTL, refreshed on write.
 */
export const WORKER_CYCLE_DURATIONS_KEY = 'rab:worker:cycle-durations';
export const WORKSPACE_DAILY_CHECKS_CYCLE_DURATIONS_KEY = 'rab:workspace-daily-checks:cycle-durations';

/**
 * BullMQ scheduler status, written by jobs processes running `WORKER_SCHEDULER=bullmq` after each successful scheduler
 * reconcile (mode, the scan-queue prefix, reconcile time, scheduler count). It carries a short TTL, so it disappears on
 * its own after a rollback to interval mode; its absence means "interval mode (or no bullmq replica alive)".
 */
export const WORKER_SCHEDULER_STATUS_KEY = 'rab:worker:scheduler';

/**
 * Phase D-Q1 missed-tick record of the jobs process: one hash field per scan (`<jobName>`, and `<jobName>:wake` for a
 * Phase D wake run) = epoch ms of the last time its TRIGGER fired on any Worker (interval timer or BullMQ scheduler job),
 * whatever the outcome. `last<Loop>At` in WORKER_STATS_KEY only moves when a cycle did real work, so it cannot tell an idle
 * scan from one whose scheduler is gone; this key can: a field older than a few intervals means the scan is no longer
 * being triggered. Timestamps only (no ids, no configuration). 7-day TTL, refreshed on write. No reader in the app yet:
 * meant for an external alert (see the Phase D-Q plan, missed-tick alert).
 */
export const WORKER_SCAN_TICKS_KEY = 'rab:worker:scan-ticks';
