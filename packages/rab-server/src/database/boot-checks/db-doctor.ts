/**
 * One-URL plan §2.7: `db:doctor`. One read-only health check of the database posture, in plain English, run
 *   - automatically by the API's migrate-on-start child after the one-URL bootstrap and harden (twenty-migrate.ts: a FAIL
 *     stops the start with exit 68, the API never serves), and
 *   - on demand by an operator (typeorm/scripts/db-doctor.ts; exit 1 on any FAIL).
 *
 * Checks (each line is OK, WARN, FAIL or SKIP; any FAIL makes the whole result unhealthy, fail closed):
 *   roles              the app connects as crewflow_owner and the role layout is the reviewed one (boot gate 1)
 *   no-bypass          crewflow_owner is not SUPERUSER and has no BYPASSRLS (gate 1 facts, stated again here)
 *   createrole         crewflow_owner holds no CREATEROLE. Stricter than the boot gate, which only warns while an admin's
 *                      mark is valid: after the one-URL bootstrap nothing may be left (plan §2.2.3, same start)
 *   force-rls          FORCE ROW LEVEL SECURITY on the spot-check tables and on every core tenant table (gates 5 and objects)
 *   tls                the database connection is encrypted; outside production an unencrypted one is a WARN, in
 *                      production the boot gate already refused it (or verified TLS on the client socket)
 *   connection-budget  the declared deployment fits the server's connection limit (connection-budget.ts); WARN when the
 *                      instance counts are not declared (the owner's existing rule), FAIL when it does not fit
 *
 * Everything runs on ONE short-lived session of the boot gates (runDatabaseBootGates, the process's own connection and
 * URL policy), and uses only their existing SELECTs plus connection-budget.ts SERVER_CAPACITY_SQL: no new SQL. No line
 * ever carries a URL or a password, and no role name outside the reviewed layout (an admin login the operator typed, a
 * foreign member): every line goes through redactLine, which replaces connection strings and masks every double-quoted
 * name that is not a reviewed Crewflow or predefined pg_ role (security review LOW-1); any error that is not a reviewed
 * refusal is reported by its class name and SQLSTATE only.
 *
 * An operator run (processName 'cli') selects production with DB_TARGET=production, as every CLI command does. A CLI run
 * whose environment says production (NODE_ENV / RAB_RUNTIME_ENV) without DB_TARGET=production is refused before it
 * connects, so it can never report healthy with the production-only checks skipped (security review LOW-2).
 */
import { assertConnectionBudget, ConnectionBudgetError, type ConnectionBudgetReport } from '../runtime/connection-budget';
import { isPgProductionEnvironment, resolvePgEnvironmentCached } from '../postgres';
import { type BootGateReport, type BootProcess, DatabaseBootGateError, isProductionProcess, OWNER_LOGIN, OWNER_ROLES, type RetryOptions } from './database-boot-gate-rules';
import { LAYOUT_SCHEMA_ROLES, NOLOGIN_SCHEMA_ROLES } from './owner-login-posture';
import { runDatabaseBootGates, type RunBootGatesOptions } from './database-boot-gates';

export type DbDoctorCheckName = 'roles' | 'no-bypass' | 'createrole' | 'force-rls' | 'tls' | 'connection-budget';
export type DbDoctorStatus = 'ok' | 'warn' | 'fail' | 'skip';

export interface DbDoctorCheck {
  name: DbDoctorCheckName | 'database';
  status: DbDoctorStatus;
  detail: string;
}

export interface DbDoctorResult {
  ok: boolean;
  checks: DbDoctorCheck[];
}

export const DB_DOCTOR_CHECK_ORDER: readonly DbDoctorCheckName[] = ['roles', 'no-bypass', 'createrole', 'force-rls', 'tls', 'connection-budget'];

/** Which check a boot-gate refusal belongs to (anything else is reported as `database`). */
const GATE_TO_CHECK: Partial<Record<string, DbDoctorCheckName>> = {
  role: 'roles',
  'force-rls': 'force-rls',
  objects: 'force-rls',
  tls: 'tls',
};

type GateRunner = (processName: BootProcess, options: RunBootGatesOptions) => Promise<BootGateReport>;

export interface RunDbDoctorOptions {
  /** The process the doctor checks for: the migrate child checks for the 'api' it starts; an operator run is 'cli'. */
  processName: BootProcess;
  env?: Record<string, string | undefined>;
  /** Test seam: the connection environment (default `env`). */
  connectionEnv?: Record<string, string | undefined>;
  retry?: RetryOptions;
  log?: (line: string) => void;
  /** Test seam: the boot gates (default runDatabaseBootGates). */
  gates?: GateRunner;
  /** Test seam: the API/Worker pool max the budget compares (default: the resolved PG_POOL_MAX_CONNECTIONS). */
  ownPoolMax?: number;
}

