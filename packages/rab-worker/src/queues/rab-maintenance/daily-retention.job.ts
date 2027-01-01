import { DataSource } from 'typeorm';

import { runScopedForOrg } from '../../core/database/scoped-job';
import { withAdvisoryLock } from '../../core/locking/advisory-lock';
import { OutboxRetentionConfig, OutboxRetentionTable, runOutboxRetentionCycle } from './outbox-retention.job';
import {
  NO_RETENTION_OVERRIDE,
  PERSONAL_DATA_RETENTION_OFF,
  PersonalDataRetentionConfig,
  PersonalDataStepReport,
  refusalLines,
  RetentionOverride,
  runPersonalDataRetention,
} from './personal-data-retention.job';
import { runTokenCleanupCycle, TOKEN_CLEANUP_BATCH, TokenCleanupResult } from './token-cleanup.job';

/**
 * Idle-quiet E (Twenty-style data clean-up): ONE daily retention job instead of three timers. It replaces the scans
 * `token-cleanup` (daily), `outbox-retention` (hourly when enabled) and `ai-retention` (hourly when enabled): the database
 * is touched for retention once a day (WORKER_DAILY_RETENTION_INTERVAL_SECONDS, default 86 400 s, bounds 3 600–86 400).
 *
 * WHAT IT DELETES — only through the existing, reviewed SECURITY DEFINER functions listed in DAILY_RETENTION_TARGETS. This
 * file holds no DELETE / TRUNCATE statement of its own, adds no function, widens no grant and uses no TRUNCATE anywhere (no
 * whole table is ever disposable: each table also holds live rows). Each step keeps its own owner gate and window exactly as
 * before this change:
 *   1. auth-tokens          refresh + password-reset tokens dead > 181 days (window FIXED inside
 *                           core.worker_cleanup_auth_tokens; must outlive the longest 180-day session family, see
 *                           auth/token/retention-policy.ts). ON, as before. System scope (no tenant context; ENABLE-not-FORCE
 *                           pre-auth tables owned by the NOLOGIN rab_secure_owner).
 *   2. oauth-transaction-state  Google/Microsoft sign-in state 1 h past expiry/consumption (window fixed in SQL). ON.
 *   3. outbox               TERMINAL email / push / realtime / worker_event rows older than OUTBOX_RETENTION_*_DAYS (database
 *                           floors 30/30/7/30 d). Gated by OUTBOX_RETENTION_ENABLED (default false) and OUTBOX_RETENTION_MODE
 *                           (report = counts only). One tenant scope at a time (TenantContextService; FORCE RLS applies).
 *   4. ai-conversations     AI conversations idle > AI_RETENTION_DAYS (floor 30 d) + the usage ledger > 400 d. Gated by
 *                           AI_RETENTION_MODE (default off). One organisation at a time, bound as the tenant context.
 *   5. audit-ship-unshipped #432 (owner decisions W3 / O5 (a)): audit-ship outbox rows (core.audit_ship_pending) still unshipped
 *                           24 h after enqueue (floor fixed in SQL), ONLY while CREWFLOW_AUDIT_SINK=none — no destination,
 *                           so nothing will ever ship them (development and tests; production refuses to start with `none`).
 *                           Never core.audit_log. System scope (the definer is the only path; no tenant context).
 *   6-8. notifications, sessions, login-history   Phase D-1 N1-N4 (owner H15 / H49): read / unread notifications, ended
 *                           sessions whose refresh family is dead, login history. Each gated by its own *_RETENTION_MODE
 *                           (default off), behind the 10 % guard with the one-day override: personal-data-retention.job.ts.
 *
 * WHAT IT NEVER DELETES: audit_log (insert-only), attendance, payroll and anything they depend on (6-year legal
 * retention). NEVER_DELETE_TABLE_PATTERNS is checked against DAILY_RETENTION_TARGETS when this module loads (fail closed:
 * the Worker refuses to start) and again by daily-retention.never-delete.spec.ts; the integration suite proves on a real
 * database that no target function deletes anything outside DAILY_RETENTION_TARGETS and that no FK cascade from a target
 * table reaches a protected table.
 *
 * BATCHES: every delete is a bounded batch (tokens 1 000, outbox OUTBOX_RETENTION_BATCH_SIZE default 1 000, AI 500), each its
 * own transaction, with RETENTION_BATCH_PAUSE_MS (default 200 ms) between two batches of the same step. Each step is capped
 * (tokens 20 batches / 60 s, as when it ran daily on its own; outbox OUTBOX_RETENTION_MAX_BATCHES_PER_SCOPE × capScale per
 * scope and AI 20 × capScale per organisation, capScale = the former hourly runs one run replaces, 24 by default; outbox and
 * AI also stop after DAILY_RETENTION_STEP_BUDGET_MS each). A capped step is logged every run, and a step capped on
 * DAILY_RETENTION_CAPPED_WARN_RUNS consecutive runs gets its own warning (stat dailyRetentionCappedStreaks).
 *
 * ISOLATION: a failing step is recorded (SQLSTATE or error name only — never a message, row value, token or email) and
 * the next step still runs; after the last step the processor throws a fixed message so the existing failure counter /
 * Sentry path reports it. Locks: the token functions serialise themselves; outbox and AI each take their existing
 * session advisory lock on the direct connection, one after the other (never nested: the direct pool may hold one
 * connection), so a second replica skips them.
 */

