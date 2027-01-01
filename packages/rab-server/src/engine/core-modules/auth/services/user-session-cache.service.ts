import { createHmac } from 'node:crypto';

import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

import { AfterCommitPublisher } from '../../after-commit/after-commit-publisher';
import { EnvironmentService } from '../../environment/environment.service';
import { resolveUserSessionCacheKey } from '../../secret-encryption/keyring.util';
import { AuthCacheRedisClientProvider } from './auth-cache-redis-client.provider';
import {
  registerUserSessionCacheInvalidator,
  unregisterUserSessionCacheInvalidator,
  type UserSessionCacheInvalidator,
  type UserSessionCacheTarget,
} from './user-session-cache-invalidation';
import { tripCacheDeleteBreaker } from '../../session-snapshot-cache/cache-delete-breaker';
import { invalidateAuthContextCache } from './auth-context-cache-invalidation';
import { markRequestCacheDeleteFailed, trackPendingCacheDelete } from '../../session-snapshot-cache/pending-cache-deletes';
import { bumpSessionSnapshotGenerations } from '../../session-snapshot-cache/session-snapshot-generations';
import {
  attachSessionCacheReconnectClear,
  sessionCacheGateOpen,
  type ReconnectClearClient,
} from '../../session-snapshot-cache/session-cache-reconnect-clear';

/**
 * C1 session cache ("Cache 1", `USER_SESSION_CACHE_ENABLED`, default true since 1 Jan 2027; false is the emergency off), deliberately SEPARATE from
 * `AuthContextCacheService` ("Cache 2") — different namespace, flag and key prefix. Reuses `AuthCacheRedisClientProvider`'s
 * fail-fast client (same Redis, same `REDIS_URL`); no new client.
 *
 * Owner decisions: 2026-12-17 TO-4, 2026-12-19 C1 (a) "TO-4 plus L3's HMAC key, re-check after caching, and immediate
 * deletes" and C2 (b) "a second cache key by session id (no SQL)", 2026-12-22 H12 / H13.
 *
 * WHAT IS CACHED: `core.auth_find_session_by_web_token_hash`'s result — the `crewflow_session` cookie's hash resolved to
 * `{sessionId, userId, organisationId, applicationTarget, absoluteExpiresAt}`. A PURE IDENTITY lookup, never an
 * authorization decision. A hit saves exactly that one statement and the pool checkout `RESET ROLE` before it (2 statements
 * per cookie request). Liveness is NOT cached and never read from here: revocation, idle and absolute expiry, the security
 * version and the cookie-hash binding (F-06) are checked in PostgreSQL on EVERY request, hit or miss, by the security
 * snapshot's statement (`AuthSecuritySnapshotService` / `SessionValidityService.assertLivenessFlags`). Never cached: the raw
 * cookie, the cookie hash itself (only an HMAC of it names the key), `revoked_at`, `idle_expires_at`, any refresh-token
 * material or password. `absoluteExpiresAt` is fixed at session creation; the TTL is `min(60 s, time left)` and a read of an
 * entry past it is a miss.
 *
 * KEYS (H12): every key name is `crewflow:<env>:usersession:v1:<kind>:<HMAC-SHA256(K, kind "\n" value)>`, K =
 * `resolveUserSessionCacheKey` (HKDF of the auth-context MAC key with its own label; no new secret). A Redis reader learns no
 * cookie hash, session, user or organisation id from a name, and nobody without K can name (so plant) an entry for a cookie.
 * The kind is inside the HMAC input, so a value of one kind can never name a key of another (no cross-kind, cross-session or
 * cross-tenant collision short of an HMAC-SHA256 collision).
 *   tok  the entry (JSON projection), TTL <= 60 s;
 *   sid  C2 (b): a set of the session's entry keys, so a single-session revoke deletes without the cookie hash;
 *   user / org  H13: sets of the user's / organisation's entry keys, so a bulk revoke deletes them at once.
 * The three index sets get TTL `USER_SESSION_CACHE_INDEX_TTL_SECONDS` (> the entry TTL) on every fill, so each outlives every
 * entry it lists.
 *
 * INVALIDATION (L3 "immediate deletes", H13): every revoke / security-version path calls
 * `invalidateUserSessionCacheAfterCommit` (user-session-cache-invalidation.ts lists them); this service deletes the indexed
 * entries right AFTER the transaction commits (AfterCommitPublisher: never before, discarded on rollback, detached so a slow
 * Redis never delays the revoke). Owner H19 (2026-12-23) "every revoke deletes the cache key, then re-checks": the delete
 * re-reads the index after each pass and deletes what a concurrent fill added meanwhile (`invalidate`). A failed or skipped
 * delete is logged (warn), never silent, never turns the revoke into an error, and leaves at most one entry TTL (<= 60 s,
 * hard cap) during which PostgreSQL still refuses the session on every request.
 *
 * RE-CHECK AFTER CACHING (L3, Twenty's `assertNotRevokedAfterCaching`): the guard writes the entry BEFORE it runs the
 * security snapshot, so the snapshot's existing liveness statement is the re-read after caching (no new SQL). When it refuses
 * (401) a request whose identity came from, or was just written to, this cache, the guard deletes that entry
 * (`invalidateEntry`). A revoke that commits while a request is filling the cache therefore can't leave a usable entry: the
 * fill's own liveness read (after its SET) sees the revoke and deletes the entry, and a SET that lands after the revoke's
 * delete is caught the same way.
 *
 * FAIL CLOSED (owner H19: "if Redis is down, it falls back to PostgreSQL"): any Redis failure (timeout — the client's
 * 150 ms command timeout, no offline queue — disconnect, ACL refusal, malformed or unexpected value) is a miss — the request takes the
 * uncached PostgreSQL path, never an "allowed". Logged (warn, at most once per WARN_INTERVAL_MS per operation, so a Redis
 * outage can't flood the log). No log line contains a key, the key material, a cookie, a cookie hash or an id.
 */
