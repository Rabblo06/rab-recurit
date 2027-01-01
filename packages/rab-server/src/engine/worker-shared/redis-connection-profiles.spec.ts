import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import {
  BUNDLED_REDIS_MARKER,
  bundledRedisUrlProblem,
  isLoopbackRedisHost,
  isPrivateRedisHost,
  isQueueRedisSplit,
  maskRedisSecrets,
  QUEUE_CONNECTION_REDIS_OPTIONS,
  queueRedisUrl,
  queueRedisUrlOf,
  REQUEST_PATH_CACHE_REDIS_OPTIONS,
  REQUEST_PATH_RETRY_JITTER_MS,
  requestPathRetryDelayMs,
  redisUrlProductionProblem,
  redisUrlProductionWarning,
  redisUrlShapeProblem,
  SUBSCRIBER_REDIS_OVERRIDES,
} from './redis-connection-profiles';

/** Step 6: the Redis client profiles and URL rules shared by the API and the Worker. */
describe('redis-connection-profiles', () => {
  it('request-path profile fails fast: no offline queue, one retry, short timeouts, bounded backoff', () => {
    expect(REQUEST_PATH_CACHE_REDIS_OPTIONS).toMatchObject({ enableOfflineQueue: false, maxRetriesPerRequest: 1, connectTimeout: 500, commandTimeout: 150, disableClientInfo: true });
    const retry = REQUEST_PATH_CACHE_REDIS_OPTIONS.retryStrategy!;
    // R2 item 5: linear 200 ms -> 2 s plus 0-199 ms jitter.
    for (let i = 0; i < 200; i++) {
      const first = retry(1) as number;
      expect(first).toBeGreaterThanOrEqual(200);
      expect(first).toBeLessThan(400);
      const capped = retry(1_000) as number;
      expect(capped).toBeGreaterThanOrEqual(2_000);
      expect(capped).toBeLessThan(2_200);
    }
    expect(Object.isFrozen(REQUEST_PATH_CACHE_REDIS_OPTIONS)).toBe(true);
  });

  it('R2 item 5: the request-path reconnect delay is linear 200 ms -> 2 s plus [0, 200) ms jitter, never null', () => {
    expect(REQUEST_PATH_RETRY_JITTER_MS).toBe(200);
    // the jitter bounds (random 0, 0.5 and just under 1)
    expect(requestPathRetryDelayMs(1, () => 0)).toBe(200);
    expect(requestPathRetryDelayMs(1, () => 0.5)).toBe(300);
    expect(requestPathRetryDelayMs(1, () => 0.999999)).toBe(399);
    expect(requestPathRetryDelayMs(5, () => 0)).toBe(1_000);
    expect(requestPathRetryDelayMs(10, () => 0)).toBe(2_000);
    expect(requestPathRetryDelayMs(10, () => 0.999999)).toBe(2_199);
    expect(requestPathRetryDelayMs(1_000_000, () => 0.999999)).toBe(2_199);
    // A bad random source or a bad attempt count never widens the bounds.
    for (const r of [NaN, -1, 1, 2, Infinity]) expect(requestPathRetryDelayMs(1, () => r)).toBe(200);
    for (const t of [0, -3, NaN, Infinity]) expect(requestPathRetryDelayMs(t, () => 0)).toBe(200);
    // Spread: 1,000 draws for the same attempt are not all equal (two instances dropped together don't retry together).
    const draws = new Set(Array.from({ length: 1_000 }, () => requestPathRetryDelayMs(3)));
    expect(draws.size).toBeGreaterThan(50);
    for (const d of draws) {
      expect(d).toBeGreaterThanOrEqual(600);
      expect(d).toBeLessThan(800);
    }
  });

  it('queue / subscriber profile waits: maxRetriesPerRequest null (BullMQ Workers), ready check, offline queue on', () => {
    expect(QUEUE_CONNECTION_REDIS_OPTIONS).toEqual({ maxRetriesPerRequest: null, enableReadyCheck: true, enableOfflineQueue: true, disableClientInfo: true });
    expect(SUBSCRIBER_REDIS_OVERRIDES).toMatchObject({ maxRetriesPerRequest: null, enableReadyCheck: true, enableOfflineQueue: true, commandTimeout: undefined });
    // A subscriber duplicated from a request-path client must not inherit its command timeout.
    expect({ ...REQUEST_PATH_CACHE_REDIS_OPTIONS, ...SUBSCRIBER_REDIS_OVERRIDES }.commandTimeout).toBeUndefined();
  });

  it('REDIS_QUEUE_URL is used for BullMQ when set (non-blank), REDIS_URL otherwise', () => {
    expect(queueRedisUrl({ REDIS_URL: 'redis://a:6379' })).toBe('redis://a:6379');
    expect(queueRedisUrl({ REDIS_URL: 'redis://a:6379', REDIS_QUEUE_URL: '   ' })).toBe('redis://a:6379');
    expect(queueRedisUrl({ REDIS_URL: 'redis://a:6379', REDIS_QUEUE_URL: ' redis://q:6379 ' })).toBe('redis://q:6379');
    expect(isQueueRedisSplit({ REDIS_URL: 'redis://a:6379' })).toBe(false);
    expect(isQueueRedisSplit({ REDIS_QUEUE_URL: 'redis://q:6379' })).toBe(true);
    const get = (values: Record<string, unknown>) => ({ get: (key: string) => values[key] });
    expect(queueRedisUrlOf(get({ REDIS_URL: 'redis://a:6379', REDIS_QUEUE_URL: 'redis://q:6379' }))).toBe('redis://q:6379');
    expect(queueRedisUrlOf(get({ REDIS_URL: 'redis://a:6379', REDIS_QUEUE_URL: 42 }))).toBe('redis://a:6379');
  });

  it.each([
    ['localhost', true],
    ['127.0.0.1', true],
    ['127.8.9.10', true],
    ['[::1]', true],
    ['10.0.0.1', true],
    ['172.16.0.1', true],
    ['172.31.255.254', true],
    ['192.168.0.1', true],
    ['rab-redis', true],
    ['redis', true],
    ['172.15.0.1', false],
    ['172.32.0.1', false],
    ['192.169.0.1', false],
    // Owner decision 5c: link-local IS private (169.254.0.0/16, fe80::/10).
    ['169.254.169.254', true],
    ['169.254.0.1', true],
    ['[fe80::1]', true],
    ['[febf:ffff::1]', true],
    ['[fec0::1]', false],
    ['169.253.0.1', false],
    ['100.64.0.1', false],
    ['[fc00::1]', false],
    ['[::]', false],
    ['[::ffff:a00:1]', false],
    ['[fe80::1%25eth0]', false],
    ['8.8.8.8', false],
    ['999.1.1.1', false],
    ['12345', false],
    ['rab-redis.internal', false],
    ['localhost.', false],
    ['redis.example.com', false],
    ['fd00::1', false],
    ['::ffff:10.0.0.1', false],
    ['-bad', false],
    // Security review L1: octal / hex forms getaddrinfo would read as public addresses.
    ['010.1.1.1', false],
    ['0127.0.0.1', false],
    ['0172.16.0.1', false],
    ['10.01.1.1', false],
    ['0x7f000001', false],
    ['0x08080808', false],
    ['0X0A000001', false],
    ['', false],
  ])('isPrivateRedisHost(%p) = %p', (host, expected) => {
    expect(isPrivateRedisHost(host)).toBe(expected);
  });

  it('production rule: unset is left to the "required" rule; the message never carries the URL', () => {
    expect(redisUrlProductionProblem('REDIS_QUEUE_URL', undefined)).toBeNull();
    expect(redisUrlProductionProblem('REDIS_QUEUE_URL', '  ')).toBeNull();
    const secret = ['pw', 'canary', '91'].join('-');
    const message = redisUrlProductionProblem('REDIS_URL', `redis://u:${secret}@redis.example.com:6379`)!;
    expect(message).toMatch(/^REDIS_URL /);
    expect(message).not.toContain(secret);
    expect(message).not.toContain('redis.example.com');
  });
});

