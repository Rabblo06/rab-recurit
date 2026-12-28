import { DataSource, EntityManager } from 'typeorm';

import { databaseMetrics } from '../../../database/runtime/database-metrics';
import { PgReplicaService, ReplicaRoute } from '../../../database/runtime/replica/pg-replica.service';
import { SEARCH_PATH_TRAP_VAR } from './business-tables';
import { SchemaResolverService } from './schema-resolver.service';
import { SEARCH_PATH_PIN_ITEM, TenantContextService } from './tenant-context.service';

/** H144 (b): a statement with the one fixed search_path pin item taken out. */
const withoutPin = (sql: string) => sql.split(SEARCH_PATH_PIN_ITEM).join('');

// C2-1: these fakes have no QueryRunner, so the schema binding is replaced by a recorder that returns a tagged wrapper; the
// real binding is covered by schema-bound-entity-manager.spec.ts and the C2-1 integration suite.
jest.mock('./schema-bound-entity-manager', () => ({
  bindEntityManagerToSchema: jest.fn(async (manager: object, schema: string) => Object.assign(Object.create(manager), { boundSchema: schema })),
}));

/**
 * B4: `{ useReplica: true }` routing in TenantContextService. Unit level (fake DataSources); the real standby is
 * exercised by __tests__/integration/replica-lab.integration.spec.ts.
 */
function side(name: string, failWith?: Error) {
  const calls: string[] = [];
  const manager = {
    query: jest.fn(async (sql: string) => {
      calls.push(sql);
      // Owner-login pool safety (G-09): the GUC bind also returns current_user / session_user, which must be equal.
      return sql.includes(`set_config('rab.organisation_id'`) ? [{ cu: 'crewflow_owner', su: 'crewflow_owner' }] : undefined;
    }),
  } as unknown as EntityManager;
  const dataSource = {
    name,
    transaction: jest.fn(async (fn: (m: EntityManager) => Promise<unknown>) => {
      if (failWith) throw failWith;
      return fn(manager);
    }),
  } as unknown as DataSource;
  return { dataSource, manager, calls };
}

function replicaStub(route: ReplicaRoute, retry = true) {
  return {
    routeRead: jest.fn(() => route),
    shouldRetryOnPrimary: jest.fn(() => retry),
  } as unknown as PgReplicaService;
}

