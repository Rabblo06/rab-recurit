import { ManagerType, ManagerTypeType, PermissionFlag, UserStatus } from '@rab/shared';
import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource, EntityManager } from 'typeorm';

import { ApplicationTarget } from '../../../engine/core-modules/auth/application-access';
import { PasswordHashingService } from '../../../engine/core-modules/auth/services/password-hashing.service';
import { businessTables } from '../../../engine/core-modules/tenant/business-tables';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { Organisation, Permission, Role, RolePermission, User, UserRole } from '../../../modules/identity/entities';
import { ROLE_DEFS } from '../../../modules/manager/services/manager.service';
import { ManagerWorkspace } from '../../../modules/manager-workspace/entities/manager-workspace.entity';
import { STAFF_ROLE_KEY, STAFF_ROLE_PERMISSIONS } from '../../../modules/staff/services/staff.service';
import { generateFixturePassword } from './fixture-password';
import { codeAt, secretFromOtpauth } from './mfa-test-kit';
import { trackFixtureOrganisation, trackFixtureWorkspace } from './fixture-workspace-tracker';

/**
 * THE shared production-style identity factory for integration/security
 * suites. One place that knows how a real RAB identity is shaped, so no
 * suite hand-rolls roles, workspaces or login again.
 *
 * Why this exists (proven, see the auth-flow trace in the production
 * readiness report): `POST /auth/login` resolves the account's ROLE KEYS and
 * hands them to `applicationAllowed()` (`engine/core-modules/auth/
 * application-access.ts`), which matches them EXACTLY:
 *
 *   venue_manager -> venue_manager_app only
 *   manager | ceo | org_admin | super_admin | admin -> every app
 *   staff -> staff_app only
 *
 * A suite that minted `owner-<uuid>`, `manager-<uuid>` or `everything` as a
 * role key therefore got `403 APPLICATION_ACCESS_DENIED` at login, before a
 * single security assertion ran. The fix is never to loosen that gate — it
 * is to build identities exactly the way production does:
 *
 *   Internal Manager: role `manager` (production permission set) + User +
 *     ManagerWorkspace (they own it) + ManagerProfile(type INTERNAL).
 *   CEO:              same, role `ceo`, ManagerProfile(type CEO).
 *   Venue Manager:    role `venue_manager` + User + ManagerProfile(type VENUE)
 *     (+ optional `manager_venue` rows).
 *   Staff:            role `staff` + User + StaffProfile in the owning
 *     Manager's workspace.
 *
 * Role permissions default to the PRODUCTION sets (`ROLE_DEFS`,
 * `STAFF_ROLE_PERMISSIONS` — imported, not copied, so they can never drift).
 * A suite that needs a narrower or wider permission set (e.g. "a manager
 * without offer.confirm", "a manager holding every flag") passes
 * `permissions` — the ROLE KEY stays canonical, which is what application
 * access checks; permissions are what the PermissionGuard checks.
 *
 * Login never silently degrades: a setup/login failure throws
 * `TestSetupError` naming the identity, role and target, so a suite can
 * never look like an assertion failure when it actually never reached one.
 */

/**
 * USER → WORKSPACE membership for a test identity (Hyper Workspace Phase 3). Same row the production write paths
 * write; the workspace is bound for this one INSERT so the RLS insert predicate is satisfied the same way.
 */