export interface CachedSessionProjection {
  sessionId: string;
  userId: string;
  organisationId: string;
  applicationTarget: string;
  /** ISO 8601 — the session's fixed, never-changing absolute deadline. */
  absoluteExpiresAt: string;
}

/**
 * Entry TTL HARD ceiling (owner TO-4, and H19 2026-12-23: "the Redis cache lasts at most 60 s"). Not configurable upward:
 * `USER_SESSION_CACHE_TTL_SECONDS` may only shorten it (env validation refuses > 60 at boot) and `entryTtlSeconds` clamps
 * to this constant whatever the config says. Also capped at the session's absolute expiry.
 */
export const USER_SESSION_CACHE_MAX_TTL_SECONDS = 60;
/** Index-set TTL (owner H13: the index keys get a TTL). Refreshed on every fill; always longer than any listed entry's TTL. */
export const USER_SESSION_CACHE_INDEX_TTL_SECONDS = 120;
/** Entries deleted per Redis round trip by a bulk revoke. */
const DELETE_BATCH = 500;
/**
 * H19 "every revoke deletes the cache key, then re-checks": after the delete, the index is read again and anything a
 * concurrent fill added meanwhile is deleted too, up to this many passes in all. (The authoritative re-check of such a fill
 * is still PostgreSQL's: the fill's own liveness statement runs after its SET and refuses a revoked session.)
 */
const MAX_DELETE_PASSES = 3;
const WARN_INTERVAL_MS = 30_000;
const KEY_VERSION = 'v1';

type KeyKind = 'tok' | 'sid' | 'user' | 'org';
type Operation = 'get' | 'set';

/** Removes anything key-like from a Redis error message before it is logged (names carry no secret, but are not needed). */
function safeReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/crewflow:[^\s'"]*/g, '<key>').slice(0, 200);
}

/** Revoke reasons are code constants (`logout`, `password_reset`, `session_revoked:<x>` ...); anything else is not echoed. */
function safeLabel(reason: string): string {
  return /^[a-z0-9_:-]{1,64}$/i.test(reason) ? reason : 'a security change';
}

function isProjection(value: unknown): value is CachedSessionProjection {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.sessionId === 'string' &&
    typeof v.userId === 'string' &&
    typeof v.organisationId === 'string' &&
    typeof v.applicationTarget === 'string' &&
    typeof v.absoluteExpiresAt === 'string'
  );
}

const STALE_WINDOW = `the entries expire within ${USER_SESSION_CACHE_MAX_TTL_SECONDS} s and PostgreSQL still refuses the session on every request`;

