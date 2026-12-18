import type { SecurityAuditEvent } from '@rab/server/engine/core-modules/audit-sink/security-audit-sink';
import {
  AUDIT_ROWS_SQL,
  AUDIT_SHIP_MAX_ID,
  AuditShipSweepDeps,
  AuditShipSweeper,
  CURSOR_ADVANCE_SQL,
  CURSOR_LOCK_SQL,
  LOGIN_FAILURES_SQL,
  msUntilNextSlot,
  Queryable,
  runAuditShipSweep,
  shipAuditRowBatch,
  shipLoginFailureBatch,
} from './audit-ship-sweep';

/**
 * Owner decision 3a: the durable sweep against an in-memory model of the cursor definers (forward-only, horizon-capped,
 * transaction rollback restores the cursor) and of the per-organisation audit reads. The real SQL is exercised by
 * audit-ship-durable.integration.spec.ts (rab-worker) and audit-ship-cursor.integration.spec.ts (rab-server).
 */
type Key = { at: string; id: string };
const cmp = (a: Key, b: Key) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const ts = (minute: number, micro = 0) => `2026-12-18T10:${String(minute).padStart(2, '0')}:00.${String(micro).padStart(6, '0')}Z`;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

interface Row {
  id: string;
  organisation_id: string;
  action: string;
  created_key: string;
  metadata?: Record<string, unknown>;
}

function model(options: { rows?: Row[]; failures?: Array<{ id: string; email: string; provider: string | null; created_key: string }>; horizon?: string } = {}) {
  const horizon = options.horizon ?? ts(50);
  const cursors: Record<string, Key> = { audit_row: { at: ts(0), id: '00000000-0000-0000-0000-000000000000' }, login_failed: { at: ts(0), id: '00000000-0000-0000-0000-000000000000' } };
  const locked = new Set<string>();
  const rows = options.rows ?? [];
  const failures = options.failures ?? [];
  const events: SecurityAuditEvent[] = [];
  let sinkDown = false;
  const stats = { keepAlives: 0 };
  const transactionQuery: Queryable = {
    async query<R>(sql: string, params: unknown[] = []): Promise<R> {
      if (sql === 'SELECT 1') {
        stats.keepAlives++;
        return [] as R;
      }
      if (sql === CURSOR_LOCK_SQL) {
        const stream = params[1] as string;
        if (locked.has(stream)) return [] as R;
        return [{ through_at: cursors[stream]!.at, through_id: cursors[stream]!.id, horizon }] as R;
      }
      if (sql === CURSOR_ADVANCE_SQL) {
        const [, stream, at, id] = params as [string, string, string, string];
        const to = { at, id };
        const moved = cmp(to, cursors[stream]!) > 0 && at <= horizon;
        if (moved) cursors[stream] = to;
        return [{ moved }] as R;
      }
      if (sql === LOGIN_FAILURES_SQL) {
        const limit = Math.min(Math.max(params[1] as number, 1), 500);
        return failures
          .filter((f) => cmp({ at: f.created_key, id: f.id }, cursors.login_failed!) > 0 && f.created_key <= horizon)
          .sort((a, b) => cmp({ at: a.created_key, id: a.id }, { at: b.created_key, id: b.id }))
          .slice(0, limit) as R;
      }
      throw new Error(`unexpected SQL in the cursor transaction: ${sql.slice(0, 40)}`);
    },
  };
  const deps: AuditShipSweepDeps = {
    sinkMode: 'stdout',
    sink: {
      mode: 'stdout',
      emit: async (event) => {
        if (sinkDown) throw new Error('sink down');
        events.push(event);
      },
    },
    async withTransaction(fn) {
      const saved = JSON.parse(JSON.stringify(cursors));
      try {
        return await fn(transactionQuery);
      } catch (error) {
        Object.assign(cursors, saved); // ROLLBACK
        throw error;
      }
    },
    async *organisationIds() {
      yield ORG_A;
      yield ORG_B;
    },
    async runForOrganisation(organisationId, fn) {
      return fn({
        async query<R>(sql: string, params: unknown[] = []): Promise<R> {
          expect(sql).toBe(AUDIT_ROWS_SQL);
          const [org, actions, afterAt, afterId, boundAt, boundId, limit] = params as [string, string[], string, string, string, string, number];
          expect(org).toBe(organisationId);
          return rows
            .filter((r) => r.organisation_id === org && actions.includes(r.action))
            .filter((r) => cmp({ at: r.created_key, id: r.id }, { at: afterAt, id: afterId }) > 0 && cmp({ at: r.created_key, id: r.id }, { at: boundAt, id: boundId }) <= 0)
            .sort((a, b) => cmp({ at: a.created_key, id: a.id }, { at: b.created_key, id: b.id }))
            .slice(0, limit)
            .map((r) => ({ ...r, actor_user_id: null, target_user_id: null, entity_type: null, entity_id: null, metadata: r.metadata ?? {}, created_at: r.created_key })) as R;
        },
      });
    },
    logger: { log: jest.fn(), warn: jest.fn() },
  };
  return { deps, cursors, locked, events, stats, setSinkDown: (down: boolean) => (sinkDown = down) };
}

