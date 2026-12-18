import { DataSource, EntityManager } from 'typeorm';

import { SEARCH_PATH_TRAP_VAR } from './business-tables';
import { SchemaResolverService, WorkspaceRoutingError } from './schema-resolver.service';
import { bindGucsSql, MEMBERSHIP_BIND_SQL, REGISTRY_READ_WITH_SEARCH_PATH_SQL, TenantContextService, TenantSessionRoleError } from './tenant-context.service';
import type { RegistryReadWithSearchPath } from './schema-resolver.service';

/** C2-0: a canonical workspace id; the HWS-on schema below (workspace_deadbeef…) is its registry name, as businessTables requires. */
const WS_ID = 'deadbeef-dead-beef-dead-beefdeadbeef';

// C2-1: these fakes have no QueryRunner, so the schema binding is replaced by a recorder that returns a tagged wrapper; the
// real binding is covered by schema-bound-entity-manager.spec.ts and the C2-1 integration suite.
jest.mock('./schema-bound-entity-manager', () => ({
  bindEntityManagerToSchema: jest.fn(async (manager: object, schema: string) => Object.assign(Object.create(manager), { boundSchema: schema })),
}));

describe('TenantContextService', () => {
  // C2-7: these cases pin the exact statements with the test-only search_path trap OFF. The trap CI job sets
  // CREWFLOW_TEST_SEARCH_PATH_TRAP=true for every suite; with it on, every binder passes '' instead of the schema (pinned in
  // its own case below). `--runInBand` suites share one process.env, so the value found is put back after every test.
  const trapFound = process.env[SEARCH_PATH_TRAP_VAR];
  beforeEach(() => {
    delete process.env[SEARCH_PATH_TRAP_VAR];
  });
  afterEach(() => {
    if (trapFound === undefined) delete process.env[SEARCH_PATH_TRAP_VAR];
    else process.env[SEARCH_PATH_TRAP_VAR] = trapFound;
  });

  // The exact single-round-trip GUC bind. Since e31bf934 it also RESETS the read-only shift-team capability
  // (`rab.team_shift_id` / `rab.team_staff_id`, set only by ShiftTeamService for one query) to '' on every
  // transaction, so a capability can never outlive the call that set it. Both resets are literal '' — never a
  // client-supplied parameter.
  // Owner-login pool safety: the same round trip also returns current_user / session_user (asserted equal). TO-1 (owner
  // 2026-12-17): G-09 layer 2's role reset is the first item of the same statement, transaction-local
  // (set_config('role', NULL, true)), inside a fenced subquery read before current_user / session_user.
  const ITEMS = `set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true), set_config('rab.role', $4, true), set_config('rab.actor_type', $5, true), set_config('rab.team_shift_id', '', true), set_config('rab.team_staff_id', '', true), set_config('rab.admin_scope', '', true), set_config('rab.upgrade_scope', '', true), set_config('jit', 'off', true)`;
  const folded = (items: string) => `SELECT current_user::text AS cu, session_user::text AS su FROM (SELECT set_config('role', NULL, true), ${items} OFFSET 0) AS bind`;
  const BIND_GUCS_SQL = folded(ITEMS);
  // T-1 / ST-01: when the schema is known before the bind (no workspace: 'core') search_path is the
  // sixth set_config of the SAME SELECT, bound as $6 — never a separate statement. ST-02 adds transaction_read_only.
  const BIND_WITH_PATH_SQL = folded(`${ITEMS}, set_config('search_path', $6, true)`);
  const BIND_WITH_PATH_READ_ONLY_SQL = folded(`${ITEMS}, set_config('search_path', $6, true), set_config('transaction_read_only', 'on', true)`);
  const BIND_READ_ONLY_SQL = folded(`${ITEMS}, set_config('transaction_read_only', 'on', true)`);
  // bindMaintenanceSessionGucs's statement (no role reset): byte-identical to the pre-TO-1 text.
  const MAINTENANCE_BIND_SQL = `SELECT ${ITEMS}, current_user::text AS cu, session_user::text AS su`;
  // Used only on a routing-cache hit (M5: otherwise the registry read sets search_path itself).
  const SEARCH_PATH_SQL = `SELECT set_config('search_path', $1, true)`;
  const isBind = (sql: string) => sql.includes(`set_config('rab.organisation_id'`);

  /** The bind answers with the session identity; every other statement with nothing. `actingAs` simulates a SET ROLE. */
  function buildManager(actingAs = 'crewflow_owner') {
    return {
      query: jest.fn(async (sql: string) => (isBind(sql) ? [{ cu: actingAs, su: 'crewflow_owner' }] : undefined)),
    } as unknown as EntityManager;
  }

  function buildDataSource(manager: EntityManager) {
    return {
      transaction: jest.fn(async (fn: (m: EntityManager) => Promise<unknown>) => fn(manager)),
    } as unknown as DataSource;
  }

  /**
   * M5: the binder passes resolve() its own registry read that also sets search_path (REGISTRY_READ_WITH_SEARCH_PATH_SQL).
   * `searchPathBound` true = the resolver reads the registry through it (the routing cache off or missed: the production
   * default); false = a routing-cache hit (not called), so the binder sets search_path separately. `requested` records the
   * search_path value ($2) the binder's read carried; the read itself runs on a recording stand-in, not on `manager`.
   */
  function buildSchemaResolver(resolved?: string | Error, options: { searchPathBound?: boolean } = {}) {
    const requested: string[] = [];
    const schemaOf = () => (typeof resolved === 'string' ? resolved : 'workspace_deadbeefdeadbeefdeadbeefdeadbeef');
    const resolve =
      resolved instanceof Error
        ? jest.fn().mockRejectedValue(resolved)
        : jest.fn(async (_manager: EntityManager, workspaceId: string, folded?: RegistryReadWithSearchPath) => {
            if (folded && (options.searchPathBound ?? true)) {
              const recorder = {
                query: async (sql: string, params: string[]) => {
                  expect([sql, params[0]]).toEqual([REGISTRY_READ_WITH_SEARCH_PATH_SQL, workspaceId]);
                  requested.push(params[1]!);
                  return [];
                },
              } as unknown as EntityManager;
              await folded.read(recorder, workspaceId);
              folded.used = true; // what the real resolver does once its read has run
            }
            return schemaOf();
          });
    return Object.assign({ resolve } as unknown as SchemaResolverService, { requested });
  }

  it('binds organisationId, workspaceId, userId, role and actorType via set_config inside the transaction, in one round trip', async () => {
    const manager = buildManager();
    const dataSource = buildDataSource(manager);
    const service = new TenantContextService(dataSource, buildSchemaResolver());

    await service.runInTenantContext(
      { organisationId: 'org-1', workspaceId: WS_ID, userId: 'user-1', role: 'MANAGER' },
      async () => 'result',
    );

    expect(dataSource.transaction).toHaveBeenCalledTimes(1);
    // TO-1: no separate RESET ROLE; M5: search_path is set by the registry read (the resolver, mocked here).
    expect(manager.query).toHaveBeenNthCalledWith(1, BIND_GUCS_SQL, ['org-1', WS_ID, 'user-1', 'MANAGER', '']);
    expect(manager.query).toHaveBeenCalledTimes(1);
  });

  it('binds an empty string, not the literal "null", for a platform actor with no organisation or workspace', async () => {
    const manager = buildManager();
    const service = new TenantContextService(buildDataSource(manager), buildSchemaResolver());

    await service.runInTenantContext(
      { organisationId: null, workspaceId: null, userId: 'super-1', role: 'SUPER_ADMIN' },
      async () => undefined,
    );

    expect(manager.query).toHaveBeenNthCalledWith(
      1,
      BIND_WITH_PATH_SQL,
      ['', '', 'super-1', 'SUPER_ADMIN', '', 'core'],
    );
  });

  it('binds rab.actor_type = "worker" only when the context explicitly sets actorType — never for a human request', async () => {
    const manager = buildManager();
    const service = new TenantContextService(buildDataSource(manager), buildSchemaResolver());

    await service.runInTenantContext(
      { organisationId: 'org-1', workspaceId: WS_ID, userId: '', role: '', actorType: 'worker' },
      async () => undefined,
    );

    expect(manager.query).toHaveBeenNthCalledWith(1, BIND_GUCS_SQL, ['org-1', WS_ID, '', '', 'worker']);
  });

  it('resets the shift-team roster capability to empty on every bind, with exactly five client-derived parameters', async () => {
    const manager = buildManager();
    const service = new TenantContextService(buildDataSource(manager), buildSchemaResolver());

    // No workspace: the folded shape ($6 = 'core'), the bind with the most parameters.
    await service.runInTenantContext({ organisationId: 'org-1', workspaceId: null, userId: 'user-1', role: 'STAFF' }, async () => undefined);

    const [sql, params] = (manager.query as jest.Mock).mock.calls[0] as [string, unknown[]];
    expect(sql).toContain(`set_config('rab.team_shift_id', '', true)`);
    expect(sql).toContain(`set_config('rab.team_staff_id', '', true)`);
    // T-1: $1-$5 are the five client-derived values; $6 is the server constant 'core' (search_path), nothing beyond it.
    expect(sql).not.toMatch(/\$7/);
    expect(params).toHaveLength(6);
    expect(params.slice(0, 5)).toEqual(['org-1', '', 'user-1', 'STAFF', '']);
    expect(params[5]).toBe('core');
  });

  it('returns the callback result', async () => {
    const service = new TenantContextService(buildDataSource(buildManager()), buildSchemaResolver());

    const result = await service.runInTenantContext(
      { organisationId: 'org-1', workspaceId: null, userId: 'user-1', role: 'STAFF' },
      async (manager) => {
        expect(manager).toBeDefined();
        return 42;
      },
    );

    expect(result).toBe(42);
  });

  // HWS runtime cutover (Part 2/4; Part C4: the only mode): search_path is always set explicitly, transaction-local, in
  // exactly one of two mutually exclusive ways — never a 'workspace, core' fallback chain.
  describe('HWS runtime cutover — search_path binding', () => {
    it('Part C4: there is no switch — the service takes no EnvironmentService and a workspace always routes to its schema', async () => {
      expect(TenantContextService.length).toBeLessThanOrEqual(3); // dataSource, schemaResolver, optional replica
      const manager = buildManager();
      const schemaResolver = buildSchemaResolver();
      await new TenantContextService(buildDataSource(manager), schemaResolver).runInTenantContext(
        { organisationId: 'org-1', workspaceId: WS_ID, userId: 'user-1', role: 'MANAGER' },
        async () => undefined,
      );
      expect(schemaResolver.resolve).toHaveBeenCalledWith(manager, WS_ID, expect.objectContaining({ read: expect.any(Function) }));
      expect((manager.query as jest.Mock).mock.calls.some(([, params]) => Array.isArray(params) && params.includes('core'))).toBe(false);
    });

    it('binds search_path to "core" when ctx.workspaceId is null (a workspace-less actor)', async () => {
      const manager = buildManager();
      const schemaResolver = buildSchemaResolver();
      const service = new TenantContextService(buildDataSource(manager), schemaResolver);

      await service.runInTenantContext({ organisationId: 'org-1', workspaceId: null, userId: 'ceo-1', role: 'CEO' }, async () => undefined);

      expect(schemaResolver.resolve).not.toHaveBeenCalled();
      expect(manager.query).toHaveBeenNthCalledWith(1, BIND_WITH_PATH_SQL, ['org-1', '', 'ceo-1', 'CEO', '', 'core']);
      expect(manager.query).toHaveBeenCalledTimes(1);
    });

    it('resolves the trusted physical schema and binds search_path to exactly that schema when ctx.workspaceId is set', async () => {
      const manager = buildManager();
      const schemaResolver = buildSchemaResolver('workspace_deadbeefdeadbeefdeadbeefdeadbeef');
      const service = new TenantContextService(buildDataSource(manager), schemaResolver);

      await service.runInTenantContext({ organisationId: 'org-1', workspaceId: WS_ID, userId: 'user-1', role: 'MANAGER' }, async () => undefined);

      expect(schemaResolver.resolve).toHaveBeenCalledWith(manager, WS_ID, expect.objectContaining({ read: expect.any(Function) }));
      // The registry is FORCE RLS: the GUCs are bound first (no path); M5: the registry read then sets search_path to
      // exactly the resolved schema's path (no separate statement).
      expect(manager.query).toHaveBeenNthCalledWith(1, BIND_GUCS_SQL, ['org-1', WS_ID, 'user-1', 'MANAGER', '']);
      expect(manager.query).toHaveBeenCalledTimes(1);
      expect(schemaResolver.requested).toEqual(['workspace_deadbeefdeadbeefdeadbeefdeadbeef']);
    });

    it('M5, routing-cache hit: the registry is not read, so search_path is its own statement, after the bind', async () => {
      const manager = buildManager();
      const schemaResolver = buildSchemaResolver('workspace_deadbeefdeadbeefdeadbeefdeadbeef', { searchPathBound: false });
      const service = new TenantContextService(buildDataSource(manager), schemaResolver);

      await service.runInTenantContext({ organisationId: 'org-1', workspaceId: WS_ID, userId: 'user-1', role: 'MANAGER' }, async () => undefined);

      expect(manager.query).toHaveBeenNthCalledWith(1, BIND_GUCS_SQL, ['org-1', WS_ID, 'user-1', 'MANAGER', '']);
      expect(manager.query).toHaveBeenNthCalledWith(2, SEARCH_PATH_SQL, ['workspace_deadbeefdeadbeefdeadbeefdeadbeef']);
      expect(manager.query).toHaveBeenCalledTimes(2);
    });

    it('C2-0 trap (test-only, NODE_ENV=test): search_path is bound to "" in both shapes, while the callback still gets the real schema', async () => {
      process.env[SEARCH_PATH_TRAP_VAR] = 'true';
      const seen: Array<string | undefined> = [];
      const body = async (m: EntityManager) => {
        seen.push((m as EntityManager & { boundSchema?: string }).boundSchema);
      };

      const noWorkspace = buildManager();
      await new TenantContextService(buildDataSource(noWorkspace), buildSchemaResolver()).runInTenantContext(
        { organisationId: 'org-1', workspaceId: null, userId: 'user-1', role: 'MANAGER' },
        body,
      );
      expect(noWorkspace.query).toHaveBeenNthCalledWith(1, BIND_WITH_PATH_SQL, ['org-1', '', 'user-1', 'MANAGER', '', '']);

      // M5, folded into the registry read: the value the binder asks for is '' too.
      const on = buildManager();
      const folded = buildSchemaResolver('workspace_deadbeefdeadbeefdeadbeefdeadbeef');
      await new TenantContextService(buildDataSource(on), folded).runInTenantContext(
        { organisationId: 'org-1', workspaceId: WS_ID, userId: 'user-1', role: 'MANAGER' },
        body,
      );
      expect(folded.requested).toEqual(['']);
      expect(on.query).toHaveBeenCalledTimes(1);

      // Routing-cache hit: the separate statement binds '' as well.
      const hit = buildManager();
      await new TenantContextService(buildDataSource(hit), buildSchemaResolver('workspace_deadbeefdeadbeefdeadbeefdeadbeef', { searchPathBound: false })).runInTenantContext(
        { organisationId: 'org-1', workspaceId: WS_ID, userId: 'user-1', role: 'MANAGER' },
        body,
      );
      expect(hit.query).toHaveBeenNthCalledWith(2, SEARCH_PATH_SQL, ['']);
      expect(seen).toEqual(['core', 'workspace_deadbeefdeadbeefdeadbeefdeadbeef', 'workspace_deadbeefdeadbeefdeadbeefdeadbeef']);
    });

    it('fails closed: a workspace that is not READY (or otherwise unroutable) rejects before any business callback runs, and search_path is never set', async () => {
      const manager = buildManager();
      const routingError = new WorkspaceRoutingError('not-ready');
      const schemaResolver = buildSchemaResolver(routingError);
      const service = new TenantContextService(buildDataSource(manager), schemaResolver);
      const callback = jest.fn();

      await expect(
        service.runInTenantContext({ organisationId: 'org-1', workspaceId: WS_ID, userId: 'user-1', role: 'MANAGER' }, callback),
      ).rejects.toThrow(WorkspaceRoutingError);

      expect(callback).not.toHaveBeenCalled();
      // Only the GUC bind happened — no separate search_path set_config ran because the resolver rejected first.
      expect(manager.query).toHaveBeenCalledTimes(1);
    });
  });

  // Owner-login pool safety (M0 §6.4 control 3, G-09): a session-level SET ROLE left on a pooled connection by an earlier
  // request must never reach this tenant transaction. Real-PostgreSQL proof: pool-session-role-reset.integration.spec.ts.
  describe('pool safety — the role reset and current_user = session_user', () => {
    it('TO-1: the first statement of every tenant transaction resets the role (transaction-local) before current_user is read', async () => {
      const manager = buildManager();
      const service = new TenantContextService(buildDataSource(manager), buildSchemaResolver());
      await service.runInTenantContext({ organisationId: 'org-1', workspaceId: null, userId: 'u', role: 'MANAGER' }, async () => undefined);
      const [first] = (manager.query as jest.Mock).mock.calls[0] as [string];
      expect(first).toBe(BIND_WITH_PATH_SQL);
      // The reset is the subquery's first item, transaction-local, and the identity is read by the OUTER query.
      expect(first).toMatch(/^SELECT current_user::text AS cu, session_user::text AS su FROM \(SELECT set_config\('role', NULL, true\), /);
      expect(first).toMatch(/ OFFSET 0\) AS bind$/);
      expect(first).not.toContain(`set_config('role', NULL, false)`);
      expect((manager.query as jest.Mock).mock.calls.some(([sql]) => sql === 'RESET ROLE')).toBe(false);
    });

    it('fails closed (no callback) when the session still acts as another role after the reset', async () => {
      const manager = buildManager('rab_secure_owner');
      const service = new TenantContextService(buildDataSource(manager), buildSchemaResolver());
      const callback = jest.fn();
      await expect(service.runInTenantContext({ organisationId: 'org-1', workspaceId: null, userId: 'u', role: 'MANAGER' }, callback)).rejects.toThrow(
        TenantSessionRoleError,
      );
      expect(callback).not.toHaveBeenCalled();
    });

    it('applies the same reset and check to bindCoreIdentityGucs', async () => {
      const manager = buildManager('crewflow');
      const service = new TenantContextService(buildDataSource(manager), buildSchemaResolver());
      await expect(service.bindCoreIdentityGucs(manager, { organisationId: 'org-1', workspaceId: null, userId: 'u', role: 'MANAGER' })).rejects.toThrow(
        TenantSessionRoleError,
      );
      expect((manager.query as jest.Mock).mock.calls[0]).toEqual([BIND_GUCS_SQL, ['org-1', '', 'u', 'MANAGER', '']]);
    });
  });

  // Section 1 of the runtime cutover: the canonical fail-closed boundary for workspace-business (the 15 physical
  // tables). Distinct from runInTenantContext precisely in that case 3 (no workspace → 'core') does not exist here.
  describe('runInWorkspaceContext — the workspace-business boundary', () => {
    it('fails closed with a missing-context WorkspaceRoutingError when ctx.workspaceId is null', async () => {
      const manager = buildManager();
      const dataSource = buildDataSource(manager);
      const schemaResolver = buildSchemaResolver();
      const service = new TenantContextService(dataSource, schemaResolver);
      const callback = jest.fn();

      await expect(
        service.runInWorkspaceContext({ organisationId: 'org-1', workspaceId: null, userId: 'ceo-1', role: 'CEO' }, callback),
      ).rejects.toThrow(WorkspaceRoutingError);

      expect(callback).not.toHaveBeenCalled();
      // The transaction itself is never opened: the check runs before dataSource.transaction is called, so no
      // connection is taken from the pool for a request this boundary is going to refuse anyway.
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(schemaResolver.resolve).not.toHaveBeenCalled();
    });

    it('resolves and binds the physical workspace schema, and hands it to the callback (never core)', async () => {
      const manager = buildManager();
      const schemaResolver = buildSchemaResolver('workspace_deadbeefdeadbeefdeadbeefdeadbeef');
      const service = new TenantContextService(buildDataSource(manager), schemaResolver);

      const result = await service.runInWorkspaceContext(
        { organisationId: 'org-1', workspaceId: WS_ID, userId: 'user-1', role: 'MANAGER' },
        async (_manager, schema) => schema,
      );

      expect(schemaResolver.resolve).toHaveBeenCalledWith(manager, WS_ID, expect.objectContaining({ read: expect.any(Function) }));
      expect(manager.query).toHaveBeenNthCalledWith(1, BIND_GUCS_SQL, ['org-1', WS_ID, 'user-1', 'MANAGER', '']);
      expect(manager.query).toHaveBeenCalledTimes(1);
      expect(schemaResolver.requested).toEqual(['workspace_deadbeefdeadbeefdeadbeefdeadbeef']);
      expect(result).toBe('workspace_deadbeefdeadbeefdeadbeefdeadbeef');
    });

    it('fails closed on a not-READY workspace without ever invoking the callback', async () => {
      const manager = buildManager();
      const schemaResolver = buildSchemaResolver(new WorkspaceRoutingError('not-ready'));
      const service = new TenantContextService(buildDataSource(manager), schemaResolver);
      const callback = jest.fn();

      await expect(
        service.runInWorkspaceContext({ organisationId: 'org-1', workspaceId: WS_ID, userId: 'user-1', role: 'MANAGER' }, callback),
      ).rejects.toThrow(WorkspaceRoutingError);

      expect(callback).not.toHaveBeenCalled();
    });
  });
  // T-1 (ST-01 / ST-02): the exact statement sequence of every tenant-transaction shape. Layer 1 (2026-12-17): G-09 layer 2's
  // role reset is folded into the bind, transaction-local (TO-1); the current_user = session_user check and Admin Inspect's
  // own first-statement READ ONLY stay; M5: the registry read sets search_path (a separate statement only on a routing-cache
  // hit). The pool-checkout RESET ROLE (layer 1) is not issued through the manager, so it does not appear here: it is
  // covered by owner-login-guards.integration.spec.ts.
  describe('T-1: exact statement sequence', () => {
    const CTX = { organisationId: 'org-1', workspaceId: WS_ID, userId: 'user-1', role: 'MANAGER' };
    const NO_WS = { ...CTX, workspaceId: null };
    const WS_SCHEMA = 'workspace_deadbeefdeadbeefdeadbeefdeadbeef';
    const calls = (manager: EntityManager) => (manager.query as jest.Mock).mock.calls as Array<[string, unknown[]?]>;

    it('no workspace: ONE SELECT (role reset, identity, search_path = core); no second set_config, no READ ONLY', async () => {
      const manager = buildManager();
      const service = new TenantContextService(buildDataSource(manager), buildSchemaResolver());
      await service.runInTenantContext(NO_WS, async () => undefined);
      expect(calls(manager)).toEqual([[BIND_WITH_PATH_SQL, ['org-1', '', 'user-1', 'MANAGER', '', 'core']]]);
    });

    it('with a workspace: the bind (no path), then the registry read that also sets search_path (M5)', async () => {
      const manager = buildManager();
      const order: string[] = [];
      (manager.query as jest.Mock).mockImplementation(async (sql: string) => {
        order.push(sql);
        return isBind(sql) ? [{ cu: 'crewflow_owner', su: 'crewflow_owner' }] : undefined;
      });
      const schemaResolver = {
        resolve: jest.fn(async (m: EntityManager, ws: string, folded: RegistryReadWithSearchPath) => {
          await folded.read(m, ws); // the real resolver reads the registry through the binder's statement, on this manager
          folded.used = true;
          return WS_SCHEMA;
        }),
      } as unknown as SchemaResolverService;
      const service = new TenantContextService(buildDataSource(manager), schemaResolver);
      await service.runInTenantContext(CTX, async () => undefined);
      expect(order).toEqual([BIND_GUCS_SQL, REGISTRY_READ_WITH_SEARCH_PATH_SQL]);
      expect(calls(manager)[1]).toEqual([REGISTRY_READ_WITH_SEARCH_PATH_SQL, [WS_ID, WS_SCHEMA]]);
    });

    it('readOnly (no workspace): transaction_read_only is in the SAME SELECT as the identity GUCs and the path', async () => {
      const manager = buildManager();
      const service = new TenantContextService(buildDataSource(manager), buildSchemaResolver());
      await service.runInTenantContext(NO_WS, async () => undefined, { readOnly: true });
      expect(calls(manager)).toEqual([[BIND_WITH_PATH_READ_ONLY_SQL, ['org-1', '', 'user-1', 'MANAGER', '', 'core']]]);
    });

    it('readOnly (with a workspace): read-only in the bind, BEFORE the registry lookup; search_path from the registry read', async () => {
      for (const run of ['tenant', 'workspace'] as const) {
        const manager = buildManager();
        const resolver = buildSchemaResolver(WS_SCHEMA);
        const service = new TenantContextService(buildDataSource(manager), resolver);
        if (run === 'tenant') await service.runInTenantContext(CTX, async () => undefined, { readOnly: true });
        else await service.runInWorkspaceContext(CTX, async () => undefined, { readOnly: true });
        expect(calls(manager)).toEqual([[BIND_READ_ONLY_SQL, ['org-1', WS_ID, 'user-1', 'MANAGER', '']]]);
        expect(resolver.requested).toEqual([WS_SCHEMA]);
      }
    });

    it('Admin Inspect (CF-02) is unchanged: its own SET TRANSACTION READ ONLY stays the first statement', async () => {
      const manager = buildManager();
      const service = new TenantContextService(buildDataSource(manager), buildSchemaResolver(WS_SCHEMA, { searchPathBound: false }));
      await service.runInTenantContext({ ...CTX, inspectedBy: 'admin-1' } as never, async () => undefined);
      expect(calls(manager)).toEqual([
        ['SET TRANSACTION READ ONLY'],
        [BIND_GUCS_SQL, ['org-1', WS_ID, 'user-1', 'MANAGER', '']],
        [SEARCH_PATH_SQL, [WS_SCHEMA]],
      ]);
    });

    it('bindCoreIdentityGucs still binds no search_path and no read-only flag', async () => {
      const manager = buildManager();
      const service = new TenantContextService(buildDataSource(manager), buildSchemaResolver());
      await service.bindCoreIdentityGucs(manager, { organisationId: 'org-1', workspaceId: null, userId: 'u', role: 'MANAGER' });
      expect(calls(manager)).toEqual([[BIND_GUCS_SQL, ['org-1', '', 'u', 'MANAGER', '']]]);
    });

    it('bindGucsSql: GUC names and the read-only literal are constants; only $1-$6 carry values', () => {
      expect(bindGucsSql({ resetRole: true })).toBe(BIND_GUCS_SQL);
      expect(bindGucsSql({ searchPath: 'core', resetRole: true })).toBe(BIND_WITH_PATH_SQL);
      expect(bindGucsSql({ searchPath: 'core', readOnly: true, resetRole: true })).toBe(BIND_WITH_PATH_READ_ONLY_SQL);
      expect(bindGucsSql({ readOnly: true, resetRole: true })).toBe(BIND_READ_ONLY_SQL);
      // bindMaintenanceSessionGucs's statement (no role reset) is unchanged, byte for byte.
      expect(bindGucsSql()).toBe(MAINTENANCE_BIND_SQL);
      expect(bindGucsSql()).not.toContain(`set_config('role'`);
      // The search_path VALUE never reaches the statement text, whatever it is.
      expect(bindGucsSql({ searchPath: "x', true); DROP SCHEMA core; --", resetRole: true })).toBe(BIND_WITH_PATH_SQL);
      for (const sql of [BIND_GUCS_SQL, BIND_WITH_PATH_SQL, BIND_WITH_PATH_READ_ONLY_SQL, BIND_READ_ONLY_SQL, MAINTENANCE_BIND_SQL, MEMBERSHIP_BIND_SQL]) {
        expect(sql).not.toMatch(/set_config\([^)]*,\s*false\)/); // nothing session-scoped (TO-1: the role reset included)
      }
    });

    it('M2: resolveMembershipAndBindCoreIdentity is ONE statement (membership, role reset, identity bind); the claim is a filter only', async () => {
      expect(MEMBERSHIP_BIND_SQL).toBe(
        `SELECT b.user_id, b.organisation_id, b.workspace_id, current_user::text AS cu, session_user::text AS su FROM (SELECT m.user_id, m.organisation_id, m.workspace_id, set_config('role', NULL, true), set_config('rab.organisation_id', m.organisation_id::text, true), set_config('rab.workspace_id', COALESCE(m.workspace_id::text, ''), true), set_config('rab.user_id', m.user_id::text, true), set_config('rab.role', '', true), set_config('rab.actor_type', '', true), set_config('rab.team_shift_id', '', true), set_config('rab.team_staff_id', '', true), set_config('rab.admin_scope', '', true), set_config('rab.upgrade_scope', '', true), set_config('jit', 'off', true) FROM core.resolve_membership_for_session($1) AS m WHERE m.user_id::text = $2 AND m.organisation_id::text = $3 OFFSET 0) AS b`,
      );
      const row = { user_id: 'u-1', organisation_id: 'o-1', workspace_id: null, cu: 'crewflow_app', su: 'crewflow_app' };
      const manager = { query: jest.fn(async () => [row]) } as unknown as EntityManager;
      const service = new TenantContextService(buildDataSource(manager), buildSchemaResolver());
      await expect(service.resolveMembershipAndBindCoreIdentity(manager, 'sid-1', { userId: 'u-1', organisationId: 'o-1' })).resolves.toEqual({
        userId: 'u-1',
        organisationId: 'o-1',
        workspaceId: null,
      });
      expect((manager.query as jest.Mock).mock.calls).toEqual([[MEMBERSHIP_BIND_SQL, ['sid-1', 'u-1', 'o-1']]]);
    });

    it('M2: no row (unknown session, or a membership the claim does not name) is null; a role still set fails closed', async () => {
      const empty = { query: jest.fn(async () => []) } as unknown as EntityManager;
      const service = new TenantContextService(buildDataSource(empty), buildSchemaResolver());
      await expect(service.resolveMembershipAndBindCoreIdentity(empty, 'sid-1', { userId: 'u-1', organisationId: 'o-1' })).resolves.toBeNull();

      const poisoned = {
        query: jest.fn(async () => [{ user_id: 'u-1', organisation_id: 'o-1', workspace_id: null, cu: 'rab_secure_owner', su: 'crewflow_owner' }]),
      } as unknown as EntityManager;
      await expect(service.resolveMembershipAndBindCoreIdentity(poisoned, 'sid-1', { userId: 'u-1', organisationId: 'o-1' })).rejects.toThrow(
        TenantSessionRoleError,
      );

      // Belt and braces: a row that does not match the claim (the WHERE clause already drops it) is never returned.
      const other = { query: jest.fn(async () => [{ user_id: 'u-2', organisation_id: 'o-1', workspace_id: null, cu: 'x', su: 'x' }]) } as unknown as EntityManager;
      await expect(service.resolveMembershipAndBindCoreIdentity(other, 'sid-1', { userId: 'u-1', organisationId: 'o-1' })).resolves.toBeNull();
    });

    it('injection payloads as role / organisationId / userId stay bound parameters; search_path stays the constant', async () => {
      const payloads = ["MANAGER'; SET ROLE rab_secure_owner; --", "x', false); SELECT set_config('search_path', 'public', false); --", 'core, public', '$6'];
      for (const payload of payloads) {
        const manager = buildManager();
        const service = new TenantContextService(buildDataSource(manager), buildSchemaResolver());
        await service.runInTenantContext({ organisationId: payload, workspaceId: null, userId: payload, role: payload }, async () => undefined);
        expect(calls(manager)[0]).toEqual([BIND_WITH_PATH_SQL, [payload, '', payload, payload, '', 'core']]);
      }
    });
  });

  // T-1 framing-count guard: a counting fake DataSource counts TypeORM's own START TRANSACTION / COMMIT as statements, so
  // the whole TypeORM-issued framing of one tenant transaction is visible. Layer 1 (2026-12-17): a transaction must stay at 3
  // (START, the one binding SELECT with the transaction-local role reset, COMMIT), with or without a workspace (M5: the
  // registry read, inside the mocked resolver here, sets search_path); a routing-cache hit adds the separate search_path. A
  // regression that adds a round trip fails here. (The pool-checkout RESET ROLE is outside TypeORM; pg_stat_statements is
  // the ground truth.)
  describe('T-1: framing-count guard', () => {
    function countingDataSource(manager: EntityManager) {
      const framing: string[] = [];
      let inCallback = false;
      (manager.query as jest.Mock).mockImplementation(async (sql: string) => {
        if (!inCallback) framing.push(sql);
        return isBind(sql) ? [{ cu: 'crewflow_owner', su: 'crewflow_owner' }] : undefined;
      });
      const dataSource = {
        transaction: jest.fn(async (fn: (m: EntityManager) => Promise<unknown>) => {
          framing.push('START TRANSACTION');
          const out = await fn(manager);
          framing.push('COMMIT');
          return out;
        }),
      } as unknown as DataSource;
      const enter = async () => {
        inCallback = true;
      };
      const leave = () => {
        inCallback = false;
      };
      return { dataSource, framing, enter, leave };
    }
    const CTX = { organisationId: 'org-1', workspaceId: WS_ID, userId: 'user-1', role: 'MANAGER' };

    it.each([
      ['API runInTenantContext, no workspace', undefined],
      ['Worker scan (readOnly), no workspace', { readOnly: true }],
    ] as const)('%s: at most 3 framing statements', async (_label, options) => {
      const manager = buildManager();
      const c = countingDataSource(manager);
      const service = new TenantContextService(c.dataSource, buildSchemaResolver());
      const body = async (m: EntityManager) => {
        await c.enter();
        await m.query('SELECT 1 /* business */');
        c.leave();
      };
      await service.runInTenantContext({ ...CTX, workspaceId: null }, body, options);
      expect(c.framing).toHaveLength(3);
      expect(c.framing[0]).toBe('START TRANSACTION');
      expect(c.framing[1]).toMatch(/^SELECT current_user::text AS cu, session_user::text AS su FROM \(SELECT set_config\('role', NULL, true\), set_config\('rab.organisation_id'.*set_config\('search_path', \$6, true\)/);
      expect(c.framing[2]).toBe('COMMIT');
      expect(c.framing).not.toContain('RESET ROLE');
      expect(c.framing).not.toContain('SET TRANSACTION READ ONLY');
      expect(c.framing).not.toContain(SEARCH_PATH_SQL);
    });

    it('Admin Inspect: 4 with a workspace (its own first-statement READ ONLY is kept on purpose)', async () => {
      const manager = buildManager();
      const c = countingDataSource(manager);
      const service = new TenantContextService(c.dataSource, buildSchemaResolver());
      await service.runInTenantContext({ ...CTX, inspectedBy: 'admin-1' } as never, async () => undefined);
      expect(c.framing).toEqual(['START TRANSACTION', 'SET TRANSACTION READ ONLY', BIND_GUCS_SQL, 'COMMIT']);
    });

    it.each([
      ['API runInTenantContext', 'tenant', undefined, BIND_GUCS_SQL],
      ['API runInWorkspaceContext', 'workspace', undefined, BIND_GUCS_SQL],
      ['Worker scan (readOnly)', 'tenant', { readOnly: true }, BIND_READ_ONLY_SQL],
      ['Worker scan (readOnly) via runInWorkspaceContext', 'workspace', { readOnly: true }, BIND_READ_ONLY_SQL],
    ] as const)('%s with a workspace: 3 (M5: search_path rides on the registry read); 4 on a routing-cache hit', async (_label, entry, options, bind) => {
      for (const searchPathBound of [true, false]) {
        const manager = buildManager();
        const c = countingDataSource(manager);
        const service = new TenantContextService(c.dataSource, buildSchemaResolver(undefined, { searchPathBound }));
        if (entry === 'tenant') await service.runInTenantContext(CTX, async () => undefined, options);
        else await service.runInWorkspaceContext(CTX, async () => undefined, options);
        expect(c.framing).toEqual(searchPathBound ? ['START TRANSACTION', bind, 'COMMIT'] : ['START TRANSACTION', bind, SEARCH_PATH_SQL, 'COMMIT']);
        expect(c.framing).not.toContain('SET TRANSACTION READ ONLY');
        expect(c.framing).not.toContain('RESET ROLE');
      }
    });
  });

  describe('C2-1: the callback receives the manager schema-bound to the search_path just bound', () => {
    const CTX = { organisationId: 'org-1', workspaceId: WS_ID, userId: 'user-1', role: 'MANAGER' };
    const WS = 'workspace_deadbeefdeadbeefdeadbeefdeadbeef';

    it.each([
      ['runInTenantContext, no workspace', 'tenant', { ...CTX, workspaceId: null }, 'core'],
      ['runInTenantContext, workspace', 'tenant', CTX, WS],
      ['runInWorkspaceContext', 'workspace', CTX, WS],
    ] as const)('%s', async (_label, entry, ctx, expected) => {
      const manager = buildManager();
      const resolver = buildSchemaResolver();
      const service = new TenantContextService(buildDataSource(manager), resolver);
      let received: (EntityManager & { boundSchema?: string }) | undefined;
      const body = async (m: EntityManager) => {
        received = m;
      };
      if (entry === 'tenant') await service.runInTenantContext(ctx, body);
      else await service.runInWorkspaceContext(ctx, body);
      expect(received).not.toBe(manager);
      expect(received?.boundSchema).toBe(expected);
      // The entity schema and search_path are the same value: the folded $6, or (M5) the value the registry read set.
      const calls = (manager.query as jest.Mock).mock.calls as Array<[string, unknown[]?]>;
      const searchPath = calls.find(([sql]) => sql.includes("set_config('search_path', $6"))?.[1]?.[5] ?? resolver.requested[0];
      expect(searchPath).toBe(expected);
    });

    it('a failed schema binding fails the transaction closed: the callback never runs', async () => {
      const { bindEntityManagerToSchema } = jest.requireMock('./schema-bound-entity-manager') as { bindEntityManagerToSchema: jest.Mock };
      bindEntityManagerToSchema.mockRejectedValueOnce(new Error('bind refused'));
      const service = new TenantContextService(buildDataSource(buildManager()), buildSchemaResolver());
      const body = jest.fn();
      await expect(service.runInWorkspaceContext(CTX, body)).rejects.toThrow('bind refused');
      expect(body).not.toHaveBeenCalled();
    });
  });
});
