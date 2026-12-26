/**
 * Phase B (B5/P6): startup connection-budget check. Every API and Worker instance computes the WHOLE deployment's
 * worst-case connection count from one shared, declared deployment shape and compares it with what the database server
 * actually allows. Configured total above capacity → refuse to start (fail closed). Instance counts not declared → warn
 * and skip (owner rule).
 *
 * Deployment shape (environment, identical in every service of one deployment):
 *   PG_EXPECTED_API_INSTANCES        peak API instances at once, INCLUDING rolling-deploy overlap (old + new)
 *   PG_EXPECTED_WORKER_INSTANCES     peak Worker containers at once
 *   PG_EXPECTED_API_POOL_MAX         default 10 — the API pool (PG_POOL_MAX_CONNECTIONS of the API processes)
 *   PG_EXPECTED_WORKER_POOL_MAX      default 12 — the Worker runtime pool (PG_POOL_MAX_CONNECTIONS of the Worker)
 *   PG_EXPECTED_MIGRATE_CONNECTIONS  default 5  — the API's migrate-on-start child while it runs (owner login, XD-05: its
 *                                    migration pool MIGRATION_POOL_MAX 4 + one login client for the marker read and the
 *                                    SIGTERM self-cancel; there is no separate rab-migrate step any more)
 *   PG_PROVIDER_RESERVED_CONNECTIONS default 0  — slots a managed provider keeps for itself beyond what the server
 *                                    reports (declared by the operator; see the runbook)
 *   WORKER_DISPATCH_MODE             default poll — Phase D: `event` adds one LISTEN connection per Worker replica (direct
 *                                    endpoint, crewflow_worker). In event mode set it in EVERY service of the deployment
 *                                    (the API ignores it otherwise) so each process budgets the listeners.
 * Each process also verifies that ITS OWN pool is not larger than the budgeted value for its role: otherwise the shared
 * calculation would understate the real total, so that too refuses to start.
 *
 * Per Worker container, from the code (Phase B audit; file:line in the A3/A4 report):
 *   runtime pool PG_EXPECTED_WORKER_POOL_MAX + direct/lock pool 6 (5 lock-holding scans + 1) + BullMQ scan-lock client 1
 *   + storage-reconcile lock client 1 + daily workspace checks 2 (the drift client and the core-orphan client, each a
 *   dedicated pg.Client: workspace-schema-drift.job.ts, workspace-core-orphans.job.ts; two separate leased loops that may
 *   overlap, so both are counted. The row was the in-process provisioner's until Part C4 retired provisioning in the Worker).
 * Boot probes are short-lived and sequential (runtime guard, boot gates, session probe); BOOT_PROBE_ALLOWANCE covers
 * the probes of one starting process plus one operator session.
 *
 * Per API instance, on top of its pool: the /readyz `databaseLogin` probe (engine/core-modules/health/database-login.health.ts)
 * opens ONE dedicated connection on the runtime login at a time (single flight, at most one login per 5 s, closed at once):
 * API_HEALTH_LOGIN_PROBE_CONNECTIONS, counted against the runtime login like the pool.
 *
 * Phase D event mode: + 1 listener connection per Worker replica (WORKER_DISPATCH_LISTENER_CONNECTIONS).
 *
 * Capacity: max_connections − superuser_reserved_connections − reserved_connections (PostgreSQL 16) − the RDS-style
 * rds.rds_superuser_reserved_connections when the server reports it − PG_PROVIDER_RESERVED_CONNECTIONS. Also bounded by
 * the database's datconnlimit and the checking login's rolconnlimit.
 *
 * XD-05 (Phase X2.5): on the owner login every row is the SAME login, crewflow_owner: the API and Worker pools, the
 * Worker's in-process provisioner clients, the API's migrate-on-start child, the boot probes and an operator session. So
 * every row is now `runtimeRole: true` and a rolconnlimit on crewflow_owner is compared with the whole total (before, the
 * provisioner, migrate and probe rows were left out, so the check understated the login's use by 2 × Workers + 6 at the
 * old defaults).
 * A crewflow_worker login (the legacy global claim mode) is still compared with the Worker rows only.
 */

