import 'reflect-metadata';
import { DataSource, EntityManager } from 'typeorm';

import { SEARCH_PATH_TRAP_VAR } from '../../engine/core-modules/tenant/business-tables';
import { SchemaResolverService, workspaceSchemaName } from '../../engine/core-modules/tenant/schema-resolver.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { integrationTestDatabase } from '../../database/typeorm/core/integration-test-database-gate';
import { PG_PINNED_SEARCH_PATH } from '../../database/postgres/create-pg-pool';
import { assertRuntimeSearchPathPinned, RuntimeSearchPathPinError } from '../../database/postgres/runtime-search-path';

/**
 * T-1 (ST-01 / ST-02) on REAL PostgreSQL (disposable PG16 / PG18 built the owner-login way), as crewflow_owner, through
 * one pooled connection (pool max 1, so every transaction below provably reuses the same backend):
 *   - recruit §8 (S8-2) + H144 (b): the binding SELECT sets search_path to the FIXED pin pg_catalog,pg_temp, transaction-
 *     locally (never a bound value), even on a session that opened without the startup pin (a pooler that dropped it), and
 *     the session's own value is back after COMMIT / ROLLBACK; H144 (a): the boot check refuses such a pool and passes a
 *     pinned one; with `readOnly` it sets transaction_read_only = on inside the transaction, and nothing of it survives COMMIT or
 *     ROLLBACK on that connection (Part C4: a context with a workspace always resolves its own schema; `WS_CTX` covers that
 *     path for ST-02);
 *   - option P (database/postgres/runtime-search-path.ts): on a pool pinned to pg_catalog,pg_temp a name without a schema
 *     fails with 42P01 inside a tenant transaction, and the qualified name works;
 *   - a write after the folded read-only flag fails with 25006 (INSERT, UPDATE of zero rows, inside a SAVEPOINT too), and
 *     the same write without the option does not;
 *   - a poisoned session (a session-level role left behind and COMMITTED) never reaches the next tenant transaction:
 *     reset by the checkout hook, and by the per-transaction role reset alone when no hook is installed. TO-1 (owner
 *     2026-12-17): that per-transaction reset is folded into the binding SELECT and is transaction-local, so it is proved
 *     here for every binder shape, together with what transaction-local means (the session role is back after COMMIT and
 *     ROLLBACK, which is what the checkout reset is for). CI runs this file on PG 16 (ci-server) and on PG 16, 17 and 18
 *     (ci-twenty-tests, "TO-1 role reset" step);
 *   - injection payloads sent as role / organisationId / userId are bound values: search_path is the fixed pin, nothing
 *     session-scoped changes, the session stays the login.
 * Skipped (NOT a pass) unless TEST_DATABASE_URL is the owner login.
 */
// DEAD-07: the validated TEST pair (throws on an invalid pair, never a silent skip); the opt-in is the app login itself.
const env = integrationTestDatabase();
const OWNER = env.app.login === 'crewflow_owner';
const suite = OWNER ? describe : describe.skip;
if (!OWNER) console.warn('[tenant-context framing] SKIPPED: TEST_DATABASE_URL is not the owner login crewflow_owner (NOT a pass).'); // eslint-disable-line no-console

const ORG = '00000000-0000-4000-8000-0000000000e1';
const WS = '00000000-0000-4000-8000-0000000000e2';
// The organisation-level (workspace-less) context (Part C4): its binder records the constant 'core' (no search_path).
const CTX = { organisationId: ORG, workspaceId: null, userId: '00000000-0000-4000-8000-0000000000e3', role: '', actorType: 'worker' as const };
// A workspace context (runInWorkspaceContext requires one): its schema comes from the resolver below.
const WS_CTX = { ...CTX, workspaceId: WS };

type Snapshot = { pid: number; search_path: string; read_only: string; org: string | null; role_guc: string | null; cu: string; su: string };
const SNAPSHOT_SQL = `SELECT pg_backend_pid() AS pid, current_setting('search_path') AS search_path, current_setting('transaction_read_only') AS read_only,
  current_setting('rab.organisation_id', true) AS org, current_setting('rab.role', true) AS role_guc, current_user::text AS cu, session_user::text AS su`;
