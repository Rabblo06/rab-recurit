import type { RedisOptions } from 'ioredis';

/**
 * Step 6 (Redis set up properly): the two Redis client profiles, and the URL rules, in ONE place for the API and the Worker.
 *
 * Profile (a) REQUEST PATH (caches and per-request state on the hot path): fail fast. No offline queue (a command issued
 * while disconnected rejects at once), one retry, a short connect and command timeout, and a bounded reconnect backoff.
 * Every CACHE caller treats a failure as a miss and answers from PostgreSQL (UserSessionCacheService, AuthContextCacheService,
 * CoreEntityCacheService, MetadataCacheService: "fail closed on authorisation, fail open on speed"). Correctness state on the
 * same client (rate limiters, MFA challenge, step-up) fails CLOSED on a Redis error instead; it is never a cache. The values
 * are the reviewed ones AuthCacheRedisClientProvider has used since P1E (owner's Redis brief §2: preserve them).
 *
 * Profile (b) QUEUE / SUBSCRIBER (BullMQ Workers, the Worker's main connection, Pub/Sub subscribers): wait for Redis instead
 * of failing. `maxRetriesPerRequest: null` (BullMQ: required for Worker connections, a finite value breaks blocking
 * commands), the offline queue kept (BullMQ "going to production": disable it for Queue producers only, leave it for
 * Workers), `enableReadyCheck: true` (ioredis default, explicit here: after a restart the client waits until Redis has
 * finished loading the AOF before it is `ready`). BullMQ creates its own duplicated blocking connection per Worker; a
 * subscriber is always its own dedicated connection (subscriber mode refuses ordinary commands).
 *
 * BullMQ PRODUCERS (a Queue.add whose outbox row is durable) keep their own fail-fast profile, QUEUE_PRODUCER_REDIS_OPTIONS
 * in queue-producer-connection.ts.
 *
 * Never log a Redis URL or a password: every helper here returns names and reasons only.
 */
export const REQUEST_PATH_CACHE_REDIS_OPTIONS: Readonly<RedisOptions> = Object.freeze({
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  connectTimeout: 500,
  commandTimeout: 150,
  lazyConnect: false,
  retryStrategy: (times: number) => Math.min(times * 200, 2_000),
});

/** Profile (b) for a NEW connection (the Worker's main BullMQ connection). */
export const QUEUE_CONNECTION_REDIS_OPTIONS: Readonly<RedisOptions> = Object.freeze({
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
  enableOfflineQueue: true,
});

/**
 * Profile (b) as the override for `client.duplicate(...)` of a request-path client: a Pub/Sub subscriber must not inherit
 * the request path's command timeout, single retry or disabled offline queue (a SUBSCRIBE issued during a reconnect would
 * otherwise reject and the subscription would be lost).
 */
export const SUBSCRIBER_REDIS_OVERRIDES: Readonly<RedisOptions> = Object.freeze({
  enableOfflineQueue: true,
  commandTimeout: undefined,
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
});

type Env = Record<string, string | undefined>;

/**
 * Step 6 item 6: the Redis every BullMQ connection uses. REDIS_QUEUE_URL when set (non-blank), else REDIS_URL — unset keeps
 * today's single Redis. When split, the queue Redis holds BullMQ only (consumer and scan queues under both prefixes, job
 * schedulers, scan wakes, the sweep backoff under the scan prefix). REDIS_URL keeps everything else: the caches, rate
 * limits, MFA / step-up state, AI state, realtime Pub/Sub, and the Worker's coordination state (heartbeats, stats, scan
 * ticks and outcomes, leases, scheduler status), because the API and the Worker read those through their REDIS_URL
 * clients. BOTH must be persistent (AOF) and noeviction (the Worker's BullMQ preflight checks the queue Redis); never LRU.
 */
export function queueRedisUrl(env: Env): string {
  const queue = env.REDIS_QUEUE_URL?.trim();
  if (queue) return queue;
  return env.REDIS_URL?.trim() ?? '';
}

/** True when REDIS_QUEUE_URL is set, i.e. the queue Redis may differ from the cache Redis. */
export function isQueueRedisSplit(env: Env): boolean {
  return Boolean(env.REDIS_QUEUE_URL?.trim());
}