/** C2-0: a canonical workspace id; the schema below (workspace_deadbeef…) is its registry name, as businessTables requires. */
const WS_ID = 'deadbeef-dead-beef-dead-beefdeadbeef';
const resolver = () => ({ resolve: jest.fn().mockResolvedValue('workspace_deadbeefdeadbeefdeadbeefdeadbeef') }) as unknown as SchemaResolverService;
const CTX = { organisationId: 'org-1', workspaceId: WS_ID, userId: 'user-1', role: 'MANAGER' };
/** Part C4: the cases that ran with the HWS switch off now run with no workspace, which binds 'core' exactly as off mode did. */
const CORE_CTX = { ...CTX, workspaceId: null };
/** Layer 1 (2026-12-17): the binding SELECT, with the transaction-local role reset (TO-1) as the subquery's first item. */
const FOLDED_BIND = /^SELECT current_user::text AS cu, session_user::text AS su FROM \(SELECT set_config\('role', NULL, true\), set_config\('rab.organisation_id', \$1, true\)/;
/** M7: READ ONLY is set by the binding SELECT (ST-02), the transaction's first statement. */
const READ_ONLY_ITEM = `set_config('transaction_read_only', 'on', true)`;

describe('TenantContextService useReplica (B4)', () => {
  // Run with the test-only trap OFF (the trap CI job sets it for every suite); recruit §8 (S8-2): the binder sets no
  // search_path either way. The value found is put back after each test.
  const trapFound = process.env[SEARCH_PATH_TRAP_VAR];
  beforeEach(() => {
    databaseMetrics.reset();
    delete process.env[SEARCH_PATH_TRAP_VAR];
  });
  afterEach(() => {
    if (trapFound === undefined) delete process.env[SEARCH_PATH_TRAP_VAR];
    else process.env[SEARCH_PATH_TRAP_VAR] = trapFound;
  });

  it('without the option nothing changes: primary, no READ ONLY, replica never consulted', async () => {
    const primary = side('primary');
    const replica = replicaStub({ dataSource: side('replica').dataSource });
    const service = new TenantContextService(primary.dataSource, resolver(), replica);
    await service.runInTenantContext(CORE_CTX, async () => 1);
    expect(replica.routeRead).not.toHaveBeenCalled();
    // pool safety (G-09, TO-1): the first statement of every tenant transaction resets the role, in the bind itself.
    expect(primary.calls[0]).toMatch(FOLDED_BIND);
    expect(primary.calls[0]).not.toContain(READ_ONLY_ITEM);
    expect(primary.calls).not.toContain('SET TRANSACTION READ ONLY');
    expect(primary.calls).not.toContain('RESET ROLE');
  });

  it('routes an opted-in read to the replica: ONE first statement binds READ ONLY (M7), the role reset (TO-1) and the GUCs; no search_path (S8-2)', async () => {
    const primary = side('primary');
    const rep = side('replica');
    const service = new TenantContextService(primary.dataSource, resolver(), replicaStub({ dataSource: rep.dataSource }));
    const result = await service.runInTenantContext(CORE_CTX, async (m) => {
      // C2-1: the replica transaction's manager, schema-bound to the recorded schema.
      expect(Object.getPrototypeOf(m)).toBe(rep.manager);
      return (m as unknown as { boundSchema: string }).boundSchema;
    }, { useReplica: true });
    expect(result).toBe('core');
    expect(primary.dataSource.transaction).not.toHaveBeenCalled();
    expect(rep.calls[0]).toMatch(FOLDED_BIND); // pool safety (G-09): the role reset is allowed inside a READ ONLY transaction
    expect(rep.calls[0]).toMatch(/set_config\('rab.organisation_id', \$1, true\).*set_config\('rab.admin_scope', '', true\)/);
    // M7: READ ONLY (ST-02) is in this transaction's first statement, before any read; no separate SET TRANSACTION READ
    // ONLY. Recruit §8 (S8-2): the known schema ('core') is recorded only, never bound as search_path (no $6).
    // H144 (b): its only search_path is the fixed transaction-local pin, the bind's last item.
    expect(withoutPin(rep.calls[0]!)).not.toContain('search_path');
    expect(rep.calls[0]).toContain(`${READ_ONLY_ITEM}, ${SEARCH_PATH_PIN_ITEM} OFFSET 0) AS bind`);
    expect((rep.manager.query as jest.Mock).mock.calls[0][1]).toHaveLength(5);
    expect(rep.calls).toHaveLength(1);
    expect(rep.calls).not.toContain('SET TRANSACTION READ ONLY');
    expect(rep.calls.join()).not.toMatch(/\bSET (SESSION|ROLE)\b|set_config\([^)]*false\)/); // nothing session-scoped
    expect(databaseMetrics.snapshot().replica.reads).toBe(1);
  });

  it('a workspace: its schema is resolved on the PRIMARY (finished first), then bound on the replica', async () => {
    const primary = side('primary');
    const rep = side('replica');
    const schemaResolver = resolver();
    const service = new TenantContextService(primary.dataSource, schemaResolver, replicaStub({ dataSource: rep.dataSource }));
    await service.runInWorkspaceContext(CTX, async () => undefined, { useReplica: true });
    expect((schemaResolver.resolve as jest.Mock).mock.calls[0][0]).toBe(primary.manager);
    // M7: the primary resolution transaction is READ ONLY from its first statement, the bind.
    expect(primary.calls[0]).toMatch(FOLDED_BIND);
    expect(primary.calls[0]).toContain(READ_ONLY_ITEM);
    expect(primary.calls).not.toContain('SET TRANSACTION READ ONLY');
    // Neither side sets search_path (recruit §8, S8-2). The replica's one binding SELECT is the read-only bind; the
    // already-validated schema is recorded for its callback.
    // H144 (b): apart from the bind's fixed pin item, nothing names search_path on either side.
    expect(withoutPin(primary.calls.join())).not.toContain('search_path');
    expect(withoutPin(rep.calls.join())).not.toContain('search_path');
    expect(rep.calls[0]).toMatch(FOLDED_BIND);
    expect(rep.calls[0]).toMatch(/set_config\('transaction_read_only', 'on', true\), set_config\('search_path', 'pg_catalog,pg_temp', true\) OFFSET 0\) AS bind$/);
    expect((rep.manager.query as jest.Mock).mock.calls[0][1]).toEqual(['org-1', WS_ID, 'user-1', 'MANAGER', '']);
  });

  it.each(['not-configured', 'not-validated', 'unavailable', 'stale', 'refused'] as const)(
    'falls back to the primary (still READ ONLY) when the replica is %s',
    async (reason) => {
      const primary = side('primary');
      const service = new TenantContextService(primary.dataSource, resolver(), replicaStub({ dataSource: null, reason }));
      await service.runInTenantContext(CORE_CTX, async () => undefined, { useReplica: true });
      expect(primary.calls[0]).toMatch(FOLDED_BIND);
      expect(primary.calls[0]).toContain(READ_ONLY_ITEM); // M7: READ ONLY from the first statement
      expect(primary.calls).not.toContain('SET TRANSACTION READ ONLY');
      const fallbacks = databaseMetrics.snapshot().replica.fallbacks as Record<string, number>;
      if (reason === 'not-configured') expect(Object.values(fallbacks).every((n) => n === 0)).toBe(true);
      else expect(fallbacks[reason]).toBe(1);
    },
  );

  it('no replica service at all (Worker, CLI, older wiring): primary READ ONLY', async () => {
    const primary = side('primary');
    const service = new TenantContextService(primary.dataSource, resolver());
    await service.runInTenantContext(CORE_CTX, async () => 7, { useReplica: true });
    expect(primary.calls[0]).toMatch(FOLDED_BIND);
    expect(primary.calls[0]).toContain(READ_ONLY_ITEM);
  });

  it('a replica connection failure re-runs the read once on the primary', async () => {
    const primary = side('primary');
    const rep = side('replica', Object.assign(new Error('Connection terminated unexpectedly'), { code: undefined }));
    const replica = replicaStub({ dataSource: rep.dataSource }, true);
    const service = new TenantContextService(primary.dataSource, resolver(), replica);
    await expect(service.runInTenantContext(CORE_CTX, async () => 'from-primary', { useReplica: true })).resolves.toBe('from-primary');
    expect(replica.shouldRetryOnPrimary).toHaveBeenCalledTimes(1);
    expect(primary.dataSource.transaction).toHaveBeenCalledTimes(1);
    expect(databaseMetrics.snapshot().replica.fallbacks['replica-error']).toBe(1);
  });

  it('spy: a hidden write inside an opted-in read fails (25006) and is NOT retried on the primary', async () => {
    const primary = side('primary');
    const readOnly = Object.assign(new Error('cannot execute INSERT in a read-only transaction'), { code: '25006' });
    const rep = side('replica', readOnly);
    const service = new TenantContextService(primary.dataSource, resolver(), replicaStub({ dataSource: rep.dataSource }, false));
    await expect(service.runInTenantContext(CORE_CTX, async () => undefined, { useReplica: true })).rejects.toBe(readOnly);
    expect(primary.dataSource.transaction).not.toHaveBeenCalled();
  });

  it('application errors from the read itself propagate unchanged (no retry)', async () => {
    const primary = side('primary');
    const rep = side('replica');
    const service = new TenantContextService(primary.dataSource, resolver(), replicaStub({ dataSource: rep.dataSource }, false));
    const notFound = new Error('Shift not found.');
    await expect(service.runInTenantContext(CORE_CTX, async () => { throw notFound; }, { useReplica: true })).rejects.toBe(notFound);
    expect(primary.dataSource.transaction).not.toHaveBeenCalled();
  });

  it('counts query timeouts per pool without storing the error', async () => {
    const timeout = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    const primary = side('primary', timeout);
    const service = new TenantContextService(primary.dataSource, resolver());
    await expect(service.runInTenantContext(CORE_CTX, async () => undefined)).rejects.toBe(timeout);
    expect(databaseMetrics.snapshot().pools.find((p) => p.name === 'primary')).toMatchObject({ queryTimeouts: 1 });
  });
});
