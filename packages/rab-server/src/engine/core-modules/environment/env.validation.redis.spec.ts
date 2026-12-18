import { redisProductionProblems, redisProductionWarnings, validate } from './env.validation';

/**
 * Step 6 (Redis set up properly), item 3, owner decisions 5c / 5d (2026-12-18): a production runtime refuses REDIS_URL /
 * REDIS_QUEUE_URL when the host is public (not a Compose service name, loopback, RFC 1918 or link-local) and the URL is not
 * password + rediss:// with certificate checking. A private host without a password only WARNS. The refusal names the
 * variable and the rule only: never the URL, the host or the password.
 */

/** A made-up APP_SECRET that passes the production key-strength check, built at runtime (no secret-looking literal). */
const TEST_APP_SECRET = String.fromCharCode(...Array.from({ length: 48 }, (_, i) => 97 + (i % 16)));
/** Made-up credential pieces, assembled at runtime; asserted absent from every refusal. */
const PASSWORD = ['canary', 'redis', 'pw', '7f3a'].join('-');
const PUBLIC_HOST = 'cache.canary-provider.example.net';

const productionEnv = {
  NODE_ENV: 'production',
  EMAIL_DRIVER: 'RESEND',
  STORAGE_DRIVER: 'S3',
  S3_BUCKET: 'bucket',
  S3_REGION: 'auto',
  S3_ACCESS_KEY_ID: 'key-id',
  S3_SECRET_ACCESS_KEY: 'secret',
  S3_ENDPOINT: 'https://s3.example.com',
  APP_URL: 'https://app.example.com',
  ACCOUNTS_URL: 'https://accounts.example.com',
  CORS_ORIGINS: 'https://app.example.com',
  TRUSTED_PROXY_CIDRS: '10.0.12.7/32',
  APP_SECRET: TEST_APP_SECRET,
  PG_DATABASE_URL: 'postgres://rab:rab@db.example.com:5432/rab?sslmode=verify-full',
  AUTH_MFA_ENFORCE_PLATFORM_ADMIN: 'true',
};

function messageOf(env: Record<string, string>): string {
  try {
    validate(env);
    return '';
  } catch (error) {
    return (error as Error).message;
  }
}

