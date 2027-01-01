import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { codeWorkspaceStructureLevel } from '../upgrade/workspace-structure-level';
import { cutoverStateRefused, HWS_CUTOVER_MARKER_STEP } from '../upgrade/hws-cutover-routing';
import { HWS_CUTOVER_NAME } from '../upgrade/upgrade-commands/0-7/hws-cutover';
import { Logger } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import {
  LATEST_WORKSPACE_MODULE_VERSION,
  MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION,
} from '../../../database/typeorm/workspace-schema/workspace-schema-modules';
import {
  assertCompatibleModuleVersion,
  assertHwsServingLevel,
  hwsMinServingLevel,
  SchemaResolverService,
  WorkspaceRoutingError,
  workspaceSchemaName,
} from './schema-resolver.service';

// D-3 review LOW-2: the organisation the caller bound; the registry row and every cached value carry it.
const ORG = '66666666-6666-4666-8666-666666666666';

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

  // cutover_active: the routing read's one-way sentinel (false = HWS not yet activated, as before review C-1a).
  function setup(moduleVersion: number, cached?: Record<string, unknown>, cutoverActive: boolean | null | undefined = false) {
    const queries: string[] = [];
    const manager = {
      query: async (sql: string) => {
        queries.push(sql);
        return [{ schema_name: SCHEMA, organisation_id: ORG, status: 'READY', schema_version: 1, module_version: moduleVersion, cutover_active: cutoverActive }];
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
    await expect(service.resolve(manager, WS, ORG)).resolves.toBe(SCHEMA);
    expect(queries[0]).toMatch(/module_version/);
  });

  it.each([0, MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION - 1])('refuses a READY workspace at module %i with incompatible-module (503), never caching it', async (v) => {
    expect(await codeOf(setup(v).service.resolve(setup(v).manager, WS))).toBe('incompatible-module');
  });

  it('Part D (owner D2/D3): a workspace carrying the upgrade block is refused with upgrading (503), never cached; another marker text is not a block', async () => {
    const blockedManager = {
      query: async () => [{ schema_name: SCHEMA, organisation_id: ORG, status: 'READY', schema_version: 1, module_version: 20, migration_error: 'upgrade-blocked: 0.7.0_X_1786800000000 (FINGERPRINT_MISMATCH)', cutover_active: false }],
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
    expect(await codeOf(service.resolve(blockedManager, WS, ORG))).toBe('upgrading');
    expect(cached).toEqual([]);
    const oldMessage = { query: async () => [{ schema_name: SCHEMA, organisation_id: ORG, status: 'READY', schema_version: 1, module_version: 20, migration_error: 'module v1.020 failed (SQLSTATE_55P03)', cutover_active: false }] } as unknown as EntityManager;
    expect(await codeOf(service.resolve(oldMessage, WS, ORG))).toBe('resolved');
  });

  it('a workspace ahead of the code (image rollback) routes, with ONE warning per workspace', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      // Part D: ahead of the code's STRUCTURE level (21 since StaffProfileMemberSelect), not of the frozen module list.
      const { service, manager } = setup(codeWorkspaceStructureLevel() + 1);
      await expect(service.resolve(manager, WS, ORG)).resolves.toBe(SCHEMA);
      await expect(service.resolve(manager, WS, ORG)).resolves.toBe(SCHEMA);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toMatch(/above this code's module/);
    } finally {
      warn.mockRestore();
    }
  });

  it('a cached value without a module version (written by an older image) is dropped and decided from Postgres', async () => {
    const stale = setup(MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION - 1, { schemaName: SCHEMA, organisationId: ORG, schemaVersion: 1 });
    expect(await codeOf(stale.service.resolve(stale.manager, WS, ORG))).toBe('incompatible-module');
    expect(stale.invalidated).toEqual([WS]);
    expect(stale.queries).toHaveLength(1);

    const fine = setup(LATEST_WORKSPACE_MODULE_VERSION, { schemaName: SCHEMA, organisationId: ORG, schemaVersion: 1, moduleVersion: MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION - 1 });
    await expect(fine.service.resolve(fine.manager, WS, ORG)).resolves.toBe(SCHEMA);
    expect(fine.invalidated).toEqual([WS]);
  });

  it('a cached value at or above the code structure level is served without touching Postgres', async () => {
    // Review C-1a: the cache-hit bar is the structure level (hwsMinServingLevel), not only the module floor.
    const hit = setup(0, { schemaName: SCHEMA, organisationId: ORG, schemaVersion: 1, moduleVersion: codeWorkspaceStructureLevel() });
    await expect(hit.service.resolve(hit.manager, WS, ORG)).resolves.toBe(SCHEMA);
    expect(hit.queries).toHaveLength(0);
    expect(hit.invalidated).toEqual([]);
  });

  describe('review C-1a: once the HWS cutover is active, a workspace below the code structure level is refused (503)', () => {
    const level = codeWorkspaceStructureLevel();
    /** A cache that records every value it would store (resolveSchema caches only what fetch returns). */
    function recordingSetup(moduleVersion: number, cutoverActive: boolean | null | undefined, cached?: Record<string, unknown>) {
      const queries: string[] = [];
      const stored: unknown[] = [];
      const invalidated: string[] = [];
      const manager = {
        query: async (sql: string) => {
          queries.push(sql);
          return [{ schema_name: SCHEMA, organisation_id: ORG, status: 'READY', schema_version: 1, module_version: moduleVersion, migration_error: null, cutover_state: 'verified', cutover_active: cutoverActive }];
        },
      } as unknown as EntityManager;
      const service = new SchemaResolverService({
        resolveSchema: async (_id: string, fetch: () => Promise<unknown>) => {
          if (cached) return cached;
          const v = await fetch();
          stored.push(v);
          return v;
        },
        invalidate: async (id: string) => void invalidated.push(id),
      } as never);
      return { service, manager, queries, stored, invalidated };
    }

    it('the serving floor is exactly the code structure level (27 with PayrollRunTransitionGuard)', () => {
      expect(hwsMinServingLevel()).toBe(level);
      expect(level).toBeGreaterThanOrEqual(27);
      expect(() => assertHwsServingLevel(level, true)).not.toThrow();
      expect(() => assertHwsServingLevel(level + 1, true)).not.toThrow(); // ahead (image rollback): still served
      expect(() => assertHwsServingLevel(level - 1, false)).not.toThrow(); // HWS not active: unchanged
      for (const active of [true, null, undefined] as const) {
        // fail closed: only an explicit false means "not active"
        expect(() => assertHwsServingLevel(level - 1, active as boolean)).toThrow(WorkspaceRoutingError);
      }
      expect(() => assertHwsServingLevel(Number.NaN, true)).toThrow(WorkspaceRoutingError);
    });

    it('merge note (round 3, step 6): the floor is applied in resolve() only (serving), exactly once; never in a helper a copy route shares', () => {
      const src = readFileSync(join(__dirname, 'schema-resolver.service.ts'), 'utf8');
      const calls = [...src.matchAll(/assertHwsServingLevel\(/g)].map((m) => m.index!);
      const definition = src.indexOf('export function assertHwsServingLevel(');
      const resolveStart = src.indexOf('  async resolve(');
      const resolveEnd = src.indexOf('\n  }\n', resolveStart);
      const uses = calls.filter((i) => i !== definition + 'export function '.length);
      expect(uses).toHaveLength(1);
      expect(uses[0]).toBeGreaterThan(resolveStart);
      expect(uses[0]).toBeLessThan(resolveEnd);
    });

    it.each([22, 26])('active, verified, READY at level %i: upgrading, and nothing is cached', async (v) => {
      const s = recordingSetup(v, true);
      expect(await codeOf(s.service.resolve(s.manager, WS, ORG))).toBe('upgrading');
      expect(s.stored).toEqual([]);
      // and again: still decided from Postgres every time (no cached success appeared)
      expect(await codeOf(s.service.resolve(s.manager, WS, ORG))).toBe('upgrading');
      expect(s.queries).toHaveLength(2);
      expect(s.stored).toEqual([]);
    });

    it('active, at the code level: routed and cached', async () => {
      const s = recordingSetup(level, true);
      await expect(s.service.resolve(s.manager, WS, ORG)).resolves.toBe(SCHEMA);
      expect(s.stored).toEqual([{ schemaName: SCHEMA, organisationId: ORG, schemaVersion: 1, moduleVersion: level }]);
    });

    it('a cutover_active that is null or missing counts as active (fail closed)', async () => {
      expect(await codeOf(recordingSetup(level - 1, null).service.resolve(recordingSetup(level - 1, null).manager, WS))).toBe('upgrading');
      expect(await codeOf(recordingSetup(level - 1, undefined).service.resolve(recordingSetup(level - 1, undefined).manager, WS))).toBe('upgrading');
    });

    it('HWS not active: a READY workspace above the module floor but below the level is still routed (behaviour before C-1a)', async () => {
      const s = recordingSetup(level - 1, false);
      await expect(s.service.resolve(s.manager, WS, ORG)).resolves.toBe(SCHEMA);
    });

    it('HWS not active (cutover inactive, HWS off): a value cached below the level is re-read from Postgres and still routed', async () => {
      for (const v of [MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION, level - 1]) {
        const s = recordingSetup(v, false, { schemaName: SCHEMA, organisationId: ORG, schemaVersion: 1, moduleVersion: v });
        await expect(s.service.resolve(s.manager, WS, ORG)).resolves.toBe(SCHEMA);
        expect(s.invalidated).toEqual([WS]);
        expect(s.queries).toHaveLength(1);
      }
    });

    it('a value cached below the level (before activation, or by an older image) is dropped and refused from Postgres once active', async () => {
      const s = recordingSetup(level - 1, true, { schemaName: SCHEMA, organisationId: ORG, schemaVersion: 1, moduleVersion: level - 1 });
      expect(await codeOf(s.service.resolve(s.manager, WS, ORG))).toBe('upgrading');
      expect(s.invalidated).toEqual([WS]);
      expect(s.queries).toHaveLength(1);
    });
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
      const s = setup(LATEST_WORKSPACE_MODULE_VERSION, { schemaName: planted, organisationId: ORG, schemaVersion: 1, moduleVersion: LATEST_WORKSPACE_MODULE_VERSION });
      await expect(s.service.resolve(s.manager, WS, ORG)).resolves.toBe(SCHEMA);
      expect(s.invalidated).toEqual([WS]);
      expect(s.queries).toHaveLength(1);
    });

    it('fails closed with name-mismatch when Postgres does not confirm the name either', async () => {
      const queries: string[] = [];
      const manager = {
        query: async (sql: string) => {
          queries.push(sql);
          return [{ schema_name: OTHER, organisation_id: ORG, status: 'READY', schema_version: 1, module_version: LATEST_WORKSPACE_MODULE_VERSION, cutover_active: false }];
        },
      } as unknown as EntityManager;
      const invalidated: string[] = [];
      const cache = {
        resolveSchema: async () => ({ schemaName: OTHER, organisationId: ORG, schemaVersion: 1, moduleVersion: LATEST_WORKSPACE_MODULE_VERSION }),
        invalidate: async (id: string) => void invalidated.push(id),
      };
      expect(await codeOf(new SchemaResolverService(cache as never).resolve(manager, WS, ORG))).toBe('name-mismatch');
      expect(invalidated).toEqual([WS]);
      expect(queries).toHaveLength(1);
    });
  });
});