/** search_path is compared without whitespace (PostgreSQL reports a list value as it was given: 'a,b' or 'a, b'). */
const snapshot = async (q: { query: (sql: string) => Promise<unknown> }): Promise<Snapshot> => {
  const row = ((await q.query(SNAPSHOT_SQL)) as Snapshot[])[0]!;
  return { ...row, search_path: row.search_path.replace(/\s/g, '') };
};
/** H144 (b): the value every tenant transaction runs with, whatever the session opened with. */
const PIN = PG_PINNED_SEARCH_PATH;
const codeOf = async (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'ok',
    (e: { code?: string; driverError?: { code?: string } }) => e.driverError?.code ?? e.code ?? 'error',
  );
/** A tenant-context-transaction-local GUC reverts to '' (once defined in the session) or NULL (never defined). */
const unset = (value: string | null) => value === null || value === '';

function makeDataSource(): DataSource {
  return new DataSource({ type: 'postgres', url: process.env.TEST_DATABASE_URL, entities: [], synchronize: false, logging: false, extra: { max: 1 } });
}
// Only WS_CTX reaches the resolver: it answers the derived name a READY workspace would have (no business table is read
// here; every statement is core-qualified). Any other workspace is refused loudly.
const resolver = {
  resolve: async (_m: unknown, workspaceId: string) => (workspaceId === WS ? workspaceSchemaName(WS) : Promise.reject(new Error('unexpected workspace'))),
} as unknown as SchemaResolverService;

