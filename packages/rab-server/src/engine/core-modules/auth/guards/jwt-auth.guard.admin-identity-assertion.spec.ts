import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';

import { applyAdminIdentityAssertion, AuthenticatedRequest } from './jwt-auth.guard';

/**
 * #509 re-review L2: what JwtAuthGuard's identity-proxy step writes onto the AuthContext. The realtime stream relies on
 * `adminIdentityAssertionExpiresAtMs` being the verified assertion's `exp` in ms, so it is pinned here.
 */
const SECURITY = { userId: 'u-admin', organisationId: 'o-1', isPlatformAdmin: true };

function requestWith(headers: Record<string, string> = {}): AuthenticatedRequest {
  return { headers, authContext: { userId: 'u-admin', organisationId: 'o-1', workspaceId: null, role: '' } } as unknown as AuthenticatedRequest;
}

describe('applyAdminIdentityAssertion (JwtAuthGuard, PR 7)', () => {
  it('a verified assertion marks the context and records its exp in ms', async () => {
    const exp = 1_900_000_000;
    const check = jest.fn(async () => ({ verdict: 'verified' as const, expiresAtMs: exp * 1000 }));
    const request = requestWith({ 'cf-access-jwt-assertion': 'x' });
    await applyAdminIdentityAssertion({ check }, request, SECURITY, false);
    expect(check).toHaveBeenCalledWith(request.headers, SECURITY);
    expect(request.authContext.adminIdentityAssertion).toBe('verified');
    expect(request.authContext.adminIdentityAssertionExpiresAtMs).toBe(exp * 1000);
  });

  it('not required: nothing is marked', async () => {
    const request = requestWith();
    await applyAdminIdentityAssertion({ check: jest.fn(async () => ({ verdict: 'not_required' as const })) }, request, SECURITY, false);
    expect(request.authContext.adminIdentityAssertion).toBeUndefined();
    expect(request.authContext.adminIdentityAssertionExpiresAtMs).toBeUndefined();
  });

  it('skipped (logout only): the check is never called and nothing is marked', async () => {
    const check = jest.fn();
    const request = requestWith();
    await applyAdminIdentityAssertion({ check }, request, SECURITY, true);
    expect(check).not.toHaveBeenCalled();
    expect(request.authContext.adminIdentityAssertion).toBeUndefined();
  });

  it('a refusal passes through as is; any other error is 503, never a pass', async () => {
    const refused = new ForbiddenException({ code: 'ADMIN_IDENTITY_ASSERTION_REQUIRED' });
    await expect(applyAdminIdentityAssertion({ check: jest.fn(async () => Promise.reject(refused)) }, requestWith(), SECURITY, false)).rejects.toBe(refused);
    const request = requestWith();
    await expect(applyAdminIdentityAssertion({ check: jest.fn(async () => Promise.reject(new Error('boom'))) }, request, SECURITY, false)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(request.authContext.adminIdentityAssertion).toBeUndefined();
  });
});