export const WORKER_DIRECT_POOL_MAX_BUDGET = 6;
export const WORKER_SCAN_LOCK_CONNECTIONS = 1;
export const WORKER_STORAGE_LOCK_CONNECTIONS = 1;
export const WORKER_DAILY_CHECK_CONNECTIONS = 2;
export const BOOT_PROBE_ALLOWANCE = 3;
/** The /readyz fresh-login probe of one API instance: single flight, so never more than one connection at once. */
export const API_HEALTH_LOGIN_PROBE_CONNECTIONS = 1;
/** Phase D (D2): the LISTEN crewflow_worker_wake connection of one Worker replica in WORKER_DISPATCH_MODE=event. */
export const WORKER_DISPATCH_LISTENER_CONNECTIONS = 1;

export const DEFAULT_API_POOL_MAX = 10;
export const DEFAULT_WORKER_POOL_MAX = 12;
/** XD-05: the API's migrate-on-start child: MIGRATION_POOL_MAX (4, locked-migration-runner.ts) + 1 login client. Was 3. */
export const DEFAULT_MIGRATE_CONNECTIONS = 5;

export const CONNECTION_BUDGET_ENV_NAMES = [
  'PG_EXPECTED_API_INSTANCES',
  'PG_EXPECTED_WORKER_INSTANCES',
  'PG_EXPECTED_API_POOL_MAX',
  'PG_EXPECTED_WORKER_POOL_MAX',
  'PG_EXPECTED_MIGRATE_CONNECTIONS',
  'PG_PROVIDER_RESERVED_CONNECTIONS',
] as const;

export class ConnectionBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectionBudgetError';
  }
}

type Env = Record<string, string | undefined>;

export interface DeploymentShape {
  apiInstances: number;
  workerInstances: number;
  apiPoolMax: number;
  workerPoolMax: number;
  migrateConnections: number;
  providerReserved: number;
  /** Phase D: Worker dispatch mode (default poll). event → one listener connection per Worker replica. */
  workerDispatchMode?: 'poll' | 'event';
}

export interface BudgetRow {
  item: string;
  each: number;
  count: number;
  total: number;
  /** Whether these connections log in as the runtime login (counted against its rolconnlimit). Owner login: every row. */
  runtimeRole: boolean;
  /** Phase D: opened by the Worker's runtime login (crewflow_app or crewflow_worker) — a crewflow_worker rolconnlimit covers these only. */
  workerLogin?: boolean;
}

export interface BudgetPlan {
  rows: BudgetRow[];
  total: number;
  runtimeRoleTotal: number;
  /** Phase D: connections opened by the Worker runtime login (compared with crewflow_worker's rolconnlimit). */
  workerRoleTotal: number;
}

export interface ServerCapacity {
  maxConnections: number;
  superuserReserved: number;
  reserved: number;
  providerSettingReserved: number;
  roleLimit: number | null;
  databaseLimit: number | null;
  /** Phase D: the checking login (current_user), so its rolconnlimit is compared with the rows it opens. */
  login?: string;
}

export interface BudgetEvaluation {
  ok: boolean;
  capacity: number;
  problems: string[];
}

function intEnv(env: Env, name: string, fallback: number | null, min: number, max: number): number | null {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d{1,6}$/.test(raw)) throw new ConnectionBudgetError(`${name} must be a whole number. Refusing to start.`);
  const n = Number(raw);
  if (n < min || n > max) throw new ConnectionBudgetError(`${name} must be between ${min} and ${max}. Refusing to start.`);
  return n;
}

