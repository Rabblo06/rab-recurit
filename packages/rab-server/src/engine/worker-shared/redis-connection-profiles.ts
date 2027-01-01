import type { RedisOptions } from 'ioredis';

import { isProductionRuntime } from '../core-modules/throttler/rate-limit-bypass';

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
 *
 * Owner decision R7 (2026-12-19): every client sets `disableClientInfo: true`, so ioredis sends no CLIENT SETINFO on
 * connect. The restricted ACL user (`crewflow`) does not allow it; ioredis would swallow the NOPERM but fill ACL LOG. It
 * is switched off here instead of widening the user (redis-client-info.spec.ts checks every client construction).
 */
/** The request-path reconnect backoff's linear step and cap (ms). */
export const REQUEST_PATH_RETRY_STEP_MS = 200;
export const REQUEST_PATH_RETRY_CAP_MS = 2_000;
/** R2 item 5 (owner, accepted 2026-12-25 15:05): the jitter added to every reconnect delay is uniform over [0, this) ms. */
export const REQUEST_PATH_RETRY_JITTER_MS = 200;

/**
 * R2 item 5: the request-path reconnect delay. Linear 200 ms -> 2 s as before, plus 0-199 ms of jitter (the ioredis default
 * style, README "retryStrategy"), so API and Worker instances that lose the same Redis together do not all reconnect in the
 * same millisecond. Bounded: [200, 2199] ms for every attempt >= 1. `random` is injectable for the bounds tests only.
 * Never returns null: the request path keeps reconnecting (fail closed is per command, through the command timeout and
 * the disabled offline queue, not by giving up the connection).
 */
export function requestPathRetryDelayMs(times: number, random: () => number = Math.random): number {
  const attempt = Number.isFinite(times) && times >= 1 ? Math.floor(times) : 1;
  const r = random();
  const unit = Number.isFinite(r) && r >= 0 && r < 1 ? r : 0;
  return Math.min(attempt * REQUEST_PATH_RETRY_STEP_MS, REQUEST_PATH_RETRY_CAP_MS) + Math.floor(unit * REQUEST_PATH_RETRY_JITTER_MS);
}

export const REQUEST_PATH_CACHE_REDIS_OPTIONS: Readonly<RedisOptions> = Object.freeze({
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  connectTimeout: 500,
  commandTimeout: 150,
  lazyConnect: false,
  retryStrategy: (times: number) => requestPathRetryDelayMs(times),
  disableClientInfo: true,
});

/** Profile (b) for a NEW connection (the Worker's main BullMQ connection). */
export const QUEUE_CONNECTION_REDIS_OPTIONS: Readonly<RedisOptions> = Object.freeze({
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
  enableOfflineQueue: true,
  disableClientInfo: true,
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
 * The EXACT private scope (owner decision 5c, 2026-12-18). A Redis host is private when it is one of:
 *  - a Compose service name: a single DNS label (letters, digits, '-'; not all digits), e.g. `rab-redis`. It resolves only
 *    through the container network's DNS. `localhost` is such a label and is loopback anyway;
 *  - loopback: 127.0.0.0/8 or ::1;
 *  - RFC 1918: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16;
 *  - link-local: 169.254.0.0/16 or fe80::/10.
 * EVERYTHING ELSE is public: any dotted host name (DNS can point it anywhere), every other IPv4 address (CGNAT 100.64/10
 * included), every other IPv6 address (unique-local fc00::/7 and IPv4-mapped forms included) and anything unparsable.
 */
export function isPrivateRedisHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return false;
  if (host.includes(':')) return isPrivateIpv6(host);
  // Security review L1: redis:// is not a WHATWG special scheme, so the host is kept verbatim, and getaddrinfo (inet_aton)
  // reads a leading-zero octet as octal and a 0x label as hex: `010.1.1.1` is 8.1.1.1, `0x08080808` is 8.8.8.8. Any octet
  // with a leading zero, and any 0x-prefixed label, is therefore never private.
  if (/(?:^|\.)0\d/.test(host) || /(?:^|\.)0x/.test(host)) return false;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    if ([a, b, c, d].some((n) => n > 255)) return false;
    if (a === 127 || a === 10) return true; // loopback, RFC 1918
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
    if (a === 192 && b === 168) return true; // RFC 1918
    if (a === 169 && b === 254) return true; // link-local
    return false;
  }
  // A single DNS label (Compose service name): letters, digits and '-', not starting or ending with '-', not all digits
  // (a bare number is an IPv4 address to getaddrinfo). A trailing dot or any dot makes it a DNS name.
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host) && !/^\d+$/.test(host);
}

