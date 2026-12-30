/**
 * Owner-login architecture (PR 3): the process entry of the migrate-on-start child (core: ../owner-login/migrate-on-start.ts;
 * the path keeps the name agreed with api-prestart.sh and Agent 5 before the owner-login rename). api-prestart.sh runs
 *   node packages/rab-server/dist/database/typeorm/scripts/migrate/twenty/twenty-migrate.js
 * only when CREWFLOW_MIGRATE_ON_START=true, and execs main.js only on exit 0 (ok) or 70 (OWNER-DB-ULTIMATE Part B3: only an
 * upgrade COMMAND failed, the schema matches the code; the API serves with upgradeFailed:true). Settings come from Agent 2's runtime-db-config.ts (one source of truth); exit codes are its
 * STARTUP_EXIT_CODES. Prints exactly one TWENTY_MIGRATE_RESULT line. Deliberately does NOT import dotenv.
 *
 * One-URL plan §2.2 (Stream 2 PR 3): when PG_DATABASE_URL is your database's admin login (one-url.ts), this child first
 * swaps PG_DATABASE_URL for the derived crewflow_owner URL (so the migrations and every check run as crewflow_owner only),
 * then sets up crewflow_owner with the admin login, runs the migrations, and removes CREATEROLE in the same start
 * (one-url-start.ts). It is the ONLY process that ever connects with the admin login. Then db:doctor (boot-checks/db-doctor.ts,
 * plan §2.7) checks the result as crewflow_owner and prints one plain-English line per check; any FAIL stops the start (68).
 */
import { checkRuntimeLogin, readRuntimeDbConfig, RuntimeDbConfigError, STARTUP_EXIT_CODES } from '../../../../owner-login/runtime-db-config';
import { installSigtermSelfCancel, migrateChildConfigRefusal, RESULT_LINE_PREFIX, runMigrateOnStart } from '../owner-login/migrate-on-start';
import { applyOneUrlEnv, ONE_URL_ACTIVE_LINE, OneUrlConfigError } from '../../../../owner-login/one-url';
import { runOneUrlBootstrap, runOneUrlDoctor, runOneUrlHarden } from '../owner-login/one-url-start';

/** The result line of a run that stopped before the migrations (no secret in it). */
function stoppedLine(exitCode: number, reason: string): string {
  return `${RESULT_LINE_PREFIX} ${JSON.stringify({ state: 'UNKNOWN', applied: [], pending: [], failedMigration: null, exitCode, serve: false, reason, checks: [] })}`;
}

async function main(): Promise<number> {
  const log = (line: string) => console.log(`[migrate-on-start] ${line}`); // eslint-disable-line no-console
  // One-URL plan §2: FIRST, before anything reads PG_DATABASE_URL. Only this child keeps the admin URL (in this variable).
  let adminUrl: string | undefined;
  try {
    const oneUrl = applyOneUrlEnv(process.env, { keepAdminUrl: true });
    if (oneUrl.mode === 'one-url') {
      adminUrl = oneUrl.adminUrl;
      log(ONE_URL_ACTIVE_LINE);
    }
  } catch (error) {
    if (error instanceof OneUrlConfigError) {
      log(`FAILED (config): ${error.message}`);
      console.log(stoppedLine(STARTUP_EXIT_CODES.config, 'configuration refused')); // eslint-disable-line no-console
      return STARTUP_EXIT_CODES.config;
    }
    throw error;
  }
  let config: ReturnType<typeof readRuntimeDbConfig>;
  try {
    config = readRuntimeDbConfig(process.env);
    // DB-SETUP (plan §2.2): in production the migrate child connects ONLY as crewflow_owner; any other PG_DATABASE_URL login
    // (e.g. the admin URL, if api-prestart.sh did not swap it) is refused here, before anything connects (exit 64).
    const { warning } = checkRuntimeLogin(process.env, 'migrate');
    if (warning) log(`WARNING: ${warning}`);
  } catch (error) {
    if (error instanceof RuntimeDbConfigError) {
      log(`FAILED (config): ${error.message}`);
      console.log(`${RESULT_LINE_PREFIX} ${JSON.stringify({ state: 'UNKNOWN', applied: [], pending: [], failedMigration: null, exitCode: STARTUP_EXIT_CODES.config, serve: false, reason: 'configuration refused', checks: [] })}`); // eslint-disable-line no-console
      return STARTUP_EXIT_CODES.config;
    }
    throw error;
  }
  const refusal = migrateChildConfigRefusal(config);
  if (refusal) {
    log(`FAILED (config): ${refusal}`);
    console.log(`${RESULT_LINE_PREFIX} ${JSON.stringify({ state: 'UNKNOWN', applied: [], pending: [], failedMigration: null, exitCode: STARTUP_EXIT_CODES.config, serve: false, reason: 'DISABLE_DB_MIGRATIONS=true: the migrate child does not run', checks: [] })}`); // eslint-disable-line no-console
    return STARTUP_EXIT_CODES.config;
  }
  if (adminUrl !== undefined) {
    const boot = await runOneUrlBootstrap(process.env, adminUrl, { log });
    if (!boot.ok) {
      console.log(stoppedLine(boot.exitCode, boot.reason)); // eslint-disable-line no-console
      return boot.exitCode;
    }
  }
  let pid: number | null = null;
  installSigtermSelfCancel(process.env, () => pid, log);
  const result = await runMigrateOnStart(
    { migrationApprovalMode: config.migrationApprovalMode },
    { env: process.env, log, onSession: (p) => (pid = p) },
  );
  const exitCode = STARTUP_EXIT_CODES[result.outcome];
  // One-URL plan §2.2.3: no CREATEROLE once the bootstrap ends, in the same start. Harden runs whenever the schema matches
  // the code (exit 0, or 70: only an upgrade COMMAND failed); a harden failure turns the start into 68 (never served).
  if (adminUrl !== undefined && (exitCode === STARTUP_EXIT_CODES.ok || exitCode === STARTUP_EXIT_CODES.degradedContinue)) {
    const hardened = await runOneUrlHarden(process.env, adminUrl, { log });
    if (!hardened.ok) {
      console.log(`${RESULT_LINE_PREFIX} ${JSON.stringify({ ...result, outcome: 'postCheck', serve: false, reason: hardened.reason, exitCode: hardened.exitCode })}`); // eslint-disable-line no-console
      return hardened.exitCode;
    }
    // One-URL plan §2.7: db:doctor after the bootstrap, as crewflow_owner (the admin URL is not used). Any FAIL: 68, never served.
    adminUrl = undefined;
    const doctor = await runOneUrlDoctor(process.env, { log });
    if (!doctor.ok) {
      console.log(`${RESULT_LINE_PREFIX} ${JSON.stringify({ ...result, outcome: 'postCheck', serve: false, reason: doctor.reason, exitCode: doctor.exitCode })}`); // eslint-disable-line no-console
      return doctor.exitCode;
    }
  }
  adminUrl = undefined;
  console.log(`${RESULT_LINE_PREFIX} ${JSON.stringify({ ...result, exitCode })}`); // eslint-disable-line no-console
  return exitCode;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error';
    console.error(`[migrate-on-start] FAILED: ${message.replace(/postgres(ql)?:\/\/\S+/gi, '<url>')}`); // eslint-disable-line no-console
    process.exit(66);
  },
);
