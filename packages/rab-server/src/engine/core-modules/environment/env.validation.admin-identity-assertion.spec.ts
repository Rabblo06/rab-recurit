import { validate } from './env.validation';

/** A made-up APP_SECRET that passes the production key-strength check, built at runtime (no secret-looking literal). */
const TEST_APP_SECRET = String.fromCharCode(...Array.from({ length: 48 }, (_, i) => 97 + (i % 16)));

/** Admin sign-in like Twenty, PR 7: the platform-admin identity proxy settings at boot. All or nothing, names only. */
const validEnv = {
  DATABASE_URL: 'postgres://rab:rab@localhost:5432/rab',
  REDIS_URL: 'redis://localhost:6379',
  APP_SECRET: 'a'.repeat(32),
};

const productionEnv = {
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
  DATABASE_URL: undefined,
  AUTH_MFA_ENFORCE_PLATFORM_ADMIN: 'true',
};

const proxy = {
  SERVER_ADMIN_IDENTITY_ASSERTION_HEADER: 'Cf-Access-Jwt-Assertion',
  SERVER_ADMIN_IDENTITY_ASSERTION_JWKS_URL: 'https://team.cloudflareaccess.com/cdn-cgi/access/certs',
  SERVER_ADMIN_IDENTITY_ASSERTION_ISSUER: 'https://team.cloudflareaccess.com',
  SERVER_ADMIN_IDENTITY_ASSERTION_AUDIENCE: 'aud-tag',
};

describe('validate: SERVER_ADMIN_IDENTITY_ASSERTION_*', () => {
  it('off by default: none set boots, and so do four empty values', () => {
    expect(() => validate(validEnv)).not.toThrow();
    expect(() => validate({ ...validEnv, ...Object.fromEntries(Object.keys(proxy).map((k) => [k, ''])) })).not.toThrow();
  });

  it('all four set boots, in development and in production', () => {
    expect(validate({ ...validEnv, ...proxy }).SERVER_ADMIN_IDENTITY_ASSERTION_HEADER).toBe('Cf-Access-Jwt-Assertion');
    expect(() => validate({ ...validEnv, ...productionEnv, ...proxy, NODE_ENV: 'production' })).not.toThrow();
  });

  it.each(Object.keys(proxy))('a partial set (%s missing) refuses to boot, naming the missing variable and no value', (missing) => {
    const env = { ...validEnv, ...proxy, [missing]: undefined };
    expect(() => validate(env)).toThrow(new RegExp(`all or nothing.*Missing: ${missing}`));
    try {
      validate(env);
    } catch (error) {
      for (const value of Object.values(proxy)) expect((error as Error).message).not.toContain(value);
    }
  });

  it('production: an http or localhost key URL refuses to boot (any production signal)', () => {
    for (const url of ['http://team.cloudflareaccess.com/certs', 'https://localhost/certs', 'http://127.0.0.1:9999/certs']) {
      for (const signal of [{ NODE_ENV: 'production' }, { NODE_ENV: 'production', RAB_RUNTIME_ENV: 'production' }]) {
        expect(() => validate({ ...validEnv, ...productionEnv, ...proxy, SERVER_ADMIN_IDENTITY_ASSERTION_JWKS_URL: url, ...signal })).toThrow(/JWKS_URL must be an https/);
      }
    }
  });

  it('development: a localhost http mock is allowed; a remote http URL is not', () => {
    expect(() => validate({ ...validEnv, ...proxy, SERVER_ADMIN_IDENTITY_ASSERTION_JWKS_URL: 'http://127.0.0.1:9999/certs' })).not.toThrow();
    expect(() => validate({ ...validEnv, ...proxy, SERVER_ADMIN_IDENTITY_ASSERTION_JWKS_URL: 'http://team.cloudflareaccess.com/certs' })).toThrow(/JWKS_URL must be https/);
  });

  it('a header the API already uses, or a malformed header name, refuses to boot', () => {
    for (const header of ['Authorization', 'Cookie', 'X-Forwarded-For', 'X-Client-Capabilities', 'X-Inspect-Session-Id']) {
      expect(() => validate({ ...validEnv, ...proxy, SERVER_ADMIN_IDENTITY_ASSERTION_HEADER: header })).toThrow(/already uses/);
    }
    for (const header of ['Cf Access', 'cf_access', '-leading']) {
      expect(() => validate({ ...validEnv, ...proxy, SERVER_ADMIN_IDENTITY_ASSERTION_HEADER: header })).toThrow(/plain header name/);
    }
  });

  it('credentials in the key URL refuse to boot', () => {
    expect(() => validate({ ...validEnv, ...proxy, SERVER_ADMIN_IDENTITY_ASSERTION_JWKS_URL: 'https://user:pw@team.cloudflareaccess.com/certs' })).toThrow(/user name or password/);
  });
});
