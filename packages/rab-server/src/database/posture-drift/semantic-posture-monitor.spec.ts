/**
 * Owner decision M1 (docs point a): db-harden removes CREATEROLE from crewflow_owner right after the first migrate, while the
 * API and the Worker already run. That ONE expected change (crewflow_owner createrole=true -> false; the mark is a COMMENT the
 * posture does not hold) must not turn readiness false (no 503, no restart needed): the monitor re-takes its baseline. Any
 * other role or object change is still drift. No database: a fake session answers the posture and role-rule queries.
 */
import type { SecurityAuditSink } from '../../engine/core-modules/audit-sink/security-audit-sink';
import { ownerLoginPostureAnswer } from '../../__tests__/helpers/owner-login-posture-fake';
import { OWNER_LOGIN_CREATEROLE_MARK_SQL } from '../boot-checks/owner-login-posture';
import {
  nextAlignedCheckAt,
  postureMonitorIntervalMsFromEnv,
  SEMANTIC_MONITOR_DEFAULT_INTERVAL_MS,
  SEMANTIC_MONITOR_MAX_INTERVAL_MS,
  SEMANTIC_MONITOR_MIN_INTERVAL_MS,
  SemanticPostureMonitor,
  semanticMonitorIntervalMs,
} from './semantic-posture-monitor';
import { isCreateRoleHardeningOnly, readSemanticPosture, SEMANTIC_OBJECT_SQL, SEMANTIC_ROLE_SQL, SemanticDrift } from './semantic-posture';

const ownerLine = (createrole: boolean) =>
  `role|crewflow_owner|login=true|super=false|bypassrls=false|createrole=${createrole}|createdb=false|replication=false|inherit=true|validuntil=-`;
const otherLine = (createrole: boolean) =>
  `role|crewflow_app|login=false|super=false|bypassrls=false|createrole=${createrole}|createdb=false|replication=false|inherit=true|validuntil=-`;
const CORE = ['policy|core.organisation|org_isolation|PERMISSIVE|ALL|-|USING:x|CHECK:x'];

/** A fake database: `state` can be changed between checks. */
function fakeDb(initial: { roles: string[]; core?: string[] }) {
  const state = {
    roles: [...initial.roles],
    core: [...(initial.core ?? CORE)],
    /** The login's CREATEROLE and its mark (re-review R3). */
    mark: { createrole: false, mark_pending: false, mark_expired: false } as Record<string, boolean>,
  };
  const query = async (sql: string) => {
    if (sql === 'BEGIN READ ONLY' || sql === 'ROLLBACK') return [];
    // readSemanticPosture's transaction-local search_path pin (#253), and the read / restore it uses only inside a caller's
    // transaction. Exact statements; anything else still throws below.
    if (sql === `SELECT pg_catalog.set_config('search_path', 'pg_catalog, public, pg_temp', true)`) return [{ set_config: 'pg_catalog, public, pg_temp' }];
    if (sql === `SELECT pg_catalog.current_setting('search_path') AS sp`) return [{ sp: '"$user", public' }];
    if (sql === `SELECT pg_catalog.set_config('search_path', $1, true)`) return [{ set_config: '"$user", public' }];
    if (sql.includes("current_setting('server_version_num')")) return [{ v: 160016 }];
    if (sql === SEMANTIC_OBJECT_SQL) return state.core.map((line) => ({ schema: 'core', line }));
    if (sql === SEMANTIC_ROLE_SQL) return state.roles.map((line) => ({ line }));
    if (sql === OWNER_LOGIN_CREATEROLE_MARK_SQL) return [state.mark];
    const posture = ownerLoginPostureAnswer(sql);
    if (posture) return posture;
    throw new Error(`unexpected SQL ${sql.slice(0, 40)}`);
  };
  return { state, query };
}

