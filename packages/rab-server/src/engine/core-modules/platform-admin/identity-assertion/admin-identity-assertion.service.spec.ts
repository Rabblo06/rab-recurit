import { ForbiddenException, HttpException, ServiceUnavailableException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHmac, generateKeyPairSync, type KeyObject } from 'node:crypto';

import type { AuditService } from '../../audit/audit.service';
import type { EnvironmentService } from '../../environment/environment.service';
import type { TenantContextService } from '../../tenant/tenant-context.service';
import {
  ADMIN_ASSERTION_KEYS_FETCH_TIMEOUT_MS,
  ADMIN_ASSERTION_KEYS_MAX_AGE_MS,
  ADMIN_ASSERTION_KEYS_MAX_BYTES,
  ADMIN_ASSERTION_KEYS_MIN_REFETCH_MS,
  ADMIN_ASSERTION_REFUSAL_AUDIT_INTERVAL_MS,
  ADMIN_ASSERTION_REFUSAL_AUDIT_TIMEOUT_MS,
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
  SERVER_ADMIN_IDENTITY_ASSERTION_HEADER: 'Cf-Access-Jwt-Assertion',
  SERVER_ADMIN_IDENTITY_ASSERTION_JWKS_URL: JWKS_URL,
  SERVER_ADMIN_IDENTITY_ASSERTION_ISSUER: ISSUER,
  SERVER_ADMIN_IDENTITY_ASSERTION_AUDIENCE: AUDIENCE,
};