/** The retention steps, in run order. */
export const DAILY_RETENTION_STEPS = Object.freeze([
  'auth-tokens',
  'oauth-transaction-state',
  'outbox',
  'ai-conversations',
  'audit-ship-unshipped',
  'notifications',
  'sessions',
  'login-history',
] as const);
export type DailyRetentionStepName = (typeof DAILY_RETENTION_STEPS)[number];

export interface DailyRetentionTarget {
  step: DailyRetentionStepName;
  /** The reviewed SECURITY DEFINER function the step calls (regprocedure signature). */
  fn: string;
  /** Every table the function deletes from, schema-qualified (FK cascades included). */
  tables: readonly string[];
  window: string;
}

/**
 * STATIC ALLOW-LIST of every table the daily retention job can delete from, and the only path to each. Adding a target is
 * a reviewed change of this list (the never-delete checks run against it).
 */
export const DAILY_RETENTION_TARGETS: readonly DailyRetentionTarget[] = Object.freeze([
  { step: 'auth-tokens', fn: 'core.worker_cleanup_auth_tokens(integer)', tables: ['core.refresh_token', 'core.password_reset_token'], window: '181 d after expiry / revocation / use (fixed in SQL)' },
  { step: 'oauth-transaction-state', fn: 'core.worker_cleanup_oauth_transaction_state(integer)', tables: ['core.oauth_transaction_state'], window: '1 h after expiry / consumption (fixed in SQL)' },
  { step: 'outbox', fn: 'core.purge_terminal_email_outbox(interval,integer)', tables: ['core.email_outbox'], window: 'OUTBOX_RETENTION_EMAIL_DAYS (floor 30 d)' },
  { step: 'outbox', fn: 'core.purge_terminal_push_delivery(interval,integer)', tables: ['core.push_delivery'], window: 'OUTBOX_RETENTION_PUSH_DAYS (floor 30 d)' },
  { step: 'outbox', fn: 'core.purge_terminal_realtime_event(interval,integer)', tables: ['core.realtime_event'], window: 'OUTBOX_RETENTION_REALTIME_DAYS (floor 7 d)' },
  { step: 'outbox', fn: 'core.purge_terminal_worker_event(interval,integer)', tables: ['core.worker_event'], window: 'OUTBOX_RETENTION_WORKER_EVENT_DAYS (floor 30 d)' },
  {
    step: 'ai-conversations',
    fn: 'core.ai_purge_expired_conversations(interval,integer,boolean)',
    // ai_message, ai_action_proposal and ai_input_request go with their conversation (ON DELETE CASCADE).
    tables: ['core.ai_conversation', 'core.ai_message', 'core.ai_action_proposal', 'core.ai_input_request'],
    window: 'AI_RETENTION_DAYS since the last message (floor 30 d)',
  },
  { step: 'ai-conversations', fn: 'core.ai_usage_purge_expired(interval)', tables: ['core.ai_usage'], window: 'AI_USAGE_RETENTION_DAYS (400 d)' },
  {
    step: 'audit-ship-unshipped',
    fn: 'core.audit_ship_pending_purge_unshipped(integer)',
    tables: ['core.audit_ship_pending'],
    window: '24 h after enqueue (fixed in SQL); only while CREWFLOW_AUDIT_SINK=none',
  },
  {
    step: 'notifications',
    fn: 'core.purge_expired_notifications(interval,interval,integer,boolean)',
    // push_delivery rows go with their notification (ON DELETE CASCADE).
    tables: ['core.notification', 'core.push_delivery'],
    window: 'read: NOTIFICATION_RETENTION_READ_DAYS (floor 90 d); unread: NOTIFICATION_RETENTION_UNREAD_DAYS (floor 180 d); both from created_at',
  },
  {
    step: 'sessions',
    fn: 'core.worker_cleanup_user_sessions(interval,integer,boolean)',
    // login_handoff rows go with their source session (ON DELETE CASCADE).
    tables: ['core.user_session', 'core.login_handoff'],
    window: 'SESSION_RETENTION_DAYS (floor 30 d) after revocation / idle / absolute expiry, and only once the refresh family is dead',
  },
  {
    step: 'login-history',
    fn: 'core.worker_cleanup_login_history(interval,integer,boolean)',
    tables: ['core.login_history'],
    window: 'LOGIN_HISTORY_RETENTION_DAYS (floor 365 d), never while a ship row is pending',
  },
]);