async function monitorOn(db: ReturnType<typeof fakeDb>) {
  const baseline = await readSemanticPosture(db.query);
  const lines: string[] = [];
  const events: unknown[] = [];
  const sink = { mode: 'stdout', emit: async (e: unknown) => void events.push(e) } as unknown as SecurityAuditSink;
  const monitor = new SemanticPostureMonitor({
    session: async () => ({ query: db.query, release: async () => undefined }),
    baseline,
    sink,
    log: (l) => lines.push(l),
    processLabel: 'api process',
  });
  return { monitor, lines, events };
}

describe('isCreateRoleHardeningOnly (pure)', () => {
  const roles = (missing: string[], unexpected: string[]): SemanticDrift => ({ section: 'roles', missing, unexpected });

  it('true ONLY for crewflow_owner createrole=true -> false, the one line, nothing else', () => {
    expect(isCreateRoleHardeningOnly([roles([ownerLine(true)], [ownerLine(false)])])).toBe(true);
  });

  it.each<[string, SemanticDrift[]]>([
    ['no drift at all', []],
    ['CREATEROLE coming BACK (false -> true)', [roles([ownerLine(false)], [ownerLine(true)])]],
    ['the same change on another role', [roles([otherLine(true)], [otherLine(false)])]],
    ['an extra unexpected line beside it', [roles([ownerLine(true)], [ownerLine(false), otherLine(false)])]],
    ['an extra missing line beside it', [roles([ownerLine(true), otherLine(true)], [ownerLine(false)])]],
    ['the change plus any other section', [roles([ownerLine(true)], [ownerLine(false)]), { section: 'core', missing: ['x'], unexpected: [] }]],
    ['another attribute changed in the same line', [roles([ownerLine(true)], [ownerLine(false).replace('super=false', 'super=true')])]],
    ['a core section with the same shape', [{ section: 'core', missing: [ownerLine(true)], unexpected: [ownerLine(false)] }]],
  ])('false: %s', (_label, drifts) => {
    expect(isCreateRoleHardeningOnly(drifts)).toBe(false);
  });
});

describe('SemanticPostureMonitor: the expected CREATEROLE removal is not drift (owner decision M1, docs point a)', () => {
  it('crewflow_owner createrole=true -> false while running: re-baselined, readiness stays true, no alert, no sink event; later checks compare to the NEW baseline', async () => {
    const db = fakeDb({ roles: [ownerLine(true), otherLine(false)] });
    const { monitor, lines, events } = await monitorOn(db);
    db.state.roles = [ownerLine(false), otherLine(false)];
    let state = await monitor.checkOnce();
    expect(state.ready).toBe(true);
    expect(state.lastDrift).toEqual([]);
    expect(events).toEqual([]);
    expect(lines.some((l) => l.includes('SECURITY ALERT'))).toBe(false);
    expect(lines.filter((l) => l.includes('the expected hardening after the schema bootstrap'))).toHaveLength(1);
    // The next check against the new baseline: no drift, no second re-baseline line.
    state = await monitor.checkOnce();
    expect(state.ready).toBe(true);
    expect(lines.filter((l) => l.includes('the expected hardening'))).toHaveLength(1);
    // CREATEROLE coming BACK afterwards is drift against the NEW baseline.
    db.state.roles = [ownerLine(true), otherLine(false)];
    state = await monitor.checkOnce();
    expect(state.ready).toBe(false);
    expect(lines.some((l) => l.includes('SECURITY ALERT'))).toBe(true);
    expect(events).toHaveLength(1);
  });

  it.each<[string, string[], string[], string[] | undefined]>([
    ['createrole false -> true on crewflow_owner', [ownerLine(false)], [ownerLine(true)], undefined],
    ['the same change on another role', [ownerLine(true), otherLine(true)], [ownerLine(true), otherLine(false)], undefined],
    ['an extra role line appears', [ownerLine(true)], [ownerLine(true), otherLine(false)], undefined],
    ['the hardening plus another role change', [ownerLine(true), otherLine(true)], [ownerLine(false), otherLine(false)], undefined],
    ['the hardening plus a core object change', [ownerLine(true)], [ownerLine(false)], [...CORE, 'policy|core.organisation|backdoor|PERMISSIVE|ALL|-|USING:true|CHECK:true']],
  ])('still DRIFT: %s -> readiness false, one alert, one sink event', async (_label, before, after, coreAfter) => {
    const db = fakeDb({ roles: before });
    const { monitor, lines, events } = await monitorOn(db);
    db.state.roles = after;
    if (coreAfter) db.state.core = coreAfter;
    const state = await monitor.checkOnce();
    expect(state.ready).toBe(false);
    expect(lines.filter((l) => l.includes('SECURITY ALERT'))).toHaveLength(1);
    expect(lines.some((l) => l.includes('the expected hardening'))).toBe(false);
    expect(events).toHaveLength(1);
  });
});

