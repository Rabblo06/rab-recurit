/**
 * Security review L-4: the ONE list of environment variables that must never be present (non-empty) in a long-running
 * runtime process — the API, the ordinary Worker jobs process and the workspace provisioner child. Each is migration,
 * bootstrap or command authority that belongs to a short-lived step (rab-migrate / deploy-prepare, a CLI command), or a
 * retired separated-mode name (the removed rab-ops container) that is never valid. A credential sitting unused in a
 * long-lived process's environment is still readable (/proc/<pid>/environ, crash dumps, error reporters), which Phase B P7
 * says must never happen.
 *
 * Who enforces it:
 *   - runtime-database-guard.ts resolveRuntimeDatabase: every name in `forbiddenRuntimeEnvNames(process)`, in-process, so
 *     the refusal holds even when a platform starts `node .../main.js` directly and skips api-prestart.sh;
 *   - packages/rab-docker/rab/api-prestart.sh: its two refusal loops must name exactly `forbiddenRuntimeEnvNames('api')`.
 * The shell script is not TypeScript, so it keeps a literal copy; never-in-runtime-env.spec.ts fails the build when that
 * copy drifts from this list. (O1, one image: the Worker bundle launcher and its FORBIDDEN_SERVICE_KEYS copy are retired;
 * the Worker runs main.js directly and is covered by the in-process guard above.)
 *
 * Values are never read, with ONE value-aware exception (L-4 follow-up, coordinator decision 2026-10-30): DB_TARGET.
 * Local `yarn start` runs the API under Nx, which injects packages/rab-server/.env (where .env.example ships
 * `DB_TARGET=local`, which the CLI and migrations need), and the local provisioner loads packages/rab-worker/.env.provisioner,
 * which carries it too. So the IN-PROCESS guard (runtimeEnvRefusal) tolerates DB_TARGET=local or DB_TARGET=test in a
 * NON-production runtime only — ignored, never read for target selection (deployment-identity.ts honours DB_TARGET for
 * commands only). Any other DB_TARGET value (production, staging, a typo), and ANY DB_TARGET in a production runtime
 * (NODE_ENV=production or RAB_RUNTIME_ENV=production), is still refused. ALLOW_PRODUCTION_DB_COMMANDS stays refused by
 * name everywhere.
 *
 * The IMAGE enforcer (api-prestart.sh) stays strict by name for every entry, DB_TARGET
 * included: it only ever runs inside the container image, whose compose files never inject a developer .env into it
 * (docker-compose.yml blanks DB_TARGET on the api and worker services; production and QA set no DB_TARGET on them), so
 * nothing legitimate is refused there and the stricter rule costs nothing. The drift test compares NAMES, which is
 * unchanged.
 */
export type RuntimeProcessName = 'api' | 'worker' | 'provisioner';

export interface NeverInRuntimeEnvEntry {
  name: string;
  /** Why it must not be there; ends the refusal message. */
  why: string;
  /** Runtime processes that MAY hold it (default: none). */
  allowedIn?: readonly RuntimeProcessName[];
  /**
   * Values (trimmed, exact) the IN-PROCESS runtime guard tolerates in a NON-production runtime only; ignored, never read.
   * Any other value, and any value at all in a production runtime, is refused. The image enforcers ignore this (strict by
   * name). Only DB_TARGET has one.
   */
  toleratedOutsideProduction?: readonly string[];
}

const MIGRATION_ONLY = 'Migration authority is consumed only by the short-lived migration step and never reaches a long-running process.';
const BOOTSTRAP_ONLY = 'Role bootstrap passwords belong to the migration / setup step only and never reach a long-running process.';
const COMMAND_ONLY = 'It is command authority (migrations and CLI commands only); a running server is not a command.';
const RETIRED_OPS =
  'It is a retired separated-mode operations variable (the removed rab-ops container) and is never valid. The ops commands run as one-off CLI commands under the owner login. Remove it.';
const ONE_URL =
  'The API, the Worker and the migrate child use ONE database URL, PG_DATABASE_URL (the crewflow_owner login). Remove this second database URL.';
const ROLE_PASSWORD = 'Role passwords never belong in application configuration: the runtime connects only as the PG_DATABASE_URL owner login. Remove it.';
const RETIRED_HWS_SWITCH =
  'It is the retired HWS runtime switch (Part C4, owner decision 2026-12-11): one schema per workspace is the only mode, there is no off path, and no value is accepted, not even "true". Remove it.';
/** Names added by the owner-login architecture: enforced by api-prestart.sh and the in-process guards. */
const OWNER_LOGIN = { allowedIn: ['provisioner'] as const };

