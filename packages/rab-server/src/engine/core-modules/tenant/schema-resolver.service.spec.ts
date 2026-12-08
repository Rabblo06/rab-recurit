import { codeWorkspaceStructureLevel } from '../upgrade/workspace-structure-level';
import { cutoverCopyRefused, cutoverStateRefused, HWS_CUTOVER_MARKER_STEP } from '../upgrade/hws-cutover-routing';
import { HWS_CUTOVER_NAME } from '../upgrade/upgrade-commands/0-7/hws-cutover';
import { Logger } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import {
  LATEST_WORKSPACE_MODULE_VERSION,
  MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION,
} from '../../../database/typeorm/workspace-schema/workspace-schema-modules';
import { assertCompatibleModuleVersion, SchemaResolverService, WorkspaceRoutingError, workspaceSchemaName } from './schema-resolver.service';

describe('workspaceSchemaName (Phase 1 SchemaResolver)', () => {
  const WS_A = '11111111-1111-4111-8111-111111111111';
  // Derived inside PostgreSQL by core.provision_workspace_schema(uuid) on the migrated disposable DB.
  const WS_A_SCHEMA_FROM_DB = 'workspace_11111111111141118111111111111111';

  it('is deterministic for the same workspace id', () => {
    expect(workspaceSchemaName(WS_A)).toBe(workspaceSchemaName(WS_A));
  });

  it('matches the schema name PostgreSQL derives for the same UUID', () => {
    expect(workspaceSchemaName(WS_A)).toBe(WS_A_SCHEMA_FROM_DB);
  });

  it('canonicalises hyphen-less and upper-case input to the same name', () => {
    expect(workspaceSchemaName(WS_A.toUpperCase())).toBe(WS_A_SCHEMA_FROM_DB);
    expect(workspaceSchemaName(WS_A.replace(/-/g, ''))).toBe(WS_A_SCHEMA_FROM_DB);
  });

  it('always produces workspace_ + 32 lowercase hex, under the PostgreSQL identifier limit', () => {
    const name = workspaceSchemaName(WS_A);
    expect(name).toMatch(/^workspace_[0-9a-f]{32}$/);
    expect(name.length).toBe(42);
    expect(name.length).toBeLessThanOrEqual(63);
  });

  it.each([
    ['empty string', ''],
    ['not a uuid', 'issac'],
    ['schema name supplied as the id', 'workspace_11111111111141118111111111111111'],
    ['SQL injection attempt', "x'); DROP SCHEMA core CASCADE; --"],
    ['path-like traversal', '../../public'],
    ['public schema name', 'public'],
    ['uuid with extra characters', `${WS_A}x`],
    ['uuid with braces', `{${WS_A}}`],
    ['null', null],
    ['undefined', undefined],
    ['number', 42],
    ['object', { id: WS_A }],
  ])('rejects %s', (_label, value) => {
    expect(() => workspaceSchemaName(value as unknown as string)).toThrow();
  });

  it('never returns a name containing characters outside [a-z0-9_] for any accepted input', () => {
    for (const id of [WS_A, WS_A.toUpperCase(), WS_A.replace(/-/g, '')]) {
      expect(workspaceSchemaName(id)).toMatch(/^[a-z0-9_]+$/);
    }
  });
});

describe('SchemaResolverService', () => {
  it('delegates to the single canonical builder', () => {
    // schemaFor() is a pure derivation and never touches the cache — an unused stub is enough here.
    const service = new SchemaResolverService({ resolveSchema: async (_id: string, fetch: () => Promise<unknown>) => fetch() } as never);
    expect(service.schemaFor('11111111-1111-4111-8111-111111111111')).toBe(
      'workspace_11111111111141118111111111111111',
    );
  });
});

