import 'reflect-metadata';
import { NotificationType } from '@rab/shared';
import { INestApplication, RequestMethod, Type } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { DiscoveryModule, DiscoveryService, MetadataScanner } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { NotificationService } from '../../modules/notification/services/notification.service';
import { Venue } from '../../modules/venue/entities/venue.entity';
import { createAdminDataSource } from './helpers/admin-datasource';
import { businessTable } from './helpers/hws-fixtures';
import { TestIdentityFactory } from './helpers/test-identities';

/**
 * Staff app contract, LIVE (owner decision Q15f: PR #287's contract tests, re-done on top of #638's static extractor).
 *
 * The contract (what the Staff app parses) lives in tools/api-breaking-changes/staff-app-contract.cjs, which also checks
 * it statically against the OpenAPI document tools/api-breaking-changes/extract-openapi.cjs reads from this source. This
 * suite closes the gap between both and the running server:
 *
 *  1. The document describes exactly the API the real AppModule serves: every live route is an operation of the
 *     document and every operation is a live route (the extractor reads controller classes from the source; this proves
 *     they are the ones registered).
 *  2. The contract endpoints answer real requests, made the way the Flutter app makes them (X-Client-Platform: mobile,
 *     X-Client-Capabilities, a Staff app token), with bodies that validate against the contract schema AND against the
 *     document's response schema for that operation. A renamed, retyped or dropped field the app relies on fails here,
 *     before an installed app breaks; so does a document that no longer tells the truth about a response.
 *
 * GATED: runs only when STAFF_APP_CONTRACT_OPENAPI names the extracted document (ci-server.yaml `staff-app-contract`, a
 * job outside the required ci-server gate, extracts it first). Without it the suite is skipped, as in the sharded `test`
 * job: the extractor builds a TypeScript program of the whole server, too heavy for the in-band shards.
 */
const DOCUMENT_FILE = process.env.STAFF_APP_CONTRACT_OPENAPI;
const RUN = integrationTestDatabaseReady() && Boolean(DOCUMENT_FILE);
const describeIfContract = RUN ? describe : describe.skip;

