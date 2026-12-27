import './helpers/ai-env';

import { randomUUID } from 'node:crypto';

import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { AiMessageBudgetDay1786724540000, AI_MESSAGE_BUDGET_DAY_DOWN_SQL, AI_MESSAGE_BUDGET_DAY_UP_SQL } from '../../database/typeorm/core/migrations/1786724540000-AiMessageBudgetDay';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { AiQuotaService, utcDay } from '../../modules/ai/services/ai-quota.service';
import { AiTurnQueueService } from '../../modules/ai/services/ai-turn-queue.service';
import { countingDeterministicModel } from './helpers/ai-models';
import { AiKit, aiOrganisation, ask, bearer, bootAiKit, jobFor, newConversation, turnRow } from './helpers/ai-test-kit';

/**
 * BUG-011 (AiMessageBudgetDay1786724540000, docs SQL-REVIEW §97 D): an assistant turn stores the UTC day its token
 * reservation was taken against (`core.ai_message.budget_day`), and EVERY refund / reconciliation of that reservation goes to
 * that day — never to a day worked out again from `created_at` or from "now". Before BUG-011 a turn reserved at 23:59:59
 * UTC and refunded after midnight (or one whose created_at differs from its reservation day) adjusted the wrong Redis
 * counter: the reservation was never given back, or the AI_BUDGET_ADJUST_SCRIPT dropped it on a missing key.
 *
 * Each refund path is driven with `budget_day` moved to a SENTINEL day (two days back, never the created_at day) and the
 * reservation moved with it, so a refund to any other day is visible as a wrong counter. Real PostgreSQL (crewflow_app,
 * FORCE RLS) and real Redis; deterministic / counting models only. usageDate, recordTurn and the cost ledger stay on
 * created_at (owner decision D3, follow-up) and are not asserted here.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const pgCode = (e: unknown) => (e as { driverError?: { code?: string }; code?: string })?.driverError?.code ?? (e as { code?: string })?.code;
/** The UTC day `offset` days from `day` (both `YYYY-MM-DD`). */
const shiftDay = (day: string, offset: number) => utcDay(new Date(Date.parse(`${day}T00:00:00.000Z`) + offset * 86_400_000));
const NO_USAGE = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsdMicros: 0, steps: 0 };

