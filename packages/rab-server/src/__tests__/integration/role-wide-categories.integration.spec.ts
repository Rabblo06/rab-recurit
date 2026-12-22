import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { ManagerType, PermissionFlag, ROLE_WIDE_CATEGORY } from '@rab/shared';
import { Client } from 'pg';
import { DataSource, EntityManager, QueryRunner } from 'typeorm';

import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { RoleWideCategories1786724250000 } from '../../database/typeorm/core/migrations/1786724250000-RoleWideCategories';
import { ROLE_WIDE_CATALOGUE_FINGERPRINT_SQL, ROLE_WIDE_EXPECTED_CATEGORISED, ROLE_WIDE_STATE_SQL } from '../../database/typeorm/core/role-wide-categories-sql';
import { AuthContextCacheService } from '../../engine/core-modules/auth/services/auth-context-cache.service';
import { AuthSecuritySnapshotService } from '../../engine/core-modules/auth/services/auth-security-snapshot.service';
import { SecurityVersionService } from '../../engine/core-modules/auth/services/security-version.service';
import { PermissionsService } from '../../engine/core-modules/permissions/permissions.service';
import type { AuthContext } from '../../engine/core-modules/tenant/auth-context.interface';
import { FLAG_CEO_APPLY_SQL, FLAG_CEO_ROLE_WIDE_CATEGORIES } from '../../engine/core-modules/upgrade/upgrade-commands/0-8/flag-ceo-role-wide-categories';
import type { OrganisationStepResult } from '../../engine/core-modules/upgrade/upgrade-commands/organisation-upgrade-command';
import { heldBackOrganisations, OrganisationPassOptions, runOrganisationStep } from '../../engine/core-modules/upgrade/organisation-command-runner';
import { PUBLISHED_VERSION_STEPS } from '../../engine/core-modules/upgrade/upgrade-commands/published-steps';
import { UPGRADE_COMMANDS, WORKSPACE_UPGRADE_COMMANDS } from '../../engine/core-modules/upgrade/upgrade-commands/registry';
import { upgradeSessionOf, UpgradeSession } from '../../engine/core-modules/upgrade/upgrade-migration.service';
import type { Query } from '../../engine/core-modules/upgrade/upgrade-migration.service';
import { commandStepName } from '../../engine/core-modules/upgrade/upgrade-sequence';
import { readAppVersion } from '../../engine/core-modules/upgrade/upgrade-version';
import { AiAccessService } from '../../modules/ai/services/ai-access.service';
import { ROLE_DEFS } from '../../modules/manager/services/manager.service';
import { seedWorkspace, SeededWorkspace } from './helpers/workspace-fixtures';

/**
 * §76a (owner-approved revision-2 SQL), RoleWideCategories1786724250000 + the 0.8.0 upgrade command
 * FlagCeoRoleWideCategories, against real PostgreSQL in the layout this run was given (the owner-login layout, where the
 * runtime login is crewflow_owner, or the separated layout, where it is crewflow_app). Denial first:
 *
 *   condition (a): the runtime login can EXECUTE core.effective_permission_keys; it is refused (42501) by
 *                  role_wide_categories_guard; the upgrade command's per-organisation body passes on the migration login of
 *                  this layout inside the organisation runner's transaction shape (SET ROLE crewflow, organisation bound);
 *   T1-T17 of the design note (§7), at the database and service layers (R1 effectivePermissionsTx, R2 the memoised set,
 *   R3 userHasPermissionTx / assertPermissionTx, R4 the request security snapshot, the SC-03 cache key, the AI fingerprint).
 *   The HTTP-level D101/F1 404s (T8) are the existing route suites, which now run with flagged CEOs (the guard trigger fills
 *   every new CEO role); T8 here proves the database half (manager.manage can never be role-wide).
 */
jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';
const PROBE = 'ai.zz_probe';
const SETTINGS_PROBE = 'settings.zz_probe';

type Row = Record<string, unknown>;

