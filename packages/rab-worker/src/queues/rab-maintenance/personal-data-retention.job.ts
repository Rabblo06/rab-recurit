import { DataSource } from 'typeorm';

import { organisationIds } from '@rab/server/engine/worker-shared/maintenance-catalogue';
import { runScopedForOrg } from '../../core/database/scoped-job';
import { withAdvisoryLock } from '../../core/locking/advisory-lock';

/**
 * Phase D-1 retention N1-N4 (owner H15 periods; H49 2026-12-26: SQL-REVIEW §93.1-§93.3 + §102 A1/A2, Q-D3 guard; not A3):
 * three steps of the daily retention job, each through the reviewed functions of RetentionPurgeFunctions1786724570000
 * (core/retention-purge-sql.ts) and nothing else. This file holds no DELETE statement of its own.
 *
 *   notifications   core.notification (+ core.push_delivery by cascade), per organisation, bound as the tenant context (the
 *                   invoker function sees exactly the organisation's rows; FORCE RLS applies). Read > NOTIFICATION_RETENTION_
 *                   READ_DAYS (floor 90 d) or unread > NOTIFICATION_RETENTION_UNREAD_DAYS (floor 180 d), both from created_at.
 *   sessions        core.user_session (+ core.login_handoff by cascade), system-wide definer: ended > SESSION_RETENTION_DAYS
 *                   (floor 30 d) ago AND its refresh family dead (never resurrects a family: SQL-REVIEW §93.2).
 *   login-history   core.login_history, system-wide definer: > LOGIN_HISTORY_RETENTION_DAYS (floor 365 d), never while an
 *                   audit-ship row is pending.
 *
 * MODES (each step on its own): `off` (default) touches nothing; `report` runs only the read-only count function; `purge`
 * deletes behind the 10 % guard (owner Q-D3), per organisation for notifications and per run for the others:
 *   - count first (candidates and total in one statement, the same predicate as the purge);
 *   - candidates = 0 ⇒ nothing to do; total 0 / NULL / not a number, or candidates > total ⇒ REFUSE (fail closed);
 *   - candidates × 10 > total ⇒ REFUSE unless the one-day override names this step today; a refusal deletes nothing and is
 *     logged with both counts and the period;
 *   - otherwise purge in batches of at most PERSONAL_DATA_RETENTION_BATCH and STOP once this run has deleted `candidates`
 *     rows (the cap is per run, never per batch), or at the batch cap / time budget (`capped`, the rest goes tomorrow).
 * Logs carry step names, counts, periods and SQLSTATEs only: never a row, an id or an email.
 *
 * OVERRIDE (owner's one approved backlog run, Q-D3): RETENTION_PURGE_OVERRIDE_DATE=YYYY-MM-DD (valid only on that UTC day)
 * AND RETENTION_PURGE_OVERRIDE_STEPS=<comma list of these step names>. Both must be set and well formed, or the override is
 * ignored with a warning (fail closed). It lifts only the 10 % refusal, never the floors, the mode or the per-run cap. Read
 * from the raw environment (not the validated class): a malformed value must never stop the process booting.
 *
 * LOCKS: each step takes its own session advisory lock on the direct connection (never nested), so a second replica skips
 * the step instead of counting and deleting in parallel. The session and login-history functions also serialise each batch
 * with their own transaction lock.
 */

export const PERSONAL_DATA_RETENTION_STEPS = Object.freeze(['notifications', 'sessions', 'login-history'] as const);
export type PersonalDataRetentionStep = (typeof PERSONAL_DATA_RETENTION_STEPS)[number];
export type PersonalDataRetentionMode = 'off' | 'report' | 'purge';

/** Rows per purge call (the functions accept 1..10 000). */
export const PERSONAL_DATA_RETENTION_BATCH = 1_000;
/** Purge calls per scope per run, before the daily cap scale (× capScale, like the outbox and AI steps). */
export const PERSONAL_DATA_RETENTION_MAX_BATCHES = 20;

/** The database floors, repeated here so a bad configuration refuses before any call (the functions refuse too: 22023). */
export const PERSONAL_DATA_RETENTION_FLOOR_DAYS = Object.freeze({ notificationRead: 90, notificationUnread: 180, session: 30, loginHistory: 365 });