/**
 * Tables the job must NEVER delete from, by name pattern (any schema, core and every workspace schema): the audit trail and
 * the 6-year legal records — attendance, payroll, timesheets, shift statements, pay rates — and what they depend on
 * (shifts, assignments, staff, users, organisations, stored files: attendance evidence and payslips are stored files).
 */
export const NEVER_DELETE_TABLE_PATTERNS: readonly RegExp[] = Object.freeze([
  /(^|\.)audit_log$/,
  /attendance/,
  /payroll/,
  /timesheet/,
  /shift_statement/,
  /(^|\.)pay_/,
  /_rate$/,
  /(^|\.)shift$/,
  /(^|\.)shift_assignment$/,
  /(^|\.)shift_report$/,
  /(^|\.)staff_profile$/,
  /(^|\.)"?user"?$/,
  /(^|\.)organisation$/,
  /(^|\.)stored_file$/,
]);

export const isNeverDeleteTable = (qualified: string): boolean => NEVER_DELETE_TABLE_PATTERNS.some((re) => re.test(qualified));

/** Throws when a target table is protected. Runs at module load (fail closed) and in the specs. */
export function assertNoProtectedTargets(targets: readonly DailyRetentionTarget[] = DAILY_RETENTION_TARGETS): void {
  const bad = targets.flatMap((t) => t.tables.filter(isNeverDeleteTable).map((table) => `${t.step}: ${table}`));
  if (bad.length) throw new Error(`daily retention: protected table(s) in the target list: ${bad.join(', ')}`);
}
assertNoProtectedTargets();

/** Session advisory lock names (unchanged from the scans they replace). */
export const AI_RETENTION_LOCK = 'crewflow:ai-retention:v1';

type TenantContextService = Parameters<typeof runScopedForOrg>[0];

/** The slice of rab-server's AiRetentionService this job uses (typed structurally: no new rab-server import edge). */
export interface AiRetentionRunner {
  runCycle(
    runtimeDataSource: DataSource,
    mode: 'off' | 'report' | 'purge',
    options?: { pauseMs?: number; sleep?: (ms: number) => Promise<void>; batchScale?: number; budgetMs?: number },
  ): Promise<{ ran: boolean; mode: 'off' | 'report' | 'purge'; organisations: number; conversations: number; truncated: number; usageRows: number }>;
}

/**
 * Idle-quiet E review (capacity): the outbox and AI steps used to run hourly when enabled, with a per-run cap. Run once a
 * day with the same cap, a backlog that used to drain could grow for ever. Their caps are therefore multiplied by the
 * number of former hourly runs one run of this job replaces (`capScale` = ceil(interval / 1 h), 1..24: 24 at the default
 * daily interval), so a day's capacity is at least the old hourly × 24. The token step already ran daily (20 batches /
 * 60 s): its capacity is unchanged. A per-step time budget bounds one run however large the backlog; whatever is left is
 * reported `capped` and drains on the next run.
 */