/** Reads the shared deployment shape. Null when either instance count is not declared (→ warn, not checked). */
export function readDeploymentShape(env: Env): { shape: DeploymentShape | null; missing: string[] } {
  const apiInstances = intEnv(env, 'PG_EXPECTED_API_INSTANCES', null, 0, 1000);
  const workerInstances = intEnv(env, 'PG_EXPECTED_WORKER_INSTANCES', null, 0, 1000);
  const shapeRest = {
    apiPoolMax: intEnv(env, 'PG_EXPECTED_API_POOL_MAX', DEFAULT_API_POOL_MAX, 1, 100) as number,
    workerPoolMax: intEnv(env, 'PG_EXPECTED_WORKER_POOL_MAX', DEFAULT_WORKER_POOL_MAX, 1, 100) as number,
    migrateConnections: intEnv(env, 'PG_EXPECTED_MIGRATE_CONNECTIONS', DEFAULT_MIGRATE_CONNECTIONS, 0, 100) as number,
    providerReserved: intEnv(env, 'PG_PROVIDER_RESERVED_CONNECTIONS', 0, 0, 10_000) as number,
    workerDispatchMode: readWorkerDispatchMode(env),
  };
  const missing = [apiInstances === null ? 'PG_EXPECTED_API_INSTANCES' : null, workerInstances === null ? 'PG_EXPECTED_WORKER_INSTANCES' : null].filter(
    (x): x is string => x !== null,
  );
  if (apiInstances === null || workerInstances === null) return { shape: null, missing };
  return { shape: { apiInstances, workerInstances, ...shapeRest }, missing };
}

function readWorkerDispatchMode(env: Env): 'poll' | 'event' {
  const raw = env.WORKER_DISPATCH_MODE?.trim();
  if (raw === undefined || raw === '' || raw === 'poll') return 'poll';
  if (raw === 'event') return 'event';
  throw new ConnectionBudgetError('WORKER_DISPATCH_MODE must be exactly poll or event. Refusing to start.');
}

/** Worst-case connections of the whole deployment against the primary. Pure. */
export function planConnectionBudget(shape: DeploymentShape): BudgetPlan {
  const rows: BudgetRow[] = [
    { item: 'API runtime pool', each: shape.apiPoolMax, count: shape.apiInstances, total: shape.apiPoolMax * shape.apiInstances, runtimeRole: true },
    {
      item: 'API health login probe',
      each: API_HEALTH_LOGIN_PROBE_CONNECTIONS,
      count: shape.apiInstances,
      total: API_HEALTH_LOGIN_PROBE_CONNECTIONS * shape.apiInstances,
      runtimeRole: true,
    },
    {
      item: 'Worker runtime pool',
      each: shape.workerPoolMax,
      count: shape.workerInstances,
      total: shape.workerPoolMax * shape.workerInstances,
      runtimeRole: true,
      workerLogin: true,
    },
    {
      item: 'Worker direct/lock pool',
      each: WORKER_DIRECT_POOL_MAX_BUDGET,
      count: shape.workerInstances,
      total: WORKER_DIRECT_POOL_MAX_BUDGET * shape.workerInstances,
      runtimeRole: true,
      workerLogin: true,
    },
    {
      item: 'Worker scan-lock + storage-lock clients',
      each: WORKER_SCAN_LOCK_CONNECTIONS + WORKER_STORAGE_LOCK_CONNECTIONS,
      count: shape.workerInstances,
      total: (WORKER_SCAN_LOCK_CONNECTIONS + WORKER_STORAGE_LOCK_CONNECTIONS) * shape.workerInstances,
      runtimeRole: true,
      workerLogin: true,
    },
    ...(shape.workerDispatchMode === 'event'
      ? [
          {
            item: 'Worker dispatch listener (event mode)',
            each: WORKER_DISPATCH_LISTENER_CONNECTIONS,
            count: shape.workerInstances,
            total: WORKER_DISPATCH_LISTENER_CONNECTIONS * shape.workerInstances,
            runtimeRole: true,
            workerLogin: true,
          },
        ]
      : []),
    {
      item: 'Worker daily workspace checks (drift + orphan clients)',
      each: WORKER_DAILY_CHECK_CONNECTIONS,
      count: shape.workerInstances,
      total: WORKER_DAILY_CHECK_CONNECTIONS * shape.workerInstances,
      runtimeRole: true,
      workerLogin: true,
    },
    // The migrate child runs in an API container BEFORE that container's main.js opens its pool (api-prestart.sh), so
    // while it runs it uses slots its own instance's pool and /readyz probe do not. Counting it once on top of every
    // pool is therefore enough ONLY while migrateConnections <= apiPoolMax + 1: then every API instance's child (several
    // can start at once in a rolling deploy; one migrates under the lock, the others wait) fits inside its own
    // instance's unused slots, and this row is headroom. Defaults: 5 <= 10 + 1; the runtime.env template: 5 <= 9 + 1.
    {
      item: 'API migrate-on-start child',
      each: shape.migrateConnections,
      count: 1,
      total: shape.migrateConnections,
      runtimeRole: true,
    },
    { item: 'boot probes + operator session', each: BOOT_PROBE_ALLOWANCE, count: 1, total: BOOT_PROBE_ALLOWANCE, runtimeRole: true },
  ];
  return {
    rows,
    total: rows.reduce((sum, r) => sum + r.total, 0),
    runtimeRoleTotal: rows.filter((r) => r.runtimeRole).reduce((sum, r) => sum + r.total, 0),
    workerRoleTotal: rows.filter((r) => r.workerLogin).reduce((sum, r) => sum + r.total, 0),
  };
}