export const PERSONAL_DATA_RETENTION_LOCKS: Readonly<Record<PersonalDataRetentionStep, string>> = Object.freeze({
  notifications: 'crewflow:notification-retention:v1',
  sessions: 'crewflow:session-retention:v1',
  'login-history': 'crewflow:login-history-retention-run:v1',
});

export interface PersonalDataRetentionConfig {
  notifications: { mode: PersonalDataRetentionMode; readDays: number; unreadDays: number };
  sessions: { mode: PersonalDataRetentionMode; days: number };
  loginHistory: { mode: PersonalDataRetentionMode; days: number };
}

export const PERSONAL_DATA_RETENTION_OFF: PersonalDataRetentionConfig = Object.freeze({
  notifications: { mode: 'off', readDays: 90, unreadDays: 180 },
  sessions: { mode: 'off', days: 30 },
  loginHistory: { mode: 'off', days: 365 },
}) as PersonalDataRetentionConfig;

const modeOf = (value: unknown): PersonalDataRetentionMode => (value === 'report' || value === 'purge' ? value : 'off');

/** From the validated environment (EnvironmentService.get). Anything but `report` / `purge` is `off` (fail closed). */
export function resolvePersonalDataRetentionConfig(env: { get(key: string): unknown }): PersonalDataRetentionConfig {
  const n = (key: string) => Number(env.get(key));
  return {
    notifications: { mode: modeOf(env.get('NOTIFICATION_RETENTION_MODE')), readDays: n('NOTIFICATION_RETENTION_READ_DAYS'), unreadDays: n('NOTIFICATION_RETENTION_UNREAD_DAYS') },
    sessions: { mode: modeOf(env.get('SESSION_RETENTION_MODE')), days: n('SESSION_RETENTION_DAYS') },
    loginHistory: { mode: modeOf(env.get('LOGIN_HISTORY_RETENTION_MODE')), days: n('LOGIN_HISTORY_RETENTION_DAYS') },
  };
}

// ------------------------------------------------------------------------------------------- the one-day override

export interface RetentionOverride {
  /** Steps whose 10 % refusal is lifted for this run (empty = none). */
  steps: ReadonlySet<PersonalDataRetentionStep>;
  /** A fixed warning when the keys were set but ignored (never their values). */
  warning?: string;
}

export const NO_RETENTION_OVERRIDE: RetentionOverride = Object.freeze({ steps: new Set<PersonalDataRetentionStep>() });

/** `YYYY-MM-DD` that is a real calendar day. */
function isCalendarDay(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === value;
}

/**
 * RETENTION_PURGE_OVERRIDE_DATE + RETENTION_PURGE_OVERRIDE_STEPS, both required. Ignored (no step lifted) with a warning
 * when only one is set, the date is malformed or not today (UTC), or the step list is empty or names anything unknown.
 */
export function parseRetentionOverride(env: Readonly<Record<string, string | undefined>>, now: Date = new Date()): RetentionOverride {
  const date = (env.RETENTION_PURGE_OVERRIDE_DATE ?? '').trim();
  const list = (env.RETENTION_PURGE_OVERRIDE_STEPS ?? '').trim();
  if (!date && !list) return NO_RETENTION_OVERRIDE;
  const ignored = (why: string): RetentionOverride => ({
    steps: new Set(),
    warning: `retention purge override ignored (${why}); the 10 % guard applies to every step`,
  });
  if (!date || !list) return ignored('RETENTION_PURGE_OVERRIDE_DATE and RETENTION_PURGE_OVERRIDE_STEPS must both be set');
  if (!isCalendarDay(date)) return ignored('RETENTION_PURGE_OVERRIDE_DATE is not a YYYY-MM-DD day');
  if (date !== now.toISOString().slice(0, 10)) return ignored('RETENTION_PURGE_OVERRIDE_DATE is not today (UTC)');
  const names = list.split(',').map((s) => s.trim());
  if (names.some((s) => !(PERSONAL_DATA_RETENTION_STEPS as readonly string[]).includes(s))) {
    return ignored('RETENTION_PURGE_OVERRIDE_STEPS must list only notifications, sessions, login-history');
  }
  return { steps: new Set(names as PersonalDataRetentionStep[]) };
}

