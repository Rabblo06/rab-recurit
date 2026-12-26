import { ForbiddenException, HttpException, ServiceUnavailableException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHmac, generateKeyPairSync, type KeyObject } from 'node:crypto';

import type { EnvironmentService } from '../../environment/environment.service';
import type { TenantContextService } from '../../tenant/tenant-context.service';
import {
  ADMIN_ASSERTION_KEYS_MAX_AGE_MS,
  ADMIN_ASSERTION_KEYS_MIN_REFETCH_MS,
  ADMIN_IDENTITY_ASSERTION_REQUIRED_BODY,
  AdminIdentityAssertionService,
  parseSigningKeys,
} from './admin-identity-assertion.service';

/**
 * Admin sign-in like Twenty, PR 7: AdminIdentityAssertionService with real keys and real signatures (node:crypto +
 * jsonwebtoken through @nestjs/jwt), the JWKS fetch and the database faked. Every refusal is the same 403 body; every
 * "could not check" is 503; nothing is ever let through without every check.
 */
const ISSUER = 'https://crewflow-test.cloudflareaccess.com';
const AUDIENCE = 'aud-tag-0123456789abcdef';
const JWKS_URL = `${ISSUER}/cdn-cgi/access/certs`;
const HEADER = 'cf-access-jwt-assertion';
const ADMIN = { userId: '00000000-0000-4000-8000-0000000000a1', organisationId: '00000000-0000-4000-8000-0000000000b1', isPlatformAdmin: true };
const ADMIN_EMAIL = 'Admin.One@Example.test';

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherRsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });

function jwk(publicKey: KeyObject, kid: string, extra: Record<string, unknown> = {}) {
  return { ...publicKey.export({ format: 'jwk' }), kid, ...extra };
}

const signer = new JwtService();
function sign(
  payload: Record<string, unknown>,
  opts: { key?: KeyObject; kid?: string; algorithm?: 'RS256' | 'ES256'; issuer?: string; audience?: string; expiresIn?: number; noExp?: boolean } = {},
): string {
  return signer.sign(payload, {
    privateKey: (opts.key ?? rsa.privateKey).export({ type: 'pkcs8', format: 'pem' }).toString(),
    algorithm: opts.algorithm ?? 'RS256',
    keyid: opts.kid ?? 'rsa-1',
    issuer: opts.issuer ?? ISSUER,
    audience: opts.audience ?? AUDIENCE,
    ...(opts.noExp ? {} : { expiresIn: opts.expiresIn ?? 300 }),
  });
}

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

const ON = {
  PLATFORM_ADMIN_IDENTITY_ASSERTION_HEADER: 'Cf-Access-Jwt-Assertion',
  PLATFORM_ADMIN_IDENTITY_ASSERTION_JWKS_URL: JWKS_URL,
  PLATFORM_ADMIN_IDENTITY_ASSERTION_ISSUER: ISSUER,
  PLATFORM_ADMIN_IDENTITY_ASSERTION_AUDIENCE: AUDIENCE,
};

function harness(values: Record<string, string | undefined> = ON, opts: { keys?: unknown[]; email?: string | null; dbFails?: boolean } = {}) {
  const env = { get: jest.fn((name: string) => values[name]) } as unknown as EnvironmentService;
  const query = jest.fn(async () => {
    if (opts.dbFails) throw new Error('connection terminated');
    return opts.email === null ? [] : [{ email: opts.email ?? ADMIN_EMAIL }];
  });
  const tenantContext = { runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => unknown) => fn({ query })) } as unknown as TenantContextService;
  const service = new AdminIdentityAssertionService(env, tenantContext);
  let document: unknown = { keys: opts.keys ?? [jwk(rsa.publicKey, 'rsa-1'), jwk(ec.publicKey, 'ec-1')] };
  const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(JSON.stringify(document), { status: 200 }));
  const check = (headers: Record<string, string | string[] | undefined>, actor = ADMIN) => service.check(headers, actor);
  const outcome = async (headers: Record<string, string | string[] | undefined>, actor = ADMIN): Promise<number | 'verified' | 'not_required'> => {
    try {
      return await check(headers, actor);
    } catch (error) {
      if (error instanceof HttpException) return error.getStatus();
      throw error;
    }
  };
  return { service, check, outcome, fetchMock, query, tenantContext, setDocument: (d: unknown) => (document = d) };
}

