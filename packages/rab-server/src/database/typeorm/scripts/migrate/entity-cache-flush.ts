/**
 * Phase B (P7) / Step 6 `cache:flush <namespace>`: clears ONE allow-listed cache namespace and touches nothing else in Redis.
 * Never FLUSHALL / FLUSHDB (tools/check-no-redis-flushall.cjs refuses both anywhere outside tests).
 *
 * The namespaces (every key already carries the environment, `crewflow:{env}:...`):
 *   entitycache  (alias engine:core-entity)   crewflow:{env}:entitycache:{kind}:{id}:epoch | :v{epoch}   epoch bump, deletes nothing
 *   usersession  (alias engine:auth-session)  crewflow:{env}:usersession:v1:{tok|sid|user|org}:{hmac}       SCAN + UNLINK
 *   authctx      (alias engine:auth-context)  crewflow:{env}:authctx:...                                    SCAN + UNLINK
 *   metadata     (alias engine:metadata)      crewflow:{env}:metadata:v1:...                                SCAN + UNLINK
 *
 * entitycache: the core entity cache (engine/core-modules/entity-cache/core-entity-cache.service.ts) keys every entry by a
 * per-entity epoch; its own invalidate() is exactly one INCR of the epoch key. This flush does that same INCR for every
 * {kind}:{id} that has an epoch key or a data key (a data key with no epoch key is epoch 0, so its INCR creates the counter
 * at 1), found by SCAN over the one allow-listed prefix. It deletes nothing and never reads a value: an old data key just
 * becomes unreachable and expires on its TTL, the race-free mechanism the service relies on (a reader that fills under the
 * old epoch after the bump writes to a key nobody reads). In-process L1 copies expire within METADATA_L1_CACHE_TTL_MS (<= 5 s).
 *
 * usersession / authctx / metadata: pure caches (an identity mapping, a signed version-checked snapshot, a MAC'd metadata
 * snapshot). Every reader treats a missing key as a miss and reads PostgreSQL; deleting one can only cost a database read,
 * never grant access. Deleted by SCAN MATCH over the namespace's exact prefix, in batches of UNLINK (non-blocking delete).
 *
 * ALLOW-LIST ONLY: the namespace argument must be one of the names above (exact string). The SCAN pattern is built from
 * constants and the validated NODE_ENV, never from the argument, so "*", "bull", "usersession*" or "a:b" are refused, not
 * matched. Never touched: rate limiters (login-rate, invite-rate, clock limiters, throttler), mfa-challenge, step-up, ai:*,
 * rt:*, cache-invalidation, worker state (rab:*), BullMQ (`bull:*` and the scan prefix, `crewflow:{env}:bull` or
 * BULLMQ_PREFIX), and every key of another NODE_ENV. As defence in depth every key is re-checked against the namespace
 * prefix, the BullMQ prefixes and the protected key families (isProtectedRedisKey) before it is deleted, and a BULLMQ_PREFIX that overlaps a cache namespace refuses the flush.
 */
import type Redis from 'ioredis';

export const FLUSHABLE_CACHE_NAMESPACES = ['entitycache', 'usersession', 'authctx', 'metadata'] as const;
export type FlushableCacheNamespace = (typeof FLUSHABLE_CACHE_NAMESPACES)[number];

/** Step 6: the named-namespace aliases (Twenty-style `engine:*` names) for the same allow-list. */
export const CACHE_NAMESPACE_ALIASES: Readonly<Record<string, FlushableCacheNamespace>> = Object.freeze({
  'engine:core-entity': 'entitycache',
  'engine:auth-session': 'usersession',
  'engine:auth-context': 'authctx',
  'engine:metadata': 'metadata',
});

/** The key prefix (after `crewflow:{env}:`) each namespace owns; the SCAN pattern is `crewflow:{env}:{segment}*`. */
const NAMESPACE_SEGMENT: Readonly<Record<FlushableCacheNamespace, string>> = Object.freeze({
  entitycache: 'entitycache:',
  usersession: 'usersession:',
  authctx: 'authctx:',
  metadata: 'metadata:v1:',
});

/** BullMQ's legacy default prefix (the consumer queues). */
const LEGACY_BULL_PREFIX = 'bull';

export class CacheFlushError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CacheFlushError';
  }
}

export function assertFlushableNamespace(value: string): FlushableCacheNamespace {
  const resolved = Object.prototype.hasOwnProperty.call(CACHE_NAMESPACE_ALIASES, value) ? CACHE_NAMESPACE_ALIASES[value]! : value;
  if (!(FLUSHABLE_CACHE_NAMESPACES as readonly string[]).includes(resolved)) {
    // The argument is echoed only when it is a short plain token; anything else is described, never printed.
    const shown = /^[a-z0-9:_-]{1,40}$/i.test(value) ? `"${value}"` : '(the given value)';
    throw new CacheFlushError(
      `cache namespace ${shown} is not flushable. Allowed: ${FLUSHABLE_CACHE_NAMESPACES.join(', ')} (or ${Object.keys(CACHE_NAMESPACE_ALIASES).join(', ')}).`,
    );
  }
  return resolved as FlushableCacheNamespace;
}

