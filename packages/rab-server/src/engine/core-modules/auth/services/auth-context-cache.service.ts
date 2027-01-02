import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import type { AuthSecuritySnapshot } from '../../tenant/auth-context.interface';
import { EnvironmentService } from '../../environment/environment.service';
import type { SecurityVersionVector } from './security-version.service';
import { AuthCacheRedisClientProvider } from './auth-cache-redis-client.provider';
import { resolveAuthCacheMacKey } from '../../secret-encryption/keyring.util';
import { cacheDeleteBreakerOpen, tripCacheDeleteBreaker } from '../../session-snapshot-cache/cache-delete-breaker';
import {
  attachSessionCacheReconnectClear,
  ReconnectClearClient,
  sessionCacheEpoch,
  sessionCacheGateOpen,
} from '../../session-snapshot-cache/session-cache-reconnect-clear';
import {
  registerAuthContextCacheInvalidator,
  unregisterAuthContextCacheInvalidator,
  type AuthContextCacheInvalidator,
  type AuthContextCacheTarget,
} from './auth-context-cache-invalidation';

/**
 * P1E — the version-keyed Redis cache for `AuthSecuritySnapshotService.build()`'s own result.
 * PostgreSQL remains the sole authority; this is a read-through accelerator, gated behind
 * `AUTH_CONTEXT_CACHE_ENABLED` (default true since L2, owner 1 Jan 2027 15:50; review M-1 of #636 kept it off for A-1,
 * status-without-bump and the snapshot fill, all three closed below; `false` is the emergency off, and every call here is
 * then a no-op miss, see `isEnabled()`).
 *
 * THE CENTRAL DESIGN DECISION — the version vector is part of the cache KEY, never a field
 * compared after a GET:
 *
 *   key = crewflow:{env}:authctx:{org}:{sha256(sid)}:{workspaceId}:{sessionV}.{userV}.{roleV}.{membershipV}.{adminV}.{orgV}
 *
 * A security-relevant mutation (revoke, role-permission edit, membership suspend, platform-admin
 * grant/revoke, org config change — see P1D's `SecurityVersionVectors1786683000000`) bumps one of
 * those six numbers in the SAME transaction as the mutation. The OLD key is never explicitly
 * deleted and never needs to be — a request made after that mutation commits reads the CURRENT
 * version vector fresh (via `SecurityVersionService.readVector`, itself one cheap query, called
 * BEFORE any cache lookup) and therefore looks up a DIFFERENT key than the stale entry occupies.
 * The stale entry simply becomes unreachable; a bounded TTL reclaims it eventually, but nothing
 * about correctness depends on that TTL or on any explicit invalidation step firing. This is what
 * closes every race in the owner's own brief (§4.5) by construction rather than by careful
 * ordering of a delete-then-read:
 *   - Race A (revoke vs. cache-fill): the stale fill lands under the PRE-revoke version key; the
 *     next real request reads the POST-revoke version and looks up a different key — miss,
 *     rebuilt from Postgres. The stale entry is never read by anyone again.
 *   - Race B (permission change across replicas): identical reasoning — whichever version was
 *     current at read time is baked into the key that read used.
 *   - Race D (crash between commit and an explicit delete): there IS no explicit delete step to
 *     crash before — correctness never depends on one running.
 *   - Race E (a stale key reintroduced after the version moved): unreachable by any lookup that
 *     reads the version fresh first, which every real call site does.
 * Race C (Redis outage) is handled entirely by `AuthCacheRedisClientProvider`'s own bounded
 * timeouts plus this service's own try/catch: any failure here is just a miss, never an exception
 * that could fail the request.
 *
 * F-06 (Redis inside the trust boundary): every value carries an HMAC bound to the full cache key, so an entry written by anyone
 * who can write Redis but does not hold the MAC key — e.g. a forged `isPlatformAdmin: true` under the current version key —
 * fails verification and is treated as a plain miss (rebuilt from PostgreSQL), never trusted.
 *
 * Wave 2 lane A2 (key separation): the MAC key is its own purpose key — HKDF of the dedicated APP_AUTH_CACHE_HMAC_KEY when set,
 * otherwise HKDF of APP_SECRET with the `auth-cache-hmac` purpose label (keyring.util.ts `resolveAuthCacheMacKey`); it is never
 * a JWT or encryption key. Each entry records the key id (`k`). An entry under another key id (a rotation, or an entry from
 * before this change) is a quiet miss, so rotating the key costs one rebuild per session and nothing else.
 *
 * L2 (owner 1 Jan 15:50, "the Twenty way"; Twenty's core-entity-cache.service.ts `invalidate` after every write in
 * user.service.ts / user-workspace.service.ts, re-implemented): the version key is no longer the only guard. Every entry is
 * also listed in three index sets (its user, its organisation, its session; sorted sets scored by fill time, pruned of
 * members older than AUTH_CONTEXT_CACHE_INDEX_TTL_SECONDS on every add, so an organisation's set stays bounded by the fills
 * of the last 120 s however long the organisation stays busy) written in the SAME MULTI as the entry, and
 * `invalidate(target)` deletes a target's entries (then re-reads the index, up to MAX_DELETE_PASSES, for a concurrent fill).
 * Every user status, membership and role writer awaits that delete after its commit
 * (`clearAuthContextCacheAfterWrite`, auth-context-cache-invalidation.ts) and answers 503 AUTH_CONTEXT_CACHE_NOT_CLEARED
 * if it failed (like H153), also reported on an error log line and as a critical security audit event. Every security-version bump and revoke also reaches it after commit through
 * `UserSessionCacheService.invalidate`. The key also carries the user's status and the exact roles held
 * (`readVector`'s `userState` / `roleAssignmentFingerprint`), so a raw SQL write that bumps nothing is still a new key.
 * No hit is served while this process's cache-delete breaker is open (a delete failed or timed out in the last 60 s), and
 * an entry lives at most TTL_SECONDS (60 s, the same bound as the breaker), so a failed delete is bounded by both.
 *
 * Caches only the minimum needed to reconstruct `AuthSecuritySnapshot` — never a raw cookie,
 * refresh token, password hash, provider token, MFA secret or any payroll/identity field outside
 * this snapshot's own already-narrow shape.
 */