suite('T-1 tenant-context framing (real PostgreSQL, as crewflow_owner, pool max 1)', () => {
  let dataSource: DataSource;
  let tenant: TenantContextService;
  let baseline: Snapshot;

  // Run with the test-only search_path trap OFF (the trap CI job sets it for every suite), so the assertions below prove the
  // binder itself leaves search_path alone; recruit §8 (S8-2): it no longer reads the trap. The value found is put back
  // after every test.
  const trapFound = process.env[SEARCH_PATH_TRAP_VAR];
  beforeEach(() => {
    delete process.env[SEARCH_PATH_TRAP_VAR];
  });
  afterEach(() => {
    if (trapFound === undefined) delete process.env[SEARCH_PATH_TRAP_VAR];
    else process.env[SEARCH_PATH_TRAP_VAR] = trapFound;
  });

  beforeAll(async () => {
    dataSource = makeDataSource();
    await dataSource.initialize();
    tenant = new TenantContextService(dataSource, resolver); // installs the checkout RESET ROLE hook
    baseline = await snapshot(dataSource);
    expect(baseline.cu).toBe('crewflow_owner');
    expect(baseline.read_only).toBe('off');
    expect(baseline.search_path).not.toBe('core'); // the session default, not the former binder value
    // This pool opens WITHOUT the startup pin (a pooler that drops startup options, review L-2): the session default.
    expect(baseline.search_path).not.toBe(PIN);
  });
  afterAll(async () => {
    await dataSource?.destroy();
  });

  it('H144 (b): on a session opened without the pin, the binding SELECT pins search_path for the transaction only; the GUCs revert after COMMIT', async () => {
    const inside = await tenant.runInTenantContext(CTX, (m) => snapshot(m));
    expect(inside).toMatchObject({ pid: baseline.pid, search_path: PIN, read_only: 'off', org: ORG, cu: 'crewflow_owner', su: 'crewflow_owner' });
    expect(await tenant.runInWorkspaceContext(WS_CTX, async (m) => (await snapshot(m)).search_path)).toBe(PIN);
    expect(await tenant.runInTenantContext(CTX, async (m) => (await snapshot(m)).search_path, { readOnly: true })).toBe(PIN);
    // bindCoreIdentityGucs is the same tenant binder.
    expect(await dataSource.transaction(async (m) => (await tenant.bindCoreIdentityGucs(m, CTX), (await snapshot(m)).search_path))).toBe(PIN);
    const after = await snapshot(dataSource);
    expect(after.pid).toBe(baseline.pid);
    expect(after.search_path).toBe(baseline.search_path);
    expect(unset(after.org)).toBe(true);
    expect(after.read_only).toBe('off');
  });

  it('S8-2 + H144 (b): inside, the effective schemas are the pin\'s only, with or without a workspace (no workspace or core schema)', async () => {
    const schemasOf = async (m: EntityManager) => ((await m.query(`SELECT current_schemas(false)::text AS s`)) as Array<{ s: string }>)[0]!.s;
    const outside = ((await dataSource.query(`SELECT current_schemas(false)::text AS s`)) as Array<{ s: string }>)[0]!.s;
    expect(await tenant.runInTenantContext(CTX, schemasOf)).toBe('{pg_catalog}');
    expect(await tenant.runInWorkspaceContext(WS_CTX, schemasOf)).toBe('{pg_catalog}');
    expect(outside).not.toBe('{pg_catalog}'); // the session's own schemas are back outside the transaction
    expect(outside).not.toContain(workspaceSchemaName(WS));
  });

  it('H144 (b): an unqualified name fails with 42P01 inside a tenant transaction even on a session opened WITHOUT the startup pin', async () => {
    expect(await codeOf(tenant.runInTenantContext(CTX, (m) => m.query(`SELECT count(*) FROM user_session`)))).toBe('42P01');
    expect(await codeOf(tenant.runInTenantContext(CTX, (m) => m.query(`SELECT count(*) FROM core.user_session`)))).toBe('ok');
  });

  it('H144 (a): the boot check refuses a pool whose sessions did not get the pin, and passes a pinned pool', async () => {
    const refused = await assertRuntimeSearchPathPinned('framing test pool', (sql) => dataSource.query(sql), true).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(RuntimeSearchPathPinError);
    expect((refused as Error).message).toContain(`framing test pool: the session search_path is "`);
    const pinned = new DataSource({
      type: 'postgres',
      url: process.env.TEST_DATABASE_URL,
      entities: [],
      synchronize: false,
      logging: false,
      extra: { max: 1, options: `-c search_path=${PG_PINNED_SEARCH_PATH}` },
    });
    await pinned.initialize();
    try {
      await expect(assertRuntimeSearchPathPinned('pinned test pool', (sql) => pinned.query(sql), true)).resolves.toBe('checked');
    } finally {
      await pinned.destroy();
    }
  });

  it('option P: on a pool pinned to pg_catalog,pg_temp an unqualified name fails with 42P01 in a tenant transaction; the qualified one works', async () => {
    const pinned = new DataSource({
      type: 'postgres',
      url: process.env.TEST_DATABASE_URL,
      entities: [],
      synchronize: false,
      logging: false,
      extra: { max: 1, options: `-c search_path=${PG_PINNED_SEARCH_PATH}` },
    });
    const service = new TenantContextService(pinned, resolver);
    await pinned.initialize();
    try {
      const inside = await service.runInTenantContext(CTX, (m) => snapshot(m));
      expect(inside.search_path.replace(/\s/g, '')).toBe(PG_PINNED_SEARCH_PATH);
      expect(await codeOf(service.runInTenantContext(CTX, (m) => m.query(`SELECT count(*) FROM user_session`)))).toBe('42P01');
      expect(await codeOf(service.runInWorkspaceContext(WS_CTX, (m) => m.query(`SELECT count(*) FROM user_session`)))).toBe('42P01');
      expect(await codeOf(service.runInTenantContext(CTX, (m) => m.query(`SELECT count(*) FROM core.user_session`)))).toBe('ok');
      // Extension objects need their schema too (recruit §8, S8-1): citext lives in public.
      expect(await codeOf(service.runInTenantContext(CTX, (m) => m.query(`SELECT 'A'::citext`)))).toBe('42704');
      expect(await codeOf(service.runInTenantContext(CTX, (m) => m.query(`SELECT 'A'::public.citext`)))).toBe('ok');
    } finally {
      await pinned.destroy();
    }
  });

  it('ST-02: readOnly puts transaction_read_only = on in the same SELECT; everything reverts after COMMIT and after ROLLBACK', async () => {
    const inside = await tenant.runInTenantContext(CTX, (m) => snapshot(m), { readOnly: true });
    expect(inside).toMatchObject({ pid: baseline.pid, search_path: PIN, read_only: 'on', org: ORG, cu: 'crewflow_owner' });
    const afterCommit = await snapshot(dataSource);
    expect(afterCommit).toMatchObject({ pid: baseline.pid, search_path: baseline.search_path, read_only: 'off', cu: 'crewflow_owner' });
    expect(unset(afterCommit.org)).toBe(true);

    const boom = new Error('roll back');
    await expect(
      tenant.runInTenantContext(
        CTX,
        async (m) => {
          expect((await snapshot(m)).read_only).toBe('on');
          expect((await snapshot(m)).search_path).toBe(PIN);
          throw boom;
        },
        { readOnly: true },
      ),
    ).rejects.toBe(boom);
    const afterRollback = await snapshot(dataSource);
    expect(afterRollback).toMatchObject({ pid: baseline.pid, search_path: baseline.search_path, read_only: 'off', cu: 'crewflow_owner' });
    expect(unset(afterRollback.org)).toBe(true);
  });

  it('M9 §4.1: jit = off inside every tenant transaction (both binders, read-only and core-identity too), transaction-local: the session value is back after COMMIT and ROLLBACK', async () => {
    const jit = async (q: { query: (sql: string) => Promise<unknown> }) => ((await q.query(`SELECT current_setting('jit') AS jit`)) as Array<{ jit: string }>)[0]!.jit;
    // The session explicitly ON (pool max 1: the same backend throughout), so an 'off' below can only come from the binding.
    await dataSource.query('SET jit = on');
    try {
      expect(await tenant.runInTenantContext(CTX, (m) => jit(m))).toBe('off');
      expect(await tenant.runInTenantContext(CTX, (m) => jit(m), { readOnly: true })).toBe('off');
      expect(await tenant.runInWorkspaceContext(WS_CTX, (m) => jit(m))).toBe('off');
      expect(await tenant.runInWorkspaceContext(WS_CTX, (m) => jit(m), { readOnly: true })).toBe('off');
      expect(await dataSource.transaction(async (m) => (await tenant.bindCoreIdentityGucs(m, CTX), jit(m)))).toBe('off');
      expect(await jit(dataSource)).toBe('on');
      const boom = new Error('roll back');
      await expect(tenant.runInTenantContext(CTX, async () => Promise.reject(boom))).rejects.toBe(boom);
      expect(await jit(dataSource)).toBe('on');
    } finally {
      await dataSource.query('RESET jit');
    }
  });

  describe('ST-02: a write after the folded read-only flag fails with 25006', () => {
    const update = (m: EntityManager) => m.query(`UPDATE core.user_session SET revoked_reason = revoked_reason WHERE false`);
    const insert = (m: EntityManager) =>
      m.query(`INSERT INTO core.audit_log (organisation_id, action, entity_type) VALUES ($1, 't1.read_only_probe', 'probe')`, [ORG]);

    it('UPDATE (even of zero rows) and INSERT are refused with 25006', async () => {
      expect(await codeOf(tenant.runInTenantContext(CTX, update, { readOnly: true }))).toBe('25006');
      expect(await codeOf(tenant.runInWorkspaceContext(WS_CTX, update, { readOnly: true }))).toBe('25006');
      expect(await codeOf(tenant.runInTenantContext(CTX, insert, { readOnly: true }))).toBe('25006');
    });

    it('control: the same UPDATE without the option is not refused as read-only', async () => {
      expect(await codeOf(tenant.runInTenantContext(CTX, update))).toBe('ok');
      // The INSERT may be refused by RLS/grants for this synthetic context, but never as a read-only transaction.
      const code = await codeOf(tenant.runInTenantContext(CTX, async (m) => { await insert(m); throw new Error('roll back'); }));
      expect(code).not.toBe('25006');
    });

    it('inside a SAVEPOINT (the combined walk): 25006, ROLLBACK TO works, and the transaction stays READ ONLY', async () => {
      const out = await tenant.runInTenantContext(
        CTX,
        async (m) => {
          await m.query('SAVEPOINT t1_member');
          const code = await codeOf(update(m));
          await m.query('ROLLBACK TO SAVEPOINT t1_member');
          return { code, after: await snapshot(m) };
        },
        { readOnly: true },
      );
      expect(out.code).toBe('25006');
      expect(out.after.read_only).toBe('on');
      expect((await snapshot(dataSource)).read_only).toBe('off');
    });
  });

  it('poisoned session: a COMMITTED session-level role never reaches the next tenant transaction (checkout reset)', async () => {
    await dataSource.transaction(async (m) => {
      await m.query(`SELECT set_config('role', 'rab_secure_owner', false)`);
    });
    const inside = await tenant.runInTenantContext(CTX, (m) => snapshot(m), { readOnly: true });
    expect(inside).toMatchObject({ pid: baseline.pid, cu: 'crewflow_owner', su: 'crewflow_owner' });
  });

  it('poisoned session, layer 2 alone (no checkout hook): the per-transaction role reset still resets it', async () => {
    const bare = makeDataSource();
    // Built BEFORE initialize: the constructor installs the checkout hook only on an initialized DataSource.
    const layer2Only = new TenantContextService(bare, resolver);
    await bare.initialize();
    try {
      await bare.transaction(async (m) => {
        await m.query(`SELECT set_config('role', 'rab_secure_owner', false)`);
      });
      // Control: without any reset the poisoned role survives COMMIT and the checkout.
      expect((await snapshot(bare)).cu).toBe('rab_secure_owner');
      const inside = await layer2Only.runInTenantContext(CTX, (m) => snapshot(m), { readOnly: true });
      expect(inside).toMatchObject({ cu: 'crewflow_owner', su: 'crewflow_owner', search_path: PIN, read_only: 'on' });
    } finally {
      await bare.query('RESET ROLE').catch(() => undefined);
      await bare.destroy();
    }
  });

  describe('TO-1: the role reset folded into the binding SELECT (transaction-local), on a poisoned connection with no checkout hook', () => {
    let bare: DataSource;
    let layer2Only: TenantContextService;
    const poison = async () => {
      await bare.transaction(async (m) => {
        await m.query(`SELECT set_config('role', 'rab_secure_owner', false)`);
      });
      expect((await snapshot(bare)).cu).toBe('rab_secure_owner'); // control: the poisoned role survives COMMIT and the checkout
    };
    beforeAll(async () => {
      bare = makeDataSource();
      layer2Only = new TenantContextService(bare, resolver); // built BEFORE initialize: no checkout hook
      await bare.initialize();
    });
    afterAll(async () => {
      await bare?.query('RESET ROLE').catch(() => undefined);
      await bare?.destroy();
    });
    afterEach(async () => {
      await bare.query('RESET ROLE');
    });

    it.each([
      ['runInTenantContext, no workspace', () => layer2Only.runInTenantContext(CTX, (m) => snapshot(m))],
      ['runInTenantContext, no workspace, readOnly', () => layer2Only.runInTenantContext(CTX, (m) => snapshot(m), { readOnly: true })],
      ['runInWorkspaceContext', () => layer2Only.runInWorkspaceContext(WS_CTX, (m) => snapshot(m))],
      ['runInWorkspaceContext, readOnly', () => layer2Only.runInWorkspaceContext(WS_CTX, (m) => snapshot(m), { readOnly: true })],
      ['useReplica (no replica: primary, READ ONLY from the bind, M7)', () => layer2Only.runInTenantContext(CTX, (m) => snapshot(m), { useReplica: true })],
      ['Admin Inspect (its own SET TRANSACTION READ ONLY first)', () => layer2Only.runInTenantContext({ ...CTX, inspectedBy: 'admin-1' } as never, (m) => snapshot(m))],
      ['bindCoreIdentityGucs', () => bare.transaction(async (m) => (await layer2Only.bindCoreIdentityGucs(m, CTX), snapshot(m)))],
    ] as const)('%s: the callback runs as the login; after COMMIT the session role is the poisoned one again (transaction-local)', async (_label, run) => {
      await poison();
      const inside = await run();
      expect(inside).toMatchObject({ cu: 'crewflow_owner', su: 'crewflow_owner' });
      // Transaction-local: the reset reverted at COMMIT. Layer 1 (the checkout RESET ROLE, absent here on purpose) is what
      // cleans the connection itself; every tenant transaction resets again (next case).
      expect((await snapshot(bare)).cu).toBe('rab_secure_owner');
    });

    it('every transaction resets again on the same poisoned connection, and after ROLLBACK the session role is back too', async () => {
      await poison();
      for (let i = 0; i < 3; i++) expect((await layer2Only.runInTenantContext(CTX, (m) => snapshot(m))).cu).toBe('crewflow_owner');
      const boom = new Error('roll back');
      await expect(
        layer2Only.runInTenantContext(CTX, async (m) => {
          expect((await snapshot(m)).cu).toBe('crewflow_owner');
          throw boom;
        }),
      ).rejects.toBe(boom);
      expect((await snapshot(bare)).cu).toBe('rab_secure_owner');
    });

    it('the reset and the identity check are ONE statement: no RESET ROLE is sent, and the bind itself already reads the login', async () => {
      await poison();
      const sent: string[] = [];
      const seen = await bare.transaction(async (m) => {
        const query = m.query.bind(m);
        m.query = ((sql: string, params?: unknown[]) => {
          sent.push(sql);
          return query(sql, params);
        }) as typeof m.query;
        await layer2Only.bindCoreIdentityGucs(m, CTX);
        return snapshot(m);
      });
      expect(sent).toHaveLength(2); // the bind, then the snapshot above
      expect(sent[0]).toMatch(/^SELECT current_user::text AS cu, session_user::text AS su FROM \(SELECT set_config\('role', NULL, true\), /);
      expect(sent).not.toContain('RESET ROLE');
      expect(seen.cu).toBe('crewflow_owner');
    });

    // The reset returns the role to its DEFAULT (set_config's NULL = RESET ROLE), never to 'none': a login whose default
    // role is another role (here `-c role=crewflow` at connect) still acts as that role inside the transaction, so the
    // current_user = session_user check refuses it, exactly as with the separate RESET ROLE before TO-1.
    it('a login started as another role (-c role=crewflow) is still refused by every binder shape; nothing of the callback runs', async () => {
      const started = new DataSource({
        type: 'postgres',
        url: process.env.TEST_DATABASE_URL,
        entities: [],
        synchronize: false,
        logging: false,
        extra: { max: 1, options: '-c role=crewflow' },
      });
      const service = new TenantContextService(started, resolver); // no checkout hook: RESET ROLE would also keep crewflow
      await started.initialize();
      try {
        expect((await snapshot(started)).cu).toBe('crewflow'); // control
        const callback = jest.fn(async () => 'ran');
        for (const run of [
          () => service.runInTenantContext(CTX, callback),
          () => service.runInTenantContext(CTX, callback, { readOnly: true }),
          () => service.runInWorkspaceContext(WS_CTX, callback),
          () => started.transaction(async (m) => (await service.bindCoreIdentityGucs(m, CTX), callback())),
        ]) {
          await expect(run()).rejects.toThrow(/session acts as "crewflow"/);
        }
        expect(callback).not.toHaveBeenCalled();
      } finally {
        await started.destroy();
      }
    });
  });

  it.each(["'; DROP SCHEMA core CASCADE; --", "x'); SET ROLE rab_secure_owner; --", "' OR '1'='1", 'core, public', 'workspace_x, core'])(
    'injection payload %p as role / organisationId / userId: bound verbatim, search_path is the fixed pin, session unchanged',
    async (payload) => {
      const inside = await tenant.runInTenantContext(
        { organisationId: payload, workspaceId: null, userId: payload, role: payload, actorType: 'worker' },
        async (m) => ({ ...(await snapshot(m)), schemas: ((await m.query(`SELECT current_schemas(false)::text AS s`)) as Array<{ s: string }>)[0]!.s }),
        { readOnly: true },
      );
      expect(inside).toMatchObject({ search_path: PIN, org: payload, role_guc: payload, cu: 'crewflow_owner', read_only: 'on' });
      expect(inside.schemas).not.toContain('core');
      const after = await snapshot(dataSource);
      expect(after).toMatchObject({ pid: baseline.pid, search_path: baseline.search_path, cu: 'crewflow_owner', read_only: 'off' });
      expect(unset(after.role_guc)).toBe(true);
      expect((await dataSource.query(`SELECT to_regnamespace('core') IS NOT NULL AS present`))[0].present).toBe(true);
    },
  );
});
