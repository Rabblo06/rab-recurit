/**
 * One-URL plan §2.2 (Stream 2 PR 3): the migrate child's bootstrap and harden steps in one-URL mode. Twenty's entrypoint
 * order is kept: set up the database, run the migrations, then serve. Crewflow adds the role steps around the migrations:
 *
 *   1. bootstrap (runOwnerBootstrap, the code db-setup ran): connect with the admin login, check the server and the admin
 *      connection's capabilities (session probe: a pooler is refused), then create or repair crewflow_owner as LOGIN
 *      NOSUPERUSER NOBYPASSRLS NOCREATEDB NOREPLICATION with the derived password. CREATEROLE is kept, with its mark, only
 *      while the schema is incomplete. No manual step is ever offered (manualSteps: false, §2.6). An existing crewflow_owner
 *      whose password is not the derived one (APP_SECRET changed) is reset to it (owner decision H42, with its limits:
 *      only on a failed login, one AUDIT line per reset, never a privileged role; resetPasswordOnMismatch: true).
 *   2. the migrations, as crewflow_owner (runMigrateOnStart, unchanged).
 *   3. harden (runOwnerHarden, the code db-harden ran), in the SAME start: as soon as the schema is complete, crewflow_owner
 *      loses CREATEROLE and its mark is cleared. This also repairs a CREATEROLE someone added back.
 *
 * The admin URL is used only for steps 1 and 3, each in its own connection, closed before the step returns. The API process
 * never receives it from here (one-url-env.ts gives main.js only the derived crewflow_owner URL). Every failure is fail
 * closed with a nonzero exit code that api-prestart.sh never serves on: the bootstrap gives 64 (refusal) or 67 (failure),
 * and harden gives 68 (a post-migration check failed). It is never 70, the only nonzero code the API serves on.
 */
import { OWNER_BOOTSTRAP_EXIT, type OwnerBootstrapResult, runOwnerBootstrap, runOwnerHarden } from '../../owner-login/owner-bootstrap';
import { STARTUP_EXIT_CODES } from '../../../../owner-login/runtime-db-config';
import { type DbDoctorResult, runDbDoctor } from '../../../../boot-checks/db-doctor';

/** db-harden's poll window, here only a safety bound: after a successful migrate the schema is complete at once. */
export const ONE_URL_HARDEN_TIMEOUT_SECONDS = '60';

export const ONE_URL_START_MESSAGES = Object.freeze({
  vocabulary:
    "one-URL bootstrap: in the bootstrap lines below, 'PG_ADMIN_URL' means your PG_DATABASE_URL (your database's admin login) and 'the password inside PG_DATABASE_URL' means the crewflow_owner password derived from APP_SECRET.",
  passwordMismatchH42:
    "one-URL bootstrap: a password did not log in (SQLSTATE 28P01; the line above says which). If it is your admin login's, fix the password in PG_DATABASE_URL. crewflow_owner's own password is reset to the one derived from APP_SECRET whenever it does not log in (owner decision H42), unless the line above says why it could not be (for example, the admin login lacks ADMIN OPTION or CREATEROLE). Refusing to start.",
  bootstrapRefused: 'one-URL bootstrap refused: crewflow_owner was not set up (see the line above). The API does not start.',
  bootstrapFailed: 'one-URL bootstrap failed: crewflow_owner was not set up (see the line above). The API does not start; the next start retries.',
  hardenFailed: 'one-URL harden failed: crewflow_owner may still hold CREATEROLE (see the line above). The API does not start; the next start retries.',
  hardened: (createRole: string) => `one-URL harden: crewflow_owner holds no CREATEROLE (step: ${createRole}).`,
  doctorFailed: 'one-URL db:doctor found a problem (the FAIL lines above). The API does not start; fix it and start again.',
});

export interface OneUrlStepDeps {
  bootstrap?: typeof runOwnerBootstrap;
  harden?: typeof runOwnerHarden;
  log: (line: string) => void;
}

export type OneUrlStepResult = { ok: true; result: OwnerBootstrapResult } | { ok: false; exitCode: number; reason: string };

