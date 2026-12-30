import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { Client } from 'pg';
import type { EntityManager } from 'typeorm';

import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { WorkerEventNoShowRetention1786724510000 } from '../../database/typeorm/core/migrations/1786724510000-WorkerEventNoShowRetention';
import { NO_SHOW_RETENTION_SIGNATURE_SQL } from '../../database/typeorm/core/outbox-retention-no-show-sql';
import { bindBusinessSchema, unbindBusinessSchema } from '../../engine/core-modules/tenant/business-tables';
import { loadShiftVacancy } from '../../modules/offer/services/shift-vacancy';
import { provisionServerPath, SeededWorkspace, seedWorkspace, sqlstateOf } from './helpers/workspace-fixtures';

/**
 * BUG-014 (SQL-REVIEW §97 C.1, WorkerEventNoShowRetention1786724510000): the generic terminal purge
 * `core.purge_terminal_worker_event` never deletes a `no_show` worker_event (the Worker's provisional no-show flag), so a
 * seat still unresolved after OUTBOX_RETENTION_WORKER_EVENT_DAYS stays in the provisional no-show counts. Real PostgreSQL,
 * the runtime login under RLS, the real function:
 *  - an unresolved seat's flag older than the window survives a purge, and the seat is still counted as provisional;
 *  - terminal `no_show` rows in every terminal status (completed, failed, cancelled) survive; other event types are purged
 *    exactly as before (old terminal ones go, young ones and non-terminal ones stay);
 *  - another organisation's rows are untouched; no tenant context bound → the purge returns 0 and the ledger reads no row;
 *  - crewflow_app still has no DELETE on core.worker_event (42501), and no core function other than this one deletes from it;
 *    so a no-show flag (an attendance record, owner 2026-12-27: kept 6 years, never auto-deleted) has no purge path;
 *  - the migration: down() restores the pre-BUG-014 body (golden hash) and up() the new one, owner/ACL unchanged; it refuses
 *    without crewflow authority. Every DDL runs inside a transaction that is rolled back.
 */
jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';
const BEFORE_BODY_HASH = '7cdadb8de31a38622211c8c1ee01f592';
const AFTER_BODY_HASH = 'ad521619ff50b830e33525ddb8846e0a';
// BUG-046 (OutboxPurgeBatchBound1786724535000) later replaces the BUG-014 body with the batch-bounded one that keeps BOTH
// no_show predicates; a fully migrated database carries that body (outbox-purge-batch-bound-sql.spec.ts pins it).
const DEPLOYED_BODY_HASH = '9b5736e2ff4f67da53baf972ed7bfe54';

interface Org {
  w: SeededWorkspace;
  S: string;
  shift: string;
}