// ------------------------------------------------------------------------------------------- the 10 % guard

export type GuardDecision = 'nothing' | 'proceed' | 'refuse-total' | 'refuse-share';

/** Owner Q-D3 / SQL-REVIEW §102 A1. Pure. */
export function retentionGuard(candidates: unknown, total: unknown, overridden: boolean): GuardDecision {
  const c = Number(candidates);
  const t = Number(total);
  if (candidates === null || candidates === undefined || !Number.isSafeInteger(c) || c < 0) return 'refuse-total';
  if (c === 0) return 'nothing';
  if (total === null || total === undefined || !Number.isSafeInteger(t) || t <= 0 || c > t) return 'refuse-total';
  if (c * 10 > t && !overridden) return 'refuse-share';
  return 'proceed';
}

// ------------------------------------------------------------------------------------------- one guarded scope

export interface ScopeOutcome {
  candidates: number;
  total: number;
  deleted: number;
  batches: number;
  refused?: 'total' | 'share';
  capped: boolean;
}

export interface GuardedScopeOptions {
  mode: 'report' | 'purge';
  overridden: boolean;
  count: () => Promise<{ candidates: unknown; total: unknown }>;
  purgeBatch: (batch: number) => Promise<number>;
  maxBatches: number;
  pauseMs: number;
  sleep: (ms: number) => Promise<void>;
  deadline: number;
  now: () => number;
}

/** Count, decide, and (purge mode, allowed) delete at most `candidates` rows in bounded batches. */
export async function runGuardedScope(o: GuardedScopeOptions): Promise<ScopeOutcome> {
  const counted = await o.count();
  const decision = retentionGuard(counted.candidates, counted.total, o.overridden);
  const candidates = Number(counted.candidates) || 0;
  const total = Number(counted.total) || 0;
  const base = { candidates, total, deleted: 0, batches: 0, capped: false };
  if (decision === 'nothing') return base;
  if (decision === 'refuse-total') return { ...base, refused: 'total' };
  if (o.mode === 'report') return decision === 'refuse-share' ? { ...base, refused: 'share' } : base;
  if (decision === 'refuse-share') return { ...base, refused: 'share' };
  let deleted = 0;
  let batches = 0;
  while (deleted < candidates) {
    if (batches >= o.maxBatches || o.now() >= o.deadline) return { ...base, deleted, batches, capped: true };
    if (batches > 0 && o.pauseMs > 0) await o.sleep(o.pauseMs);
    const want = Math.min(PERSONAL_DATA_RETENTION_BATCH, candidates - deleted);
    const n = Number(await o.purgeBatch(want)) || 0;
    batches += 1;
    deleted += n;
    if (n < want) break; // drained (or the rest became ineligible since the count)
  }
  return { ...base, deleted, batches };
}

// ------------------------------------------------------------------------------------------- the three steps

type TenantContextService = Parameters<typeof runScopedForOrg>[0];

export interface PersonalDataStepReport {
  step: PersonalDataRetentionStep;
  status: 'ran' | 'skipped' | 'failed';
  mode?: 'report' | 'purge';
  skipped?: 'disabled' | 'locked';
  /** purge: rows deleted; report: rows a purge would delete (candidates). */
  rows: Record<string, number>;
  batches?: number;
  capped?: boolean;
  /** Scopes the 10 % guard (or a bad total) refused this run; nothing was deleted in them. */
  refusals?: Array<{ scope: 'organisation' | 'system'; reason: 'total' | 'share'; candidates: number; total: number; period: string }>;
  overridden?: boolean;
  error?: string;
}