describe('re-review R3: an expired CREATEROLE grace period is reported by the running monitor', () => {
  it('CREATEROLE + an expired mark -> readiness false, one alert, one security.posture.drift event; an unexpired mark or NOCREATEROLE -> nothing', async () => {
    const db = fakeDb({ roles: [ownerLine(true)] });
    db.state.mark = { createrole: true, mark_pending: true, mark_expired: false };
    const { monitor, lines, events } = await monitorOn(db);
    expect((await monitor.checkOnce()).ready).toBe(true);
    expect(events).toHaveLength(0);
    db.state.mark = { createrole: true, mark_pending: true, mark_expired: true };
    const state = await monitor.checkOnce();
    expect(state.ready).toBe(false);
    expect(state.lastRoleProblems.join(' ')).toMatch(/still has CREATEROLE and its grace period \(the admin's mark\) has expired/);
    expect(lines.some((l) => l.includes('SECURITY ALERT'))).toBe(true);
    expect(events).toEqual([expect.objectContaining({ type: 'security.posture.drift' })]);
  });

  it('an expired mark WITHOUT CREATEROLE (a leftover) is not a problem', async () => {
    const db = fakeDb({ roles: [ownerLine(false)] });
    db.state.mark = { createrole: false, mark_pending: true, mark_expired: true };
    const { monitor, events } = await monitorOn(db);
    expect((await monitor.checkOnce()).ready).toBe(true);
    expect(events).toHaveLength(0);
  });
});

describe('running check interval (idle-quiet): default 30 min, an explicit 1-60 min, above 30 warned', () => {
  afterEach(() => jest.restoreAllMocks());

  it('semanticMonitorIntervalMs: unset = 30 min (never raised); a passed value is kept within 1-60 min', () => {
    expect(SEMANTIC_MONITOR_DEFAULT_INTERVAL_MS).toBe(30 * 60_000);
    expect(SEMANTIC_MONITOR_MIN_INTERVAL_MS).toBe(60_000);
    expect(SEMANTIC_MONITOR_MAX_INTERVAL_MS).toBe(60 * 60_000);
    expect(semanticMonitorIntervalMs()).toBe(30 * 60_000);
    expect(semanticMonitorIntervalMs(Number.NaN)).toBe(30 * 60_000);
    for (const tooOften of [0, 1, 30_000, 59_999, -5]) expect(semanticMonitorIntervalMs(tooOften)).toBe(60_000);
    expect(semanticMonitorIntervalMs(5 * 60_000)).toBe(5 * 60_000);
    expect(semanticMonitorIntervalMs(60 * 60_000)).toBe(60 * 60_000);
    expect(semanticMonitorIntervalMs(24 * 60 * 60_000)).toBe(60 * 60_000);
  });

  it('start() schedules exactly one timer, for the next multiple of the bounded interval on the epoch, unref-ed', async () => {
    const db = fakeDb({ roles: [ownerLine(false)] });
    const baseline = await readSemanticPosture(db.query);
    const unref = jest.fn();
    const spy = jest.spyOn(global, 'setTimeout').mockImplementation((() => ({ unref })) as never);
    jest.spyOn(global, 'clearTimeout').mockImplementation(() => undefined);
    const now = Date.UTC(2026, 11, 18, 10, 7, 13, 250); // 10:07:13.250 UTC
    for (const [asked, used, slot] of [
      [30_000, 60_000, Date.UTC(2026, 11, 18, 10, 8)],
      [undefined, 30 * 60_000, Date.UTC(2026, 11, 18, 10, 30)],
      [45 * 60_000, 45 * 60_000, Date.UTC(2026, 11, 18, 10, 30)], // 45-minute slots on the epoch: ..., 09:45, 10:30
      [2 * 60 * 60_000, 60 * 60_000, Date.UTC(2026, 11, 18, 11, 0)],
    ] as const) {
      spy.mockClear();
      const monitor = new SemanticPostureMonitor({ session: async () => ({ query: db.query, release: async () => undefined }), baseline, processLabel: 'api process', intervalMs: asked, now: () => now });
      monitor.start();
      monitor.start(); // idempotent
      expect(spy).toHaveBeenCalledTimes(1);
      const delay = spy.mock.calls[0]![1] as number;
      expect(now + delay).toBe(slot);
      expect((now + delay) % used).toBe(0);
      expect(delay).toBeGreaterThan(0);
      expect(delay).toBeLessThanOrEqual(used); // never later than the old relative timer
      monitor.stop();
    }
    expect(unref).toHaveBeenCalled();
  });

  it('nextAlignedCheckAt: the first multiple strictly after; exactly on a slot -> the following one; refuses a bad interval', () => {
    const m30 = 30 * 60_000;
    expect(nextAlignedCheckAt(Date.UTC(2026, 11, 18, 10, 29, 59, 999), m30)).toBe(Date.UTC(2026, 11, 18, 10, 30));
    expect(nextAlignedCheckAt(Date.UTC(2026, 11, 18, 10, 30), m30)).toBe(Date.UTC(2026, 11, 18, 11, 0));
    expect(nextAlignedCheckAt(Date.UTC(2026, 11, 18, 10, 30, 0, 1), m30)).toBe(Date.UTC(2026, 11, 18, 11, 0));
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => nextAlignedCheckAt(0, bad)).toThrow();
  });

  it('the aligned timer re-arms for the following slot after each check, one check per slot, and stop() ends it', async () => {
    jest.useFakeTimers();
    try {
      const start = Date.UTC(2026, 11, 18, 10, 7, 13);
      jest.setSystemTime(start);
      const db = fakeDb({ roles: [ownerLine(false)] });
      const baseline = await readSemanticPosture(db.query);
      let sessions = 0;
      const monitor = new SemanticPostureMonitor({
        session: async () => {
          sessions += 1;
          return { query: db.query, release: async () => undefined };
        },
        baseline,
        processLabel: 'worker process',
        intervalMs: 30 * 60_000,
        log: () => undefined,
      });
      monitor.start();
      await jest.advanceTimersByTimeAsync(Date.UTC(2026, 11, 18, 10, 30) - start - 1);
      expect(sessions).toBe(0); // nothing before the 10:30 slot
      await jest.advanceTimersByTimeAsync(1);
      expect(sessions).toBe(1); // 10:30
      await jest.advanceTimersByTimeAsync(30 * 60_000);
      expect(sessions).toBe(2); // 11:00
      await jest.advanceTimersByTimeAsync(60 * 60_000);
      expect(sessions).toBe(4); // 11:30, 12:00
      monitor.stop();
      await jest.advanceTimersByTimeAsync(2 * 60 * 60_000);
      expect(sessions).toBe(4);
    } finally {
      jest.useRealTimers();
    }
  });

  it('review L2: a wall clock that steps BACK by 2 h never delays the next check by more than one interval', async () => {
    jest.useFakeTimers();
    try {
      const start = Date.UTC(2026, 11, 18, 10, 7, 13);
      jest.setSystemTime(start);
      const db = fakeDb({ roles: [ownerLine(false)] });
      const baseline = await readSemanticPosture(db.query);
      let sessions = 0;
      const monitor = new SemanticPostureMonitor({
        session: async () => {
          sessions += 1;
          return { query: db.query, release: async () => undefined };
        },
        baseline,
        processLabel: 'api process',
        intervalMs: 30 * 60_000,
        log: () => undefined,
      });
      monitor.start();
      await jest.advanceTimersByTimeAsync(Date.UTC(2026, 11, 18, 10, 30) - start);
      expect(sessions).toBe(1); // 10:30
      jest.setSystemTime(Date.now() - 2 * 60 * 60_000); // the clock jumps back to ~08:30 (timers keep their own time)
      await jest.advanceTimersByTimeAsync(30 * 60_000);
      expect(sessions).toBe(2); // one interval later, not 2 h + one interval
      await jest.advanceTimersByTimeAsync(30 * 60_000);
      expect(sessions).toBe(3);
      monitor.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it('no interval passed (the API and the Worker pass none): start() reads SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES in the monitor module', async () => {
    const db = fakeDb({ roles: [ownerLine(false)] });
    const baseline = await readSemanticPosture(db.query);
    const spy = jest.spyOn(global, 'setTimeout').mockImplementation((() => ({ unref: () => undefined })) as never);
    jest.spyOn(global, 'clearTimeout').mockImplementation(() => undefined);
    const before = process.env.SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES;
    const now = Date.UTC(2026, 11, 18, 0, 0, 0, 1); // just after midnight: the first slot is one whole interval away
    try {
      for (const [setting, used] of [['45', 45 * 60_000], ['5', 5 * 60_000], ['1', 60_000], [undefined, 30 * 60_000], ['', 30 * 60_000]] as const) {
        if (setting === undefined) delete process.env.SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES;
        else process.env.SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES = setting;
        spy.mockClear();
        const monitor = new SemanticPostureMonitor({ session: async () => ({ query: db.query, release: async () => undefined }), baseline, processLabel: 'worker process', log: () => undefined, now: () => now });
        monitor.start();
        expect(spy.mock.calls[0]![1]).toBe(nextAlignedCheckAt(now, used) - now);
        expect(nextAlignedCheckAt(now, used) % used).toBe(0);
        monitor.stop();
      }
    } finally {
      if (before === undefined) delete process.env.SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES;
      else process.env.SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES = before;
    }
  });

  it('SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES: whole minutes 1-60; an explicit 1 is honoured; 31-60 warn; 61 and junk refuse to start', () => {
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);
    expect(postureMonitorIntervalMsFromEnv({})).toBeUndefined();
    expect(postureMonitorIntervalMsFromEnv({ SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES: '  ' })).toBeUndefined();
    expect(postureMonitorIntervalMsFromEnv({ SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES: '1' }, log)).toBe(60_000);
    expect(postureMonitorIntervalMsFromEnv({ SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES: '5' }, log)).toBe(5 * 60_000);
    expect(postureMonitorIntervalMsFromEnv({ SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES: '30' }, log)).toBe(30 * 60_000);
    expect(lines).toEqual([]); // 1-30: no warning
    expect(postureMonitorIntervalMsFromEnv({ SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES: '31' }, log)).toBe(31 * 60_000);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/WARNING SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES=31/);
    expect(postureMonitorIntervalMsFromEnv({ SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES: '60' }, log)).toBe(60 * 60_000);
    for (const bad of ['0', '61', '1440', '-1', '1.5', '30m', 'abc']) {
      expect(() => postureMonitorIntervalMsFromEnv({ SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES: bad })).toThrow(/whole number of minutes between 1 and 60/);
    }
  });
});