/**
 * Owner decisions 5c (2026-12-18) and R3 (2026-12-19), one test per case: a missing or short password is refused on every
 * host except loopback (Compose service names, RFC 1918 and link-local included), and only warns on loopback. A public
 * host also needs rediss:// with certificate checking.
 */
describe('production Redis URL scope (owner decisions 5c / R3)', () => {
  const PW = 'a'.repeat(40); // a synthetic 40-character value, not a credential
  const SHORT = 'b'.repeat(31); // one character under the minimum, synthetic
  const SECRET = ['canary', 'pw', '7f3e9a1b2c4d5e6f7a8b9c0d1e2f3a4b'].join('-'); // synthetic marker

  it.each([
    ['localhost', 'localhost'],
    ['loopback IPv4', '127.0.0.1'],
    ['loopback IPv4, another 127/8 address', '127.10.0.2'],
    ['loopback IPv6', '[::1]'],
  ])('LOOPBACK (%s): no or a short password is accepted, with a warning', (_label, host) => {
    expect(isLoopbackRedisHost(host)).toBe(true);
    expect(redisUrlProductionProblem('REDIS_URL', `redis://${host}:6379`)).toBeNull();
    expect(redisUrlProductionWarning('REDIS_URL', `redis://${host}:6379`)).toMatch(/carries no password/);
    expect(redisUrlProductionProblem('REDIS_URL', `redis://:${SHORT}@${host}:6379`)).toBeNull();
    expect(redisUrlProductionWarning('REDIS_URL', `redis://:${SHORT}@${host}:6379`)).toMatch(/shorter than 32/);
    expect(redisUrlProductionWarning('REDIS_URL', `redis://:${PW}@${host}:6379`)).toBeNull();
  });

  it.each([
    ['a Compose service name', 'rab-redis'],
    ['RFC 1918 10/8', '10.1.2.3'],
    ['RFC 1918 172.16/12', '172.20.0.5'],
    ['RFC 1918 192.168/16', '192.168.1.10'],
    ['link-local 169.254/16', '169.254.10.20'],
    ['link-local fe80::/10', '[fe80::5]'],
  ])('PRIVATE, not loopback (%s): no or a short password → refused; 32+ characters → accepted over redis://', (_label, host) => {
    expect(isLoopbackRedisHost(host)).toBe(false);
    expect(redisUrlProductionProblem('REDIS_URL', `redis://${host}:6379`)).toMatch(/no password and its host is not loopback/);
    expect(redisUrlProductionProblem('REDIS_URL', `redis://crewflow:${SHORT}@${host}:6379`)).toMatch(/shorter than 32 .* not loopback/);
    expect(redisUrlProductionProblem('REDIS_URL', `redis://crewflow:${PW}@${host}:6379`)).toBeNull();
    expect(redisUrlProductionWarning('REDIS_URL', `redis://${host}:6379`)).toBeNull(); // refused, never only warned
  });

  it.each(['0127.0.0.1', '127.0.0.256', '127.0.0', 'localhost.', 'localhost.example.com', '::ffff:127.0.0.1', '2130706433'])(
    'not loopback: %p',
    (host) => {
      expect(isLoopbackRedisHost(host)).toBe(false);
    },
  );

  it.each([
    ['a dotted host name', 'redis.example.com'],
    ['a public IPv4', '203.0.113.7'],
    ['CGNAT 100.64/10', '100.64.1.1'],
    ['a unique-local IPv6', '[fd00::1]'],
    ['an IPv4-mapped IPv6', '[::ffff:10.0.0.1]'],
    ['an octal form of 10.0.0.1', '012.0.0.1'],
  ])('PUBLIC (%s): no or a short password → refused; password over redis:// → refused; over rediss:// → accepted', (_label, host) => {
    expect(redisUrlProductionProblem('REDIS_URL', `redis://${host}:6379`)).toMatch(/no password and its host is not loopback/);
    expect(redisUrlProductionProblem('REDIS_URL', `rediss://${host}:6379`)).toMatch(/no password and its host is not loopback/);
    expect(redisUrlProductionProblem('REDIS_URL', `rediss://:${SHORT}@${host}:6380`)).toMatch(/shorter than 32/);
    expect(redisUrlProductionProblem('REDIS_URL', `redis://:${PW}@${host}:6379`)).toMatch(/plain redis:\/\//);
    expect(redisUrlProductionProblem('REDIS_URL', `rediss://:${PW}@${host}:6380`)).toBeNull();
  });

  it('PUBLIC rediss:// with certificate checking switched off (NODE_TLS_REJECT_UNAUTHORIZED=0): refused', () => {
    const url = `rediss://:${PW}@redis.example.com:6380`;
    expect(redisUrlProductionProblem('REDIS_URL', url, { NODE_TLS_REJECT_UNAUTHORIZED: '0' })).toMatch(/NODE_TLS_REJECT_UNAUTHORIZED=0/);
    expect(redisUrlProductionProblem('REDIS_URL', url, { NODE_TLS_REJECT_UNAUTHORIZED: '1' })).toBeNull();
  });

  it.each(['tls', 'rejectUnauthorized', 'checkServerIdentity', 'host', 'password'])('a query parameter (%p) is refused: ioredis would copy it into its options', (key) => {
    expect(redisUrlProductionProblem('REDIS_URL', `rediss://:${PW}@redis.example.com:6380/0?${key}=x`)).toMatch(/query parameter/);
    expect(redisUrlProductionProblem('REDIS_URL', `redis://rab-redis:6379?${key}=`)).toMatch(/query parameter/);
  });

  it('`family` is the one query parameter allowed', () => {
    expect(redisUrlProductionProblem('REDIS_URL', `rediss://:${PW}@redis.example.com:6380?family=6`)).toBeNull();
  });

  it('ioredis turns TLS on only for a literal lower-case rediss:// prefix: an upper-case scheme or surrounding whitespace is refused everywhere', () => {
    expect(redisUrlShapeProblem('REDIS_URL', `REDISS://:${PW}@redis.example.com:6380`)).toMatch(/lower-case/);
    expect(redisUrlShapeProblem('REDIS_URL', ` rediss://:${PW}@redis.example.com:6380`)).toMatch(/whitespace/);
    expect(redisUrlShapeProblem('REDIS_URL', `rediss://:${PW}@redis.example.com:6380\n`)).toMatch(/whitespace/);
    expect(redisUrlProductionProblem('REDIS_URL', `Rediss://:${PW}@redis.example.com:6380`)).toMatch(/lower-case/);
  });

  it('no message or warning ever carries the URL, the host or the password', () => {
    const urls = [`redis://u:${SECRET}@redis.example.com:6379`, `redis://:${SECRET}@203.0.113.7:6379?tls=`, `redis://:${SECRET.slice(0, 8)}@rab-redis:6379`];
    for (const url of urls) {
      for (const text of [redisUrlProductionProblem('REDIS_URL', url), redisUrlProductionWarning('REDIS_URL', url)]) {
        if (!text) continue;
        expect(text).not.toContain(SECRET.slice(0, 8));
        expect(text).not.toMatch(/redis\.example\.com|203\.0\.113|rab-redis:/);
        expect(text).not.toMatch(/rediss?:\/\/[A-Za-z0-9[]/);
      }
    }
  });

  it('maskRedisSecrets masks every Redis URL and the configured passwords in an error text', () => {
    const url = `redis://:${SECRET}@rab-redis:6379`;
    const text = `connect failed for ${url} (auth ${SECRET}); also rediss://other:pw@x.example:6380/0`;
    const masked = maskRedisSecrets(text, [url]);
    expect(masked).not.toContain(SECRET);
    expect(masked).not.toContain('x.example');
    expect(masked).toContain('redis://<redacted>');
    expect(maskRedisSecrets('ECONNREFUSED', [url])).toBe('ECONNREFUSED');
  });

  it('every Redis-facing source file logs error messages only through maskRedisSecrets (review F4)', () => {
    // A file that imports maskRedisSecrets talks to Redis; each of its log lines that prints an error message must mask it.
    // The named files below must stay in that set, so removing the import cannot silently drop a file from the scan.
    const roots = [join(__dirname, '..', '..'), join(__dirname, '..', '..', '..', '..', 'rab-worker', 'src')];
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (name !== 'node_modules' && name !== '__tests__') walk(path);
        } else if (name.endsWith('.ts') && !name.endsWith('.spec.ts') && name !== 'redis-connection-profiles.ts') {
          files.push(path);
        }
      }
    };
    roots.forEach(walk);
    const redisFacing = files.filter((path) => /\bmaskRedisSecrets\b/.test(readFileSync(path, 'utf8')));
    const names = redisFacing.map((path) => relative(join(__dirname, '..', '..', '..', '..'), path).split('\\').join('/'));
    for (const required of [
      'rab-server/src/engine/metadata/cache/metadata-cache.service.ts',
      'rab-server/src/engine/core-modules/entity-cache/metadata-l1-cache.service.ts',
      'rab-server/src/engine/core-modules/auth/services/login-attempt-limiter.service.ts',
      'rab-server/src/engine/core-modules/auth/services/mfa-challenge.service.ts',
      'rab-server/src/engine/core-modules/auth/services/step-up-reauth.service.ts',
      'rab-server/src/engine/core-modules/platform-admin/outbox-operations.service.ts',
      'rab-worker/src/core/scheduler/bullmq-scheduler.ts',
      'rab-worker/src/main.ts',
    ]) {
      expect(names).toContain(required);
    }
    const offenders: string[] = [];
    redisFacing.forEach((path, i) => {
      readFileSync(path, 'utf8')
        .split('\n')
        .forEach((line, n) => {
          if (/\b(?:logger|console)\.(?:debug|log|warn|error|verbose)\(/.test(line) && /\.message\b/.test(line) && !/maskRedisSecrets|redactConnectionStrings/.test(line)) {
            offenders.push(`${names[i]}:${n + 1}`);
          }
        });
    });
    expect(offenders).toEqual([]);
  });
});