export interface CachedSnapshotData {
  accountStatus: AuthSecuritySnapshot['accountStatus'];
  mustResetPassword: boolean;
  roles: string[];
  isPlatformAdmin: boolean;
  maintenanceModeEnabled: boolean;
  organisationSuspended: boolean;
  effectivePermissions: string[];
}

/**
 * L2 (owner question 3, built as recommended; changeable before merge): 900 s -> 60 s, so a delete that failed is bounded
 * by the same 60 s as CACHE_DELETE_BREAKER_MS. Correctness still never depends on it (the version key and the deletes).
 */
export const AUTH_CONTEXT_CACHE_TTL_SECONDS = 60;
/**
 * Index-set TTL: refreshed on every fill, always longer than any entry it lists (like USER_SESSION_CACHE_INDEX_TTL_SECONDS).
 * Security review of #643 (L): also the prune horizon. Each add removes members filled more than this long ago (their entry
 * expired after 60 s); twice the entry TTL, so up to 60 s of clock skew between replicas never drops a live entry's member.
 */
export const AUTH_CONTEXT_CACHE_INDEX_TTL_SECONDS = 120;
/** Delete, then re-read the index and delete what a concurrent fill added meanwhile, at most this many passes (H19). */
const MAX_DELETE_PASSES = 3;
const DELETE_BATCH = 500;

/** Who an entry belongs to: the index sets it is listed in. All server-side values from the verified session. */
export interface AuthContextCacheOwners {
  userId: string;
  organisationId: string;
  sessionId: string;
}

/** Removes anything key-like from a Redis error message before it is logged. */
function safeReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/crewflow:[^\s'"]*/g, '<key>').slice(0, 200);
}

function safeLabel(reason: string): string {
  return /^[a-z0-9_:-]{1,64}$/i.test(reason) ? reason : 'a security change';
}