const URL_PATTERN = /postgres(ql)?:\/\/\S+/gi;

/** The role names a line may show: the reviewed Crewflow layout. Predefined pg_ roles are allowed by prefix. */
const SHOWN_ROLE_NAMES = new Set<string>([OWNER_LOGIN, ...LAYOUT_SCHEMA_ROLES, ...NOLOGIN_SCHEMA_ROLES, ...OWNER_ROLES]);
const QUOTED_NAME = /"([^"\n]{1,128})"/g;

/**
 * Belt and braces: a detail never carries a connection string, and a double-quoted name (how the gates quote catalog role
 * names) is shown only when it is a reviewed Crewflow role or a predefined pg_ role; any other one is masked.
 */
export function redactLine(text: string): string {
  return text
    .replace(URL_PATTERN, '<url>')
    .replace(QUOTED_NAME, (whole, name: string) => (SHOWN_ROLE_NAMES.has(name) || /^pg_[a-z_]+$/.test(name) ? whole : '"<name not shown>"'))
    .replace(/\s+/g, ' ')
    .trim();
}

/** An error that is not a reviewed refusal is named by its class and SQLSTATE only (its message may quote the server). */
function describeUnexpected(error: unknown): string {
  const name = error instanceof Error ? error.name : 'unknown error';
  const code = (error as { code?: unknown } | null)?.code;
  return `${name}${typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? ` (SQLSTATE ${code})` : ''}`;
}

const LABEL: Record<DbDoctorStatus, string> = { ok: 'OK  ', warn: 'WARN', fail: 'FAIL', skip: 'SKIP' };

export function formatDbDoctorLine(check: DbDoctorCheck): string {
  return `[db-doctor] ${LABEL[check.status]} ${check.name}: ${redactLine(check.detail)}`;
}

/** The checks from a passed gate run plus the budget outcome. Pure. */
export function checksFromReport(
  report: BootGateReport,
  budget: { report: ConnectionBudgetReport } | { error: unknown },
  production: boolean,
): DbDoctorCheck[] {
  const checks: DbDoctorCheck[] = [];
  const attrs = report.loginAttributes;
  checks.push(
    report.role === OWNER_LOGIN
      ? { name: 'roles', status: 'ok', detail: `the app connects as ${OWNER_LOGIN}, not as an admin login, and the role layout is the reviewed one.` }
      : { name: 'roles', status: 'fail', detail: `the app does not connect as ${OWNER_LOGIN}. Point PG_DATABASE_URL at your database's admin login and start again.` },
  );
  if (!attrs) {
    // Fail closed: without the facts nothing can be stated about bypass or CREATEROLE.
    checks.push({ name: 'no-bypass', status: 'fail', detail: 'the login attributes could not be read.' });
    checks.push({ name: 'createrole', status: 'fail', detail: 'the login attributes could not be read.' });
  } else {
    checks.push(
      attrs.superuser || attrs.bypassRls
        ? { name: 'no-bypass', status: 'fail', detail: `${OWNER_LOGIN} is a superuser or bypasses row-level security. The app must never run with that right.` }
        : { name: 'no-bypass', status: 'ok', detail: `${OWNER_LOGIN} is not a superuser and does not bypass row-level security.` },
    );
    checks.push(
      attrs.createRole
        ? {
            name: 'createrole',
            status: 'fail',
            detail: `${OWNER_LOGIN} can still create roles (CREATEROLE${attrs.createRoleMarked ? ', marked by an admin' : ''}). Start once more so the start removes it; if this stays, your provider does not let its admin login change ${OWNER_LOGIN}.`,
          }
        : { name: 'createrole', status: 'ok', detail: `${OWNER_LOGIN} cannot create roles.` },
    );
  }
  checks.push({
    name: 'force-rls',
    status: 'ok',
    detail: `row-level security is forced on the ${report.forceRlsTables} spot-checked tables and on every core tenant table.`,
  });
  if (report.tls === true) checks.push({ name: 'tls', status: 'ok', detail: 'the database connection is encrypted (TLS).' });
  else if (production) checks.push({ name: 'tls', status: 'ok', detail: 'the connection is encrypted and verified by this app (chain and host name), through a TLS proxy.' });
  else checks.push({ name: 'tls', status: 'warn', detail: 'the database connection is not encrypted. That is allowed outside production only.' });

  if ('error' in budget) {
    const detail = budget.error instanceof ConnectionBudgetError ? budget.error.message : `the connection limits could not be checked: ${describeUnexpected(budget.error)}.`;
    checks.push({ name: 'connection-budget', status: 'fail', detail });
  } else if (budget.report.checked && !(Number.isFinite(budget.report.usable) && Number.isFinite(budget.report.plan?.total))) {
    // Fail closed (security review LOW-3): a capacity row with a missing or non-numeric value compares as NaN, never a pass.
    checks.push({ name: 'connection-budget', status: 'fail', detail: 'the database connection limits could not be read as numbers.' });
  } else if (!budget.report.checked) {
    checks.push({
      name: 'connection-budget',
      status: 'warn',
      detail: 'not checked: set PG_EXPECTED_API_INSTANCES and PG_EXPECTED_WORKER_INSTANCES so the start can compare the deployment with the database connection limit.',
    });
  } else {
    checks.push({
      name: 'connection-budget',
      status: 'ok',
      detail: `the deployment can open at most ${budget.report.plan?.total ?? '?'} of ${budget.report.usable ?? '?'} usable connections.`,
    });
  }
  return checks;
}

