import { createHmac, timingSafeEqual } from 'node:crypto';

import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { UserStatusType } from '@rab/shared';

import { EnvironmentService } from '../environment/environment.service';
import { resolveAuthCacheMacKey, resolveUserSessionCacheKey } from '../secret-encryption/keyring.util';
import { AuthCacheRedisClientProvider } from '../auth/services/auth-cache-redis-client.provider';
import type { SessionDeadlines } from '../auth/services/auth-security-snapshot.service';
import { SessionValidityService } from '../auth/services/session-validity.service';
import {
  USER_SESSION_CACHE_INDEX_TTL_SECONDS,
  USER_SESSION_CACHE_MAX_TTL_SECONDS,
  UserSessionCacheService,
} from '../auth/services/user-session-cache.service';
import type { UserSessionCacheTarget } from '../auth/services/user-session-cache-invalidation';
import type { AuthSecuritySnapshot } from '../tenant/auth-context.interface';
import { TenantContextService } from '../tenant/tenant-context.service';
import { cacheDeleteBreakerOpen, tripCacheDeleteBreaker } from './cache-delete-breaker';
import { sessionCacheEpoch, sessionCacheGateOpen } from './session-cache-reconnect-clear';
import { registerSessionSnapshotGenerationBumper, unregisterSessionSnapshotGenerationBumper } from './session-snapshot-generations';

/**
 * Recruit prompt §7 PR B: the session-snapshot cache ("v2"), owner H47 (SESSIONS-LIKE-TWENTY Y1–Y11) plus the F-1 generation
 * fence. Flag `USER_SESSION_SNAPSHOT_CACHE_ENABLED`, default false; boot refuses it without `USER_SESSION_CACHE_ENABLED`.
 *
 * WHAT: one entry per session holding the whole input of the sign-in check (`JwtAuthGuard`): the session's identity, its
 * deadlines, and the security snapshot exactly as `AuthSecuritySnapshotService` built it from PostgreSQL. A hit answers the
 * sign-in check with 0 PostgreSQL statements, like Twenty's cached user/workspace/membership. It never answers anything
 * else: the business transaction, RLS, and layer 2 (`PermissionsService.assertPermissionTx`, which reads PostgreSQL inside
 * the business transaction) are unchanged on a hit.
 * NEVER stored: a token, a cookie, a cookie hash, a password or MFA secret, an email, a name, an IP, a user agent, any
 * business data. Ids are UUIDs; roles and permissions are catalogue keys.
 *
 * KEYS (never from the client): `crewflow:<env>:usersession:v2:<kind>:<HMAC-SHA256(K, kind "\n" value)>`, K = the C1 key
 * (`resolveUserSessionCacheKey`, H12). `tok` = cookie hash; `bsid` = the verified Bearer JWT's session id (a cookie entry
 * is never read for a Bearer request, nor the reverse: different kinds, and `cred` inside the MACed value). `sgen` / `ugen`
 * / `ogen` = the F-1 generation counters. Each entry is added to C1's existing `sid` / `user` / `org` index sets, so every
 * revoke hook that deletes C1 entries deletes these too.
 *
 * INTEGRITY (Y7): the stored value is `{d, m}`, `m = HMAC(macKey, "session-snapshot-v2\n" + keyName + "\n" + d)`,
 * macKey = the auth-cache MAC key (`resolveAuthCacheMacKey`). A value moved to another key, edited (`isPlatformAdmin`
 * flipped, roles added) or written without the key is a miss → PostgreSQL decides.
 *
 * TTL (Y9): `min(60 s, USER_SESSION_CACHE_TTL_SECONDS, idle_expires_at − now(), absolute_expires_at − now())`, every term
 * from PostgreSQL's own clock (S6-1). A missing deadline → not cached. A read whose own clock is past either deadline is a
 * miss as well (stricter only).
 *
 * FILL (miss): generations read (MGET) BEFORE the PostgreSQL snapshot → snapshot → Lua: store only if the generations are
 * unchanged → the re-check (S6-2, `assertActiveReadOnly` in a fresh tenant-bound transaction). Refused → the entry is
 * deleted and the request gets 401; a re-check error → deleted, 503. Never an allow.
 *
 * HIT (review-541 L1(c), the cross-process signal): the entry carries the three generations it was stored under, and a
 * read MGETs the current ones; any difference is a miss. Every invalidation INCRs a generation BEFORE its delete, in
 * whichever process runs it (API, CLI command, worker), so a delete that fails after its INCR landed can no longer leave
 * an entry another process serves: the INCR alone retires it. Only when the INCR itself fails does the per-process breaker
 * remain the signal. That breaker is per process: a CLI command or the worker whose INCR and DEL both fail trips only its own
 * breaker and still exits 0, so rab-api may serve the old snapshot until the entry's TTL (at most 60 s) runs out. This is a
 * listed residual (THREAT-MODEL); the operator step is `cache:flush usersession`.
 *
 * FAIL CLOSED ON ACCESS, OPEN ON SPEED: any Redis error, timeout, malformed or un-MACed value is a miss (full PostgreSQL
 * path). While the delete breaker is open (a delete failed in this process) nothing is read or stored.
 */