describe('#356: serving routing refuses a started cutover (C4: the owner-login copy route is gone)', () => {
  const WS = '33333333-3333-4333-8333-333333333333';
  const SCHEMA = workspaceSchemaName(WS);
  const OWN_MARKER = `upgrade-blocked: ${HWS_CUTOVER_NAME} (HWS_CUTOVER_PENDING)`;
  const OTHER_MARKER = 'upgrade-blocked: 0.7.0_X_1786800000000 (FINGERPRINT_MISMATCH)';

  function setup(row: Record<string, unknown>) {
    const manager = {
      query: async () => [{ schema_name: SCHEMA, organisation_id: ORG, status: 'READY', schema_version: 1, module_version: MIN_COMPATIBLE_WORKSPACE_MODULE_VERSION, migration_error: null, ...row }],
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
  ])('%s: serving resolve() refuses (upgrading)', async (_label, row) => {
    const serving = setup(row);
    expect(await codeOf(serving.service.resolve(serving.manager, WS, ORG))).toBe('upgrading');
  });

  it.each([
    ['no cutover row (not started)', { cutover_state: null, cutover_active: false }, 'resolved'],
    ['no cutover row once the cutover is active', { cutover_state: null, cutover_active: true }, 'upgrading'],
    ['verified (the schema is authoritative)', { cutover_state: 'verified', cutover_active: true }, 'resolved'],
    ['an unknown state', { cutover_state: 'copying', cutover_active: true }, 'upgrading'],
    ['started but blocked by ANOTHER upgrade step', { cutover_state: 'started', migration_error: OTHER_MARKER }, 'upgrading'],
    ['started with an unparseable block marker', { cutover_state: 'started', migration_error: 'upgrade-blocked: broken' }, 'upgrading'],
  ])('%s: serving resolve()', async (_label, row, servingCode) => {
    // Review C-1a: serving also needs the code structure level once the cutover is active, so it is checked at that level.
    // (Part C4 removed the owner-login cutover-copy route, resolveForCutoverCopy, with the hws:backfill command it served.)
    const serving = setup({ ...row, module_version: codeWorkspaceStructureLevel() });
    const got = await codeOf(serving.service.resolve(serving.manager, WS, ORG));
    expect(servingCode === 'resolved' ? got.startsWith('resolved:') : got === servingCode).toBe(true);
  });

  it('serving routing refuses \'started\' whatever the activation flag', () => {
    expect(cutoverStateRefused('started', false)).toBe(true);
    expect(cutoverStateRefused('started', true)).toBe(true);
  });
});