export const NEVER_IN_RUNTIME_ENV: readonly NeverInRuntimeEnvEntry[] = Object.freeze([
  // The historical privileged name: the provisioner's deprecated non-production DDL connection only (the factory refuses it
  // everywhere in production).
  { name: 'DATABASE_URL_UNPOOLED', why: 'Remove it: only the provisioner process may hold it (deprecated, non-production only).', allowedIn: ['provisioner'] },
  // The retired separated-mode provisioner credential (O1: no launcher holds it any more; provisioning runs in-process).
  {
    name: 'CREWFLOW_PROVISIONER_DATABASE_URL',
    why: 'Workspace provisioning runs inside the Worker on the one owner login; there is no provisioner credential. Remove it.',
  },
  { name: 'CREWFLOW_PRESTART_MIGRATION_DATABASE_URL', why: MIGRATION_ONLY },
  { name: 'CREWFLOW_MIGRATION_DATABASE_URL', why: MIGRATION_ONLY },
  { name: 'CREWFLOW_MIGRATION_APPROVED', why: MIGRATION_ONLY },
  { name: 'CREWFLOW_MIGRATION_PHASE', why: MIGRATION_ONLY },
  { name: 'CREWFLOW_MIGRATOR_PASSWORD', why: MIGRATION_ONLY },
  { name: 'CREWFLOW_BOOTSTRAP_PASSWORD', why: BOOTSTRAP_ONLY },
  { name: 'CREWFLOW_APP_BOOTSTRAP_PASSWORD', why: BOOTSTRAP_ONLY },
  { name: 'ALLOW_PRODUCTION_DB_COMMANDS', why: COMMAND_ONLY },
  // Value-aware (see the header): local / test tolerated, ignored, in a non-production runtime (a developer .env injected
  // by Nx); production, staging, anything else, or any value in a production runtime is refused.
  { name: 'DB_TARGET', why: COMMAND_ONLY, toleratedOutsideProduction: ['local', 'test'] },
  {
    name: 'CREWFLOW_DEPLOYMENT_IDENTITY_BOOTSTRAP',
    why: 'It is honoured only by production database commands. Remove it.',
  },
  // First platform administrator at boot (2026-11-19): rab-api reads BOOTSTRAP_ADMIN_EMAIL and the optional
  // BOOTSTRAP_ADMIN_FIRST_NAME / _LAST_NAME / _ORG_SLUG / _ORG_NAME (PlatformAdminBootstrapOnBoot), so those are NOT listed.
  // There is no bootstrap password: the administrator is created with none and activates through the emailed, expiring
  // link. A password variable is refused in every runtime process, so one can never sit in a long-lived environment.
  {
    name: 'BOOTSTRAP_ADMIN_PASSWORD',
    why: 'The first platform administrator is created without a password and activates through an emailed, expiring link; no bootstrap password is ever read. Remove it.',
  },
  { name: 'CREWFLOW_OPS_RUN', why: RETIRED_OPS },
  { name: 'PG_OPS_APP_DATABASE_URL', why: RETIRED_OPS },
  { name: 'CREWFLOW_OPS_ACTOR_SOURCE', why: RETIRED_OPS },
  { name: 'CREWFLOW_OPS_ACTOR_ID', why: RETIRED_OPS },
  { name: 'CREWFLOW_OPS_CHANGE_REF', why: RETIRED_OPS },
  // Part C4 (HWS-AUDIT.md §5.4): the HWS runtime switch is gone. A process that still carries it was configured for a mode
  // that no longer exists (the off path served the core copies), so it refuses to start instead of silently ignoring it, in
  // the API, the Worker and the provisioner role alike.
  { name: 'HWS_RUNTIME_ENABLED', why: RETIRED_HWS_SWITCH },
  // Owner-login architecture (PERMANENT-OWNER-LOGIN-ADDENDUM): one PG_DATABASE_URL. Legacy and second database URLs and role
  // passwords are refused in the API and Worker. (The removed CREWFLOW_DB_MODE is refused by runtime-db-config.ts, which the
  // runtime guard also runs, with its own actionable message.) `allowedIn: ['provisioner']` leaves the
  // provisioner process role exactly as it was (the separate process was removed in X5.1; the role stays until the legacy
  // names are refused everywhere, X3.5-S8).
  { name: 'DATABASE_URL', why: `It is the retired name of PG_DATABASE_URL. Rename it to PG_DATABASE_URL (the one owner-login URL).`, ...OWNER_LOGIN },
  { name: 'DATABASE_DIRECT_URL', why: ONE_URL, ...OWNER_LOGIN },
  { name: 'PG_DATABASE_REPLICA_URL', why: ONE_URL, ...OWNER_LOGIN },
  { name: 'PG_WORKER_DATABASE_URL', why: ONE_URL, ...OWNER_LOGIN },
  { name: 'CREWFLOW_WORKER_BOOTSTRAP_PASSWORD', why: ROLE_PASSWORD, ...OWNER_LOGIN },
  { name: 'CREWFLOW_OWNER_PASSWORD', why: ROLE_PASSWORD, ...OWNER_LOGIN },
  // The provider step's / test harness's name for the owner password (twenty-test-env.cjs): never in a runtime process.
  { name: 'CREWFLOW_OWNER_BOOTSTRAP_PASSWORD', why: ROLE_PASSWORD, ...OWNER_LOGIN },
  // DB-SETUP (plan §2.2, "database setup like Twenty"): the bundled database's admin password. Only docker compose reads it,
  // to build the bundled admin URL (and the `db` service's POSTGRES_PASSWORD); api-prestart.sh and worker-start.sh unset it
  // before any runtime process starts. Refused in the API and the Worker (the provisioner is left as it was).
  {
    name: 'PG_DATABASE_PASSWORD',
    why: 'It is the bundled database admin password: only docker compose reads it, to build the admin URL; a runtime process connects only as crewflow_owner. Remove it.',
    ...OWNER_LOGIN,
  },
  // Owner decision 2026-11-18 (Twenty's way): the bundled crewflow_owner password. Only docker compose reads it, to build
  // PG_DATABASE_URL for the bundled db (mode a); it never reaches a container as a variable of its own.
  {
    name: 'PG_DATABASE_APP_PASSWORD',
    why: 'It is the bundled crewflow_owner password: only docker compose reads it, to build PG_DATABASE_URL. A runtime process reads only PG_DATABASE_URL. Remove it.',
    ...OWNER_LOGIN,
  },
  // PG_ADMIN_URL (owner decision 2026-11-17, Twenty's Helm model): the database ADMIN URL, read ONLY by the one-shot db-setup
  // service's bootstrap child (owner-credential.ts selectDbSetupInput). Never in the API, the Worker or the provisioner, not
  // even unused (an admin credential in a long-running process's environment is readable: /proc/<pid>/environ, crash
  // dumps, error reporters). The compose gates keep it off rab-api / rab-worker; this is the process-level refusal.
  {
    name: 'PG_ADMIN_URL',
    why: 'It is the database admin URL: only the one-shot db-setup service reads it, to create crewflow_owner. A runtime process connects only as crewflow_owner (PG_DATABASE_URL). Remove it.',
  },
  // Owner decision 2026-11-19 (security review F2 of PR #259): the direct address of the same admin login, db-setup and
  // db-harden only; the same refusal as PG_ADMIN_URL.
  {
    name: 'PG_ADMIN_DIRECT_URL',
    why: 'It is the direct address of the database admin URL (PG_ADMIN_URL): only the one-shot db-setup and db-harden services read it. A runtime process connects only as crewflow_owner (PG_DATABASE_URL). Remove it.',
  },
  // Security review of PR #230, L-1: the admin URL under its other names. PG_DATABASE_ADMIN_URL is the retired name (db-setup
  // refuses it too); CREWFLOW_BUNDLED_DB_ADMIN_URL is db-setup's compose-built bundled superuser URL.
  {
    name: 'PG_DATABASE_ADMIN_URL',
    why: 'It is the retired name of PG_ADMIN_URL, the database admin URL (db-setup only, renamed 2026-11-17). A runtime process connects only as crewflow_owner. Remove it.',
  },
  {
    name: 'CREWFLOW_BUNDLED_DB_ADMIN_URL',
    why: "It is the bundled database's superuser URL, committed on the one-shot db-setup service only. A runtime process connects only as crewflow_owner. Remove it.",
  },
]);

