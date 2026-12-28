/**
 * Phase B (P7) `deploy:prepare`: the platform-neutral release step the one-off `rab-migrate` process runs before the API and
 * the Worker are started (compose: they `depends_on: rab-migrate: service_completed_successfully`; any other platform: run
 * it as a release/pre-deploy job and promote only on exit 0). The API and the Worker never migrate.
 *
 *   PG_DATABASE_URL=<migration-only login> DB_TARGET=... [ALLOW_PRODUCTION_DB_COMMANDS=true]
 *   CREWFLOW_MIGRATION_APPROVED=pending-<n>-<sha256>          (this run may apply EXACTLY the pending set the check run
 *                                                             printed; final review F5, migrate/migration-approval.ts)
 *   [CREWFLOW_MIGRATION_PHASE=A|B]                            (historical first-build phases; see below)
 *   [CREWFLOW_DEPLOY_CACHE_FLUSH=entitycache  REDIS_URL=...]  (or --cache-flush=entitycache)
 *     node packages/rab-server/dist/database/typeorm/scripts/deploy-prepare.js
 *
 * Steps (migrate/locked-migration-runner.ts does 1-4 on one session):
 *   1. target guard + URL rules (PG_DATABASE_URL; production refuses the legacy names), before any migration session;
 *   2. migration advisory lock on the migration session (bounded wait, logged);
 *   3. after the lock: target again, N1 production approval, CF-41 identity, and two rules of this command: the identity must
 *      be a migration identity even when nothing is pending (a runtime credential is refused, not a silent no-op), and the
 *      CREWFLOW_MIGRATION_PHASE rule when set (A: the session must be rab_owner; B: never rab_app / rab_owner / crewflow /
 *      crewflow_app — the same rule the rab-migrate compose wrapper applies to the URL, applied here to the live session);
 *   4. approval gate (final review F5): without CREWFLOW_MIGRATION_APPROVED this is a check run and nothing is applied: exit
 *      0 when nothing is pending, exit 3 when something is (the release must not be promoted onto a schema behind its code),
 *      after printing every pending name and the approval token for exactly that set. With it, the token must equal the
 *      token of the set pending NOW, recomputed on the locked session (the set cannot change before the apply); a stale
 *      token, a token for another set, a malformed value or the retired constant `apply-pending-migrations` is refused
 *      (exit 65, nothing applied, the message prints the token to use);
 *   5. post-checks on the locked session (migrate/deploy-post-checks.ts): nothing pending, secure-owner invariants, RLS
 *      enabled on every core tenant table, the migration identity owns nothing. They run on an apply run AND on a check run
 *      with nothing pending (C-2): a check run after an apply run whose post-checks failed fails too (exit 68);
 *   6. optional cache flush of the allow-listed `entitycache` namespace only (migrate/entity-cache-flush.ts), AFTER the
 *      migrations and the post-checks (never after a failed post-check), so the old API instances still serving cannot
 *      refill it with pre-migration rows;
 *   7. unlock, exit 0. A failure exits with the startup exit code of its kind (deployPrepareFailureExitCode: 64 config,
 *      65 behind / not approved, 66 migration failed, 67 identity, 68 post-check, 69 lock timeout); 3 for "pending but not
 *      approved" on a check run. The owner login (crewflow_owner) takes the owner-login lifecycle of the locked runner; the
 *      release step follows CREWFLOW_MIGRATION_APPROVAL_MODE (BC-11, 2026-11-05):
 *      none (default) applies without a token, token is the F5 flow above. The legacy CF-41 login always uses the F5 flow.
 * Deliberately does NOT import dotenv: production authority comes only from the deployment environment.
 */
import { assertFlushableNamespace, CacheFlushError } from './migrate/entity-cache-flush';
import { deployPostCheckProblems } from './migrate/deploy-post-checks';
import { Query, redactConnectionStrings, runLockedMigrations } from './migrate/locked-migration-runner';
import { readAppVersion } from '../../../engine/core-modules/upgrade/upgrade-version';
import {
  assertMigrationApproval,
  MIGRATION_APPROVAL_VAR,
  migrationApprovalToken,
  pendingInRunOrder,
  readMigrationApproval,
} from './migrate/migration-approval';
import { MigrationIdentityError, MigrationIdentityFacts } from '../core/migration-identity';
import { deriveOwnerLoginGuardEnv, outcomeOf, urlNamesOwnerLogin } from './migrate/owner-login/migrate-on-start';
import { readMigrationApprovalMode, STARTUP_EXIT_CODES } from '../../owner-login/runtime-db-config';
import { runCacheFlush } from './cache-flush';

export const EXIT_PENDING_NOT_APPROVED = 3;

