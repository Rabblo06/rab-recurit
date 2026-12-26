import '../../../../__tests__/integration/helpers/ai-env';

import { randomUUID } from 'node:crypto';

import type { AiToolCallSummaryV2 } from '@rab/shared';

import { integrationTestDatabaseReady } from '../../../../database/typeorm/core/integration-test-database-gate';
import { AuthCacheRedisClientProvider } from '../../../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import type { AiToolRunContextV2 } from '../../../ai/contracts/tools';
import { AiAccessService } from '../../../ai/services/ai-access.service';
import { AiToolRegistry } from '../../../ai/tools/ai-tool-registry.service';
import { LogicFunctionExecutionThrottleService } from '../../logic-function-execution-throttle/services/logic-function-execution-throttle.service';
import { businessTable } from '../../../../__tests__/integration/helpers/hws-fixtures';
import {
  AiKit,
  aiOrganisation,
  bearer,
  bootAiKit,
  manager,
  setOrgAi,
  setOrgLogicFunctions,
} from '../../../../__tests__/integration/helpers/ai-test-kit';
import { TestIdentity } from '../../../../__tests__/integration/helpers/test-identities';

/**
 * apps-sec: revocation takes effect on the NEXT call, for an editor that is already open and for a saved AI tool a turn
 * already listed; records are never deleted. Then the run limits: a timeout and a concurrency overflow return their
 * codes and change nothing. Real AppModule, HTTP routes, the AI registry's only path, real PostgreSQL (RLS) and Redis.
 */
const RUN = integrationTestDatabaseReady() && Boolean(process.env.REDIS_URL);
const describeIfDb = RUN ? describe : describe.skip;

const sidOf = (token: string): string =>
  (
    JSON.parse(
      Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'),
    ) as { sid: string }
  ).sid;
const CALC =
  'export const main = async (params: { hours: number; rate: number }) => ({ gross: params.hours * params.rate });';
const CALC_INPUT = JSON.stringify({ hours: 8, rate: 14 });
type SdkTool = {
  execute: (input: unknown, options: unknown) => Promise<unknown>;
};
type Res = { status: number; body: Record<string, unknown> };
type Who = { id: TestIdentity; token: string };