/** Usable connection slots for ordinary (non-superuser, non-reserved) logins. Pure. */
export function usableCapacity(capacity: ServerCapacity, providerReserved: number): number {
  let usable = capacity.maxConnections - capacity.superuserReserved - capacity.reserved - capacity.providerSettingReserved - providerReserved;
  if (capacity.databaseLimit !== null && capacity.databaseLimit >= 0) usable = Math.min(usable, capacity.databaseLimit);
  return usable;
}

export function evaluateConnectionBudget(plan: BudgetPlan, capacity: ServerCapacity, providerReserved: number): BudgetEvaluation {
  const usable = usableCapacity(capacity, providerReserved);
  const problems: string[] = [];
  if (plan.total > usable) {
    problems.push(
      `the deployment can open up to ${plan.total} connections but the database allows ${usable} ` +
        `(max_connections ${capacity.maxConnections} − superuser_reserved ${capacity.superuserReserved} − reserved ${capacity.reserved}` +
        `${capacity.providerSettingReserved ? ` − provider ${capacity.providerSettingReserved}` : ''}${providerReserved ? ` − declared ${providerReserved}` : ''}` +
        `${capacity.databaseLimit !== null && capacity.databaseLimit >= 0 ? `, database limit ${capacity.databaseLimit}` : ''})`,
    );
  }
  // XD-05: the owner login (crewflow_owner), or any other login, opens every row; a crewflow_worker login (Phase D legacy
  // global claim mode) opens only the Worker rows.
  const roleTotal = capacity.login === 'crewflow_worker' ? plan.workerRoleTotal : plan.runtimeRoleTotal;
  if (capacity.roleLimit !== null && capacity.roleLimit >= 0 && roleTotal > capacity.roleLimit) {
    problems.push(`the runtime login can open up to ${roleTotal} connections but its connection limit is ${capacity.roleLimit}`);
  }
  return { ok: problems.length === 0, capacity: usable, problems };
}

export function formatBudgetTable(plan: BudgetPlan, usable: number | null): string {
  const lines = plan.rows.map((r) => `  ${r.item}: ${r.count} × ${r.each} = ${r.total}`);
  lines.push(`  total ${plan.total}${usable !== null ? ` of ${usable} usable` : ''}`);
  return lines.join('\n');
}

export const SERVER_CAPACITY_SQL = `
SELECT pg_catalog.current_setting('max_connections')::int AS max_connections,
       pg_catalog.current_setting('superuser_reserved_connections')::int AS superuser_reserved,
       COALESCE(NULLIF(pg_catalog.current_setting('reserved_connections', true), ''), '0')::int AS reserved,
       COALESCE(NULLIF(pg_catalog.current_setting('rds.rds_superuser_reserved_connections', true), ''), '0')::int AS provider_reserved,
       (SELECT r.rolconnlimit FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) AS role_limit,
       current_user::text AS login,
       (SELECT d.datconnlimit FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()) AS database_limit`;

export type BudgetQuery = (sql: string) => Promise<Array<Record<string, unknown>>>;

