import { Command, CommandRunner, Option } from 'nest-commander';
import { DataSource, EntityManager } from 'typeorm';

import { AuditAction, AuditService } from '../engine/core-modules/audit/audit.service';
import { User } from '../engine/core-modules/identity/entities/user.entity';
import { TenantContextService } from '../engine/core-modules/tenant/tenant-context.service';
import { assertCacheFlushRequest, CacheFlushResult, runCacheFlush } from '../database/typeorm/scripts/cache-flush';
import { CacheFlushError, FLUSHABLE_CACHE_NAMESPACES } from '../database/typeorm/scripts/migrate/entity-cache-flush';

export interface CacheFlushOptions {
  actorEmail?: string;
  organisation?: string;
  /** Owner decision R4 (2026-12-19): must name this process's own NODE_ENV, so the operator states which environment. */
  environment?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The dependencies one run needs (the Nest command wires the real ones; the unit test passes fakes). */
export interface CacheFlushRunDeps {
  /** The active platform admin's user id for this email, or null (the same pre-auth lookup outbox:replay uses). */
  resolveActor(email: string): Promise<string | null>;
  /** Refuses (throws) when the actor is not a user of `organisationId` (AuditService's own identity check). */
  assertActorInOrganisation(actorUserId: string, organisationId: string): Promise<void>;
  /** The flush itself (cache-flush.ts runCacheFlush: REDIS_URL, SCAN + UNLINK or epoch bump). */
  flush(namespace: string, env: Record<string, string | undefined>): Promise<CacheFlushResult>;
  /** Writes the ONE audit row of this run (core.audit_log through AuditService.record, in the actor's organisation). */
  recordAudit(actorUserId: string, organisationId: string, metadata: Record<string, unknown>): Promise<void>;
  log(line: string): void;
}

/**
 * One audited `cache:flush` run (owner decision 6, 2026-12-18). Order, each step fail-closed:
 *  1. the namespace and NODE_ENV are validated (allow-list; nothing is contacted for a refused name), and --environment must
 *     equal NODE_ENV (owner decision R4: the operator names the environment; a mismatch is refused before anything is contacted);
 *  2. --actor-email must name an ACTIVE platform admin, and --organisation must be that admin's own organisation (checked
 *     with the audit service's identity rule, so the audit row CAN be written) — both BEFORE Redis is touched;
 *  3. the flush runs;
 *  4. one `ops.cache_flushed` audit row records who (the actor), the namespace, the environment, the outcome and the key
 *     counts. A failed flush is recorded too (outcome "failed", no counts) and then reported. A run whose audit row cannot
 *     be written exits non-zero and says so.
 * Prints names and counts only: never a key, a URL or a password.
 */
export async function runAuditedCacheFlush(
  namespace: string,
  options: CacheFlushOptions,
  env: Record<string, string | undefined>,
  deps: CacheFlushRunDeps,
): Promise<CacheFlushResult> {
  const request = assertCacheFlushRequest(namespace, env);
  if (!options.actorEmail) throw new CacheFlushError('cache:flush needs --actor-email <the email of the ACTIVE platform admin running it> (recorded in audit_log).');
  if (!options.organisation) throw new CacheFlushError("cache:flush needs --organisation <that platform admin's own organisation id> (the audit row is written there).");
  if (!options.environment) throw new CacheFlushError(`cache:flush needs --environment <name>: the environment you mean to flush, which must equal this process's NODE_ENV.`);
  if (options.environment !== request.env) throw new CacheFlushError('cache:flush refused: --environment does not match this process\'s NODE_ENV, so nothing was flushed.');
  const organisationId = options.organisation;
  const actorUserId = await deps.resolveActor(options.actorEmail);
  if (!actorUserId) throw new CacheFlushError('cache:flush refused: the actor is not an active platform admin.');
  await deps.assertActorInOrganisation(actorUserId, organisationId).catch(() => {
    throw new CacheFlushError("cache:flush refused: --organisation is not the actor's own organisation, so the audit row could not be written.");
  });

  const base = { namespace: request.namespace, env: request.env, via: 'cli' };
  let result: CacheFlushResult;
  try {
    result = await deps.flush(request.namespace, env);
  } catch (error) {
    await deps.recordAudit(actorUserId, organisationId, { ...base, outcome: 'failed' }).catch(() => {
      deps.log('[cache-flush] WARNING: the failed run could not be recorded in audit_log');
    });
    throw error;
  }
  try {
    await deps.recordAudit(actorUserId, organisationId, {
      ...base,
      outcome: 'flushed',
      scannedKeys: result.scannedKeys,
      deletedKeys: result.deletedKeys,
      skippedKeys: result.skippedKeys,
      bumpedEntities: result.bumpedEntities,
    });
  } catch {
    throw new CacheFlushError(
      `cache:flush flushed ${request.namespace} (${result.deletedKeys} key(s) deleted, ${result.bumpedEntities} epoch(s) bumped) but its audit row could not be written; record it by hand.`,
    );
  }
  return result;
}

/**
 * `cache:flush <namespace> --environment <NODE_ENV> --actor-email <platform admin> --organisation <their organisation id>`
 * (Step 6, owner decisions 6 and R4):
 * clears ONE allow-listed cache namespace in REDIS_URL, the same function as the standalone cache-flush script and
 * deploy-prepare (database/typeorm/scripts/cache-flush.ts):
 *   entitycache (engine:core-entity)  epoch bump, deletes nothing
 *   usersession (engine:auth-session) SCAN + UNLINK of crewflow:<env>:usersession:*
 *   authctx     (engine:auth-context) SCAN + UNLINK of crewflow:<env>:authctx:*
 *   metadata    (engine:metadata)     SCAN + UNLINK of crewflow:<env>:metadata:v1:*
 * Anything else ("*", "bull", a pattern, a rate limiter, a lock) is refused before Redis is contacted; only this process's
 * own NODE_ENV is ever flushed. Never FLUSHALL / FLUSHDB; BullMQ keys, locks, rate limits, MFA / step-up state, AI state and
 * worker state are never touched. Each run writes one `ops.cache_flushed` audit row (runAuditedCacheFlush). CLI ONLY: no
 * HTTP route reaches it (cache-flush-cli-only.spec.ts). Prints counts only, never a key or the URL. A refusal or failure
 * exits non-zero (command/main.ts serviceErrorHandler).
 *
 *   docker compose run --rm --no-deps rab-api node packages/rab-server/dist/command/main.js \
 *     cache:flush usersession --environment production --actor-email admin@example.com --organisation <uuid>
 */
@Command({
  name: 'cache:flush',
  arguments: '<namespace>',
  description: `Clear one cache namespace in Redis (${FLUSHABLE_CACHE_NAMESPACES.join(', ')}); audited; never queues, locks, rate limits or other keys`,
})
export class CacheFlushCommand extends CommandRunner {
  constructor(
    private readonly dataSource: DataSource,
    private readonly tenantContext: TenantContextService,
    private readonly audit: AuditService,
  ) {
    super();
  }