export async function insertMembership(
  m: EntityManager,
  organisationId: string,
  userId: string,
  workspaceId: string,
  status: 'active' | 'suspended' = 'active',
): Promise<void> {
  await m.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true)`, [organisationId, workspaceId]);
  await m.query(
    `INSERT INTO core.workspace_membership (organisation_id, user_id, workspace_id, status, source)
     VALUES ($1, $2, $3, $4, 'write_path') `,
    [organisationId, userId, workspaceId, status],
  );
}


/**
 * Part C1 (HWS on by default outside production): builds a fixture workspace's READY schema the way the product does — the
 * server path, `core.provision_workspace(uuid)` (ManagerWorkspaceService.create → WorkspaceProvisioningService). Call it in
 * the transaction that created the workspace (or any later one) with `rab.organisation_id` = the workspace's organisation and
 * `rab.user_id` = its OWNER bound: the function's own predicate refuses anything else. Without a READY schema every
 * workspace-routed read or write refuses (WorkspaceRoutingError, 404) once HWS is on. Idempotent (ALREADY_READY).
 */
export async function provisionFixtureWorkspace(m: EntityManager, workspaceId: string): Promise<void> {
  // ManagerWorkspaceService.create writes CREATING; a fixture that saved the entity without it left NULL (non-provisionable).
  await m.query(`UPDATE core.manager_workspace SET schema_status = 'CREATING' WHERE id = $1 AND schema_status IS NULL`, [workspaceId]);
  const [{ outcome }] = await m.query<Array<{ outcome: string }>>('SELECT core.provision_workspace($1) AS outcome', [workspaceId]);
  if (outcome !== 'READY' && outcome !== 'ALREADY_READY') throw new TestSetupError(`fixture workspace provisioning returned ${outcome}`);
  trackFixtureWorkspace(workspaceId); // dropped when this test file is done (fixture-schema-cleanup-environment.ts)
}

export class TestSetupError extends Error {
  constructor(message: string) {
    super(`TEST SETUP FAILED (not a security assertion): ${message}`);
    this.name = 'TestSetupError';
  }
}

export type TestIdentityKind = 'internal_manager' | 'ceo' | 'venue_manager' | 'staff' | 'org_admin';

export interface TestIdentity {
  kind: TestIdentityKind;
  organisationId: string;
  userId: string;
  email: string;
  password: string;
  roleKey: string;
  /** The workspace this identity operates inside (owner's own for managers, the creator's for staff/venue managers). */
  workspaceId: string | null;
  /** `manager_profile.id` (managers) or `staff_profile.id` (staff). */
  profileId: string | null;
  /** The application a real client would sign this identity into by default. */
  defaultApplication: ApplicationTarget;
}

export interface TestInfra {
  app: INestApplication;
  dataSource: DataSource;
  /** `rab_owner` connection — bootstrap-only writes (organisation, platform_admin). */
  adminDataSource: DataSource;
  tenantContext: TenantContextService;
  passwordHashing: PasswordHashingService;
}

/** Every factory method only needs the org id; suites that carry just an id can pass `{ id }`. */
export type OrgRef = Pick<Organisation, 'id'>;

export type PermissionSpec = 'production' | 'all' | readonly string[];

interface ProbeState {
  logins: number;
  loginFailures: number;
}
const probe = ((globalThis as unknown as { __RAB_TEST_PROBE__?: ProbeState }).__RAB_TEST_PROBE__ ??= { logins: 0, loginFailures: 0 });

const bootstrapContext = (organisationId: string, workspaceId: string | null = null) => ({
  organisationId,
  workspaceId,
  userId: randomUUID(),
  role: '',
});

export class TestIdentityFactory {
  /** One random password per factory (per suite run). Returned to callers on each identity; never a repository constant. */
  private readonly password = generateFixturePassword();

  /** P2.8 — the one real password every identity this factory instance creates shares, for tests exercising step-up reauth (`currentPassword`). */
  get testPassword(): string {
    return this.password;
  }

  constructor(private readonly infra: TestInfra) {}

  // ---------------------------------------------------------------- basics

  async createOrganisation(label = 'test'): Promise<Organisation> {
    const slug = `${label}-${randomUUID()}`;
    const result = await this.infra.adminDataSource.manager.insert(Organisation, { name: slug, slug });
    trackFixtureOrganisation(result.identifiers[0]!.id as string); // its workspaces' schemas are dropped when the file is done
    return this.infra.adminDataSource.manager.findOneByOrFail(Organisation, { id: result.identifiers[0]!.id as string });
  }

  /**
   * Reads catalogue rows; never creates them. This used to INSERT any missing key, which silently repaired exactly the
   * defect behind the recurring 403s (2026-10-15): migrations never created the catalogue, but every integration test
   * did, so no suite could see it. The catalogue is the migrations' job (PermissionCatalogueAndSystemRoleDefaults
   * 1786718000000); a missing key here means the test database was not built by the migration chain.
   */
  private async ensurePermissions(keys: readonly string[]): Promise<Permission[]> {
    const out: Permission[] = [];
    for (const key of keys) {
      const permission = await this.infra.dataSource.manager.findOne(Permission, { where: { key } });
      if (!permission) {
        throw new Error(`Permission "${key}" is missing from core.permission — the test database was not built by the migration chain (see PermissionCatalogueAndSystemRoleDefaults1786718000000).`);
      }
      out.push(permission);
    }
    return out;
  }

  private resolvePermissions(spec: PermissionSpec | undefined, production: readonly string[]): readonly string[] {
    if (!spec || spec === 'production') return production;
    if (spec === 'all') return Object.values(PermissionFlag);
    return spec;
  }

  /**
   * Find-or-create the CANONICAL role for this organisation (`core.role` is
   * `UNIQUE (organisation_id, key)`, so every identity of one kind in an org
   * shares one role, exactly as production does). If the role already exists
   * with a DIFFERENT permission set, throw rather than silently keeping or
   * widening it — two identities in one org that need different permissions
   * must be a deliberate, visible test-authoring decision.
   */
  async provisionRole(m: EntityManager, organisationId: string, key: string, name: string, permissionKeys: readonly string[]): Promise<Role> {
    const permissions = await this.ensurePermissions(permissionKeys);
    // Concurrent identity creation (e.g. a load test seeding staff in parallel) must not race the
    // find-then-insert below into a unique-key violation: serialise per (organisation, role key).
    // Transaction-scoped, so it is released when the caller's transaction commits and the next
    // caller then sees the committed role.
    await m.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`test-identity-role:${organisationId}:${key}`]);
    const existing = await m.findOne(Role, { where: { organisationId, key } });
    if (existing) {
      const current = await m
        .createQueryBuilder(RolePermission, 'rp')
        .innerJoin(Permission, 'p', 'p.id = rp.permission_id')
        .where('rp.role_id = :roleId', { roleId: existing.id })
        .select('p.key', 'key')
        .getRawMany<{ key: string }>();
      const have = new Set(current.map((r) => r.key));
      const want = new Set(permissionKeys);
      if (have.size !== want.size || [...want].some((k) => !have.has(k))) {
        throw new TestSetupError(
          `role "${key}" already exists in organisation ${organisationId} with a different permission set — ` +
            'two identities sharing one canonical role must share its permissions (pick a different organisation or the same permissions).',
        );
      }
      return existing;
    }
    const result = await m.insert(Role, { organisationId, key, name, isSystem: true });
    const role = await m.findOneByOrFail(Role, { id: result.identifiers[0]!.id as string });
    if (permissions.length) {
      await m.insert(
        RolePermission,
        permissions.map((permission) => ({ roleId: role.id, permissionId: permission.id, organisationId })),
      );
    }
    return role;
  }

  private async insertUser(m: EntityManager, organisationId: string, email: string, firstName: string, lastName: string, status: string): Promise<string> {
    const result = await m.insert(User, {
      organisationId,
      email,
      passwordHash: await this.infra.passwordHashing.hash(this.password),
      firstName,
      lastName,
      status: status as never,
    });
    return result.identifiers[0]!.id as string;
  }

  // ------------------------------------------------------------- managers

  /**
   * Internal Manager (`manager`) or CEO — owns a real `ManagerWorkspace`,
   * has a `ManagerProfile`, and can sign into every application.
   * `platformAdmin: true` additionally grants the platform-admin claim
   * (written via the owner connection, exactly like the bootstrap CLI).
   */
  async createInternalManager(
    org: OrgRef,
    opts: { permissions?: PermissionSpec; platformAdmin?: boolean; label?: string; type?: ManagerTypeType; workspace?: boolean; provision?: boolean } = {},
  ): Promise<TestIdentity> {
    const type = opts.type ?? ManagerType.INTERNAL;
    const def = ROLE_DEFS[type]!;
    const label = opts.label ?? (type === ManagerType.CEO ? 'ceo' : 'mgr');
    const email = `${label}-${randomUUID()}@example.test`;
    let userId!: string;
    let workspaceId: string | undefined;
    let profileId!: string;

    await this.infra.tenantContext.runInTenantContext(bootstrapContext(org.id), async (m) => {
      const role = await this.provisionRole(m, org.id, def.key, def.name, this.resolvePermissions(opts.permissions, def.permissions));
      userId = await this.insertUser(m, org.id, email, type === ManagerType.CEO ? 'Ceo' : 'Manager', 'Test', UserStatus.ACTIVE);
      await m.insert(UserRole, { userId, roleId: role.id, organisationId: org.id });
      if (opts.workspace !== false) {
        // `manager_workspace_write`'s WITH CHECK needs owner_user_id = current_uid():
        // rebind from this transaction's throwaway bootstrap identity to the real user.
        await m.query(`SELECT set_config('rab.user_id', $1, true)`, [userId]);
        const workspace = await m.save(ManagerWorkspace, {
          organisationId: org.id,
          ownerUserId: userId,
          name: `Test Workspace ${userId}`,
          subdomain: `test-${userId.slice(0, 8)}`,
          status: 'active',
        });
        workspaceId = workspace.id;
        // Part C1: the workspace gets its READY schema the way the product builds it (the server path,
        // core.provision_workspace, bound org + owner — same as ManagerWorkspaceService.create), so a suite runs on the same
        // routing as production with HWS on (the code default outside production). `provision: false` keeps a CREATING
        // workspace for suites about provisioning itself.
        if (opts.provision !== false) await provisionFixtureWorkspace(m, workspaceId);
      }
      // manager_profile: INSERT ... RETURNING must also pass the SELECT policy, which lets a profile through for its own user (user_id =
      // current_uid()) or for the bound workspace. Bind the new manager's identity, and its workspace when it has one, as the real caller does.
      await m.query(`SELECT set_config('rab.user_id', $1, true)`, [userId]);
      if (workspaceId) await m.query(`SELECT set_config('rab.workspace_id', $1, true)`, [workspaceId]);
      // `workspace: false` models a Manager who has not completed workspace onboarding yet.
      const profile = await m.query(
        `INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, $3, $4) RETURNING id`,
        [org.id, userId, type, workspaceId ?? null],
      );
      profileId = profile[0].id as string;
      if (workspaceId) await insertMembership(m, org.id, userId, workspaceId);
    });

    if (opts.platformAdmin) await this.grantPlatformAdmin(userId);

    return {
      kind: type === ManagerType.CEO ? 'ceo' : 'internal_manager',
      organisationId: org.id,
      userId,
      email,
      password: this.password,
      roleKey: def.key,
      workspaceId: workspaceId ?? null,
      profileId,
      defaultApplication: 'manager_web',
    };
  }

  /**
   * Owner decision 5 (payroll maker-checker): a SECOND Internal Manager (canonical `manager` role, `internal` profile) inside an
   * EXISTING workspace — the other payroll person who approves what `owner` prepared. Same role, profile and membership rows
   * as createInternalManager, but no workspace of its own.
   */
  async createWorkspaceCoManager(org: OrgRef, owner: Pick<TestIdentity, 'workspaceId'>, opts: { permissions?: PermissionSpec; label?: string } = {}): Promise<TestIdentity> {
    const def = ROLE_DEFS[ManagerType.INTERNAL]!;
    const workspaceId = owner.workspaceId;
    if (!workspaceId) throw new TestSetupError('createWorkspaceCoManager needs an owner with a workspace.');
    const email = `${opts.label ?? 'comgr'}-${randomUUID()}@example.test`;
    let userId!: string;
    let profileId!: string;
    await this.infra.tenantContext.runInTenantContext(bootstrapContext(org.id), async (m) => {
      const role = await this.provisionRole(m, org.id, def.key, def.name, this.resolvePermissions(opts.permissions, def.permissions));
      userId = await this.insertUser(m, org.id, email, 'Second', 'Approver', UserStatus.ACTIVE);
      await m.insert(UserRole, { userId, roleId: role.id, organisationId: org.id });
      await m.query(`SELECT set_config('rab.user_id', $1, true), set_config('rab.workspace_id', $2, true)`, [userId, workspaceId]);
      const profile = await m.query(`INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, $3, $4) RETURNING id`, [
        org.id,
        userId,
        ManagerType.INTERNAL,
        workspaceId,
      ]);
      profileId = profile[0].id as string;
      await insertMembership(m, org.id, userId, workspaceId);
    });
    return {
      kind: 'internal_manager',
      organisationId: org.id,
      userId,
      email,
      password: this.password,
      roleKey: def.key,
      workspaceId,
      profileId,
      defaultApplication: 'manager_web',
    };
  }

  /** N Internal Managers in ONE organisation sharing the canonical `manager` role; the first optionally a platform admin (what most abuse suites need for admin-only endpoints). */
  async createOrganisationWithManagers(
    count: number,
    opts: { permissions?: PermissionSpec; firstIsPlatformAdmin?: boolean; workspace?: boolean; label?: string } = {},
  ): Promise<{ organisation: Organisation; managers: TestIdentity[] }> {
    const organisation = await this.createOrganisation();
    const managers: TestIdentity[] = [];
    for (let i = 0; i < count; i++) {
      managers.push(
        await this.createInternalManager(organisation, {
          permissions: opts.permissions,
          workspace: opts.workspace,
          label: opts.label,
          platformAdmin: !!opts.firstIsPlatformAdmin && i === 0,
        }),
      );
    }
    return { organisation, managers };
  }

  createCeo(org: OrgRef, opts: { permissions?: PermissionSpec; platformAdmin?: boolean } = {}): Promise<TestIdentity> {
    return this.createInternalManager(org, { ...opts, type: ManagerType.CEO });
  }

  /** Org owner/admin — the production `org_admin` role key (every application), for suites about org-level administration. */
  async createOrgAdmin(org: OrgRef, opts: { permissions?: PermissionSpec; platformAdmin?: boolean } = {}): Promise<TestIdentity> {
    const email = `admin-${randomUUID()}@example.test`;
    let userId!: string;
    await this.infra.tenantContext.runInTenantContext(bootstrapContext(org.id), async (m) => {
      const role = await this.provisionRole(m, org.id, 'org_admin', 'Org Admin', this.resolvePermissions(opts.permissions, []));
      userId = await this.insertUser(m, org.id, email, 'Org', 'Admin', UserStatus.ACTIVE);
      await m.insert(UserRole, { userId, roleId: role.id, organisationId: org.id });
    });
    if (opts.platformAdmin) await this.grantPlatformAdmin(userId);
    return { kind: 'org_admin', organisationId: org.id, userId, email, password: this.password, roleKey: 'org_admin', workspaceId: null, profileId: null, defaultApplication: 'manager_web' };
  }

  /** Written via `rab_owner`: `platform_admin`'s write policy needs an ACTING admin, impossible for a first grant — same as the real bootstrap CLI. */
  /**
   * Gives an existing account an email that is ALREADY used by a live account in another organisation — i.e. fabricates a
   * HISTORICAL cross-organisation duplicate, the kind that predates `EmailUniqueAcrossOrganisationsForNewAccounts1786717400000`.
   * The live trigger refuses to create one (that is the policy), so the fixture is written as `rab_owner` with triggers off for
   * this single statement (`session_replication_role = replica`, transaction-local). Only for suites about legacy data.
   */
  async makeHistoricalDuplicateEmail(userId: string, email: string): Promise<void> {
    await this.infra.adminDataSource.transaction(async (m) => {
      await m.query(`SET LOCAL session_replication_role = replica`);
      await m.query(`UPDATE core."user" SET email = $2 WHERE id = $1`, [userId, email]);
    });
  }

  /**
   * Owner decision 101: an EXPLICIT per-user `grant` of `manager.manage` — what a workspace-less caller (a CEO with no
   * workspace) needs for the organisation-admin routes; the CEO role's default flag does not count.
   */
  async grantExplicitOrgAdmin(identity: Pick<TestIdentity, 'userId' | 'organisationId'>): Promise<void> {
    await this.infra.adminDataSource.manager.query(
      `INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect)
       SELECT $1, id, $2, 'grant' FROM core.permission WHERE key = 'manager.manage'`,
      [identity.userId, identity.organisationId],
    );
  }

  async grantPlatformAdmin(userId: string): Promise<void> {
    await this.infra.adminDataSource.manager.query(`INSERT INTO core.platform_admin (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`, [userId]);
  }

  // -------------------------------------------------------- venue manager

  /**
   * Venue Manager: `venue_manager` role, `ManagerProfile(type VENUE)` inside
   * the owning Internal Manager's workspace. `venueIds` are assigned through
   * `manager_venue` under the owner's tenant context (same rows the real
   * assign-venue endpoint writes).
   */
  async createVenueManager(
    org: OrgRef,
    opts: { owner: TestIdentity; venueIds?: string[]; permissions?: PermissionSpec; label?: string },
  ): Promise<TestIdentity> {
    if (!opts.owner.workspaceId) throw new TestSetupError('createVenueManager needs an owner identity that has a workspace');
    const def = ROLE_DEFS[ManagerType.VENUE]!;
    const email = `${opts.label ?? 'venuemgr'}-${randomUUID()}@example.test`;
    let userId!: string;
    let profileId!: string;
    await this.infra.tenantContext.runInTenantContext(bootstrapContext(org.id, opts.owner.workspaceId), async (m) => {
      const role = await this.provisionRole(m, org.id, def.key, def.name, this.resolvePermissions(opts.permissions, def.permissions));
      userId = await this.insertUser(m, org.id, email, 'VenueMgr', 'Test', UserStatus.ACTIVE);
      await m.insert(UserRole, { userId, roleId: role.id, organisationId: org.id });
      const profile = await m.query(
        `INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, $3, $4) RETURNING id`,
        [org.id, userId, ManagerType.VENUE, opts.owner.workspaceId],
      );
      profileId = profile[0].id as string;
      await insertMembership(m, org.id, userId, opts.owner.workspaceId!);
    });
    for (const venueId of opts.venueIds ?? []) await this.assignVenue(org, opts.owner, profileId, venueId);
    return {
      kind: 'venue_manager',
      organisationId: org.id,
      userId,
      email,
      password: this.password,
      roleKey: def.key,
      workspaceId: opts.owner.workspaceId,
      profileId,
      defaultApplication: 'venue_manager_app',
    };
  }

  async assignVenue(org: OrgRef, owner: TestIdentity, managerProfileId: string, venueId: string): Promise<void> {
    await this.infra.tenantContext.runInTenantContext(
      { organisationId: org.id, workspaceId: owner.workspaceId, userId: owner.userId, role: '' },
      (m) =>
        // Part C2: qualified through the binder's schema (the owner's workspace schema with HWS on, core with it off).
        m.query(`INSERT INTO ${businessTables(m).manager_venue} (organisation_id, manager_profile_id, venue_id, workspace_id) VALUES ($1, $2, $3, $4)`, [
          org.id,
          managerProfileId,
          venueId,
          owner.workspaceId,
        ]),
    );
  }

  // ---------------------------------------------------------------- staff

  /** Staff: `staff` role (production permission set), `StaffProfile` created by and inside the owner's workspace. */
  async createStaff(org: OrgRef, opts: { owner: Pick<TestIdentity, 'userId' | 'workspaceId'>; permissions?: PermissionSpec; label?: string; status?: string }): Promise<TestIdentity> {
    if (!opts.owner.workspaceId) throw new TestSetupError('createStaff needs an owner identity that has a workspace');
    const email = `${opts.label ?? 'staff'}-${randomUUID()}@example.test`;
    let userId!: string;
    let profileId!: string;
    await this.infra.tenantContext.runInTenantContext(bootstrapContext(org.id, opts.owner.workspaceId), async (m) => {
      const role = await this.provisionRole(m, org.id, STAFF_ROLE_KEY, 'Staff', this.resolvePermissions(opts.permissions, STAFF_ROLE_PERMISSIONS));
      userId = await this.insertUser(m, org.id, email, 'Staff', 'Member', opts.status ?? UserStatus.ACTIVE);
      await m.insert(UserRole, { userId, roleId: role.id, organisationId: org.id });
    });
    // The Staff profile is written as the owning Manager, as the product does: staff_profile INSERT requires a non-venue
    // manager in the workspace (staff_profile_insert). The bootstrap context is not a manager and must not create Staff.
    await this.infra.tenantContext.runInTenantContext({ organisationId: org.id, workspaceId: opts.owner.workspaceId, userId: opts.owner.userId, role: '' }, async (m) => {
      const profile = await m.query(
        // Part C2: qualified through the binder's schema, like the product's own write.
        `INSERT INTO ${businessTables(m).staff_profile} (organisation_id, user_id, staff_ref, created_by, workspace_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [org.id, userId, `STF-${randomUUID().slice(0, 8)}`, opts.owner.userId, opts.owner.workspaceId],
      );
      profileId = profile[0].id as string;
    });
    await this.infra.tenantContext.runInTenantContext(bootstrapContext(org.id, opts.owner.workspaceId), async (m) => {
      await insertMembership(m, org.id, userId, opts.owner.workspaceId!);
    });
    return {
      kind: 'staff',
      organisationId: org.id,
      userId,
      email,
      password: this.password,
      roleKey: STAFF_ROLE_KEY,
      workspaceId: opts.owner.workspaceId,
      profileId,
      defaultApplication: 'staff_app',
    };
  }

  // ---------------------------------------------------------------- login

  /**
   * The real login request a real client of this kind makes. Staff and Venue
   * Manager use the mobile platform header (server derives `staff_app` /
   * `venue_manager_app` from the account's real roles); Internal
   * Manager/CEO/org admin sign into the web console (default `manager_web`).
   * `applicationTarget` sends an explicit target instead — used to exercise
   * an Internal Manager's deliberate multi-app access, or to prove a role is
   * DENIED an app it must not reach.
   */
  loginRaw(
    identity: Pick<TestIdentity, 'kind' | 'email' | 'password'>,
    opts: { applicationTarget?: ApplicationTarget; email?: string; password?: string; mobile?: boolean } = {},
  ) {
    const req = request(this.infra.app.getHttpServer()).post('/rest/v1/auth/login');
    const mobileClient = identity.kind === 'staff' || identity.kind === 'venue_manager';
    // `mobile: true` forces the mobile platform header (the API then returns the refresh token in the body, as the real app receives it).
    if ((mobileClient && !opts.applicationTarget) || opts.mobile) req.set('x-client-platform', 'mobile');
    const body: Record<string, unknown> = { email: opts.email ?? identity.email, password: opts.password ?? identity.password };
    if (opts.applicationTarget) body.applicationTarget = opts.applicationTarget;
    return req.send(body);
  }

  /** Returns the access token, or throws `TestSetupError` — never a bare `expect` failure that looks like a security assertion. */
  async login(
    identity: Pick<TestIdentity, 'kind' | 'email' | 'password'> & Partial<Pick<TestIdentity, 'roleKey' | 'defaultApplication'>>,
    opts: { applicationTarget?: ApplicationTarget } = {},
  ): Promise<string> {
    const res = await this.loginRaw(identity, opts);
    if (res.status !== 200) {
      probe.loginFailures++;
      const target = opts.applicationTarget ?? identity.defaultApplication ?? '(default for kind)';
      throw new TestSetupError(
        `login as ${identity.kind} (role "${identity.roleKey ?? 'unknown'}", application ${target}) returned ${res.status} ` +
          `${JSON.stringify(res.body?.code ?? res.body?.message ?? res.body)}. ` +
          'This suite never reached its assertions — fix the identity, do not loosen application access.',
      );
    }
    probe.logins++;
    return res.body.accessToken as string;
  }

  /**
   * AS-12 (owner H86): Admin Inspect needs the admin's `can_impersonate` AND their own two-factor. For a suite whose
   * subject is something else that it reads through Admin Inspect: sets `can_impersonate = true` on the (already
   * granted) active platform-admin row, enrols an authenticator through the real routes (code of step -1), and signs in
   * again through the challenge with a recovery code. Returns that fresh, two-factor session's access token and the
   * secret. Never used by the suites that test the H86 refusals themselves.
   */
  async loginInspectReady(
    identity: Pick<TestIdentity, 'kind' | 'email' | 'password' | 'userId'> & Partial<Pick<TestIdentity, 'roleKey' | 'defaultApplication'>>,
  ): Promise<{ token: string; secret: Buffer }> {
    const [row] = await this.infra.adminDataSource.manager.query(
      `UPDATE core.platform_admin SET can_impersonate = true WHERE user_id = $1 AND revoked_at IS NULL RETURNING can_impersonate`,
      [identity.userId],
    );
    if (row?.[0]?.can_impersonate !== true && row?.can_impersonate !== true) {
      throw new TestSetupError('loginInspectReady: the identity is not an active platform admin (grant it first)');
    }
    const http = () => request(this.infra.app.getHttpServer());
    const first = await this.login(identity, { applicationTarget: 'manager_web' });
    const started = await http().post('/rest/v1/auth/mfa/enrolment').set('Authorization', `Bearer ${first}`).send({ currentPassword: identity.password });
    if (started.status !== 200) throw new TestSetupError(`loginInspectReady: enrolment start returned ${started.status} ${JSON.stringify(started.body)}`);
    const secret = secretFromOtpauth(started.body.otpauthUri as string);
    const confirmed = await http().post('/rest/v1/auth/mfa/enrolment/confirm').set('Authorization', `Bearer ${first}`).send({ code: codeAt(secret, -1) });
    if (confirmed.status !== 200) throw new TestSetupError(`loginInspectReady: enrolment confirm returned ${confirmed.status} ${JSON.stringify(confirmed.body)}`);
    const challenged = await this.loginRaw(identity, { applicationTarget: 'manager_web' });
    if (challenged.status !== 409 || !challenged.body?.challengeToken) {
      throw new TestSetupError(`loginInspectReady: expected the two-factor challenge, got ${challenged.status} ${JSON.stringify(challenged.body)}`);
    }
    const verified = await http()
      .post('/rest/v1/auth/mfa/challenge/verify')
      .set('Origin', 'http://localhost:5173')
      .send({ challengeToken: challenged.body.challengeToken, code: (confirmed.body.recoveryCodes as string[])[0] });
    if (verified.status !== 200) throw new TestSetupError(`loginInspectReady: challenge verify returned ${verified.status} ${JSON.stringify(verified.body)}`);
    probe.logins++;
    return { token: verified.body.accessToken as string, secret };
  }

  /** Access + refresh token as a mobile client receives them (refresh token in the JSON body). */
  async loginTokens(
    identity: Pick<TestIdentity, 'kind' | 'email' | 'password'> & Partial<Pick<TestIdentity, 'roleKey' | 'defaultApplication'>>,
    opts: { applicationTarget?: ApplicationTarget } = {},
  ): Promise<{ accessToken: string; refreshToken: string }> {
    // The mobile header alone would derive `staff_app`/`venue_manager_app`; managers keep their console target explicitly
    // so manager-only routes still accept the token while the refresh token comes back in the body.
    const managerKind = identity.kind === 'internal_manager' || identity.kind === 'ceo' || identity.kind === 'org_admin';
    const applicationTarget = opts.applicationTarget ?? (managerKind ? 'manager_web' : undefined);
    const res = await this.loginRaw(identity, { applicationTarget, mobile: true });
    if (res.status !== 200) {
      probe.loginFailures++;
      throw new TestSetupError(
        `login (mobile) as ${identity.kind} returned ${res.status} ${JSON.stringify(res.body?.code ?? res.body?.message ?? res.body)}. This suite never reached its assertions.`,
      );
    }
    probe.logins++;
    return { accessToken: res.body.accessToken as string, refreshToken: res.body.refreshToken as string };
  }

  /**
   * Lane D (M10-2): a REAL signed-in session for direct service calls on a step-up-gated operation. Signs in over HTTP
   * (manager_web), which records the sign-in step-up grant for that new session, and returns the AuthContext the guard
   * would build (`sessionId` = the access token's `sid`). The grant lasts AUTH_STEP_UP_WINDOW_SECONDS — call this right
   * before the operation, never in a long `beforeAll`.
   */
  async signedInContext(
    identity: Pick<TestIdentity, 'kind' | 'email' | 'password' | 'userId' | 'organisationId' | 'workspaceId'> & Partial<Pick<TestIdentity, 'roleKey' | 'defaultApplication'>>,
  ): Promise<{ organisationId: string; workspaceId: string | null; userId: string; role: string; sessionId: string; applicationTarget: ApplicationTarget }> {
    const token = await this.login(identity, { applicationTarget: 'manager_web' });
    const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { sid?: string };
    if (!payload.sid) throw new TestSetupError('signedInContext: the access token carries no sid');
    return { organisationId: identity.organisationId, workspaceId: identity.workspaceId, userId: identity.userId, role: '', sessionId: payload.sid, applicationTarget: 'manager_web' };
  }

  /** For suites that only carry an email (their own seed helpers return one): same real login path, same loud failure. */
  loginByEmail(email: string, kind: TestIdentityKind = 'internal_manager', opts: { applicationTarget?: ApplicationTarget } = {}): Promise<string> {
    return this.login({ kind, email, password: this.password }, opts);
  }
}

/** Convenience for suites that build their own infra object in `beforeAll`. */
export function createTestIdentityFactory(infra: TestInfra): TestIdentityFactory {
  return new TestIdentityFactory(infra);
}