const valid = () => sign({ email: 'admin.one@example.test' });

afterEach(() => {
  jest.restoreAllMocks();
});

describe('AdminIdentityAssertionService (PR 7, the platform-admin identity proxy)', () => {
  describe('option off (the default)', () => {
    it('nothing changes: no header needed, no key fetch, no database read', async () => {
      const h = harness({});
      expect(h.service.enabled).toBe(false);
      await expect(h.check({})).resolves.toBe('not_required');
      await expect(h.check({ [HEADER]: 'garbage' })).resolves.toBe('not_required');
      expect(h.fetchMock).not.toHaveBeenCalled();
      expect(h.query).not.toHaveBeenCalled();
    });

    it('empty values (compose `${X:-}`) count as unset', async () => {
      const h = harness({ PLATFORM_ADMIN_IDENTITY_ASSERTION_HEADER: '', PLATFORM_ADMIN_IDENTITY_ASSERTION_JWKS_URL: '  ' });
      expect(h.service.enabled).toBe(false);
      await expect(h.check({})).resolves.toBe('not_required');
    });
  });

  describe('option on', () => {
    it('the right assertion is accepted (email compared case-insensitively, read from the database)', async () => {
      const h = harness();
      expect(h.service.enabled).toBe(true);
      await expect(h.check({ [HEADER]: valid() })).resolves.toBe('verified');
      expect(h.fetchMock).toHaveBeenCalledTimes(1);
      expect(h.fetchMock.mock.calls[0]![0]).toBe(JWKS_URL);
      expect(h.fetchMock.mock.calls[0]![1]).toMatchObject({ redirect: 'error' });
      expect(h.query).toHaveBeenCalledWith(expect.stringContaining('FROM core."user" WHERE id = $1 AND deleted_at IS NULL'), [ADMIN.userId]);
    });

    it('an ES256 assertion from a P-256 key is accepted too', async () => {
      const h = harness();
      await expect(h.check({ [HEADER]: sign({ email: ADMIN_EMAIL }, { key: ec.privateKey, kid: 'ec-1', algorithm: 'ES256' }) })).resolves.toBe('verified');
    });

    it('a user who is not a platform admin is never asked for one (no fetch, no read)', async () => {
      const h = harness();
      await expect(h.check({}, { ...ADMIN, isPlatformAdmin: false })).resolves.toBe('not_required');
      expect(h.fetchMock).not.toHaveBeenCalled();
      expect(h.query).not.toHaveBeenCalled();
    });

    it.each<[string, () => Record<string, string | string[] | undefined>]>([
      ['missing assertion', () => ({})],
      ['empty assertion', () => ({ [HEADER]: '' })],
      ['wrong email', () => ({ [HEADER]: sign({ email: 'someone.else@example.test' }) })],
      ['an email that only looks like the admin’s', () => ({ [HEADER]: sign({ email: 'admin.one@example.test.evil.test' }) })],
      ['no email claim', () => ({ [HEADER]: sign({ sub: 'service-token' }) })],
      ['a non-string email claim', () => ({ [HEADER]: sign({ email: ['admin.one@example.test'] }) })],
      ['expired', () => ({ [HEADER]: sign({ email: ADMIN_EMAIL }, { expiresIn: -10 }) })],
      ['no exp at all (would never expire)', () => ({ [HEADER]: sign({ email: ADMIN_EMAIL }, { noExp: true }) })],
      ['not yet valid (nbf in the future)', () => ({ [HEADER]: sign({ email: ADMIN_EMAIL, nbf: Math.floor(Date.now() / 1000) + 600 }) })],
      ['wrong audience', () => ({ [HEADER]: sign({ email: ADMIN_EMAIL }, { audience: 'another-app' }) })],
      ['wrong issuer', () => ({ [HEADER]: sign({ email: ADMIN_EMAIL }, { issuer: 'https://evil.cloudflareaccess.com' }) })],
      ['bad signature (another key, same kid)', () => ({ [HEADER]: sign({ email: ADMIN_EMAIL }, { key: otherRsa.privateKey }) })],
      ['a tampered payload', () => {
        const [head, , sig] = valid().split('.');
        return { [HEADER]: `${head}.${b64({ email: ADMIN_EMAIL, iss: ISSUER, aud: AUDIENCE, exp: Math.floor(Date.now() / 1000) + 3600 })}.${sig}` };
      }],
      ['alg none', () => ({ [HEADER]: `${b64({ alg: 'none', kid: 'rsa-1' })}.${b64({ email: ADMIN_EMAIL, iss: ISSUER, aud: AUDIENCE, exp: Math.floor(Date.now() / 1000) + 300 })}.` })],
      ['HS256 signed with the public key as the secret (algorithm confusion)', () => {
        const pem = rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString();
        const head = b64({ alg: 'HS256', typ: 'JWT', kid: 'rsa-1' });
        const body = b64({ email: ADMIN_EMAIL, iss: ISSUER, aud: AUDIENCE, exp: Math.floor(Date.now() / 1000) + 300 });
        return { [HEADER]: `${head}.${body}.${createHmac('sha256', pem).update(`${head}.${body}`).digest('base64url')}` };
      }],
      ['an RS256 token presented under the EC key id (each key allows one algorithm)', () => ({ [HEADER]: sign({ email: ADMIN_EMAIL }, { kid: 'ec-1' }) })],
      ['no kid', () => ({ [HEADER]: signer.sign({ email: ADMIN_EMAIL }, { privateKey: rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), algorithm: 'RS256', issuer: ISSUER, audience: AUDIENCE, expiresIn: 300 }) })],
      ['not a JWT', () => ({ [HEADER]: 'not-a-jwt' })],
      ['a repeated header (array)', () => ({ [HEADER]: [valid(), valid()] })],
      ['two assertions joined by a comma', () => ({ [HEADER]: `${valid()}, ${valid()}` })],
      ['an oversized header', () => ({ [HEADER]: 'a'.repeat(20_000) })],
      ['the assertion in the Authorization header instead', () => ({ authorization: `Bearer ${valid()}` })],
    ])('%s → 403 ADMIN_IDENTITY_ASSERTION_REQUIRED (one body for every reason)', async (_name, headers) => {
      const h = harness();
      const run = h.check(headers());
      await expect(run).rejects.toBeInstanceOf(ForbiddenException);
      await run.catch((error: ForbiddenException) => expect(error.getResponse()).toEqual(ADMIN_IDENTITY_ASSERTION_REQUIRED_BODY));
    });

    it('the admin’s account cannot be read (deleted) → 403; the database failing → 503, never a pass', async () => {
      expect(await harness(ON, { email: null }).outcome({ [HEADER]: valid() })).toBe(403);
      expect(await harness(ON, { dbFails: true }).outcome({ [HEADER]: valid() })).toBe(503);
    });

    it('the refusal log names the reason and the user id only, never the assertion or an email', async () => {
      const h = harness();
      const logs: string[] = [];
      jest.spyOn((h.service as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation((m: string) => void logs.push(m));
      const token = sign({ email: 'someone.else@example.test' });
      await h.outcome({ [HEADER]: token });
      expect(logs).toEqual([`Platform-admin identity assertion refused: reason=EMAIL_MISMATCH userId=${ADMIN.userId}`]);
      expect(logs.join(' ')).not.toContain(token);
      expect(logs.join(' ')).not.toContain('someone.else');
    });
  });

  describe('signing keys: fail closed', () => {
    it('keys cannot be fetched (network error, HTTP 500, not JSON, no usable key) → 503, never verified', async () => {
      for (const failure of [
        async () => {
          throw new TypeError('fetch failed');
        },
        async () => new Response('oops', { status: 500 }),
        async () => new Response('<html>', { status: 200 }),
        async () => new Response(JSON.stringify({ keys: [{ kty: 'oct', k: 'c2VjcmV0', kid: 'rsa-1' }] }), { status: 200 }),
      ]) {
        const h = harness();
        h.fetchMock.mockImplementation(failure);
        expect(await h.outcome({ [HEADER]: valid() })).toBe(503);
        expect(h.query).not.toHaveBeenCalled();
      }
    });

    it('an unknown key id refetches once (key rotation), then 403; no second fetch inside the refetch floor', async () => {
      const h = harness();
      await expect(h.check({ [HEADER]: valid() })).resolves.toBe('verified');
      const unknown = sign({ email: ADMIN_EMAIL }, { key: otherRsa.privateKey, kid: 'rotated-2' });
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + ADMIN_ASSERTION_KEYS_MIN_REFETCH_MS + 1);
      expect(await h.outcome({ [HEADER]: unknown })).toBe(403);
      expect(h.fetchMock).toHaveBeenCalledTimes(2);
      expect(await h.outcome({ [HEADER]: unknown })).toBe(403);
      expect(h.fetchMock).toHaveBeenCalledTimes(2);
    });

    it('a rotated key published at the URL is picked up on the refetch', async () => {
      const h = harness();
      await expect(h.check({ [HEADER]: valid() })).resolves.toBe('verified');
      h.setDocument({ keys: [jwk(otherRsa.publicKey, 'rotated-2')] });
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + ADMIN_ASSERTION_KEYS_MIN_REFETCH_MS + 1);
      await expect(h.check({ [HEADER]: sign({ email: ADMIN_EMAIL }, { key: otherRsa.privateKey, kid: 'rotated-2' }) })).resolves.toBe('verified');
    });

    it('keys older than the maximum age are not used: refetch fails → 503', async () => {
      const h = harness();
      const start = Date.now();
      await expect(h.check({ [HEADER]: valid() })).resolves.toBe('verified');
      jest.spyOn(Date, 'now').mockReturnValue(start + ADMIN_ASSERTION_KEYS_MAX_AGE_MS + 60_000);
      h.fetchMock.mockImplementation(async () => {
        throw new TypeError('fetch failed');
      });
      expect(await h.outcome({ [HEADER]: valid() })).toBe(503);
    });

    it('concurrent requests share one fetch', async () => {
      const h = harness();
      const results = await Promise.all(Array.from({ length: 5 }, () => h.check({ [HEADER]: valid() })));
      expect(results).toEqual(Array(5).fill('verified'));
      expect(h.fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('an unusable configuration at runtime (boot normally refuses it first)', () => {
    it('a partial set refuses every platform-admin request (403) and is never treated as off', async () => {
      const h = harness({ PLATFORM_ADMIN_IDENTITY_ASSERTION_HEADER: 'Cf-Access-Jwt-Assertion' });
      expect(h.service.enabled).toBe(true);
      expect(await h.outcome({ [HEADER]: valid() })).toBe(403);
      await expect(h.check({}, { ...ADMIN, isPlatformAdmin: false })).resolves.toBe('not_required');
      expect(h.fetchMock).not.toHaveBeenCalled();
    });
  });

  it('a ServiceUnavailableException is what "could not check" means (clients keep the session on 503)', async () => {
    const h = harness();
    h.fetchMock.mockImplementation(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(h.check({ [HEADER]: valid() })).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

describe('parseSigningKeys', () => {
  it('keeps RSA and P-256 public signing keys by kid; skips private, symmetric, other curves, wrong use/alg, short RSA and broken entries', () => {
    const p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' });
    const keys = parseSigningKeys({
      keys: [
        jwk(rsa.publicKey, 'rsa-1'),
        jwk(ec.publicKey, 'ec-1', { alg: 'ES256', use: 'sig' }),
        { ...rsa.privateKey.export({ format: 'jwk' }), kid: 'private' },
        { kty: 'oct', k: 'c2VjcmV0', kid: 'symmetric' },
        jwk(p384.publicKey, 'p384'),
        jwk(rsa.publicKey, 'enc', { use: 'enc' }),
        jwk(rsa.publicKey, 'wrong-alg', { alg: 'HS256' }),
        { kty: 'RSA', n: '!!', e: 'AQAB', kid: 'broken' },
        jwk(generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey, 'short-rsa'),
        jwk(rsa.publicKey, ''),
        null,
        'text',
      ],
    });
    expect([...keys.keys()].sort()).toEqual(['ec-1', 'rsa-1']);
    expect(keys.get('rsa-1')?.algorithm).toBe('RS256');
    expect(keys.get('ec-1')?.algorithm).toBe('ES256');
  });

  it('anything that is not a key set gives no keys', () => {
    for (const document of [null, {}, { keys: 'x' }, [], 'keys']) expect(parseSigningKeys(document).size).toBe(0);
  });
});