/** `crewflow:{env}:{segment}`: the exact prefix a namespace owns. */
export function cacheNamespacePrefix(namespace: FlushableCacheNamespace, envName: string): string {
  return `crewflow:${assertCacheEnvName(envName)}:${NAMESPACE_SEGMENT[namespace]}`;
}

/**
 * The BullMQ key prefixes (with the trailing ':') a flush must never touch: the legacy `bull` and the scan prefix
 * (BULLMQ_PREFIX, default `crewflow:{env}:bull`). Same default as queue-registry.ts resolveScanPrefix.
 */
export function bullmqKeyPrefixes(envName: string, bullmqPrefix: string | undefined): string[] {
  const scan = bullmqPrefix?.trim() || `crewflow:${envName}:bull`;
  return [`${LEGACY_BULL_PREFIX}:`, `${scan}:`];
}

/**
 * True when a BullMQ key prefix and the namespace's prefix overlap (either starts with the other): every delete of that
 * namespace is then refused (queue keys could match). Pure; also used for the session cache's boot warning (review I-4).
 */
export function queuePrefixOverlapsNamespace(namespace: FlushableCacheNamespace, envName: string, bullmqPrefix: string | undefined): boolean {
  const prefix = cacheNamespacePrefix(namespace, envName);
  return bullmqKeyPrefixes(envName, bullmqPrefix).some((q) => q.startsWith(prefix) || prefix.startsWith(q));
}

/**
 * Owner decision 6 (2026-12-18): key families a flush must NEVER touch, whatever the namespace: BullMQ, locks and leases,
 * every rate limiter, MFA / step-up state, AI state, realtime, cache invalidation and Worker state. Matched per ':'-separated
 * segment (and by the `rab:` / `bull:` roots), so a cache key is never refused for a substring of a UUID or hash. The cache
 * namespaces' own keys (usersession: v1, a kind and an HMAC; authctx: org, sha256, workspace, version numbers; metadata:v1: org, workspace,
 * version) never contain one of these segments; a key that does is skipped and counted, never deleted. Applied to the
 * DELETE namespaces only: entitycache deletes nothing (it INCRs `<base>:epoch`, and an entity id there may be free text such
 * as a host label `ai`).
 */
export const PROTECTED_KEY_SEGMENTS: readonly string[] = Object.freeze([
  'bull',
  'lock',
  'locks',
  'lease',
  'leases',
  'login-rate',
  'invite-rate',
  'expensive-rate',
  'password-reset-email',
  'throttler',
  'mfa-challenge',
  'step-up',
  'ai',
  'rt',
  'cache-invalidation',
]);
const PROTECTED_SEGMENT_SET = new Set(PROTECTED_KEY_SEGMENTS);
/** Any segment that names a rate limit, a lock or a lease (`clock-rate`, `x-limit`, `scan-lock`, ...). */
const PROTECTED_SEGMENT_SUFFIX = /(?:^|[-_])(?:rate|ratelimit|limit|limiter|lock|lease)$/;

/** True when `key` belongs to a protected family (queues, locks, rate limits, correctness state). Pure. */
export function isProtectedRedisKey(key: string): boolean {
  if (key.startsWith('rab:') || key.startsWith('bull:')) return true;
  return key.split(':').some((segment) => PROTECTED_SEGMENT_SET.has(segment) || PROTECTED_SEGMENT_SUFFIX.test(segment));
}

/** True when `key` may be deleted by a flush of the namespace with this prefix. Pure. */
export function isFlushableKey(key: string, namespacePrefix: string, queuePrefixes: readonly string[]): boolean {
  if (!key.startsWith(namespacePrefix)) return false;
  if (isProtectedRedisKey(key)) return false;
  return !queuePrefixes.some((q) => key.startsWith(q));
}

/** NODE_ENV is part of every key; it must be a plain name so it can never act as a SCAN glob. */
export function assertCacheEnvName(value: string | undefined): string {
  if (!value || !/^[a-z][a-z0-9_-]{0,31}$/.test(value)) {
    throw new CacheFlushError('NODE_ENV must be set to a plain lower-case name (it prefixes every cache key). Refusing.');
  }
  return value;
}

export function entityCachePrefix(envName: string): string {
  return `crewflow:${assertCacheEnvName(envName)}:entitycache:`;
}

