import { SecurityAuditSink } from '../../engine/core-modules/audit-sink/security-audit-sink';
import {
  describeSemanticDrift,
  isCreateRoleHardeningOnly,
  readSemanticPosture,
  SemanticDrift,
  semanticDriftFromGolden,
  semanticDriftFromSnapshot,
  SemanticPosture,
  SemanticQuery,
} from './semantic-posture';
import { SEMANTIC_GOLDEN_BY_MAJOR } from './semantic-golden';
import { OWNER_LOGIN_CREATEROLE_MARK_SQL, ownerLoginCreateRoleExpiryProblems, ownerLoginRolePostureProblems } from '../boot-checks/owner-login-posture';

/**
 * The semantic posture check at boot and on a timer (M0 §6.4 control 4). READ ONLY: it never rewrites, re-grants or
 * repairs a security object — that would let whoever planted the change decide what "repaired" means.
 *
 * Boot (`assertSemanticPostureAtBoot`, called by runDatabaseBootGates on the gate session):
 *   - the object section must equal the committed golden for this PostgreSQL major (semantic-golden.ts); any difference
 *     refuses (the caller exits non-zero, the process never becomes ready);
 *   - no golden for this major: refused in production (fail closed, D4: unsupported major), a WARNING elsewhere;
 *   - returns the snapshot, the baseline for the monitor.
 * Monitor (`SemanticPostureMonitor`, started by the API / Worker after boot):
 *   - every `intervalMs` (default 30 min; an explicit 1-60 min: SEMANTIC_MONITOR_*_INTERVAL_MS; idle-quiet,
 *     perf/idle-health-readyz — it was 5 min / 30 s, which kept a scale-to-zero database awake), on the multiples of the
 *     interval on the epoch (perf step 7: the API's and the Worker's checks run at the same instants as the Worker's other
 *     aligned background work, hh:00 and hh:30 UTC by default, instead of each at its own boot phase; the first running
 *     check comes at most one interval after start, as before, never later): the full posture (objects,
 *     workspaces, roles) is compared with the boot baseline, and the owner-login role rules (backdoor logins, reachability,
 *     inventory) are re-run. Never per request and never per health check: /readyz reads only `ready()` (memory);
 *   - on drift: `ready()` turns false (the readiness endpoint reports unready, so an orchestrator stops routing / restarts
 *     into the boot refusal), one sanitised alert line is logged and a `security.posture.drift` event goes to the external
 *     audit sink. It stays unready until the process restarts and passes the boot check again (no auto-clear).
 *   - a failed check (database unreachable, timeout) is NOT drift: it is logged and retried on the next tick; readiness is
 *     left to the process's own database health check.
 */
export class SemanticPostureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SemanticPostureError';
  }
}

export interface BootSemanticResult {
  posture: SemanticPosture;
  warnings: string[];
}

export async function assertSemanticPostureAtBoot(
  query: SemanticQuery,
  input: {
    production: boolean;
    label: string;
    golden?: Readonly<Record<number, readonly string[]>>;
  },
): Promise<BootSemanticResult> {
  const posture = await readSemanticPosture(query);
  const golden = (input.golden ?? SEMANTIC_GOLDEN_BY_MAJOR)[posture.serverMajor];
  if (!golden) {
    const message = `no reviewed semantic posture golden for PostgreSQL ${posture.serverMajor} (supported: ${Object.keys(input.golden ?? SEMANTIC_GOLDEN_BY_MAJOR).join(', ') || 'none'})`;
    if (input.production) throw new SemanticPostureError(`the ${input.label} refuses to start: ${message}. Generate and review it before serving production.`);
    return { posture, warnings: [`semantic posture NOT verified at boot: ${message}`] };
  }
  const drifts = semanticDriftFromGolden(posture, golden);
  const warnings: string[] = [];
  if (posture.workspaces.size > 0 && !golden.some((l) => l.startsWith('ws|'))) {
    warnings.push(`semantic posture: the PostgreSQL ${posture.serverMajor} golden has no workspace template; ${posture.workspaces.size} workspace schema(s) not compared (posture golden, RLS gate and fingerprints still apply)`);
  }
  if (drifts.length) {
    throw new SemanticPostureError(
      `the ${input.label} refuses to start: the database's security objects differ from the reviewed posture (policies / functions / triggers / RLS / audit ACL / owners / settings): ${describeSemanticDrift(drifts)}. Do not serve; investigate — never "fix" by regenerating the golden from this database.`,
    );
  }
  return { posture, warnings };
}

