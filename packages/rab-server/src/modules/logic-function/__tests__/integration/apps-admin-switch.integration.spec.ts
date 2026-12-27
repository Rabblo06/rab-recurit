import '../../../../__tests__/integration/helpers/ai-env';

import { createHash, randomUUID } from 'node:crypto';

import { integrationTestDatabaseReady } from '../../../../database/typeorm/core/integration-test-database-gate';
import { AuthCacheRedisClientProvider } from '../../../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { AiAdminService } from '../../../ai/services/ai-admin.service';
import { LogicFunctionService } from '../../services/logic-function.service';
import { AiKit, aiOrganisation, bearer, bootAiKit, manager, setOrgAi, setOrgLogicFunctions } from '../../../../__tests__/integration/helpers/ai-test-kit';
import { TestIdentity } from '../../../../__tests__/integration/helpers/test-identities';

/**
 * Owner decision H80 (2026-12-26 17:40): managers never see Logic functions; only Workspace AI access users (CEO or the
 * CURRENT Initial Manager, AI on for the platform and the organisation) see them, and only while the organisation's NEW
 * admin switch is on. Default OFF. The switch is written only by an active platform administrator (guard, service, target
 * transaction, RLS), with a recent step-up, a required reason and an audit row in the target organisation.
 * Real AppModule, HTTP routes, real PostgreSQL (RLS) and Redis.
 */
const RUN = integrationTestDatabaseReady() && Boolean(process.env.REDIS_URL);
const describeIfDb = RUN ? describe : describe.skip;

const sidOf = (token: string): string => (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { sid: string }).sid;
const CALC = 'export const main = async (params: { hours: number; rate: number }) => ({ gross: params.hours * params.rate });';
const CALC_INPUT = JSON.stringify({ hours: 8, rate: 14 });
const NOT_AVAILABLE = { status: 404, code: 'LOGIC_FUNCTION_NOT_AVAILABLE' };

