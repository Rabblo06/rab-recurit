import 'reflect-metadata';
import { DataSource, Logger } from 'typeorm';

import { SEARCH_PATH_TRAP_VAR } from '../../engine/core-modules/tenant/business-tables';
import { SchemaResolverService, workspaceSchemaName } from '../../engine/core-modules/tenant/schema-resolver.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { WorkspaceExecutionContext } from '../../engine/core-modules/tenant/workspace-execution-context';
import { integrationTestDatabase } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * Recruit §8 S8-0 (measurement only; plan-docs/s8names-INVENTORY.md §5): how many statements each binder sends inside its
 * transaction BEFORE the caller's first statement, on real PostgreSQL, through one pooled connection (pool max 1).
 *
 * Counted from TypeORM's own query log: every statement after the transaction start and before a marker the callback
 * sends first. Transaction control (START TRANSACTION / BEGIN / COMMIT / ROLLBACK / SAVEPOINT) is not counted. Each row
 * is printed (`[s8-0]` lines: the count and the statements, never parameter values) so the before/after of every §8 PR
 * can be read from CI output.
 *
 * The assertions are CEILINGS (today's count on main), so this file passes before and after each §8 PR and changes no
 * gate: a binder that sends MORE statements than today fails. Expected after §8 (S8-2, S8-3a): 1 on every row.
 *
 * The resolver is a stub that answers the derived schema name without a statement, like a routing-cache hit; the
 * registry read of a cache miss (one more statement, before and after §8) is not measured here.
 * Skipped (NOT a pass) unless TEST_DATABASE_URL is the owner login.
 */
const env = integrationTestDatabase();
const OWNER = env.app.login === 'crewflow_owner';
const suite = OWNER ? describe : describe.skip;
if (!OWNER) console.warn('[s8-0 statements per transaction] SKIPPED: TEST_DATABASE_URL is not the owner login crewflow_owner (NOT a pass).'); // eslint-disable-line no-console

const ORG = '00000000-0000-4000-8000-0000000008e1';
const WS = '00000000-0000-4000-8000-0000000008e2';
const USER = '00000000-0000-4000-8000-0000000008e3';
const CTX = { organisationId: ORG, workspaceId: null, userId: USER, role: '', actorType: 'worker' as const };
const WS_CTX = { ...CTX, workspaceId: WS };
const WEC_CTX = { ...WS_CTX, role: 'manager' };

const MARKER = `SELECT 's8-0 marker' AS marker`;
const CONTROL = /^\s*(START TRANSACTION|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE SAVEPOINT|SET TRANSACTION)\b/i;

/** Statement texts only (no parameters), in order. */
class RecordingLogger implements Logger {
  readonly statements: string[] = [];
  logQuery(query: string): void {
    this.statements.push(query);
  }
  logQueryError(): void {}
  logQuerySlow(): void {}
  logSchemaBuild(): void {}
  logMigration(): void {}
  log(): void {}
}

const resolver = {
  resolve: async (_m: unknown, workspaceId: string) => (workspaceId === WS ? workspaceSchemaName(WS) : Promise.reject(new Error('unexpected workspace'))),
} as unknown as SchemaResolverService;

suite('recruit §8 S8-0: statements per transaction before the caller runs (real PostgreSQL, pool max 1)', () => {
  let dataSource: DataSource;
  let logger: RecordingLogger;
  let tenant: TenantContextService;
  let exec: WorkspaceExecutionContext;

  // Measured with the test-only trap OFF (the trap job sets it for every suite); the value found is put back after each test.
  const trapFound = process.env[SEARCH_PATH_TRAP_VAR];
  beforeEach(() => {
    delete process.env[SEARCH_PATH_TRAP_VAR];
  });
  afterEach(() => {
    if (trapFound === undefined) delete process.env[SEARCH_PATH_TRAP_VAR];
    else process.env[SEARCH_PATH_TRAP_VAR] = trapFound;
  });

  beforeAll(async () => {
    logger = new RecordingLogger();
    dataSource = new DataSource({ type: 'postgres', url: process.env.TEST_DATABASE_URL, entities: [], synchronize: false, logging: ['query'], logger, extra: { max: 1 } });
    await dataSource.initialize();
    tenant = new TenantContextService(dataSource, resolver);
    exec = new WorkspaceExecutionContext(dataSource, resolver);
  });
  afterAll(async () => {
    await dataSource?.destroy();
  });

  /** Runs `run`, whose callback must send MARKER first, and returns the non-control statements logged before it. */
  const measure = async (label: string, run: (marker: (m: { query: (sql: string) => Promise<unknown> }) => Promise<unknown>) => Promise<unknown>) => {
    logger.statements.length = 0;
    await run((m) => m.query(MARKER));
    const at = logger.statements.indexOf(MARKER);
    expect(at).toBeGreaterThanOrEqual(0);
    const before = logger.statements.slice(0, at).filter((sql) => !CONTROL.test(sql));
    // eslint-disable-next-line no-console
    console.log(`[s8-0] ${label}: ${before.length} statement(s)\n${before.map((sql) => `  - ${sql.replace(/\s+/g, ' ').slice(0, 160)}`).join('\n')}`);
    return before;
  };

  it.each([
    // [label, ceiling on main today]
    ['tenant transaction, no workspace', 1],
    ['tenant transaction, no workspace, read-only', 1],
    ['workspace transaction (resolver answers without a statement, like a routing-cache hit)', 2],
    ['workspace execution context (same resolver)', 2],
  ] as const)('%s: at most %i statement(s) before the caller', async (label, ceiling) => {
    const runs: Record<string, Parameters<typeof measure>[1]> = {
      'tenant transaction, no workspace': (marker) => tenant.runInTenantContext(CTX, marker),
      'tenant transaction, no workspace, read-only': (marker) => tenant.runInTenantContext(CTX, marker, { readOnly: true }),
      'workspace transaction (resolver answers without a statement, like a routing-cache hit)': (marker) => tenant.runInWorkspaceContext(WS_CTX, marker),
      'workspace execution context (same resolver)': (marker) => exec.run(WEC_CTX, marker),
    };
    const before = await measure(label, runs[label]!);
    expect(before.length).toBeGreaterThanOrEqual(1); // the binding SELECT itself
    expect(before.length).toBeLessThanOrEqual(ceiling);
  });
});
