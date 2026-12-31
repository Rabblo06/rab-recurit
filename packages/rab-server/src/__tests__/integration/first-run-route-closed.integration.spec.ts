import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { createAdminDataSource } from './helpers/admin-datasource';

const describeIfDb = integrationTestDatabaseReady() ? describe : describe.skip;

/**
 * The first-run route over HTTP on an install that is NOT empty (owner H66/H90 (a), §117 abuse cases 2, 5 and 10), through
 * the real AppModule: guards, the global validation pipe, the exception filter. The open path needs an empty database and
 * lives in first-run-platform-admin.integration.spec.ts (disposable databases).
 *
 * beforeAll makes sure the shared database holds at least one organisation, so the route is closed whatever ran before.
 * Few POSTs on purpose: the route throttle allows 5 per minute per IP.
 */
describeIfDb('first-run route on a non-empty install (HTTP)', () => {
  let app: INestApplication;
  let admin: DataSource;
  const http = () => request(app.getHttpServer());
  const STRONG = 'Correct-Horse-42-battery';
  const BODY = { email: 'stranger@example.test', firstName: 'Eve', lastName: 'Stranger', organisationName: 'Takeover Ltd', password: STRONG };

  const firstRunRows = async () =>
    (
      await admin.query<Array<{ n: number }>>(
        `SELECT (SELECT count(*) FROM core."user" WHERE email = $1)::int
              + (SELECT count(*) FROM core.audit_log WHERE metadata->>'via' IN ('first_run', 'first_run_signup'))::int AS n`,
        [BODY.email],
      )
    )[0]!.n;

  beforeAll(async () => {
    admin = createAdminDataSource();
    await admin.initialize();
    await admin.query(`INSERT INTO core.organisation (name, slug) SELECT 'First-run closed fixture', 'first-run-closed-fixture' WHERE NOT EXISTS (SELECT 1 FROM core.organisation)`);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await admin?.destroy();
  });

  it('abuse case 10: GET answers exactly { open: false } (no count, no email, nothing else)', async () => {
    const res = await http().get('/rest/v1/auth/first-run');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ open: false });
  });

  it('abuse case 2: POST → 404 with the same body as an unknown route; nothing written', async () => {
    const before = await firstRunRows();
    const closed = await http().post('/rest/v1/auth/first-run').send(BODY);
    const unknown = await http().post('/rest/v1/auth/first-run-unknown').send(BODY);
    expect(closed.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(closed.body).toEqual({ ...unknown.body, message: String(unknown.body.message).replace('/rest/v1/auth/first-run-unknown', '/rest/v1/auth/first-run') });
    expect(closed.body).toEqual({ statusCode: 404, error: 'Not Found', message: 'Cannot POST /rest/v1/auth/first-run' });
    expect(await firstRunRows()).toBe(before);
  });

  it('abuse case 5: a body with organisationId / isPlatformAdmin → 400 before the service runs; nothing written', async () => {
    const before = await firstRunRows();
    const res = await http().post('/rest/v1/auth/first-run').send({ ...BODY, organisationId: '00000000-0000-0000-0000-000000000001', isPlatformAdmin: true });
    expect(res.status).toBe(400);
    expect(await firstRunRows()).toBe(before);
  });

  it('a forged cross-site POST (untrusted Origin) is refused before anything else', async () => {
    const before = await firstRunRows();
    const res = await http().post('/rest/v1/auth/first-run').set('Origin', 'https://evil.example').send(BODY);
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Untrusted origin.');
    expect(await firstRunRows()).toBe(before);
  });
});
