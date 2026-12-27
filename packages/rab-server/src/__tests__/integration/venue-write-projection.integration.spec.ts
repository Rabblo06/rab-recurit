import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * BUG-035: a venue returned by a write (create, update, archive, restore) gets the same member-access projection as GET,
 * so every caller gets one response shape and a write can never return a field the caller's roles hide. Today a custom
 * workspace-member cannot write venues at all (the database refuses venue.create / venue.edit on a member role, pinned
 * below), so for every real caller the projection is the identity; the restricted case is covered by the unit spec
 * venue-write-projection.spec.ts. Real PostgreSQL (crewflow_app, FORCE RLS), the real AppModule.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

describeIfDb('BUG-035: venue write responses use the read projection (integration)', () => {
  jest.setTimeout(180_000);

  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  let manager: TestIdentity;
  let managerToken: string;

  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const uniq = (label: string) => `${label} ${randomUUID().slice(0, 6)}`;
  const CONTACT = { name: 'Site Lead', phone: '+447700900456' };
  const pgCode = (e: unknown) => (e as { driverError?: { code?: string }; code?: string })?.driverError?.code ?? (e as { code?: string })?.code;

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
    const seeded = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'b035' });
    manager = seeded.managers[0]!;
    managerToken = await factory.login(manager);
  });

  afterAll(async () => {
    await app?.close();
    await owner?.destroy();
  });

  it('create, update, archive and restore answer with exactly the fields GET returns (contact included for the manager)', async () => {
    const created = await http().post('/rest/v1/venues').set(bearer(managerToken)).send({ name: uniq('Owner venue'), type: 'hotel', contact: CONTACT });
    expect(created.status).toBe(201);
    expect(created.body.contact).toEqual(CONTACT);
    const id = created.body.id as string;
    const keysOfGet = async () => Object.keys((await http().get(`/rest/v1/venues/${id}`).set(bearer(managerToken))).body).sort();
    expect(Object.keys(created.body).sort()).toEqual(await keysOfGet());

    const updated = await http().patch(`/rest/v1/venues/${id}`).set(bearer(managerToken)).send({ name: uniq('Renamed') });
    expect(updated.status).toBe(200);
    expect(updated.body.contact).toEqual(CONTACT);
    expect(Object.keys(updated.body).sort()).toEqual(await keysOfGet());

    for (const action of ['archive', 'restore']) {
      const res = await http().post(`/rest/v1/venues/${id}/${action}`).set(bearer(managerToken)).send({});
      expect([action, res.status < 300]).toEqual([action, true]);
      expect(Object.keys(res.body).sort()).toEqual(await keysOfGet());
    }
  });

  it('precondition: a workspace-member role can never hold venue.create or venue.edit (the database refuses), so members never reach a venue write', async () => {
    const role = await http()
      .post('/rest/v1/roles')
      .set(bearer(managerToken))
      .send({ name: uniq('Venue reader'), assignableToMembers: true, readAllObjects: false, objects: [{ object: 'venue', read: 'grant' }] });
    expect(role.status).toBe(201);
    for (const key of ['venue.create', 'venue.edit']) {
      const err = await owner
        .query(`INSERT INTO core.role_permission (organisation_id, role_id, permission_id) SELECT $1, $2, id FROM core.permission WHERE key = $3`, [manager.organisationId, role.body.id, key])
        .catch((e: unknown) => e);
      expect([key, pgCode(err)]).toEqual([key, '23514']);
    }
  });
});