describeIfDb('Apps / logic functions: the H80 admin switch (integration)', () => {
  jest.setTimeout(180_000);
  let kit: AiKit;
  let admin: { orgId: string; userId: string; workspaceId: string | null };
  let adminIdentity: TestIdentity;

  beforeAll(async () => {
    kit = await bootAiKit();
    const org = await kit.factory.createOrganisation('lf-switch-admin-home');
    const ceo = await kit.factory.createCeo(org, { permissions: 'production', platformAdmin: true });
    admin = { orgId: org.id, userId: ceo.userId, workspaceId: ceo.workspaceId };
    adminIdentity = ceo;
  });
  afterAll(async () => {
    await kit?.close();
  });
  const http = () => kit.http();
  const status = (res: { status: number; body: { code?: string } }) => ({ status: res.status, code: res.body?.code });
  const switchUrl = (orgId: string) => `/rest/v1/admin/ai/organisations/${orgId}/logic-functions`;
  const freshAdmin = () => kit.factory.login(adminIdentity); // a fresh sign-in carries the step-up grant
  const createFn = (token: string) =>
    http().post('/rest/v1/logic-functions').set(bearer(token)).send({ name: `calc-${randomUUID().slice(0, 8)}`, description: '', timeoutSeconds: 30, mode: 'code', source: CALC });

  it('default OFF: an eligible CEO (AI on) is refused every logic-function route with the uniform 404, and Apps hides the section', async () => {
    const org = await aiOrganisation(kit, 'lf-switch-default');
    const t = org.token;
    expect(status(await http().get('/rest/v1/logic-functions').set(bearer(t)))).toEqual(NOT_AVAILABLE);
    expect(status(await createFn(t))).toEqual(NOT_AVAILABLE);
    expect(status(await http().get(`/rest/v1/logic-functions/${randomUUID()}`).set(bearer(t)))).toEqual(NOT_AVAILABLE);
    expect(status(await http().post('/rest/v1/logic-functions/test').set(bearer(t)).send({ mode: 'code', source: CALC, timeoutSeconds: 30, input: CALC_INPUT }))).toEqual(NOT_AVAILABLE);
    // Review Low-1 of #494: the lookups route (LogicFunctionRunGuard, the switch at the guard) gives the same uniform 404.
    expect(status(await http().get('/rest/v1/logic-function-lookups').set(bearer(t)))).toEqual(NOT_AVAILABLE);
    const custom = await http().get('/rest/v1/apps/custom').set(bearer(t));
    expect(custom.status).toBe(200);
    expect(custom.body.logicFunctions).toMatchObject({ available: false, count: 0, items: [] });
    // Service-direct (no guard: a job, a CLI, another service): the same refusal.
    const ctx = { organisationId: org.orgId, workspaceId: org.ceo.workspaceId, userId: org.ceo.userId, role: '', sessionId: sidOf(t) };
    await expect(kit.moduleRef.get(LogicFunctionService).list(ctx as never)).rejects.toMatchObject({ status: 404 });
  });

  it('a platform admin turns it ON (reason + step-up + audit in the target org): the CEO gains access; the AI assistant switch is untouched', async () => {
    const org = await aiOrganisation(kit, 'lf-switch-on');
    const token = await freshAdmin();
    // A reason is required (400), and no field the DTO does not declare (400).
    expect((await http().put(switchUrl(org.orgId)).set(bearer(token)).send({ enabled: true })).status).toBe(400);
    expect((await http().put(switchUrl(org.orgId)).set(bearer(token)).send({ enabled: true, reason: 'pilot', organisationId: randomUUID() })).status).toBe(400);
    expect((await http().get(switchUrl(org.orgId)).set(bearer(token))).body).toMatchObject({ organisationId: org.orgId, enabled: false });
    const on = await http().put(switchUrl(org.orgId)).set(bearer(token)).send({ enabled: true, reason: 'pilot organisation' });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ organisationId: org.orgId, enabled: true });
    const audit = await kit.owner.query(`SELECT actor_user_id, metadata FROM core.audit_log WHERE organisation_id = $1 AND action = 'ai.logic_functions_setting_changed'`, [org.orgId]);
    expect(audit).toEqual([{ actor_user_id: admin.userId, metadata: { enabled: true, previous: false, via: 'platform_admin', reason: 'pilot organisation' } }]);
    expect(await kit.owner.query(`SELECT enabled, logic_functions_enabled FROM core.organisation_ai_setting WHERE organisation_id = $1`, [org.orgId])).toEqual([{ enabled: true, logic_functions_enabled: true }]);

    const created = await createFn(org.token);
    expect(created.status).toBe(201);
    expect((await http().get('/rest/v1/logic-functions').set(bearer(org.token))).status).toBe(200);
    expect((await http().post(`/rest/v1/logic-functions/${created.body.id}/test`).set(bearer(org.token)).send({ input: CALC_INPUT })).body).toMatchObject({ ok: true, value: { gross: 112 } });

    // OFF again: refused at once, the record is kept.
    const off = await http().put(switchUrl(org.orgId)).set(bearer(token)).send({ enabled: false, reason: 'pilot over' });
    expect(off.body).toMatchObject({ enabled: false });
    expect(status(await http().get(`/rest/v1/logic-functions/${created.body.id}`).set(bearer(org.token)))).toEqual(NOT_AVAILABLE);
    expect(status(await http().post(`/rest/v1/logic-functions/${created.body.id}/test`).set(bearer(org.token)).send({ input: CALC_INPUT }))).toEqual(NOT_AVAILABLE);
    expect(await kit.owner.query(`SELECT count(*)::int AS n FROM core.logic_function WHERE id = $1 AND deleted_at IS NULL`, [created.body.id])).toEqual([{ n: 1 }]);
  });

  it('turning logic functions on for an organisation with no AI row never turns the AI assistant on (and the CEO stays refused)', async () => {
    const created = await kit.factory.createOrganisation('lf-switch-no-ai');
    const ceo = await kit.factory.createCeo(created, { permissions: 'production' });
    const ceoToken = await kit.factory.login(ceo);
    expect(await kit.owner.query(`SELECT 1 FROM core.organisation_ai_setting WHERE organisation_id = $1`, [created.id])).toEqual([]);
    const on = await http().put(switchUrl(created.id)).set(bearer(await freshAdmin())).send({ enabled: true, reason: 'switch only' });
    expect(on.status).toBe(200);
    expect(await kit.owner.query(`SELECT enabled, logic_functions_enabled FROM core.organisation_ai_setting WHERE organisation_id = $1`, [created.id])).toEqual([{ enabled: false, logic_functions_enabled: true }]);
    expect(status(await http().get('/rest/v1/logic-functions').set(bearer(ceoToken)))).toEqual(NOT_AVAILABLE);
    expect((await http().get('/rest/v1/ai/conversations').set(bearer(ceoToken))).status).toBe(404);
  });

  it('ABUSE: with the switch ON, a Manager (not the current Initial Manager) still never sees logic functions', async () => {
    const org = await aiOrganisation(kit, 'lf-switch-manager', { logicFunctions: true });
    // The CEO's function exists, so there is something a leak would show.
    const ceoFn = await createFn(org.token);
    expect(ceoFn.status).toBe(201);
    const m = await manager(kit, org.orgId);
    expect(status(await http().get('/rest/v1/logic-functions').set(bearer(m.token)))).toEqual(NOT_AVAILABLE);
    expect(status(await createFn(m.token))).toEqual(NOT_AVAILABLE);
    // Info-4 (review of f19c14dfe): the exact answer, unconditionally. A Manager holds role.view (ROLE_DEFS), has no custom
    // role in their own workspace, and sees the organisation's system roles; the logic-functions section is unavailable.
    const [{ n: systemRoles }] = (await kit.owner.query(
      `SELECT count(*)::int AS n FROM core.role WHERE organisation_id = $1 AND is_system AND (workspace_id IS NULL OR workspace_id = $2)`,
      [org.orgId, m.id.workspaceId],
    )) as Array<{ n: number }>;
    const custom = await http().get('/rest/v1/apps/custom').set(bearer(m.token));
    expect({ status: custom.status, body: custom.body }).toEqual({
      status: 200,
      body: {
        logicFunctions: { available: false, count: 0, items: [] },
        roles: { available: true, count: 0, items: [] },
        defaultRoles: { available: true, count: systemRoles },
      },
    });
    expect(JSON.stringify(custom.body)).not.toContain(ceoFn.body.id);
  });

  it('ABUSE: with the switch ON but the organisation AI switch OFF, the CEO is refused', async () => {
    const org = await aiOrganisation(kit, 'lf-switch-ai-off', { logicFunctions: true });
    await setOrgAi(kit, org.orgId, false);
    expect(status(await http().get('/rest/v1/logic-functions').set(bearer(org.token)))).toEqual(NOT_AVAILABLE);
  });

  it('ABUSE: one organisation\'s switch never opens another organisation (the switch is read for the SESSION\'s organisation)', async () => {
    const off = await aiOrganisation(kit, 'lf-switch-iso-off');
    await aiOrganisation(kit, 'lf-switch-iso-on', { logicFunctions: true });
    expect(status(await http().get('/rest/v1/logic-functions').set(bearer(off.token)))).toEqual(NOT_AVAILABLE);
  });

  it('ABUSE: a non-administrator (even an eligible CEO) gets 403 on both switch routes and nothing is written; the CEO cannot write the row directly either', async () => {
    const org = await aiOrganisation(kit, 'lf-switch-nonadmin');
    expect((await http().get(switchUrl(org.orgId)).set(bearer(org.token))).status).toBe(403);
    expect((await http().put(switchUrl(org.orgId)).set(bearer(org.token)).send({ enabled: true, reason: 'self service' })).status).toBe(403);
    // Service-direct as the CEO: refused by the service's own platform-admin check.
    await expect(
      kit.moduleRef.get(AiAdminService).setLogicFunctionsSetting({ userId: org.ceo.userId, organisationId: org.orgId, workspaceId: org.ceo.workspaceId, sessionId: sidOf(org.token) }, org.orgId, true, 'self service'),
    ).rejects.toMatchObject({ status: 403 });
    expect(await kit.owner.query(`SELECT logic_functions_enabled FROM core.organisation_ai_setting WHERE organisation_id = $1`, [org.orgId])).toEqual([{ logic_functions_enabled: false }]);
  });

  it('ABUSE: a stale admin session is refused 403 STEP_UP_REQUIRED; an unknown organisation is 404; Admin Inspect is refused', async () => {
    const org = await aiOrganisation(kit, 'lf-switch-stale');
    const stale = await kit.factory.login(adminIdentity);
    const sid = sidOf(stale);
    await kit.moduleRef.get(AuthCacheRedisClientProvider).client.del(`crewflow:test:step-up:${createHash('sha256').update(sid).digest('hex')}`);
    const res = await http().put(switchUrl(org.orgId)).set(bearer(stale)).send({ enabled: true, reason: 'stale session' });
    expect({ status: res.status, code: res.body.code }).toEqual({ status: 403, code: 'STEP_UP_REQUIRED' });
    expect(await kit.owner.query(`SELECT logic_functions_enabled FROM core.organisation_ai_setting WHERE organisation_id = $1`, [org.orgId])).toEqual([{ logic_functions_enabled: false }]);
    expect((await http().put(switchUrl(randomUUID())).set(bearer(await freshAdmin())).send({ enabled: true, reason: 'unknown org' })).status).toBe(404);
    await expect(
      kit.moduleRef.get(AiAdminService).setLogicFunctionsSetting({ userId: admin.userId, organisationId: admin.orgId, workspaceId: admin.workspaceId, inspectedBy: randomUUID() }, org.orgId, true, 'inspect'),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('the fixture helper and the product route agree (setOrgLogicFunctions is only a shortcut for the admin route)', async () => {
    const org = await aiOrganisation(kit, 'lf-switch-fixture');
    await setOrgLogicFunctions(kit, org.orgId, true);
    expect((await http().get(switchUrl(org.orgId)).set(bearer(await freshAdmin()))).body).toMatchObject({ enabled: true });
    expect((await http().get('/rest/v1/logic-functions').set(bearer(org.token))).status).toBe(200);
  });
});