describeIfDb('role-wide CEO permission categories (§76a, integration)', () => {
  const db = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  /** The login the upgrade runner uses in this layout: the owner login when it can SET ROLE crewflow, else the admin login. */
  let migrator: Client;
  let runtimeLogin: string;
  let migratorLogin: string;
  let crewflowLogin: Client | undefined;
  let perm: Map<string, string>;

  interface OrganisationFixture {
    ws: SeededWorkspace;
    org: string;
    roles: Record<string, string>;
    users: Record<string, string>;
  }
  let A: OrganisationFixture;
  let B: OrganisationFixture;

  const q = (c: Client) => (async (sql: string, params?: unknown[]) => (await c.query(sql, params as unknown[])).rows) as Query;
  const fakeManager = (c: Client) => ({ query: async (sql: string, params?: unknown[]) => (await c.query(sql, params as unknown[])).rows, queryRunner: undefined }) as unknown as EntityManager;
  const sqlstate = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string; constraint?: string }) => `${e.code ?? 'error'}${e.constraint ? `:${e.constraint}` : ''}`);

  /** 'guard' when role_wide_categories_guard itself refused (42501 with its message), else the SQLSTATE / 'ok'. */
  const guardRefusal = (p: Promise<unknown>) =>
    p.then(
      () => 'ok',
      (e: { code?: string; message?: string }) => (e.code === '42501' && /role_wide_categories can only change in a migration or upgrade command/.test(e.message ?? '') ? 'guard' : `${e.code}:${e.message}`),
    );
  /** A transaction on `c` that is always rolled back. */
  const rolledBack = async <T>(c: Client, fn: () => Promise<T>): Promise<T> => {
    await c.query('BEGIN');
    try {
      return await fn();
    } finally {
      await c.query('ROLLBACK');
    }
  };
  const bind = (c: Client, org: string, ws: string | null, user: string) =>
    c.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true)`, [org, ws ?? '', user]);
  /** One savepoint per refused statement, inside an open transaction. */
  const attempt = async (c: Client, sql: string, params: unknown[] = []) => {
    await c.query('SAVEPOINT a');
    const out = await sqlstate(c.query(sql, params));
    await c.query(out === 'ok' ? 'RELEASE SAVEPOINT a' : 'ROLLBACK TO SAVEPOINT a');
    return out;
  };

  /** The effective set read by the runtime login, tenant bound as the request would bind it. */
  const keysOf = (org: string, ws: string | null, user: string) =>
    rolledBack(app, async () => {
      await bind(app, org, ws, user);
      const { rows } = await app.query(`SELECT coalesce(array_agg(k ORDER BY k), '{}') AS keys FROM core.effective_permission_keys($1) AS k`, [user]);
      return rows[0].keys as string[];
    });

  const ctxOf = (org: string, ws: string | null, user: string): AuthContext => ({ organisationId: org, workspaceId: ws, userId: user, role: '' });
  const permissions = new PermissionsService({} as never);
  const snapshot = new AuthSecuritySnapshotService(undefined as never, undefined as never, undefined as never, undefined as never, undefined as never);

  /** R1-R4 and the layer-2 assert for one key, all as the runtime login under the identity's own tenant binding. */
  const everyLayer = (org: string, ws: string | null, user: string, key: string) =>
    rolledBack(app, async () => {
      await bind(app, org, ws, user);
      const m = fakeManager(app);
      const ctx = ctxOf(org, ws, user);
      const r1 = (await permissions.effectivePermissionsTx(m, ctx)).has(key);
      const r2 = ((await (permissions as unknown as { loadEffectivePermissionsTx: (m: EntityManager, c: AuthContext) => Promise<{ keys: Set<string> }> }).loadEffectivePermissionsTx(m, ctx)).keys).has(key);
      const r3 = await permissions.userHasPermissionTx(m, ctx, key as never);
      const assert = await permissions.assertPermissionTx(m, ctx, key as never).then(
        () => 'allowed',
        (e: unknown) => (e instanceof ForbiddenException ? 'forbidden' : `error:${String(e)}`),
      );
      // R4: the auth snapshot's security statement (layer 1 M3: it also reads the session-liveness flags, for a session id;
      // a never-issued one here, which only makes those flags false; effective_permissions does not depend on it).
      const row = (await (
        snapshot as unknown as {
          loadSecurityAndLivenessRow: (m: EntityManager, u: string, o: string, sid: string, hash: string | null) => Promise<{ effective_permissions: string[] | null }>;
        }
      ).loadSecurityAndLivenessRow(m, user, org, '00000000-0000-4000-8000-000000000000', null)) as { effective_permissions: string[] | null };
      const r4 = (row.effective_permissions ?? []).includes(key);
      return { r1, r2, r3, r4, assert };
    });
  const HELD = { r1: true, r2: true, r3: true, r4: true, assert: 'allowed' };
  const NOT_HELD = { r1: false, r2: false, r3: false, r4: false, assert: 'forbidden' };

  async function addRole(org: string, key: string, opts: { ws?: string | null; system?: boolean; agents?: boolean; categories?: string[] } = {}): Promise<string> {
    const { rows } = await admin.query(
      `INSERT INTO core.role (organisation_id, workspace_id, key, name, is_system, assignable_to_agents, assignable_to_members, role_wide_categories)
       VALUES ($1, $2, $3, $3, $4, $5, $6, $7::text[]) RETURNING id`,
      [org, opts.ws ?? null, key, opts.system ?? true, opts.agents ?? false, !(opts.agents ?? false), opts.categories ?? []],
    );
    return rows[0].id as string;
  }
  async function grant(org: string, roleId: string, keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      await admin.query(`INSERT INTO core.role_permission (role_id, permission_id, organisation_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [roleId, perm.get(key), org]);
    }
  }
  async function addUser(org: string, label: string): Promise<string> {
    const { rows } = await admin.query(
      `INSERT INTO core."user" (organisation_id, email, first_name, last_name, status) VALUES ($1, $2, 'Rw', 'Test', 'active') RETURNING id`,
      [org, `${label}-${SFX}-${Math.random().toString(36).slice(2, 8)}@rolewide.invalid`],
    );
    return rows[0].id as string;
  }
  const assign = (org: string, user: string, role: string) => admin.query(`INSERT INTO core.user_role (user_id, role_id, organisation_id) VALUES ($1, $2, $3)`, [user, role, org]);
  const override = (org: string, user: string, key: string, effect: 'grant' | 'revoke') =>
    admin.query(
      `INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, permission_id) DO UPDATE SET effect = EXCLUDED.effect`,
      [user, perm.get(key), org, effect],
    );
  const clearOverrides = (user: string) => admin.query(`DELETE FROM core.user_permission_override WHERE user_id = $1`, [user]);

  /** A categorised catalogue key, committed for the duration of fn (a later migration's INSERT ... role_wide_category). */
  async function withProbe<T>(key: string, category: 'ai' | 'settings', fn: (id: string) => Promise<T>): Promise<T> {
    const { rows } = await admin.query(`INSERT INTO core.permission (key, resource, action, role_wide_category) VALUES ($1, $2, 'zz_probe', $2) RETURNING id`, [key, category]);
    const id = rows[0].id as string;
    perm.set(key, id);
    try {
      return await fn(id);
    } finally {
      await admin.query(`DELETE FROM core.user_permission_override WHERE permission_id = $1`, [id]);
      await admin.query(`DELETE FROM core.role_permission WHERE permission_id = $1`, [id]);
      await admin.query(`DELETE FROM core.permission WHERE id = $1`, [id]);
      perm.delete(key);
    }
  }

  /** As the migration identity (SET LOCAL role crewflow), tenant bound, inside an open transaction on `admin`. */
  const asCrewflow = async (org: string, ws: string | null = null) => {
    await admin.query(`SELECT set_config('role', 'crewflow', true)`);
    await bind(admin, org, ws, '00000000-0000-0000-0000-000000000000');
  };
  /**
   * The organisation runner's transaction shape (Agent 4's organisation-command-runner.ts): REPEATABLE READ (READ ONLY in a dry
   * run), SET ROLE crewflow, search_path pg_catalog, lock_timeout 5 s, the organisation bound and no workspace or user.
   */
  async function runOrgStep(c: Client, org: string, dryRun: boolean, role = 'crewflow', query: Query = q(c)): Promise<OrganisationStepResult> {
    await c.query(dryRun ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL REPEATABLE READ');
    try {
      await c.query(
        `SELECT set_config('role', $1, true), set_config('search_path', 'pg_catalog, pg_temp', true), set_config('lock_timeout', '5s', true),
                set_config('rab.organisation_id', $2, true), set_config('rab.workspace_id', '', true), set_config('rab.user_id', '', true)`,
        [role, org],
      );
      const result = await FLAG_CEO_ROLE_WIDE_CATEGORIES.runOnOrganisation({ query, organisationId: org, dryRun, stepName: '0.8.0_FlagCeoRoleWideCategories_1786724260000' });
      await c.query('COMMIT');
      return result;
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    }
  }
  /** Puts a CEO role back to the pre-command state (as crewflow: the guard refuses everyone else). */
  const unflag = async (org: string, role: string, to: string[] = []) => {
    await admin.query('BEGIN');
    try {
      await asCrewflow(org);
      await admin.query(`UPDATE core.role SET role_wide_categories = $2::text[] WHERE id = $1`, [role, to]);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  };
  const rolesOf = async (ids: string[]) => {
    const out: Array<{ c: string[]; v: number }> = [];
    for (const id of ids) out.push(await roleRow(id));
    return out;
  };
  const roleRow = async (id: string) => (await admin.query(`SELECT role_wide_categories AS c, permission_version::int AS v FROM core.role WHERE id = $1`, [id])).rows[0] as { c: string[]; v: number };

  async function seedOrg(label: string): Promise<OrganisationFixture> {
    const ws = await seedWorkspace(admin, `rw-${label}-${SFX}`);
    const org = ws.org;
    const roles: Record<string, string> = {};
    const users: Record<string, string> = { ceo: ws.owner };
    roles.ceo = await addRole(org, 'ceo');
    await grant(org, roles.ceo, ROLE_DEFS[ManagerType.CEO]!.permissions);
    await assign(org, ws.owner, roles.ceo);
    roles.manager = await addRole(org, 'manager');
    await grant(org, roles.manager, ROLE_DEFS[ManagerType.INTERNAL]!.permissions);
    roles.venue_manager = await addRole(org, 'venue_manager');
    await grant(org, roles.venue_manager, ROLE_DEFS[ManagerType.VENUE]!.permissions);
    roles.staff = await addRole(org, 'staff');
    await grant(org, roles.staff, [PermissionFlag.SCHEDULE_VIEW]);
    roles.custom = await addRole(org, 'custom_rw', { ws: ws.id, system: false });
    await grant(org, roles.custom, [PermissionFlag.STAFF_VIEW]);
    roles.agent = await addRole(org, 'custom_rw_agent', { ws: ws.id, system: false, agents: true });
    for (const k of ['manager', 'venue_manager', 'staff', 'custom'] as const) {
      users[k] = await addUser(org, k);
      await assign(org, users[k]!, roles[k]!);
    }
    return { ws, org, roles, users };
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: db.adminUrl });
    app = new Client({ connectionString: db.appUrl });
    await admin.connect();
    await app.connect();
    runtimeLogin = (await app.query(`SELECT current_user::text AS u`)).rows[0].u;
    const canSet = (await app.query(`SELECT pg_has_role(current_user, 'crewflow', 'SET') AS s`)).rows[0].s as boolean;
    // Separated layout: the restricted migration login `crewflow` itself (TEST_DATABASE_CREWFLOW_URL, written by
    // migration-security-test-env.cjs on the same disposable database); the superuser only if neither exists.
    if (canSet) migrator = app;
    else if (process.env.TEST_DATABASE_CREWFLOW_URL) {
      crewflowLogin = new Client({ connectionString: process.env.TEST_DATABASE_CREWFLOW_URL });
      await crewflowLogin.connect();
      migrator = crewflowLogin;
    } else migrator = admin;
    migratorLogin = (await migrator.query(`SELECT current_user::text AS u`)).rows[0].u;
    perm = new Map((await admin.query(`SELECT id, key FROM core.permission`)).rows.map((r: Row) => [r.key as string, r.id as string]));
    A = await seedOrg('a');
    B = await seedOrg('b');
  });

  afterAll(async () => {
    await crewflowLogin?.end();
    await app?.end();
    await admin?.end();
  });

  // ------------------------------------------------------------------------------------------------ condition (a)

  describe('condition (a): grants and the guard in this layout', () => {
    it('the runtime login is the layout runtime (crewflow_owner in owner-login, crewflow_app separated) and can EXECUTE core.effective_permission_keys', async () => {
      expect(['crewflow_owner', 'crewflow_app']).toContain(runtimeLogin);
      const { rows } = await app.query(`SELECT has_function_privilege(current_user, 'core.effective_permission_keys(uuid)', 'EXECUTE') AS can`);
      expect(rows[0].can).toBe(true);
      expect(await keysOf(A.org, A.ws.id, A.users.ceo!)).toEqual(expect.arrayContaining([PermissionFlag.SETTINGS_VIEW, PermissionFlag.AI_USE]));
    });

    it('crewflow_app (the restricted runtime role, present in both layouts) holds EXECUTE; PUBLIC does not', async () => {
      const { rows } = await admin.query(
        `SELECT has_function_privilege('crewflow_app', 'core.effective_permission_keys(uuid)', 'EXECUTE') AS app,
                has_function_privilege('crewflow', 'core.effective_permission_keys(uuid)', 'EXECUTE') AS crewflow,
                EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = 'core.effective_permission_keys(uuid)'::regprocedure AND a.grantee = 0) AS public_exec,
                (SELECT prosecdef FROM pg_proc WHERE oid = 'core.effective_permission_keys(uuid)'::regprocedure) AS definer`,
      );
      expect(rows[0]).toEqual({ app: true, crewflow: true, public_exec: false, definer: false });
    });

    it('the runtime login, inside its own tenant, is refused (42501) any change to a CEO role categories, and nothing changes', async () => {
      const before = await roleRow(A.roles.ceo!);
      for (const value of [[], ['settings'], ['settings', 'ai', 'ai']]) {
        const out = await rolledBack(app, async () => {
          await bind(app, A.org, A.ws.id, A.users.ceo!);
          return guardRefusal(app.query(`UPDATE core.role SET role_wide_categories = $2::text[] WHERE id = $1`, [A.roles.ceo, value]));
        });
        expect(out).toBe('guard');
      }
      expect(await roleRow(A.roles.ceo!)).toEqual(before);
    });

    it('the upgrade command passes on the migration login of this layout (SET ROLE crewflow inside each transaction)', async () => {
      // owner-login: the runtime login (crewflow_owner) is also the upgrade runner; separated: the restricted migrator crewflow.
      expect([runtimeLogin, migratorLogin]).toEqual(runtimeLogin === 'crewflow_owner' ? ['crewflow_owner', 'crewflow_owner'] : ['crewflow_app', 'crewflow']);
      const before = await roleRow(A.roles.ceo!);
      await unflag(A.org, A.roles.ceo!);
      expect(await runOrgStep(migrator, A.org, false)).toEqual({ changed: 1, summary: 'ceo_roles=1 flagged=1' });
      expect(await roleRow(A.roles.ceo!)).toEqual({ c: ['settings', 'ai'], v: before.v + 2 }); // unflag +1, flag +1
      // After the command the session is back to its own login (SET ROLE was transaction-local).
      expect((await migrator.query(`SELECT current_user::text AS u`)).rows[0].u).toBe(migratorLogin);
    });
  });

  // ------------------------------------------------------------------------------------------------ T1-T7

  it('T1: a new categorised key reaches the CEO only, at R1-R4 and the layer-2 assert, with no role_permission row', async () => {
    await withProbe(PROBE, 'ai', async (id) => {
      expect((await admin.query(`SELECT count(*)::int AS n FROM core.role_permission WHERE permission_id = $1`, [id])).rows[0].n).toBe(0);
      expect(await everyLayer(A.org, A.ws.id, A.users.ceo!, PROBE)).toEqual(HELD);
      expect(await everyLayer(A.org, null, A.users.ceo!, PROBE)).toEqual(HELD); // a CEO with no workspace bound (D101)
      for (const k of ['manager', 'venue_manager', 'staff', 'custom'] as const) {
        expect([k, await everyLayer(A.org, A.ws.id, A.users[k]!, PROBE)]).toEqual([k, NOT_HELD]);
      }
    });
  });

  it('T2: money, AI spend and authority keys can never carry a category (23514); only the three approved keys can', async () => {
    await rolledBack(admin, async () => {
      const { rows } = await admin.query(`SELECT key FROM core.permission ORDER BY key`);
      const accepted: string[] = [];
      for (const { key } of rows as Array<{ key: string }>) {
        for (const category of ['settings', 'ai']) {
          const out = await attempt(admin, `UPDATE core.permission SET role_wide_category = $2 WHERE key = $1`, [key, category]);
          if (out === 'ok') accepted.push(`${key}=${category}`);
          else expect([key, category, out]).toEqual([key, category, expect.stringMatching(/^23514:permission_role_wide_/)]);
        }
      }
      expect(accepted.sort()).toEqual(['ai.agents.manage=ai', 'ai.use=ai', 'settings.view=settings']);
      for (const key of [PermissionFlag.AI_SETTINGS, PermissionFlag.SETTINGS_EDIT, PermissionFlag.MANAGER_MANAGE, PermissionFlag.PAYROLL_APPROVE, PermissionFlag.VENUE_EDIT]) {
        expect(await attempt(admin, `UPDATE core.permission SET role_wide_category = split_part(key, '.', 1) WHERE key = $1`, [key])).toMatch(/^23514:/);
      }
      for (const key of ['ai.billing', 'ai.budget.manage', 'ai.usage.view', 'ai.model.choose', 'ai.spend', 'ai.quota', 'ai.credits', 'settings.pay_rates', 'settings.currency']) {
        expect([key, await attempt(admin, `INSERT INTO core.permission (key, resource, action, role_wide_category) VALUES ($1, split_part($1, '.', 1), 'x', split_part($1, '.', 1))`, [key])]).toEqual([
          key,
          '23514:permission_role_wide_never_money_or_authority',
        ]);
      }
      expect(await attempt(admin, `UPDATE core.permission SET role_wide_category = 'ai' WHERE key = 'settings.view'`)).toBe('23514:permission_role_wide_category_matches_key');
      expect(await attempt(admin, `INSERT INTO core.permission (key, resource, action, role_wide_category) VALUES ('ai.zz_other', 'ai', 'x', 'payroll')`)).toBe('23514:permission_role_wide_category_known');
    });
  });

  it('T3/T13: only the organisation-level system CEO role may hold categories; inserts of every other role yield {}', async () => {
    await rolledBack(admin, async () => {
      await asCrewflow(A.org, A.ws.id); // the workspace bound: the custom and agent roles are visible (RLS)
      for (const k of ['manager', 'venue_manager', 'staff', 'custom', 'agent'] as const) {
        expect([k, await attempt(admin, `UPDATE core.role SET role_wide_categories = '{ai}' WHERE id = $1`, [A.roles[k]])]).toEqual([k, '23514:role_wide_categories_ceo_only']);
      }
      // An INSERT that asks for categories gets {} unless it is the organisation's system CEO role.
      const ins = await admin.query(
        `INSERT INTO core.role (organisation_id, workspace_id, key, name, is_system, role_wide_categories)
         VALUES ($1, NULL, 'rw_probe_role', 'P', true, '{settings,ai}'), ($1, $2, 'custom_rw_probe', 'P', false, '{ai}') RETURNING role_wide_categories AS c`,
        [A.org, A.ws.id],
      );
      expect(ins.rows.map((r: Row) => r.c)).toEqual([[], []]);
      // A CEO role in a workspace cannot exist (existing CHECKs), and an agent-assignable CEO role cannot hold categories.
      expect(await attempt(admin, `INSERT INTO core.role (organisation_id, workspace_id, key, name, is_system) VALUES ($1, $2, 'ceo', 'Ceo', true)`, [A.org, A.ws.id])).toMatch(/^23(514|505)/);
      expect(await attempt(admin, `UPDATE core.role SET role_wide_categories = '{payroll}' WHERE id = $1`, [A.roles.ceo])).toBe('23514:role_wide_categories_known');
      expect(await attempt(admin, `UPDATE core.role SET role_wide_categories = ARRAY[NULL]::text[] WHERE id = $1`, [A.roles.ceo])).toBe('23514:role_wide_categories_known');
    });
  });

  it('T4: as crewflow a change is allowed and moves permission_version by exactly +1; a new CEO role written by the runtime gets {settings, ai}', async () => {
    const before = await roleRow(A.roles.ceo!);
    expect(before.c).toEqual(['settings', 'ai']);
    await rolledBack(admin, async () => {
      await asCrewflow(A.org);
      await admin.query(`UPDATE core.role SET role_wide_categories = '{settings}' WHERE id = $1`, [A.roles.ceo]);
      expect(await roleRow(A.roles.ceo!)).toEqual({ c: ['settings'], v: before.v + 1 });
      await admin.query(`UPDATE core.role SET name = 'Chief' WHERE id = $1`, [A.roles.ceo]); // not the column: no role-wide bump
      expect((await roleRow(A.roles.ceo!)).c).toEqual(['settings']);
    });
    expect(await roleRow(A.roles.ceo!)).toEqual(before);
    // The runtime path (ManagerService.ensureRole inserts the org's CEO role in the request transaction).
    const fresh = await seedWorkspace(admin, `rw-c-${SFX}`);
    const out = await rolledBack(app, async () => {
      await bind(app, fresh.org, null, fresh.owner);
      const r = await app.query(`INSERT INTO core.role (organisation_id, key, name, is_system, role_wide_categories) VALUES ($1, 'ceo', 'CEO', true, '{}') RETURNING role_wide_categories AS c`, [fresh.org]);
      const m = await app.query(`INSERT INTO core.role (organisation_id, key, name, is_system) VALUES ($1, 'manager', 'Manager', true) RETURNING role_wide_categories AS c`, [fresh.org]);
      return [r.rows[0].c, m.rows[0].c];
    });
    expect(out).toEqual([['settings', 'ai'], []]);
  });

  it('T5: a per-key revoke wins at every layer, and the SC-03 override fingerprint changes', async () => {
    const vector = () =>
      rolledBack(app, async () => {
        await bind(app, A.org, A.ws.id, A.users.ceo!);
        return new SecurityVersionService().readVector(fakeManager(app), { sessionId: '00000000-0000-0000-0000-000000000000', userId: A.users.ceo!, organisationId: A.org, workspaceId: A.ws.id });
      });
    const fp0 = (await vector()).permissionOverrideFingerprint;
    try {
      await override(A.org, A.users.ceo!, PermissionFlag.AI_USE, 'revoke');
      expect(await everyLayer(A.org, A.ws.id, A.users.ceo!, PermissionFlag.AI_USE)).toEqual(NOT_HELD);
      expect((await vector()).permissionOverrideFingerprint).not.toBe(fp0);
    } finally {
      await clearOverrides(A.users.ceo!);
    }
    expect(await everyLayer(A.org, A.ws.id, A.users.ceo!, PermissionFlag.AI_USE)).toEqual(HELD);
  });

  it('T6: a revoke of one key of a category switches that category role-wide expansion off (Q4), not explicit grants, not the other category', async () => {
    await withProbe(PROBE, 'ai', () =>
      withProbe(SETTINGS_PROBE, 'settings', async () => {
        expect(await everyLayer(A.org, A.ws.id, A.users.ceo!, PROBE)).toEqual(HELD); // control
        try {
          await override(A.org, A.users.ceo!, PermissionFlag.AI_AGENTS_MANAGE, 'revoke');
          expect(await everyLayer(A.org, A.ws.id, A.users.ceo!, PROBE)).toEqual(NOT_HELD);
          expect(await everyLayer(A.org, A.ws.id, A.users.ceo!, PermissionFlag.AI_AGENTS_MANAGE)).toEqual(NOT_HELD);
          expect(await everyLayer(A.org, A.ws.id, A.users.ceo!, PermissionFlag.AI_USE)).toEqual(HELD); // explicit row
          expect(await everyLayer(A.org, A.ws.id, A.users.ceo!, PermissionFlag.AI_SETTINGS)).toEqual(HELD); // explicit, never role-wide
          expect(await everyLayer(A.org, A.ws.id, A.users.ceo!, SETTINGS_PROBE)).toEqual(HELD); // the other category stays on
        } finally {
          await clearOverrides(A.users.ceo!);
        }
      }),
    );
  });

  it('T7: a grant override adds a key to a non-CEO identity', async () => {
    try {
      expect(await everyLayer(A.org, A.ws.id, A.users.manager!, PermissionFlag.AI_AGENTS_MANAGE)).toEqual(NOT_HELD);
      await override(A.org, A.users.manager!, PermissionFlag.AI_AGENTS_MANAGE, 'grant');
      expect(await everyLayer(A.org, A.ws.id, A.users.manager!, PermissionFlag.AI_AGENTS_MANAGE)).toEqual(HELD);
    } finally {
      await clearOverrides(A.users.manager!);
    }
  });

  // ------------------------------------------------------------------------------------------------ T8-T14

  it('T8: manager.manage is never role-wide, and a CEO role without the explicit manager.manage row does not get it', async () => {
    const { rows } = await admin.query(`SELECT role_wide_category AS c FROM core.permission WHERE key = 'manager.manage'`);
    expect(rows[0].c).toBeNull();
    await rolledBack(admin, async () => {
      expect(await attempt(admin, `UPDATE core.permission SET role_wide_category = 'manager' WHERE key = 'manager.manage'`)).toMatch(/^23514:/);
    });
    await admin.query(`DELETE FROM core.role_permission WHERE role_id = $1 AND permission_id = $2`, [B.roles.ceo, perm.get(PermissionFlag.MANAGER_MANAGE)]);
    try {
      expect(await everyLayer(B.org, null, B.users.ceo!, PermissionFlag.MANAGER_MANAGE)).toEqual(NOT_HELD);
      expect(await everyLayer(B.org, B.ws.id, B.users.ceo!, PermissionFlag.MANAGER_MANAGE)).toEqual(NOT_HELD);
      expect((await admin.query(`SELECT count(*)::int AS n FROM core.user_permission_override WHERE user_id = $1`, [B.users.ceo])).rows[0].n).toBe(0);
    } finally {
      await grant(B.org, B.roles.ceo!, [PermissionFlag.MANAGER_MANAGE]);
    }
  });

  it('T9: the catalogue term changes the auth-context cache key and the AI fingerprint when a key joins, leaves or is deleted', async () => {
    const env = { get: (k: string) => ({ APP_SECRET: process.env.APP_SECRET, NODE_ENV: 'test', APP_AUTH_CACHE_HMAC_KEY: undefined, AUTH_CONTEXT_CACHE_ENABLED: true })[k] };
    const cache = new AuthContextCacheService(env as never, {} as never);
    const aiFingerprint = new AiAccessService(
      { enabled: true, isModelUsable: () => true } as never,
      {
        runInTenantContext: (ctx: AuthContext, fn: (m: EntityManager) => Promise<unknown>) =>
          rolledBack(app, async () => {
            await bind(app, ctx.organisationId!, ctx.workspaceId, ctx.userId);
            return fn(fakeManager(app));
          }),
      } as never,
      undefined as never,
      undefined as never,
      undefined as never,
    );
    const read = async () => {
      const v = await rolledBack(app, async () => {
        await bind(app, A.org, A.ws.id, A.users.ceo!);
        return new SecurityVersionService().readVector(fakeManager(app), { sessionId: '00000000-0000-0000-0000-000000000000', userId: A.users.ceo!, organisationId: A.org, workspaceId: A.ws.id });
      });
      const key = cache.buildKey({ sid: 's', organisationId: A.org, workspaceId: A.ws.id, versions: v });
      const ai = await aiFingerprint.fingerprint({ sessionId: '00000000-0000-0000-0000-000000000000', userId: A.users.ceo!, organisationId: A.org, workspaceId: A.ws.id } as never);
      return { term: v.roleWideCatalogueFingerprint, key, ai };
    };
    const base = await read();
    expect(base.term).toMatch(/^3-[0-9a-f]{32}$/);
    expect(await read()).toEqual(base); // stable
    let added!: Awaited<ReturnType<typeof read>>;
    await withProbe(PROBE, 'ai', async (id) => {
      added = await read();
      expect(added.term).toMatch(/^4-/);
      expect(added.key).not.toBe(base.key);
      expect(added.ai).not.toBe(base.ai);
      // The fail-open direction: the key leaves the category (a later migration) — a new key again, the CEO loses it.
      await admin.query(`UPDATE core.permission SET role_wide_category = NULL WHERE id = $1`, [id]);
      const left = await read();
      expect(left.key).not.toBe(added.key);
      expect(left.ai).not.toBe(added.ai);
      expect(await everyLayer(A.org, A.ws.id, A.users.ceo!, PROBE)).toEqual(NOT_HELD);
      await admin.query(`UPDATE core.permission SET role_wide_category = 'ai' WHERE id = $1`, [id]);
    });
    // Deleted: back to the base term (the probe row is gone).
    const deleted = await read();
    expect(deleted.key).not.toBe(added.key);
    expect(deleted.term).toBe(base.term);
  });

  it('T10: tenant isolation — another organisation bound, or no tenant bound, returns zero rows', async () => {
    expect(await keysOf(B.org, B.ws.id, A.users.ceo!)).toEqual([]);
    const none = await rolledBack(app, async () => (await app.query(`SELECT count(*)::int AS n FROM core.effective_permission_keys($1)`, [A.users.ceo])).rows[0].n);
    expect(none).toBe(0);
    await withProbe(PROBE, 'ai', async () => {
      expect(await keysOf(B.org, null, A.users.ceo!)).toEqual([]);
      expect(await keysOf(A.org, null, B.users.ceo!)).toEqual([]);
    });
  });

  it('T11: the function equals the pre-§76a definition (oracle) for every identity and override combination, with no categorised key outside the explicit grants', async () => {
    const oracle = `SELECT coalesce(array_agg(DISTINCT key ORDER BY key), '{}') AS keys FROM (
        SELECT key FROM (SELECT DISTINCT p.key FROM core.user_role ur JOIN core.role r ON r.id = ur.role_id JOIN core.role_permission rp ON rp.role_id = ur.role_id
                           JOIN core.permission p ON p.id = rp.permission_id WHERE ur.user_id = $1) rp
         WHERE key NOT IN (SELECT p.key FROM core.user_permission_override upo JOIN core.permission p ON p.id = upo.permission_id WHERE upo.user_id = $1 AND upo.effect = 'revoke')
        UNION
        SELECT p.key FROM core.user_permission_override upo JOIN core.permission p ON p.id = upo.permission_id WHERE upo.user_id = $1 AND upo.effect = 'grant') c`;
    const both = (org: string, ws: string, user: string) =>
      rolledBack(app, async () => {
        await bind(app, org, ws, user);
        const f = (await app.query(`SELECT coalesce(array_agg(k ORDER BY k), '{}') AS keys FROM core.effective_permission_keys($1) AS k`, [user])).rows[0].keys;
        const o = (await app.query(oracle, [user])).rows[0].keys;
        return { f, o };
      });
    const combos: Array<Array<[string, 'grant' | 'revoke']>> = [
      [],
      [[PermissionFlag.AI_USE, 'revoke']],
      [[PermissionFlag.SETTINGS_VIEW, 'revoke']],
      [[PermissionFlag.AI_AGENTS_MANAGE, 'revoke']],
      [[PermissionFlag.AI_AGENTS_MANAGE, 'grant']],
      [[PermissionFlag.SETTINGS_VIEW, 'revoke'], [PermissionFlag.AI_AGENTS_MANAGE, 'grant']],
      [[PermissionFlag.PAYROLL_VIEW, 'revoke'], [PermissionFlag.MANAGER_MANAGE, 'grant']],
    ];
    for (const f of [A, B]) {
      for (const [who, user] of Object.entries(f.users)) {
        for (const combo of combos) {
          try {
            for (const [key, effect] of combo) await override(f.org, user, key, effect);
            const { f: fn, o } = await both(f.org, f.ws.id, user);
            expect([who, combo, fn]).toEqual([who, combo, o]);
          } finally {
            await clearOverrides(user);
          }
        }
      }
    }
  });

  it('T12: no RLS policy or SQL function checks a categorised key by literal (role-wide keys are guard/service checks only)', async () => {
    const { rows } = await admin.query(`
      WITH src AS (
        SELECT coalesce(qual, '') || ' ' || coalesce(with_check, '') AS body, schemaname AS s FROM pg_policies
         WHERE schemaname = 'core' OR schemaname LIKE 'workspace\\_%'
        UNION ALL
        SELECT p.prosrc, n.nspname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE (n.nspname = 'core' OR n.nspname LIKE 'workspace\\_%') AND p.prosrc NOT LIKE '%effective_permission_keys%'
      )
      SELECT DISTINCT m[1] AS key FROM src, regexp_matches(body, '''([a-z_]+\\.[a-z_.]+)''', 'g') AS m`);
    const literals = new Set((rows as Array<{ key: string }>).map((r) => r.key));
    const { rows: categorised } = await admin.query(`SELECT key FROM core.permission WHERE role_wide_category IS NOT NULL`);
    for (const { key } of categorised as Array<{ key: string }>) expect([key, literals.has(key)]).toEqual([key, false]);
    expect(literals.has(PermissionFlag.MANAGER_MANAGE)).toBe(true); // the scan does see the one checked literal
  });

  it('T14: the member-role ceiling is unchanged for a flagged CEO (only the member allowlist reaches a custom role)', async () => {
    const out = await rolledBack(app, async () => {
      await bind(app, A.org, A.ws.id, A.users.ceo!);
      const res: Record<string, string> = {};
      for (const key of [PermissionFlag.STAFF_VIEW, PermissionFlag.AI_USE, PermissionFlag.SETTINGS_VIEW, PermissionFlag.AI_AGENTS_MANAGE]) {
        await app.query('SAVEPOINT a');
        res[key] = await sqlstate(app.query(`INSERT INTO core.role_permission (role_id, permission_id, organisation_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [A.roles.custom, perm.get(key), A.org]));
        await app.query(res[key] === 'ok' ? 'RELEASE SAVEPOINT a' : 'ROLLBACK TO SAVEPOINT a');
      }
      return res;
    });
    expect(out[PermissionFlag.STAFF_VIEW]).toBe('ok');
    for (const key of [PermissionFlag.AI_USE, PermissionFlag.SETTINGS_VIEW, PermissionFlag.AI_AGENTS_MANAGE]) expect([key, out[key]]).not.toEqual([key, 'ok']);
  });

  // ------------------------------------------------------------------------------------------------ T15-T17

  it('T15: up() changes no existing role (every row {} and its version unchanged), declares exactly three keys; down() drops everything', async () => {
    const runner = { isTransactionActive: true, query: async (sql: string, params?: unknown[]) => (await admin.query(sql, params as unknown[])).rows } as never;
    await rolledBack(admin, async () => {
      const before = new Map((await admin.query(`SELECT id, permission_version::int AS v FROM core.role`)).rows.map((r: Row) => [r.id, r.v]));
      await new RoleWideCategories1786724250000().down(runner);
      const gone = (
        await admin.query(`SELECT to_regprocedure('core.effective_permission_keys(uuid)') AS f, to_regprocedure('core.role_wide_categories_guard()') AS g,
                                  (SELECT count(*)::int FROM information_schema.columns WHERE table_schema = 'core' AND column_name IN ('role_wide_categories', 'role_wide_category')) AS cols`)
      ).rows[0];
      expect(gone).toEqual({ f: null, g: null, cols: 0 });
      await new RoleWideCategories1786724250000().up(runner);
      const after = (await admin.query(`SELECT id, permission_version::int AS v, role_wide_categories AS c FROM core.role`)).rows as Array<{ id: string; v: number; c: string[] }>;
      expect(after.length).toBe(before.size);
      for (const r of after) expect([r.id, r.c, r.v]).toEqual([r.id, [], before.get(r.id)]);
      expect((await admin.query(ROLE_WIDE_STATE_SQL)).rows[0]).toEqual({ categorised: ROLE_WIDE_EXPECTED_CATEGORISED, has_effective: true, has_guard: true, has_trigger: true });
    });
  });

  it('T17: ROLE_WIDE_CATEGORY (the exhaustive TypeScript map) equals the database column', async () => {
    const { rows } = await admin.query(`SELECT key, role_wide_category AS c FROM core.permission WHERE key = ANY($1::text[])`, [Object.keys(ROLE_WIDE_CATEGORY)]);
    const db = Object.fromEntries((rows as Array<{ key: string; c: string | null }>).map((r) => [r.key, r.c]));
    for (const [key, category] of Object.entries(ROLE_WIDE_CATEGORY)) if (key in db) expect([key, db[key]]).toEqual([key, category]);
    const { rows: extra } = await admin.query(`SELECT key FROM core.permission WHERE role_wide_category IS NOT NULL AND NOT (key = ANY($1::text[]))`, [Object.keys(ROLE_WIDE_CATEGORY)]);
    expect(extra).toEqual([]);
  });

  // ------------------------------------------------------------------------------------------------ T16: the upgrade command

  describe('T16: FlagCeoRoleWideCategories (organisation command body, in the organisation runner\'s transaction shape)', () => {
    let X: OrganisationFixture; // a workspace
    let Y: { org: string; ceo: string; manager: string }; // no workspace at all (D101)
    let Z: OrganisationFixture; // a CEO already narrowed to {settings} by a later decision

    beforeAll(async () => {
      X = await seedOrg('x');
      Z = await seedOrg('z');
      const { rows } = await admin.query(`INSERT INTO core.organisation (name, slug) VALUES ($1::text, $1::text) RETURNING id`, [`rw-y-${SFX}`]);
      const org = rows[0].id as string;
      Y = { org, ceo: await addRole(org, 'ceo'), manager: await addRole(org, 'manager') };
      await unflag(X.org, X.roles.ceo!);
      await unflag(Y.org, Y.ceo);
      await unflag(Z.org, Z.roles.ceo!, ['settings']);
    });

    const ceos = () => [X.roles.ceo!, Y.ceo, Z.roles.ceo!];

    it('the command is declared as an organisation command writing core.role only', () => {
      expect(FLAG_CEO_ROLE_WIDE_CATEGORIES).toMatchObject({ kind: 'organisation', name: 'FlagCeoRoleWideCategories', timestamp: 1786724260000, writes: ['role'] });
    });

    it('dry run (READ ONLY) writes nothing and reports what would change per organisation', async () => {
      const before = await rolesOf(ceos());
      expect(await runOrgStep(migrator, X.org, true)).toEqual({ changed: 1, summary: 'ceo_roles=1 to_flag=1 (dry run)' });
      expect(await runOrgStep(migrator, Y.org, true)).toEqual({ changed: 1, summary: 'ceo_roles=1 to_flag=1 (dry run)' });
      expect(await runOrgStep(migrator, Z.org, true)).toEqual({ changed: 0, summary: 'ceo_roles=1 already set, skipped' });
      expect(await rolesOf(ceos())).toEqual(before);
    });

    it('a failed post-check (the UPDATE changed nothing) refuses with UNFLAGGED and the organisation is rolled back', async () => {
      const before = await roleRow(X.roles.ceo!);
      const swallowApply: Query = async (sql, params) => (sql === FLAG_CEO_APPLY_SQL ? [] : q(migrator)(sql, params));
      await expect(runOrgStep(migrator, X.org, false, 'crewflow', swallowApply)).rejects.toMatchObject({ name: 'OrganisationStepRefused', errorClass: 'UNFLAGGED' });
      expect(await roleRow(X.roles.ceo!)).toEqual(before);
    });

    it('wrong session: in a transaction as crewflow_app the UPDATE is refused by the guard (42501) and nothing is flagged', async () => {
      const out = await runOrgStep(admin, Y.org, false, 'crewflow_app').then(
        () => 'ok',
        (e: { code?: string; message?: string }) => (e.code === '42501' && /role_wide_categories can only change/.test(e.message ?? '') ? 'guard' : `${e.code}:${e.message}`),
      );
      expect(out).toBe('guard');
      expect((await roleRow(Y.ceo)).c).toEqual([]);
    });

    it('a real run flags every CEO role with no category (+1 version each), never narrows a set role, leaves non-CEO roles alone', async () => {
      const [x0, y0] = await rolesOf([X.roles.ceo!, Y.ceo]);
      const managers = await rolesOf([X.roles.manager!, Y.manager]);
      expect(await runOrgStep(migrator, X.org, false)).toEqual({ changed: 1, summary: 'ceo_roles=1 flagged=1' });
      expect(await runOrgStep(migrator, Y.org, false)).toEqual({ changed: 1, summary: 'ceo_roles=1 flagged=1' }); // no workspace (D101)
      expect(await runOrgStep(migrator, Z.org, false)).toEqual({ changed: 0, summary: 'ceo_roles=1 already set, skipped' });
      expect(await rolesOf([X.roles.ceo!, Y.ceo])).toEqual([
        { c: ['settings', 'ai'], v: x0!.v + 1 },
        { c: ['settings', 'ai'], v: y0!.v + 1 },
      ]);
      expect((await roleRow(Z.roles.ceo!)).c).toEqual(['settings']);
      expect(await rolesOf([X.roles.manager!, Y.manager])).toEqual(managers);
    });

    it('a second run skips every organisation and writes nothing', async () => {
      const before = await rolesOf(ceos());
      for (const org of [X.org, Y.org, Z.org]) expect((await runOrgStep(migrator, org, false)).changed).toBe(0);
      expect(await rolesOf(ceos())).toEqual(before);
    });

    it('an organisation bound to itself only: the body never touches another organisation (explicit organisation_id predicate + RLS)', async () => {
      await unflag(Y.org, Y.ceo);
      try {
        expect(await runOrgStep(migrator, X.org, false)).toEqual({ changed: 0, summary: 'ceo_roles=1 already set, skipped' });
        expect((await roleRow(Y.ceo)).c).toEqual([]);
      } finally {
        await runOrgStep(migrator, Y.org, false);
      }
      expect((await roleRow(Y.ceo)).c).toEqual(['settings', 'ai']);
    });
  });

  // ------------------------------------------------------------------------------------- T16 through the REAL organisation runner

  /**
   * The registered command through Agent 4's runOrganisationStep, as the locked start runs it: the runner session is
   * crewflow_owner (its own login, or the admin session SET ROLE crewflow_owner where it is not a login) on a TypeORM
   * QueryRunner (so UPDATE results come back as [rows, count] and reach the body through statementRows), holding the migration
   * advisory lock; per organisation the runner itself does SET ROLE crewflow, the binding, the write check and the state row.
   * Separated layout: there is no crewflow_owner, the runner never runs there (requireOwnerLogin); each case records that.
   */
  describe('T16 (real runner): FlagCeoRoleWideCategories through runOrganisationStep', () => {
    const LOCK = "x'637265776d696772'::bigint";
    const CODE = readAppVersion(process.env);
    let layout: 'owner-login' | 'transition' | 'separated' = 'owner-login';
    let hasRunner = false;
    let source: DataSource | null = null;
    let runnerQr: QueryRunner | null = null;
    let session: UpgradeSession;
    const lines: string[] = [];
    let seq = 0;
    const stepName = (tag: string) => `0.8.0_ItRw${tag}${SFX}${String.fromCharCode(97 + (seq++ % 26))}_1786724260000`;
    const noRunner = (what: string): boolean => {
      if (hasRunner) return false;
      // eslint-disable-next-line no-console
      console.log(`[§76a T16] ${layout}: no crewflow_owner role, so the organisation runner never runs here; not applicable: ${what}`);
      return true;
    };
    const pass = async (opts: Partial<OrganisationPassOptions> & { stepName: string; organisationIds: readonly string[] }) => {
      await session.query(`SELECT pg_catalog.pg_advisory_lock(${LOCK})`);
      try {
        return await runOrganisationStep(session, FLAG_CEO_ROLE_WIDE_CATEGORIES, { codeVersion: CODE, mode: 'full', dryRun: false, forced: false, log: (l) => lines.push(l), ...opts });
      } finally {
        await session.query(`SELECT pg_catalog.pg_advisory_unlock(${LOCK})`);
      }
    };
    const stateOf = async (name: string, org: string): Promise<Row[]> =>
      (
        await admin.query(
          `SELECT status, attempt, error_class, executed_by_version AS version, forced FROM core.upgrade_organisation_step WHERE name = $1 AND organisation_id = $2 ORDER BY attempt`,
          [name, org],
        )
      ).rows;
    const stateCount = async (name: string): Promise<number> => (await admin.query(`SELECT count(*)::int AS n FROM core.upgrade_organisation_step WHERE name = $1`, [name])).rows[0].n;

    let P: OrganisationFixture; // a workspace, CEO unflagged
    let Q: { org: string; ceo: string; manager: string }; // no workspace (D101), CEO unflagged
    let R: OrganisationFixture; // CEO narrowed to {settings} by a later decision
    let F: OrganisationFixture; // CEO unflagged, its row locked by another session during the first pass

    beforeAll(async () => {
      const me = runtimeLogin;
      const [facts] = (
        await admin.query(
          `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crewflow_owner') AS owner,
                  EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
                           WHERE r.rolname = 'rab_owner' AND u.rolname = 'crewflow_owner' AND m.inherit_option AND m.grantor <> u.oid) AS transitioned`,
        )
      ).rows;
      layout = me === 'crewflow_owner' ? (facts.transitioned ? 'transition' : 'owner-login') : 'separated';
      hasRunner = me === 'crewflow_owner' || facts.owner === true;
      // eslint-disable-next-line no-console
      console.log(`[§76a T16] layout ${layout}; runtime login ${me}; runner ${hasRunner ? 'crewflow_owner' : 'none'}`);
      P = await seedOrg('rp');
      R = await seedOrg('rr');
      F = await seedOrg('rf');
      const { rows } = await admin.query(`INSERT INTO core.organisation (name, slug) VALUES ($1::text, $1::text) RETURNING id`, [`rw-rq-${SFX}`]);
      const org = rows[0].id as string;
      Q = { org, ceo: await addRole(org, 'ceo'), manager: await addRole(org, 'manager') };
      await unflag(P.org, P.roles.ceo!);
      await unflag(Q.org, Q.ceo);
      await unflag(R.org, R.roles.ceo!, ['settings']);
      await unflag(F.org, F.roles.ceo!);
      if (!hasRunner) return;
      source = new DataSource({ type: 'postgres', url: me === 'crewflow_owner' ? db.appUrl : db.adminUrl, name: `rolewide-${SFX}` });
      await source.initialize();
      runnerQr = source.createQueryRunner();
      await runnerQr.connect();
      if (me !== 'crewflow_owner') await runnerQr.query(`SET ROLE crewflow_owner`);
      session = upgradeSessionOf(runnerQr);
    });

    afterAll(async () => {
      await runnerQr?.release();
      await source?.destroy();
    });

    it('registered: third in the 0.8.0 instance list after StaffDocumentPermissionsBackfill, never in a workspace list, and published', () => {
      const name = commandStepName('0.8.0', FLAG_CEO_ROLE_WIDE_CATEGORIES);
      expect(name).toBe('0.8.0_FlagCeoRoleWideCategories_1786724260000');
      const instance = (UPGRADE_COMMANDS['0-8'] ?? []).map((c) => c.name);
      expect(Object.values(WORKSPACE_UPGRADE_COMMANDS).flat().map((c) => c.name)).not.toContain('FlagCeoRoleWideCategories');
      expect(instance).toContain('FlagCeoRoleWideCategories');
      expect(instance.indexOf('FlagCeoRoleWideCategories')).toBe(instance.indexOf('StaffDocumentPermissionsBackfill') + 1);
      expect(instance[instance.length - 1]).toBe('FlagCeoRoleWideCategories');
      const published = PUBLISHED_VERSION_STEPS['0.8.0'] ?? [];
      expect(published.indexOf(name)).toBe(published.indexOf('0.8.0_StaffDocumentPermissionsBackfill_1786724200000') + 1);
    });

    it('dry run through the runner: READ ONLY, reports per organisation, writes nothing (roles, versions, state rows)', async () => {
      if (noRunner('dry run')) return;
      const name = stepName('Dry');
      const before = await rolesOf([P.roles.ceo!, Q.ceo, R.roles.ceo!]);
      const report = await pass({ stepName: name, dryRun: true, organisationIds: [P.org, Q.org, R.org] });
      expect(report).toEqual({ step: name, mode: 'full', dryRun: true, visited: 3, completed: 3, changed: 2, failed: [] });
      expect(await rolesOf([P.roles.ceo!, Q.ceo, R.roles.ceo!])).toEqual(before);
      expect(await stateCount(name)).toBe(0);
      const log = lines.join('\n');
      expect(log).toContain(`organisation ${P.org}: ceo_roles=1 to_flag=1 (dry run)`);
      expect(log).toContain(`organisation ${R.org}: ceo_roles=1 already set, skipped`);
    });

    it('real run: flags each unflagged CEO (+1 version), never narrows {settings}, leaves non-CEO roles alone; a locked organisation is rolled back, recorded failed and held back', async () => {
      if (noRunner('real run and hold-back')) return;
      const name = stepName('Run');
      const [p0, q0, f0] = await rolesOf([P.roles.ceo!, Q.ceo, F.roles.ceo!]);
      const managers = await rolesOf([P.roles.manager!, Q.manager, F.roles.manager!]);
      const locker = new Client({ connectionString: db.adminUrl });
      await locker.connect();
      try {
        await locker.query('BEGIN');
        await locker.query(`SELECT 1 FROM core.role WHERE id = $1 FOR UPDATE`, [F.roles.ceo]);
        const report = await pass({ stepName: name, organisationIds: [P.org, Q.org, R.org, F.org] });
        expect(report).toEqual(expect.objectContaining({ visited: 4, completed: 3, changed: 2, failed: [{ organisationId: F.org, errorClass: 'LOCK_TIMEOUT', attempt: 1 }] }));
      } finally {
        await locker.query('ROLLBACK').catch(() => undefined);
        await locker.end();
      }
      expect(await rolesOf([P.roles.ceo!, Q.ceo, F.roles.ceo!])).toEqual([
        { c: ['settings', 'ai'], v: p0!.v + 1 },
        { c: ['settings', 'ai'], v: q0!.v + 1 },
        f0, // rolled back
      ]);
      expect((await roleRow(R.roles.ceo!)).c).toEqual(['settings']);
      expect(await rolesOf([P.roles.manager!, Q.manager, F.roles.manager!])).toEqual(managers);
      for (const org of [P.org, Q.org, R.org]) expect(await stateOf(name, org)).toEqual([{ status: 'completed', attempt: 1, error_class: null, version: CODE, forced: false }]);
      expect(await stateOf(name, F.org)).toEqual([{ status: 'failed', attempt: 1, error_class: 'LOCK_TIMEOUT', version: CODE, forced: false }]);
      expect(lines.join('\n')).toContain(`organisation ${F.org} LOCK_TIMEOUT (attempt 1): rolled back, held back`);

      await session.query(`SELECT pg_catalog.pg_advisory_lock(${LOCK})`);
      try {
        expect(await heldBackOrganisations(session, name)).toEqual([{ organisationId: F.org, attempt: 1 }]);
      } finally {
        await session.query(`SELECT pg_catalog.pg_advisory_unlock(${LOCK})`);
      }
      const retry = await pass({ stepName: name, mode: 'held-back', organisationIds: [P.org, Q.org, R.org, F.org] });
      expect(retry).toEqual(expect.objectContaining({ mode: 'held-back', visited: 1, completed: 1, changed: 1, failed: [] }));
      expect(await roleRow(F.roles.ceo!)).toEqual({ c: ['settings', 'ai'], v: f0!.v + 1 });
      expect(await stateOf(name, F.org)).toEqual([
        expect.objectContaining({ status: 'failed', attempt: 1 }),
        { status: 'completed', attempt: 2, error_class: null, version: CODE, forced: false },
      ]);

      // A re-run of the same step visits nobody; a fresh step (idempotence) visits all and changes nothing.
      const again = await pass({ stepName: name, organisationIds: [P.org, Q.org, R.org, F.org] });
      expect(again).toEqual(expect.objectContaining({ visited: 0, completed: 0, changed: 0, failed: [] }));
      const before = await rolesOf([P.roles.ceo!, Q.ceo, R.roles.ceo!, F.roles.ceo!]);
      const fresh = await pass({ stepName: stepName('Again'), organisationIds: [P.org, Q.org, R.org, F.org] });
      expect(fresh).toEqual(expect.objectContaining({ visited: 4, completed: 4, changed: 0, failed: [] }));
      expect(await rolesOf([P.roles.ceo!, Q.ceo, R.roles.ceo!, F.roles.ceo!])).toEqual(before);
    });

    it('wrong session: the runner refuses a session that is not crewflow_owner (crewflow_app runtime cannot run the pass)', async () => {
      if (noRunner('wrong session refusal')) return;
      await unflag(P.org, P.roles.ceo!);
      const name = stepName('Wrong');
      const appSource = new DataSource({ type: 'postgres', url: db.adminUrl, name: `rolewide-app-${SFX}` });
      await appSource.initialize();
      const qr = appSource.createQueryRunner();
      await qr.connect();
      try {
        await qr.query(`SET ROLE crewflow_app`);
        const wrong = upgradeSessionOf(qr);
        const out = await runOrganisationStep(wrong, FLAG_CEO_ROLE_WIDE_CATEGORIES, {
          codeVersion: CODE,
          stepName: name,
          mode: 'full',
          dryRun: false,
          forced: false,
          log: (l) => lines.push(l),
          organisationIds: [P.org],
        }).then(
          (r) => (r.failed.length ? `held:${r.failed.map((f) => f.errorClass).join(',')}` : `ran:${r.changed}`),
          (e: { code?: string; name?: string }) => `refused:${e.code ?? e.name}`,
        );
        expect(out).not.toMatch(/^ran:/);
        // eslint-disable-next-line no-console
        console.log(`[§76a T16] ${layout}: crewflow_app as the runner session -> ${out}`);
      } finally {
        await qr.query('RESET ROLE').catch(() => undefined);
        await qr.release();
        await appSource.destroy();
      }
      expect((await roleRow(P.roles.ceo!)).c).toEqual([]);
      expect(await stateCount(name)).toBe(0);
      await pass({ stepName: stepName('Restore'), organisationIds: [P.org] });
      expect((await roleRow(P.roles.ceo!)).c).toEqual(['settings', 'ai']);
    });
  });
});