export const DAILY_RETENTION_FORMER_INTERVAL_SECONDS = 3_600;
export const DAILY_RETENTION_STEP_BUDGET_MS = 15 * 60_000;

export function capScaleFor(intervalSeconds: number): number {
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) return 24;
  return Math.min(Math.max(Math.ceil(intervalSeconds / DAILY_RETENTION_FORMER_INTERVAL_SECONDS), 1), 24);
}

export interface DailyRetentionConfig {
  /** RETENTION_BATCH_PAUSE_MS. */
  batchPauseMs: number;
  /** Multiplier for the outbox and AI per-run caps (capScaleFor(WORKER_DAILY_RETENTION_INTERVAL_SECONDS)); absent = 1. */
  capScale?: number;
  /** Time budget per outbox / AI step (ms); absent = none. */
  stepBudgetMs?: number;
  /** The outbox step's existing configuration (OUTBOX_RETENTION_*). */
  outbox: OutboxRetentionConfig;
  /** AI_RETENTION_MODE. */
  aiMode: 'off' | 'report' | 'purge';
  /** #432 O5 (a): true ONLY when the security audit sink is `none` (no destination); absent = the step is skipped. */
  auditShipPurge?: boolean;
  /** Phase D-1 N1-N4 (*_RETENTION_MODE / *_DAYS); absent = all three steps off. */
  personalData?: PersonalDataRetentionConfig;
  /** RETENTION_PURGE_OVERRIDE_DATE + _STEPS, parsed (parseRetentionOverride); absent = no override. */
  retentionOverride?: RetentionOverride;
}

/** #432: rows per call of core.audit_ship_pending_purge_unshipped (the definer clamps to 10 000), and calls per run (× capScale). */
export const AUDIT_SHIP_PURGE_BATCH = 1_000;
export const AUDIT_SHIP_PURGE_MAX_BATCHES = 20;

/**
 * #432 §85.9a item 4: whether step 5 (audit-ship-unshipped) may run: only when the security audit sink configuration is
 * exactly `none` AND would validate. Unset and empty mean `none` outside production (the sink's own rule,
 * security-audit-sink.ts; in production they mean `stdout`, owner A12, and production never runs this step). Every other
 * value (`stdout`, `file`, a typo, a different case), and every `none` the sink rules refuse (production, a stray
 * CREWFLOW_AUDIT_SINK_FILE, an invalid CREWFLOW_AUDIT_SINK_FAILURE), skips the step: a destructive step fails closed. Read
 * from the raw environment so this file (and the processor) add no rab-server import (import-boundary ratchet); the Worker
 * has already refused to start on an invalid sink configuration, and daily-retention.job.spec.ts compares this decision
 * with the server's own parser (`securityAuditSinkConfig`) on every case.
 */
export function auditShipPurgeEnabled(env: Record<string, string | undefined>): boolean {
  const mode = env.CREWFLOW_AUDIT_SINK;
  if (!(mode === undefined || mode === '' || mode === 'none')) return false;
  if (env.NODE_ENV === 'production' || env.RAB_RUNTIME_ENV?.trim() === 'production') return false; // production requires a sink
  if (env.CREWFLOW_AUDIT_SINK_FILE?.trim()) return false; // a sink file without CREWFLOW_AUDIT_SINK=file does not validate
  const failure = env.CREWFLOW_AUDIT_SINK_FAILURE;
  return failure === undefined || failure === '' || failure === 'refuse' || failure === 'log';
}

/**
 * #432 O5 (a): clears audit-ship outbox rows unshipped for over 24 h, in bounded batches, through the reviewed definer only
 * (its 24 h floor cannot be lowered by the caller). Called by the daily job only while the sink is `none`.
 */