export interface PersonalDataRetentionDeps {
  runtimeDataSource: DataSource;
  lockDataSource: DataSource;
  tenantContext: TenantContextService;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface PersonalDataRunOptions {
  pauseMs: number;
  capScale: number;
  budgetMs?: number;
  override: RetentionOverride;
  /** Error label (SQLSTATE or class name), from the daily job. */
  errorLabel: (error: unknown) => string;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function assertDays(label: string, value: number, floor: number): void {
  if (!Number.isInteger(value) || value < floor) throw new Error(`personal-data retention: ${label} ${value} d is below the ${floor} d floor`);
}

/** The three steps, in order, each isolated (a failure is reported and the next step still runs). */
export async function runPersonalDataRetention(
  deps: PersonalDataRetentionDeps,
  config: PersonalDataRetentionConfig,
  options: PersonalDataRunOptions,
): Promise<PersonalDataStepReport[]> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const maxBatches = PERSONAL_DATA_RETENTION_MAX_BATCHES * Math.min(Math.max(Math.trunc(options.capScale || 1), 1), 24);
  const deadlineFrom = () => (options.budgetMs !== undefined && options.budgetMs > 0 ? now() + options.budgetMs : Number.POSITIVE_INFINITY);
  const reports: PersonalDataStepReport[] = [];

  const step = async (
    name: PersonalDataRetentionStep,
    mode: PersonalDataRetentionMode,
    validate: () => void,
    body: (mode: 'report' | 'purge', overridden: boolean, deadline: number) => Promise<Omit<PersonalDataStepReport, 'step' | 'status' | 'mode'>>,
  ) => {
    if (mode === 'off') {
      reports.push({ step: name, status: 'skipped', skipped: 'disabled', rows: {} });
      return;
    }
    try {
      validate();
      const overridden = mode === 'purge' && options.override.steps.has(name);
      const locked = await withAdvisoryLock(deps.lockDataSource, PERSONAL_DATA_RETENTION_LOCKS[name], () => body(mode, overridden, deadlineFrom()));
      if (!locked.acquired) reports.push({ step: name, status: 'skipped', skipped: 'locked', rows: {} });
      else reports.push({ step: name, status: 'ran', mode, ...locked.value, ...(overridden ? { overridden } : {}) });
    } catch (error) {
      reports.push({ step: name, status: 'failed', rows: {}, error: options.errorLabel(error) });
    }
  };

  const common = (deadline: number) => ({ maxBatches, pauseMs: options.pauseMs, sleep, deadline, now });

  // N1/N2: per organisation, the organisation bound as the tenant context (the invoker functions return 0 without one).
  const nc = config.notifications;
  await step(
    'notifications',
    nc.mode,
    () => {
      assertDays('notification read retention', nc.readDays, PERSONAL_DATA_RETENTION_FLOOR_DAYS.notificationRead);
      assertDays('notification unread retention', nc.unreadDays, PERSONAL_DATA_RETENTION_FLOOR_DAYS.notificationUnread);
      if (nc.unreadDays < nc.readDays) throw new Error('personal-data retention: unread notification retention is shorter than read');
    },
    async (mode, overridden, deadline) => {
      let deleted = 0;
      let batches = 0;
      let capped = false;
      const refusals: NonNullable<PersonalDataStepReport['refusals']> = [];
      for await (const organisationId of organisationIds(deps.runtimeDataSource)) {
        if (now() >= deadline) {
          capped = true;
          break;
        }
        const r = await runGuardedScope({
          mode,
          overridden,
          count: async () => {
            const [row] = await runScopedForOrg(
              deps.tenantContext,
              organisationId,
              null,
              (m) =>
                m.query<Array<{ candidates: unknown; total: unknown }>>(
                  'SELECT candidates, total FROM core.count_expired_notifications(make_interval(days => $1), make_interval(days => $2))',
                  [nc.readDays, nc.unreadDays],
                ),
              { readOnly: true },
            );
            return { candidates: row?.candidates, total: row?.total };
          },
          purgeBatch: async (batch) => {
            const [row] = await runScopedForOrg(deps.tenantContext, organisationId, null, (m) =>
              m.query<Array<{ n: unknown }>>(
                'SELECT core.purge_expired_notifications(make_interval(days => $1), make_interval(days => $2), $3::integer, false) AS n',
                [nc.readDays, nc.unreadDays, batch],
              ),
            );
            return Number(row?.n ?? 0);
          },
          ...common(deadline),
        });
        deleted += mode === 'report' ? (r.refused === 'total' ? 0 : r.candidates) : r.deleted;
        batches += r.batches;
        capped ||= r.capped;
        if (r.refused) refusals.push({ scope: 'organisation', reason: r.refused, candidates: r.candidates, total: r.total, period: `read ${nc.readDays} d / unread ${nc.unreadDays} d` });
      }
      return { rows: { notification: deleted }, batches, capped, ...(refusals.length ? { refusals } : {}) };
    },
  );

  // N3 / N4: system-wide, through the rab_secure_owner definers (no tenant context: these tables are pre-auth identity data).
  const systemStep = async (
    name: 'sessions' | 'login-history',
    table: 'user_session' | 'login_history',
    mode: PersonalDataRetentionMode,
    retentionDays: number,
    floor: number,
    countSql: string,
    purgeSql: string,
  ) =>
    step(
      name,
      mode,
      () => assertDays(`${table} retention`, retentionDays, floor),
      async (m, overridden, deadline) => {
        const r = await runGuardedScope({
          mode: m,
          overridden,
          count: async () => {
            const [row] = (await deps.runtimeDataSource.query(countSql, [retentionDays])) as Array<{ candidates: unknown; total: unknown }>;
            return { candidates: row?.candidates, total: row?.total };
          },
          purgeBatch: async (batch) => {
            const [row] = (await deps.runtimeDataSource.query(purgeSql, [retentionDays, batch])) as Array<{ n: unknown }>;
            return Number(row?.n ?? 0);
          },
          ...common(deadline),
        });
        const rows = { [table]: m === 'report' ? (r.refused === 'total' ? 0 : r.candidates) : r.deleted };
        return {
          rows,
          batches: r.batches,
          capped: r.capped,
          ...(r.refused ? { refusals: [{ scope: 'system' as const, reason: r.refused, candidates: r.candidates, total: r.total, period: `${retentionDays} d` }] } : {}),
        };
      },
    );

  await systemStep(
    'sessions',
    'user_session',
    config.sessions.mode,
    config.sessions.days,
    PERSONAL_DATA_RETENTION_FLOOR_DAYS.session,
    'SELECT candidates, total FROM core.worker_count_user_session_retention(make_interval(days => $1))',
    'SELECT core.worker_cleanup_user_sessions(make_interval(days => $1), $2::integer, false) AS n',
  );
  await systemStep(
    'login-history',
    'login_history',
    config.loginHistory.mode,
    config.loginHistory.days,
    PERSONAL_DATA_RETENTION_FLOOR_DAYS.loginHistory,
    'SELECT candidates, total FROM core.worker_count_login_history_retention(make_interval(days => $1))',
    'SELECT core.worker_cleanup_login_history(make_interval(days => $1), $2::integer, false) AS n',
  );

  return reports;
}

/**
 * Fixed lines for the refusals of one step, one per (scope kind, reason), with the number of scopes, the summed counts and
 * the period: never an organisation id or a row.
 */
export function refusalLines(report: { step: string; mode?: 'report' | 'purge'; refusals?: PersonalDataStepReport['refusals'] }): string[] {
  const groups = new Map<string, { scope: string; reason: 'total' | 'share'; n: number; candidates: number; total: number; period: string }>();
  for (const r of report.refusals ?? []) {
    const key = `${r.scope}|${r.reason}`;
    const g = groups.get(key) ?? { scope: r.scope, reason: r.reason, n: 0, candidates: 0, total: 0, period: r.period };
    g.n += 1;
    g.candidates += r.candidates;
    g.total += r.total;
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => {
    const where = `in ${g.n} ${g.scope} scope${g.n === 1 ? '' : 's'}`;
    const counts = `(candidates=${g.candidates} total=${g.total} period=${g.period}); nothing deleted`;
    return g.reason === 'total'
      ? `daily retention: step ${report.step} refused ${where}: the total count is missing or smaller than the candidates ${counts}`
      : `daily retention: step ${report.step} ${report.mode === 'report' ? 'would be refused' : 'refused'} ${where} by the 10 % guard ${counts}`;
  });
}