const auditIds = (events: SecurityAuditEvent[]) => events.map((e) => (e.detail as { auditLogId?: string }).auditLogId);

describe('durable audit ship sweep (owner decision 3a)', () => {
  it('re-ships every security row after the cursor, across organisations, oldest first, marked reshipped; then advances to the horizon', async () => {
    const rows: Row[] = [
      { id: uuid(3), organisation_id: ORG_B, action: 'user.deleted', created_key: ts(5) },
      { id: uuid(1), organisation_id: ORG_A, action: 'auth.login', created_key: ts(1) },
      { id: uuid(2), organisation_id: ORG_A, action: 'offer.sent', created_key: ts(2) }, // not a security action
      { id: uuid(4), organisation_id: ORG_A, action: 'auth.session_revoked', created_key: ts(55) }, // after the horizon
    ];
    const m = model({ rows });
    const result = await shipAuditRowBatch(m.deps);
    expect(result).toMatchObject({ locked: true, emitted: 2, advanced: true, more: false });
    expect(auditIds(m.events)).toEqual([uuid(1), uuid(3)]);
    expect(m.events.every((e) => (e.detail as { reshipped?: boolean }).reshipped === true && e.process === 'worker')).toBe(true);
    expect(m.cursors.audit_row).toEqual({ at: ts(50), id: AUDIT_SHIP_MAX_ID });
    // Nothing new: the next run emits nothing and the cursor does not move.
    await shipAuditRowBatch(m.deps);
    expect(m.events).toHaveLength(2);
  });

  it('an organisation over the per-organisation limit lowers the bound: every row is shipped over several batches, none skipped', async () => {
    const rows: Row[] = [];
    for (let i = 1; i <= 7; i++) rows.push({ id: uuid(i), organisation_id: ORG_A, action: 'auth.login', created_key: ts(i) });
    for (let i = 11; i <= 13; i++) rows.push({ id: uuid(i), organisation_id: ORG_B, action: 'auth.login', created_key: ts(i - 10, 500) });
    const m = model({ rows });
    m.deps.perOrgLimit = 2;
    const first = await shipAuditRowBatch(m.deps);
    expect(first.more).toBe(true);
    expect(m.cursors.audit_row).toEqual({ at: ts(2), id: uuid(2) });
    await runAuditShipSweep(m.deps);
    const shipped = new Set(auditIds(m.events));
    expect([...shipped].sort()).toEqual(rows.map((r) => r.id).sort());
    expect(m.cursors.audit_row).toEqual({ at: ts(50), id: AUDIT_SHIP_MAX_ID });
  });

  it('a sink failure rolls the batch back: the cursor stays and the next run re-ships (at-least-once, never lost)', async () => {
    const m = model({ rows: [{ id: uuid(1), organisation_id: ORG_A, action: 'auth.login', created_key: ts(1) }] });
    m.setSinkDown(true);
    const run = await runAuditShipSweep(m.deps);
    expect(run.failed).toEqual(['audit_row']);
    expect(m.cursors.audit_row.at).toBe(ts(0));
    expect(m.deps.logger.warn).toHaveBeenCalledWith(expect.stringMatching(/^audit ship sweep \(audit_row\) failed \(Error\); the cursor stays/));
    m.setSinkDown(false);
    await runAuditShipSweep(m.deps);
    expect(auditIds(m.events)).toEqual([uuid(1)]);
  });

  it('another replica holds the cursor: this one skips, emits nothing and moves nothing', async () => {
    const m = model({ rows: [{ id: uuid(1), organisation_id: ORG_A, action: 'auth.login', created_key: ts(1) }] });
    m.locked.add('audit_row');
    m.locked.add('login_failed');
    await expect(runAuditShipSweep(m.deps)).resolves.toEqual({ emitted: 0, failed: [] });
    expect(m.cursors.audit_row.at).toBe(ts(0));
  });

  it('pre-auth login failures: masked address, the durable id, a fixed reason per provider, reshipped', async () => {
    const m = model({
      failures: [
        { id: uuid(2), email: 'Alice@Example.com', provider: null, created_key: ts(2) },
        { id: uuid(1), email: 'P@ss.word1', provider: 'google', created_key: ts(1) },
        { id: uuid(9), email: 'late@example.com', provider: null, created_key: ts(51) }, // after the horizon
      ],
    });
    const result = await shipLoginFailureBatch(m.deps);
    expect(result).toMatchObject({ emitted: 2, advanced: true, more: false });
    expect(m.events.map((e) => e.detail)).toEqual([
      expect.objectContaining({ reason: 'provider_sign_in_refused', provider: 'google', email: '[not-an-email]', loginHistoryId: uuid(1), reshipped: true }),
      expect.objectContaining({ reason: 'invalid_credentials', provider: 'password', email: 'a***@example.com', loginHistoryId: uuid(2), reshipped: true }),
    ]);
    expect(JSON.stringify(m.events)).not.toMatch(/Alice@|P@ss/);
    expect(m.events.every((e) => e.organisationId === null && e.actorUserId === null)).toBe(true);
    expect(m.cursors.login_failed).toEqual({ at: ts(50), id: AUDIT_SHIP_MAX_ID });
  });

  it('a full page of login failures advances only to its last row and the run continues with the next page', async () => {
    const failures = [1, 2, 3, 4, 5].map((i) => ({ id: uuid(i), email: `u${i}@example.com`, provider: null, created_key: ts(i) }));
    const m = model({ failures });
    m.deps.loginFailureBatch = 2;
    const first = await shipLoginFailureBatch(m.deps);
    expect(first.more).toBe(true);
    expect(m.cursors.login_failed).toEqual({ at: ts(2), id: uuid(2) });
    await runAuditShipSweep(m.deps);
    expect(m.events.map((e) => (e.detail as { loginHistoryId: string }).loginHistoryId)).toEqual(failures.map((f) => f.id));
  });

  it('the sweeper never overlaps two runs and starts none after stop()', async () => {
    const m = model();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const withTransaction = m.deps.withTransaction;
    let runs = 0;
    m.deps.withTransaction = async (fn) => {
      runs++;
      await gate;
      return withTransaction(fn);
    };
    const sweeper = new AuditShipSweeper(m.deps, 60_000);
    const a = sweeper.tick();
    const b = sweeper.tick();
    expect(runs).toBe(1);
    release();
    await Promise.all([a, b]);
    await sweeper.stop();
    await sweeper.tick();
    expect(runs).toBe(2); // the one run did audit_row and login_failed; nothing after stop()
  });

  it('security review F1: the rows held per batch are capped across organisations; the bound drops, nothing is skipped or doubled', async () => {
    const rows: Row[] = [];
    for (let i = 1; i <= 4; i++) rows.push({ id: uuid(i), organisation_id: ORG_A, action: 'auth.login', created_key: ts(i * 2) });
    for (let i = 5; i <= 8; i++) rows.push({ id: uuid(i), organisation_id: ORG_B, action: 'auth.login', created_key: ts((i - 4) * 2 - 1) });
    const m = model({ rows });
    m.deps.perOrgLimit = 3;
    m.deps.batchRowCap = 3;
    const first = await shipAuditRowBatch(m.deps);
    expect(first).toMatchObject({ emitted: 3, more: true });
    expect(m.cursors.audit_row).toEqual({ at: ts(3), id: uuid(6) }); // the 3rd-lowest key overall
    await runAuditShipSweep(m.deps);
    const ids = auditIds(m.events);
    expect(ids).toHaveLength(rows.length); // each exactly once
    expect([...ids].sort()).toEqual(rows.map((r) => r.id).sort());
  });

  it('security review F1: the lock connection is touched (SELECT 1) when the organisation reads outlast the keep-alive interval', async () => {
    const m = model({ rows: [{ id: uuid(1), organisation_id: ORG_B, action: 'auth.login', created_key: ts(1) }] });
    let clock = 0;
    m.deps.now = () => (clock += 20_000); // every reading of the clock is 20 s later
    m.deps.keepAliveMs = 15_000;
    await shipAuditRowBatch(m.deps);
    expect(m.stats.keepAlives).toBeGreaterThanOrEqual(2); // before each organisation read, and before the emit
    expect(auditIds(m.events)).toEqual([uuid(1)]);
  });

  it('security review F4: a row the event builder refuses is skipped and counted; the rest ship and the cursor advances', async () => {
    // A metadata value the sink's redaction / JSON cannot format (a getter that throws stands in for any malformed value).
    const poison: Record<string, unknown> = {};
    Object.defineProperty(poison, 'boom', { enumerable: true, get: () => { throw new Error('malformed'); } });
    const m = model({
      rows: [
        { id: uuid(1), organisation_id: ORG_A, action: 'auth.login', created_key: ts(1), metadata: poison },
        { id: uuid(2), organisation_id: ORG_A, action: 'auth.login', created_key: ts(2) },
      ],
    });
    const result = await shipAuditRowBatch(m.deps);
    expect(result).toMatchObject({ emitted: 1, skipped: 1, advanced: true });
    expect(auditIds(m.events)).toEqual([uuid(2)]);
    expect(m.deps.logger.warn).toHaveBeenCalledWith(expect.stringMatching(/1 row\(s\) could not be built/));
  });

  it('security review F1: a stream that keeps failing raises an ALERT warning after three runs in a row', async () => {
    const m = model({ rows: [{ id: uuid(1), organisation_id: ORG_A, action: 'auth.login', created_key: ts(1) }] });
    m.setSinkDown(true);
    const sweeper = new AuditShipSweeper(m.deps, 60_000);
    for (let i = 0; i < 2; i++) await sweeper.tick();
    expect(m.deps.logger.warn).not.toHaveBeenCalledWith(expect.stringMatching(/^ALERT/));
    await sweeper.tick();
    expect(m.deps.logger.warn).toHaveBeenCalledWith(expect.stringMatching(/^ALERT audit ship sweep \(audit_row\) has failed 3 runs in a row/));
    m.setSinkDown(false);
    await sweeper.tick();
    await sweeper.stop();
    expect(auditIds(m.events)).toEqual([uuid(1)]);
  });

  it('runs in the shared maintenance slots (hh:00 / hh:30 UTC), never on its own cadence', async () => {
    expect(msUntilNextSlot(Date.parse('2026-12-18T10:07:00Z'), 30 * 60_000)).toBe(23 * 60_000);
    expect(msUntilNextSlot(Date.parse('2026-12-18T10:30:00Z'), 30 * 60_000)).toBe(30 * 60_000);
    expect(() => msUntilNextSlot(0, 0)).toThrow();
    jest.useFakeTimers({ now: Date.parse('2026-12-18T10:07:00Z') });
    try {
      const m = model();
      const runAt: string[] = [];
      const withTransaction = m.deps.withTransaction;
      m.deps.withTransaction = async (fn) => {
        runAt.push(new Date(Date.now()).toISOString());
        return withTransaction(fn);
      };
      const sweeper = new AuditShipSweeper(m.deps);
      sweeper.start();
      await jest.advanceTimersByTimeAsync(60 * 60_000);
      await sweeper.stop();
      expect([...new Set(runAt)]).toEqual(['2026-12-18T10:30:00.000Z', '2026-12-18T11:00:00.000Z']);
    } finally {
      jest.useRealTimers();
    }
  });
});
