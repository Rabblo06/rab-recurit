import 'reflect-metadata';
import { INestApplication, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { AuthContext } from '../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { RoleService } from '../../modules/identity/services/role.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * BUG-032 / H78: Settings → Members → Roles lists roles and holder counts of the caller's organisation only, with the
 * organisation named in the statements themselves (layer 3) as well as by RLS (layer 4). Org B is given MORE roles and
 * MORE holders than org A (a custom role held by two Staff, plus two Staff on its staff role); org A's Manager must see
 * exactly org A's roles and org A's counts, and org B's role is a 404 by id. Real PostgreSQL with RLS on (crewflow_app).
 *
 * This suite cannot tell layer 3 from layer 4 (RLS hides org B's rows either way); that the predicate itself is in each
 * statement, bound to the verified organisation, is pinned by modules/identity/__tests__/role-service-org-pin.spec.ts
 * (the SF-6 pattern).
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(240_000);

describeIfDb('role list and holder counts are the caller organisation only (BUG-032, H78)', () => {
  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  let tenantContext: TenantContextService;
  let roles: RoleService;
  let managerA: TestIdentity;
  let staffA: TestIdentity;
  let managerB: TestIdentity;
  let extraRoleB: string;

  const ctxOf = (i: TestIdentity): AuthContext => ({ organisationId: i.organisationId, workspaceId: i.workspaceId, userId: i.userId, role: '' });
  const roleIdsOf = async (organisationId: string) =>
    ((await owner.query(`SELECT id FROM core.role WHERE organisation_id = $1`, [organisationId])) as Array<{ id: string }>).map((r) => r.id);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    tenantContext = moduleRef.get(TenantContextService);
    roles = moduleRef.get(RoleService);
    factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource: owner,
      tenantContext,
      passwordHashing: moduleRef.get(PasswordHashingService),
    });

    // Org A: one Manager (workspace owner) and one Staff member.
    [managerA] = (await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'h78a' })).managers as [TestIdentity];
    staffA = await factory.createStaff({ id: managerA.organisationId }, { owner: managerA, label: 'h78a-staff' });

    // Org B: one Manager, two Staff, and an extra custom role in B's workspace held by both Staff.
    [managerB] = (await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'h78b' })).managers as [TestIdentity];
    const staffB = [
      await factory.createStaff({ id: managerB.organisationId }, { owner: managerB, label: 'h78b-staff1' }),
      await factory.createStaff({ id: managerB.organisationId }, { owner: managerB, label: 'h78b-staff2' }),
    ];
    const suffix = randomUUID().slice(0, 8);
    await tenantContext.runInTenantContext(ctxOf(managerB), async (m) => {
      const [row] = await m.query<Array<{ id: string }>>(
        `INSERT INTO core.role (organisation_id, workspace_id, key, name, is_system, assignable_to_members) VALUES ($1, $2, $3, $4, false, true) RETURNING id`,
        [managerB.organisationId, managerB.workspaceId, `custom_h78_b_${suffix}`, `H78 B ${suffix}`],
      );
      extraRoleB = row!.id;
      for (const s of staffB) {
        await m.query(`INSERT INTO core.user_role (user_id, role_id, organisation_id) VALUES ($1, $2, $3)`, [s.userId, extraRoleB, managerB.organisationId]);
      }
    });
  });

  afterAll(async () => {
    await app?.close();
    await owner?.destroy();
  });

  it("the fixture is real: org B's Manager sees B's extra role with its two holders and two Staff on B's staff role", async () => {
    const list = await roles.list(ctxOf(managerB));
    const byId = new Map(list.map((r) => [r.id, r]));
    expect(byId.get(extraRoleB)?.assignedUserCount).toBe(2);
    expect(list.find((r) => r.key === 'staff')?.assignedUserCount).toBe(2);
    expect(list.find((r) => r.key === managerB.roleKey)?.assignedUserCount).toBe(1);
  });

  it("ABUSE: org A's list is exactly org A's roles, none of org B's, with org A's counts only", async () => {
    const list = await roles.list(ctxOf(managerA));
    const ids = list.map((r) => r.id);
    const orgARoles = await roleIdsOf(managerA.organisationId);
    const orgBRoles = await roleIdsOf(managerB.organisationId);
    expect(orgBRoles).toContain(extraRoleB);
    expect(new Set(ids)).toEqual(new Set(orgARoles));
    for (const id of orgBRoles) expect(ids).not.toContain(id);
    // Counts: org A's workspace has one Manager and one Staff member; org B's four holders never appear.
    expect(list.find((r) => r.key === managerA.roleKey)?.assignedUserCount).toBe(1);
    expect(list.find((r) => r.key === staffA.roleKey)?.assignedUserCount).toBe(1);
    expect(list.reduce((sum, r) => sum + r.assignedUserCount, 0)).toBe(2);
  });

  it("ABUSE: org A's role detail lists org A's holders only, and org B's role is a 404 by id (never a 403)", async () => {
    const staffRoleA = (await roles.list(ctxOf(managerA))).find((r) => r.key === staffA.roleKey)!;
    const detail = await roles.get(ctxOf(managerA), staffRoleA.id);
    expect(detail.members.map((m) => m.userId)).toEqual([staffA.userId]);
    expect(detail.assignedUserCount).toBe(1);
    await expect(roles.get(ctxOf(managerA), extraRoleB)).rejects.toBeInstanceOf(NotFoundException);
    await expect(roles.getDefinition(ctxOf(managerA), extraRoleB)).rejects.toBeInstanceOf(NotFoundException);
  });
});
