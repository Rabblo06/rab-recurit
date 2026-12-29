import '../../../../__tests__/integration/helpers/ai-env';

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';

import type { AiToolCallSummaryV2 } from '@rab/shared';

import { integrationTestDatabaseReady } from '../../../../database/typeorm/core/integration-test-database-gate';
import type {
  AiToolRunContextV2,
  AiTurnToolBinding,
} from '../../../ai/contracts/tools';
import {
  AiAccessService,
  AiActor,
} from '../../../ai/services/ai-access.service';
import { AiToolRegistry } from '../../../ai/tools/ai-tool-registry.service';
import { RUNNER_ERROR_CODES } from '../../runner';
import {
  seedStaffing,
  StaffingFixture,
} from '../../../../__tests__/integration/helpers/ai-fixtures';
import {
  AiKit,
  aiOrganisation,
  bearer,
  bootAiKit,
  manager,
} from '../../../../__tests__/integration/helpers/ai-test-kit';
import { TestIdentity } from '../../../../__tests__/integration/helpers/test-identities';

/**
 * apps-sec: the access boundary of Settings → Apps → Custom → Logic functions, through the REAL HTTP routes (JwtAuthGuard,
 * @ManagerApplication, the access guard, the global forbidNonWhitelisted pipe, the service, RLS on the runtime role) and
 * the AI tool registry's only path (`forTurn` → `execute_tool` / `learn_tools`). Spec: docs/plans/apps/
 * CREWFLOW_APPS_NEW_FUNCTION_PROMPT.md "Security requirements and acceptance tests"; CLAUDE.md "Testing floor".
 *
 * Actors: A (CEO, AI on, the authorised owner); B (a second member of A's SAME workspace who passes every AI gate as the
 * current Initial Manager, so privacy is proven by the owner predicate, not by the AI gate); R1 (an Internal Manager who is
 * not the Initial Manager: restricted role); R2 (a CEO whose `ai.use` is revoked: restricted permission); C (another
 * organisation's CEO, AI on).
 *
 * Not repeated here: zero rows with no tenant context on core.logic_function (be-core's logic-function-rls spec).
 */
const RUN = integrationTestDatabaseReady() && Boolean(process.env.REDIS_URL);
const describeIfDb = RUN ? describe : describe.skip;

const sidOf = (token: string): string =>
  (
    JSON.parse(
      Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'),
    ) as { sid: string }
  ).sid;
const RANDOM_UUID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const CALC =
  'export const main = async (params: { hours: number; rate: number }) => ({ gross: params.hours * params.rate });';
const CALC_INPUT = JSON.stringify({ hours: 8, rate: 14 });
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
type SdkTool = {
  execute: (input: unknown, options: unknown) => Promise<unknown>;
};
type Res = { status: number; body: Record<string, unknown> };

/** The error answer without per-request noise (path, timestamp, request id): what a caller can compare. */
const errorShape = (res: Res) => ({
  status: res.status,
  keys: Object.keys(res.body).sort(),
  statusCode: res.body.statusCode,
  code: res.body.code,
  message: res.body.message,
});

function allKeys(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => allKeys(v, out));
  else if (value && typeof value === 'object')
    for (const [k, v] of Object.entries(value)) (out.add(k), allKeys(v, out));
  return out;
}

