import { adminIdentityAssertionConfigProblems, readAdminIdentityAssertionConfig } from './admin-identity-assertion.config';

const all = {
  PLATFORM_ADMIN_IDENTITY_ASSERTION_HEADER: ' Cf-Access-Jwt-Assertion ',
  PLATFORM_ADMIN_IDENTITY_ASSERTION_JWKS_URL: 'https://team.cloudflareaccess.com/cdn-cgi/access/certs',
  PLATFORM_ADMIN_IDENTITY_ASSERTION_ISSUER: 'https://team.cloudflareaccess.com',
  PLATFORM_ADMIN_IDENTITY_ASSERTION_AUDIENCE: 'aud-tag',
};

describe('admin identity assertion configuration (PR 7)', () => {
  it('off when nothing (or only empty strings / non-strings) is set', () => {
    expect(readAdminIdentityAssertionConfig({}, true)).toEqual({ state: 'off' });
    expect(readAdminIdentityAssertionConfig({ PLATFORM_ADMIN_IDENTITY_ASSERTION_HEADER: '  ', PLATFORM_ADMIN_IDENTITY_ASSERTION_ISSUER: 7 }, true)).toEqual({ state: 'off' });
    expect(adminIdentityAssertionConfigProblems({}, true)).toEqual([]);
  });

  it('on with all four: trimmed, the header lower-cased as Node exposes it', () => {
    expect(readAdminIdentityAssertionConfig(all, true)).toEqual({
      state: 'on',
      config: { header: 'cf-access-jwt-assertion', jwksUrl: all.PLATFORM_ADMIN_IDENTITY_ASSERTION_JWKS_URL, issuer: all.PLATFORM_ADMIN_IDENTITY_ASSERTION_ISSUER, audience: 'aud-tag' },
    });
  });

  it('a partial or unusable set is "invalid", never "off" (the service then refuses every platform-admin request)', () => {
    expect(readAdminIdentityAssertionConfig({ PLATFORM_ADMIN_IDENTITY_ASSERTION_AUDIENCE: 'aud-tag' }, false)).toEqual({ state: 'invalid' });
    expect(readAdminIdentityAssertionConfig({ ...all, PLATFORM_ADMIN_IDENTITY_ASSERTION_JWKS_URL: 'http://team.example/certs' }, true)).toEqual({ state: 'invalid' });
    expect(readAdminIdentityAssertionConfig({ ...all, PLATFORM_ADMIN_IDENTITY_ASSERTION_HEADER: 'cookie' }, false)).toEqual({ state: 'invalid' });
  });

  it('problems name variables only, never a value', () => {
    const problems = adminIdentityAssertionConfigProblems({ ...all, PLATFORM_ADMIN_IDENTITY_ASSERTION_ISSUER: undefined, PLATFORM_ADMIN_IDENTITY_ASSERTION_JWKS_URL: 'https://user:s3cret@team.example/certs' }, true);
    expect(problems).toHaveLength(2);
    expect(problems.join(' ')).not.toMatch(/s3cret|team\.example|aud-tag/);
  });

  it('a URL that does not parse is a problem', () => {
    expect(adminIdentityAssertionConfigProblems({ ...all, PLATFORM_ADMIN_IDENTITY_ASSERTION_JWKS_URL: 'not a url' }, false)).toEqual(['PLATFORM_ADMIN_IDENTITY_ASSERTION_JWKS_URL must be a full URL.']);
  });
});