export async function runAuditShipUnshippedPurge(
  runtimeDataSource: DataSource,
  options: { pauseMs: number; sleep?: (ms: number) => Promise<void>; maxBatches: number; budgetMs?: number; now?: () => number },
): Promise<{ purged: number; batches: number; capped: boolean }> {
  const now = options.now ?? Date.now;
  const deadline = options.budgetMs !== undefined ? now() + options.budgetMs : Number.POSITIVE_INFINITY;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let purged = 0;
  let batches = 0;
  while (batches < options.maxBatches && now() < deadline) {
    const rows = (await runtimeDataSource.query(`SELECT core.audit_ship_pending_purge_unshipped($1) AS n`, [AUDIT_SHIP_PURGE_BATCH])) as Array<{ n: number | string }>;
    const n = Number(rows[0]?.n ?? 0);
    batches += 1;
    purged += n;
    if (n < AUDIT_SHIP_PURGE_BATCH) return { purged, batches, capped: false };
    if (options.pauseMs > 0) await sleep(options.pauseMs);
  }
  return { purged, batches, capped: true };
}

/** Reads the configuration from the validated environment (EnvironmentService.get). */
export function resolveDailyRetentionConfig(env: { get(key: string): unknown }): DailyRetentionConfig {
  const n = (key: string) => Number(env.get(key));
  const aiMode = env.get('AI_RETENTION_MODE');
  const outboxMode = env.get('OUTBOX_RETENTION_MODE');
  return {
    batchPauseMs: n('RETENTION_BATCH_PAUSE_MS'),
    capScale: capScaleFor(n('WORKER_DAILY_RETENTION_INTERVAL_SECONDS')),
    stepBudgetMs: DAILY_RETENTION_STEP_BUDGET_MS,
    outbox: {
      // Strictly `true`: anything else (false, missing, malformed) leaves the step off — fail closed.
      enabled: env.get('OUTBOX_RETENTION_ENABLED') === true,
      mode: outboxMode === 'purge' ? 'purge' : 'report',
      days: {
        email_outbox: n('OUTBOX_RETENTION_EMAIL_DAYS'),
        push_delivery: n('OUTBOX_RETENTION_PUSH_DAYS'),
        realtime_event: n('OUTBOX_RETENTION_REALTIME_DAYS'),
        worker_event: n('OUTBOX_RETENTION_WORKER_EVENT_DAYS'),
      },
      batchSize: n('OUTBOX_RETENTION_BATCH_SIZE'),
      maxBatchesPerScope: n('OUTBOX_RETENTION_MAX_BATCHES_PER_SCOPE'),
    },
    aiMode: aiMode === 'report' || aiMode === 'purge' ? aiMode : 'off',
  };
}

export interface DailyRetentionStepReport {
  step: DailyRetentionStepName;
  status: 'ran' | 'skipped' | 'failed';
  /** purge: rows deleted; report: rows a purge would delete. */
  mode?: 'purge' | 'report';
  /** Why a step did nothing (its gate is off, another replica holds its lock, ...). */
  skipped?: 'disabled' | 'locked' | 'unavailable';
  /** Count per data type (table). */
  rows: Record<string, number>;
  batches?: number;
  /** The step stopped at its cap with rows possibly left (they go on the next day's run). */
  capped?: boolean;
  /** SQLSTATE or error class name only. */
  error?: string;
  /** N1-N4: scopes the 10 % guard refused (counts and period only). */
  refusals?: PersonalDataStepReport['refusals'];
  /** N1-N4: the one-day override lifted the 10 % refusal for this step. */
  overridden?: boolean;
}

export interface DailyRetentionResult {
  steps: DailyRetentionStepReport[];
}

export interface DailyRetentionDeps {
  /** Pooled runtime login (every function call). */
  runtimeDataSource: DataSource;
  /** Direct connection, same login (session advisory locks). */
  lockDataSource: DataSource;
  tenantContext: TenantContextService;
  /** Absent (unit fixtures) ⇒ the AI step reports `unavailable` when its mode is on. */
  aiRetention?: AiRetentionRunner;
  /** Test seam for the batch pause. */
  sleep?: (ms: number) => Promise<void>;
  /** Test seams: the step implementations (default: the real cycles). */
  runTokenCleanup?: typeof runTokenCleanupCycle;
  runOutboxRetention?: typeof runOutboxRetentionCycle;
  runAuditShipPurge?: typeof runAuditShipUnshippedPurge;
  runPersonalData?: typeof runPersonalDataRetention;
}