describe('SchemaResolverService: workspace module version (Phase B schema compatibility)', () => {
  const WS = '22222222-2222-4222-8222-222222222222';
  const SCHEMA = workspaceSchemaName(WS);

  function setup(moduleVersion: number, cached?: Record<string, unknown>) {
    const queries: string[] = [];
    const manager = {
      query: async (sql: string) => {
        queries.push(sql);
        return [{ schema_name: SCHEMA, status: 'READY', schema_version: 1, module_version: moduleVersion }];
      },
    } as unknown as EntityManager;
    const invalidated: string[] = [];
    const cache = {
      // A cache hit returns `cached` without calling fetch; otherwise read-through.
      resolveSchema: async (_id: string, fetch: () => Promise<unknown>) => cached ?? fetch(),
      invalidate: async (id: string) => {
        invalidated.push(id);
      },
    };
    return { service: new SchemaResolverService(cache as never), manager, queries, invalidated };
  }

  async function codeOf(p: Promise<unknown>): Promise<string> {
    try {
      await p;
      return 'resolved';
    } catch (error) {
      return error instanceof WorkspaceRoutingError ? error.code : `other: ${(error as Error).message}`;
    }
  }

  it('the floor never exceeds LATEST; Part D structure level 21 raised it to 20 (owner decision 0b, reviewed 2026-11-14)', () => {
    // Phase D kept the floor at 18 (module 19 only added the statement dispatch pointer triggers). The owner-login PAY-1
    // release (module 20, WorkspaceGrantParityGuards1786721430000) raised it to 19, reviewed as E-10 in
    // workspace-schema-modules.spec.ts: a READY v18 workspace returns 503 (incompatible-module) until migrated. The release
    // migrates every READY workspace to 20 inside that migration, before migrate-on-start lets the API serve (a failing
    // schema throws and the deploy refuses). Raising or lowering it is a deliberate release decision, which must update
    // this assertion. Part D (0b, structure level 21): 20 — the module list is frozen at 20 and level 21 adds one SELECT policy
    // this code does not need to serve (D-RUNNER.md §5.3 step 4; workspace-schema-modules.ts).
    expect(MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION).toBeLessThanOrEqual(LATEST_WORKSPACE_MODULE_VERSION);
    expect(MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION).toBe(20);
    expect(() => assertCompatibleModuleVersion(MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION)).not.toThrow();
    expect(() => assertCompatibleModuleVersion(LATEST_WORKSPACE_MODULE_VERSION)).not.toThrow();
    expect(() => assertCompatibleModuleVersion(Number.NaN)).toThrow(WorkspaceRoutingError);
  });

  it('reads module_version with the registry row and routes a workspace at the floor', async () => {
    const { service, manager, queries } = setup(MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION);
    await expect(service.resolve(manager, WS)).resolves.toBe(SCHEMA);
    expect(queries[0]).toMatch(/module_version/);
  });

  it.each([0, MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION - 1])('refuses a READY workspace at module %i with incompatible-module (503), never caching it', async (v) => {
    expect(await codeOf(setup(v).service.resolve(setup(v).manager, WS))).toBe('incompatible-module');
  });

  it('Part D (owner D2/D3): a workspace carrying the upgrade block is refused with upgrading (503), never cached; another marker text is not a block', async () => {
    const blockedManager = {
      query: async () => [{ schema_name: SCHEMA, status: 'READY', schema_version: 1, module_version: 20, migration_error: 'upgrade-blocked: 0.7.0_X_1786800000000 (FINGERPRINT_MISMATCH)' }],
    } as unknown as EntityManager;
    const cached: string[] = [];
    const service = new SchemaResolverService({
      resolveSchema: async (_id: string, fetch: () => Promise<unknown>) => {
        const v = await fetch();
        cached.push(String(v));
        return v;
      },
      invalidate: async () => undefined,
    } as never);
    expect(await codeOf(service.resolve(blockedManager, WS))).toBe('upgrading');
    expect(cached).toEqual([]);
    const oldMessage = { query: async () => [{ schema_name: SCHEMA, status: 'READY', schema_version: 1, module_version: 20, migration_error: 'module v1.020 failed (SQLSTATE_55P03)' }] } as unknown as EntityManager;
    expect(await codeOf(service.resolve(oldMessage, WS))).toBe('resolved');
  });

  it('a workspace ahead of the code (image rollback) routes, with ONE warning per workspace', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      // Part D: ahead of the code's STRUCTURE level (21 since StaffProfileMemberSelect), not of the frozen module list.
      const { service, manager } = setup(codeWorkspaceStructureLevel() + 1);
      await expect(service.resolve(manager, WS)).resolves.toBe(SCHEMA);
      await expect(service.resolve(manager, WS)).resolves.toBe(SCHEMA);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toMatch(/above this code's module/);
    } finally {
      warn.mockRestore();
    }
  });

  it('a cached value without a module version (written by an older image) is dropped and decided from Postgres', async () => {
    const stale = setup(MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION - 1, { schemaName: SCHEMA, schemaVersion: 1 });
    expect(await codeOf(stale.service.resolve(stale.manager, WS))).toBe('incompatible-module');
    expect(stale.invalidated).toEqual([WS]);
    expect(stale.queries).toHaveLength(1);

    const fine = setup(LATEST_WORKSPACE_MODULE_VERSION, { schemaName: SCHEMA, schemaVersion: 1, moduleVersion: MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION - 1 });
    await expect(fine.service.resolve(fine.manager, WS)).resolves.toBe(SCHEMA);
    expect(fine.invalidated).toEqual([WS]);
  });

  it('a cached value at or above the floor is served without touching Postgres', async () => {
    const hit = setup(0, { schemaName: SCHEMA, schemaVersion: 1, moduleVersion: LATEST_WORKSPACE_MODULE_VERSION });
    await expect(hit.service.resolve(hit.manager, WS)).resolves.toBe(SCHEMA);
    expect(hit.queries).toHaveLength(0);
    expect(hit.invalidated).toEqual([]);
  });

  // ST-07 (T-1): the cached name becomes search_path, so a name that is not exactly the derived one is never served.
  describe('ST-07: a cached schema name is compared with the derived name', () => {
    const OTHER = workspaceSchemaName('33333333-3333-4333-8333-333333333333');
    it.each([
      ['another workspace schema', OTHER],
      ['a comma-separated list (search_path list injection)', `${SCHEMA}, core`],
      ['core', 'core'],
      ['public', 'public'],
      ['upper-case variant', SCHEMA.toUpperCase()],
      ['empty', ''],
    ])('refuses a cached %s: dropped from the cache and decided from Postgres (the registry name)', async (_label, planted) => {
      const s = setup(LATEST_WORKSPACE_MODULE_VERSION, { schemaName: planted, schemaVersion: 1, moduleVersion: LATEST_WORKSPACE_MODULE_VERSION });
      await expect(s.service.resolve(s.manager, WS)).resolves.toBe(SCHEMA);
      expect(s.invalidated).toEqual([WS]);
      expect(s.queries).toHaveLength(1);
    });

    it('fails closed with name-mismatch when Postgres does not confirm the name either', async () => {
      const queries: string[] = [];
      const manager = {
        query: async (sql: string) => {
          queries.push(sql);
          return [{ schema_name: OTHER, status: 'READY', schema_version: 1, module_version: LATEST_WORKSPACE_MODULE_VERSION }];
        },
      } as unknown as EntityManager;
      const invalidated: string[] = [];
      const cache = {
        resolveSchema: async () => ({ schemaName: OTHER, schemaVersion: 1, moduleVersion: LATEST_WORKSPACE_MODULE_VERSION }),
        invalidate: async (id: string) => void invalidated.push(id),
      };
      expect(await codeOf(new SchemaResolverService(cache as never).resolve(manager, WS))).toBe('name-mismatch');
      expect(invalidated).toEqual([WS]);
      expect(queries).toHaveLength(1);
    });
  });
});