describeIfDb('apps-sec: revocation and run limits (integration)', () => {
  jest.setTimeout(300_000);
  let kit: AiKit;
  let access: AiAccessService;
  let registry: AiToolRegistry;

  const api = (token: string) => {
    const h = bearer(token);
    return {
      list: () =>
        kit
          .http()
          .get('/rest/v1/logic-functions')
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
  const createFn = async (who: Who, over: Record<string, unknown> = {}) => {
    const res = await api(who.token).create({
      name: `fn-${randomUUID().slice(0, 8)}`,
      description: 'Gross pay.',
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
        `SELECT id, version, name, source, deleted_at, updated_at FROM core.logic_function WHERE id = $1`,
        [id],
      )) as unknown[]
    )[0];
  const okRunsSince = async (userId: string, since: Date) =>
    Number(
      (
        (await kit.owner.query(
          `SELECT count(*)::int AS n FROM core.audit_log WHERE actor_user_id = $1 AND action IN ('logic_function.tested', 'logic_function.executed') AND metadata->>'outcome' = 'ok' AND created_at >= $2`,
          [userId, since],
        )) as Array<{ n: number }>
      )[0]!.n,
    );
  const toolName = (name: string) => `fn_${name.replace(/-/g, '_')}`;
  const turn = async (who: Who) => {
    const actor = await access.rebuildForWorker({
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
    const binding = await registry.forTurn(
      run,
      await registry.sessionChecker(actor),
    );
    return {
      aborts,
      names: binding.catalogue.map((l) => l.name),
      exec: (name: string, args: unknown) =>
        (binding.toolSet.execute_tool as unknown as SdkTool).execute(
          { name, args },
          { toolCallId: randomUUID(), messages: [] },
        ),
    };
  };

  beforeAll(async () => {
    kit = await bootAiKit();
    access = kit.moduleRef.get(AiAccessService);
    registry = kit.moduleRef.get(AiToolRegistry);
  });
  afterAll(async () => {
    await kit?.close();
  });

  // ── revocation on the next call ─────────────────────────────────────────────────────────────────────────────────────

  type Scenario = {
    owner: (kit: AiKit) => Promise<Who>;
    revoke: (who: Who) => Promise<void>;
    restore: (who: Who) => Promise<void>;
  };
  const ceoOwner = async (k: AiKit): Promise<Who> => {
    const org = await aiOrganisation(k, 'apps-sec-revoke', { logicFunctions: true });
    return { id: org.ceo, token: org.token };
  };
  const scenarios: Array<[string, Scenario]> = [
    [
      'role change: the Initial Manager is superseded',
      {
        owner: async (k) => {
          const org = await aiOrganisation(k, 'apps-sec-role', { logicFunctions: true });
          return manager(k, org.orgId, { initial: true });
        },
        revoke: async (who) =>
          void (await kit.owner.query(
            `UPDATE core.manager_profile SET superseded_at = now() WHERE user_id = $1`,
            [who.id.userId],
          )),
        restore: async (who) =>
          void (await kit.owner.query(
            `UPDATE core.manager_profile SET superseded_at = NULL WHERE user_id = $1`,
            [who.id.userId],
          )),
      },
    ],
    [
      'permission change: ai.use revoked',
      {
        owner: ceoOwner,
        revoke: async (who) =>
          void (await kit.owner.query(
            `INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect) SELECT $1, id, $2, 'revoke' FROM core.permission WHERE key = 'ai.use'`,
            [who.id.userId, who.id.organisationId],
          )),
        restore: async (who) =>
          void (await kit.owner.query(
            `DELETE FROM core.user_permission_override WHERE user_id = $1`,
            [who.id.userId],
          )),
      },
    ],
    [
      'the organisation AI switch turned off',
      {
        owner: ceoOwner,
        revoke: (who) => setOrgAi(kit, who.id.organisationId, false),
        restore: (who) => setOrgAi(kit, who.id.organisationId, true),
      },
    ],
    [
      'H80: the logic-functions admin switch turned off',
      {
        owner: ceoOwner,
        revoke: (who) => setOrgLogicFunctions(kit, who.id.organisationId, false),
        restore: (who) => setOrgLogicFunctions(kit, who.id.organisationId, true),
      },
    ],
    [
      'the owner archived',
      {
        owner: ceoOwner,
        revoke: async (who) =>
          void (await kit.owner.query(
            `UPDATE core.manager_profile SET archived_at = now(), archived_by = $1 WHERE user_id = $1`,
            [who.id.userId],
          )),
        restore: async (who) =>
          void (await kit.owner.query(
            `UPDATE core.manager_profile SET archived_at = NULL, archived_by = NULL WHERE user_id = $1`,
            [who.id.userId],
          )),
      },
    ],
  ];

  it.each(scenarios)(
    '%s: the next call of an open editor and of an already-listed AI tool is refused; the record is kept',
    async (_label, s) => {
      const who = await s.owner(kit);
      const x = api(who.token);
      const fn = await createFn(who);
      // The editor is open (loaded, tested) and a turn has listed the saved function as a tool.
      expect((await x.get(fn.id)).status).toBe(200);
      expect(
        (await x.testSaved(fn.id, { input: CALC_INPUT })).body,
      ).toMatchObject({ ok: true, value: { gross: 112 } });
      const listed = await turn(who);
      expect(listed.names).toContain(toolName(fn.name));
      const before = await row(fn.id);

      await s.revoke(who);
      const since = new Date();
      try {
        // The very next request of the open editor: refused (404 uniform; 401 only if the session itself was ended).
        for (const res of [
          await x.get(fn.id),
          await x.list(),
          await x.update(fn.id, {
            expectedVersion: fn.version,
            description: 'after revocation',
          }),
          await x.testSaved(fn.id, { input: CALC_INPUT }),
          await x.testDraft({
            mode: 'code',
            source: CALC,
            timeoutSeconds: 30,
            input: CALC_INPUT,
          }),
          await x.lookups(),
        ]) {
          expect([401, 404]).toContain(res.status);
          if (res.status === 404)
            expect(res.body.code).toBe('LOGIC_FUNCTION_NOT_AVAILABLE');
          expect(JSON.stringify(res.body)).not.toContain('112');
        }
        const custom = await x.custom();
        if (custom.status === 200)
          expect(custom.body.logicFunctions).toMatchObject({
            available: false,
            count: 0,
          });
        // The tool the open turn already listed: refused on its next call (thrown by the access re-check, or a refusal).
        const out = await listed
          .exec(toolName(fn.name), { hours: 8, rate: 14 })
          .then(
            (v) => JSON.stringify(v),
            (e: unknown) => `threw:${(e as Error).message}`,
          );
        expect(out).not.toContain('112');
        // A new turn cannot start or does not list it.
        const next = await turn(who).then(
          (t) => t.names,
          () => [] as string[],
        );
        expect(next).not.toContain(toolName(fn.name));
        expect(await okRunsSince(who.id.userId, since)).toBe(0);
        // The record is kept, unchanged (never deleted automatically).
        expect(await row(fn.id)).toEqual(before);
      } finally {
        await s.restore(who);
      }
      // Restored access finds the same record (the token may need a fresh sign-in after an archive).
      const token =
        (await x.get(fn.id)).status === 200
          ? who.token
          : await kit.factory.login(who.id);
      const again = await api(token).get(fn.id);
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ id: fn.id, version: fn.version });
    },
  );

  it('disabling or deleting the AI tool removes it from the next turn, and the already-listed tool answers unknown_tool', async () => {
    const who = await ceoOwner(kit);
    const x = api(who.token);
    for (const action of ['disable', 'delete'] as const) {
      const fn = await createFn(who);
      const listed = await turn(who);
      expect(listed.names).toContain(toolName(fn.name));
      const res =
        action === 'disable'
          ? await x.update(fn.id, {
              expectedVersion: fn.version,
              isTool: false,
            })
          : await kit
              .http()
              .delete(`/rest/v1/logic-functions/${fn.id}`)
              .set(bearer(who.token))
              .send({ confirm: true, expectedVersion: fn.version });
      expect(res.status).toBe(200);
      const out = JSON.stringify(
        await listed.exec(toolName(fn.name), { hours: 8, rate: 14 }),
      );
      expect(out).toContain('unknown_tool');
      expect(out).not.toContain('112');
      expect((await turn(who)).names).not.toContain(toolName(fn.name));
      // A delete is soft: the row is kept for audit.
      if (action === 'delete')
        expect(
          ((await row(fn.id)) as { deleted_at: Date | null }).deleted_at,
        ).not.toBeNull();
    }
  });

  // ── timeout and concurrency ─────────────────────────────────────────────────────────────────────────────────────────

  /** Holds an ACCESS EXCLUSIVE lock on the workspace's shift table (admin connection), so a find_shifts read waits. */
  const withShiftTableLocked = async <T>(
    who: Who,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const qr = kit.owner.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    try {
      await qr.query(
        `LOCK TABLE ${businessTable(who.id.workspaceId!, 'shift')} IN ACCESS EXCLUSIVE MODE`,
      );
      return await fn();
    } finally {
      await qr.rollbackTransaction();
      await qr.release();
    }
  };
  const guided = (timeoutSeconds: number) => ({
    mode: 'guided',
    guided: {
      lookup: 'find_shifts',
      dateFilter: null,
      nameFilter: null,
      limit: 5,
    },
    timeoutSeconds,
    input: '{}',
  });
  const shiftCount = async (who: Who) =>
    Number(
      (
        (await kit.owner.query(
          `SELECT count(*)::int AS n FROM ${businessTable(who.id.workspaceId!, 'shift')}`,
        )) as Array<{ n: number }>
      )[0]!.n,
    );
  const testedRows = async (who: Who) =>
    (await kit.owner.query(
      `SELECT metadata FROM core.audit_log WHERE actor_user_id = $1 AND action = 'logic_function.tested' ORDER BY created_at`,
      [who.id.userId],
    )) as Array<{
      metadata: Record<string, unknown>;
    }>;

  it('a run that reaches its timeout answers TIMEOUT and changes nothing but its audit row', async () => {
    const who = await ceoOwner(kit);
    const x = api(who.token);
    const saved = (await x.create({
      name: `fn-${randomUUID().slice(0, 8)}`,
      mode: 'guided',
      guided: {
        lookup: 'find_shifts',
        dateFilter: null,
        nameFilter: null,
        limit: 5,
      },
      timeoutSeconds: 1,
    })) as Res;
    expect(saved.status).toBe(201);
    const before = await row(saved.body.id as string);
    const shifts = await shiftCount(who);
    const audits = (await testedRows(who)).length;
    const [draft, savedRun] = await withShiftTableLocked(who, async () => [
      await x.testDraft(guided(1)),
      await x.testSaved(saved.body.id as string, { input: '{}' }),
    ]);
    for (const res of [draft, savedRun]) {
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
      expect(res.body.durationMs as number).toBeGreaterThanOrEqual(900);
      expect(res.body.durationMs as number).toBeLessThan(5_000);
    }
    expect(await row(saved.body.id as string)).toEqual(before);
    expect(await shiftCount(who)).toBe(shifts);
    const rows = await testedRows(who);
    expect(rows).toHaveLength(audits + 2);
    for (const r of rows.slice(-2))
      expect(r.metadata).toMatchObject({
        outcome: 'failed',
        errorCode: 'TIMEOUT',
      });
  });

  it('a third run while two are in flight is refused 429 CONCURRENCY_LIMIT, writes nothing, and the slots free afterwards', async () => {
    const who = await ceoOwner(kit);
    const x = api(who.token);
    const throttle = kit.moduleRef.get(LogicFunctionExecutionThrottleService, {
      strict: false,
    });
    const redis = kit.moduleRef.get(AuthCacheRedisClientProvider, {
      strict: false,
    }).client;
    const leaseKey = throttle.keyFor('user', who.id.userId);
    const audits = (await testedRows(who)).length;
    const shifts = await shiftCount(who);
    const outcome = await withShiftTableLocked(who, async () => {
      // Promise.resolve starts each request now (a supertest request only fires once it is awaited / then-ed).
      const inFlight = [
        Promise.resolve(x.testDraft(guided(4))),
        Promise.resolve(x.testDraft(guided(4))),
      ];
      const deadline = Date.now() + 10_000;
      while ((await redis.zcard(leaseKey)) < 2 && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 100));
      expect(await redis.zcard(leaseKey)).toBe(2);
      const third = await x.testDraft(guided(4));
      return { third, inFlight };
    });
    expect(outcome.third.status).toBe(429);
    expect(outcome.third.body.code).toBe('CONCURRENCY_LIMIT');
    expect(JSON.stringify(outcome.third.body)).not.toMatch(/shift|venue/i);
    const done = await Promise.all(outcome.inFlight);
    for (const res of done) expect(res.status).toBe(200);
    // Only the two admitted runs were audited; the refused one wrote nothing.
    expect((await testedRows(who)).length).toBe(audits + 2);
    expect(await shiftCount(who)).toBe(shifts);
    // Leases are released: a later run is admitted.
    expect(await redis.zcard(leaseKey)).toBe(0);
    expect(
      (
        await x.testDraft({
          mode: 'code',
          source: CALC,
          timeoutSeconds: 30,
          input: CALC_INPUT,
        })
      ).body,
    ).toMatchObject({ ok: true, value: { gross: 112 } });
  });
});