/** Default time between two running checks (the boot check is separate and unchanged). */
export const SEMANTIC_MONITOR_DEFAULT_INTERVAL_MS = 30 * 60_000;
/** The shortest interval an operator may choose explicitly (always-on deployments that want drift seen sooner). */
export const SEMANTIC_MONITOR_MIN_INTERVAL_MS = 60_000;
/** The longest: drift is never left unseen for more than an hour. Above 30 min is allowed but warned about. */
export const SEMANTIC_MONITOR_MAX_INTERVAL_MS = 60 * 60_000;
const SEMANTIC_MONITOR_WARN_ABOVE_MS = 30 * 60_000;

export const POSTURE_MONITOR_INTERVAL_ENV = 'SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES';

/**
 * The running check's interval from SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES (whole minutes; unset or blank = the
 * 30-minute default, never raised). Read here, in the monitor module, so the API and the Worker (both start the monitor
 * through startSecurityPostureMonitoring, neither passes an interval) follow the same setting. Anything that is not a whole
 * number of minutes from 1 to 60 throws: the caller refuses to start (fail closed). An explicit value below 15 is honoured
 * (it keeps the database awake: always-on deployments only); above 30 is honoured with a warning.
 */
export function postureMonitorIntervalMsFromEnv(env: Record<string, string | undefined>, log?: (line: string) => void): number | undefined {
  const raw = env[POSTURE_MONITOR_INTERVAL_ENV]?.trim();
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d{1,2}$/.test(raw) || Number(raw) < 1 || Number(raw) * 60_000 > SEMANTIC_MONITOR_MAX_INTERVAL_MS) {
    throw new Error(`${POSTURE_MONITOR_INTERVAL_ENV} must be a whole number of minutes between 1 and 60`);
  }
  const ms = Number(raw) * 60_000;
  if (ms > SEMANTIC_MONITOR_WARN_ABOVE_MS) {
    (log ?? ((line: string) => console.error(line)))( // eslint-disable-line no-console
      `[posture-monitor] WARNING ${POSTURE_MONITOR_INTERVAL_ENV}=${raw}: posture drift can go unseen for up to ${raw} minutes (the default is 30)`,
    );
  }
  return ms;
}

/**
 * Perf step 7: the next running check, the first multiple of `intervalMs` on the epoch strictly after `afterMs`. Every API
 * and Worker process with the same interval checks at the same instants, together with the Worker's aligned scans.
 */
export function nextAlignedCheckAt(afterMs: number, intervalMs: number): number {
  if (!Number.isInteger(intervalMs) || intervalMs <= 0) throw new Error('posture monitor: the interval must be a positive whole number of ms');
  return (Math.floor(afterMs / intervalMs) + 1) * intervalMs;
}

/** The interval the monitor actually uses: the 30-minute default when none is given, otherwise kept within 1-60 minutes. */
export function semanticMonitorIntervalMs(intervalMs?: number): number {
  const wanted = intervalMs === undefined || !Number.isFinite(intervalMs) ? SEMANTIC_MONITOR_DEFAULT_INTERVAL_MS : intervalMs;
  return Math.min(SEMANTIC_MONITOR_MAX_INTERVAL_MS, Math.max(SEMANTIC_MONITOR_MIN_INTERVAL_MS, wanted));
}

export interface SemanticMonitorOptions {
  /** Opens a session for one check (the process's own login) and returns it with its release function. */
  session: () => Promise<{ query: SemanticQuery; release: () => Promise<void> }>;
  baseline: SemanticPosture;
  intervalMs?: number;
  sink?: SecurityAuditSink;
  log?: (line: string) => void;
  processLabel: string;
  /** Production: rule 1 also refuses ownership of the current database (owner decision 2026-11-19; owner-login-posture.ts). */
  production?: boolean;
  /** Test seam: the clock the aligned schedule reads (default Date.now). */
  now?: () => number;
}

export interface SemanticMonitorState {
  ready: boolean;
  lastCheckAt: Date | null;
  lastDrift: SemanticDrift[];
  lastRoleProblems: string[];
  checks: number;
}

export class SemanticPostureMonitor {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly state: SemanticMonitorState = { ready: true, lastCheckAt: null, lastDrift: [], lastRoleProblems: [], checks: 0 };

  /** The comparison baseline: the boot snapshot, re-taken only after the one expected change (isCreateRoleHardeningOnly). */
  private baseline: SemanticPosture;