const defaultLog = (message: string) => {
  // eslint-disable-next-line no-console
  console.log(`[deploy-prepare] ${message}`);
};

/** CREWFLOW_MIGRATION_PHASE, applied to the live session's role. Pure. */
export function assertMigrationPhase(phase: string | undefined, facts: MigrationIdentityFacts): void {
  if (phase === undefined || phase === '') return;
  if (phase === 'A') {
    if (facts.currentUser !== 'rab_owner') throw new MigrationIdentityError(`CREWFLOW_MIGRATION_PHASE=A must connect as rab_owner (got "${facts.currentUser}"). Refusing.`);
    return;
  }
  if (phase === 'B') {
    if (['rab_app', 'rab_owner', 'crewflow', 'crewflow_app'].includes(facts.currentUser)) {
      throw new MigrationIdentityError(`CREWFLOW_MIGRATION_PHASE=B needs the migration identity, not "${facts.currentUser}". Refusing.`);
    }
    return;
  }
  throw new MigrationIdentityError('CREWFLOW_MIGRATION_PHASE must be A or B when set. Refusing.');
}

export function cacheFlushRequest(argv: readonly string[], env: Record<string, string | undefined>): string | null {
  const arg = argv.find((a) => a.startsWith('--cache-flush='));
  const raw = arg ? arg.slice('--cache-flush='.length) : env.CREWFLOW_DEPLOY_CACHE_FLUSH?.trim();
  if (!raw) return null;
  const resolved = assertFlushableNamespace(raw);
  // Step 6: the operator CLI (cache:flush <namespace>) may clear usersession / authctx / metadata; a deploy still flushes
  // only the entity cache (epoch bump, deletes nothing), exactly as before.
  if (resolved !== 'entitycache') {
    throw new CacheFlushError(`cache namespace "${resolved}" is not flushable during deploy-prepare (entitycache only); clear it with cache:flush ${resolved}.`);
  }
  return resolved;
}

/** Test seams of deployPrepare (production: the real locked runner and cache flush, process.env, console). */
export interface DeployPrepareDeps {
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
  log?: (message: string) => void;
  runner?: typeof runLockedMigrations;
  cacheFlush?: (namespace: string, env: Record<string, string | undefined>) => Promise<unknown>;
  deriveGuardEnv?: typeof deriveOwnerLoginGuardEnv;
  postChecks?: typeof deployPostCheckProblems;
}