// Recruit §8 (S8-2): resolve() has one registry read, its own plain read. The binder's folded read that also set
// search_path (M5, SQL-5) is gone; the binder sets no search_path at all, and a routing-cache hit sends nothing.
describe('S8-2: resolve() reads the registry with its own plain read (no search_path anywhere)', () => {
  const WS = '44444444-4444-4444-8444-444444444444';
  const SCHEMA = workspaceSchemaName(WS);
  const OTHER = workspaceSchemaName('55555555-5555-4555-8555-555555555555');
  // A module version every check accepts (at or above the floor and the HWS serving level), so a cached value is served.
  const SERVING = Math.max(LATEST_WORKSPACE_MODULE_VERSION, hwsMinServingLevel());
  // The exact text the owner approves (plan-docs/s8names-SQL-DRAFT.md, S8-2 statement 2), plus r.organisation_id (D-3 review
  // LOW-2, SQL-REVIEW §178: the owning organisation is stored with a cached route and compared on every hit).
  const PLAIN_READ = `SELECT r.schema_name, r.status, r.schema_version, r.module_version, r.migration_error,
              (SELECT s.state FROM core.hws_cutover_state s WHERE s.workspace_id = r.workspace_id) AS cutover_state,
       EXISTS (SELECT 1 FROM core.hws_cutover_activation) AS cutover_active, r.organisation_id
         FROM core.workspace_schema_registry r WHERE r.workspace_id = $1`;

  function setup(rows: Array<Record<string, unknown>>, cached?: Record<string, unknown>) {
    const calls: Array<[string, unknown[]]> = [];
    const manager = {
      query: async (sql: string, params: unknown[]) => {
        calls.push([sql, params]);
        return rows;
      },
    } as unknown as EntityManager;
    const cache = {
      resolveSchema: async (_id: string, fetch: () => Promise<unknown>) => cached ?? fetch(),
      invalidate: async () => undefined,
    };
    return { service: new SchemaResolverService(cache as never), manager, calls };
  }
  const ready = (over: Record<string, unknown> = {}) => ({
    schema_name: SCHEMA,
    organisation_id: ORG,
    status: 'READY',
    schema_version: 1,
    module_version: SERVING,
    migration_error: null,
    cutover_state: null,
    cutover_active: false,
    ...over,
  });

  it('cache off or miss: ONE statement, the plain registry read, with the workspace id as its only parameter', async () => {
    const s = setup([ready()]);
    await expect(s.service.resolve(s.manager, WS, ORG)).resolves.toBe(SCHEMA);
    expect(s.calls).toEqual([[PLAIN_READ, [WS]]]);
    expect(s.calls[0]![0]).not.toContain('set_config');
    expect(s.calls[0]![0]).not.toContain('search_path');
  });

  it('resolve() takes no binder read any more (manager, workspace id and, since D-3 LOW-2, the bound organisation)', () => {
    expect(SchemaResolverService.prototype.resolve.length).toBe(3);
  });

  // D-3 review LOW-2: the cache key is the workspace id alone, so the cached organisation is compared with the bound one.
  describe('D-3 review LOW-2: a cached route is tied to its organisation', () => {
    function counting(rows: Array<Record<string, unknown>>, cached?: Record<string, unknown>) {
      const calls: string[] = [];
      const invalidated: string[] = [];
      let cacheReads = 0;
      const manager = { query: async (sql: string) => (calls.push(sql), rows) } as unknown as EntityManager;
      const cache = {
        resolveSchema: async (_id: string, fetch: () => Promise<unknown>) => (cacheReads++, cached ?? fetch()),
        invalidate: async (id: string) => void invalidated.push(id),
      };
      return { service: new SchemaResolverService(cache as never), manager, calls, invalidated, reads: () => cacheReads };
    }
    const B = '77777777-7777-4777-8777-777777777777';

    it('a hit cached for another organisation is refused registry-missing (404), dropped, and sends no statement', async () => {
      const s = counting([ready()], { schemaName: SCHEMA, organisationId: ORG, schemaVersion: 1, moduleVersion: SERVING });
      await expect(s.service.resolve(s.manager, WS, B)).rejects.toMatchObject({ name: 'WorkspaceRoutingError', code: 'registry-missing' });
      expect(s.invalidated).toEqual([WS]);
      expect(s.calls).toHaveLength(0);
    });

    it('the comparison is exact up to letter case (uuid text), never a prefix', async () => {
      const upper = counting([], { schemaName: SCHEMA, organisationId: ORG.toUpperCase(), schemaVersion: 1, moduleVersion: SERVING });
      await expect(upper.service.resolve(upper.manager, WS, ORG)).resolves.toBe(SCHEMA);
      const prefix = counting([ready()], { schemaName: SCHEMA, organisationId: ORG.slice(0, 8), schemaVersion: 1, moduleVersion: SERVING });
      await expect(prefix.service.resolve(prefix.manager, WS, ORG)).rejects.toMatchObject({ code: 'registry-missing' });
    });

    it('a cached value without an organisation (an older image) is dropped and the registry read decides', async () => {
      const s = counting([ready()], { schemaName: SCHEMA, schemaVersion: 1, moduleVersion: SERVING });
      await expect(s.service.resolve(s.manager, WS, ORG)).resolves.toBe(SCHEMA);
      expect(s.invalidated).toEqual([WS]);
      expect(s.calls).toEqual([PLAIN_READ]);
    });

    it('a caller that names no organisation never reads the cache (Postgres only, fail closed)', async () => {
      const s = counting([ready()], { schemaName: SCHEMA, organisationId: ORG, schemaVersion: 1, moduleVersion: SERVING });
      await expect(s.service.resolve(s.manager, WS)).resolves.toBe(SCHEMA);
      await expect(s.service.resolve(s.manager, WS, null)).resolves.toBe(SCHEMA);
      expect(s.reads()).toBe(0);
      expect(s.calls).toEqual([PLAIN_READ, PLAIN_READ]);
    });

    it('every product caller passes its bound organisation (tenant binder, execution context, user deletion)', () => {
      const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');
      const sources = {
        'tenant-context.service.ts': read('tenant-context.service.ts'),
        'workspace-execution-context.ts': read('workspace-execution-context.ts'),
        'user-deletion.service.ts': read('../user-deletion/user-deletion.service.ts'),
      };
      for (const [file, src] of Object.entries(sources)) {
        const calls = [...src.matchAll(/schemaResolver\.resolve\(([^)]*)\)/g)].map((m) => m[1]!);
        expect({ file, calls: calls.length > 0 }).toEqual({ file, calls: true });
        for (const args of calls) expect({ file, args, three: args.split(',').length === 3 }).toEqual({ file, args, three: true });
      }
    });
  });

  it('cache hit: no statement at all', async () => {
    const s = setup([], { schemaName: SCHEMA, organisationId: ORG, schemaVersion: 1, moduleVersion: SERVING });
    await expect(s.service.resolve(s.manager, WS, ORG)).resolves.toBe(SCHEMA);
    expect(s.calls).toHaveLength(0);
  });

  it('a planted cached name is dropped and the plain registry read decides (ST-07)', async () => {
    const s = setup([ready()], { schemaName: `${SCHEMA}, core`, schemaVersion: 1, moduleVersion: SERVING });
    await expect(s.service.resolve(s.manager, WS, ORG)).resolves.toBe(SCHEMA);
    expect(s.calls).toEqual([[PLAIN_READ, [WS]]]);
  });

  // Fail closed: every refusal still throws (the caller's callback never runs and the transaction rolls back). Another
  // tenant's workspace returns no row (FORCE RLS): 'registry-missing', 404.
  it.each([
    ['another tenant (no visible row)', [], 'registry-missing'],
    ['a name mismatch', [ready({ schema_name: OTHER })], 'name-mismatch'],
    ['not READY', [ready({ status: 'PROVISIONING' })], 'not-ready'],
    ['an unsupported schema version', [ready({ schema_version: 99 })], 'unsupported-version'],
    ['an upgrade block', [ready({ migration_error: 'upgrade-blocked: step.x (STRUCTURE_BEHIND)' })], 'upgrading'],
    ['a started cutover', [ready({ cutover_state: 'started' })], 'upgrading'],
    ['a module below the floor', [ready({ module_version: 0 })], 'incompatible-module'],
  ] as const)('refuses %s', async (_label, rows, code) => {
    const s = setup(rows as never);
    const codeOf = async (p: Promise<unknown>) => p.then(() => 'resolved', (e) => (e instanceof WorkspaceRoutingError ? e.code : `other: ${(e as Error).message}`));
    expect(await codeOf(s.service.resolve(s.manager, WS, ORG))).toBe(code);
  });

  it('missing context refuses before any statement', async () => {
    const s = setup([ready()]);
    await expect(s.service.resolve(s.manager, null)).rejects.toThrow(WorkspaceRoutingError);
    expect(s.calls).toHaveLength(0);
  });
});
