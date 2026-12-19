import type { SecurityAuditEvent } from '@rab/server/engine/core-modules/audit-sink/security-audit-sink';
import { AuditSinkError } from '@rab/server/engine/core-modules/audit-sink/security-audit-sink';

import { ACK_SQL, CLAIM_AUDIT_ROWS_SQL, CLAIM_LOGIN_FAILURES_SQL, DEFER_SQL, PURGE_SQL, STATUS_SQL } from './audit-ship-outbox-calls';
import {
  AUDIT_ROWS_BY_ID_SQL,
  AUDIT_SHIP_DEFAULT_INTERVAL_MS,
  AuditShipSweepDeps,
  AuditShipSweeper,
  auditShipStatusAlerts,
  auditShipSweepIntervalMs,
  msUntilNextSlot,
  Queryable,
  runAuditShipPurge,
  runAuditShipSweep,
} from './audit-ship-sweep';

/**
 * #432 outbox sweep against an in-memory model of core.audit_ship_pending and its definers (claim in order attempts,
 * enqueue order; ack deletes; defer counts; a transaction that throws restores the pending set) and of the per-organisation
 * audit reads. The real SQL is exercised by audit-ship-outbox.integration.spec.ts (rab-server) and
 * audit-ship-durable.integration.spec.ts (rab-worker).
 */
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

interface Pending {
  stream: 'audit_row' | 'login_failed';
  rowId: string;
  organisationId: string | null;
  action: string;
  attempts: number;
  lastFailure: string | null;
}
interface AuditRow {
  id: string;
  organisation_id: string;
  actor_user_id: string | null;
  target_user_id: string | null;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  metadata: Record<string, unknown>;
  created_at: Date;
}
interface LoginRow {
  id: string;
  email: string;
  provider: string | null;
  created_at: Date;
}

class Model {
  pending: Pending[] = [];
  audit = new Map<string, AuditRow>();
  logins = new Map<string, LoginRow>();
  statements: string[] = [];
  purgeOld = 0;

  addAudit(n: number, action = 'user.mfa_disabled', org = ORG_A, withRow = true): string {
    const id = uuid(n);
    if (withRow) {
      this.audit.set(id, { id, organisation_id: org, actor_user_id: null, target_user_id: null, action, entity_type: 'user', entity_id: null, metadata: {}, created_at: new Date('2026-12-19T10:00:00Z') });
    }
    this.pending.push({ stream: 'audit_row', rowId: id, organisationId: org, action, attempts: 0, lastFailure: null });
    return id;
  }

  addLogin(n: number, withRow = true, provider: string | null = null): string {
    const id = uuid(10_000 + n);
    if (withRow) this.logins.set(id, { id, email: `person${n}@example.test`, provider, created_at: new Date('2026-12-19T10:00:00Z') });
    this.pending.push({ stream: 'login_failed', rowId: id, organisationId: null, action: 'auth.login_failed', attempts: 0, lastFailure: null });
    return id;
  }

  private claim(stream: Pending['stream'], limit: number): Pending[] {
    return this.pending
      .map((p, i) => ({ p, i }))
      .filter(({ p }) => p.stream === stream)
      .sort((a, b) => a.p.attempts - b.p.attempts || a.i - b.i)
      .slice(0, Math.min(Math.max(limit, 1), 500))
      .map(({ p }) => p);
  }