export interface SessionSnapshotEntry {
  v: 2;
  cred: 'cookie' | 'bearer';
  sessionId: string;
  userId: string;
  organisationId: string;
  workspaceId: string | null;
  applicationTarget: string;
  idleExpiresAtMs: number;
  absoluteExpiresAtMs: number;
  accountStatus: UserStatusType;
  mustResetPassword: boolean;
  roles: string[];
  isPlatformAdmin: boolean;
  maintenanceModeEnabled: boolean;
  organisationSuspended: boolean;
  effectivePermissions: string[];
  /** The session / user / organisation generations the fill read, still current when it was stored (F-1). */
  gens: [string, string, string];
}

export type SnapshotCredential = { kind: 'cookie'; hash: string } | { kind: 'bearer'; sessionId: string };

export interface SessionSnapshotHit {
  sessionId: string;
  userId: string;
  organisationId: string;
  applicationTarget: string;
  absoluteExpiresAt: string;
  security: AuthSecuritySnapshot;
}

/** The generations a fill read before its PostgreSQL snapshot. */
export interface FillTicket {
  sessionId: string;
  userId: string;
  organisationId: string;
  generations: [string, string, string];
  readAtMs: number;
  /** H153: the reconnect gate's epoch when the generations were read; a fill after a lost connection stores nothing. */
  epoch: number;
}

export type FillOutcome = 'stored' | 'fenced' | 'skipped' | 'uncertain';

/** Generation counters outlive any fill by far (a fill takes well under a second; `FILL_MAX_AGE_MS` bounds it). */
export const SESSION_SNAPSHOT_GENERATION_TTL_SECONDS = 86_400;
/** A fill whose generations were read longer ago than this stores nothing (belt and braces for the fence). */
export const FILL_MAX_AGE_MS = 5_000;

const KEY_VERSION = 'v2';
const MAC_LABEL = 'session-snapshot-v2';
const WARN_INTERVAL_MS = 30_000;
type KeyKind = 'tok' | 'bsid' | 'sgen' | 'ugen' | 'ogen';

/**
 * KEYS[1] entry, KEYS[2..4] session/user/organisation generation, KEYS[5..7] C1 session/user/organisation index set.
 * ARGV[1] value, ARGV[2] TTL seconds, ARGV[3..5] the generations the fill read ('' = none), ARGV[6] index TTL seconds.
 * Stores only if every generation is unchanged; then the entry and its three index memberships, atomically.
 */
export const FENCED_STORE_SCRIPT = `for i = 1, 3 do
  local g = redis.call('GET', KEYS[1 + i])
  if (g or '') ~= ARGV[2 + i] then return 0 end
end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
for i = 5, 7 do
  redis.call('SADD', KEYS[i], KEYS[1])
  redis.call('EXPIRE', KEYS[i], ARGV[6])
end
return 1`;

function safeReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/crewflow:[^\s'"]*/g, '<key>').slice(0, 200);
}

const isString = (v: unknown): v is string => typeof v === 'string';
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function isEntry(value: unknown): value is SessionSnapshotEntry {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v.v === 2 &&
    (v.cred === 'cookie' || v.cred === 'bearer') &&
    isString(v.sessionId) &&
    isString(v.userId) &&
    isString(v.organisationId) &&
    (v.workspaceId === null || isString(v.workspaceId)) &&
    isString(v.applicationTarget) &&
    isFiniteNumber(v.idleExpiresAtMs) &&
    isFiniteNumber(v.absoluteExpiresAtMs) &&
    isString(v.accountStatus) &&
    isBool(v.mustResetPassword) &&
    Array.isArray(v.roles) &&
    v.roles.every(isString) &&
    isBool(v.isPlatformAdmin) &&
    isBool(v.maintenanceModeEnabled) &&
    isBool(v.organisationSuspended) &&
    Array.isArray(v.effectivePermissions) &&
    v.effectivePermissions.every(isString) &&
    Array.isArray(v.gens) &&
    v.gens.length === 3 &&
    v.gens.every(isString)
  );
}