/**
 * Stream 2 of the one-URL plan (§3.4, owner decision 2026-12-23; lead decision 2026-12-25 pending owner H43): the retired
 * provisioner SWITCHES and TIMINGS are no longer refused. A value left in someone's environment is ignored, and the API and
 * the Worker log ONE warning line that names every such variable (names only, never a value). Nothing reads them.
 *   - by name: WORKSPACE_PROVISIONER_INTERVAL_SECONDS (the retired sweep interval, refused since Part C4) and
 *     WORKER_PROVISIONER_CONNECTIONS (never a setting; a former connection-budget constant);
 *   - by prefix: CREWFLOW_PROVISIONER_* (CREWFLOW_PROVISIONER_ENABLED and any other switch).
 * NOT here, on purpose: CREWFLOW_PROVISIONER_DATABASE_URL. It is a database CREDENTIAL, so it stays in NEVER_IN_RUNTIME_ENV
 * (refused: Phase B P7, no unused credential in a long-running process's environment) until the owner answers H43. The image
 * entrypoints also refuse any other variable that holds a postgres:// URL, whatever its name.
 */
export const RETIRED_RUNTIME_ENV_NAMES: readonly string[] = Object.freeze(['WORKSPACE_PROVISIONER_INTERVAL_SECONDS', 'WORKER_PROVISIONER_CONNECTIONS']);
export const RETIRED_RUNTIME_ENV_PREFIXES: readonly string[] = Object.freeze(['CREWFLOW_PROVISIONER_']);