export async function readServerCapacity(query: BudgetQuery): Promise<ServerCapacity> {
  const [row] = await query(SERVER_CAPACITY_SQL);
  if (!row) throw new ConnectionBudgetError('the database connection limits could not be read.');
  const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
  return {
    maxConnections: Number(row.max_connections),
    superuserReserved: Number(row.superuser_reserved),
    reserved: Number(row.reserved),
    providerSettingReserved: Number(row.provider_reserved),
    roleLimit: num(row.role_limit),
    databaseLimit: num(row.database_limit),
    ...(row.login === undefined || row.login === null ? {} : { login: String(row.login) }),
  };
}

export type BudgetProcessRole = 'api' | 'worker';

export interface AssertConnectionBudgetInput {
  processRole: BudgetProcessRole;
  /** This process's own runtime pool max (the factory's resolved PG_POOL_MAX_CONNECTIONS). */
  ownPoolMax: number;
  env: Env;
  query: BudgetQuery;
  log?: (line: string) => void;
}

export interface ConnectionBudgetReport {
  checked: boolean;
  plan: BudgetPlan | null;
  usable: number | null;
  warnings: string[];
}

/**
 * The boot check. Throws ConnectionBudgetError (refuse to start) when the declared deployment exceeds the server, or when
 * this process's own pool exceeds the budgeted pool of its role. Warns (and returns checked: false) when the instance
 * counts are not declared.
 */
export async function assertConnectionBudget(input: AssertConnectionBudgetInput): Promise<ConnectionBudgetReport> {
  const log = input.log ?? ((line: string) => console.warn(line)); // eslint-disable-line no-console
  const { shape, missing } = readDeploymentShape(input.env);
  const budgetedOwn = input.processRole === 'api' ? (shape?.apiPoolMax ?? null) : (shape?.workerPoolMax ?? null);
  const budgetedOwnDefault =
    input.processRole === 'api'
      ? (intEnv(input.env, 'PG_EXPECTED_API_POOL_MAX', DEFAULT_API_POOL_MAX, 1, 100) as number)
      : (intEnv(input.env, 'PG_EXPECTED_WORKER_POOL_MAX', DEFAULT_WORKER_POOL_MAX, 1, 100) as number);
  const budgetName = input.processRole === 'api' ? 'PG_EXPECTED_API_POOL_MAX' : 'PG_EXPECTED_WORKER_POOL_MAX';
  if (input.ownPoolMax > (budgetedOwn ?? budgetedOwnDefault)) {
    throw new ConnectionBudgetError(
      `this ${input.processRole} process's pool max is ${input.ownPoolMax}, above the budgeted ${budgetName} ${budgetedOwn ?? budgetedOwnDefault}; ` +
        `the deployment-wide connection budget would be understated. Lower PG_POOL_MAX_CONNECTIONS or raise ${budgetName} everywhere. Refusing to start.`,
    );
  }
  if (!shape) {
    const warning = `connection budget NOT checked: ${missing.join(' and ')} not set. Declare the peak instance counts so startup can verify the database's connection limit.`;
    log(`[db-budget] WARNING ${warning}`);
    return { checked: false, plan: null, usable: null, warnings: [warning] };
  }
  const plan = planConnectionBudget(shape);
  const capacity = await readServerCapacity(input.query);
  const evaluation = evaluateConnectionBudget(plan, capacity, shape.providerReserved);
  if (!evaluation.ok) {
    throw new ConnectionBudgetError(
      `connection budget exceeded: ${evaluation.problems.join('; ')}.\n${formatBudgetTable(plan, evaluation.capacity)}\n` +
        'Lower the pool sizes or instance counts (PG_POOL_MAX_CONNECTIONS with PG_EXPECTED_*_POOL_MAX), or use a larger database plan. Refusing to start.',
    );
  }
  log(
    `[db-budget] ok: worst case ${plan.total} of ${evaluation.capacity} usable connections (api ${shape.apiInstances}×${shape.apiPoolMax}, worker ${shape.workerInstances}` +
      `${shape.workerDispatchMode === 'event' ? `, +${shape.workerInstances} event listener(s)` : ''}).`,
  );
  return { checked: true, plan, usable: evaluation.capacity, warnings: [] };
}