/**
 * Loopback only (owner decision R3, 2026-12-19): `localhost`, 127.0.0.0/8 written as four plain decimal octets, or ::1.
 * Nothing else: a Compose service name, RFC 1918 and link-local are private but NOT loopback.
 */
export function isLoopbackRedisHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1') return true;
  if (/(?:^|\.)0\d/.test(host)) return false; // octal forms (security review L1), never loopback
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return v4 !== null && Number(v4[1]) === 127 && v4.slice(2).every((n) => Number(n) <= 255);
}

/** ::1 (loopback) and fe80::/10 (link-local) only. `host` is the bracket-less, lower-case literal. */
function isPrivateIpv6(host: string): boolean {
  if (host.includes('%')) return false; // a zone id: never produced by WHATWG URL; refuse rather than guess
  if (host === '::1') return true;
  if (host.startsWith(':')) return false; // ::, ::ffff:..., any other address whose first hextet is 0
  const first = host.split(':')[0]!;
  if (!/^[0-9a-f]{1,4}$/.test(first)) return false;
  const value = parseInt(first, 16);
  return value >= 0xfe80 && value <= 0xfebf;
}

/** The only query parameter a production Redis URL may carry (ioredis copies every query key into its options). */
const ALLOWED_PRODUCTION_QUERY_KEYS: readonly string[] = ['family'];

type RedisUrlName = 'REDIS_URL' | 'REDIS_QUEUE_URL';

/**
 * The production boot rule for one Redis URL variable (REDIS_URL or REDIS_QUEUE_URL). Null when acceptable. The message
 * names the variable and the rule, never the URL, the host or the password. Owner decisions 5c / 5d (2026-12-18):
 *  - not a redis:// or rediss:// URL, or surrounded by whitespace           → refused (every environment: redisUrlShapeProblem)
 *  - a query parameter other than `family`                                   → refused (ioredis turns `?tls=` into a TLS
 *                                                                              option, so a query string could switch TLS off)
 *  - LOOPBACK host (isLoopbackRedisHost) with no or a short password       → accepted, with a boot WARNING
 *                                                                              (redisUrlProductionWarning)
 *  - ANY OTHER host (Compose service names, RFC 1918 and link-local included) without a password, or with one shorter
 *    than REDIS_PASSWORD_MIN_LENGTH                                          → refused (owner decision R3, 2026-12-19;
 *                                                                              replaces X1.6)
 *  - PUBLIC host (anything outside isPrivateRedisHost) over plain redis://   → refused (password AND TLS are both required)
 *  - PUBLIC host while NODE_TLS_REJECT_UNAUTHORIZED=0                        → refused (TLS without certificate checking)
 * ioredis turns TLS on only for a value that starts with the lower-case `rediss://` (Redis.js `arg.startsWith("rediss://")`),
 * while WHATWG URL lower-cases the scheme, so the check reads the literal prefix, not `url.protocol`. TLS certificate
 * checking is ioredis' and Node's default (`tls.connect` verifies the chain and the host name); this code never passes a
 * `tls` option (redis-tls-verification.spec.ts keeps it that way) and the query rule above keeps a URL from passing one.
 */
