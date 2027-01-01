import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { EnvironmentVariables } from './environment-variables';
import { COMBINED_SHIFT_SCAN_MEMBER_KEYS, COMBINED_SHIFT_SCAN_MIN_TICK_SECONDS, combinedShiftScanTickSeconds } from './worker-scan-intervals';
import { normaliseKeyPrefix } from '../storage/storage-key-prefix';
import { parseHostAuthority } from '@rab/shared';
import { keyMaterialProblems, productionKeyMaterialProblems } from '../secret-encryption/keyring.util';
import { aiBootProblems, legacyAiEnvFacts } from '../ai/ai-readiness';
import { PgConfigError, resolvePgEnvironmentCached } from '../../../database/postgres/pg-config';
import { ConnectionBudgetError, readDeploymentShape } from '../../../database/runtime/connection-budget';
import { parseTimerTriggerKinds } from '../../worker-shared/timer-trigger.contract';
import { runtimeDbConfigProblems } from '../../../database/owner-login/runtime-db-config';
import { isProductionRuntime, rateLimitBypassProductionProblem } from '../throttler/rate-limit-bypass';
import { adminIdentityAssertionConfigProblems } from '../platform-admin/identity-assertion/admin-identity-assertion.config';
import { assertPdfNativeMemoryFits, parsePdfNativeMemoryBudgetMb, PDF_NATIVE_CONCURRENCY_DEFAULT } from '../../worker-shared/pdf-native-memory.contract';
import { parseWorkerShutdownTimeoutMs } from '../../worker-shared/worker-shutdown-timeout.contract';
import { ATTENDANCE_STAFF_CLOCK_IN_EARLY_MINUTES, ATTENDANCE_STAFF_CLOCK_OUT_GRACE_MINUTES } from '../upgrade/upgrade-commands/0-7/attendance-staff-punch-guard';
import { redisUrlProductionProblem, redisUrlShapeProblem } from '../../worker-shared/redis-connection-profiles';

/**
 * Phase B (B1): the database configuration rules (pg-config.ts) as one boot problem, or null. The per-process pooler rule
 * is left to the entrypoint (it declares its role after this runs at import time); everything else is checked here.
 * Names only, never values.
 */