@Injectable()
export class SessionSnapshotCacheService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SessionSnapshotCacheService.name);
  private readonly keyNameKey: Buffer;
  private readonly macKey: Buffer;
  private lastWarnAt = 0;
  private readonly bumper = { bumpGeneration: (target: UserSessionCacheTarget) => this.bumpGeneration(target) };

  constructor(
    private readonly env: EnvironmentService,
    private readonly redis: AuthCacheRedisClientProvider,
    private readonly userSessionCache: UserSessionCacheService,
    private readonly tenantContext: TenantContextService,
    private readonly sessionValidity: SessionValidityService,
  ) {
    const appSecret = String(this.env.get('APP_SECRET'));
    const dedicated = this.env.get('APP_AUTH_CACHE_HMAC_KEY');
    this.keyNameKey = resolveUserSessionCacheKey(appSecret, dedicated);
    this.macKey = resolveAuthCacheMacKey(appSecret, dedicated).key;
  }

  onModuleInit(): void {
    if (this.isEnabled()) registerSessionSnapshotGenerationBumper(this.bumper);
  }

  onModuleDestroy(): void {
    unregisterSessionSnapshotGenerationBumper(this.bumper);
  }

  /** The flag (and C1, which boot already requires with it). */
  isEnabled(): boolean {
    return this.env.get('USER_SESSION_SNAPSHOT_CACHE_ENABLED') === true && this.env.get('USER_SESSION_CACHE_ENABLED') === true;
  }

  /** Enabled and the delete breaker closed: only then is anything read or stored. */
  isActive(now: number = Date.now()): boolean {
    return this.isEnabled() && !cacheDeleteBreakerOpen(now) && sessionCacheGateOpen();
  }

  private keyName(kind: KeyKind, value: string): string {
    const digest = createHmac('sha256', this.keyNameKey).update(kind).update('\n').update(value).digest('hex');
    return `crewflow:${this.env.get('NODE_ENV')}:usersession:${KEY_VERSION}:${kind}:${digest}`;
  }

  entryKey(credential: SnapshotCredential): string {
    return credential.kind === 'cookie' ? this.keyName('tok', credential.hash) : this.keyName('bsid', credential.sessionId);
  }

  generationKeys(ids: { sessionId: string; userId: string; organisationId: string }): [string, string, string] {
    return [this.keyName('sgen', ids.sessionId), this.keyName('ugen', ids.userId), this.keyName('ogen', ids.organisationId)];
  }

  private indexKeys(ids: { sessionId: string; userId: string; organisationId: string }): [string, string, string] {
    return [
      this.userSessionCache.indexKey({ kind: 'session', sessionId: ids.sessionId }),
      this.userSessionCache.indexKey({ kind: 'user', userId: ids.userId }),
      this.userSessionCache.indexKey({ kind: 'organisation', organisationId: ids.organisationId }),
    ];
  }

  private mac(keyName: string, data: string): Buffer {
    return createHmac('sha256', this.macKey).update(MAC_LABEL).update('\n').update(keyName).update('\n').update(data).digest();
  }

  private warnThrottled(what: string, error: unknown): void {
    const now = Date.now();
    if (now - this.lastWarnAt < WARN_INTERVAL_MS) return;
    this.lastWarnAt = now;
    this.logger.warn(`session snapshot cache ${what}; the request continues on the full PostgreSQL path: ${safeReason(error)}`);
  }

  /** The stored value for an entry (exposed for tests: a planted value must carry a MAC only this key can make). */
  sealForKey(keyName: string, entry: SessionSnapshotEntry): string {
    const d = JSON.stringify(entry);
    return JSON.stringify({ d, m: this.mac(keyName, d).toString('hex') });
  }

  private unseal(keyName: string, raw: string): SessionSnapshotEntry | null {
    let outer: unknown;
    try {
      outer = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!outer || typeof outer !== 'object') return null;
    const { d, m } = outer as { d?: unknown; m?: unknown };
    if (!isString(d) || !isString(m) || !/^[0-9a-f]{64}$/.test(m)) return null;
    const presented = Buffer.from(m, 'hex');
    const expected = this.mac(keyName, d);
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return null;
    let entry: unknown;
    try {
      entry = JSON.parse(d);
    } catch {
      return null;
    }
    return isEntry(entry) ? entry : null;
  }

  /**
   * A hit, or null (a miss) for: inactive, Redis error, no value, a bad MAC, a malformed entry, the other credential kind,
   * a deadline already past on this clock, (Bearer) an entry whose identity differs from the verified token's, or a
   * session / user / organisation generation that moved since the entry was stored (or cannot be read).
   */
  async get(
    credential: SnapshotCredential,
    expect?: { sessionId: string; userId: string; organisationId: string; applicationTarget: string | undefined },
  ): Promise<SessionSnapshotHit | null> {
    if (!this.isActive()) return null;
    const startEpoch = sessionCacheEpoch();
    const keyName = this.entryKey(credential);
    let raw: string | null;
    try {
      raw = await this.redis.client.get(keyName);
    } catch (error) {
      this.warnThrottled('GET failed', error);
      return null;
    }
    if (!raw) return null;
    const entry = this.unseal(keyName, raw);
    if (!entry) {
      this.warnThrottled('ignored a value that is not a valid, sealed entry', new Error('integrity check failed'));
      return null;
    }
    if (entry.cred !== credential.kind) return null;
    if (credential.kind === 'bearer' && entry.sessionId !== credential.sessionId) return null;
    if (
      expect &&
      (entry.sessionId !== expect.sessionId ||
        entry.userId !== expect.userId ||
        entry.organisationId !== expect.organisationId ||
        entry.applicationTarget !== expect.applicationTarget)
    ) {
      return null;
    }
    const now = Date.now();
    if (now >= entry.idleExpiresAtMs || now >= entry.absoluteExpiresAtMs) return null;
    // L1(c): an invalidation anywhere (another process whose delete failed included) has moved a generation.
    let current: Array<string | null>;
    try {
      current = await this.redis.client.mget(...this.generationKeys(entry));
    } catch (error) {
      this.warnThrottled('generation MGET failed', error);
      return null;
    }
    if (!Array.isArray(current) || current.length !== 3 || current.some((g, i) => (g ?? '') !== entry.gens[i])) return null;
    // Between the read and here a delete may have failed, or the connection may have been lost (H153): re-check before serving.
    if (cacheDeleteBreakerOpen(now) || !sessionCacheGateOpen() || sessionCacheEpoch() !== startEpoch) return null;
    return {
      sessionId: entry.sessionId,
      userId: entry.userId,
      organisationId: entry.organisationId,
      applicationTarget: entry.applicationTarget,
      absoluteExpiresAt: new Date(entry.absoluteExpiresAtMs).toISOString(),
      security: {
        userId: entry.userId,
        organisationId: entry.organisationId,
        workspaceId: entry.workspaceId,
        accountStatus: entry.accountStatus,
        mustResetPassword: entry.mustResetPassword,
        roles: [...entry.roles],
        isPlatformAdmin: entry.isPlatformAdmin,
        maintenanceModeEnabled: entry.maintenanceModeEnabled,
        organisationSuspended: entry.organisationSuspended,
        effectivePermissions: new Set(entry.effectivePermissions),
      },
    };
  }

  /** F-1: the three generations, read BEFORE the fill's PostgreSQL snapshot. Null (no fill) when inactive or on any error. */
  async readGenerations(ids: { sessionId: string; userId: string; organisationId: string }): Promise<FillTicket | null> {
    if (!this.isActive()) return null;
    try {
      const values = await this.redis.client.mget(...this.generationKeys(ids));
      if (!Array.isArray(values) || values.length !== 3) return null;
      return {
        sessionId: ids.sessionId,
        userId: ids.userId,
        organisationId: ids.organisationId,
        generations: [values[0] ?? '', values[1] ?? '', values[2] ?? ''],
        readAtMs: Date.now(),
        epoch: sessionCacheEpoch(),
      };
    } catch (error) {
      this.warnThrottled('MGET failed', error);
      return null;
    }
  }

  /** Y9: whole seconds, from PostgreSQL time only; null = do not cache. */
  ttlSeconds(deadlines: SessionDeadlines): number | null {
    const configured = this.userSessionCache.entryTtlSeconds();
    if (configured === null) return null;
    const capMs = Math.min(USER_SESSION_CACHE_MAX_TTL_SECONDS, configured) * 1000;
    const leftMs = Math.min(capMs, deadlines.idleExpiresAtMs - deadlines.dbNowMs, deadlines.absoluteExpiresAtMs - deadlines.dbNowMs);
    const seconds = Math.floor(leftMs / 1000);
    return Number.isFinite(seconds) && seconds >= 1 ? seconds : null;
  }

  /**
   * Stores the entry only if no invalidation of its session, user or organisation ran since `ticket` was read (F-1).
   * 'stored' / 'uncertain' (an error: the script may have run) mean the caller must run the re-check; 'fenced' / 'skipped'
   * mean nothing was stored. Never throws.
   */
  async fill(
    ticket: FillTicket,
    credential: SnapshotCredential,
    data: { applicationTarget: string; security: AuthSecuritySnapshot },
    deadlines: SessionDeadlines,
  ): Promise<FillOutcome> {
    if (!this.isActive()) return 'skipped';
    const { security } = data;
    if (security.userId !== ticket.userId || security.organisationId !== ticket.organisationId) return 'skipped';
    if (Date.now() - ticket.readAtMs > FILL_MAX_AGE_MS) return 'skipped';
    // H153: the connection was lost (and the namespace cleared, or about to be) since this fill read its generations.
    if (ticket.epoch !== sessionCacheEpoch()) return 'skipped';
    const ttl = this.ttlSeconds(deadlines);
    if (ttl === null) return 'skipped';
    const entry: SessionSnapshotEntry = {
      v: 2,
      cred: credential.kind,
      sessionId: ticket.sessionId,
      userId: security.userId,
      organisationId: security.organisationId,
      workspaceId: security.workspaceId,
      applicationTarget: data.applicationTarget,
      idleExpiresAtMs: deadlines.idleExpiresAtMs,
      absoluteExpiresAtMs: deadlines.absoluteExpiresAtMs,
      accountStatus: security.accountStatus,
      mustResetPassword: security.mustResetPassword,
      roles: [...security.roles],
      isPlatformAdmin: security.isPlatformAdmin,
      maintenanceModeEnabled: security.maintenanceModeEnabled,
      organisationSuspended: security.organisationSuspended,
      effectivePermissions: [...security.effectivePermissions].sort(),
      gens: [...ticket.generations],
    };
    const keyName = this.entryKey(credential);
    const keys = [keyName, ...this.generationKeys(ticket), ...this.indexKeys(ticket)];
    const args = [this.sealForKey(keyName, entry), String(ttl), ...ticket.generations, String(USER_SESSION_CACHE_INDEX_TTL_SECONDS)];
    try {
      const result = await this.redis.client.eval(FENCED_STORE_SCRIPT, keys.length, ...keys, ...args);
      return Number(result) === 1 ? 'stored' : 'fenced';
    } catch (error) {
      this.warnThrottled('fenced SET failed', error);
      await this.drop(credential, ticket);
      return 'uncertain';
    }
  }

  /**
   * Deletes one entry and its index memberships. Runs whatever the flag says. Never throws; true when it completed.
   * A failed or incomplete delete trips this process's breaker (review-552 L-2, the same rule as C1's `invalidateEntry`):
   * the entry PostgreSQL just refused may still be in Redis, so this process serves no hit until it has expired.
   */
  async drop(credential: SnapshotCredential, ids: { sessionId: string; userId: string; organisationId: string }): Promise<boolean> {
    const keyName = this.entryKey(credential);
    try {
      let tx = this.redis.client.multi().del(keyName);
      for (const index of this.indexKeys(ids)) tx = tx.srem(index, keyName);
      const results = await tx.exec();
      if (results && !results.some(([error]) => error)) return true;
      tripCacheDeleteBreaker('snapshot_drop_failed');
      return false;
    } catch (error) {
      this.warnThrottled('DEL failed', error);
      tripCacheDeleteBreaker('snapshot_drop_failed');
      return false;
    }
  }

  /**
   * S6-2 (owner H47 Y6 option a; text unchanged): after a fill, re-read liveness in a NEW READ COMMITTED transaction bound to
   * the session's own tenant (`runInTenantContext`; `workspaceId: null`, so search_path is `core` and `rab.workspace_id` is
   * '' — owner H106 option (a), 27 Dec 22:40). Throws what `assertActiveReadOnly` throws (401) or any database error.
   */
  async recheckAfterFill(ids: { sessionId: string; userId: string; organisationId: string }): Promise<void> {
    await this.tenantContext.runInTenantContext({ organisationId: ids.organisationId, workspaceId: null, userId: ids.userId, role: '' }, (manager) =>
      this.sessionValidity.assertActiveReadOnly(manager, { sid: ids.sessionId, userId: ids.userId, organisationId: ids.organisationId }),
    );
  }

  /** F-1: INCR (and refresh the TTL of) the target's generation. Throws on any error (the caller trips the breaker). */
  async bumpGeneration(target: UserSessionCacheTarget): Promise<void> {
    const key =
      target.kind === 'session'
        ? this.keyName('sgen', target.sessionId)
        : target.kind === 'user'
          ? this.keyName('ugen', target.userId)
          : this.keyName('ogen', target.organisationId);
    const results = await this.redis.client.multi().incr(key).expire(key, SESSION_SNAPSHOT_GENERATION_TTL_SECONDS).exec();
    if (!results || results.some(([error]) => error)) throw new Error('MULTI/EXEC did not complete');
  }
}