/** The `crewflow:{env}:entitycache:{kind}:{id}` base of an entity-cache key, or null when the key is not one. Pure. */
export function entityCacheBaseOf(key: string, envName: string): string | null {
  const prefix = entityCachePrefix(envName);
  if (!key.startsWith(prefix)) return null;
  const match = /^(.+):(?:epoch|v\d+)$/.exec(key.slice(prefix.length));
  // {kind}:{id} — both non-empty (an id may itself contain ':', e.g. workspace_host_label's `<map epoch>:<label>`).
  if (!match || !/^[a-z_]+:.+$/.test(match[1])) return null;
  return `${prefix}${match[1]}`;
}

export interface EntityCacheFlushResult {
  scannedKeys: number;
  bumpedEntities: number;
  ignoredKeys: number;
}

export async function flushEntityCache(redis: Redis, envName: string, scanCount = 500): Promise<EntityCacheFlushResult> {
  const prefix = entityCachePrefix(envName);
  const bases = new Set<string>();
  let scannedKeys = 0;
  let ignoredKeys = 0;
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', scanCount);
    cursor = next;
    for (const key of keys) {
      scannedKeys += 1;
      const base = entityCacheBaseOf(key, envName);
      if (base) bases.add(base);
      else ignoredKeys += 1;
    }
  } while (cursor !== '0');

  const all = [...bases];
  for (let i = 0; i < all.length; i += 500) {
    const pipeline = redis.pipeline();
    for (const base of all.slice(i, i + 500)) pipeline.incr(`${base}:epoch`);
    const results = (await pipeline.exec()) ?? [];
    const failed = results.filter(([error]) => error);
    if (failed.length) throw new CacheFlushError(`${failed.length} epoch bump(s) failed; the entity cache may still serve entries for up to 300 s.`);
  }
  return { scannedKeys, bumpedEntities: all.length, ignoredKeys };
}

export interface CacheNamespaceDeleteResult {
  scannedKeys: number;
  deletedKeys: number;
  skippedKeys: number;
}

/**
 * The F-1 generation counters of the session-snapshot cache (`usersession:v2:{sgen|ugen|ogen}:`). They hold no session
 * data, only a number that must never go backwards: deleting one lets a fill that read the counter as absent before a
 * revoke store its pre-revoke answer after the revoke's INCR (counter 1, deleted, reads absent again: an ABA on the
 * fence). So EVERY delete of the `usersession` namespace keeps them (the Redis-reconnect clear and `cache:flush
 * usersession` alike, review-552-H153 L-3); they expire on their own TTL. Every entry (`v1:*`, `v2:tok`, `v2:bsid`) goes.
 */
export function isSessionGenerationKey(key: string): boolean {
  return /:usersession:v2:(?:sgen|ugen|ogen):/.test(key);
}

/**
 * Step 6: deletes one delete-able cache namespace (usersession, authctx, metadata) by SCAN MATCH over its exact prefix and
 * UNLINK in batches. Refuses `entitycache` (that namespace is flushed by epoch bump, flushEntityCache) and a BULLMQ_PREFIX
 * that overlaps the namespace. Never reads a value; never prints a key.
 */
export async function deleteCacheNamespace(
  redis: Pick<Redis, 'scan' | 'unlink'>,
  namespace: FlushableCacheNamespace,
  envName: string,
  options: { bullmqPrefix?: string; scanCount?: number; batchSize?: number } = {},
): Promise<CacheNamespaceDeleteResult> {
  if (namespace === 'entitycache') throw new CacheFlushError('entitycache is flushed by epoch bump (flushEntityCache), never by delete.');
  const prefix = cacheNamespacePrefix(namespace, envName);
  const queuePrefixes = bullmqKeyPrefixes(envName, options.bullmqPrefix);
  if (queuePrefixOverlapsNamespace(namespace, envName, options.bullmqPrefix)) {
    throw new CacheFlushError(`BULLMQ_PREFIX overlaps the ${namespace} cache namespace; refusing to flush (queue keys could match).`);
  }
  const scanCount = options.scanCount ?? 500;
  const batchSize = options.batchSize ?? 500;
  let scannedKeys = 0;
  let deletedKeys = 0;
  let skippedKeys = 0;
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', scanCount);
    cursor = next;
    scannedKeys += keys.length;
    const doomed = keys.filter((k) => isFlushableKey(k, prefix, queuePrefixes) && !(namespace === 'usersession' && isSessionGenerationKey(k)));
    skippedKeys += keys.length - doomed.length;
    for (let i = 0; i < doomed.length; i += batchSize) {
      deletedKeys += Number(await redis.unlink(...doomed.slice(i, i + batchSize)));
    }
  } while (cursor !== '0');
  return { scannedKeys, deletedKeys, skippedKeys };
}