/**
 * A "private" Redis host, defined conservatively (Step 6 item 3): loopback (`localhost`, 127.0.0.0/8, ::1), RFC 1918
 * (10/8, 172.16/12, 192.168/16) and a single-label host name (a Compose / Docker service name such as `rab-redis`; it
 * resolves only through the container network's DNS). Everything else is NOT private: any dotted host name (DNS can
 * point it anywhere), public addresses, link-local 169.254/16 (cloud metadata range), IPv6 other than ::1 (ULA included:
 * conservative), and anything unparsable.
 */
export function isPrivateRedisHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host === '::1') return true;
  // Security review L1: redis:// is not a WHATWG special scheme, so the host is kept verbatim, and getaddrinfo (inet_aton)
  // reads a leading-zero octet as octal and a 0x label as hex: `010.1.1.1` is 8.1.1.1, `0x08080808` is 8.8.8.8. Any octet
  // with a leading zero, and any 0x-prefixed or all-hex-digit-looking numeric label, is therefore never private.
  if (/(?:^|\.)0\d/.test(host) || /(?:^|\.)0x/.test(host)) return false;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    if ([a, b, c, d].some((n) => n > 255)) return false;
    if (a === 127 || a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  if (host.includes(':')) return false; // any other IPv6 literal
  // A single DNS label (service name): letters, digits and '-', not starting or ending with '-'. A trailing dot or any
  // dot makes it a DNS name that may resolve outside the private network.
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host) && !/^\d+$/.test(host);
}

/**
 * The production boot rule for one Redis URL variable (REDIS_URL or REDIS_QUEUE_URL). Null when acceptable. The message
 * names the variable and the rule, never the URL, the host or the password.
 *  - not a redis:// or rediss:// URL                                → refused (every environment: see redisUrlShapeProblem)
 *  - production, host not private, no password                      → refused
 *  - production, host not private, password but plain redis://      → refused (owner's Redis brief §2: a remote service needs
 *                                                                     private routing, TLS and scoped credentials)
 *  - private host (with or without a password), or rediss:// + password on a remote host → accepted
 */
export function redisUrlProductionProblem(name: 'REDIS_URL' | 'REDIS_QUEUE_URL', value: string | undefined): string | null {
  const shape = redisUrlShapeProblem(name, value);
  if (shape) return shape;
  // Unset / blank: REDIS_URL's own "required" rule refuses it; an unset REDIS_QUEUE_URL means "use REDIS_URL".
  if (value === undefined || value.trim() === '') return null;
  const url = new URL(value.trim());
  if (isPrivateRedisHost(url.hostname)) return null;
  if (url.password.length === 0) {
    return `${name} points at a Redis host that is not on a private network (loopback, RFC 1918 or a Compose service name) and carries no password. Production refuses an unauthenticated Redis outside a private network: add an ACL user and password to ${name} (rediss:// for a remote host), or use the bundled rab-redis on the Compose network.`;
  }
  if (url.protocol !== 'rediss:') {
    return `${name} points at a Redis host that is not on a private network over plain redis://, so its password and every cached session and queue payload cross that network unencrypted. Use rediss:// (TLS) for a remote Redis, or the bundled rab-redis on the Compose network.`;
  }
  return null;
}

/** Every environment: the value must be a redis:// or rediss:// URL with a host. Null when it is (or when unset). */
export function redisUrlShapeProblem(name: 'REDIS_URL' | 'REDIS_QUEUE_URL', value: string | undefined): string | null {
  if (value === undefined || value.trim() === '') return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return `${name} must be a redis:// or rediss:// URL.`;
  }
  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') return `${name} must be a redis:// or rediss:// URL.`;
  if (!url.hostname) return `${name} must name a Redis host.`;
  return null;
}

/** queueRedisUrl over an EnvironmentService-like reader (API / Worker Nest services). */
export function queueRedisUrlOf(env: { get(key: 'REDIS_URL' | 'REDIS_QUEUE_URL'): unknown }): string {
  const read = (key: 'REDIS_URL' | 'REDIS_QUEUE_URL'): string | undefined => {
    const value = env.get(key);
    return typeof value === 'string' ? value : undefined;
  };
  return queueRedisUrl({ REDIS_URL: read('REDIS_URL'), REDIS_QUEUE_URL: read('REDIS_QUEUE_URL') });
}
