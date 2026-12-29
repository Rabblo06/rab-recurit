import 'reflect-metadata';
import { PermissionFlag, PermissionFlagType } from '@rab/shared';
import { ForbiddenException, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { AuthCacheRedisClientProvider } from '../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { AuthContext } from '../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { RoleService } from '../../modules/identity/services/role.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * Owner H87 (2026-12-26): Settings → Members → Roles (create, update, delete a custom role) no longer asks for a step-up,
 * like Twenty (`metadata-modules/role/role.resolver.ts` checks its access policy only; Twenty's step-up is kept for your own
 * email, your own backup codes, issuing a recovery code and server-admin rights). A session older than the step-up window
 * (its grant removed from Redis, exactly what expiry does) may now act.
 *
 * Every other layer still holds: PermissionGuard(ROLE_MANAGE) → 403 without the flag; the service's own re-check → 403
 * for a direct call (no guard in the path); the workspace-scoped role lookup and RLS → 404 for another organisation's
 * role; nothing is written on a denial.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const ORIGIN = 'http://localhost:5173';
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

describeIfDb('H87 — role writes need no step-up; the permission checks still deny (integration)', () => {
  jest.setTimeout(240_000);

  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  let redis: AuthCacheRedisClientProvider;
  let roles: RoleService;
  let managerA: TestIdentity;
  let managerB: TestIdentity; // Internal Manager of ANOTHER organisation
  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const sidOf = (token: string) => (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { sid: string }).sid;
  const grantKey = (sid: string) => `crewflow:test:step-up:${sha256(sid)}`;
  const definition = (name = `H87 ${randomUUID().slice(0, 6)}`) => ({ name, assignableToMembers: true, readAllObjects: false, objects: [] });
  const ctxOf = (who: TestIdentity): AuthContext => ({ organisationId: who.organisationId, workspaceId: who.workspaceId, userId: who.userId, role: '' }) as AuthContext;

  /** A real sign-in whose step-up window has passed (the session's grant is gone). */
  async function staleToken(who: TestIdentity): Promise<string> {
    const token = await factory.login(who, { applicationTarget: 'manager_web' });
    await redis.client.del(grantKey(sidOf(token)));
    return token;
  }

  const roleRow = async (id: string) => (await owner.query(`SELECT name FROM core.role WHERE id = $1`, [id]))[0] as { name: string } | undefined;
  const roleCount = async (organisationId: string) => (await owner.query(`SELECT count(*)::int AS n FROM core.role WHERE organisation_id = $1`, [organisationId]))[0].n as number;
  const audits = async (actorUserId: string, action: string, entityId: string) =>
    (await owner.query(`SELECT count(*)::int AS n FROM core.audit_log WHERE actor_user_id = $1 AND action = $2 AND entity_id = $3`, [actorUserId, action, entityId]))[0].n as number;
  const stepUpRefusals = async (userId: string) =>
    (await owner.query(`SELECT count(*)::int AS n FROM core.audit_log WHERE actor_user_id = $1 AND action = 'auth.step_up_failed'`, [userId]))[0].n as number;

  /** Runs `fn` while `flag` is revoked for `who` by a per-user override (removed afterwards, whatever happens). */
  async function withRevoked<T>(who: TestIdentity, flag: PermissionFlagType, fn: () => Promise<T>): Promise<T> {
    const inserted = (await owner.query(
      `INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect)
       SELECT $1, id, $2, 'revoke' FROM core.permission WHERE key = $3 RETURNING user_id`,
      [who.userId, who.organisationId, flag],
    )) as unknown[];
    if (inserted.length !== 1) throw new Error(`test setup: permission ${flag} is not in the catalogue`);
    await owner.query(`UPDATE core."user" SET security_version = security_version + 1 WHERE id = $1`, [who.userId]);
    try {
      return await fn();
    } finally {
      await owner.query(`DELETE FROM core.user_permission_override WHERE user_id = $1 AND permission_id = (SELECT id FROM core.permission WHERE key = $2)`, [who.userId, flag]);
      await owner.query(`UPDATE core."user" SET security_version = security_version + 1 WHERE id = $1`, [who.userId]);
    }
  }

  async function createRole(token: string): Promise<string> {
    const res = await http().post('/rest/v1/roles').set(bearer(token)).set('Origin', ORIGIN).send(definition());
    expect(res.status).toBe(201);
    return res.body.id as string;
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    redis = moduleRef.get(AuthCacheRedisClientProvider);
    roles = moduleRef.get(RoleService);
    factory = new TestIdentityFactory({ app, dataSource: moduleRef.get(DataSource), adminDataSource: owner, tenantContext: moduleRef.get(TenantContextService), passwordHashing: moduleRef.get(PasswordHashingService) });
    managerA = (await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'h87rla' })).managers[0]!;
    managerB = (await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'h87rlb' })).managers[0]!;
  });

  afterAll(async () => {
    await owner?.destroy();
    await app?.close();
  });

  it('a stale session creates, updates and deletes a custom role, each audited, with no step-up refusal', async () => {
    const token = await staleToken(managerA);
    const refusalsBefore = await stepUpRefusals(managerA.userId);

    const id = await createRole(token);
    expect(await audits(managerA.userId, 'role.created', id)).toBe(1);
    const renamed = `H87 renamed ${randomUUID().slice(0, 6)}`;
    expect((await http().put(`/rest/v1/roles/${id}`).set(bearer(token)).set('Origin', ORIGIN).send(definition(renamed))).status).toBe(200);
    expect((await roleRow(id))!.name).toBe(renamed);
    expect(await audits(managerA.userId, 'role.updated', id)).toBe(1);
    expect((await http().delete(`/rest/v1/roles/${id}`).set(bearer(token)).set('Origin', ORIGIN)).status).toBe(204);
    expect(await roleRow(id)).toBeUndefined();
    expect(await audits(managerA.userId, 'role.deleted', id)).toBe(1);

    expect(await stepUpRefusals(managerA.userId)).toBe(refusalsBefore);
  });

  it('ABUSE: without role.manage every role write is 403 over HTTP and nothing changes', async () => {
    const id = await createRole(await staleToken(managerA));
    const before = { name: (await roleRow(id))!.name, count: await roleCount(managerA.organisationId) };
    await withRevoked(managerA, PermissionFlag.ROLE_MANAGE, async () => {
      const token = await staleToken(managerA);
      expect((await http().post('/rest/v1/roles').set(bearer(token)).set('Origin', ORIGIN).send(definition())).status).toBe(403);
      expect((await http().put(`/rest/v1/roles/${id}`).set(bearer(token)).set('Origin', ORIGIN).send(definition('Hijacked'))).status).toBe(403);
      expect((await http().delete(`/rest/v1/roles/${id}`).set(bearer(token)).set('Origin', ORIGIN)).status).toBe(403);
    });
    expect((await roleRow(id))!.name).toBe(before.name);
    expect(await roleCount(managerA.organisationId)).toBe(before.count);
  });

  it('ABUSE: service-direct calls (no guard in the path, no session) still re-check role.manage and refuse with 403', async () => {
    const id = await createRole(await staleToken(managerA));
    const before = { name: (await roleRow(id))!.name, count: await roleCount(managerA.organisationId) };
    await withRevoked(managerA, PermissionFlag.ROLE_MANAGE, async () => {
      await expect(roles.create(ctxOf(managerA), definition() as never)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(roles.update(ctxOf(managerA), id, definition('Hijacked') as never)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(roles.delete(ctxOf(managerA), id)).rejects.toBeInstanceOf(ForbiddenException);
    });
    expect((await roleRow(id))!.name).toBe(before.name);
    expect(await roleCount(managerA.organisationId)).toBe(before.count);
  });

  it('ABUSE: a DIRECT service call under Admin Inspect is refused 403 INSPECT_READ_ONLY (layer 2), and nothing changes', async () => {
    // The removed H87 step-up also refused an inspect session; RoleService now refuses it first (same helper and error
    // as #539's MembersService fix). The manager's own signed-in context, as an inspecting platform admin would hold it
    // (no guard, no HTTP).
    const id = await createRole(await staleToken(managerA));
    const before = { name: (await roleRow(id))!.name, count: await roleCount(managerA.organisationId) };
    const inspectCtx = { ...(await factory.signedInContext(managerA)), inspectedBy: randomUUID() };
    const inspectRefusal = { status: 403, response: { code: 'INSPECT_READ_ONLY' } };

    await expect(roles.create(inspectCtx, definition() as never)).rejects.toMatchObject(inspectRefusal);
    await expect(roles.update(inspectCtx, id, definition('Hijacked') as never)).rejects.toMatchObject(inspectRefusal);
    await expect(roles.delete(inspectCtx, id)).rejects.toMatchObject(inspectRefusal);
    expect((await roleRow(id))!.name).toBe(before.name);
    expect(await roleCount(managerA.organisationId)).toBe(before.count);
  });

  it("ABUSE: a manager of ANOTHER organisation gets 404 on update and delete, and the role is unchanged", async () => {
    const id = await createRole(await staleToken(managerA));
    const name = (await roleRow(id))!.name;
    const token = await staleToken(managerB);
    expect((await http().put(`/rest/v1/roles/${id}`).set(bearer(token)).set('Origin', ORIGIN).send(definition('Hijacked'))).status).toBe(404);
    expect((await http().delete(`/rest/v1/roles/${id}`).set(bearer(token)).set('Origin', ORIGIN)).status).toBe(404);
    expect((await roleRow(id))!.name).toBe(name);
  });
});