/** SQLSTATE (five characters) when the driver gave one, else the error's class name; never the message. */
export function errorLabelOf(error: unknown): string {
  const e = error as { code?: unknown; driverError?: { code?: unknown }; name?: unknown } | null | undefined;
  for (const code of [e?.code, e?.driverError?.code]) if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return `SQLSTATE ${code}`;
  return typeof e?.name === 'string' && /^[A-Za-z]{1,64}$/.test(e.name) ? e.name : 'Error';
}

function tokenStepReports(result: TokenCleanupResult): DailyRetentionStepReport[] {
  const rows: Record<'auth-tokens' | 'oauth-transaction-state', Record<string, number>> = {
    'auth-tokens': { refresh_token: result.refreshTokensDeleted, password_reset_token: result.passwordResetTokensDeleted },
    'oauth-transaction-state': { oauth_transaction_state: result.oauthTransactionsDeleted },
  };
  return result.steps.map((s) => {
    const step = s.step === 'auth-tokens' ? 'auth-tokens' : 'oauth-transaction-state';
    return {
      step,
      status: s.failed ? 'failed' : 'ran',
      mode: 'purge',
      rows: rows[step],
      batches: s.batches,
      capped: s.stoppedBy !== null,
      ...(s.failed ? { error: s.sqlState ? `SQLSTATE ${s.sqlState}` : 'Error' } : {}),
    } satisfies DailyRetentionStepReport;
  });
}

/** One daily run: every step, in order, each isolated from the others. */
export async function runDailyRetentionCycle(deps: DailyRetentionDeps, config: DailyRetentionConfig): Promise<DailyRetentionResult> {
  const pauseMs = Math.max(0, Math.trunc(config.batchPauseMs || 0));
  const capScale = Math.min(Math.max(Math.trunc(config.capScale ?? 1), 1), 24);
  const budget = config.stepBudgetMs !== undefined && config.stepBudgetMs > 0 ? { budgetMs: config.stepBudgetMs } : {};
  const steps: DailyRetentionStepReport[] = [];

  // 1 + 2. Tokens and OAuth sign-in state (one cycle, two internal steps that are already isolated from each other).
  try {
    const tokens = await (deps.runTokenCleanup ?? runTokenCleanupCycle)(deps.runtimeDataSource, { batchSize: TOKEN_CLEANUP_BATCH, pauseMs, sleep: deps.sleep });
    steps.push(...tokenStepReports(tokens));
  } catch (error) {
    const label = errorLabelOf(error);
    steps.push({ step: 'auth-tokens', status: 'failed', rows: {}, error: label }, { step: 'oauth-transaction-state', status: 'failed', rows: {}, error: label });
  }

  // 3. Terminal outbox / event rows (owner-gated).
  try {
    const outbox = await (deps.runOutboxRetention ?? runOutboxRetentionCycle)(deps.runtimeDataSource, deps.lockDataSource, deps.tenantContext as never, {
      ...config.outbox,
      maxBatchesPerScope: config.outbox.maxBatchesPerScope * capScale,
      pauseMs,
      sleep: deps.sleep,
      ...budget,
    });
    if (!outbox.ran) {
      steps.push({ step: 'outbox', status: 'skipped', skipped: outbox.skipped ?? 'disabled', rows: {} });
    } else {
      steps.push({ step: 'outbox', status: 'ran', mode: outbox.mode, rows: { ...(outbox.rows as Record<OutboxRetentionTable, number>) }, capped: outbox.truncated > 0 });
    }
  } catch (error) {
    steps.push({ step: 'outbox', status: 'failed', rows: {}, error: errorLabelOf(error) });
  }

  // 4. AI conversations + usage ledger (owner-gated).
  try {
    if (config.aiMode === 'off') {
      steps.push({ step: 'ai-conversations', status: 'skipped', skipped: 'disabled', rows: {} });
    } else if (!deps.aiRetention) {
      steps.push({ step: 'ai-conversations', status: 'skipped', skipped: 'unavailable', rows: {} });
    } else {
      const ai = deps.aiRetention;
      const mode = config.aiMode;
      const locked = await withAdvisoryLock(deps.lockDataSource, AI_RETENTION_LOCK, () =>
        ai.runCycle(deps.runtimeDataSource, mode, { pauseMs, sleep: deps.sleep, batchScale: capScale, ...budget }),
      );
      if (!locked.acquired) {
        steps.push({ step: 'ai-conversations', status: 'skipped', skipped: 'locked', rows: {} });
      } else {
        const r = locked.value;
        steps.push({ step: 'ai-conversations', status: 'ran', mode, rows: { ai_conversation: r.conversations, ai_usage: r.usageRows }, capped: r.truncated > 0 });
      }
    }
  } catch (error) {
    steps.push({ step: 'ai-conversations', status: 'failed', rows: {}, error: errorLabelOf(error) });
  }

  // 5. #432 O5 (a): unshipped audit-ship outbox rows over 24 h, only while the sink is `none`.
  try {
    if (config.auditShipPurge !== true) {
      steps.push({ step: 'audit-ship-unshipped', status: 'skipped', skipped: 'disabled', rows: {} });
    } else {
      const r = await (deps.runAuditShipPurge ?? runAuditShipUnshippedPurge)(deps.runtimeDataSource, {
        pauseMs,
        sleep: deps.sleep,
        maxBatches: AUDIT_SHIP_PURGE_MAX_BATCHES * capScale,
        ...budget,
      });
      steps.push({ step: 'audit-ship-unshipped', status: 'ran', mode: 'purge', rows: { audit_ship_pending: r.purged }, batches: r.batches, capped: r.capped });
    }
  } catch (error) {
    steps.push({ step: 'audit-ship-unshipped', status: 'failed', rows: {}, error: errorLabelOf(error) });
  }

  // 6-8. Phase D-1 N1-N4 (each owner-gated, off by default; every step isolated inside, so this never throws per step).
  try {
    const personal = await (deps.runPersonalData ?? runPersonalDataRetention)(
      { runtimeDataSource: deps.runtimeDataSource, lockDataSource: deps.lockDataSource, tenantContext: deps.tenantContext, sleep: deps.sleep },
      config.personalData ?? PERSONAL_DATA_RETENTION_OFF,
      { pauseMs, capScale, ...budget, override: config.retentionOverride ?? NO_RETENTION_OVERRIDE, errorLabel: errorLabelOf },
    );
    steps.push(...personal);
  } catch (error) {
    const label = errorLabelOf(error);
    for (const step of ['notifications', 'sessions', 'login-history'] as const) steps.push({ step, status: 'failed', rows: {}, error: label });
  }

  return { steps };
}