describeIfDb('BUG-014: the terminal worker_event purge keeps no-show flags (integration, runtime login, RLS)', () => {
  const resolved = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  let a: Org;
  let b: Org;
  const startsAt = new Date(Date.now() - 45 * 86_400_000);
  const endsAt = new Date(startsAt.getTime() + 8 * 3_600_000);

  const one = async (sql: string, params: unknown[]) => (await admin.query(sql, params)).rows[0].id as string;

  async function seedOrg(label: string): Promise<Org> {
    const w = await seedWorkspace(admin, `${label}-${SFX}`);
    expect(await provisionServerPath(resolved.appUrl, w)).toBe('READY');
    const S = w.schema;
    await admin.query(`INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, 'internal', $3)`, [w.org, w.owner, w.id]);
    const venue = await one(`INSERT INTO ${S}.venue (organisation_id, workspace_id, name, created_by) VALUES ($1, $2, $3, $4) RETURNING id`, [w.org, w.id, `${label} venue`, w.owner]);
    const role = await one(`INSERT INTO ${S}.job_role (organisation_id, workspace_id, name, created_by) VALUES ($1, $2, $3, $4) RETURNING id`, [w.org, w.id, `${label} role`, w.owner]);
    const shift = await one(
      `INSERT INTO ${S}.shift (organisation_id, workspace_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 10, 1500, $7) RETURNING id`,
      [w.org, w.id, venue, role, startsAt, endsAt, w.owner],
    );
    return { w, S, shift };
  }

  async function seat(o: Org, key: string, opts: { checkedIn?: boolean } = {}): Promise<string> {
    const user = await one(`INSERT INTO core."user" (organisation_id, email, first_name, last_name, status) VALUES ($1, $2, 'Seat', $3, 'active') RETURNING id`, [
      o.w.org,
      `b014-${key}-${o.w.label}@b014.invalid`,
      key,
    ]);
    const profile = await one(`INSERT INTO ${o.S}.staff_profile (organisation_id, workspace_id, user_id, staff_ref, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [
      o.w.org,
      o.w.id,
      user,
      `B014-${key}-${SFX}`,
      o.w.owner,
    ]);
    return one(
      `INSERT INTO ${o.S}.shift_assignment (organisation_id, workspace_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, period, confirmed_at,
                                            checked_in_at, check_in_source, check_in_location_verified)
       VALUES ($1, $2, $3, $4, 'confirmed', 1500, tstzrange($5, $6, '[)'), $5::timestamptz - interval '1 day', $7, CASE WHEN $7::timestamptz IS NULL THEN NULL ELSE 'staff' END,
               CASE WHEN $7::timestamptz IS NULL THEN NULL ELSE true END) RETURNING id`,
      [o.w.org, o.w.id, o.shift, profile, startsAt, endsAt, opts.checkedIn ? new Date(startsAt.getTime() + 40 * 60_000) : null],
    );
  }

  /** A worker_event row `daysAgo` old (processed_at = updated_at = created_at), written by the superuser fixture connection. */
  const event = async (o: Org, type: string, entityId: string, key: string, status: string, daysAgo: number): Promise<string> => {
    const t = new Date(Date.now() - daysAgo * 86_400_000);
    return one(
      `INSERT INTO core.worker_event (organisation_id, workspace_id, event_key, event_type, entity_type, entity_id, status, claimed_at, processed_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'shift_assignment', $5, $6, $7, CASE WHEN $6 IN ('completed', 'cancelled') THEN $7::timestamptz END, $7, $7) RETURNING id`,
      [o.w.org, o.w.id, key, type, entityId, status, t],
    );
  };
  const exists = async (id: string) => (await admin.query(`SELECT count(*)::int AS n FROM core.worker_event WHERE id = $1`, [id])).rows[0].n === 1;

  /** A tenant-bound transaction on the RUNTIME login (the manager's GUCs, as provisional-no-show-counts binds them), always rolled back. */
  async function asTenant<T>(o: Org | null, fn: (m: EntityManager) => Promise<T>, schemaOf: Org | null = o): Promise<T> {
    await app.query('BEGIN');
    const manager = {
      queryRunner: { isReleased: false, isTransactionActive: true },
      query: async (sql: string, params: unknown[] = []) => (await app.query(sql, params)).rows,
    } as unknown as EntityManager;
    try {
      if (o) {
        await app.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true)`, [
          o.w.org,
          o.w.id,
          o.w.owner,
        ]);
      }
      if (schemaOf) {
        await app.query(`SELECT set_config('search_path', $1, true)`, [schemaOf.S]);
        bindBusinessSchema(manager, schemaOf.S, schemaOf.w.id);
      }
      return await fn(manager);
    } finally {
      if (schemaOf) unbindBusinessSchema(manager);
      await app.query('ROLLBACK');
    }
  }
  /** Same, but COMMITTED: the purge's deletes must persist for the after-state assertions. */
  async function purgeAs(o: Org | null, days = 30): Promise<number> {
    await app.query('BEGIN');
    try {
      if (o) await app.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true)`, [o.w.org, o.w.id]);
      const n = Number((await app.query(`SELECT core.purge_terminal_worker_event(make_interval(days => $1), 1000) AS n`, [days])).rows[0].n);
      await app.query('COMMIT');
      return n;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  let unresolvedSeat: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    admin = new Client({ connectionString: resolved.adminUrl });
    app = new Client({ connectionString: resolved.appUrl });
    await admin.connect();
    await app.connect();
    a = await seedOrg('b014a');
    b = await seedOrg('b014b');

    unresolvedSeat = await seat(a, 'unresolved');
    const checkedIn = await seat(a, 'checkedin', { checkedIn: true });
    ids.flagOld = await event(a, 'no_show', unresolvedSeat, `no-show:${unresolvedSeat}`, 'completed', 40);
    ids.flagResolvedOld = await event(a, 'no_show', checkedIn, `no-show:${checkedIn}`, 'completed', 40);
    ids.noShowFailedOld = await event(a, 'no_show', unresolvedSeat, `b014-failed-${SFX}`, 'failed', 40);
    ids.noShowCancelledOld = await event(a, 'no_show', unresolvedSeat, `b014-cancelled-${SFX}`, 'cancelled', 40);
    ids.otherOld = await event(a, 'b014.test', unresolvedSeat, `b014-other-old-${SFX}`, 'completed', 40);
    ids.otherFailedOld = await event(a, 'b014.test', unresolvedSeat, `b014-other-failed-${SFX}`, 'failed', 40);
    ids.otherYoung = await event(a, 'b014.test', unresolvedSeat, `b014-other-young-${SFX}`, 'completed', 5);
    ids.otherPendingOld = await event(a, 'b014.test', unresolvedSeat, `b014-other-pending-${SFX}`, 'pending', 40);
    const bSeat = await seat(b, 'unresolved');
    ids.bOtherOld = await event(b, 'b014.test', bSeat, `b014-b-other-${SFX}`, 'completed', 40);
    ids.bFlagOld = await event(b, 'no_show', bSeat, `no-show:${bSeat}`, 'completed', 40);
  });

  afterAll(async () => {
    for (const o of [a, b]) {
      if (!o) continue;
      await admin?.query(`DELETE FROM core.worker_event WHERE organisation_id = $1`, [o.w.org]).catch(() => undefined);
      await admin?.query(`DELETE FROM core.manager_profile WHERE organisation_id = $1`, [o.w.org]).catch(() => undefined);
    }
    await app?.end();
    await admin?.end();
  });

  it('the deployed function carries the BUG-014 rule in the BUG-046 bounded body (golden hash), owned by crewflow, definer, EXECUTE for crewflow_app only', async () => {
    const [row] = (
      await admin.query(
        `SELECT pg_catalog.md5(coalesce(p.prosrc, '') || '|' || coalesce(pg_catalog.pg_get_function_sqlbody(p.oid), '')) AS body FROM pg_proc p
          WHERE p.oid = to_regprocedure('core.purge_terminal_worker_event(interval,integer)')`,
      )
    ).rows;
    expect(row.body).toBe(DEPLOYED_BODY_HASH);
    const [{ sig }] = (await admin.query(NO_SHOW_RETENTION_SIGNATURE_SQL)).rows;
    expect(sig).toMatch(/^crewflow\|definer=true\|search_path=pg_catalog, pg_temp\|/);
    expect(sig).toContain('crewflow_app:EXECUTE');
  });

  it('no purge path deletes a no_show row: the only core function that deletes from core.worker_event is this one, and both of its DELETE predicates exclude no_show (owner 2026-12-27: no-show flags are attendance records, never auto-deleted)', async () => {
    const rows = (
      await admin.query(
        `SELECT p.oid::regprocedure::text AS fn, p.prosrc AS src FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'core' AND p.prosrc ~* 'delete\\s+from\\s+(only\\s+)?(core\\.)?"?worker_event"?\\M'`,
      )
    ).rows as Array<{ fn: string; src: string }>;
    expect(rows.map((r) => r.fn)).toEqual(['core.purge_terminal_worker_event(interval,integer)']);
    expect(rows[0]!.src).toContain("AND x.event_type <> 'no_show'");
    expect(rows[0]!.src).toContain("AND o.event_type <> 'no_show'");
    // No trigger function deletes worker_event rows either (covered by the scan above: trigger functions live in pg_proc too),
    // and the runtime login cannot delete one directly (the 42501 case below).
  });

  it('no tenant context bound: the purge returns 0 and the runtime login reads no worker_event row', async () => {
    expect(await purgeAs(null)).toBe(0);
    await app.query('BEGIN');
    try {
      expect((await app.query(`SELECT count(*)::int AS n FROM core.worker_event`)).rows[0].n).toBe(0);
    } finally {
      await app.query('ROLLBACK');
    }
    for (const id of Object.values(ids)) expect(await exists(id)).toBe(true);
  });

  it('the runtime login still has no DELETE on core.worker_event (42501)', async () => {
    await app.query('BEGIN');
    try {
      await app.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true)`, [a.w.org, a.w.id]);
      await expect(sqlstateOf(app.query(`DELETE FROM core.worker_event WHERE id = $1`, [ids.otherOld]))).resolves.toBe('42501');
    } finally {
      await app.query('ROLLBACK');
    }
  });

  it('before the purge: the unresolved flagged seat is a provisional no-show', async () => {
    expect((await asTenant(a, (m) => loadShiftVacancy(m, a.shift))).provisionalNoShows).toBe(1);
  });

  it('purge (30 d): old terminal events of other types go; every no_show row, young and non-terminal rows and the other organisation stay', async () => {
    expect(await purgeAs(a)).toBe(2); // otherOld + otherFailedOld
    expect(await exists(ids.otherOld)).toBe(false);
    expect(await exists(ids.otherFailedOld)).toBe(false);
    for (const k of ['flagOld', 'flagResolvedOld', 'noShowFailedOld', 'noShowCancelledOld', 'otherYoung', 'otherPendingOld', 'bOtherOld', 'bFlagOld']) {
      expect([k, await exists(ids[k]!)]).toEqual([k, true]);
    }
    // A second run finds nothing more: the kept no_show rows are never candidates.
    expect(await purgeAs(a)).toBe(0);
  });

  it('after the purge: the unresolved seat is still counted as provisional (the BUG-014 regression)', async () => {
    expect((await asTenant(a, (m) => loadShiftVacancy(m, a.shift))).provisionalNoShows).toBe(1);
  });

  it('the other organisation is purged only in its own context, and its flag stays too', async () => {
    expect(await purgeAs(b)).toBe(1);
    expect(await exists(ids.bOtherOld)).toBe(false);
    expect(await exists(ids.bFlagOld)).toBe(true);
  });

  it('floors and bounds are unchanged (22023 below 30 days or outside 1..10000)', async () => {
    await expect(sqlstateOf(purgeAs(a, 29))).resolves.toBe('22023');
    await app.query('BEGIN');
    try {
      await expect(sqlstateOf(app.query(`SELECT core.purge_terminal_worker_event(interval '30 days', 10001)`))).resolves.toBe('22023');
    } finally {
      await app.query('ROLLBACK');
    }
  });

  describe('the migration', () => {
    const runner = () => ({ isTransactionActive: true, query: async (sql: string, params?: unknown[]) => (await admin.query(sql, params)).rows });
    const bodyHash = async () =>
      (
        await admin.query(
          `SELECT pg_catalog.md5(coalesce(p.prosrc, '') || '|' || coalesce(pg_catalog.pg_get_function_sqlbody(p.oid), '')) AS h FROM pg_proc p
            WHERE p.oid = to_regprocedure('core.purge_terminal_worker_event(interval,integer)')`,
        )
      ).rows[0].h as string;

    it('down() restores the pre-BUG-014 body exactly and up() the new one; owner and ACL never change (rolled back)', async () => {
      const sig = async () => (await admin.query(NO_SHOW_RETENTION_SIGNATURE_SQL)).rows[0].sig as string;
      const before = await sig();
      const migration = new WorkerEventNoShowRetention1786724510000();
      await admin.query('BEGIN');
      try {
        await migration.down(runner() as never);
        expect(await bodyHash()).toBe(BEFORE_BODY_HASH);
        expect(await sig()).toBe(before);
        await migration.up(runner() as never);
        expect(await bodyHash()).toBe(AFTER_BODY_HASH);
        expect(await sig()).toBe(before);
        // up() is re-runnable on the deployed state.
        await migration.up(runner() as never);
        expect(await bodyHash()).toBe(AFTER_BODY_HASH);
      } finally {
        await admin.query('ROLLBACK');
      }
      expect(await bodyHash()).toBe(DEPLOYED_BODY_HASH);
    });

    it('refuses without crewflow authority, before any DDL', async () => {
      const sent: string[] = [];
      const denied = {
        query: async (sql: string) => {
          sent.push(sql);
          return sql.includes('pg_has_role') ? [{ ok: false }] : [];
        },
      };
      await expect(new WorkerEventNoShowRetention1786724510000().up(denied as never)).rejects.toThrow(/must run as crewflow/);
      await expect(new WorkerEventNoShowRetention1786724510000().down(denied as never)).rejects.toThrow(/must run as crewflow/);
      expect(sent).toHaveLength(2);
    });

    it('refuses when the function is missing or not owned by crewflow', async () => {
      const fake = (sig: string | null) => ({
        query: async (sql: string) => (sql.includes('pg_has_role') ? [{ ok: true }] : sql.includes('aclexplode') ? (sig === null ? [] : [{ sig }]) : []),
      });
      await expect(new WorkerEventNoShowRetention1786724510000().up(fake(null) as never)).rejects.toThrow(/does not exist/);
      await expect(new WorkerEventNoShowRetention1786724510000().up(fake('rab_secure_owner|definer=true||NULL-ACL') as never)).rejects.toThrow(/not owned by crewflow/);
    });
  });

  it('the hashes pinned here are the md5 of the frozen module bodies (no drift between this spec and the module)', async () => {
    const mod = await import('../../database/typeorm/core/outbox-retention-no-show-sql');
    const hash = (sql: string) => createHash('md5').update(`${/AS \$f\$([\s\S]*)\$f\$;/.exec(sql)![1]}|`).digest('hex');
    expect(hash(mod.PURGE_TERMINAL_WORKER_EVENT_BEFORE_SQL)).toBe(BEFORE_BODY_HASH);
    expect(hash(mod.PURGE_TERMINAL_WORKER_EVENT_SKIPS_NO_SHOW_SQL)).toBe(AFTER_BODY_HASH);
    const bound = await import('../../database/typeorm/core/outbox-purge-batch-bound-sql');
    const worker = (await import('../../database/typeorm/core/outbox-retention-sql')).OUTBOX_PURGE_SPECS.find((s) => s.table === 'worker_event')!;
    expect(createHash('md5').update(`${bound.boundedPurgeBody(worker)}|`).digest('hex')).toBe(DEPLOYED_BODY_HASH);
  });
});