export function redisUrlProductionProblem(name: RedisUrlName, value: string | undefined, env: Env = {}): string | null {
  const shape = redisUrlShapeProblem(name, value);
  if (shape) return shape;
  const bundled = bundledRedisUrlProblem(name, value, env);
  if (bundled) return bundled;
  // Unset / blank: REDIS_URL's own "required" rule refuses it; an unset REDIS_QUEUE_URL means "use REDIS_URL".
  if (value === undefined || value.trim() === '') return null;
  const url = new URL(value);
  const unexpected = [...new Set(url.searchParams.keys())].filter((key) => !ALLOWED_PRODUCTION_QUERY_KEYS.includes(key));
  if (unexpected.length > 0) {
    return `${name} carries a query parameter other than "family". Production refuses it: ioredis copies every query parameter into its connection options (a "tls" parameter can switch TLS off). Remove the query string.`;
  }
  if (isLoopbackRedisHost(url.hostname)) return null; // loopback: a missing or short password only warns (R3)
  const passwordLength = redisUrlPasswordLength(url);
  if (passwordLength === 0) {
    return `${name} carries no password and its host is not loopback. Production refuses it (owner decision R3): every Redis reached over a network, the Compose service rab-redis included, needs a password of ${REDIS_PASSWORD_MIN_LENGTH}+ random characters (the password in REDIS_URL; with the bundled rab-redis, the user crewflow, host rab-redis, port 6379 and a password from openssl rand -hex 32).`;
  }
  if (passwordLength < REDIS_PASSWORD_MIN_LENGTH) {
    return `${name} carries a password shorter than ${REDIS_PASSWORD_MIN_LENGTH} characters and its host is not loopback. Production refuses it (owner decision R3): use ${REDIS_PASSWORD_MIN_LENGTH}+ random characters (openssl rand -hex 32).`;
  }
  if (isPrivateRedisHost(url.hostname)) return null;
  if (!value.startsWith('rediss://')) {
    return `${name} points at a public Redis host over plain redis://, so its password and every cached session and queue payload cross that network unencrypted. Production refuses it: use rediss:// (lower case; TLS with certificate checking), or the bundled rab-redis on the Compose network.`;
  }
  if (env.NODE_TLS_REJECT_UNAUTHORIZED?.trim() === '0') {
    return `${name} points at a public Redis host while NODE_TLS_REJECT_UNAUTHORIZED=0 switches off certificate checking for every TLS connection of this process. Production refuses it: remove NODE_TLS_REJECT_UNAUTHORIZED.`;
  }
  return null;
}

/**
 * The non-secret marker the production and external-db compose files pin on rab-api and rab-worker (#506 security review
 * L1): "these apps use the bundled rab-redis". compose-one-image.cjs requires it, as the literal "true", on both services.
 */
export const BUNDLED_REDIS_MARKER = 'CREWFLOW_BUNDLED_REDIS';

/**
 * The only REDIS_URL shape the bundled rab-redis accepts. It is the same rule as that container's entrypoint (owner answer
 * H52): user crewflow, host rab-redis, port 6379, a password of 32+ lower-case hex characters, and nothing else (no path,
 * query or fragment).
 */
const BUNDLED_REDIS_URL = /^redis:\/\/crewflow:[0-9a-f]{32,}@rab-redis:6379$/;

/**
 * #506 security review L1. With the marker set, the app enforces the rab-redis entrypoint's rule itself, on boot, so the
 * apps fail closed whether or not the platform honours depends_on (OpenShip drops its conditions). Without this check, a
 * REDIS_URL naming another Redis would crash-loop rab-redis while rab-api and rab-worker ran against that other Redis.
 * Marker unset: no change (a deploy with its own Redis keeps the general rules). Marker set to anything other than "true":
 * refused (an unknown value is never read as "off"). An unset REDIS_QUEUE_URL means "use REDIS_URL", so it is not
 * checked again here. The messages name the variable and the rule, never the value.
 */
export function bundledRedisUrlProblem(name: RedisUrlName, value: string | undefined, env: Env = {}): string | null {
  const marker = env[BUNDLED_REDIS_MARKER];
  if (marker === undefined) return null;
  if (marker !== 'true') {
    return `${BUNDLED_REDIS_MARKER} must be exactly "true" (the compose files pin it on rab-api and rab-worker) or unset. Production refuses any other value.`;
  }
  if (name === 'REDIS_QUEUE_URL' && (value === undefined || value.trim() === '')) return null;
  if (value === undefined || !BUNDLED_REDIS_URL.test(value)) {
    return `${name} does not name the bundled Redis while ${BUNDLED_REDIS_MARKER}=true. Production refuses it: it must be a redis URL with exactly the user crewflow, host rab-redis, port 6379 and a password of 32+ lower-case hex characters (openssl rand -hex 32), and nothing else, the same rule rab-redis starts with. Value not shown.`;
  }
  return null;
}

/** The shortest Redis password the owner accepts (decision 5a: 32+ random characters). */
export const REDIS_PASSWORD_MIN_LENGTH = 32;

/** The decoded password length of a Redis URL (the raw length when it cannot be decoded). */
function redisUrlPasswordLength(url: URL): number {
  try {
    return decodeURIComponent(url.password).length;
  } catch {
    return url.password.length;
  }
}