  queryable(): Queryable {
    return {
      query: async <R>(sql: string, params: unknown[] = []): Promise<R> => {
        this.statements.push(sql);
        if (sql === 'SELECT 1') return [] as R;
        if (sql === CLAIM_AUDIT_ROWS_SQL) {
          return this.claim('audit_row', params[0] as number).map((p) => ({ row_id: p.rowId, organisation_id: p.organisationId, action: p.action, attempts: p.attempts })) as R;
        }
        if (sql === CLAIM_LOGIN_FAILURES_SQL) {
          return this.claim('login_failed', params[0] as number).map((p) => {
            const h = this.logins.get(p.rowId);
            return { row_id: p.rowId, created_at: h?.created_at ?? new Date(), attempts: p.attempts, email: h?.email ?? null, provider: h?.provider ?? null };
          }) as R;
        }
        if (sql === ACK_SQL) {
          const [stream, ids] = params as [string, string[]];
          const before = this.pending.length;
          this.pending = this.pending.filter((p) => !(p.stream === stream && ids.includes(p.rowId)));
          return [{ n: before - this.pending.length }] as R;
        }
        if (sql === DEFER_SQL) {
          const [stream, ids, reason] = params as [string, string[], string];
          let n = 0;
          for (const p of this.pending) {
            if (p.stream === stream && ids.includes(p.rowId)) {
              p.attempts++;
              p.lastFailure = reason;
              n++;
            }
          }
          return [{ n }] as R;
        }
        if (sql === STATUS_SQL) {
          return (['audit_row', 'login_failed'] as const).map((stream) => {
            const rows = this.pending.filter((p) => p.stream === stream);
            return {
              stream,
              pending: String(rows.length),
              deferred: String(rows.filter((p) => p.attempts > 0).length),
              oldest_age_seconds: rows.length ? '9000' : '0',
              max_attempts: Math.max(0, ...rows.map((p) => p.attempts)),
            };
          }) as R;
        }
        if (sql === PURGE_SQL) {
          const n = Math.min(this.purgeOld, params[0] as number);
          this.purgeOld -= n;
          return [{ n }] as R;
        }
        throw new Error(`unexpected SQL: ${sql.slice(0, 60)}`);
      },
    };
  }

  deps(sink: (e: SecurityAuditEvent) => Promise<boolean | void>, extra: Partial<AuditShipSweepDeps> = {}): AuditShipSweepDeps & { warnings: string[] } {
    const warnings: string[] = [];
    return {
      sinkMode: 'stdout',
      sink: { mode: 'stdout', emit: sink },
      withTransaction: async (fn) => {
        const snapshot = this.pending.map((p) => ({ ...p }));
        try {
          return await fn(this.queryable());
        } catch (error) {
          this.pending = snapshot;
          throw error;
        }
      },
      runForOrganisation: async (organisationId, fn) =>
        fn({
          query: async <R>(sql: string, params: unknown[] = []): Promise<R> => {
            expect(sql).toBe(AUDIT_ROWS_BY_ID_SQL);
            expect(params[0]).toBe(organisationId);
            const ids = params[1] as string[];
            return [...this.audit.values()].filter((r) => r.organisation_id === organisationId && ids.includes(r.id)) as R;
          },
        }),
      logger: { log: () => undefined, warn: (m) => void warnings.push(m) },
      minAgeSeconds: 0,
      warnings,
      ...extra,
    };
  }
}

const accepting = (into: SecurityAuditEvent[]) => async (e: SecurityAuditEvent) => {
  into.push(e);
  return true;
};