type Schema = Record<string, unknown>;
interface OpenApiOperation {
  responses?: Record<string, { content?: Record<string, { schema?: Schema }> }>;
}
interface OpenApiDocument {
  openapi: string;
  paths: Record<string, Record<string, OpenApiOperation>>;
  components: { schemas: Record<string, Schema> };
}
interface StaffAppContract {
  CONTRACT_COMPONENTS: Record<string, Schema>;
  CONTRACT_RESPONSES: Record<string, { status: string; public?: boolean; schema: Schema }>;
  UNTYPED_IN_DOCUMENT: Record<string, string>;
  violations(schemas: Record<string, Schema>, schema: Schema, value: unknown, at?: string, opts?: { exclusiveOneOf?: boolean }): string[];
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const contract = require(path.join(__dirname, '..', '..', '..', '..', '..', 'tools', 'api-breaking-changes', 'staff-app-contract.cjs')) as StaffAppContract;

/** `GET /rest/v1/staff/{id}` keys of every route the live application registers (extract-openapi.cjs's path rules). */
function liveOperations(moduleRef: TestingModule): string[] {
  const scanner = new MetadataScanner();
  const out = new Set<string>();
  const join = (...parts: string[]) =>
    `/${parts.filter(Boolean).join('/')}`
      .replace(/\/+/g, '/')
      .replace(/(.)\/$/, '$1')
      .replace(/:([A-Za-z0-9_]+)\??/g, '{$1}');
  for (const wrapper of moduleRef.get(DiscoveryService).getControllers()) {
    const controller = wrapper.metatype as Type<unknown> | undefined;
    if (!controller) continue;
    const bases = ([] as string[]).concat((Reflect.getMetadata(PATH_METADATA, controller) as string | string[] | undefined) ?? '');
    for (const method of scanner.getAllMethodNames(controller.prototype)) {
      const handler = (controller.prototype as Record<string, unknown>)[method] as object;
      const paths = Reflect.getMetadata(PATH_METADATA, handler) as string | string[] | undefined;
      if (paths === undefined) continue;
      const verb = RequestMethod[(Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined) ?? RequestMethod.GET];
      for (const base of bases.length ? bases : ['']) {
        for (const sub of ([] as string[]).concat(paths)) out.add(`${verb} ${join(base, sub)}`);
      }
    }
  }
  return [...out].sort();
}

describeIfContract('Staff app contract (live): the extracted document is the live API, and the app endpoints honour the contract and the document', () => {
  jest.setTimeout(300_000);

  const doc = (RUN ? JSON.parse(fs.readFileSync(DOCUMENT_FILE!, 'utf8')) : { paths: {}, components: { schemas: {} } }) as OpenApiDocument;
  let moduleRef: TestingModule;
  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  let staff: { email: string; password: string; token: string };
  const exercised = new Set<string>();
  const http = () => request(app.getHttpServer());
  // What packages/rab-mobile/lib/core/api/api_client.dart sends on every request.
  const APP_HEADERS = { 'X-Client-Platform': 'mobile', 'X-Client-Capabilities': 'mfa-verify,mfa-enrol' };
  const mobile = (token: string) => ({ ...APP_HEADERS, Authorization: `Bearer ${token}` });

  /** Validates a live response against the contract schema and against the document's schema for that operation. */
  function expectContract(operation: string, status: number, body: unknown): void {
    const entry = contract.CONTRACT_RESPONSES[operation];
    expect([operation, status]).toEqual([operation, Number(entry?.status)]);
    expect([operation, 'contract', contract.violations(contract.CONTRACT_COMPONENTS, entry!.schema, body)]).toEqual([operation, 'contract', []]);
    const [method, route] = operation.split(' ') as [string, string];
    const schema = doc.paths[route]?.[method.toLowerCase()]?.responses?.[String(status)]?.content?.['application/json']?.schema;
    if (contract.UNTYPED_IN_DOCUMENT[operation]) {
      // The static check (staff-app-contract.cjs) fails when a listed endpoint becomes typed; here it stays contract-only.
      expect([operation, schema === undefined]).toEqual([operation, true]);
    } else {
      expect([operation, schema === undefined ? 'the document has no JSON schema for this status' : 'schema']).toEqual([operation, 'schema']);
      // A TypeScript union is written as oneOf and its members may overlap: "at least one", not "exactly one".
      expect([operation, 'document', contract.violations(doc.components.schemas, schema!, body, '$', { exclusiveOneOf: false })]).toEqual([operation, 'document', []]);
    }
    exercised.add(operation);
  }

  beforeAll(async () => {
    expect(doc.openapi).toMatch(/^3\./);
    moduleRef = await Test.createTestingModule({ imports: [AppModule, DiscoveryModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    const tenantContext = moduleRef.get(TenantContextService);
    factory = new TestIdentityFactory({ app, dataSource: moduleRef.get(DataSource), adminDataSource: owner, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });

    // One workspace with a venue, a job role, a Staff member holding a pending offer and a past worked shift, and one
    // notification: every contract response then carries real rows, not only empty lists. Rows are seeded as in
    // c1-keyset-paging.integration.spec.ts (owner connection, the workspace's own business tables).
    const org = await factory.createOrganisation('staff-contract');
    const manager = await factory.createInternalManager(org);
    const staffIdentity = await factory.createStaff(org, { owner: manager, label: 'staff-contract' });
    const ws = manager.workspaceId!;
    const ctx = { organisationId: org.id, workspaceId: ws, userId: manager.userId, role: '' };
    const venue = await tenantContext.runInTenantContext(ctx, (m) => m.save(Venue, { organisationId: org.id, name: 'Contract Hall', workspaceId: ws, createdBy: manager.userId }));
    const [role] = await owner.query(
      `INSERT INTO ${businessTable(ws, 'job_role')} (organisation_id, name, default_rate_pence, created_by, workspace_id) VALUES ($1, $2, 1500, $3, $4) RETURNING id`,
      [org.id, `Role-${randomUUID().slice(0, 8)}`, manager.userId, ws],
    );
    const start = new Date(Date.now() + 3 * 86_400_000);
    await owner.query(
      `WITH s AS (
         INSERT INTO ${businessTable(ws, 'shift')} (organisation_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, created_by, workspace_id, status)
         VALUES ($1, $2, $3, $4, $5, 1, 1500, $6, $7, 'offered') RETURNING id),
       a AS (
         INSERT INTO ${businessTable(ws, 'shift_assignment')} (organisation_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, period, workspace_id)
         SELECT $1, s.id, $8, 'offered', 1500, tstzrange($4, $5, '[)'), $7 FROM s RETURNING id)
       INSERT INTO ${businessTable(ws, 'job_offer')} (organisation_id, shift_assignment_id, staff_profile_id, status, sent_at, expires_at, estimated_pay_pence, created_by, workspace_id)
       SELECT $1, a.id, $8, 'pending', now(), now() + interval '1 day', 6000, $6, $7 FROM a`,
      [org.id, venue.id, role.id, start, new Date(start.getTime() + 4 * 3_600_000), manager.userId, ws, staffIdentity.profileId],
    );
    await owner.query(
      `WITH s AS (
         INSERT INTO ${businessTable(ws, 'shift')} (organisation_id, venue_id, job_role_id, starts_at, ends_at, required_count, filled_count, pay_rate_pence, created_by, workspace_id, status)
         VALUES ($1, $2, $3, now() - interval '400 days', now() - interval '400 days' + interval '4 hours', 1, 1, 1500, $4, $5, 'completed')
         RETURNING id, starts_at, ends_at),
       a AS (
         INSERT INTO ${businessTable(ws, 'shift_assignment')} (organisation_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, period, workspace_id)
         SELECT $1, s.id, $6, 'completed', 1500, tstzrange(s.starts_at, s.ends_at, '[)'), $5 FROM s RETURNING id, shift_id)
       INSERT INTO ${businessTable(ws, 'attendance')} (organisation_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, clock_out_at, status, worked_minutes, earned_pence, workspace_id)
       SELECT $1, a.id, a.shift_id, $6, now() - interval '400 days', now() - interval '400 days' + interval '4 hours', 'clocked_out', 240, 6000, $5 FROM a`,
      [org.id, venue.id, role.id, manager.userId, ws, staffIdentity.profileId],
    );
    await tenantContext.runInTenantContext(ctx, (m) =>
      moduleRef.get(NotificationService).notify(m, { organisationId: org.id, userId: staffIdentity.userId, type: NotificationType.OFFER_SENT, title: 'New shift offer', message: 'Contract Hall, in three days.' }),
    );
    staff = { email: staffIdentity.email, password: staffIdentity.password, token: '' };
  });

  afterAll(async () => {
    await owner?.destroy();
    await app?.close();
  });

  it('the extracted document has exactly the live route table (no undocumented route, no documented ghost)', () => {
    const live = liveOperations(moduleRef);
    const documented = Object.entries(doc.paths)
      .flatMap(([route, item]) => Object.keys(item).map((method) => `${method.toUpperCase()} ${route}`))
      .sort();
    expect(live.length).toBeGreaterThan(300);
    expect({ undocumented: live.filter((k) => !documented.includes(k)), ghosts: documented.filter((k) => !live.includes(k)) }).toEqual({ undocumented: [], ghosts: [] });
  });

  it('POST /auth/login as the app signs in: the session it stores, refresh token included', async () => {
    const res = await http().post('/rest/v1/auth/login').set(APP_HEADERS).send({ email: staff.email, password: staff.password });
    expectContract('POST /rest/v1/auth/login', res.status, res.body);
    // core/auth/auth_provider.dart casts `map['refreshToken'] as String`: a mobile sign-in without it breaks the app.
    expect(typeof res.body.refreshToken).toBe('string');
    staff.token = res.body.accessToken as string;
  });

  it('GET /auth/me', async () => {
    const res = await http().get('/rest/v1/auth/me').set(mobile(staff.token));
    expectContract('GET /rest/v1/auth/me', res.status, res.body);
    expect(res.body.roles).toContain('staff');
  });

  it('GET /offers/mine: the keyset page the app reads, and the bare array older apps read', async () => {
    const page = await http().get('/rest/v1/offers/mine?scope=all&limit=50').set(mobile(staff.token));
    expectContract('GET /rest/v1/offers/mine', page.status, page.body);
    expect(page.body.data).toHaveLength(1);
    const legacy = await http().get('/rest/v1/offers/mine').set(mobile(staff.token));
    expectContract('GET /rest/v1/offers/mine', legacy.status, legacy.body);
    expect(legacy.body.length).toBeGreaterThanOrEqual(1);
  });

  it('GET /attendance/me/active and /attendance/me/history (page and bare array)', async () => {
    const active = await http().get('/rest/v1/attendance/me/active').set(mobile(staff.token));
    expectContract('GET /rest/v1/attendance/me/active', active.status, active.body);
    expect(active.body.attendance).toBeNull();
    const page = await http().get('/rest/v1/attendance/me/history?limit=20').set(mobile(staff.token));
    expectContract('GET /rest/v1/attendance/me/history', page.status, page.body);
    expect(page.body.data).toHaveLength(1);
    const legacy = await http().get('/rest/v1/attendance/me/history').set(mobile(staff.token));
    expectContract('GET /rest/v1/attendance/me/history', legacy.status, legacy.body);
    expect(legacy.body.length).toBeGreaterThanOrEqual(1);
  });

  it('GET /notifications and /notifications/unread-count', async () => {
    const list = await http().get('/rest/v1/notifications').set(mobile(staff.token));
    expectContract('GET /rest/v1/notifications', list.status, list.body);
    expect(list.body.length).toBeGreaterThanOrEqual(1);
    const count = await http().get('/rest/v1/notifications/unread-count').set(mobile(staff.token));
    expectContract('GET /rest/v1/notifications/unread-count', count.status, count.body);
    expect(count.body.count).toBeGreaterThanOrEqual(1);
  });

  it('GET /payroll/me/payslips', async () => {
    const res = await http().get('/rest/v1/payroll/me/payslips').set(mobile(staff.token));
    expectContract('GET /rest/v1/payroll/me/payslips', res.status, res.body);
  });

  it('the app request without a token is refused (401), and that refusal body never passes as a contract body', async () => {
    // Denial case: the contract checks above must not pass on a response the app would never get. No token → 401.
    const res = await http().get('/rest/v1/offers/mine').set(APP_HEADERS);
    expect(res.status).toBe(401);
    expect(contract.violations(contract.CONTRACT_COMPONENTS, contract.CONTRACT_RESPONSES['GET /rest/v1/offers/mine']!.schema, res.body).length).toBeGreaterThan(0);
  });

  it('every contract operation was exercised by this suite', () => {
    expect([...exercised].sort()).toEqual(Object.keys(contract.CONTRACT_RESPONSES).sort());
  });
});