describeIfDb('BUG-011: an AI turn refunds its reservation on the day it was reserved (integration)', () => {
  jest.setTimeout(240_000);
  let kit: AiKit;
  let quota: AiQuotaService;
  let tenant: TenantContextService;
  let org: Awaited<ReturnType<typeof aiOrganisation>>;
  let sentinel: string;
  let n = 0;

  beforeAll(async () => {
    kit = await bootAiKit();
    quota = kit.moduleRef.get(AiQuotaService);
    tenant = kit.moduleRef.get(TenantContextService);
  });
  // A fresh organisation per test, so nothing else is on its counters.
  beforeEach(async () => {
    sentinel = shiftDay(utcDay(), -2);
    org = await aiOrganisation(kit, `ai-budget-day-${++n}`);
  });
  afterEach(() => {
    kit.setModel(null);
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await kit?.close();
  });

  const dayUse = async (day: string, orgId = org.orgId) => Number((await kit.redis.get(quota.budgetKey(orgId, day))) ?? 0);
  const storedDay = async (turnId: string): Promise<string | null> =>
    (await kit.owner.query(`SELECT budget_day::text AS budget_day FROM core.ai_message WHERE id = $1`, [turnId]))[0]?.budget_day ?? null;
  /**
   * Moves a queued turn's reservation (fixture, bootstrap identity): `budget_day` := SENTINEL and the reserved tokens from
   * the day they were reserved on to SENTINEL's counter. Returns the reservation and the day it was originally taken on.
   */
  const moveReservation = async (turnId: string, opts: { budgetDay?: string | null } = {}) => {
    const [row] = await kit.owner.query(`SELECT reserved_tokens, budget_day::text AS budget_day FROM core.ai_message WHERE id = $1`, [turnId]);
    const reserved = Number(row.reserved_tokens);
    const reservedOn = row.budget_day as string;
    expect(reserved).toBeGreaterThan(0);
    expect(reservedOn).not.toBe(sentinel);
    expect(await dayUse(reservedOn)).toBeGreaterThanOrEqual(reserved);
    const target = opts.budgetDay === undefined ? sentinel : opts.budgetDay;
    await kit.owner.query(`UPDATE core.ai_message SET budget_day = $2::date WHERE id = $1`, [turnId, target]);
    await kit.redis.decrby(quota.budgetKey(org.orgId, reservedOn), reserved);
    await kit.redis.incrby(quota.budgetKey(org.orgId, sentinel), reserved);
    await kit.redis.expire(quota.budgetKey(org.orgId, sentinel), 3 * 86_400);
    return { reserved, reservedOn, reservedOnAfterMove: await dayUse(reservedOn) };
  };
  /** Every adjustBudget call made for this organisation went to SENTINEL. */
  const adjustDays = (spy: jest.SpyInstance) => spy.mock.calls.filter((c) => c[0] === org.orgId).map((c) => c[1] as string);
  const fakeRunning = (turnId: string) =>
    kit.owner.query(`UPDATE core.ai_message SET status = 'running', lease_token = gen_random_uuid(), lease_expires_at = now() + interval '5 minutes', started_at = now() WHERE id = $1`, [turnId]);
  const endFake = (turnId: string) =>
    kit.owner.query(`UPDATE core.ai_message SET status = 'failed', error_code = 'AI_INTERNAL_ERROR', lease_token = NULL, lease_expires_at = NULL, completed_at = now() WHERE id = $1 AND status = 'running'`, [turnId]);
  const run = (conversationId: string, turnId: string) => kit.runner.run(jobFor(org.ceo, conversationId, turnId));
  const cancel = (token: string, conversationId: string, turnId: string) => kit.http().post(`/rest/v1/ai/conversations/${conversationId}/turns/${turnId}/cancel`).set(bearer(token)).send({});
  const asTenant = (sql: string, params: unknown[] = []) =>
    tenant.runInTenantContext({ organisationId: org.ceo.organisationId, workspaceId: org.ceo.workspaceId, userId: org.ceo.userId, role: '' }, (m) => m.query(sql, params));

  describe('schema and privileges', () => {
    it('budget_day is a nullable date with no default and the §97 comment', async () => {
      const [col] = await kit.owner.query(
        `SELECT format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null, a.atthasdef AS has_default, col_description(a.attrelid, a.attnum) AS comment
           FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'core.ai_message'::regclass AND a.attname = 'budget_day' AND NOT a.attisdropped`,
      );
      expect(col).toEqual({
        type: 'date',
        not_null: false,
        has_default: false,
        comment: "UTC day the turn's token reservation was taken against (BUG-011). Written once at insert; never updated. NULL on rows from before BUG-011: read as (created_at AT TIME ZONE 'UTC')::date.",
      });
    });

    it('crewflow_app may read and insert budget_day but never update it (no column grant), and RLS / FORCE are unchanged', async () => {
      const [p] = await kit.owner.query(
        `SELECT has_column_privilege('crewflow_app', 'core.ai_message', 'budget_day', 'SELECT') AS s,
                has_column_privilege('crewflow_app', 'core.ai_message', 'budget_day', 'INSERT') AS i,
                has_column_privilege('crewflow_app', 'core.ai_message', 'budget_day', 'UPDATE') AS u,
                (SELECT relrowsecurity FROM pg_class WHERE oid = 'core.ai_message'::regclass) AS rls,
                (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'core.ai_message'::regclass) AS forced`,
      );
      expect(p).toEqual({ s: true, i: true, u: false, rls: true, forced: true });
    });

    it('the runtime login in its own tenant context cannot change budget_day (42501), and the stored day is unchanged', async () => {
      const conversationId = await newConversation(kit, org.token);
      const turn = await ask(kit, org.token, conversationId, 'Budget day write');
      expect(turn.status).toBe(202);
      const before = await storedDay(turn.turnId);
      expect(before).toBe(utcDay(new Date((await kit.owner.query(`SELECT created_at FROM core.ai_message WHERE id = $1`, [turn.turnId]))[0].created_at)));
      const err = await asTenant(`UPDATE core.ai_message SET budget_day = $2::date WHERE id = $1`, [turn.turnId, sentinel]).catch((e: unknown) => e);
      expect(pgCode(err)).toBe('42501');
      expect(await storedDay(turn.turnId)).toBe(before);
      await cancel(org.token, conversationId, turn.turnId);
    });

    it('the runtime login with no tenant context bound reads zero ai_message rows while rows exist', async () => {
      const conversationId = await newConversation(kit, org.token);
      const turn = await ask(kit, org.token, conversationId, 'Budget day rls');
      expect((await kit.owner.query(`SELECT count(*)::int AS n FROM core.ai_message WHERE id = $1`, [turn.turnId]))[0].n).toBe(1);
      expect(await kit.runtime.query(`SELECT count(*)::int AS n FROM core.ai_message`)).toEqual([{ n: 0 }]);
      expect(await kit.runtime.query(`SELECT count(*)::int AS n FROM core.ai_message WHERE budget_day IS NOT NULL`)).toEqual([{ n: 0 }]);
      await cancel(org.token, conversationId, turn.turnId);
    });

    it('the migration SQL is exactly §97 D and up()/down() are idempotent (rolled back)', async () => {
      expect(AI_MESSAGE_BUDGET_DAY_UP_SQL).toEqual([
        `SET LOCAL lock_timeout = '10s'`,
        `ALTER TABLE core.ai_message ADD COLUMN IF NOT EXISTS budget_day date`,
        `COMMENT ON COLUMN core.ai_message.budget_day IS
  'UTC day the turn''s token reservation was taken against (BUG-011). Written once at insert; never updated. NULL on rows from before BUG-011: read as (created_at AT TIME ZONE ''UTC'')::date.'`,
      ]);
      expect(AI_MESSAGE_BUDGET_DAY_DOWN_SQL).toEqual([`ALTER TABLE core.ai_message DROP COLUMN IF EXISTS budget_day`]);
      const qr = kit.owner.createQueryRunner();
      await qr.connect();
      await qr.startTransaction();
      try {
        const migration = new AiMessageBudgetDay1786724540000();
        await migration.up(qr); // already applied: a no-op
        const present = async () => (await qr.query(`SELECT count(*)::int AS n FROM pg_attribute WHERE attrelid = 'core.ai_message'::regclass AND attname = 'budget_day' AND NOT attisdropped`))[0].n;
        expect(await present()).toBe(1);
        await migration.down(qr);
        expect(await present()).toBe(0);
        await migration.down(qr); // re-runnable
        await migration.up(qr);
        expect(await present()).toBe(1);
      } finally {
        await qr.rollbackTransaction();
        await qr.release();
      }
    });
  });

  describe('every refund goes to budget_day', () => {
    it('a new turn stores the day its reservation was taken against (the day passed to reserveBudget)', async () => {
      const reserve = jest.spyOn(quota, 'reserveBudget');
      const conversationId = await newConversation(kit, org.token);
      const turn = await ask(kit, org.token, conversationId, 'Budget day insert');
      expect(turn.status).toBe(202);
      const calls = reserve.mock.calls.filter((c) => c[0] === org.orgId);
      expect(calls).toHaveLength(1);
      expect(await storedDay(turn.turnId)).toBe(calls[0]![1]);
      await cancel(org.token, conversationId, turn.turnId);
    });

    it('deleting a conversation with a queued turn refunds budget_day', async () => {
      const conversationId = await newConversation(kit, org.token);
      const turn = await ask(kit, org.token, conversationId, 'Budget day remove');
      const moved = await moveReservation(turn.turnId);
      const adjust = jest.spyOn(quota, 'adjustBudget');
      expect((await kit.http().delete(`/rest/v1/ai/conversations/${conversationId}`).set(bearer(org.token))).status).toBe(204);
      expect(adjustDays(adjust)).toEqual([sentinel]);
      expect(await dayUse(sentinel)).toBe(0);
      expect(await dayUse(moved.reservedOn)).toBe(moved.reservedOnAfterMove);
    });

    it('cancelling a queued turn refunds budget_day', async () => {
      const conversationId = await newConversation(kit, org.token);
      const turn = await ask(kit, org.token, conversationId, 'Budget day cancel');
      const moved = await moveReservation(turn.turnId);
      const adjust = jest.spyOn(quota, 'adjustBudget');
      const res = await cancel(org.token, conversationId, turn.turnId);
      expect([res.status, res.body.status]).toEqual([200, 'cancelled']);
      expect(adjustDays(adjust)).toEqual([sentinel]);
      expect(await dayUse(sentinel)).toBe(0);
      expect(await dayUse(moved.reservedOn)).toBe(moved.reservedOnAfterMove);
    });

    it('a row from before BUG-011 (budget_day NULL) is refunded on its created_at day', async () => {
      const conversationId = await newConversation(kit, org.token);
      const turn = await ask(kit, org.token, conversationId, 'Budget day null');
      const moved = await moveReservation(turn.turnId, { budgetDay: null });
      await kit.owner.query(`UPDATE core.ai_message SET created_at = ($2::date + time '12:00') AT TIME ZONE 'UTC' WHERE id = $1`, [turn.turnId, sentinel]);
      expect(await storedDay(turn.turnId)).toBeNull();
      const adjust = jest.spyOn(quota, 'adjustBudget');
      const res = await cancel(org.token, conversationId, turn.turnId);
      expect(res.body.status).toBe('cancelled');
      expect(adjustDays(adjust)).toEqual([sentinel]);
      expect(await dayUse(sentinel)).toBe(0);
      expect(await dayUse(moved.reservedOn)).toBe(moved.reservedOnAfterMove);
    });

    it('cancelling a running turn cancels its queued successor and refunds the successor on its budget_day', async () => {
      const conversationId = await newConversation(kit, org.token);
      const first = await ask(kit, org.token, conversationId, 'Budget day first');
      await fakeRunning(first.turnId);
      try {
        const second = await ask(kit, org.token, conversationId, 'Budget day successor');
        expect(second.status).toBe(202);
        const moved = await moveReservation(second.turnId);
        const adjust = jest.spyOn(quota, 'adjustBudget');
        const res = await cancel(org.token, conversationId, first.turnId);
        expect(res.body.status).toBe('cancelling');
        expect((await turnRow(kit, second.turnId)).status).toBe('cancelled');
        expect(adjustDays(adjust)).toEqual([sentinel]);
        expect(await dayUse(sentinel)).toBe(0);
        expect(await dayUse(moved.reservedOn)).toBe(moved.reservedOnAfterMove);
      } finally {
        await endFake(first.turnId);
      }
    });

    it('a successor past the wait cap fails AI_SERVICE_UNAVAILABLE and is refunded on its budget_day; no model call', async () => {
      const counting = countingDeterministicModel();
      kit.setModel(counting.model);
      const conversationId = await newConversation(kit, org.token);
      const first = await ask(kit, org.token, conversationId, 'Budget day cap first');
      await fakeRunning(first.turnId);
      try {
        const second = await ask(kit, org.token, conversationId, 'Budget day cap second');
        const moved = await moveReservation(second.turnId);
        await kit.owner.query(`UPDATE core.ai_message SET created_at = now() - interval '200 seconds' WHERE id = $1`, [second.turnId]);
        const adjust = jest.spyOn(quota, 'adjustBudget');
        expect(await run(conversationId, second.turnId)).toBe('failed');
        expect(await turnRow(kit, second.turnId)).toMatchObject({ status: 'failed', error_code: 'AI_SERVICE_UNAVAILABLE' });
        expect(counting.calls.n).toBe(0);
        expect(adjustDays(adjust)).toEqual([sentinel]);
        expect(await dayUse(sentinel)).toBe(0);
        expect(await dayUse(moved.reservedOn)).toBe(moved.reservedOnAfterMove);
      } finally {
        await endFake(first.turnId);
      }
    });

    it('a successor whose deferral cannot be scheduled fails and is refunded on its budget_day', async () => {
      const counting = countingDeterministicModel();
      kit.setModel(counting.model);
      const conversationId = await newConversation(kit, org.token);
      const first = await ask(kit, org.token, conversationId, 'Budget day defer first');
      await fakeRunning(first.turnId);
      try {
        const second = await ask(kit, org.token, conversationId, 'Budget day defer second');
        const moved = await moveReservation(second.turnId);
        jest.spyOn(kit.moduleRef.get(AiTurnQueueService), 'enqueueTurn').mockRejectedValue(new Error('queue down'));
        const adjust = jest.spyOn(quota, 'adjustBudget');
        expect(await run(conversationId, second.turnId)).toBe('failed');
        expect(await turnRow(kit, second.turnId)).toMatchObject({ status: 'failed', error_code: 'AI_SERVICE_UNAVAILABLE' });
        expect(counting.calls.n).toBe(0);
        expect(adjustDays(adjust)).toEqual([sentinel]);
        expect(await dayUse(sentinel)).toBe(0);
        expect(await dayUse(moved.reservedOn)).toBe(moved.reservedOnAfterMove);
      } finally {
        await endFake(first.turnId);
      }
    });

    it('a stale queued turn ended by the sweep is refunded on its budget_day', async () => {
      const conversationId = await newConversation(kit, org.token);
      const turn = await ask(kit, org.token, conversationId, 'Budget day stale');
      const moved = await moveReservation(turn.turnId);
      await kit.owner.query(`UPDATE core.ai_message SET created_at = now() - interval '2 hours' WHERE id = $1`, [turn.turnId]);
      const adjust = jest.spyOn(quota, 'adjustBudget');
      expect(await kit.runner.finaliseStaleQueued(jobFor(org.ceo, conversationId, turn.turnId), 3_600_000)).toBe(true);
      expect(await turnRow(kit, turn.turnId)).toMatchObject({ status: 'failed', error_code: 'AI_WORKER_INTERRUPTED' });
      expect(adjustDays(adjust)).toEqual([sentinel]);
      expect(await dayUse(sentinel)).toBe(0);
      expect(await dayUse(moved.reservedOn)).toBe(moved.reservedOnAfterMove);
    });

    it('a turn that runs to completion reconciles its reservation on its budget_day (usage - reserved)', async () => {
      const counting = countingDeterministicModel();
      kit.setModel(counting.model);
      const conversationId = await newConversation(kit, org.token);
      const turn = await ask(kit, org.token, conversationId, 'Budget day finalise');
      const moved = await moveReservation(turn.turnId);
      const adjust = jest.spyOn(quota, 'adjustBudget');
      expect(await run(conversationId, turn.turnId)).toBe('completed');
      const row = await turnRow(kit, turn.turnId);
      const used = Number(row.input_tokens) + Number(row.output_tokens);
      expect(adjust).toHaveBeenCalledWith(org.orgId, sentinel, used - moved.reserved);
      // The reservation's reconciliation never went to another day (a title, if generated, reserves and settles on its own day).
      expect(adjust.mock.calls.filter((c) => c[0] === org.orgId && c[2] === used - moved.reserved).map((c) => c[1])).toEqual([sentinel]);
      expect(await dayUse(sentinel)).toBe(used);
    });

    it('finalise of a turn whose row is gone uses the day the Worker holds; with nothing known it adjusts nothing (fail closed)', async () => {
      const conversationId = await newConversation(kit, org.token);
      const ids = jobFor(org.ceo, conversationId, randomUUID());
      const result = { status: 'completed' as const, errorCode: null, content: '', toolCalls: [], usage: { ...NO_USAGE, inputTokens: 5, outputTokens: 7 } };
      await kit.redis.incrby(quota.budgetKey(org.orgId, sentinel), 100);
      await kit.redis.expire(quota.budgetKey(org.orgId, sentinel), 3 * 86_400);
      const adjust = jest.spyOn(quota, 'adjustBudget');
      expect(await kit.runner.finalise(ids, randomUUID(), result, { createdAt: new Date(), reservedTokens: 100, budgetDay: sentinel })).toBe(true);
      expect(adjustDays(adjust)).toEqual([sentinel]);
      expect(await dayUse(sentinel)).toBe(12);
      adjust.mockClear();
      expect(await kit.runner.finalise({ ...ids, turnId: randomUUID() }, randomUUID(), result)).toBe(true);
      expect(adjustDays(adjust)).toEqual([]);
      expect(await dayUse(sentinel)).toBe(12);
      expect(await dayUse(utcDay())).toBe(0);
    });

    it("another organisation's CEO cannot cancel the turn (404); its reservation stays where it was", async () => {
      const other = await aiOrganisation(kit, `ai-budget-day-other-${n}`);
      const conversationId = await newConversation(kit, org.token);
      const turn = await ask(kit, org.token, conversationId, 'Budget day foreign');
      const moved = await moveReservation(turn.turnId);
      const adjust = jest.spyOn(quota, 'adjustBudget');
      expect((await cancel(other.token, conversationId, turn.turnId)).status).toBe(404);
      expect((await turnRow(kit, turn.turnId)).status).toBe('queued');
      expect(adjust).not.toHaveBeenCalled();
      expect(await dayUse(sentinel)).toBe(moved.reserved);
      expect(await storedDay(turn.turnId)).toBe(sentinel);
      await cancel(org.token, conversationId, turn.turnId);
      expect(await dayUse(sentinel)).toBe(0);
    });
  });
});