export interface DailyRetentionLogger {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

const rowsText = (rows: Record<string, number>) =>
  Object.entries(rows)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ');

/**
 * Logs one line per step with the count per data type (fixed messages: step names, table names, counts, SQLSTATEs) and,
 * when any step failed, throws a fixed-message error AFTER every step has run (`daily retention cycle failed`, failure
 * counter, Sentry). Returns the total rows deleted or counted.
 */
export function reportDailyRetentionResult(result: DailyRetentionResult, logger: DailyRetentionLogger): number {
  let total = 0;
  for (const s of result.steps) {
    if (s.status === 'failed') {
      logger.error(`daily retention: step ${s.step} failed (${s.error ?? 'Error'}); the other steps still ran`);
      continue;
    }
    if (s.status === 'skipped') {
      logger.log(`daily retention: step ${s.step} skipped (${s.skipped})`);
      continue;
    }
    total += Object.values(s.rows).reduce((a, b) => a + b, 0);
    const verb = s.mode === 'report' ? 'would delete (report mode, nothing deleted)' : 'deleted';
    logger.log(`daily retention: step ${s.step} ${verb}: ${rowsText(s.rows)}${s.batches !== undefined ? ` batches=${s.batches}` : ''}`);
    if (s.overridden) logger.warn(`daily retention: step ${s.step} ran with the one-day 10 % guard override (RETENTION_PURGE_OVERRIDE_DATE / _STEPS)`);
    for (const line of refusalLines(s)) logger.warn(line);
    if (s.capped) logger.warn(`daily retention: step ${s.step} stopped at its cap; the rest is handled on the next run`);
  }
  const failed = result.steps.filter((s) => s.status === 'failed');
  if (failed.length) {
    const error = new Error(`daily retention: ${failed.length} step(s) failed: ${failed.map((s) => s.step).join(', ')} (details in the worker log)`);
    error.stack = error.message;
    throw error;
  }
  return total;
}

// ------------------------------------------------------------------------------------------- capped-streak visibility

/** A step stopped at its cap on this many consecutive runs ⇒ a warning: its backlog is not draining. */
export const DAILY_RETENTION_CAPPED_WARN_RUNS = 3;
/** Worker stats-hash field holding the consecutive capped runs per step (`outbox=2,ai-conversations=1`; empty = none). */
export const DAILY_RETENTION_CAPPED_STAT = 'dailyRetentionCappedStreaks';

export type CappedStreaks = Partial<Record<DailyRetentionStepName, number>>;

/** Parses the stat; anything malformed is ignored (fail safe: a lost streak only delays the warning). */
export function parseCappedStreaks(raw: string | null | undefined): CappedStreaks {
  const out: CappedStreaks = {};
  for (const part of (raw ?? '').split(',')) {
    const m = /^([a-z-]+)=(\d{1,6})$/.exec(part.trim());
    if (m && (DAILY_RETENTION_STEPS as readonly string[]).includes(m[1]!)) out[m[1] as DailyRetentionStepName] = Number(m[2]);
  }
  return out;
}

/** capped ⇒ +1; ran without reaching the cap ⇒ reset; skipped or failed ⇒ unchanged (no evidence either way). */
export function nextCappedStreaks(previous: CappedStreaks, result: DailyRetentionResult): CappedStreaks {
  const next: CappedStreaks = { ...previous };
  for (const s of result.steps) {
    if (s.status !== 'ran') continue;
    if (s.capped) next[s.step] = (previous[s.step] ?? 0) + 1;
    else delete next[s.step];
  }
  return next;
}

export function formatCappedStreaks(streaks: CappedStreaks): string {
  return DAILY_RETENTION_STEPS.filter((step) => (streaks[step] ?? 0) > 0)
    .map((step) => `${step}=${streaks[step]}`)
    .join(',');
}

/** One warning per step capped on DAILY_RETENTION_CAPPED_WARN_RUNS or more consecutive runs. Returns the steps warned about. */
export function warnPersistentlyCapped(streaks: CappedStreaks, logger: Pick<DailyRetentionLogger, 'warn'>): DailyRetentionStepName[] {
  const warned = DAILY_RETENTION_STEPS.filter((step) => (streaks[step] ?? 0) >= DAILY_RETENTION_CAPPED_WARN_RUNS);
  for (const step of warned) {
    logger.warn(`daily retention: step ${step} stopped at its cap on ${streaks[step]} consecutive runs; its backlog is not draining (raise its batch size or cap)`);
  }
  return warned;
}

// ------------------------------------------------------------------------------------------- retired settings

/** Settings the folded scans used to read; set, they are ignored. Warned about once at Worker boot (name only). */
export const RETIRED_RETENTION_ENV_VARS = Object.freeze(['WORKER_TOKEN_CLEANUP_INTERVAL_SECONDS', 'OUTBOX_RETENTION_INTERVAL_MINUTES', 'AI_RETENTION_INTERVAL_MINUTES'] as const);

/** The retired names that are set (non-empty) in `env`. Never returns or reads out a value. */
export function retiredRetentionEnvVarsSet(env: Readonly<Record<string, string | undefined>>): string[] {
  return RETIRED_RETENTION_ENV_VARS.filter((name) => (env[name] ?? '').trim() !== '');
}

/** One warning line naming the retired settings that are set (never their values); nothing when none is set. */
export function warnRetiredRetentionEnvVars(env: Readonly<Record<string, string | undefined>>, logger: Pick<DailyRetentionLogger, 'warn'>): string[] {
  const set = retiredRetentionEnvVarsSet(env);
  if (set.length) {
    logger.warn(
      `daily retention: ${set.join(', ')} ${set.length === 1 ? 'is' : 'are'} set but no longer read (retention runs once a day: WORKER_DAILY_RETENTION_INTERVAL_SECONDS); remove ${set.length === 1 ? 'it' : 'them'}`,
    );
  }
  return set;
}