/** The environment the role steps see: the derived crewflow_owner URL in PG_DATABASE_URL and the admin URL in PG_ADMIN_URL. */
function stepEnv(env: Record<string, string | undefined>, adminUrl: string, extra: Record<string, string> = {}): Record<string, string | undefined> {
  return { ...env, PG_ADMIN_URL: adminUrl, ...extra };
}

/** Step 1. `env` already carries the derived crewflow_owner URL (applyOneUrlEnv). */
export async function runOneUrlBootstrap(env: Record<string, string | undefined>, adminUrl: string, deps: OneUrlStepDeps): Promise<OneUrlStepResult> {
  const bootstrap = deps.bootstrap ?? runOwnerBootstrap;
  deps.log(ONE_URL_START_MESSAGES.vocabulary);
  // H42 (owner, 2026-12-26): the derived password is reset when it does not log in, with one AUDIT line per reset.
  const result = await bootstrap(stepEnv(env, adminUrl), { log: (line) => deps.log(`bootstrap: ${line}`), manualSteps: false, resetPasswordOnMismatch: true });
  if (result.exitCode === OWNER_BOOTSTRAP_EXIT.ok) return { ok: true, result };
  if (result.exitCode === OWNER_BOOTSTRAP_EXIT.refused) {
    if (result.code === '28P01') deps.log(ONE_URL_START_MESSAGES.passwordMismatchH42);
    deps.log(ONE_URL_START_MESSAGES.bootstrapRefused);
    return { ok: false, exitCode: STARTUP_EXIT_CODES.config, reason: 'one-URL bootstrap refused' };
  }
  deps.log(ONE_URL_START_MESSAGES.bootstrapFailed);
  return { ok: false, exitCode: STARTUP_EXIT_CODES.identity, reason: 'one-URL bootstrap failed' };
}

/** Step 3. Runs only after a migrate whose schema is complete (exit 0, or 70: only an upgrade command failed). */
export async function runOneUrlHarden(env: Record<string, string | undefined>, adminUrl: string, deps: OneUrlStepDeps): Promise<OneUrlStepResult> {
  const harden = deps.harden ?? runOwnerHarden;
  const result = await harden(stepEnv(env, adminUrl, { CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS: ONE_URL_HARDEN_TIMEOUT_SECONDS }), {
    log: (line) => deps.log(`harden: ${line}`),
  });
  // Fail closed: only an exit-0 result whose CREATEROLE step left nothing behind counts. 'not-run' (harden saw no admin
  // login) and 'marked' / 'kept' (CREATEROLE still there) are failures here.
  if (result.exitCode === OWNER_BOOTSTRAP_EXIT.ok && ['removed', 'mark-cleared', 'none'].includes(result.createRole)) {
    deps.log(ONE_URL_START_MESSAGES.hardened(result.createRole));
    return { ok: true, result };
  }
  deps.log(ONE_URL_START_MESSAGES.hardenFailed);
  return { ok: false, exitCode: STARTUP_EXIT_CODES.postCheck, reason: 'one-URL harden failed: crewflow_owner may still hold CREATEROLE' };
}

/**
 * Step 4 (plan §2.7): db:doctor as crewflow_owner, for the API this child starts (never with the admin URL: it reads only
 * `env`, which carries the derived crewflow_owner URL). Any FAIL, or the doctor itself failing, is exit 68: never served.
 */
export async function runOneUrlDoctor(
  env: Record<string, string | undefined>,
  deps: { doctor?: typeof runDbDoctor; log: (line: string) => void },
): Promise<{ ok: true; result: DbDoctorResult } | { ok: false; exitCode: number; reason: string }> {
  const doctor = deps.doctor ?? runDbDoctor;
  let result: DbDoctorResult | null = null;
  try {
    result = await doctor({ processName: 'api', env, log: deps.log });
  } catch (error) {
    deps.log(`db:doctor could not run (${error instanceof Error ? error.name : 'unknown error'}).`);
  }
  if (result?.ok === true) return { ok: true, result };
  deps.log(ONE_URL_START_MESSAGES.doctorFailed);
  return { ok: false, exitCode: STARTUP_EXIT_CODES.postCheck, reason: 'one-URL db:doctor failed' };
}