describeIfDb('apps-sec: logic-function access boundaries (integration)', () => {
  jest.setTimeout(300_000);
  let kit: AiKit;
  let access: AiAccessService;
  let registry: AiToolRegistry;
  let A: { id: TestIdentity; token: string };
  let B: { id: TestIdentity; token: string };
  let R1: { id: TestIdentity; token: string };
  let R2: { id: TestIdentity; token: string };
  let C: { id: TestIdentity; token: string };
  let fx: StaffingFixture;
  let fnA: { id: string; version: number; name: string };
  let fnB: { id: string; version: number; name: string };

  const api = (token: string) => {
    const h = bearer(token);
    return {
      list: (query = '') =>
        kit
          .http()
          .get(`/rest/v1/logic-functions${query}`)
          .set(h) as unknown as Promise<Res>,
      get: (id: string) =>
        kit
          .http()
          .get(`/rest/v1/logic-functions/${id}`)
          .set(h) as unknown as Promise<Res>,
      create: (body: unknown) =>
        kit
          .http()
          .post('/rest/v1/logic-functions')
          .set(h)
          .send(body as object) as unknown as Promise<Res>,
      update: (id: string, body: unknown) =>
        kit
          .http()
          .patch(`/rest/v1/logic-functions/${id}`)
          .set(h)
          .send(body as object) as unknown as Promise<Res>,
      remove: (id: string, body: unknown) =>
        kit
          .http()
          .delete(`/rest/v1/logic-functions/${id}`)
          .set(h)
          .send(body as object) as unknown as Promise<Res>,
      testDraft: (body: unknown) =>
        kit
          .http()
          .post('/rest/v1/logic-functions/test')
          .set(h)
          .send(body as object) as unknown as Promise<Res>,
      testSaved: (id: string, body: unknown) =>
        kit
          .http()
          .post(`/rest/v1/logic-functions/${id}/test`)
          .set(h)
          .send(body as object) as unknown as Promise<Res>,
      apps: () =>
        kit.http().get('/rest/v1/apps').set(h) as unknown as Promise<Res>,
      standard: () =>
        kit
          .http()
          .get('/rest/v1/apps/standard')
          .set(h) as unknown as Promise<Res>,
      custom: () =>
        kit
          .http()
          .get('/rest/v1/apps/custom')
          .set(h) as unknown as Promise<Res>,
      lookups: () =>
        kit
          .http()
          .get('/rest/v1/logic-function-lookups')
          .set(h) as unknown as Promise<Res>,
    };
  };
  const createFn = async (
    who: { token: string },
    over: Record<string, unknown> = {},
  ) => {
    const name = `fn-${randomUUID().slice(0, 8)}`;
    const res = await api(who.token).create({
      name,
      description: 'A test calculation.',
      mode: 'code',
      source: CALC,
      timeoutSeconds: 30,
      isTool: true,
      ...over,
    });
    if (res.status !== 201)
      throw new Error(`create: ${res.status} ${JSON.stringify(res.body)}`);
    return {
      id: res.body.id as string,
      version: res.body.version as number,
      name: res.body.name as string,
    };
  };
  const row = async (id: string) =>
    (
      (await kit.owner.query(
        `SELECT id, owner_user_id, version, name, description, source, updated_at, deleted_at FROM core.logic_function WHERE id = $1`,
        [id],
      )) as unknown[]
    )[0];
  const ownedCount = async (userId: string) =>
    Number(
      (
        (await kit.owner.query(
          `SELECT count(*)::int AS n FROM core.logic_function WHERE owner_user_id = $1`,
          [userId],
        )) as Array<{ n: number }>
      )[0]!.n,
    );
  const auditCount = async (userId: string, action: string) =>
    Number(
      (
        (await kit.owner.query(
          `SELECT count(*)::int AS n FROM core.audit_log WHERE actor_user_id = $1 AND action = $2`,
          [userId, action],
        )) as Array<{ n: number }>
      )[0]!.n,
    );

  /** The runner's only path, as the Worker wires it: rebuild the actor, sessionChecker, forTurn. */
  const turn = async (who: { id: TestIdentity; token: string }) => {
    const actor: AiActor = await access.rebuildForWorker({
      organisationId: who.id.organisationId,
      workspaceId: who.id.workspaceId!,
      userId: who.id.userId,
      sessionId: sidOf(who.token),
    });
    const aborts: string[] = [];
    const run: AiToolRunContextV2 = {
      actor,
      turnId: randomUUID(),
      conversationId: randomUUID(),
      abortTurn: (r) => void aborts.push(r),
      calls: [] as AiToolCallSummaryV2[],
      emit: {
        toolStarted: () => undefined,
        toolFinished: () => undefined,
        offset: () => 0,
      },
      budget: { toolCalls: 0, learnCalls: 0, skillChars: 0 },
      mode: 'interactive',
    };
    const binding: AiTurnToolBinding = await registry.forTurn(
      run,
      await registry.sessionChecker(actor),
    );
    const sdk = (name: string) => binding.toolSet[name] as unknown as SdkTool;
    return {
      binding,
      aborts,
      names: binding.catalogue.map((l) => l.name),
      exec: (name: string, args: unknown = {}) =>
        sdk('execute_tool').execute(
          { name, args },
          { toolCallId: randomUUID(), messages: [] },
        ),
      learn: (names: string[]) =>
        sdk('learn_tools').execute(
          { names },
          { toolCallId: randomUUID(), messages: [] },
        ),
    };
  };
  const toolName = (name: string) => `fn_${name.replace(/-/g, '_')}`;

  beforeAll(async () => {
    kit = await bootAiKit();
    access = kit.moduleRef.get(AiAccessService);
    registry = kit.moduleRef.get(AiToolRegistry);

    const org1 = await aiOrganisation(kit, 'apps-sec-a', { logicFunctions: true });
    A = { id: org1.ceo, token: org1.token };
    fx = await seedStaffing(kit, org1.ceo);
    // B: a second member of A's SAME workspace, made the organisation's current Initial Manager so B passes every AI gate.
    const b = await kit.factory.createWorkspaceCoManager(
      { id: org1.orgId },
      org1.ceo,
      { permissions: 'production' },
    );
    await kit.owner.query(
      `UPDATE core.manager_profile SET is_initial_manager = true WHERE user_id = $1`,
      [b.userId],
    );
    B = { id: b, token: await kit.factory.login(b) };
    // R1: an Internal Manager of the same organisation who is NOT the Initial Manager (role not eligible for Workspace AI).
    R1 = await manager(kit, org1.orgId);
    // R2: a CEO whose ai.use is revoked for them (the CEO role holds the `ai` category role-wide, so a per-user revoke is
    // the way a CEO loses it), organisation AI on.
    const org3 = await aiOrganisation(kit, 'apps-sec-r2', { logicFunctions: true });
    await kit.owner.query(
      `INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect) SELECT $1, id, $2, 'revoke' FROM core.permission WHERE key = 'ai.use'`,
      [org3.ceo.userId, org3.orgId],
    );
    R2 = { id: org3.ceo, token: org3.token };
    const org2 = await aiOrganisation(kit, 'apps-sec-c', { logicFunctions: true });
    C = { id: org2.ceo, token: org2.token };

    fnA = await createFn(A);
    fnB = await createFn(B);
  });
  afterAll(async () => {
    await kit?.close();
  });

  // ── positive controls (the routes work for their owner, so a 404 below is the boundary, not a broken route) ──────────

  it('the owner can list, get, test and use their function as an AI tool (positive control)', async () => {
    const a = api(A.token);
    expect((await a.get(fnA.id)).status).toBe(200);
    expect((await a.list()).body.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: fnA.id })]),
    );
    const tested = await a.testSaved(fnA.id, { input: CALC_INPUT });
    expect(tested.status).toBe(200);
    expect(tested.body).toMatchObject({ ok: true, value: { gross: 112 } });
    const t = await turn(A);
    expect(t.names).toContain(toolName(fnA.name));
    expect(
      JSON.stringify(await t.exec(toolName(fnA.name), { hours: 8, rate: 14 })),
    ).toContain('112');
    expect((await api(B.token).get(fnB.id)).status).toBe(200);
  });

  // ── another person's function is a 404 and never counted ────────────────────────────────────────────────────────────

  it("B (same workspace) and C (another organisation) get, update, delete and test A's function: the same 404 as an unknown id, and nothing changes", async () => {
    const before = await row(fnA.id);
    for (const who of [B, C]) {
      const x = api(who.token);
      const unknown = await x.get(RANDOM_UUID);
      expect(unknown.status).toBe(404);
      expect(unknown.body.code).toBe('LOGIC_FUNCTION_NOT_FOUND');
      const answers = [
        await x.get(fnA.id),
        await x.update(fnA.id, {
          expectedVersion: fnA.version,
          description: 'taken over',
        }),
        await x.remove(fnA.id, { confirm: true, expectedVersion: fnA.version }),
        await x.testSaved(fnA.id, { input: CALC_INPUT }),
      ];
      for (const res of answers)
        expect(errorShape(res)).toEqual(errorShape(unknown));
      expect(
        (await x.testSaved(RANDOM_UUID, { input: CALC_INPUT })).status,
      ).toBe(404);
      // A malformed id is a 404 too (never a 400 that would tell ids apart).
      expect((await x.get('not-a-uuid')).status).toBe(404);
      expect(
        (await x.testSaved('not-a-uuid', { input: CALC_INPUT })).status,
      ).toBe(404);
    }
    expect(await row(fnA.id)).toEqual(before);
    expect(await auditCount(B.id.userId, 'logic_function.tested')).toBe(0);
    expect(await auditCount(C.id.userId, 'logic_function.tested')).toBe(0);
  });

  it("A's functions never appear in, or change, another person's list, search or counts", async () => {
    const snapshot = async (token: string) => {
      const x = api(token);
      const [list, search, apps, custom] = await Promise.all([
        x.list(),
        x.list(`?search=${encodeURIComponent(fnA.name)}`),
        x.apps(),
        x.custom(),
      ]);
      return {
        total: list.body.total,
        ids: (list.body.items as Array<{ id: string }>).map((i) => i.id).sort(),
        searchTotal: search.body.total,
        searchIds: (search.body.items as Array<{ id: string }>).map(
          (i) => i.id,
        ),
        appsCustom: (apps.body.custom as { count: number }).count,
        customFns: (
          custom.body.logicFunctions as {
            count: number;
            items: Array<{ id: string }>;
          }
        ).count,
        customIds: (
          custom.body.logicFunctions as { items: Array<{ id: string }> }
        ).items
          .map((i) => i.id)
          .sort(),
      };
    };
    const b0 = await snapshot(B.token);
    const c0 = await snapshot(C.token);
    const a0 = await snapshot(A.token);
    expect(b0.ids).toEqual([fnB.id]);
    expect(b0.searchTotal).toBe(0);
    expect(b0.customIds).toEqual([fnB.id]);
    expect(c0.total).toBe(0);
    expect(c0.searchTotal).toBe(0);
    expect(c0.customFns).toBe(0);
    for (const s of [b0, c0]) expect(JSON.stringify(s)).not.toContain(fnA.id);

    const extra = await createFn(A);
    expect(await snapshot(B.token)).toEqual(b0);
    expect(await snapshot(C.token)).toEqual(c0);
    const a1 = await snapshot(A.token);
    expect(a1.total).toBe((a0.total as number) + 1);
    expect(a1.customFns).toBe(a0.customFns + 1);
    expect(a1.appsCustom).toBe(a0.appsCustom + 1);
    await api(A.token).remove(extra.id, {
      confirm: true,
      expectedVersion: extra.version,
    });
  });

  it('a restricted role (R1: not the Initial Manager) and a restricted permission (R2: ai.use revoked) are refused every operation with one uniform 404, and nothing is written', async () => {
    for (const [label, who] of [
      ['R1', R1],
      ['R2', R2],
    ] as const) {
      const x = api(who.token);
      const before = await ownedCount(who.id.userId);
      const answers = [
        await x.list(),
        await x.list('?search=fn'),
        await x.get(fnA.id),
        await x.get(RANDOM_UUID),
        await x.create({
          name: `r-${randomUUID().slice(0, 8)}`,
          mode: 'code',
          source: CALC,
          timeoutSeconds: 30,
        }),
        await x.update(fnA.id, {
          expectedVersion: fnA.version,
          description: 'x',
        }),
        await x.remove(fnA.id, { confirm: true, expectedVersion: fnA.version }),
        await x.testDraft({
          mode: 'code',
          source: CALC,
          timeoutSeconds: 30,
          input: CALC_INPUT,
        }),
        await x.testSaved(fnA.id, { input: CALC_INPUT }),
        await x.lookups(),
      ];
      const ops = [
        'list',
        'search',
        'get',
        'get-unknown',
        'create',
        'update',
        'delete',
        'test-draft',
        'test-saved',
        'lookups',
      ];
      const first = errorShape(answers[0]!);
      expect(
        answers.map((res, i) => ({
          actor: label,
          op: ops[i],
          ...errorShape(res),
        })),
      ).toEqual(
        answers.map((_, i) => ({
          actor: label,
          op: ops[i],
          ...first,
          status: 404,
          code: 'LOGIC_FUNCTION_NOT_AVAILABLE',
        })),
      );
      const custom = await x.custom();
      expect(custom.status).toBe(200);
      expect(custom.body.logicFunctions).toMatchObject({
        available: false,
        count: 0,
        items: [],
      });
      expect(JSON.stringify(custom.body)).not.toContain(fnA.id);
      expect(JSON.stringify((await x.standard()).body)).not.toContain(
        toolName(fnA.name),
      );
      expect(await ownedCount(who.id.userId)).toBe(before);
      expect(await auditCount(who.id.userId, 'logic_function.created')).toBe(0);
      expect(await auditCount(who.id.userId, 'logic_function.tested')).toBe(0);
    }
  });

  it("B's and C's AI turns never list A's tool; learning or executing it by name is unknown, runs nothing and records no run", async () => {
    const aTool = toolName(fnA.name);
    for (const who of [B, C]) {
      const t = await turn(who);
      expect(t.names).not.toContain(aTool);
      if (who === B) expect(t.names).toContain(toolName(fnB.name));
      const learned = JSON.stringify(await t.learn([aTool]));
      expect(learned).not.toContain(fnA.id);
      expect(learned).not.toContain('A test calculation.');
      const out = JSON.stringify(await t.exec(aTool, { hours: 8, rate: 14 }));
      expect(out).toContain('unknown_tool');
      expect(out).not.toContain('112');
      expect(out).not.toContain(fnA.id);
      expect(await auditCount(who.id.userId, 'logic_function.executed')).toBe(
        0,
      );
    }
  });

  it('built-in AI tools stay immutable: there is no route that edits, replaces or deletes one', async () => {
    const h = bearer(A.token);
    for (const path of [
      '/rest/v1/ai/tools/find_shifts',
      '/rest/v1/logic-functions/find_shifts',
    ]) {
      for (const method of ['put', 'patch', 'delete'] as const) {
        const res = await kit
          .http()
          [method](path)
          .set(h)
          .send({ name: 'find_shifts', source: CALC });
        expect([404, 405]).toContain(res.status);
      }
    }
    // A function cannot take a built-in or meta tool's name: the tool name is always `fn_`-prefixed.
    const t = await turn(A);
    for (const name of t.names.filter((n) => n.startsWith('fn_')))
      expect(registry.catalogue().map((c) => c.name)).not.toContain(name);
  });

  // ── organisationId and other identity keys in a body ────────────────────────────────────────────────────────────────

  it('organisationId, workspaceId, ownerUserId, id, version or a status in any body (or query) is a 400 and nothing is saved', async () => {
    const a = api(A.token);
    const count = await ownedCount(A.id.userId);
    const before = await row(fnA.id);
    const base = {
      name: `fn-${randomUUID().slice(0, 8)}`,
      mode: 'code',
      source: CALC,
      timeoutSeconds: 30,
    };
    const foreign = {
      organisationId: C.id.organisationId,
      workspaceId: C.id.workspaceId,
      ownerUserId: B.id.userId,
      id: randomUUID(),
      version: 7,
      status: 'active',
      toolInputSchema: {},
      deletedAt: null,
    };
    for (const [key, value] of Object.entries(foreign)) {
      expect((await a.create({ ...base, [key]: value })).status).toBe(400);
      expect(
        (
          await a.update(fnA.id, {
            expectedVersion: fnA.version,
            description: 'x',
            [key]: value,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await a.remove(fnA.id, {
            confirm: true,
            expectedVersion: fnA.version,
            [key]: value,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await a.testDraft({
            mode: 'code',
            source: CALC,
            timeoutSeconds: 30,
            input: CALC_INPUT,
            [key]: value,
          })
        ).status,
      ).toBe(400);
      expect(
        (await a.testSaved(fnA.id, { input: CALC_INPUT, [key]: value })).status,
      ).toBe(400);
    }
    expect(
      (await a.list(`?organisationId=${C.id.organisationId}`)).status,
    ).toBe(400);
    expect(await ownedCount(A.id.userId)).toBe(count);
    expect(await row(fnA.id)).toEqual(before);
  });

  // ── Coming soon triggers ────────────────────────────────────────────────────────────────────────────────────────────

  it('HTTP, Cron, Database event and Workflow triggers are refused on create, update and test (TRIGGER_COMING_SOON), and nothing is saved', async () => {
    const a = api(A.token);
    const count = await ownedCount(A.id.userId);
    const before = await row(fnA.id);
    const variants: Array<Record<string, unknown>> = [
      {
        http: {
          enabled: true,
          method: 'POST',
          path: '/hook',
          requireAuth: false,
        },
      },
      { cron: { enabled: true, expression: '* * * * *' } },
      { database: { enabled: true, object: 'Shifts', event: 'updated' } },
      { workflow: { enabled: true } },
      {
        http: { enabled: false, method: 'GET', path: '/x', requireAuth: true },
      },
      {},
    ];
    for (const triggers of variants) {
      const created = await a.create({
        name: `fn-${randomUUID().slice(0, 8)}`,
        mode: 'code',
        source: CALC,
        timeoutSeconds: 30,
        triggers,
      });
      expect(created.status).toBe(400);
      expect(JSON.stringify(created.body)).toContain('TRIGGER_COMING_SOON');
      const updated = await a.update(fnA.id, {
        expectedVersion: fnA.version,
        triggers,
      });
      expect(updated.status).toBe(400);
      expect(JSON.stringify(updated.body)).toContain('TRIGGER_COMING_SOON');
      expect(
        (
          await a.testDraft({
            mode: 'code',
            source: CALC,
            timeoutSeconds: 30,
            input: CALC_INPUT,
            triggers,
          })
        ).status,
      ).toBe(400);
    }
    expect(await ownedCount(A.id.userId)).toBe(count);
    expect(await row(fnA.id)).toEqual(before);
    // Nothing anywhere registered a route, a schedule or a hook for them.
    expect((await kit.http().post('/hook').send({})).status).toBe(404);
    expect(
      (
        await kit
          .http()
          .post('/rest/v1/logic-functions/hook')
          .set(bearer(A.token))
          .send({})
      ).status,
    ).toBe(404);
  });

  // ── invalid JSON and oversized input ────────────────────────────────────────────────────────────────────────────────

  it('invalid JSON and oversized input are refused with fixed errors, and nothing is saved', async () => {
    const a = api(A.token);
    const count = await ownedCount(A.id.userId);
    const before = await row(fnA.id);
    // A malformed request body.
    const raw = await kit
      .http()
      .post('/rest/v1/logic-functions')
      .set(bearer(A.token))
      .set('Content-Type', 'application/json')
      .send('{"name": "x", ');
    expect(raw.status).toBe(400);
    // Test input that is not JSON, over the byte bound, too deep, and over the request's character bound.
    const draft = (input: string) =>
      a.testDraft({ mode: 'code', source: CALC, timeoutSeconds: 30, input });
    expect((await draft('not json')).body).toMatchObject({
      ok: false,
      error: { code: 'INVALID_JSON' },
    });
    expect((await draft('{"hours": 8, "rate": }')).body).toMatchObject({
      ok: false,
      error: { code: 'INVALID_JSON' },
    });
    expect(
      (
        await draft(
          JSON.stringify({ hours: 8, rate: 14, pad: 'x'.repeat(9_000) }),
        )
      ).body,
    ).toMatchObject({ ok: false, error: { code: 'INPUT_TOO_LARGE' } });
    expect(
      (await draft(`${'{"a":'.repeat(40)}1${'}'.repeat(40)}`)).body,
    ).toMatchObject({ ok: false, error: { code: 'INPUT_TOO_DEEP' } });
    expect(
      (await draft(JSON.stringify({ pad: 'x'.repeat(17_000) }))).status,
    ).toBe(400);
    expect(
      (await a.testSaved(fnA.id, { input: 'not json' })).body,
    ).toMatchObject({ ok: false, error: { code: 'INVALID_JSON' } });
    // Wrong declared types are refused by the runner's parameter check, not coerced.
    expect(
      (await draft(JSON.stringify({ hours: '8', rate: 14 }))).body,
    ).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMETER' } });
    // Source over 16,000 bytes: refused on save; refused on test (400 or SOURCE_TOO_LARGE).
    const big = `export const main = () => "${'x'.repeat(16_100)}";`;
    const saved = await a.create({
      name: `fn-${randomUUID().slice(0, 8)}`,
      mode: 'code',
      source: big,
      timeoutSeconds: 30,
    });
    expect(saved.status).toBe(400);
    const testedBig = await a.testDraft({
      mode: 'code',
      source: big,
      timeoutSeconds: 30,
      input: '{}',
    });
    expect(
      testedBig.status === 400 ||
        (testedBig.status === 200 &&
          (testedBig.body.error as { code: string })?.code ===
            'SOURCE_TOO_LARGE'),
    ).toBe(true);
    // A body far over the request size limit.
    const huge = await a.create({
      name: 'fn-huge',
      mode: 'code',
      source: 'x'.repeat(2_000_000),
      timeoutSeconds: 30,
    });
    expect([400, 413]).toContain(huge.status);
    // Out-of-range timeouts.
    for (const timeoutSeconds of [0, 901, 1.5, '300'])
      expect(
        (
          await a.create({
            name: `fn-${randomUUID().slice(0, 8)}`,
            mode: 'code',
            source: CALC,
            timeoutSeconds,
          })
        ).status,
      ).toBe(400);
    expect(await ownedCount(A.id.userId)).toBe(count);
    expect(await row(fnA.id)).toEqual(before);
  });

  // ── unsupported operations ──────────────────────────────────────────────────────────────────────────────────────────

  it.each([
    ['a loop', 'export const main = () => { while (true) {} };'],
    ['eval', 'export const main = () => eval("1 + 1");'],
    [
      'new Function',
      'export const main = () => new Function("return process")();',
    ],
    [
      'require',
      'export const main = () => require("fs").readFileSync("/etc/passwd", "utf8");',
    ],
    [
      'dynamic import',
      'export const main = async () => await import("child_process");',
    ],
    ['process.env', 'export const main = () => process.env;'],
    [
      'fetch',
      'export const main = async () => await fetch("http://169.254.169.254/latest/meta-data/");',
    ],
    ['globalThis', 'export const main = () => globalThis.constructor;'],
    [
      'constructor',
      'export const main = (p: { s: string }) => p.s.constructor.constructor("return process")();',
    ],
    ['__proto__', 'export const main = (p: object) => p["__proto__"];'],
    [
      'two lookups',
      'export const main = async () => [await crewflow.read("find_shifts"), await crewflow.read("get_fill_rate")];',
    ],
    [
      'a write',
      'export const main = async () => await crewflow.write("create_shift", {});',
    ],
  ])(
    'unsupported operation (%s) is refused on save and on test with a fixed code, and changes nothing',
    async (_label, source) => {
      const a = api(A.token);
      const count = await ownedCount(A.id.userId);
      const saved = await a.create({
        name: `fn-${randomUUID().slice(0, 8)}`,
        mode: 'code',
        source,
        timeoutSeconds: 30,
      });
      expect(saved.status).toBe(400);
      const tested = await a.testDraft({
        mode: 'code',
        source,
        timeoutSeconds: 30,
        input: '{"s":"x"}',
      });
      expect(tested.status).toBe(200);
      expect(tested.body.ok).toBe(false);
      expect(RUNNER_ERROR_CODES).toContain(
        (tested.body.error as { code: string }).code,
      );
      expect(JSON.stringify(tested.body)).not.toMatch(
        /root:|PATH=|meta-data|at .*\.ts:\d+/,
      );
      expect(await ownedCount(A.id.userId)).toBe(count);
    },
  );

  it('unsupported routes and methods do not exist (no run, execute, source or bulk routes)', async () => {
    const h = bearer(A.token);
    const http = kit.http();
    expect(
      (
        await http
          .put(`/rest/v1/logic-functions/${fnA.id}`)
          .set(h)
          .send({ name: 'x' })
      ).status,
    ).toBe(404);
    for (const suffix of [
      'run',
      'execute',
      'invoke',
      'source',
      'trigger',
      'webhook',
    ]) {
      expect(
        (
          await http
            .post(`/rest/v1/logic-functions/${fnA.id}/${suffix}`)
            .set(h)
            .send({ input: CALC_INPUT })
        ).status,
      ).toBe(404);
    }
    expect(
      (await http.delete('/rest/v1/logic-functions').set(h).send({})).status,
    ).toBe(404);
    expect(
      (await http.patch('/rest/v1/logic-functions').set(h).send({})).status,
    ).toBe(404);
  });

  // ── inaccessible lookups and fields outside a lookup's declaration ─────────────────────────────────────────────────

  it('a lookup outside the reviewed catalogue is not permitted (code and guided), and the answer carries no data', async () => {
    const a = api(A.token);
    for (const lookup of [
      'compare_payroll_runs',
      'get_timesheet_approval_queue',
      'search_staff',
      'create_shift',
    ]) {
      const code = await a.testDraft({
        mode: 'code',
        source: `export const main = async () => await crewflow.read("${lookup}");`,
        timeoutSeconds: 30,
        input: '{}',
      });
      expect(code.status).toBe(200);
      expect(code.body).toMatchObject({
        ok: false,
        error: { code: 'READ_NOT_PERMITTED' },
      });
      const guided = await a.testDraft({
        mode: 'guided',
        guided: { lookup, dateFilter: null, nameFilter: null, limit: 5 },
        timeoutSeconds: 30,
        input: '{}',
      });
      expect(guided.status).toBe(200);
      expect(guided.body).toMatchObject({
        ok: false,
        error: { code: 'READ_NOT_PERMITTED' },
      });
      for (const res of [code, guided])
        expect(JSON.stringify(res.body).match(UUID_RE)).toBeNull();
    }
  });

  it('a lookup whose permission was revoked is refused on the next run with no data, and works again when restored', async () => {
    const org = await aiOrganisation(kit, 'apps-sec-lookup', { logicFunctions: true });
    const L = { id: org.ceo, token: org.token };
    const lfx = await seedStaffing(kit, org.ceo);
    const a = api(L.token);
    const source =
      'export const main = async () => await crewflow.read("find_shifts", { from: "today", to: "__TO__" });'.replace(
        '__TO__',
        inDays(6),
      );
    const guided = {
      mode: 'guided',
      guided: {
        lookup: 'find_shifts',
        dateFilter: null,
        nameFilter: null,
        limit: 25,
      },
      timeoutSeconds: 30,
    };
    const lookupNames = async () =>
      ((await a.lookups()).body.lookups as Array<{ name: string }>).map(
        (l) => l.name,
      );
    expect(await lookupNames()).toContain('find_shifts');
    const ok = await a.testDraft({
      mode: 'code',
      source,
      timeoutSeconds: 30,
      input: '{}',
    });
    expect(ok.body.ok).toBe(true);
    expect(JSON.stringify(ok.body)).toContain(lfx.shifts.a);
    await kit.owner.query(
      `INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect) SELECT $1, id, $2, 'revoke' FROM core.permission WHERE key = 'schedule.view'`,
      [L.id.userId, L.id.organisationId],
    );
    try {
      for (const body of [
        { mode: 'code', source, timeoutSeconds: 30, input: '{}' },
        { ...guided, input: '{}' },
      ]) {
        const res = await a.testDraft(body);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
          ok: false,
          error: { code: 'READ_NOT_PERMITTED' },
        });
        const text = JSON.stringify(res.body);
        for (const id of [...Object.values(lfx.shifts), lfx.venueId])
          expect(text).not.toContain(id);
        expect(text).not.toContain('Grand Hotel');
      }
      expect(await lookupNames()).not.toContain('find_shifts');
    } finally {
      await kit.owner.query(
        `DELETE FROM core.user_permission_override WHERE user_id = $1`,
        [L.id.userId],
      );
    }
    expect(
      (
        await a.testDraft({
          mode: 'code',
          source,
          timeoutSeconds: 30,
          input: '{}',
        })
      ).body.ok,
    ).toBe(true);
  });

  it("a field outside the lookup's declaration never reaches the function, and a whole result carries declared keys only", async () => {
    const a = api(A.token);
    const range = `{ from: "today", to: "${inDays(6)}" }`;
    const probe = await a.testDraft({
      mode: 'code',
      source: `export const main = async () => { const r = await crewflow.read("find_shifts", ${range}); const s = r.shifts[0]; return { total: r.total, notes: s.notes ?? "absent", pay: s.payRatePence ?? "absent", email: s.email ?? "absent", createdBy: s.createdBy ?? "absent", org: s.organisationId ?? "absent" }; };`,
      timeoutSeconds: 30,
      input: '{}',
    });
    expect(probe.status).toBe(200);
    expect(probe.body).toMatchObject({
      ok: true,
      value: {
        notes: 'absent',
        pay: 'absent',
        email: 'absent',
        createdBy: 'absent',
        org: 'absent',
      },
    });
    expect((probe.body.value as { total: number }).total).toBeGreaterThan(0);
    const whole = await a.testDraft({
      mode: 'code',
      source: `export const main = async () => await crewflow.read("find_shifts", ${range});`,
      timeoutSeconds: 30,
      input: '{}',
    });
    expect(whole.body.ok).toBe(true);
    // The declared fields, as the server publishes them for Guided (GET /rest/v1/logic-function-lookups).
    const published = (await a.lookups()).body.lookups as Array<{
      name: string;
      fields: string[];
    }>;
    const declared = new Set(
      published.find((l) => l.name === 'find_shifts')!.fields,
    );
    expect(declared.size).toBeGreaterThan(0);
    for (const key of allKeys(whole.body.value))
      expect(declared.has(key)).toBe(true);
    const text = JSON.stringify(whole.body.value);
    expect(text).not.toContain(A.id.organisationId);
    expect(text).not.toContain(A.id.userId);
    expect(text).toContain(fx.shifts.a);
    // Guided mode projects the same way.
    const guided = await a.testDraft({
      mode: 'guided',
      guided: {
        lookup: 'find_shifts',
        dateFilter: 'tomorrow',
        nameFilter: null,
        limit: 25,
      },
      timeoutSeconds: 30,
      input: '{}',
    });
    expect(guided.body.ok).toBe(true);
    for (const key of allKeys(guided.body.value))
      expect(declared.has(key)).toBe(true);
  });

  // ── Worker chat (owner A4 / H58, 2026-12-26): the one-file wrapper registers the source; no source still fails closed ─

  it('Worker chat (owner A4 / H58): the Worker imports only LogicFunctionWorkerModule, which registers the tool source with no Apps route', async () => {
    // Structural: the Worker composition reaches logic-function through exactly one import, the wrapper (the approved edge).
    const workerModule = readFileSync(
      resolvePath(
        __dirname,
        '../../../../../../rab-worker/src/worker.module.ts',
      ),
      'utf8',
    );
    const logicFunctionImports =
      workerModule.match(/from '[^']*modules\/logic-function[^']*'/g) ?? [];
    expect(logicFunctionImports).toEqual([
      "from '@rab/server/modules/logic-function/logic-function-executor/logic-function-worker.module'",
    ]);
    expect(workerModule).not.toMatch(/LogicFunctionExecutionModule/);
    const wrapper = readFileSync(
      resolvePath(
        __dirname,
        '../../logic-function-executor/logic-function-worker.module.ts',
      ),
      'utf8',
    );
    expect(wrapper).toMatch(/http: false/);
    // The Worker's runtime registration (one registry, the provider as its source, no controllers) is proven by
    // rab-worker's worker-module-boot integration spec, which compiles the real WorkerModule.
  });

  it('a registry with no custom source registered (a graph without the wrapper) offers no fn_ tool and executing one is unknown', async () => {
    const slot = registry as unknown as { customSource: unknown };
    const registered = slot.customSource;
    expect(registered).toBeTruthy(); // the API graph's source (this kit boots AppModule)
    slot.customSource = null;
    try {
      const t = await turn(A);
      expect(t.names.filter((n) => n.startsWith('fn_'))).toEqual([]);
      const out = JSON.stringify(
        await t.exec(toolName(fnA.name), { hours: 8, rate: 14 }),
      );
      expect(out).toContain('unknown_tool');
      expect(out).not.toContain('112');
    } finally {
      slot.customSource = registered;
    }
  });

  // ── audit: metadata only ────────────────────────────────────────────────────────────────────────────────────────────

  it('every logic_function audit row carries metadata only: no name, description, source, input or output', async () => {
    const org = await aiOrganisation(kit, 'apps-sec-audit', { logicFunctions: true });
    const W = { id: org.ceo, token: org.token };
    const a = api(W.token);
    const tag = randomUUID().slice(0, 8);
    const markers = {
      name: `mk-${tag}`,
      tool: `fn_mk_${tag}`,
      description: `MARKERDESC${tag}`,
      source: `MARKERSRC${tag}`,
      input: `MARKERIN${tag}`,
      renamed: `mk2-${tag}`,
    };
    const since = new Date(Date.now() - 1000);
    const source = `export const main = async (params: { note: string }) => ({ echoed: params.note, fixed: "${markers.source}" });`;
    const created = await a.create({
      name: markers.name,
      description: markers.description,
      mode: 'code',
      source,
      timeoutSeconds: 30,
      isTool: true,
    });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const draft = await a.testDraft({
      mode: 'code',
      source,
      timeoutSeconds: 30,
      input: JSON.stringify({ note: markers.input }),
    });
    expect(draft.body).toMatchObject({
      ok: true,
      value: { echoed: markers.input },
    });
    const saved = await a.testSaved(id, {
      input: JSON.stringify({ note: markers.input }),
    });
    expect(saved.body).toMatchObject({
      ok: true,
      value: { echoed: markers.input },
    });
    const failed = await a.testSaved(id, {
      input: JSON.stringify({ note: 5 }),
    });
    expect(failed.body.ok).toBe(false);
    const t = await turn(W);
    expect(t.names).toContain(markers.tool);
    expect(
      JSON.stringify(await t.exec(markers.tool, { note: markers.input })),
    ).toContain(markers.input);
    const updated = await a.update(id, {
      expectedVersion: created.body.version,
      name: markers.renamed,
      description: `${markers.description}2`,
    });
    expect(updated.status).toBe(200);
    expect(
      (
        await a.remove(id, {
          confirm: true,
          expectedVersion: updated.body.version,
        })
      ).status,
    ).toBe(200);

    const rows = (await kit.owner.query(
      `SELECT * FROM core.audit_log WHERE organisation_id = $1 AND created_at >= $2 ORDER BY created_at`,
      [W.id.organisationId, since],
    )) as Array<{
      action: string;
      metadata: Record<string, unknown>;
    }>;
    const actions = rows.map((r) => r.action);
    for (const action of [
      'logic_function.created',
      'logic_function.tested',
      'logic_function.executed',
      'logic_function.updated',
      'logic_function.deleted',
    ])
      expect(actions).toContain(action);
    const allowed = new Set([
      'functionId',
      'workspaceId',
      'version',
      'outcome',
      'changed',
      'trigger',
      'durationMs',
      'errorCode',
    ]);
    for (const r of rows.filter((x) => x.action.startsWith('logic_function.')))
      for (const key of Object.keys(r.metadata ?? {}))
        expect(allowed.has(key)).toBe(true);
    const text = JSON.stringify(rows);
    for (const marker of Object.values(markers))
      expect(text).not.toContain(marker);
  });
});

/** An organisation-local (Europe/London, the fixture default) day `n` days from now, as YYYY-MM-DD. */
function inDays(n: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/London',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(Date.now() + n * 86_400_000));
}
