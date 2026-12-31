import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * Security review F4 (0b branch): RoleService.assertRelationsInScopeTx validates the venue / job-role ids of a member role's
 * record filter against the table the TENANT TRANSACTION routes to (search_path: the caller's workspace schema; Part C4: the
 * only mode), never an explicit `core.` table:
 *  (a) an id of the caller's own workspace → the role is created (201);
 *  (b) an id of ANOTHER workspace (same organisation) → refused (400 INVALID_ROLE_DEFINITION), no probing;
 *  (c) an id that exists in no workspace → refused: the routed workspace table does not have it (§84 C5 dropped the legacy
 *      core copy that could once hold such an id).
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(240_000);

describeIfDb('member role record filters: relation ids are checked in the routed workspace table (F4)', () => {
  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  let managerA: TestIdentity;
  let managerB: TestIdentity;
  let tokenA: string;
  let tokenB: string;

  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const uniq = (label: string) => `${label} ${randomUUID().slice(0, 6)}`;
  const venue = async (token: string) => {
    const res = await http().post('/rest/v1/venues').set(bearer(token)).send({ name: uniq('F4 venue'), type: 'hotel' });
    if (res.status !== 201) throw new Error(`venue create failed: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.id as string;
  };
  const jobRole = async (token: string) => {
    const res = await http().post('/rest/v1/job-roles').set(bearer(token)).send({ name: uniq('F4 role'), defaultRatePence: 1300 });
    if (res.status !== 201) throw new Error(`job role create failed: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.id as string;
  };
  const role = (token: string, venueIds: string[], jobRoleIds: string[]) =>
    http()
      .post('/rest/v1/roles')
      .set(bearer(token))
      .send({
        name: uniq('F4'),
        assignableToMembers: true,
        readAllObjects: false,
        objects: [
          ...(venueIds.length ? [{ object: 'venue', read: 'grant', recordFilter: { op: 'and', conditions: [{ field: 'name', operator: 'in', value: venueIds }] } }] : []),
          ...(jobRoleIds.length ? [{ object: 'staff', read: 'grant', recordFilter: { op: 'and', conditions: [{ field: 'jobRole', operator: 'in', value: jobRoleIds }] } }] : []),
        ],
      });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource: owner,
      tenantContext: moduleRef.get(TenantContextService),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
    const seeded = await factory.createOrganisationWithManagers(2, { permissions: 'production', workspace: true, label: 'f4' });
    [managerA, managerB] = seeded.managers as [TestIdentity, TestIdentity];
    tokenA = await factory.login(managerA);
    tokenB = await factory.login(managerB);
  });

  afterAll(async () => {
    await app?.close();
    await owner?.destroy();
  });

  it("own-workspace ids accepted; another workspace's refused; an id in no workspace refused", async () => {
      // The fixtures built each workspace READY on the server path at creation (Part C1); requests route to it.
      const statusOf = async (id: string) => ((await owner.query(`SELECT status FROM core.workspace_schema_registry WHERE workspace_id = $1`, [id])) as Array<{ status: string }>)[0]?.status;
      for (const m of [managerA, managerB]) expect(await statusOf(m.workspaceId!)).toBe('READY');
      const [vA, vB, jA, jB] = [await venue(tokenA), await venue(tokenB), await jobRole(tokenA), await jobRole(tokenB)];
      // (a) the caller's own workspace
      expect((await role(tokenA, [vA], [])).status).toBe(201);
      expect((await role(tokenA, [], [jA])).status).toBe(201);
      // (b) another workspace of the same organisation: refused, the same answer as a missing id
      for (const res of [await role(tokenA, [vB], []), await role(tokenA, [], [jB])]) {
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INVALID_ROLE_DEFINITION');
      }
      // (c) an id that exists in no workspace (§84 C5: the legacy core copy that could hold one is gone): the same refusal.
      {
        const res = await role(tokenA, [randomUUID()], []);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INVALID_ROLE_DEFINITION');
      }
  });
});
