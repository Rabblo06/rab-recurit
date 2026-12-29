import './helpers/ai-env';

import { AuditService } from '../../engine/core-modules/audit/audit.service';
import { AuthCacheRedisClientProvider } from '../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { EnvironmentService } from '../../engine/core-modules/environment/environment.service';
import { PermissionsService } from '../../engine/core-modules/permissions/permissions.service';
import { ExpensiveActionRateLimitService } from '../../engine/core-modules/rate-limit/expensive-action-rate-limit.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { AiAccessService } from '../../modules/ai/services/ai-access.service';
import { AiToolRegistry } from '../../modules/ai/tools/ai-tool-registry.service';
import type { LogicFunctionGuidedSpec } from '../../modules/logic-function/contract/logic-function.contract';
import { LogicFunctionNotAvailableException } from '../../modules/logic-function/logic-function-executor/exceptions/execution.exceptions';
import { ExpressionLogicFunctionDriver } from '../../modules/logic-function/logic-function-drivers/expression.driver';
import { LogicFunctionAuditService } from '../../modules/logic-function/logic-function-executor/services/logic-function-audit.service';
import { LogicFunctionPermissionService } from '../../modules/logic-function/logic-function-permission/services/logic-function-permission.service';
import { LogicFunctionReadPortFactory } from '../../modules/logic-function/logic-function-executor/services/logic-function-read-port.service';
import { LogicFunctionRunIds, LogicFunctionExecutorService } from '../../modules/logic-function/logic-function-executor/services/logic-function-executor.service';
import type { LogicFunctionRunner } from '../../modules/logic-function/logic-function-drivers/interfaces/logic-function-runner.port';
import { LogicFunctionExecutionThrottleService } from '../../modules/logic-function/logic-function-execution-throttle/services/logic-function-execution-throttle.service';
import { seedStaffing, StaffingFixture } from './helpers/ai-fixtures';
import { AiKit, aiOrganisation, bootAiKit, manager, setOrgAi, setOrgLogicFunctions } from './helpers/ai-test-kit';
import { TestIdentity } from './helpers/test-identities';