@Injectable()
export class UserSessionCacheService implements UserSessionCacheInvalidator, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(UserSessionCacheService.name);
  private readonly keyNameKey: Buffer;
  private readonly lastWarnAt: Record<Operation, number> = { get: 0, set: 0 };
  private readonly afterCommitDeletes: AfterCommitPublisher;
  private detachReconnectClear: (() => void) | null = null;

  constructor(
    private readonly env: EnvironmentService,
    private readonly redis: AuthCacheRedisClientProvider,
  ) {
    this.keyNameKey = resolveUserSessionCacheKey(String(this.env.get('APP_SECRET')), this.env.get('APP_AUTH_CACHE_HMAC_KEY'));
    this.afterCommitDeletes = new AfterCommitPublisher({
      failureMessage: (name) => `user session cache delete after commit failed (${name}); ${STALE_WINDOW}`,
      maxPerTransaction: 64,
      maxInFlight: 256,
      logger: this.logger,
      // §7 (H47 Y3): a delete that does not run trips the breaker (no session-snapshot hits from this process for 60 s).
      onSkipped: (tasks) => {
        tripCacheDeleteBreaker('delete_skipped');
        markRequestCacheDeleteFailed(); // H153: runs in the committing request's context, so its sign-out shows it.
        this.logger.warn(`user session cache delete skipped (${tasks}; too many deletes in flight); ${STALE_WINDOW}`);
      },
      onDiscardedBySavepointRollback: (tasks) => {
        tripCacheDeleteBreaker('delete_discarded_by_savepoint');
        this.logger.warn(`user session cache delete discarded by a savepoint rollback (${tasks}); ${STALE_WINDOW}`);
      },
    });
  }

  onModuleInit(): void {
    registerUserSessionCacheInvalidator(this);
    // Owner H153: after a lost Redis connection, no session-cache read or write until the session-cache namespace has been
    // cleared on the new connection (session-cache-reconnect-clear.ts). Only while the cache is on (off = no Redis command).
    if (this.isEnabled()) {
      // ioredis's overloaded `scan` is not structurally the rest-args form; the instance is the real ioredis client.
      this.detachReconnectClear = attachSessionCacheReconnectClear(this.redis.client as unknown as ReconnectClearClient, {
        envName: String(this.env.get('NODE_ENV')),
        bullmqPrefix: this.env.get('BULLMQ_PREFIX') as string | undefined,
        logger: this.logger,
      });
    }
  }

  onModuleDestroy(): void {
    unregisterUserSessionCacheInvalidator(this);
    this.detachReconnectClear?.();
    this.detachReconnectClear = null;
  }

  isEnabled(): boolean {
    return this.env.get('USER_SESSION_CACHE_ENABLED');
  }

  /**
   * H19: the entry TTL — `USER_SESSION_CACHE_TTL_SECONDS` (validated 1–60 at boot), never above the hard
   * `USER_SESSION_CACHE_MAX_TTL_SECONDS` (60) even if validation were bypassed. A value that is not a whole number >= 1
   * means "don't cache" (fail closed: the request takes the uncached PostgreSQL path), never a longer TTL.
   */
  entryTtlSeconds(): number | null {
    const configured = this.env.get('USER_SESSION_CACHE_TTL_SECONDS') ?? USER_SESSION_CACHE_MAX_TTL_SECONDS;
    if (typeof configured !== 'number' || !Number.isInteger(configured) || configured < 1) return null;
    return Math.min(USER_SESSION_CACHE_MAX_TTL_SECONDS, configured);
  }

  private keyName(kind: KeyKind, value: string): string {
    const envName = this.env.get('NODE_ENV');
    const digest = createHmac('sha256', this.keyNameKey).update(kind).update('\n').update(value).digest('hex');
    return `crewflow:${envName}:usersession:${KEY_VERSION}:${kind}:${digest}`;
  }

  /** Redis key of the entry for a cookie hash (`hash` is the sha256 hex digest the guard already computed). */
  tokenEntryKey(hash: string): string {
    return this.keyName('tok', hash);
  }

  /** Redis key of a session's / user's / organisation's index set. */
  indexKey(target: UserSessionCacheTarget): string {
    switch (target.kind) {
      case 'session':
        return this.keyName('sid', target.sessionId);
      case 'user':
        return this.keyName('user', target.userId);
      case 'organisation':
        return this.keyName('org', target.organisationId);
    }
  }

  private warnThrottled(operation: Operation, error: unknown): void {
    const now = Date.now();
    if (now - this.lastWarnAt[operation] < WARN_INTERVAL_MS) return;
    this.lastWarnAt[operation] = now;
    this.logger.warn(`user session cache ${operation.toUpperCase()} failed; the request continues on the uncached PostgreSQL path: ${safeReason(error)}`);
  }

  /**
   * Never throws — any Redis failure (timeout, disconnect, malformed payload) is a plain miss. Also a miss (never a stale
   * hit) for an entry whose `absoluteExpiresAt` has passed, even if Redis's own TTL hasn't expired it yet.
   */
  async get(hash: string): Promise<CachedSessionProjection | null> {
    // H153: closed after a lost connection until the reconnect clear finished (the request reads PostgreSQL).
    if (!this.isEnabled() || !sessionCacheGateOpen()) return null;
    try {
      const raw = await this.redis.client.get(this.tokenEntryKey(hash));
      if (!raw) return null;
      let data: unknown;
      try {
        data = JSON.parse(raw);
      } catch {
        // A parse error message quotes the value; never log it. A plain miss.
        data = null;
      }
      if (!isProjection(data)) {
        this.warnThrottled('get', new Error('an entry that is not a session projection was ignored'));
        return null;
      }
      const expiresAt = new Date(data.absoluteExpiresAt).getTime();
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
      return {
        sessionId: data.sessionId,
        userId: data.userId,
        organisationId: data.organisationId,
        applicationTarget: data.applicationTarget,
        absoluteExpiresAt: data.absoluteExpiresAt,
      };
    } catch (error) {
      this.warnThrottled('get', error);
      return null;
    }
  }

  /**
   * Best-effort: never throws. Writes the entry and adds it to its session, user and organisation index sets in ONE
   * MULTI/EXEC, so an entry is never in Redis without its indexes (a bulk revoke always finds it). TTL is
   * `min(60 s, time left until absoluteExpiresAt)`; a session already past, or within a second of, its deadline is not cached.
   * True when the entry was written (the guard then deletes it again if this request's liveness check refuses the session).
   */
  async set(hash: string, data: CachedSessionProjection): Promise<boolean> {
    if (!this.isEnabled() || !sessionCacheGateOpen()) return false;
    const msUntilExpiry = new Date(data.absoluteExpiresAt).getTime() - Date.now();
    if (!Number.isFinite(msUntilExpiry) || msUntilExpiry <= 0) return false;
    const configured = this.entryTtlSeconds();
    if (configured === null) return false;
    const ttlSeconds = Math.min(configured, Math.floor(msUntilExpiry / 1000));
    if (ttlSeconds <= 0) return false;
    const projection: CachedSessionProjection = {
      sessionId: data.sessionId,
      userId: data.userId,
      organisationId: data.organisationId,
      applicationTarget: data.applicationTarget,
      absoluteExpiresAt: new Date(data.absoluteExpiresAt).toISOString(),
    };
    const entry = this.tokenEntryKey(hash);
    try {
      let tx = this.redis.client.multi().set(entry, JSON.stringify(projection), 'EX', ttlSeconds);
      for (const index of this.indexesOf(projection)) tx = tx.sadd(index, entry).expire(index, USER_SESSION_CACHE_INDEX_TTL_SECONDS);
      const results = await tx.exec();
      if (!results || results.some(([error]) => error)) {
        // Never leave an entry its indexes may not list: take it out again (a failure here is bounded by the entry TTL).
        await this.redis.client.del(entry).catch(() => undefined);
        this.warnThrottled('set', new Error('MULTI/EXEC did not complete'));
        return false;
      }
      return true;
    } catch (error) {
      // A MULTI that timed out on the client may still have applied the SET without its SADDs: take the entry out again too
      // (best effort; bounded by the entry TTL and refused by PostgreSQL either way).
      await this.redis.client.del(entry).catch(() => undefined);
      this.warnThrottled('set', error);
      return false;
    }
  }

  /**
   * L3 re-check: deletes ONE entry (and its index memberships) — called by the guard when PostgreSQL refused a session whose
   * identity came from, or was just written to, this cache. Runs whatever the flag says. Never throws; a failure is logged.
   */
  async invalidateEntry(hash: string, projection: Pick<CachedSessionProjection, 'sessionId' | 'userId' | 'organisationId'>): Promise<boolean> {
    const entry = this.tokenEntryKey(hash);
    try {
      let tx = this.redis.client.multi().del(entry);
      for (const index of this.indexesOf(projection)) tx = tx.srem(index, entry);
      const results = await tx.exec();
      if (!results || results.some(([error]) => error)) throw new Error('MULTI/EXEC did not complete');
      return true;
    } catch (error) {
      tripCacheDeleteBreaker('delete_failed'); // §7 (H47 Y3)
      this.logger.warn(`user session cache delete of a refused session's entry failed; ${STALE_WINDOW}: ${safeReason(error)}`);
      return false;
    }
  }

  /**
   * H13 / C2 (b): deletes every entry listed in the target's index set — one session (`sid`), every session of a user, or
   * every session of an organisation — in batches, removing exactly the deleted members from the set. H19 "deletes the
   * cache key, then re-checks": after each pass the index is read AGAIN, and an entry a concurrent fill added meanwhile is
   * deleted too (at most MAX_DELETE_PASSES passes; deleting more than needed is always safe, the next request refills from
   * PostgreSQL). A fill that lands after the last pass is caught by PostgreSQL itself: the guard writes the entry BEFORE its
   * liveness statement, so that statement (which runs after the revoke committed) refuses the session and the guard deletes
   * the entry. Runs whatever the flag says (an entry written by another replica, or before the flag was switched off, is
   * still deleted). Never throws: a failure is logged (warn) with the target kind and the reason only, and reported as
   * `ok: false`.
   *
   * L2: the same target's AUTH_CONTEXT entries are deleted here too (`invalidateAuthContextCache`, a no-op while that cache
   * is off), so every security-version bump and revoke that reaches this method also clears the auth-context cache after
   * its commit. Its failure makes this delete `ok: false` as well (H153: a sign-out whose delete failed says so).
   */
  async invalidate(target: UserSessionCacheTarget, reason: string): Promise<{ ok: boolean; deleted: number }> {
    // §7 PR B, F-1: the target's generation counter first, then the delete (no-op unless the session-snapshot cache is on).
    await bumpSessionSnapshotGenerations(target);
    const sessionResult = await this.invalidateSessionEntries(target, reason);
    const authContext = await invalidateAuthContextCache(target, reason);
    return { ok: sessionResult.ok && authContext.ok, deleted: sessionResult.deleted };
  }

  private async invalidateSessionEntries(target: UserSessionCacheTarget, reason: string): Promise<{ ok: boolean; deleted: number }> {
    const index = this.indexKey(target);
    let deleted = 0;
    try {
      for (let pass = 0; pass < MAX_DELETE_PASSES; pass++) {
        const members = await this.redis.client.smembers(index);
        if (members.length === 0) break;
        for (let i = 0; i < members.length; i += DELETE_BATCH) {
          const batch = members.slice(i, i + DELETE_BATCH);
          const results = await this.redis.client
            .multi()
            .del(...batch)
            .srem(index, ...batch)
            .exec();
          if (!results || results.some(([error]) => error)) throw new Error('MULTI/EXEC did not complete');
          deleted += Number(results[0]?.[1] ?? 0);
        }
      }
      return { ok: true, deleted };
    } catch (error) {
      tripCacheDeleteBreaker('delete_failed'); // §7 (H47 Y3)
      this.logger.warn(`user session cache delete failed (${target.kind}, after ${safeLabel(reason)}); ${STALE_WINDOW}: ${safeReason(error)}`);
      return { ok: false, deleted };
    }
  }

  /**
   * `UserSessionCacheInvalidator`: deletes the target's entries right after `manager`'s outermost commit — never before,
   * discarded by a rollback (nothing was revoked), detached from the caller. With no open transaction the change already
   * committed, so the delete starts at once. A task that can't be registered is logged, never silent.
   */
  afterCommit(manager: EntityManager, target: UserSessionCacheTarget, reason: string): void {
    const runner = manager.queryRunner;
    // §7 (H47 Y3): every delete is tracked, so the request that caused it (and a CLI command before it exits) waits for it.
    // H153: a delete that ends `ok: false` marks the request, so sign-out can show the failure.
    const failed = (result: { ok: boolean }) => !result.ok;
    if (!runner || runner.isReleased || !runner.isTransactionActive) {
      void trackPendingCacheDelete(this.invalidate(target, reason), failed);
      return;
    }
    const registered = this.afterCommitDeletes.defer(manager, async () => {
      await trackPendingCacheDelete(this.invalidate(target, reason), failed);
    });
    if (!registered) {
      markRequestCacheDeleteFailed();
      tripCacheDeleteBreaker('delete_not_scheduled');
      this.logger.warn(`user session cache delete could not be scheduled after commit (${target.kind}, after ${safeLabel(reason)}); ${STALE_WINDOW}`);
    }
  }

  private indexesOf(projection: Pick<CachedSessionProjection, 'sessionId' | 'userId' | 'organisationId'>): string[] {
    return [
      this.indexKey({ kind: 'session', sessionId: projection.sessionId }),
      this.indexKey({ kind: 'user', userId: projection.userId }),
      this.indexKey({ kind: 'organisation', organisationId: projection.organisationId }),
    ];
  }
}
