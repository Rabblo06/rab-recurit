/**
 * The pure Redis key-family rules shared by the operator's `cache:flush` (entity-cache-flush.ts) and the session cache's
 * Redis-reconnect clear (engine/core-modules/session-snapshot-cache/session-cache-reconnect-clear.ts). No Redis command
 * here: every function is pure, so importing this module can never reach a flush. Moved verbatim out of
 * entity-cache-flush.ts (V1f-46 D, owner decision 6 census `cache-flush-cli-only.spec.ts`: the flush code stays CLI-only);
 * entity-cache-flush.ts re-exports every name, so one copy of each rule exists.
 */

/** BullMQ's legacy default prefix (the consumer queues). */
const LEGACY_BULL_PREFIX = 'bull';

export class CacheFlushError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CacheFlushError';
  }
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