function expectNoSecretOrHost(message: string): void {
  expect(message).not.toContain(PASSWORD);
  expect(message).not.toContain(PUBLIC_HOST);
  expect(message).not.toMatch(/rediss?:\/\/[A-Za-z0-9[]/); // a scheme is named as a rule ("rediss:// for a remote host"), never a URL
  expect(message).not.toContain('203.0.113.9');
}

describe('Step 6: production Redis URL rules (env.validation.ts)', () => {
  describe('refusals', () => {
    it('refuses a passwordless REDIS_URL on a host that is not private', () => {
      for (const url of [`redis://${PUBLIC_HOST}:6379`, 'redis://203.0.113.9:6379', `rediss://${PUBLIC_HOST}:6380`]) {
        const message = messageOf({ ...productionEnv, REDIS_URL: url });
        expect(message).toMatch(/^Invalid environment configuration for production:/);
        expect(message).toMatch(/REDIS_URL points at a public Redis host .* carries no password/);
        expectNoSecretOrHost(message);
      }
    });

    it('refuses a password over plain redis:// to a host that is not private (TLS required)', () => {
      const message = messageOf({ ...productionEnv, REDIS_URL: `redis://crewflow:${PASSWORD}@${PUBLIC_HOST}:6379` });
      expect(message).toMatch(/REDIS_URL points at a public Redis host over plain redis:\/\/.*use rediss:\/\/ \(lower case; TLS with certificate checking\)/);
      expectNoSecretOrHost(message);
    });

    it('applies the same rules to REDIS_QUEUE_URL when it is set', () => {
      const message = messageOf({ ...productionEnv, REDIS_URL: 'redis://rab-redis:6379', REDIS_QUEUE_URL: `redis://${PUBLIC_HOST}:6379` });
      expect(message).toMatch(/REDIS_QUEUE_URL points at a public Redis host/);
      expect(message).not.toMatch(/REDIS_URL points/);
      expectNoSecretOrHost(message);
    });

    it('a half-declared production (RAB_RUNTIME_ENV or DB_TARGET says production) refuses too', () => {
      const dev = { REDIS_URL: `redis://${PUBLIC_HOST}:6379`, APP_SECRET: 'a'.repeat(32), PG_DATABASE_URL: 'postgres://rab:rab@db.example.com:5432/rab?sslmode=verify-full', NODE_ENV: 'development', AUTH_MFA_ENFORCE_PLATFORM_ADMIN: 'true' };
      const signals: Array<Record<string, string>> = [{ RAB_RUNTIME_ENV: 'production' }, { DB_TARGET: 'production' }];
      for (const signal of signals) {
        const message = messageOf({ ...dev, ...signal });
        expect(message).toMatch(/^Invalid environment configuration for production:/);
        expect(message).toMatch(/REDIS_URL points at a public Redis host/);
        expectNoSecretOrHost(message);
      }
    });

    it('refuses a value that is not a redis:// or rediss:// URL in every environment, by name only', () => {
      const dev = { APP_SECRET: 'a'.repeat(32), DATABASE_URL: 'postgres://rab:rab@localhost:5432/rab', NODE_ENV: 'development' };
      const bad = `http://user:${PASSWORD}@${PUBLIC_HOST}:6379`;
      for (const env of [{ ...dev, REDIS_URL: bad }, { ...dev, REDIS_URL: 'redis://localhost:6379', REDIS_QUEUE_URL: bad }, { ...dev, REDIS_URL: `not a url ${PASSWORD}` }]) {
        const message = messageOf(env);
        expect(message).toMatch(/(REDIS_URL|REDIS_QUEUE_URL) must be a redis:\/\/ or rediss:\/\/ URL\./);
        expect(message).not.toContain(PASSWORD);
        expect(message).not.toContain(PUBLIC_HOST);
      }
    });
  });

  describe('passes', () => {
    it('accepts a passwordless REDIS_URL on a private host (Compose service name, loopback, RFC 1918, link-local), with a boot warning', () => {
      for (const url of ['redis://rab-redis:6379', 'redis://localhost:6379', 'redis://127.0.0.1:6379', 'redis://[::1]:6379', 'redis://10.1.2.3:6379', 'redis://172.20.0.5:6379', 'redis://192.168.1.10:6379', 'redis://169.254.3.4:6379', 'redis://[fe80::7]:6379']) {
        expect(messageOf({ ...productionEnv, REDIS_URL: url })).toBe('');
        expect(redisProductionWarnings({ ...productionEnv, REDIS_URL: url })).toEqual([expect.stringMatching(/^REDIS_URL carries no password/)]);
      }
    });

    it('warns only in a production runtime, and not for a 32+ character password', () => {
      expect(redisProductionWarnings({ NODE_ENV: 'development', REDIS_URL: 'redis://rab-redis:6379' })).toEqual([]);
      expect(redisProductionWarnings({ ...productionEnv, REDIS_URL: `redis://:${'x'.repeat(64)}@rab-redis:6379` })).toEqual([]);
      expect(redisProductionWarnings({ RAB_RUNTIME_ENV: 'production', REDIS_URL: 'redis://rab-redis:6379', REDIS_QUEUE_URL: 'redis://:short@rab-redis-q:6379' })).toHaveLength(2);
    });

    it('refuses a public rediss:// Redis while NODE_TLS_REJECT_UNAUTHORIZED=0 switches certificate checking off', () => {
      const message = messageOf({ ...productionEnv, REDIS_URL: `rediss://crewflow:${PASSWORD}@${PUBLIC_HOST}:6380`, NODE_TLS_REJECT_UNAUTHORIZED: '0' });
      expect(message).toMatch(/REDIS_URL points at a public Redis host while NODE_TLS_REJECT_UNAUTHORIZED=0/);
      expectNoSecretOrHost(message);
    });

    it('accepts rediss:// with a password on a host that is not private, and a private queue Redis', () => {
      expect(messageOf({ ...productionEnv, REDIS_URL: `rediss://crewflow:${PASSWORD}@${PUBLIC_HOST}:6380` })).toBe('');
      expect(messageOf({ ...productionEnv, REDIS_URL: 'redis://rab-redis:6379', REDIS_QUEUE_URL: 'redis://rab-redis-queue:6379' })).toBe('');
    });

    it('development and test are not subject to the production rule', () => {
      expect(messageOf({ REDIS_URL: `redis://${PUBLIC_HOST}:6379`, APP_SECRET: 'a'.repeat(32), DATABASE_URL: 'postgres://rab:rab@localhost:5432/rab', NODE_ENV: 'development' })).toBe('');
    });
  });

  describe('redisProductionProblems (pure)', () => {
    it('checks REDIS_QUEUE_URL only when it is set', () => {
      expect(redisProductionProblems({ REDIS_URL: 'redis://rab-redis:6379', REDIS_QUEUE_URL: '' })).toEqual([]);
      expect(redisProductionProblems({ REDIS_URL: 'redis://rab-redis:6379', REDIS_QUEUE_URL: undefined })).toEqual([]);
      expect(redisProductionProblems({ REDIS_URL: `redis://${PUBLIC_HOST}`, REDIS_QUEUE_URL: `redis://${PUBLIC_HOST}` })).toHaveLength(2);
    });
  });
});