function harness(values: Record<string, string | undefined> = ON, opts: { keys?: unknown[]; email?: string | null; dbFails?: boolean; auditFails?: 'throw' | 'hang' } = {}) {
  const env = { get: jest.fn((name: string) => values[name]) } as unknown as EnvironmentService;
  const query = jest.fn(async () => {
    if (opts.dbFails) throw new Error('connection terminated');
    return opts.email === null ? [] : [{ email: opts.email ?? ADMIN_EMAIL }];
  });
  const tenantContext = { runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => unknown) => fn({ query })) } as unknown as TenantContextService;
  const record = jest.fn(async (..._args: unknown[]) => {
    if (opts.auditFails === 'throw') throw new Error('audit insert failed');
    if (opts.auditFails === 'hang') await new Promise(() => undefined);
  });
  const audit = { record } as unknown as AuditService;
  const service = new AdminIdentityAssertionService(env, tenantContext, audit);
  let document: unknown = { keys: opts.keys ?? [jwk(rsa.publicKey, 'rsa-1'), jwk(ec.publicKey, 'ec-1')] };
  const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(JSON.stringify(document), { status: 200 }));
  const check = (headers: Record<string, string | string[] | undefined>, actor = ADMIN) => service.check(headers, actor);
  const outcome = async (headers: Record<string, string | string[] | undefined>, actor = ADMIN): Promise<number | 'verified' | 'not_required'> => {
    try {
      return (await check(headers, actor)).verdict;
    } catch (error) {
      if (error instanceof HttpException) return error.getStatus();
      throw error;
    }
  };
  return { service, check, outcome, fetchMock, query, tenantContext, record, setDocument: (d: unknown) => (document = d) };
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
      await expect(h.check({})).resolves.toEqual({ verdict: 'not_required' });
      await expect(h.check({ [HEADER]: 'garbage' })).resolves.toEqual({ verdict: 'not_required' });
      expect(h.fetchMock).not.toHaveBeenCalled();
      expect(h.query).not.toHaveBeenCalled();
    });

    it('empty values (compose `${X:-}`) count as unset', async () => {
      const h = harness({ SERVER_ADMIN_IDENTITY_ASSERTION_HEADER: '', SERVER_ADMIN_IDENTITY_ASSERTION_JWKS_URL: '  ' });
      expect(h.service.enabled).toBe(false);
      await expect(h.check({})).resolves.toEqual({ verdict: 'not_required' });
    });
  });

  describe('option on', () => {
    it('the right assertion is accepted (email compared case-insensitively, read from the database)', async () => {
      const h = harness();
      expect(h.service.enabled).toBe(true);
      await expect(h.check({ [HEADER]: valid() })).resolves.toMatchObject({ verdict: 'verified' });
      expect(h.fetchMock).toHaveBeenCalledTimes(1);
      expect(h.fetchMock.mock.calls[0]![0]).toBe(JWKS_URL);
      expect(h.fetchMock.mock.calls[0]![1]).toMatchObject({ redirect: 'error' });
      expect(h.query).toHaveBeenCalledWith(expect.stringContaining('FROM core."user" WHERE id = $1 AND deleted_at IS NULL'), [ADMIN.userId]);
    });

    it('an ES256 assertion from a P-256 key is accepted too', async () => {
      const h = harness();
      await expect(h.check({ [HEADER]: sign({ email: ADMIN_EMAIL }, { key: ec.privateKey, kid: 'ec-1', algorithm: 'ES256' }) })).resolves.toMatchObject({ verdict: 'verified' });
    });

    it('a user who is not a platform admin is never asked for one (no fetch, no read)', async () => {
      const h = harness();
      await expect(h.check({}, { ...ADMIN, isPlatformAdmin: false })).resolves.toEqual({ verdict: 'not_required' });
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

  describe('#509 review fixes', () => {
    it('the verified result carries the assertion’s exp (a stream ends by then)', async () => {
      const h = harness();
      const token = sign({ email: ADMIN_EMAIL }, { expiresIn: 120 });
      const exp = (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { exp: number }).exp;
      await expect(h.check({ [HEADER]: token })).resolves.toEqual({ verdict: 'verified', expiresAtMs: exp * 1000 });
    });

    it('L3: U+212A KELVIN SIGN in place of k is refused (only A-Z fold; Unicode folding would turn it into k)', async () => {
      expect('\u212A'.toLowerCase()).toBe('k'); // the trap the old comparison fell into
      const h = harness(ON, { email: 'kelvin@example.test' });
      expect(await h.outcome({ [HEADER]: sign({ email: '\u212Aelvin@example.test' }) })).toBe(403);
      expect(await harness(ON, { email: 'kelvin@example.test' }).outcome({ [HEADER]: sign({ email: 'Kelvin@Example.test' }) })).toBe('verified');
    });

    it.each<[string, Record<string, unknown>]>([
      ['L3: a padded email (no trim)', { email: ' admin.one@example.test ' }],
      ['L3: email_verified false', { email: ADMIN_EMAIL, email_verified: false }],
      ['L3: email_verified as a string', { email: ADMIN_EMAIL, email_verified: 'true' }],
    ])('%s → 403', async (_name, claims) => {
      const h = harness();
      expect(await h.outcome({ [HEADER]: sign(claims) })).toBe(403);
    });

    it('L3: email_verified true is accepted; ASCII case still folds', async () => {
      const h = harness();
      await expect(h.check({ [HEADER]: sign({ email: 'ADMIN.ONE@EXAMPLE.TEST', email_verified: true }) })).resolves.toMatchObject({ verdict: 'verified' });
    });

    it('item 8: a header naming a `crit` extension is refused before any key is fetched', async () => {
      const h = harness();
      const signed = sign({ email: ADMIN_EMAIL });
      const [, body, sig] = signed.split('.');
      const withCrit = `${b64({ alg: 'RS256', typ: 'JWT', kid: 'rsa-1', crit: ['exp'], exp: 1 })}.${body}.${sig}`;
      expect(await h.outcome({ [HEADER]: withCrit })).toBe(403);
      expect(h.fetchMock).not.toHaveBeenCalled();
    });

    it('item 8: a key set with a duplicate kid is unusable → 503', async () => {
      const h = harness(ON, { keys: [jwk(rsa.publicKey, 'rsa-1'), jwk(otherRsa.publicKey, 'rsa-1')] });
      expect(await h.outcome({ [HEADER]: valid() })).toBe(503);
    });

    it('item 7: an unknown kid while the refetch fails → 503 (could not check), not 403', async () => {
      const h = harness();
      await expect(h.check({ [HEADER]: valid() })).resolves.toMatchObject({ verdict: 'verified' });
      h.fetchMock.mockImplementation(async () => {
        throw new TypeError('fetch failed');
      });
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + ADMIN_ASSERTION_KEYS_MIN_REFETCH_MS + 1);
      const unknown = sign({ email: ADMIN_EMAIL }, { key: otherRsa.privateKey, kid: 'rotated-2' });
      expect(await h.outcome({ [HEADER]: unknown })).toBe(503);
      // Inside the refetch floor the latest attempt is still the failed one: still 503. A known kid keeps working.
      expect(await h.outcome({ [HEADER]: unknown })).toBe(503);
      expect(await h.outcome({ [HEADER]: valid() })).toBe('verified');
    });

    it('L2: a key set larger than the cap is refused by BYTES (multi-byte text), and an endless stream is cancelled → 503', async () => {
      // 1) Under the cap in UTF-16 units but over it in bytes: three-byte characters.
      const h1 = harness();
      const big = JSON.stringify({ keys: [jwk(rsa.publicKey, 'rsa-1')], pad: '\u20ac'.repeat(Math.ceil(ADMIN_ASSERTION_KEYS_MAX_BYTES / 3) + 10) });
      expect(big.length).toBeLessThan(ADMIN_ASSERTION_KEYS_MAX_BYTES);
      h1.fetchMock.mockImplementation(async () => new Response(big, { status: 200 }));
      expect(await h1.outcome({ [HEADER]: valid() })).toBe(503);

      // 2) A body that never ends: read chunk by chunk and cancelled once past the cap.
      const h2 = harness();
      let pulled = 0;
      let cancelled = false;
      h2.fetchMock.mockImplementation(async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulled += 1;
              controller.enqueue(new Uint8Array(16 * 1024).fill(32));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200 },
        ),
      );
      expect(await h2.outcome({ [HEADER]: valid() })).toBe(503);
      expect(cancelled).toBe(true);
      expect(pulled).toBeLessThanOrEqual(ADMIN_ASSERTION_KEYS_MAX_BYTES / (16 * 1024) + 2);

      // 3) A declared Content-Length over the cap is refused before reading.
      const h3 = harness();
      // A VALID key set (it would verify without the precheck), declared larger than the cap: refused before reading.
      const validSet = JSON.stringify({ keys: [jwk(rsa.publicKey, 'rsa-1')] });
      h3.fetchMock.mockImplementation(async () => new Response(validSet, { status: 200, headers: { 'content-length': String(ADMIN_ASSERTION_KEYS_MAX_BYTES + 1) } }));
      expect(await h3.outcome({ [HEADER]: valid() })).toBe(503);
      const h4 = harness(); // the same set with an honest Content-Length is accepted
      h4.fetchMock.mockImplementation(async () => new Response(validSet, { status: 200, headers: { 'content-length': String(Buffer.byteLength(validSet)) } }));
      expect(await h4.outcome({ [HEADER]: valid() })).toBe('verified');
    });

    it('item 7: the fetch is bounded by a 5 s timeout signal; a fetch that times out → 503', async () => {
      const controller = new AbortController();
      const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
      const h = harness();
      h.fetchMock.mockImplementation(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            (init as RequestInit).signal!.addEventListener('abort', () => reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')));
          }),
      );
      const run = h.outcome({ [HEADER]: valid() });
      await Promise.resolve();
      expect(timeout).toHaveBeenCalledWith(ADMIN_ASSERTION_KEYS_FETCH_TIMEOUT_MS);
      expect(ADMIN_ASSERTION_KEYS_FETCH_TIMEOUT_MS).toBe(5_000);
      controller.abort();
      expect(await run).toBe(503);
    });

    describe('L5: every refusal is audited (reason code and user id only), at most once per admin and reason per minute', () => {
      it('one refusal → one audit row with the reason, no token and no email; repeats inside the interval add none', async () => {
        const h = harness();
        const token = sign({ email: 'someone.else@example.test' });
        expect(await h.outcome({ [HEADER]: token })).toBe(403);
        expect(h.record).toHaveBeenCalledTimes(1);
        const [, ctx, action, opts] = h.record.mock.calls[0]!;
        expect(ctx).toEqual({ organisationId: ADMIN.organisationId, userId: ADMIN.userId });
        expect(action).toBe('admin.identity_assertion_refused');
        expect(opts).toEqual({ metadata: { reason: 'EMAIL_MISMATCH' } });
        const written = JSON.stringify(h.record.mock.calls[0]!.slice(1));
        expect(written).not.toContain(token);
        expect(written).not.toContain('someone.else');
        expect(written).not.toContain(ADMIN_EMAIL.toLowerCase());

        expect(await h.outcome({ [HEADER]: token })).toBe(403);
        expect(h.record).toHaveBeenCalledTimes(1);
        // Another reason is its own row; after the interval the same reason is recorded again.
        expect(await h.outcome({})).toBe(403);
        expect(h.record).toHaveBeenCalledTimes(2);
        jest.spyOn(Date, 'now').mockReturnValue(Date.now() + ADMIN_ASSERTION_REFUSAL_AUDIT_INTERVAL_MS + 1);
        expect(await h.outcome({ [HEADER]: token })).toBe(403);
        expect(h.record).toHaveBeenCalledTimes(3);
      });

      it('#509 re-review L1: 20 concurrent refusals for the same admin and reason write ONE row', async () => {
        const h = harness();
        const outcomes = await Promise.all(Array.from({ length: 20 }, () => h.outcome({})));
        expect(outcomes).toEqual(Array(20).fill(403));
        expect(h.record).toHaveBeenCalledTimes(1);
      });

      it('a write that times out keeps the claim (no second row while it is pending) and gives it back if it then fails', async () => {
        jest.useFakeTimers();
        try {
          let failWrite: (error: Error) => void = () => undefined;
          const h = harness();
          h.record.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => (failWrite = reject)));
          const first = h.outcome({});
          await jest.advanceTimersByTimeAsync(ADMIN_ASSERTION_REFUSAL_AUDIT_TIMEOUT_MS + 1);
          expect(await first).toBe(403);
          expect(await h.outcome({})).toBe(403);
          expect(h.record).toHaveBeenCalledTimes(1); // still claimed by the pending write
          failWrite(new Error('insert failed late'));
          await jest.advanceTimersByTimeAsync(0);
          expect(await h.outcome({})).toBe(403);
          expect(h.record).toHaveBeenCalledTimes(2); // given back, so the next refusal is recorded
        } finally {
          jest.useRealTimers();
        }
      });

      it('a failed audit write still refuses with the same 403 (and is retried on the next refusal)', async () => {
        const h = harness(ON, { auditFails: 'throw' });
        const run = h.check({});
        await expect(run).rejects.toBeInstanceOf(ForbiddenException);
        await run.catch((error: ForbiddenException) => expect(error.getResponse()).toEqual(ADMIN_IDENTITY_ASSERTION_REQUIRED_BODY));
        expect(await h.outcome({})).toBe(403);
        expect(h.record).toHaveBeenCalledTimes(2);
      });

      it('an audit write that hangs is bounded: still the same 403 after the timeout', async () => {
        jest.useFakeTimers();
        try {
          const h = harness(ON, { auditFails: 'hang' });
          const run = h.outcome({});
          await jest.advanceTimersByTimeAsync(ADMIN_ASSERTION_REFUSAL_AUDIT_TIMEOUT_MS + 1);
          expect(await run).toBe(403);
        } finally {
          jest.useRealTimers();
        }
      });

      it('a non-admin is never audited (never checked at all)', async () => {
        const h = harness();
        await h.check({}, { ...ADMIN, isPlatformAdmin: false });
        expect(h.record).not.toHaveBeenCalled();
      });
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
      await expect(h.check({ [HEADER]: valid() })).resolves.toMatchObject({ verdict: 'verified' });
      const unknown = sign({ email: ADMIN_EMAIL }, { key: otherRsa.privateKey, kid: 'rotated-2' });
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + ADMIN_ASSERTION_KEYS_MIN_REFETCH_MS + 1);
      expect(await h.outcome({ [HEADER]: unknown })).toBe(403);
      expect(h.fetchMock).toHaveBeenCalledTimes(2);
      expect(await h.outcome({ [HEADER]: unknown })).toBe(403);
      expect(h.fetchMock).toHaveBeenCalledTimes(2);
    });

    it('a rotated key published at the URL is picked up on the refetch', async () => {
      const h = harness();
      await expect(h.check({ [HEADER]: valid() })).resolves.toMatchObject({ verdict: 'verified' });
      h.setDocument({ keys: [jwk(otherRsa.publicKey, 'rotated-2')] });
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + ADMIN_ASSERTION_KEYS_MIN_REFETCH_MS + 1);
      await expect(h.check({ [HEADER]: sign({ email: ADMIN_EMAIL }, { key: otherRsa.privateKey, kid: 'rotated-2' }) })).resolves.toMatchObject({ verdict: 'verified' });
    });

    it('keys older than the maximum age are not used: refetch fails → 503', async () => {
      const h = harness();
      const start = Date.now();
      await expect(h.check({ [HEADER]: valid() })).resolves.toMatchObject({ verdict: 'verified' });
      jest.spyOn(Date, 'now').mockReturnValue(start + ADMIN_ASSERTION_KEYS_MAX_AGE_MS + 60_000);
      h.fetchMock.mockImplementation(async () => {
        throw new TypeError('fetch failed');
      });
      expect(await h.outcome({ [HEADER]: valid() })).toBe(503);
    });

    it('concurrent requests share one fetch', async () => {
      const h = harness();
      const results = await Promise.all(Array.from({ length: 5 }, () => h.check({ [HEADER]: valid() })));
      expect(results.map((r) => r.verdict)).toEqual(Array(5).fill('verified'));
      expect(h.fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('an unusable configuration at runtime (boot normally refuses it first)', () => {
    it('a partial set refuses every platform-admin request (403) and is never treated as off', async () => {
      const h = harness({ SERVER_ADMIN_IDENTITY_ASSERTION_HEADER: 'Cf-Access-Jwt-Assertion' });
      expect(h.service.enabled).toBe(true);
      expect(await h.outcome({ [HEADER]: valid() })).toBe(403);
      await expect(h.check({}, { ...ADMIN, isPlatformAdmin: false })).resolves.toEqual({ verdict: 'not_required' });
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
        // A 1024-bit RSA public key built from its parts (no weak key is generated): the set must skip it.
        { kty: 'RSA', n: Buffer.alloc(128, 0xc5).toString('base64url'), e: 'AQAB', kid: 'short-rsa' },
        jwk(rsa.publicKey, ''),
        null,
        'text',
      ],
    });
    expect([...keys.keys()].sort()).toEqual(['ec-1', 'rsa-1']);
    expect(keys.get('rsa-1')?.algorithm).toBe('RS256');
    expect(keys.get('ec-1')?.algorithm).toBe('ES256');
  });

  it('two entries with the same kid make the whole set unusable (throws), even when one of them would be skipped', () => {
    expect(() => parseSigningKeys({ keys: [jwk(rsa.publicKey, 'k'), jwk(otherRsa.publicKey, 'k')] })).toThrow('duplicate key id');
    expect(() => parseSigningKeys({ keys: [jwk(rsa.publicKey, 'k'), { kty: 'oct', k: 'c2VjcmV0', kid: 'k' }] })).toThrow('duplicate key id');
  });

  it('anything that is not a key set gives no keys', () => {
    for (const document of [null, {}, { keys: 'x' }, [], 'keys']) expect(parseSigningKeys(document).size).toBe(0);
  });
});