export function databaseConfigurationProblem(config: Record<string, unknown>): string | null {
  const env = Object.fromEntries(Object.entries(config).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
  try {
    resolvePgEnvironmentCached(env, { enforceProcessPolicy: false });
    // Phase B (B5): the declared deployment shape's ranges (the capacity comparison itself needs the live server and runs
    // at boot, src/database/runtime/connection-budget.ts).
    readDeploymentShape(env);
    return null;
  } catch (error) {
    if (error instanceof PgConfigError || error instanceof ConnectionBudgetError) return error.message;
    throw error;
  }
}

export function validate(config: Record<string, unknown>): EnvironmentVariables {
  // `KEY=` in a .env file sets an empty string, not undefined — @IsOptional()
  // only skips null/undefined, so an unset-but-present optional var (e.g.
  // SENTRY_DSN left blank, matching .env.example's own convention) would
  // otherwise fail its @IsUrl()/etc. validator instead of being treated as
  // "not provided". The key must be deleted entirely, not just set to
  // undefined — plainToInstance only falls back to a class's default
  // property initializer when the key is absent, not when it's present
  // with value undefined.
  const normalised = Object.fromEntries(
    Object.entries(config).filter(([, value]) => value !== ''),
  );

  const validated = plainToInstance(EnvironmentVariables, normalised, {
    enableImplicitConversion: true,
  });

  const errors = validateSync(validated, { skipMissingProperties: false });

  if (errors.length > 0) {
    const message = errors
      .map((error) => Object.values(error.constraints ?? {}).join(', '))
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${message}`);
  }

  // Step 6: REDIS_URL / REDIS_QUEUE_URL must be redis:// or rediss:// URLs in every environment (the name only, never the value).
  const redisShape = [redisUrlShapeProblem('REDIS_URL', validated.REDIS_URL), redisUrlShapeProblem('REDIS_QUEUE_URL', validated.REDIS_QUEUE_URL)].filter(
    (p): p is string => Boolean(p),
  );
  if (redisShape.length > 0) {
    throw new Error(`Invalid environment configuration:\n${redisShape.join('\n')}`);
  }

  // QR review L2: the pre-shift report signs its Shift QR up to REPORT_AVAILABLE_BEFORE_MINUTES before the start; a QR
  // older than QR_MAX_AGE_DAYS is refused. This cross-check guarantees only that a printed QR is still within the ceiling
  // when the shift STARTS, not through the shift's end + grace (shift length is not bounded here, so no setting-only check
  // could guarantee that). Refused in every environment.
  if (validated.REPORT_AVAILABLE_BEFORE_MINUTES >= validated.QR_MAX_AGE_DAYS * 1440) {
    throw new Error(
      'Invalid environment configuration:\nREPORT_AVAILABLE_BEFORE_MINUTES must be less than QR_MAX_AGE_DAYS x 1440 minutes (otherwise a pre-shift report QR could already be past the age ceiling when the shift starts).',
    );
  }

  // Phase D-1 N1/N2 (SQL-REVIEW §93): unread notifications are never kept for less time than read ones (the purge function
  // refuses it too, so the step would only fail every run). Refused in every environment.
  if (validated.NOTIFICATION_RETENTION_UNREAD_DAYS < validated.NOTIFICATION_RETENTION_READ_DAYS) {
    throw new Error(
      'Invalid environment configuration:\nNOTIFICATION_RETENTION_UNREAD_DAYS must be at least NOTIFICATION_RETENTION_READ_DAYS (unread notifications are never kept for less time than read ones).',
    );
  }

  // Owner decision 2026-11-15 (PR #163): the manager-entered clock-in floor must lie strictly before the normal clock-in
  // allowance, otherwise the confirmation band is empty and the floor would refuse clock-ins every punch path accepts.
  // Refused in every environment.
  if (validated.CLOCK_IN_CONFIRM_FLOOR_HOURS * 60 <= validated.CLOCK_IN_EARLY_MINUTES) {
    throw new Error(
      'Invalid environment configuration:\nCLOCK_IN_CONFIRM_FLOOR_HOURS x 60 must be greater than CLOCK_IN_EARLY_MINUTES (the hard floor for a manager-entered clock-in must lie before the normal clock-in allowance).',
    );
  }

  // ATT-GUARD (#368 review, FLAGGED for the owner): the database refuses a staff member's own clock-in earlier than their
  // booking's start minus ATTENDANCE_STAFF_CLOCK_IN_EARLY_MINUTES (core.attendance_staff_punch_guard). A larger allowance here
  // would let the API admit clock-ins the database then refuses, so it refuses to boot instead (fail closed). Raising the
  // allowance needs a migration that replaces the guard function first. Refused in every environment.
  if (validated.CLOCK_IN_EARLY_MINUTES > ATTENDANCE_STAFF_CLOCK_IN_EARLY_MINUTES) {
    throw new Error(
      `Invalid environment configuration:\nCLOCK_IN_EARLY_MINUTES must be at most ${ATTENDANCE_STAFF_CLOCK_IN_EARLY_MINUTES} (the database's staff clock-in guard opens clock-in no earlier than that; raising it needs a migration replacing core.attendance_staff_punch_guard).`,
    );
  }
  // ATT-GUARD (#368 round-2 review, FLAGGED for the owner): the same guard refuses a staff member's own clock-out later than
  // their booking's effective end plus ATTENDANCE_STAFF_CLOCK_OUT_GRACE_MINUTES. A larger grace here would let the API admit
  // clock-outs the database then refuses, so it refuses to boot instead (fail closed). Refused in every environment.
  if (validated.QR_POST_SHIFT_GRACE_MINUTES > ATTENDANCE_STAFF_CLOCK_OUT_GRACE_MINUTES) {
    throw new Error(
      `Invalid environment configuration:\nQR_POST_SHIFT_GRACE_MINUTES must be at most ${ATTENDANCE_STAFF_CLOCK_OUT_GRACE_MINUTES} (the database's staff clock-out guard closes a staff member's own clock-out no later than that after their end; raising it needs a migration replacing core.attendance_staff_punch_guard).`,
    );
  }

  // O3 C2 (owner decision 2026-11-05, "exactly like Twenty"): WORKER_SCHEDULER unset → bullmq in production (the API
  // registers the job schedulers at start-up, the Worker consumes), interval elsewhere (development and test keep the
  // process-local timers: `yarn start` has no api-prestart.sh to register anything). An explicit `interval` in production is
  // refused below (productionConfigurationProblems).
  validated.WORKER_SCHEDULER = validated.WORKER_SCHEDULER ?? (validated.NODE_ENV === 'production' ? 'bullmq' : 'interval');
  // DISABLE_CRON_JOBS_REGISTRATION=true means "consume the BullMQ schedulers, never register them": with interval timers
  // there is nothing to consume, so nothing would ever be scheduled. Refused in every environment.
  if (validated.DISABLE_CRON_JOBS_REGISTRATION === true && validated.WORKER_SCHEDULER !== 'bullmq') {
    throw new Error(
      'Invalid environment configuration:\nDISABLE_CRON_JOBS_REGISTRATION=true requires WORKER_SCHEDULER=bullmq (it consumes the BullMQ job schedulers the API registers; with interval timers nothing would be scheduled).',
    );
  }

  // Recruit prompt §7 (owner H47): the session-snapshot cache relies on the C1 index sets (user/organisation/session) that every
  // revoke path deletes. Without C1 those deletes would still run, but the flag combination is a misconfiguration: refused.
  if (validated.USER_SESSION_SNAPSHOT_CACHE_ENABLED === true && validated.USER_SESSION_CACHE_ENABLED !== true) {
    throw new Error('Invalid environment configuration:\nUSER_SESSION_SNAPSHOT_CACHE_ENABLED=true requires USER_SESSION_CACHE_ENABLED=true.');
  }

  // Cross-field rule: an S3 deployment missing any of these must fail at boot, not on the first upload at 2am.
  // S3_ENDPOINT is required here (not merely "optional, only for non-AWS providers") because production's actual
  // target is Cloudflare R2, which has no default AWS endpoint to fall back to — a boot with S3 selected and no
  // endpoint is always a misconfiguration for this deployment, never a valid "plain AWS S3" state today.
  if (validated.STORAGE_DRIVER === 'S3') {
    const missing = (['S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_ENDPOINT'] as const).filter((key) => !validated[key]);
    if (validated.S3_SERVER_SIDE_ENCRYPTION === 'aws:kms' && !validated.S3_KMS_KEY_ID) missing.push('S3_KMS_KEY_ID' as never);
    if (missing.length > 0) {
      throw new Error(`Invalid environment configuration:
STORAGE_DRIVER=S3 requires ${missing.join(', ')}`);
    }
  }

  // Phase D (D2): the LISTEN/NOTIFY wake-up only wakes the GLOBAL claim — event dispatch over per-scope claims is not a
  // supported combination (it would listen and then still walk every tenant). The second rule, "global ⇒ the Worker's
  // live login is crewflow_worker", needs the database and is enforced by the Worker's boot gate.
  if (validated.WORKER_DISPATCH_MODE === 'event' && validated.WORKER_CLAIM_MODE !== 'global') {
    throw new Error(
      'Invalid environment configuration:\nWORKER_DISPATCH_MODE=event requires WORKER_CLAIM_MODE=global (supported: per_scope+poll, global+poll, global+event).',
    );
  }

  // Phase D-Q4a: the combined shift scan ticks at the greatest common divisor of its members' intervals, so each member
  // still runs exactly at its own interval. A tick under 30 s (e.g. 301 s and 300 s → 1 s) refuses to boot rather than
  // walking every workspace every second. Separate mode (the default) never reads this: its four scans are unchanged.
  if (validated.WORKER_SHIFT_SCAN_MODE === 'combined') {
    const tick = combinedShiftScanTickSeconds(COMBINED_SHIFT_SCAN_MEMBER_KEYS.map((key) => validated[key]));
    if (tick < COMBINED_SHIFT_SCAN_MIN_TICK_SECONDS) {
      throw new Error(
        `Invalid environment configuration:
WORKER_SHIFT_SCAN_MODE=combined needs the greatest common divisor of ${COMBINED_SHIFT_SCAN_MEMBER_KEYS.join(', ')} ` +
          `to be at least ${COMBINED_SHIFT_SCAN_MIN_TICK_SECONDS} s (it is ${tick} s). Use intervals with a common tick (for example multiples of 60) or WORKER_SHIFT_SCAN_MODE=separate.`,
      );
    }
  }

  // Phase D-Q4b: the regex on WORKER_TIMER_TRIGGER_KINDS cannot see a repeated kind; the shared parser (the one the API and
  // the Worker use) is the rule. Fail closed at boot, never on the first trigger.
  try {
    parseTimerTriggerKinds(validated.WORKER_TIMER_TRIGGER_KINDS);
  } catch (error) {
    throw new Error(`Invalid environment configuration:
${(error as Error).message}`);
  }

  // PDF renderer P1 (review M-3): the native render threads' heap caps must fit the budget (default half of the Worker's
  // 1536m mem_limit), so concurrent oversized renders kill their own thread, never the whole Worker container. Checked in
  // every mode (native is the only renderer).
  try {
    assertPdfNativeMemoryFits(
      validated.PDF_NATIVE_CONCURRENCY === undefined ? PDF_NATIVE_CONCURRENCY_DEFAULT : Number(validated.PDF_NATIVE_CONCURRENCY),
      parsePdfNativeMemoryBudgetMb(validated.PDF_NATIVE_MEMORY_BUDGET_MB),
    );
  } catch (error) {
    throw new Error(`Invalid environment configuration:
${(error as Error).message}`);
  }

  // XR-10: the Worker's SIGTERM drain budget. The shared parser (the one the Worker re-checks at boot) is the rule: unset →
  // 30000; 1000..34000 ms so the drain plus the hard-exit margin end inside the 45 s stop_grace_period; anything else
  // (NaN included) refuses to boot, never on the first SIGTERM.
  try {
    parseWorkerShutdownTimeoutMs(validated.WORKER_SHUTDOWN_TIMEOUT_MS);
  } catch (error) {
    throw new Error(`Invalid environment configuration:
${(error as Error).message}`);
  }

  // Fail fast on a malformed STORAGE_KEY_PREFIX (e.g. `../etc`) rather than on the first object write.
  try {
    normaliseKeyPrefix(validated.STORAGE_KEY_PREFIX);
  } catch (error) {
    throw new Error(`Invalid environment configuration:\n${(error as Error).message}`);
  }

  // P1C.1B (FULL-ARCHITECTURE-UPGRADE-PLAN.md §33.7.7): per-provider required-field checks
  // (client id/secret/callback when a provider is enabled) are already covered by the
  // @ValidateIf-gated class-validator decorators above — this is the one cross-field rule those
  // decorators cannot express on their own: the process must not start with NO way for anyone to
  // sign in at all. Independent of (layered on top of, not instead of) the per-organisation
  // CHECK constraint (organisation_auth_provider_not_all_disabled) — this is the SYSTEM-level
  // guard; that one is the TENANT-level guard.
  if (!validated.AUTH_PASSWORD_ENABLED && !validated.AUTH_GOOGLE_ENABLED && !validated.AUTH_MICROSOFT_ENABLED) {
    throw new Error(
      'Invalid environment configuration:\nAt least one of AUTH_PASSWORD_ENABLED, AUTH_GOOGLE_ENABLED, AUTH_MICROSOFT_ENABLED must be true — the process must not start with no way for anyone to sign in.',
    );
  }

  // Wave 2 lane A2 (key separation; replaces wave 1's "legacy off needs a keyring" rule, since the signing key is no longer
  // raw APP_SECRET): keyrings parse, no secret serves two key roles, and APP_KEY_SEPARATION_REQUIRED=true demands dedicated
  // JWT + cache-MAC keys. Weak production keys are refused with the other production rules below. Names only, never values.
  const keyProblems = keyMaterialProblems(validated);
  if (keyProblems.length > 0) {
    throw new Error(`Invalid environment configuration:\n${keyProblems.join('\n')}`);
  }

  // Wave 1 lane A (D-C1): enabling workspace-subdomain origin trust without a base domain would silently do nothing; an
  // operator who turned it on expects it to apply, so the mismatch is a configuration error.
  if (validated.WORKSPACE_SUBDOMAIN_ORIGIN_TRUST_ENABLED && !validated.WORKSPACE_BASE_DOMAIN) {
    throw new Error('Invalid environment configuration:\nWORKSPACE_SUBDOMAIN_ORIGIN_TRUST_ENABLED=true requires WORKSPACE_BASE_DOMAIN.');
  }
  // Wave 3 lane H: host routing needs a base domain, and origin trust needs host routing — the routing layer's wrong-host
  // 404 is what stops one trusted workspace origin from driving another workspace's session (fail closed at boot).
  // Wave 4 lane MFA: the login handoff targets the user's canonical workspace host (host routing) and is exchanged by a
  // credentialed request FROM that host, which is only accepted when that origin is trusted (registry-backed trust).
  if (validated.AUTH_LOGIN_HANDOFF_ENABLED && !(validated.WORKSPACE_HOST_ROUTING_ENABLED && validated.WORKSPACE_SUBDOMAIN_ORIGIN_TRUST_ENABLED)) {
    throw new Error(
      'Invalid environment configuration:\nAUTH_LOGIN_HANDOFF_ENABLED=true requires WORKSPACE_HOST_ROUTING_ENABLED=true and WORKSPACE_SUBDOMAIN_ORIGIN_TRUST_ENABLED=true.',
    );
  }
  if (validated.WORKSPACE_HOST_ROUTING_ENABLED && !validated.WORKSPACE_BASE_DOMAIN) {
    throw new Error('Invalid environment configuration:\nWORKSPACE_HOST_ROUTING_ENABLED=true requires WORKSPACE_BASE_DOMAIN.');
  }
  if (validated.WORKSPACE_SUBDOMAIN_ORIGIN_TRUST_ENABLED && !validated.WORKSPACE_HOST_ROUTING_ENABLED) {
    throw new Error('Invalid environment configuration:\nWORKSPACE_SUBDOMAIN_ORIGIN_TRUST_ENABLED=true requires WORKSPACE_HOST_ROUTING_ENABLED=true.');
  }
  if (validated.WORKSPACE_BASE_DOMAIN && !parseHostAuthority(validated.WORKSPACE_BASE_DOMAIN)) {
    throw new Error('Invalid environment configuration:\nWORKSPACE_BASE_DOMAIN must be a bare host[:port] (no scheme, path or trailing dot).');
  }

  // AI (docs/ai/PHASE1_TWENTY_PLAN.md §5, owner requirement 1, D2): ONLY the hard AI refusals stop the boot — a mock
  // stand-in outside test, the retired AI_PROVIDER_API_KEY alias in development/test (production: warning only, D2), and
  // the development-only real-provider flag outside development. The retired names are no longer schema properties, so
  // they are read from the RAW configuration (presence / stand-in verdict only). Every other AI misconfiguration (no key,
  // nothing approved, a disabled model, a non-development database, ...) leaves AI NOT CONFIGURED at runtime
  // (engine/core-modules/ai/ai-readiness.ts) while the API and Worker keep running. Names only, never values.
  const aiProblems = aiBootProblems(validated, legacyAiEnvFacts((name) => normalised[name]));
  if (aiProblems.length > 0) {
    throw new Error(`Invalid environment configuration:\n${aiProblems.join('\n')}`);
  }

  // Admin sign-in like Twenty, PR 7: the platform-admin identity proxy is all or nothing (as Twenty's
  // config-variables.ts:2907-2917). A partial or unusable configuration must never leave platform admins unchecked, so it
  // refuses to boot in every environment. Names only, never values.
  const assertionProblems = adminIdentityAssertionConfigProblems(validated, isProductionRuntime(config as Record<string, string | undefined>));
  if (assertionProblems.length > 0) {
    throw new Error(`Invalid environment configuration:\n${assertionProblems.join('\n')}`);
  }

  // Issuer overrides exist only for local mock identity providers in tests — never in production.
  if (validated.NODE_ENV === 'production' && (validated.AUTH_GOOGLE_ISSUER_URL || validated.AUTH_MICROSOFT_ISSUER_URL)) {
    throw new Error(
      'Invalid environment configuration:\nAUTH_GOOGLE_ISSUER_URL / AUTH_MICROSOFT_ISSUER_URL are test-only and must not be set in production.',
    );
  }

  // CF-40 / CF-16 / CF-34 (October 15 audit): production must never boot on a development default. Development and test
  // are untouched, so local Docker keeps working. Every rule names the variable to fix; no value is echoed.
  // Phase B (B1): the database rules (PG_DATABASE_URL, legacy names, URL policy, TLS, strict pool numbers). In production
  // the problem is reported with the other production refusals.
  const databaseProblem = databaseConfigurationProblem(normalised);
  // X1.2 (audit XA-01 / DUP-03): the one rate-limit switch, RAB_DISABLE_RATE_LIMIT, is refused in a production runtime unless
  // it is unset, blank or false (throttler/rate-limit-bypass.ts). Production = NODE_ENV, RAB_RUNTIME_ENV or DB_TARGET says so,
  // so it is read from the RAW configuration, not the validated schema. The variable name only, never its value.
  const rateLimitBypassProblem = rateLimitBypassProductionProblem(config as Record<string, string | undefined>);
  // M4 HARD RULE (security review of #308): the same runtime signals, so RAB_RUNTIME_ENV / DB_TARGET = production with NODE_ENV
  // development or unset still refuses OFFLINE_ATTENDANCE_ENABLED=true.
  const offlineProblem = offlineAttendanceRuntimeProblem(validated, config as Record<string, string | undefined>);
  // Owner rules R.1 (26 Dec): the production refusal that required AUTH_MFA_ENFORCE_PLATFORM_ADMIN=true (and its break-glass
  // override) is gone with the setting; a retired name still set only warns at start (retired-second-factor-settings.ts).
  // Step 6: a production runtime (any of NODE_ENV, RAB_RUNTIME_ENV, DB_TARGET, the same any-signal predicate) refuses an
  // unauthenticated Redis outside a private network, and a remote Redis without TLS, for REDIS_URL and REDIS_QUEUE_URL.
  // Variable names and the rule only, never the URL, host or password (redis-connection-profiles.ts).
  const redisProblems = isProductionRuntime(config as Record<string, string | undefined>) ? redisProductionProblems(validated, config as Record<string, string | undefined>) : [];
  const loginWindowProblems = isProductionRuntime(config as Record<string, string | undefined>) ? loginWindowProductionProblems(validated) : [];
  if (validated.NODE_ENV === 'production') {
    const problems = [
      ...productionConfigurationProblems(validated),
      ...(databaseProblem ? [databaseProblem] : []),
      ...(rateLimitBypassProblem ? [rateLimitBypassProblem] : []),
      ...redisProblems,
      ...loginWindowProblems,
    ];
    if (problems.length > 0) {
      throw new Error(`Invalid environment configuration for production:\n${problems.join('\n')}`);
    }
  } else if (rateLimitBypassProblem || offlineProblem || redisProblems.length > 0 || loginWindowProblems.length > 0) {
    // RAB_RUNTIME_ENV or DB_TARGET says production while NODE_ENV does not: still a production runtime for these rules.
    const problems = [rateLimitBypassProblem, offlineProblem, ...redisProblems, ...loginWindowProblems].filter((p): p is string => Boolean(p));
    throw new Error(`Invalid environment configuration for production:\n${problems.join('\n')}`);
  } else if (databaseProblem) {
    throw new Error(`Invalid environment configuration:\n${databaseProblem}`);
  }

  // Owner-login architecture (PERMANENT-OWNER-LOGIN-ADDENDUM): the remaining database start-up settings (DISABLE_DB_MIGRATIONS,
  // CREWFLOW_MIGRATE_ON_START, the approval mode) and the removed names (CREWFLOW_DB_MODE, CREWFLOW_UPGRADE_FAILURE,
  // CREWFLOW_UPGRADE_FAILURE_POLICY), through the one shared parser
  // (database/owner-login/runtime-db-config.ts) — the same rules api-prestart.sh and the runtime guard apply. Read from the
  // RAW configuration (a blank value is unset). Names and allowed values only, never a value.
  const runtimeDbProblems = runtimeDbConfigProblems(config as Record<string, string | undefined>);
  if (runtimeDbProblems.length > 0) {
    throw new Error(`Invalid environment configuration:\n${runtimeDbProblems.join('\n')}`);
  }

  return validated;
}

/**
 * Phase D wave 2 (owner decision 2026-11-01): automatic deletion of expired-invite user accounts is NOT approved for
 * production. It flips to `true` only in a reviewed code change that records the owner's separate approval of the
 * retention policy (grace period, eligibility, audit wording, rollback/monitoring) — deliberately a code constant, never an
 * environment variable, so no deployment setting alone can turn account deletion on in production.
 */
export const WORKER_INVITE_AUTO_DELETE_PRODUCTION_APPROVED = false as boolean;

/**
 * Phase X SJ-05 (owner decision 2026-11-11): global claims (WORKER_CLAIM_MODE=global) and event dispatch
 * (WORKER_DISPATCH_MODE=event) are NOT approved for production until the J3 benchmark and the owner's J5 decision. Before
 * this, only the compose gate (scripts/compose-owner-login.cjs, FORBIDDEN_NAMES) refused them, so a Worker started outside
 * the gated compose path booted in global mode. Like the invite rule above this is a code constant, never an environment
 * variable: switching production to global claims is a reviewed code change that records the owner's J5 decision.
 * Development and test (CI's Phase D suites run global mode) are untouched.
 */
export const WORKER_GLOBAL_CLAIMS_PRODUCTION_APPROVED = false as boolean;

const OFFLINE_ATTENDANCE_PRODUCTION_PROBLEM =
  'OFFLINE_ATTENDANCE_ENABLED=true is not allowed in production: offline clock-in stays off until M5 payroll adjustments exist and /attendance/me/sync has been pen-tested (owner rule 2026-11-21, ROLLOUT-CHECKLIST.md). Set OFFLINE_ATTENDANCE_ENABLED=false (or leave it unset).';

/**
 * M4 HARD RULE for a production runtime NODE_ENV does not announce (security review of #308): RAB_RUNTIME_ENV or DB_TARGET
 * saying production is a production runtime too (isProductionRuntime, the rate-limit switch's signals; no database-URL signal).
 * Reads the RAW configuration for the signals and the validated value for the switch.
 */
export function offlineAttendanceRuntimeProblem(validated: EnvironmentVariables, raw: Record<string, string | undefined>): string | null {
  return validated.OFFLINE_ATTENDANCE_ENABLED === true && isProductionRuntime(raw) ? OFFLINE_ATTENDANCE_PRODUCTION_PROBLEM : null;
}

/**
 * Step 6: the production Redis rules for REDIS_URL and (when set) REDIS_QUEUE_URL. Exported for its unit test. Pure. `raw`
 * is the raw configuration (NODE_TLS_REJECT_UNAUTHORIZED is not a schema property). The messages name the variable and the
 * rule only: never the URL, the host or the password.
 */
export function redisProductionProblems(env: Pick<EnvironmentVariables, 'REDIS_URL' | 'REDIS_QUEUE_URL'>, raw: Record<string, string | undefined> = {}): string[] {
  const problems = [redisUrlProductionProblem('REDIS_URL', env.REDIS_URL, raw)];
  if (env.REDIS_QUEUE_URL?.trim()) problems.push(redisUrlProductionProblem('REDIS_QUEUE_URL', env.REDIS_QUEUE_URL, raw));
  return problems.filter((p): p is string => Boolean(p));
}

// Step 6, owner decision 5d: the production Redis boot warnings live with the other Redis rules (the Worker reads them from
// its surface, engine/worker-shared/); re-exported here for the API and this file's spec.
export { redisProductionWarnings } from '../../worker-shared/redis-connection-profiles';

/** Exported for its unit test. Pure: reads only the validated configuration. */
export function productionConfigurationProblems(env: EnvironmentVariables): string[] {
  const problems: string[] = [];
  // Wave 2 lane A2: weak APP_SECRET / keyring secrets / cache MAC key (names only).
  problems.push(...productionKeyMaterialProblems(env));
  if (env.WORKER_INVITE_AUTO_DELETE_ENABLED === true && !WORKER_INVITE_AUTO_DELETE_PRODUCTION_APPROVED) {
    problems.push(
      'WORKER_INVITE_AUTO_DELETE_ENABLED=true would let the Worker automatically delete user accounts, and the owner has not approved a retention policy for that (grace period, eligibility, audit wording, rollback/monitoring). Missing owner approval: set WORKER_INVITE_AUTO_DELETE_ENABLED=false (or leave it unset) in production.',
    );
  }
  // M4 HARD RULE (owner, 2026-11-21): offline clock-in stays OFF in production until M5 payroll adjustments exist and
  // /attendance/me/sync is pen-tested. There is deliberately NO approval constant here: the owner-set release flag that would
  // allow it is built later, in its own reviewed change (docs/plans/m4-offline/ROLLOUT-CHECKLIST.md section B).
  if (env.OFFLINE_ATTENDANCE_ENABLED === true) {
    problems.push(OFFLINE_ATTENDANCE_PRODUCTION_PROBLEM);
  }
  // O3 C2: the interval timers are off the production path (unset already defaults to bullmq in production).
  if (env.WORKER_SCHEDULER === 'interval') {
    problems.push(
      'WORKER_SCHEDULER=interval runs every scan on each replica\'s own timer, which is not the production path: the API registers the BullMQ job schedulers at start-up and the Worker consumes them. Remove WORKER_SCHEDULER (production defaults to bullmq) or set it to bullmq.',
    );
  }
  // Phase X SJ-05: per-scope polling is the only approved production dispatch until the owner's J5 decision.
  if (!WORKER_GLOBAL_CLAIMS_PRODUCTION_APPROVED) {
    if (env.WORKER_CLAIM_MODE === 'global') {
      problems.push(
        'WORKER_CLAIM_MODE=global is not approved for production (owner decision 2026-11-11: global claims wait for the J3 benchmark and the J5 decision). Remove WORKER_CLAIM_MODE (production runs per_scope).',
      );
    }
    if (env.WORKER_DISPATCH_MODE === 'event') {
      problems.push(
        'WORKER_DISPATCH_MODE=event is not approved for production (owner decision 2026-11-11: event dispatch needs global claims, which wait for the J3 benchmark and the J5 decision). Remove WORKER_DISPATCH_MODE (production runs poll).',
      );
    }
  }
  if (env.EMAIL_DRIVER === 'LOGGER') problems.push('EMAIL_DRIVER=LOGGER writes live reset and invitation links to the logs. Configure a real email driver.');
  // SMTP-TLS-01 (THREAT-MODEL.md): plain-text SMTP sends the SMTP password and every reset / invitation link readable on
  // the network. Refused whatever EMAIL_DRIVER says, so switching the driver later can never bring it back silently.
  if (env.EMAIL_SMTP_NO_TLS === true) {
    problems.push('EMAIL_SMTP_NO_TLS=true sends the SMTP password and every reset and invitation link in clear text. Remove it (TLS is implicit on port 465 and STARTTLS is required on any other port).');
  }
  if (env.STORAGE_DRIVER === 'LOCAL') problems.push('STORAGE_DRIVER=LOCAL keeps uploads on one container disk. Configure S3-compatible storage.');
  if (env.PUSH_ENABLED && env.PUSH_PROVIDER === 'FAKE') problems.push('PUSH_ENABLED=true with PUSH_PROVIDER=FAKE sends nothing. Configure a real push provider or disable push.');
  for (const [name, value] of [['APP_URL', env.APP_URL], ['ACCOUNTS_URL', env.ACCOUNTS_URL]] as const) {
    if (!isHttpsPublicUrl(value)) problems.push(`${name} must be an https:// URL that is not localhost.`);
  }
  const origins = (env.CORS_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean);
  if (origins.length === 0 || origins.some((o) => !isHttpsPublicUrl(o))) {
    problems.push('CORS_ORIGINS must list only https:// origins that are not localhost (the development default is not allowed).');
  }
  const cidrs = (env.TRUSTED_PROXY_CIDRS ?? '').split(',').map((c) => c.trim()).filter(Boolean);
  if (cidrs.length === 0) {
    problems.push('TRUSTED_PROXY_CIDRS is empty. Behind a proxy every client then shares one rate-limit bucket (one attacker can lock everyone out of sign-in). List the exact proxy addresses.');
  } else {
    const broad = cidrs.filter(isOverBroadCidr);
    if (broad.length > 0) problems.push(`TRUSTED_PROXY_CIDRS contains over-broad range(s) (${broad.length}): anyone inside them could choose their own client IP. Use the exact proxy addresses (IPv4 /16 or narrower, IPv6 /48 or narrower).`);
  }
  return problems;
}

/** Twenty's password sign-in window (`password-sign-in-rate-limit.constant.ts`): the production floor for every AUTH_LOGIN_*_WINDOW_SECONDS. */
export const LOGIN_WINDOW_FLOOR_SECONDS = 900;

/**
 * #503 review I6b: in a production runtime the password sign-in windows are never shorter (looser) than Twenty's
 * 15 minutes. The bursts are capped at Twenty's values by @Max in every environment (environment-variables.ts). Applied
 * through `isProductionRuntime` (any of NODE_ENV, RAB_RUNTIME_ENV, DB_TARGET), not NODE_ENV alone. Names and values only.
 */
export function loginWindowProductionProblems(env: Pick<EnvironmentVariables, 'AUTH_LOGIN_EMAIL_IP_WINDOW_SECONDS' | 'AUTH_LOGIN_IP_WINDOW_SECONDS' | 'AUTH_LOGIN_ACCOUNT_WINDOW_SECONDS'>): string[] {
  const problems: string[] = [];
  for (const key of ['AUTH_LOGIN_EMAIL_IP_WINDOW_SECONDS', 'AUTH_LOGIN_IP_WINDOW_SECONDS', 'AUTH_LOGIN_ACCOUNT_WINDOW_SECONDS'] as const) {
    if (env[key] < LOGIN_WINDOW_FLOOR_SECONDS) {
      problems.push(`${key}=${env[key]} is shorter than ${LOGIN_WINDOW_FLOOR_SECONDS} seconds, which refills sign-in attempts faster than Twenty's 15-minute window. Use ${LOGIN_WINDOW_FLOOR_SECONDS} or more.`);
    }
  }
  return problems;
}

function isHttpsPublicUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return url.protocol === 'https:' && host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && !host.endsWith('.localhost');
  } catch {
    return false;
  }
}

function isOverBroadCidr(cidr: string): boolean {
  const [address, prefixText] = cidr.split('/');
  const isV6 = (address ?? '').includes(':');
  if (prefixText === undefined) return false; // a single address
  const prefix = Number(prefixText);
  if (!Number.isInteger(prefix)) return true; // malformed: treat as unsafe
  return isV6 ? prefix < 48 : prefix < 16;
}