  constructor(private readonly options: SemanticMonitorOptions) {
    this.baseline = options.baseline;
  }

  ready(): boolean {
    return this.state.ready;
  }

  snapshot(): Readonly<SemanticMonitorState> {
    return { ...this.state };
  }

  start(): void {
    if (this.timer) return;
    // No interval passed (the API and the Worker pass none): the environment setting, else the 30-minute default.
    const interval = semanticMonitorIntervalMs(this.options.intervalMs ?? postureMonitorIntervalMsFromEnv(process.env, this.options.log));
    this.scheduleNext(interval, -Infinity);
  }

  /**
   * Perf step 7: one timer at a time, each for the next aligned slot (nextAlignedCheckAt), re-armed after it fires. A timer
   * that fires a few ms early still waits for the FOLLOWING slot (never two checks for one slot); a process that slept
   * past several slots checks once at the next one. The gap between two checks is never more than one interval.
   */
  private scheduleNext(interval: number, lastSlot: number): void {
    const now = (this.options.now ?? Date.now)();
    const slot = nextAlignedCheckAt(Math.max(now, lastSlot), interval);
    // Review L2: the delay is never more than one interval, even when the wall clock stepped back (an NTP step, a VM
    // resume): the check then comes one interval after the last one, and re-aligns once the clock passes the slot again.
    const timer = setTimeout(() => {
      if (this.timer !== timer) return; // stopped (or restarted) meanwhile
      void this.checkOnce();
      this.scheduleNext(interval, slot);
    }, Math.min(interval, Math.max(0, slot - now)));
    timer.unref();
    this.timer = timer;
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** One comparison. Never throws: a failed read is logged and retried next tick. */
  async checkOnce(): Promise<SemanticMonitorState> {
    if (this.running) return this.snapshot();
    this.running = true;
    const log = this.options.log ?? ((line: string) => console.error(line)); // eslint-disable-line no-console
    let session: Awaited<ReturnType<SemanticMonitorOptions['session']>> | null = null;
    try {
      session = await this.options.session();
      const now = await readSemanticPosture(session.query);
      const drift = semanticDriftFromSnapshot(this.baseline, now);
      // Re-review R3: an expired CREATEROLE grace period is a role problem too (readiness false, one alert, one event).
      const roleProblems = [
        ...(await ownerLoginRolePostureProblems(session.query, { refuseDatabaseOwnership: this.options.production === true })),
        ...ownerLoginCreateRoleExpiryProblems((await session.query(OWNER_LOGIN_CREATEROLE_MARK_SQL))[0]),
      ];
      this.state.lastCheckAt = new Date();
      this.state.checks += 1;
      if (!roleProblems.length && isCreateRoleHardeningOnly(drift)) {
        // Owner decision M1: db-harden removed CREATEROLE after the first migrate. Expected; never a 503, no restart needed.
        log(`[posture-monitor] ${this.options.processLabel}: crewflow_owner lost CREATEROLE (the expected hardening after the schema bootstrap); the baseline is re-taken (sha256 ${this.baseline.sha256.slice(0, 12)} -> ${now.sha256.slice(0, 12)}). Readiness unchanged.`);
        this.baseline = now;
      } else if (drift.length || roleProblems.length) {
        this.state.ready = false;
        this.state.lastDrift = drift;
        this.state.lastRoleProblems = roleProblems;
        const detail = [describeSemanticDrift(drift), ...roleProblems].filter(Boolean).join('; ');
        log(`[posture-monitor] SECURITY ALERT ${this.options.processLabel}: the database security posture changed since boot (sha256 ${this.baseline.sha256.slice(0, 12)} -> ${now.sha256.slice(0, 12)}): ${detail}. Readiness is now FALSE; nothing was changed back.`);
        await this.options.sink
          ?.emit({
            type: 'security.posture.drift',
            severity: 'critical',
            process: this.options.processLabel,
            detail: { baseline: this.baseline.sha256, current: now.sha256, sections: drift.map((d) => d.section), roleProblems: roleProblems.length },
          })
          .catch(() => undefined);
      }
    } catch (error) {
      log(`[posture-monitor] check failed for ${this.options.processLabel} (driver code ${(error as { code?: string })?.code ?? 'unknown'}); retrying on the next tick`);
    } finally {
      if (session) await session.release().catch(() => undefined);
      this.running = false;
    }
    return this.snapshot();
  }
}