/**
 * Production boot WARNINGS for one Redis URL: a LOOPBACK host without a password, or with one shorter than
 * REDIS_PASSWORD_MIN_LENGTH (owner decision R3, 2026-12-19: on any other host that is a refusal,
 * redisUrlProductionProblem). Variable name and the rule only.
 */
export function redisUrlProductionWarning(name: RedisUrlName, value: string | undefined): string | null {
  if (value === undefined || value.trim() === '' || redisUrlShapeProblem(name, value)) return null;
  const url = new URL(value);
  if (!isLoopbackRedisHost(url.hostname)) return null; // refused, not warned, by redisUrlProductionProblem
  if (url.password.length === 0) {
    return `${name} carries no password: this loopback Redis is protected only by the machine it runs on (owner decision R3: allowed on loopback only). Set a 32+ character password (the password in REDIS_URL; with the bundled rab-redis, the user crewflow, host rab-redis, port 6379 and a password from openssl rand -hex 32).`;
  }
  if (redisUrlPasswordLength(url) < REDIS_PASSWORD_MIN_LENGTH) {
    return `${name} carries a password shorter than ${REDIS_PASSWORD_MIN_LENGTH} characters. Use 32+ random characters (openssl rand -hex 32).`;
  }
  return null;
}

/**
 * Step 6, owner decisions 5d / R3: the production Redis WARNINGS (a loopback Redis without a password, or with one shorter
 * than 32 characters) — logged once at boot by the API and the Worker, never a refusal. Empty outside a production runtime. Names
 * and rules only.
 */
export function redisProductionWarnings(raw: Record<string, string | undefined>): string[] {
  if (!isProductionRuntime(raw)) return [];
  const warnings = [redisUrlProductionWarning('REDIS_URL', raw.REDIS_URL)];
  if (raw.REDIS_QUEUE_URL?.trim()) warnings.push(redisUrlProductionWarning('REDIS_QUEUE_URL', raw.REDIS_QUEUE_URL));
  return warnings.filter((w): w is string => Boolean(w));
}

/** Every environment: a redis:// or rediss:// URL with a host and no surrounding whitespace. Null when it is (or unset). */
export function redisUrlShapeProblem(name: RedisUrlName, value: string | undefined): string | null {
  if (value === undefined || value.trim() === '') return null;
  // ioredis receives the value as it is: " rediss://..." would not start with "rediss://" there and would connect WITHOUT TLS.
  if (value !== value.trim()) return `${name} must not start or end with whitespace.`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `${name} must be a redis:// or rediss:// URL.`;
  }
  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') return `${name} must be a redis:// or rediss:// URL.`;
  if (!/^rediss?:\/\//.test(value)) return `${name} must start with a lower-case redis:// or rediss:// scheme.`;
  if (!url.hostname) return `${name} must name a Redis host.`;
  return null;
}

/**
 * Masks Redis credentials in text that is about to be logged or shown (an error message, a stack): every redis:// or
 * rediss:// URL becomes `redis://<redacted>`, and the literal passwords of the given URLs (REDIS_URL, REDIS_QUEUE_URL) are
 * replaced wherever else they appear. Owner decision 5a: never print the URL; mask it in every error.
 */
export function maskRedisSecrets(text: string, urls: ReadonlyArray<string | undefined> = [process.env.REDIS_URL, process.env.REDIS_QUEUE_URL]): string {
  let out = String(text).replace(/rediss?:\/\/[^\s'"`<>]*/gi, 'redis://<redacted>');
  for (const raw of urls) {
    if (!raw) continue;
    let password = '';
    try {
      password = decodeURIComponent(new URL(raw.trim()).password);
    } catch {
      continue;
    }
    if (password.length >= 4) out = out.split(password).join('<redacted>');
  }
  return out;
}

/** queueRedisUrl over an EnvironmentService-like reader (API / Worker Nest services). */
export function queueRedisUrlOf(env: { get(key: 'REDIS_URL' | 'REDIS_QUEUE_URL'): unknown }): string {
  const read = (key: 'REDIS_URL' | 'REDIS_QUEUE_URL'): string | undefined => {
    const value = env.get(key);
    return typeof value === 'string' ? value : undefined;
  };
  return queueRedisUrl({ REDIS_URL: read('REDIS_URL'), REDIS_QUEUE_URL: read('REDIS_QUEUE_URL') });
}