@Injectable()
export class AuthContextCacheService implements AuthContextCacheInvalidator, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AuthContextCacheService.name);

  private readonly macKey: Buffer;
  private readonly macKeyId: string;

  constructor(
    private readonly env: EnvironmentService,
    private readonly redis: AuthCacheRedisClientProvider,
  ) {
    const resolved = resolveAuthCacheMacKey(String(this.env.get('APP_SECRET')), this.env.get('APP_AUTH_CACHE_HMAC_KEY'));
    this.macKey = resolved.key;
    this.macKeyId = resolved.keyId;
  }

  private detachReconnectGate: (() => void) | null = null;

  onModuleInit(): void {
    registerAuthContextCacheInvalidator(this);
    // Review of #643 (Low 3): `get` and `set` honour the H153 reconnect gate
    // (session-cache-reconnect-clear.ts), which UserSessionCacheService attaches to this same Redis client
    // (AuthCacheRedisClientProvider) whenever the session cache is on. With the session cache emergency-off and this cache
    // on, nothing else would attach it, so this service does (one attach per process; the clear itself stays fixed to the
    // usersession prefix, and the gate makes every AUTH_CONTEXT read after a lost connection wait for it).
    if (this.isEnabled() && this.env.get('USER_SESSION_CACHE_ENABLED') === false) {
      this.detachReconnectGate = attachSessionCacheReconnectClear(this.redis.client as unknown as ReconnectClearClient, {
        envName: String(this.env.get('NODE_ENV')),
        bullmqPrefix: this.env.get('BULLMQ_PREFIX') as string | undefined,
        logger: this.logger,
      });
    }
  }

  onModuleDestroy(): void {
    unregisterAuthContextCacheInvalidator(this);
    this.detachReconnectGate?.();
    this.detachReconnectGate = null;
  }

  private mac(key: string, payload: string): string {
    return createHmac('sha256', this.macKey).update(key).update('\n').update(payload).digest('hex');
  }

  isEnabled(): boolean {
    return this.env.get('AUTH_CONTEXT_CACHE_ENABLED');
  }

  /**
   * Review of #643 (Low 3): the key ends with the H153 reconnect generation (`sessionCacheEpoch()`, which moves every time
   * this process loses its Redis connection). An entry written before an outage (including one whose delete failed during
   * it) is therefore never read by this process after the reconnect: every later request computes the new generation. The
   * caller captures the generation BEFORE `readVector` and passes the same value to `get` / `set`, which refuse when it has
   * moved since (a fill that straddled a disconnect never stores). The scoped clear itself stays usersession-only.
   */
  buildKey(params: {
    sid: string;
    organisationId: string;
    workspaceId: string | null;
    versions: SecurityVersionVector;
    reconnectEpoch?: number;
  }): string {
    const env = this.env.get('NODE_ENV');
    const sidHash = createHash('sha256').update(params.sid).digest('hex');
    const v = params.versions;
    const versionPart = [
      v.sessionVersion ?? 'x',
      v.userVersion ?? 'x',
      v.rolePermissionVersion,
      v.workspaceMembershipVersion ?? 'x',
      v.platformAdminVersion,
      v.organisationVersion ?? 'x',
      // SC-03: overrides have no version column; their content fingerprint makes any override change a new key.
      v.permissionOverrideFingerprint,
      // §76a: which catalogue keys are role-wide has no version either; its content fingerprint makes any change a new key.
      v.roleWideCatalogueFingerprint,
      // L2: the user row's status / must-reset / deleted state, and the exact roles held (A-1). 'x' = not read.
      v.userState ?? 'x',
      v.roleAssignmentFingerprint ?? 'x',
    ].join('.');
    const generation = params.reconnectEpoch ?? sessionCacheEpoch();
    return `crewflow:${env}:authctx:${params.organisationId}:${sidHash}:${params.workspaceId ?? 'none'}:${versionPart}:g${generation}`;
  }

  /** Redis key of a user's / organisation's / session's index set (the session id is hashed, as in the entry key). */
  indexKey(target: AuthContextCacheTarget): string {
    const base = `crewflow:${this.env.get('NODE_ENV')}:authctx:idx`;
    switch (target.kind) {
      case 'user':
        return `${base}:user:${target.userId}`;
      case 'organisation':
        return `${base}:org:${target.organisationId}`;
      case 'session':
        return `${base}:sid:${createHash('sha256').update(target.sessionId).digest('hex')}`;
    }
  }

  private indexesOf(owners: AuthContextCacheOwners): string[] {
    return [
      this.indexKey({ kind: 'user', userId: owners.userId }),
      this.indexKey({ kind: 'organisation', organisationId: owners.organisationId }),
      this.indexKey({ kind: 'session', sessionId: owners.sessionId }),
    ];
  }

  /**
   * Never throws — any Redis failure (timeout, disconnect, malformed payload) is treated as a plain miss. Also a miss while
   * this process's cache-delete breaker is open (L2: a delete failed or timed out in the last 60 s, so an entry that should
   * be gone may still be in Redis; every request reads PostgreSQL until every such entry has expired), and while the H153
   * reconnect gate is closed (owner Q2: after a lost Redis connection, PostgreSQL serves until the scoped clear finished).
   */
  async get(key: string, reconnectEpoch?: number): Promise<CachedSnapshotData | null> {
    if (!this.isEnabled() || cacheDeleteBreakerOpen() || !sessionCacheGateOpen()) return null;
    if (reconnectEpoch !== undefined && reconnectEpoch !== sessionCacheEpoch()) return null; // Low 3: a reconnect since the key was built
    try {
      const raw = await this.redis.client.get(key);
      if (!raw) return null;
      const envelope = JSON.parse(raw) as { d?: string; m?: string; k?: string };
      if (typeof envelope.d !== 'string' || typeof envelope.m !== 'string') return null;
      // Written under another MAC key (rotation, or an entry from before key separation): a plain miss, not an integrity alarm.
      if (envelope.k !== this.macKeyId) return null;
      const expected = Buffer.from(this.mac(key, envelope.d), 'hex');
      const presented = Buffer.from(envelope.m, 'hex');
      if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
        this.logger.warn('auth context cache entry failed integrity verification — ignored (rebuilt from PostgreSQL)');
        return null;
      }
      return JSON.parse(envelope.d) as CachedSnapshotData;
    } catch (error) {
      this.logger.debug(`auth context cache GET failed, treating as miss: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * Best-effort — never throws, never delays the response the data is already being returned for. L2: the entry and its
   * three index memberships are written in ONE MULTI/EXEC, so an entry is never in Redis without the indexes a delete reads;
   * if the MULTI did not complete the entry is taken out again (best effort; bounded by the 60 s TTL and the version key).
   */
  async set(key: string, data: CachedSnapshotData, owners: AuthContextCacheOwners, reconnectEpoch?: number): Promise<void> {
    if (!this.isEnabled() || cacheDeleteBreakerOpen() || !sessionCacheGateOpen()) return;
    if (reconnectEpoch !== undefined && reconnectEpoch !== sessionCacheEpoch()) return; // Low 3: the fill straddled a reconnect
    try {
      const payload = JSON.stringify(data);
      let tx = this.redis.client.multi().set(key, JSON.stringify({ d: payload, m: this.mac(key, payload), k: this.macKeyId }), 'EX', AUTH_CONTEXT_CACHE_TTL_SECONDS);
      const now = Date.now();
      const horizon = now - AUTH_CONTEXT_CACHE_INDEX_TTL_SECONDS * 1000;
      for (const index of this.indexesOf(owners)) {
        tx = tx.zadd(index, now, key).zremrangebyscore(index, '-inf', `(${horizon}`).expire(index, AUTH_CONTEXT_CACHE_INDEX_TTL_SECONDS);
      }
      const results = await tx.exec();
      if (!results || results.some(([error]) => error)) throw new Error('MULTI/EXEC did not complete');
    } catch (error) {
      await Promise.resolve(this.redis.client.del(key)).catch(() => undefined);
      this.logger.debug(`auth context cache SET failed, continuing without caching: ${safeReason(error)}`);
    }
  }

  /**
   * L2: deletes every entry listed in the target's index set (a user's, an organisation's or a session's), in batches,
   * removing exactly the deleted members from the set, then reads the index again for a fill that landed meanwhile (at most
   * MAX_DELETE_PASSES). Nothing to do while the cache is off (no entry is ever served then, and an entry from before the
   * switch is gone within the 60 s TTL). Never throws: a failure trips the breaker (no hit from this process for 60 s), is
   * logged with the target kind and reason only, and comes back as `ok: false` for the caller to surface (H153).
   */
  async invalidate(target: AuthContextCacheTarget, reason: string): Promise<{ ok: boolean; deleted: number }> {
    if (!this.isEnabled()) return { ok: true, deleted: 0 };
    const index = this.indexKey(target);
    let deleted = 0;
    try {
      for (let pass = 0; pass < MAX_DELETE_PASSES; pass++) {
        const members = await this.redis.client.zrange(index, 0, -1);
        if (members.length === 0) break;
        for (let i = 0; i < members.length; i += DELETE_BATCH) {
          const batch = members.slice(i, i + DELETE_BATCH);
          const results = await this.redis.client
            .multi()
            .del(...batch)
            .zrem(index, ...batch)
            .exec();
          if (!results || results.some(([error]) => error)) throw new Error('MULTI/EXEC did not complete');
          deleted += Number(results[0]?.[1] ?? 0);
        }
      }
      return { ok: true, deleted };
    } catch (error) {
      tripCacheDeleteBreaker('authctx_delete_failed');
      this.logger.warn(
        `auth context cache delete failed (${target.kind}, after ${safeLabel(reason)}); no cache hit from this process for 60 s and every entry expires within ${AUTH_CONTEXT_CACHE_TTL_SECONDS} s: ${safeReason(error)}`,
      );
      return { ok: false, deleted };
    }
  }
}