/** The checks when a boot gate refused (or the run failed): the refused check FAILs, the ones it hides are SKIPped. Pure. */
export function checksFromRefusal(error: unknown): DbDoctorCheck[] {
  let failed: DbDoctorCheck;
  if (error instanceof DatabaseBootGateError) {
    const name: DbDoctorCheck['name'] = GATE_TO_CHECK[error.gate] ?? 'database';
    failed = { name, status: 'fail', detail: name === 'database' ? `the ${error.gate} check refused: ${error.message}` : error.message };
  } else {
    failed = { name: 'database', status: 'fail', detail: `the checks could not run: ${describeUnexpected(error)}.` };
  }
  const checks: DbDoctorCheck[] = [failed];
  for (const name of DB_DOCTOR_CHECK_ORDER) {
    if (name !== failed.name) checks.push({ name, status: 'skip', detail: `not checked, because the ${failed.name} check failed.` });
  }
  return checks;
}

export function summaryLine(result: DbDoctorResult): string {
  const failed = result.checks.filter((c) => c.status === 'fail').map((c) => c.name);
  const warned = result.checks.filter((c) => c.status === 'warn').length;
  return result.ok
    ? `[db-doctor] healthy: ${result.checks.length} checks, ${warned} warning(s).`
    : `[db-doctor] NOT healthy: ${failed.join(', ')} failed. Fix the line(s) marked FAIL and start again.`;
}

/** Runs every check, prints one line per check and a summary. Never throws for a check result; returns ok:false instead. */
export async function runDbDoctor(options: RunDbDoctorOptions): Promise<DbDoctorResult> {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => console.log(line)); // eslint-disable-line no-console
  const gates = options.gates ?? runDatabaseBootGates;
  const budgetRole = options.processName === 'worker' ? 'worker' : 'api';
  if (options.processName === 'cli' && (env.NODE_ENV === 'production' || env.RAB_RUNTIME_ENV?.trim() === 'production') && !isProductionProcess('cli', env)) {
    const refused: DbDoctorResult = {
      ok: false,
      checks: [
        {
          name: 'database',
          status: 'fail',
          detail: 'this environment says production (NODE_ENV or RAB_RUNTIME_ENV) but DB_TARGET is not production, so the production checks would be skipped. Run it again with DB_TARGET=production. Nothing was checked.',
        },
      ],
    };
    for (const check of refused.checks) log(formatDbDoctorLine(check));
    log(summaryLine(refused));
    return refused;
  }
  let budget: { report: ConnectionBudgetReport } | { error: unknown } = { error: new ConnectionBudgetError('the connection budget was not read.') };
  let checks: DbDoctorCheck[];
  try {
    const report = await gates(options.processName, {
      env,
      connectionEnv: options.connectionEnv,
      cliCommand: options.processName === 'cli' ? 'db:doctor' : undefined,
      retry: { attempts: 3, ...options.retry },
      log: (line) => log(redactLine(line)),
      afterGates: async (query) => {
        try {
          const ownPoolMax = options.ownPoolMax ?? resolvePgEnvironmentCached(options.connectionEnv ?? env, { processRole: budgetRole }).pool.max;
          const report = await assertConnectionBudget({ processRole: budgetRole, ownPoolMax, env, query: (sql) => query(sql), log: () => undefined });
          budget = { report };
        } catch (error) {
          budget = { error };
        }
      },
    });
    // The TLS gate is production when either classifier says so (the process's, or the connection factory's: review L-1).
    checks = checksFromReport(report, budget, isProductionProcess(options.processName, env) || isPgProductionEnvironment(env));
  } catch (error) {
    checks = checksFromRefusal(error);
  }
  const result: DbDoctorResult = { ok: checks.every((c) => c.status !== 'fail'), checks };
  for (const check of checks) log(formatDbDoctorLine(check));
  log(summaryLine(result));
  return result;
}