  @Option({ flags: '--actor-email <email>', description: 'Email of the ACTIVE platform admin running the flush (recorded in audit_log)' })
  parseActorEmail(value: string): string {
    return value.trim().toLowerCase();
  }

  @Option({ flags: '--environment <name>', description: "The environment to flush; must equal this process's NODE_ENV (owner decision R4)" })
  parseEnvironment(value: string): string {
    return value.trim();
  }

  @Option({ flags: '--organisation <id>', description: "That platform admin's own organisation id (the audit row is written there)" })
  parseOrganisation(value: string): string {
    if (!UUID.test(value)) throw new Error('--organisation must be a UUID');
    return value.toLowerCase();
  }

  async run(params: string[], options: CacheFlushOptions = {}): Promise<void> {
    const [namespace] = params;
    if (!namespace || params.length !== 1) throw new Error(`cache:flush takes exactly one namespace: ${FLUSHABLE_CACHE_NAMESPACES.join(', ')}.`);
    const inActorOrganisation = (actorUserId: string, organisationId: string, fn: (manager: EntityManager) => Promise<void>): Promise<void> =>
      this.tenantContext.runInTenantContext({ organisationId, workspaceId: null, userId: actorUserId, role: '' }, fn);
    await runAuditedCacheFlush(namespace, options, process.env, {
      resolveActor: (email) => this.resolveActor(email),
      assertActorInOrganisation: (actorUserId, organisationId) =>
        inActorOrganisation(actorUserId, organisationId, async (manager) => {
          // The audit identity rule lets an ACTIVE platform admin be recorded in ANY organisation, so it alone would let
          // --organisation name a tenant the admin does not belong to and put this row in that tenant's log. Require the
          // actor's own organisation explicitly (read under the bound organisation's RLS), then the audit rule as before.
          const own = await manager.findOne(User, { where: { id: actorUserId, organisationId }, select: { id: true } });
          if (!own) throw new Error('other_organisation');
          await this.audit.assertActorCanBeRecorded(manager, AuditAction.OPS_CACHE_FLUSHED, actorUserId);
        }),
      flush: (ns, env) => runCacheFlush(ns, env),
      recordAudit: (actorUserId, organisationId, metadata) =>
        inActorOrganisation(actorUserId, organisationId, (manager) =>
          this.audit.record(manager, { organisationId, userId: actorUserId }, AuditAction.OPS_CACHE_FLUSHED, { entityType: 'redis_cache_namespace', metadata }),
        ),
      // eslint-disable-next-line no-console
      log: (line) => console.log(line),
    });
  }

  /** Pre-auth email lookup (the same SECURITY DEFINER path login uses), then the platform-admin check — as `outbox:replay`. */
  private async resolveActor(email: string): Promise<string | null> {
    // Only id/status columns are selected (the function also returns the password hash — never read here).
    const rows: Array<{ id: string; status: string }> = await this.dataSource
      .query(`SELECT u.id, u.status FROM core.auth_find_users_by_email($1::public.citext) u`, [email])
      .catch(() => []);
    for (const row of rows) {
      if (row.status !== 'active') continue;
      const admin: Array<{ ok: boolean }> = await this.dataSource.query('SELECT core.is_active_platform_admin($1) AS ok', [row.id]).catch(() => []);
      if (admin[0]?.ok === true) return row.id;
    }
    return null;
  }
}
