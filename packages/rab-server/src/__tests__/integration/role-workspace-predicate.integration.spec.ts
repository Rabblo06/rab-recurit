import 'reflect-metadata';
import { INestApplication, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { AuthContext } from '../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { RoleDefinitionDto } from '../../modules/identity/dto/role-definition.dto';
import { RoleService } from '../../modules/identity/services/role.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * H78 workspace follow-up (owner 26 Dec 17:40; SQL-REVIEW §114): two workspaces in ONE organisation. Workspace 2 has a
 * custom role held by two of its Staff. Workspace 1's Manager sees the organisation-wide roles and its own workspace's,
 * never workspace 2's role or its holders, and workspace 2's role is a 404 (never a 403 or a 409) for get,
 * getDefinition, update and delete, through the service and over HTTP. Control: workspace 2's Manager does see it.
 * Real PostgreSQL with RLS on (crewflow_app).
 *
 * Like role-list-org-predicate, this suite cannot tell layer 3 from layer 4 (role_tenant already hides another
 * workspace's custom roles); that the workspace predicate is in the statement itself, bound to the session workspace, is
 * pinned by modules/identity/__tests__/role-service-org-pin.spec.ts.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(240_000);

describeIfDb('role reads name the caller workspace (H78 workspace follow-up)', () => {
  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  let tenantContext: TenantContextService;
  let roles: RoleService;
  let manager1: TestIdentity;
  let manager2: TestIdentity;
  let role1: string;
  let role2: string;

  const ctxOf = (i: TestIdentity): AuthContext => ({ organisationId: i.organisationId, workspaceId: i.workspaceId, userId: i.userId, role: '' });
  const dto = { name: 'Taken over', assignableToMembers: true, readAllObjects: false, objects: [] } as unknown as RoleDefinitionDto;

  const insertCustomRole = (i: TestIdentity, label: string) =>
    tenantContext.runInTenantContext(ctxOf(i), async (m) => {
      const suffix = randomUUID().slice(0, 8);
      const [row] = await m.query<Array<{ id: string }>>(
        `INSERT INTO core.role (organisation_id, workspace_id, key, name, is_system, assignable_to_members) VALUES ($1, $2, $3, $4, false, true) RETURNING id`,
        [i.organisationId, i.workspaceId, `custom_h78ws_${label}_${suffix}`, `H78 ${label} ${suffix}`],
      );
      return row!.id;
    });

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

    // One organisation, two Managers, each the owner of their own workspace.
    [manager1, manager2] = (await factory.createOrganisationWithManagers(2, { permissions: 'production', workspace: true, label: 'h78ws' })).managers as [
      TestIdentity,
      TestIdentity,
    ];
    expect(manager1.organisationId).toBe(manager2.organisationId);
    expect(manager1.workspaceId).not.toBe(manager2.workspaceId);

    role1 = await insertCustomRole(manager1, 'w1');
    role2 = await insertCustomRole(manager2, 'w2');
    const staff2 = [
      await factory.createStaff({ id: manager2.organisationId }, { owner: manager2, label: 'h78ws-staff1' }),
      await factory.createStaff({ id: manager2.organisationId }, { owner: manager2, label: 'h78ws-staff2' }),
    ];
    await tenantContext.runInTenantContext(ctxOf(manager2), async (m) => {
      for (const s of staff2) {
        await m.query(`INSERT INTO core.user_role (user_id, role_id, organisation_id) VALUES ($1, $2, $3)`, [s.userId, role2, manager2.organisationId]);
      }
    });
  });

  afterAll(async () => {
    await app?.close();
    await owner?.destroy();
  });

  it("the fixture is real: workspace 2's Manager sees workspace 2's role with its two holders, and not workspace 1's", async () => {
    const list = await roles.list(ctxOf(manager2));
    const byId = new Map(list.map((r) => [r.id, r]));
    expect(byId.get(role2)?.assignedUserCount).toBe(2);
    expect(byId.has(role1)).toBe(false);
    expect((await roles.get(ctxOf(manager2), role2)).members).toHaveLength(2);
  });

  it("ABUSE: workspace 1's list is the organisation-wide roles plus its own, never workspace 2's role or holders", async () => {
    const list = await roles.list(ctxOf(manager1));
    const ids = list.map((r) => r.id);
    const expected = (
      (await owner.query(`SELECT id FROM core.role WHERE organisation_id = $1 AND (workspace_id IS NULL OR workspace_id = $2)`, [
        manager1.organisationId,
        manager1.workspaceId,
      ])) as Array<{ id: string }>
    ).map((r) => r.id);
    expect(ids).toContain(role1);
    expect(ids).not.toContain(role2);
    expect(new Set(ids)).toEqual(new Set(expected));
    // Workspace 1 has one holder (its Manager); workspace 2's three never appear.
    expect(list.reduce((sum, r) => sum + r.assignedUserCount, 0)).toBe(1);
  });

  it("ABUSE: workspace 2's role is a 404 for workspace 1 on get and getDefinition (service and HTTP), never a 403", async () => {
    await expect(roles.get(ctxOf(manager1), role2)).rejects.toBeInstanceOf(NotFoundException);
    await expect(roles.getDefinition(ctxOf(manager1), role2)).rejects.toBeInstanceOf(NotFoundException);
    const token = await factory.login(manager1);
    for (const path of [`/rest/v1/roles/${role2}`, `/rest/v1/roles/${role2}/definition`]) {
      const res = await request(app.getHttpServer()).get(path).set('Authorization', `Bearer ${token}`);
      expect({ path, status: res.status }).toEqual({ path, status: 404 });
    }
    // Control: its own workspace's role reads.
    expect((await roles.getDefinition(ctxOf(manager1), role1)).id).toBe(role1);
  });

  it("ABUSE: workspace 1 cannot update or delete workspace 2's role, even with a fresh step-up: 404, and the role is unchanged", async () => {
    const ctx = await factory.signedInContext(manager1);
    await expect(roles.update(ctx, role2, dto)).rejects.toBeInstanceOf(NotFoundException);
    await expect(roles.delete(ctx, role2)).rejects.toBeInstanceOf(NotFoundException);
    const [row] = (await owner.query(`SELECT name, workspace_id FROM core.role WHERE id = $1`, [role2])) as Array<{ name: string; workspace_id: string }>;
    expect(row?.workspace_id).toBe(manager2.workspaceId);
    expect(row?.name).not.toBe(dto.name);
    expect(
      ((await owner.query(`SELECT count(*)::int AS n FROM core.user_role WHERE role_id = $1`, [role2])) as Array<{ n: number }>)[0]!.n,
    ).toBe(2);
  });
});