/**
 * Security review of PR #484 (LOW): a retired-prefix name that LOOKS like a credential (…PASS…, …SECRET…, …TOKEN…, …KEY…,
 * …URL…, …URI…, …DSN…, …CRED…, …CERT…) is still REFUSED, not ignored: the old prefix refusal kept any unused credential out
 * of a long-running process, and the warning-only change must not let one back in. Matched on the NAME only, never the
 * value; deliberately broad (fail closed: a switch that happens to match is refused, never a credential that is ignored).
 * api-prestart.sh carries the same pattern (its `case` below the refusal loops); never-in-runtime-env.spec.ts checks both.
 */
export const RETIRED_CREDENTIAL_SHAPED_NAME = /^CREWFLOW_PROVISIONER_[A-Z0-9_]*(PASS|SECRET|TOKEN|KEY|URL|URI|DSN|CRED|CERT)/i;

const RETIRED_CREDENTIAL_WHY =
  'It is a retired workspace-provisioner variable whose name marks it as a credential (password, secret, token, key, URL, DSN or certificate). Nothing reads it, and no unused credential may sit in a long-running process. Remove it. Value not shown.';

function retiredCredentialShaped(key: string): boolean {
  return RETIRED_RUNTIME_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) && RETIRED_CREDENTIAL_SHAPED_NAME.test(key);
}

/**
 * The retired variables present (non-blank) in this environment, sorted; a name the refusal list holds is never listed here
 * (it is refused instead). Names only: a value is never read beyond "is it blank".
 */
export function retiredRuntimeEnvNames(env: Record<string, string | undefined>): string[] {
  const refused = new Set(NEVER_IN_RUNTIME_ENV.map((e) => e.name));
  return Object.keys(env)
    .filter((key) => !refused.has(key) && !retiredCredentialShaped(key) && (env[key]?.trim() ?? '') !== '')
    .filter((key) => RETIRED_RUNTIME_ENV_NAMES.includes(key) || RETIRED_RUNTIME_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)))
    .sort();
}

/** The ONE warning line for the retired variables, or null when there is none. Names only. */
export function retiredRuntimeEnvWarning(env: Record<string, string | undefined>, processName: RuntimeProcessName): string | null {
  const names = retiredRuntimeEnvNames(env);
  if (names.length === 0) return null;
  return `the ${processName} process ignores ${names.join(', ')}: retired workspace-provisioner setting(s) (the Worker no longer provisions; workspaces are built in their owner's own request). Nothing reads them; remove them when convenient.`;
}

/**
 * Names the given runtime process refuses by name in the IMAGE enforcers (api-prestart.sh). The in-process guard refuses
 * the same names, except a tolerated value of an entry with `toleratedOutsideProduction` (runtimeEnvRefusal).
 */
export function forbiddenRuntimeEnvNames(processName: RuntimeProcessName): string[] {
  return NEVER_IN_RUNTIME_ENV.filter((e) => !(e.allowedIn ?? []).includes(processName)).map((e) => e.name);
}

/**
 * A production runtime for this list's purpose: NODE_ENV or RAB_RUNTIME_ENV says production. Deliberately broader than the
 * runtime guard's own classification (trimmed, case-insensitive, EITHER variable): a half-declared or mis-cased production
 * is treated as production here, so it never gains the non-production tolerance (fail closed).
 */
function looksLikeProductionRuntime(env: Record<string, string | undefined>): boolean {
  return ['NODE_ENV', 'RAB_RUNTIME_ENV'].some((name) => env[name]?.trim().toLowerCase() === 'production');
}

/**
 * The in-process rule (runtime-database-guard.ts resolveRuntimeDatabase): the first entry this process's environment
 * violates, or null. A blank value counts as absent. A tolerated value is compared, never used, logged or returned.
 */
export function runtimeEnvRefusal(env: Record<string, string | undefined>, processName: RuntimeProcessName): NeverInRuntimeEnvEntry | null {
  const production = looksLikeProductionRuntime(env);
  for (const entry of NEVER_IN_RUNTIME_ENV) {
    if ((entry.allowedIn ?? []).includes(processName)) continue;
    const value = env[entry.name]?.trim() ?? '';
    if (value === '') continue;
    if (!production && (entry.toleratedOutsideProduction ?? []).includes(value)) continue;
    return entry;
  }
  // A retired-prefix name shaped like a credential (see RETIRED_CREDENTIAL_SHAPED_NAME) is refused in every process.
  const credential = Object.keys(env)
    .filter((key) => retiredCredentialShaped(key) && (env[key]?.trim() ?? '') !== '')
    .sort()[0];
  if (credential) return { name: credential, why: RETIRED_CREDENTIAL_WHY };
  return null;
}