describe('audit ship sweep (outbox, in-memory model)', () => {
  it('ships each pending shipped row once (reshipped, same id) and acks it; a not-shipped action is acked without an emit', async () => {
    const m = new Model();
    const a = m.addAudit(1);
    const b = m.addAudit(2, 'user.mfa_disabled', ORG_B);
    const quiet = m.addAudit(3, 'shift.created');
    const l = m.addLogin(1);
    const events: SecurityAuditEvent[] = [];
    const result = await runAuditShipSweep(m.deps(accepting(events)));
    expect(result).toMatchObject({ emitted: 3, acked: 4, deferred: 0, failed: [], budgetExhausted: false });
    expect(m.pending).toEqual([]);
    expect(events.map((e) => e.detail?.auditLogId ?? e.detail?.loginHistoryId).sort()).toEqual([a, b, l].sort());
    expect(events.every((e) => e.detail?.reshipped === true && e.process === 'worker')).toBe(true);
    expect(events.some((e) => e.detail?.auditLogId === quiet)).toBe(false);
    const login = events.find((e) => e.detail?.loginHistoryId === l)!;
    expect(login).toMatchObject({ type: 'auth.login_failed', organisationId: null, detail: { reason: 'invalid_credentials' } });
    expect(JSON.stringify(login)).not.toContain('person1@example.test');
  });

  it('O4 (a) / poison row: an unreadable audit row and a vanished login row are kept and deferred once per run; healthy rows still ship', async () => {
    const m = new Model();
    const gone = m.addAudit(1, 'user.mfa_disabled', ORG_A, false);
    const ok = m.addAudit(2);
    const goneLogin = m.addLogin(1, false);
    const events: SecurityAuditEvent[] = [];
    const deps = m.deps(accepting(events), { batchSize: 1 });
    const first = await runAuditShipSweep(deps);
    expect(first).toMatchObject({ emitted: 1, deferred: 2, failed: [] });
    expect(events.map((e) => e.detail?.auditLogId)).toEqual([ok]);
    expect(m.pending.map((p) => [p.rowId, p.attempts, p.lastFailure])).toEqual([
      [gone, 1, 'row_not_found'],
      [goneLogin, 1, 'source_missing'],
    ]);
    await runAuditShipSweep(deps);
    expect(m.pending.map((p) => p.attempts)).toEqual([2, 2]); // one attempt per run, never dropped
  });

  it('a sink that throws (policy refuse) rolls the batch back: every claimed row stays pending, nothing is acked', async () => {
    const m = new Model();
    m.addAudit(1);
    m.addAudit(2);
    let calls = 0;
    const deps = m.deps(async () => {
      calls++;
      if (calls === 2) throw new AuditSinkError('disk full');
      return true;
    });
    const result = await runAuditShipSweep(deps);
    expect(result.failed).toEqual(['audit_row']);
    expect(m.pending.map((p) => [p.rowId, p.attempts])).toEqual([
      [uuid(1), 0],
      [uuid(2), 0],
    ]);
    expect(deps.warnings.join('\n')).toMatch(/audit ship sweep \(audit_row\) failed \(AuditSinkError\)/);
  });

  it('a sink that does not accept (policy log, void fakes) acks only what was accepted before it and stops the stream', async () => {
    const m = new Model();
    m.addAudit(1);
    m.addAudit(2);
    m.addAudit(3);
    let calls = 0;
    const result = await runAuditShipSweep(m.deps(async () => ++calls !== 2));
    expect(result).toMatchObject({ emitted: 1, acked: 1, failed: ['audit_row'] });
    expect(m.pending.map((p) => p.rowId)).toEqual([uuid(2), uuid(3)]);
    const voidSink = new Model();
    voidSink.addAudit(9);
    expect((await runAuditShipSweep(voidSink.deps(async () => undefined))).acked).toBe(0);
    expect(voidSink.pending).toHaveLength(1);
  });

  it('drains more than one batch, alternating streams, within the slot budget', async () => {
    const m = new Model();
    for (let i = 1; i <= 7; i++) m.addAudit(i);
    for (let i = 1; i <= 5; i++) m.addLogin(i);
    const events: SecurityAuditEvent[] = [];
    const result = await runAuditShipSweep(m.deps(accepting(events), { batchSize: 2 }));
    expect(result).toMatchObject({ emitted: 12, budgetExhausted: false });
    expect(result.batches).toBeGreaterThanOrEqual(7);
    expect(m.pending).toEqual([]);
  });

  it('O8: stops at the time budget and leaves the rest pending for the next slot', async () => {
    const m = new Model();
    for (let i = 1; i <= 10; i++) m.addAudit(i);
    let clock = 0;
    const deps = m.deps(
      async () => {
        clock += 1000;
        return true;
      },
      { batchSize: 2, slotBudgetMs: 3500, now: () => clock },
    );
    const result = await runAuditShipSweep(deps);
    expect(result.budgetExhausted).toBe(true);
    expect(result.emitted).toBe(4);
    expect(m.pending).toHaveLength(6);
  });

  it('keeps the claim connection alive while organisations are read and events emitted', async () => {
    const m = new Model();
    m.addAudit(1);
    m.addAudit(2, 'user.mfa_disabled', ORG_B);
    let clock = 0;
    await runAuditShipSweep(
      m.deps(
        async () => {
          clock += 20_000;
          return true;
        },
        { now: () => clock, keepAliveMs: 15_000, slotBudgetMs: 10 * 60_000 },
      ),
    );
    expect(m.statements.filter((s) => s === 'SELECT 1').length).toBeGreaterThanOrEqual(1);
  });

  it('an idle slot costs two claims (one per stream) and nothing else', async () => {
    const m = new Model();
    await runAuditShipSweep(m.deps(accepting([])));
    expect(m.statements).toEqual([CLAIM_AUDIT_ROWS_SQL, CLAIM_LOGIN_FAILURES_SQL]);
  });

  it('O5 (a): the purge runs only with sink none, in bounded batches; refused with a sink', async () => {
    const m = new Model();
    m.purgeOld = 2500;
    const none = { ...m.deps(accepting([])), sinkMode: 'none' as const };
    expect(await runAuditShipPurge(none)).toEqual({ purged: 2500, failed: false });
    expect(m.statements.filter((s) => s === PURGE_SQL)).toHaveLength(3);
    m.purgeOld = 5;
    expect(await runAuditShipPurge(m.deps(accepting([])))).toEqual({ purged: 0, failed: true });
    expect(m.purgeOld).toBe(5);
  });

  it('the sweeper with sink none never claims: it only purges', async () => {
    const m = new Model();
    m.addAudit(1);
    const sweeper = new AuditShipSweeper({ ...m.deps(accepting([])), sinkMode: 'none' });
    await sweeper.tick();
    expect(m.statements).toEqual([PURGE_SQL]);
    expect(m.pending).toHaveLength(1);
    await sweeper.stop();
  });

  it('W3: the sweeper alerts on the oldest pending row over 2 h and on deferred rows', async () => {
    const m = new Model();
    m.addAudit(1, 'user.mfa_disabled', ORG_A, false); // deferred, stays, ages
    const deps = m.deps(accepting([]));
    const sweeper = new AuditShipSweeper(deps);
    await sweeper.tick();
    expect(deps.warnings.filter((w) => w.startsWith('ALERT audit ship (audit_row)'))).toHaveLength(2);
    await sweeper.stop();
    expect(auditShipStatusAlerts([{ stream: 'audit_row', pending: 3, deferred: 0, oldestAgeSeconds: 7200, maxAttempts: 0 }])).toEqual([]);
    expect(auditShipStatusAlerts([{ stream: 'login_failed', pending: 1, deferred: 0, oldestAgeSeconds: 7201, maxAttempts: 0 }])[0]).toMatch(/7201 s old/);
  });

  it('W8: the cadence follows the business-scan fallback window when planning is on, 30 min otherwise; slots on the epoch grid', () => {
    expect(auditShipSweepIntervalMs({ enabled: true, fallbackSeconds: 900 })).toBe(900_000);
    expect(auditShipSweepIntervalMs({ enabled: true, fallbackSeconds: 3600 })).toBe(3_600_000);
    expect(auditShipSweepIntervalMs({ enabled: false, fallbackSeconds: 900 })).toBe(AUDIT_SHIP_DEFAULT_INTERVAL_MS);
    expect(msUntilNextSlot(Date.UTC(2026, 11, 19, 10, 29, 0), 1_800_000)).toBe(60_000);
    expect(msUntilNextSlot(Date.UTC(2026, 11, 19, 10, 30, 0), 1_800_000)).toBe(1_800_000);
    expect(() => msUntilNextSlot(0, 0)).toThrow();
  });
});