/** The whole command; resolves to the exit code (0, or 3 for "pending but not approved"); a refusal rejects (exit 64-69 by kind, deployPrepareFailureExitCode). */
export async function deployPrepare(deps: DeployPrepareDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const log = deps.log ?? defaultLog;
  const runner = deps.runner ?? runLockedMigrations;
  const cacheFlush = deps.cacheFlush ?? runCacheFlush;
  const postChecks = deps.postChecks ?? deployPostCheckProblems;
  // F5: any non-empty value is an apply run; whether it approves anything is decided after the lock (assertMigrationApproval).
  const approval = readMigrationApproval(env);
  // Owner decision BC-11 (2026-11-05): the release step follows CREWFLOW_MIGRATION_APPROVAL_MODE (default none). Owner login,
  // mode none: an apply run without a token (N1 still gates every existing database). Mode token: exactly the F5 flow below
  // (no token = check run, exit 3). The legacy CF-41 login keeps the F5 flow in every mode until the separated-mode retirement.
  const approvalMode = readMigrationApprovalMode(env);
  const ownerLogin = urlNamesOwnerLogin(env);
  const directApply = ownerLogin && approvalMode === 'none';
  if (directApply && approval !== null) {
    log(`WARNING: ${MIGRATION_APPROVAL_VAR} is set but CREWFLOW_MIGRATION_APPROVAL_MODE is none: it is ignored (set the mode to token to require it).`);
  }
  const approved = directApply || approval !== null;
  const phase = env.CREWFLOW_MIGRATION_PHASE?.trim();
  // Same as the rab-migrate wrapper: phase A never receives the bootstrap passwords, so the run stops at the role split.
  if (phase === 'A') {
    delete env.CREWFLOW_BOOTSTRAP_PASSWORD;
    delete env.CREWFLOW_APP_BOOTSTRAP_PASSWORD;
  }
  // Validate the optional flush up front, so a misconfigured request fails before anything is applied.
  const flush = cacheFlushRequest(deps.argv ?? process.argv, env);
  if (flush && !env.REDIS_URL?.trim()) throw new Error(`cache flush "${flush}" requested but REDIS_URL is not set. Refusing before any migration.`);

  log(
    directApply
      ? 'apply run: owner login, CREWFLOW_MIGRATION_APPROVAL_MODE=none (no per-release token; N1 still applies to an existing database)'
      : approved
        ? `apply run: ${MIGRATION_APPROVAL_VAR} is set; it must be the token of the set pending after the lock`
        : `check run (${MIGRATION_APPROVAL_VAR} not set): nothing will be applied`,
  );
  // Owner login without DB_TARGET: the release step derives its target authority from the deployment environment, like
  // the migrate-on-start child (ST-3), re-derived after the lock; the approval follows CREWFLOW_MIGRATION_APPROVAL_MODE.
  const derived = await (deps.deriveGuardEnv ?? deriveOwnerLoginGuardEnv)(env);
  if (derived) log(`owner login without DB_TARGET: target ${derived.DB_TARGET} derived from CREWFLOW_DEPLOYMENT_ENVIRONMENT (in memory)`);
  // H140: the release step applies the fresh-install floor too, on the owner AND the legacy login (B3 review-591 M-1): a 0.6.0
  // database is refused before anything is applied.
  const codeVersion = readAppVersion(env);
  const result = await runner({
    label: 'deploy-prepare',
    env: derived ?? env,
    freshInstallFloor: { codeVersion },
    ...(derived ? { refreshGuardEnv: async () => (await (deps.deriveGuardEnv ?? deriveOwnerLoginGuardEnv)(env)) ?? derived } : {}),
    log,
    mode: approved ? 'apply' : 'check',
    ...(ownerLogin ? { approvalMode } : {}),
    requireMigrationIdentity: true,
    extraIdentityCheck: (facts) => assertMigrationPhase(phase, facts),
    approvePending:
      approval === null || directApply
        ? undefined
        : (pending) => {
            assertMigrationApproval(approval, pending);
            if (pending.length === 0) {
              log(`WARNING: ${MIGRATION_APPROVAL_VAR} is set but nothing is pending, so it approved nothing. Remove it: the next release refuses it.`);
            }
          },
    afterMigrations: async ({ queryRunner, applied, pendingBefore }) => {
      // C-2: the post-checks run on every run that can succeed: an apply run, and a check run with nothing pending (so a
      // check run after a failed apply run's post-checks cannot pass). A check run with something pending exits 3 below
      // without judging a schema that is behind its code.
      if (!approved && pendingBefore.length > 0) return;
      const query: Query = (sql, parameters) => queryRunner.query(sql, parameters) as Promise<unknown[]>;
      const problems = await postChecks(query);
      if (problems.length) throw new Error(`post-migration checks failed (${problems.length}): ${problems.slice(0, 20).join('; ')}`);
      log(`post-checks passed (${applied.length} applied, none pending)`);
      if (flush) await cacheFlush(flush, env);
    },
  });

  if (!approved) {
    if (result.pendingBefore.length > 0) {
      // F5: the set was read on the locked session; the approval token is for exactly this list, in this order.
      log(`${result.pendingBefore.length} migration(s) pending, in run order:`);
      for (const name of pendingInRunOrder(result.pendingBefore)) log(`  pending: ${name}`);
      log(`approval token for exactly this set: ${migrationApprovalToken(result.pendingBefore)}`);
      log(
        `REFUSED: ${result.pendingBefore.length} migration(s) are pending and this run is not approved. Nothing was applied. ` +
          `The release must not be promoted. After reviewing the list, run again with ${MIGRATION_APPROVAL_VAR}=<the token above> ` +
          `for that one run (it approves this set only).`,
      );
      return EXIT_PENDING_NOT_APPROVED;
    }
    log('schema is current; nothing to apply');
    return 0;
  }
  log(`done: ${result.applied.length === 0 ? 'none pending' : `applied ${result.applied.join(', ')}`}`);
  return 0;
}

/**
 * Owner-login PR 3: the failure exit codes of the release step are the startup exit codes (Agent 2's STARTUP_EXIT_CODES):
 * 64 config, 65 behind / not approved, 66 migration failed, 67 identity, 68 post-check, 69 lock timeout; 3 stays "pending
 * but not approved" (check run). Pure.
 */
export function deployPrepareFailureExitCode(error: unknown): number {
  if (error instanceof Error && /post-migration checks failed/.test(error.message)) return STARTUP_EXIT_CODES.postCheck;
  const outcome = outcomeOf(error);
  return outcome === 'ok' || outcome === 'degradedContinue' ? STARTUP_EXIT_CODES.migrationFailed : STARTUP_EXIT_CODES[outcome];
}

if (require.main === module) {
  deployPrepare().then(
    (code) => process.exit(code),
    (error: unknown) => {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error';
      // eslint-disable-next-line no-console
      console.error(`[deploy-prepare] FAILED: ${redactConnectionStrings(message)}`);
      process.exit(deployPrepareFailureExitCode(error));
    },
  );
}