/**
 * #506 security review L1: with CREWFLOW_BUNDLED_REDIS=true (pinned on rab-api and rab-worker by the production and
 * external-db compose files), the app refuses on boot any REDIS_URL the bundled rab-redis would refuse. It does not rely
 * on depends_on, which OpenShip drops. Synthetic values only; the messages never carry them.
 */
describe('bundled Redis marker (CREWFLOW_BUNDLED_REDIS, #506 L1)', () => {
  const HEX = '5e'.repeat(32);
  const ON = { [BUNDLED_REDIS_MARKER]: 'true' };
  const GOOD = `redis://crewflow:${HEX}@rab-redis:6379`;
  const refusedBundled = /does not name the bundled Redis while CREWFLOW_BUNDLED_REDIS=true/;
  const noLeak = (message: string | null) => {
    expect(message).not.toBeNull();
    expect(message).not.toContain(HEX);
    expect(message).not.toMatch(/rediss?:\/\/[A-Za-z0-9[]/);
    expect(message).not.toContain('example.com');
  };

  it('the bundled shape is accepted: user crewflow, host rab-redis, port 6379, 32+ lower-case hex', () => {
    expect(redisUrlProductionProblem('REDIS_URL', GOOD, ON)).toBeNull();
    expect(redisUrlProductionProblem('REDIS_URL', `redis://crewflow:${'0'.repeat(32)}@rab-redis:6379`, ON)).toBeNull();
    expect(bundledRedisUrlProblem('REDIS_URL', GOOD, ON)).toBeNull();
  });

  it.each([
    ['the wrong user', `redis://default:${HEX}@rab-redis:6379`],
    ['no user', `redis://:${HEX}@rab-redis:6379`],
    ['the wrong host', `redis://crewflow:${HEX}@redis.example.com:6379`],
    ['a private host that is not rab-redis', `redis://crewflow:${HEX}@10.0.0.5:6379`],
    ['the wrong port', `redis://crewflow:${HEX}@rab-redis:6380`],
    ['no port', `redis://crewflow:${HEX}@rab-redis`],
    ['TLS (rediss)', `rediss://crewflow:${HEX}@rab-redis:6379`],
    ['a database path', `redis://crewflow:${HEX}@rab-redis:6379/1`],
    ['a trailing slash', `redis://crewflow:${HEX}@rab-redis:6379/`],
    ['a query', `redis://crewflow:${HEX}@rab-redis:6379?family=4`],
    ['upper-case hex', `redis://crewflow:${HEX.toUpperCase()}@rab-redis:6379`],
    ['a short password', `redis://crewflow:${'5e'.repeat(15)}@rab-redis:6379`],
    ['a non-hex password', `redis://crewflow:${'z'.repeat(40)}@rab-redis:6379`],
    ['no password', 'redis://crewflow@rab-redis:6379'],
  ])('ABUSE: %s is refused while the marker is set, without showing the value', (_label, url) => {
    const message = redisUrlProductionProblem('REDIS_URL', url, ON);
    expect(message).toMatch(refusedBundled);
    noLeak(message);
  });

  it('ABUSE: a REDIS_QUEUE_URL naming another Redis is refused too; an unset one means "use REDIS_URL"', () => {
    const message = redisUrlProductionProblem('REDIS_QUEUE_URL', `redis://crewflow:${HEX}@rab-redis-queue:6379`, ON);
    expect(message).toMatch(/REDIS_QUEUE_URL does not name the bundled Redis/);
    noLeak(message);
    expect(redisUrlProductionProblem('REDIS_QUEUE_URL', undefined, ON)).toBeNull();
    expect(redisUrlProductionProblem('REDIS_QUEUE_URL', '  ', ON)).toBeNull();
    expect(redisUrlProductionProblem('REDIS_QUEUE_URL', GOOD, ON)).toBeNull();
  });

  it('ABUSE: the marker with any value other than "true" is refused (never read as "off")', () => {
    for (const value of ['', 'false', '0', 'TRUE', ' true', 'true ', 'yes']) {
      const message = redisUrlProductionProblem('REDIS_URL', GOOD, { [BUNDLED_REDIS_MARKER]: value });
      expect({ value, message }).toEqual({ value, message: expect.stringMatching(/CREWFLOW_BUNDLED_REDIS must be exactly "true"/) });
    }
  });

  it('the marker unset leaves the general production rules unchanged (a deploy with its own Redis)', () => {
    expect(bundledRedisUrlProblem('REDIS_URL', `redis://crewflow:${HEX}@10.0.0.5:6379`, {})).toBeNull();
    expect(redisUrlProductionProblem('REDIS_URL', `redis://crewflow:${HEX}@10.0.0.5:6379`, {})).toBeNull();
    expect(redisUrlProductionProblem('REDIS_URL', `rediss://u:${HEX}@redis.example.com:6380`)).toBeNull();
  });

  it('the general rules still apply with the marker set: the shape rule runs first', () => {
    expect(redisUrlProductionProblem('REDIS_URL', ` ${GOOD}`, ON)).not.toMatch(refusedBundled);
    expect(redisUrlProductionProblem('REDIS_URL', ` ${GOOD}`, ON)).not.toBeNull();
  });
});