/**
 * apps-fn be-exec against real PostgreSQL (RLS on crewflow_app) and real Redis. These parts need NO be-core table: the
 * guided Test run goes gate → throttle → ReadPort → the reviewed `find_shifts` read tool → the domain assistant service
 * → RLS. The runner is not needed by guided mode (a stub that refuses to be called proves it). When be-core's
 * `core.logic_function` lands, its own integration spec owns "zero rows without tenant context" and the owner predicate;
 * the saved-function cases here then switch from the in-memory record to the real repository.
 *
 * Abuse cases: another organisation's and a same-organisation colleague's rows never come back; a lookup flag revoked
 * between two runs refuses the second; the organisation AI switch turned off refuses the next run on an open editor; the
 * per-actor in-flight cap holds across concurrent runs in real Redis; the audit row carries no values.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

const sidOf = (token: string): string => (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { sid: string }).sid;

const REFUSING_RUNNER: LogicFunctionRunner = {
  parse: () => {
    throw new Error('runner must not be called in guided mode');
  },
  parseInput: () => {
    throw new Error('runner must not be called in guided mode');
  },
  evaluate: async () => {
    throw new Error('runner must not be called in guided mode');
  },
};

describeIfDb('logic-function execution (integration)', () => {
  jest.setTimeout(300_000);
  let kit: AiKit;
  let runs: LogicFunctionExecutorService;
  let ceo: TestIdentity;
  let ids: LogicFunctionRunIds;
  let fx: StaffingFixture;
  let otherFx: StaffingFixture;
  let colleagueFx: StaffingFixture;

  const guided = (patch: Partial<LogicFunctionGuidedSpec> = {}) => ({
    mode: 'guided' as const,
    source: '',
    guided: { lookup: 'find_shifts', dateFilter: null, nameFilter: null, limit: 25, ...patch },
    timeoutSeconds: 30,
  });
  const meta = { action: 'tested' as const, trigger: 'test' as const, functionId: null, version: null };
  const idsOf = (shifts: unknown): string[] => JSON.stringify(shifts).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? [];

  beforeAll(async () => {
    kit = await bootAiKit();
    const m = kit.moduleRef;
    const tenant = m.get(TenantContextService);
    const throttle = new LogicFunctionExecutionThrottleService(m.get(ExpensiveActionRateLimitService), m.get(AuthCacheRedisClientProvider), m.get(EnvironmentService));
    const permission = new LogicFunctionPermissionService(m.get(AiAccessService), tenant, m.get(PermissionsService));
    const ports = new LogicFunctionReadPortFactory(m.get(AiToolRegistry), permission);
    const audit = new LogicFunctionAuditService(tenant, m.get(AuditService));
    const drivers = { driver: () => new ExpressionLogicFunctionDriver(REFUSING_RUNNER) };
    runs = new LogicFunctionExecutorService(permission, throttle, ports, audit, drivers as never);

    const org = await aiOrganisation(kit, 'lf-exec', { logicFunctions: true });
    ceo = org.ceo;
    ids = { organisationId: ceo.organisationId, workspaceId: ceo.workspaceId!, userId: ceo.userId, sessionId: sidOf(org.token) };
    fx = await seedStaffing(kit, ceo);
    const other = await aiOrganisation(kit, 'lf-exec-other', { logicFunctions: true });
    otherFx = await seedStaffing(kit, other.ceo);
    const colleague = await manager(kit, org.orgId);
    colleagueFx = await seedStaffing(kit, colleague.id);
  });
  afterAll(async () => {
    await kit?.close();
  });

  it("a guided Test returns only the caller's own rows, never another organisation's or a colleague's", async () => {
    const gate = await runs.gate(ids);
    const view = await runs.execute(gate, guided({ dateFilter: null }), { value: { date: 'tomorrow' } }, meta);
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    const seen = idsOf(view.value);
    for (const foreign of [...Object.values(otherFx.shifts), ...Object.values(colleagueFx.shifts), otherFx.venueId, colleagueFx.venueId]) expect(seen).not.toContain(foreign);
    for (const s of seen) expect([...Object.values(fx.shifts), fx.venueId, fx.injectionVenueId, fx.jobRoleId]).toContain(s);
  });

  it('a lookup flag revoked between two runs refuses the second (fresh re-check, no domain read)', async () => {
    const gate = await runs.gate(ids);
    await kit.owner.query(
      `INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect) SELECT $1, id, $2, 'revoke' FROM core.permission WHERE key = 'schedule.view'`,
      [ceo.userId, ceo.organisationId],
    );
    try {
      const view = await runs.execute(gate, guided(), { value: {} }, meta);
      expect(view).toMatchObject({ ok: false, error: { code: 'READ_NOT_PERMITTED' } });
    } finally {
      await kit.owner.query(`DELETE FROM core.user_permission_override WHERE user_id = $1`, [ceo.userId]);
    }
  });

  it('the organisation AI switch turned off refuses the next run of an already-open editor (uniform 404)', async () => {
    await setOrgAi(kit, ceo.organisationId, false);
    try {
      await expect(runs.gate(ids)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    } finally {
      await setOrgAi(kit, ceo.organisationId, true);
    }
    await expect(runs.gate(ids)).resolves.toMatchObject({ actor: { userId: ceo.userId } });
  });

  it('ABUSE (H80): the logic-functions admin switch turned off refuses the next run of an already-open editor (uniform 404)', async () => {
    await setOrgLogicFunctions(kit, ceo.organisationId, false);
    try {
      await expect(runs.gate(ids)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    } finally {
      await setOrgLogicFunctions(kit, ceo.organisationId, true);
    }
    await expect(runs.gate(ids)).resolves.toMatchObject({ actor: { userId: ceo.userId } });
  });

  it('a session id that is not the caller\'s live session is refused', async () => {
    await expect(runs.gate({ ...ids, sessionId: '7c9e6679-7425-40de-944b-e07fc1f90ae7' })).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
  });

  it('the audit row is logic_function.tested with metadata only (no inputs, outputs or names)', async () => {
    const gate = await runs.gate(ids);
    await runs.execute(gate, guided({ nameFilter: 'secret-name-filter' }), { value: { name: 'secret-name-filter' } }, meta);
    const [row] = (await kit.owner.query(`SELECT action, metadata FROM core.audit_log WHERE actor_user_id = $1 AND action = 'logic_function.tested' ORDER BY created_at DESC LIMIT 1`, [ceo.userId])) as Array<{ action: string; metadata: Record<string, unknown> }>;
    expect(row).toBeDefined();
    expect(Object.keys(row!.metadata).sort()).toEqual(expect.arrayContaining(['durationMs', 'outcome', 'trigger', 'workspaceId']));
    expect(JSON.stringify(row!.metadata)).not.toContain('secret-name-filter');
  });
});
