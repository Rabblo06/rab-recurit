/**
 * HwsBackfillService routing, unit half (#356 review A-1; the database half is hws-backfill.integration.spec.ts and
 * ops-owner-login.integration.spec.ts). With every database call faked:
 *   - apply() without the option, dryRun() and verify() resolve the target through SchemaResolverService.resolve only, and
 *     never take the cutover lock;
 *   - apply({ hwsCutoverCopy: true }) resolves through resolveForCutoverCopy only, and every physical read and write takes
 *     the HwsCutover per-workspace advisory lock BEFORE resolving the target.
 */
import { DataSource } from 'typeorm';

import { SchemaResolverService, workspaceSchemaName } from '../../../../engine/core-modules/tenant/schema-resolver.service';
import { TenantContextService } from '../../../../engine/core-modules/tenant/tenant-context.service';
import { HWS_CUTOVER_WORKSPACE_LOCK_SQL, HwsBackfillService } from './hws-backfill.service';

const WORKSPACE_ID = '0b5c3e6a-1f2d-4c3b-9a8e-7d6c5b4a3f21';
const ORGANISATION_ID = '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b';
const SCHEMA = workspaceSchemaName(WORKSPACE_ID);
const CANDIDATE = { workspaceId: WORKSPACE_ID, organisationId: ORGANISATION_ID };
const SOURCE_ROW = JSON.stringify({ id: '11111111-2222-4333-8444-555555555555', workspace_id: WORKSPACE_ID });

interface Harness {
  service: HwsBackfillService;
  resolver: { resolve: jest.Mock; resolveForCutoverCopy: jest.Mock };
  /** Every query and every resolver call, in order. */
  log: string[];
}

function harness(): Harness {
  const log: string[] = [];
  const manager = {
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      if (sql === HWS_CUTOVER_WORKSPACE_LOCK_SQL) {
        log.push(`lock:${String(params?.[0])}`);
        return [];
      }
      log.push(sql);
      if (sql.includes('FROM core.manager_workspace')) return [{ owner_user_id: '22222222-3333-4444-8555-666666666666' }];
      if (sql.includes('core.workspace_schema_registry')) return [{ schema_name: SCHEMA, status: 'READY', schema_version: 1 }];
      if (sql.includes('count(*)::int AS n')) return [{ n: 0 }];
      // One source row for job_role (so apply() reaches writePhysical); every other table and the target are empty.
      if (sql.includes('FROM core.job_role t')) return [{ full_json: SOURCE_ROW, cmp_json: SOURCE_ROW }];
      if (sql.includes('pg_catalog.pg_attribute')) return [{ col: 'id' }, { col: 'workspace_id' }];
      return [];
    }),
  };
  const dataSource = { transaction: jest.fn(async (fn: (m: unknown) => Promise<unknown>) => fn(manager)) } as unknown as DataSource;
  const tenantContext = { bindCoreIdentityGucs: jest.fn(async () => undefined) } as unknown as TenantContextService;
  const resolver = {
    resolve: jest.fn(async () => {
      log.push('resolve');
      return SCHEMA;
    }),
    resolveForCutoverCopy: jest.fn(async () => {
      log.push('resolveForCutoverCopy');
      return SCHEMA;
    }),
  };
  const service = new HwsBackfillService(dataSource, resolver as unknown as SchemaResolverService, tenantContext);
  service.ownerDataSource = dataSource;
  return { service, resolver, log };
}

describe('HwsBackfillService: target resolution route and the cutover lock', () => {
  it('apply() without the option resolves like serving traffic: resolve() only, no cutover lock', async () => {
    const { service, resolver, log } = harness();
    const result = await service.apply(CANDIDATE);
    expect(result.overall).toBe('completed');
    expect(result.tables.find((t) => t.table === 'job_role')).toMatchObject({ state: 'completed', rowsCopied: 1 });
    expect(resolver.resolve).toHaveBeenCalled();
    expect(resolver.resolveForCutoverCopy).not.toHaveBeenCalled();
    expect(log.filter((l) => l.startsWith('lock:'))).toEqual([]);
  });

  it('dryRun() and verify() never use resolveForCutoverCopy and never take the cutover lock', async () => {
    const { service, resolver, log } = harness();
    await service.dryRun(CANDIDATE);
    await service.verify(CANDIDATE);
    expect(resolver.resolve).toHaveBeenCalled();
    expect(resolver.resolveForCutoverCopy).not.toHaveBeenCalled();
    expect(log.filter((l) => l.startsWith('lock:'))).toEqual([]);
  });

  it('apply({ hwsCutoverCopy: true }) resolves through resolveForCutoverCopy only, each physical read/write locking first', async () => {
    const { service, resolver, log } = harness();
    const result = await service.apply(CANDIDATE, { hwsCutoverCopy: true });
    expect(result.overall).toBe('completed');
    expect(resolver.resolve).not.toHaveBeenCalled();
    expect(resolver.resolveForCutoverCopy).toHaveBeenCalled();

    // The lock key is HwsCutover's: hashtext('workspace_<32 hex>'), the derived schema name.
    const locks = log.filter((l) => l.startsWith('lock:'));
    expect(new Set(locks)).toEqual(new Set([`lock:${SCHEMA}`]));
    // Every physical resolution (readPhysical: one per non-privileged table; writePhysical: the job_role insert) is
    // immediately preceded by the lock. The pre-flight status read (resolveTargetStatus, a core read) is the only
    // resolution without it: it decides nothing a write relies on, each write re-resolves under the lock.
    const resolutions = log.map((l, i) => ({ l, i })).filter(({ l }) => l === 'resolveForCutoverCopy');
    expect(resolutions.length).toBeGreaterThan(1);
    const [first, ...physical] = resolutions;
    expect(log.slice(0, first!.i).some((l) => l.startsWith('lock:'))).toBe(false);
    for (const { i } of physical) expect(log[i - 1]).toBe(`lock:${SCHEMA}`);
    // The write happened after a lock was taken in the same transaction.
    const insertAt = log.findIndex((l) => l.startsWith('INSERT INTO "job_role"'));
    expect(insertAt).toBeGreaterThan(-1);
    const [lock, resolution, searchPath, columns] = log.slice(insertAt - 4, insertAt);
    expect(lock).toBe(`lock:${SCHEMA}`);
    expect(resolution).toBe('resolveForCutoverCopy');
    expect(searchPath).toMatch(/^SELECT set_config\('search_path'/);
    expect(columns).toContain('pg_catalog.pg_attribute');
  });
});