describe('#356: the owner-login cutover copy resolves only a started cutover; serving routing still refuses it', () => {
  const WS = '33333333-3333-4333-8333-333333333333';
  const SCHEMA = workspaceSchemaName(WS);
  const OWN_MARKER = `upgrade-blocked: ${HWS_CUTOVER_NAME} (HWS_CUTOVER_PENDING)`;
  const OTHER_MARKER = 'upgrade-blocked: 0.7.0_X_1786800000000 (FINGERPRINT_MISMATCH)';

  function setup(row: Record<string, unknown>) {
    const manager = {
      query: async () => [{ schema_name: SCHEMA, status: 'READY', schema_version: 1, module_version: MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION, migration_error: null, ...row }],
    } as unknown as EntityManager;
    const cacheCalls: string[] = [];
    const cache = {
      resolveSchema: async (id: string, fetch: () => Promise<unknown>) => {
        cacheCalls.push(`resolveSchema:${id}`);
        return fetch();
      },
      invalidate: async (id: string) => {
        cacheCalls.push(`invalidate:${id}`);
      },
    };
    return { service: new SchemaResolverService(cache as never), manager, cacheCalls };
  }
  const codeOf = (p: Promise<unknown>) => p.then((v) => `resolved:${String(v)}`, (e) => (e instanceof WorkspaceRoutingError ? e.code : `other: ${(e as Error).message}`));

  it('the marker step name is the cutover command name', () => {
    expect(HWS_CUTOVER_MARKER_STEP).toBe(HWS_CUTOVER_NAME);
  });

  it.each([
    ['started, no marker', { cutover_state: 'started', cutover_active: false }],
    ['started, the cutover\'s own block marker', { cutover_state: 'started', cutover_active: true, migration_error: OWN_MARKER }],
  ])('%s: serving resolve() refuses (upgrading); resolveForCutoverCopy() returns the derived schema without touching the cache', async (_label, row) => {
    const serving = setup(row);
    expect(await codeOf(serving.service.resolve(serving.manager, WS))).toBe('upgrading');
    const copy = setup(row);
    expect(await codeOf(copy.service.resolveForCutoverCopy(copy.manager, WS))).toBe(`resolved:${SCHEMA}`);
    expect(copy.cacheCalls).toEqual([]);
  });

  it.each([
    ['no cutover row (not started)', { cutover_state: null, cutover_active: false }, 'resolved'],
    ['no cutover row once the cutover is active', { cutover_state: null, cutover_active: true }, 'upgrading'],
    ['verified (the schema is authoritative)', { cutover_state: 'verified', cutover_active: true }, 'resolved'],
    ['an unknown state', { cutover_state: 'copying', cutover_active: true }, 'upgrading'],
    ['started but blocked by ANOTHER upgrade step', { cutover_state: 'started', migration_error: OTHER_MARKER }, 'upgrading'],
    ['started with an unparseable block marker', { cutover_state: 'started', migration_error: 'upgrade-blocked: broken' }, 'upgrading'],
  ])('%s: resolveForCutoverCopy() refuses (upgrading), never caches', async (_label, row, servingCode) => {
    const copy = setup(row);
    expect(await codeOf(copy.service.resolveForCutoverCopy(copy.manager, WS))).toBe('upgrading');
    expect(copy.cacheCalls).toEqual([]);
    // Serving routing is unchanged by this path (what it served before, it still serves; what it refused, it still refuses).
    const serving = setup(row);
    const got = await codeOf(serving.service.resolve(serving.manager, WS));
    expect(servingCode === 'resolved' ? got.startsWith('resolved:') : got === servingCode).toBe(true);
  });

  it('keeps every other check of resolve(): missing row, name mismatch, not READY, unsupported version, module floor, missing id', async () => {
    const started = { cutover_state: 'started' };
    const empty = { service: new SchemaResolverService({} as never), manager: { query: async () => [] } as unknown as EntityManager };
    expect(await codeOf(empty.service.resolveForCutoverCopy(empty.manager, WS))).toBe('registry-missing');
    const other = setup({ ...started, schema_name: 'workspace_00000000000000000000000000000000' });
    expect(await codeOf(other.service.resolveForCutoverCopy(other.manager, WS))).toBe('name-mismatch');
    const notReady = setup({ ...started, status: 'PROVISIONING' });
    expect(await codeOf(notReady.service.resolveForCutoverCopy(notReady.manager, WS))).toBe('not-ready');
    const v2 = setup({ ...started, schema_version: 2 });
    expect(await codeOf(v2.service.resolveForCutoverCopy(v2.manager, WS))).toBe('unsupported-version');
    const old = setup({ ...started, module_version: MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION - 1 });
    expect(await codeOf(old.service.resolveForCutoverCopy(old.manager, WS))).toBe('incompatible-module');
    expect(await codeOf(setup(started).service.resolveForCutoverCopy(setup(started).manager, null))).toBe('missing-context');
  });

  it('the pure rule admits exactly started + (no marker | own marker)', () => {
    expect(cutoverCopyRefused('started', null)).toBe(false);
    expect(cutoverCopyRefused('started', undefined)).toBe(false);
    expect(cutoverCopyRefused('started', OWN_MARKER)).toBe(false);
    for (const s of [null, undefined, 'verified', 'STARTED', '']) expect(cutoverCopyRefused(s, null)).toBe(true);
    expect(cutoverCopyRefused('started', OTHER_MARKER)).toBe(true);
    expect(cutoverCopyRefused('started', 'upgrade-blocked: HwsCutoverX (C)')).toBe(true);
    expect(cutoverCopyRefused('started', 'upgrade-blocked: broken')).toBe(true);
    // Non-marker text is not a block, exactly as for serving routing (isUpgradeBlocked).
    expect(cutoverCopyRefused('started', 'an old provisioning error')).toBe(false);
    // Serving routing keeps refusing 'started' whatever the activation flag.
    expect(cutoverStateRefused('started', false)).toBe(true);
    expect(cutoverStateRefused('started', true)).toBe(true);
  });
});
