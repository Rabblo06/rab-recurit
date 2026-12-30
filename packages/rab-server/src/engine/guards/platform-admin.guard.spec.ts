import { ExecutionContext, ForbiddenException } from '@nestjs/common';

import type { AdminIdentityAssertionService } from '../core-modules/platform-admin/identity-assertion/admin-identity-assertion.service';
import { ADMIN_IDENTITY_ASSERTION_REQUIRED_BODY } from '../core-modules/platform-admin/identity-assertion/admin-identity-assertion.service';
import type { PlatformAdminService } from '../core-modules/platform-admin/platform-admin.service';
import { PlatformAdminGuard } from './platform-admin.guard';

/** PR 7, second layer: with the identity proxy on, an Admin Panel route needs JwtAuthGuard's 'verified' verdict too. */
function run(opts: { admin: boolean; enabled: boolean; verdict?: 'verified' }) {
  const platformAdmin = { isPlatformAdmin: jest.fn(async () => opts.admin) } as unknown as PlatformAdminService;
  const assertion = { enabled: opts.enabled } as unknown as AdminIdentityAssertionService;
  const request = { authContext: { userId: 'u1', organisationId: 'o1', workspaceId: null, role: '', ...(opts.verdict ? { adminIdentityAssertion: opts.verdict } : {}) } };
  const context = { switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext;
  return new PlatformAdminGuard(platformAdmin, assertion).canActivate(context);
}

describe('PlatformAdminGuard with the identity proxy (PR 7)', () => {
  it('option off: unchanged — a platform admin passes without any verdict, a non-admin is refused', async () => {
    await expect(run({ admin: true, enabled: false })).resolves.toBe(true);
    await expect(run({ admin: false, enabled: false })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('option on: a platform admin whose request was not verified is refused with the assertion body', async () => {
    const result = run({ admin: true, enabled: true });
    await expect(result).rejects.toBeInstanceOf(ForbiddenException);
    await result.catch((error: ForbiddenException) => expect(error.getResponse()).toEqual(ADMIN_IDENTITY_ASSERTION_REQUIRED_BODY));
  });

  it('option on: a verified platform admin passes; a verified verdict never makes a non-admin an admin', async () => {
    await expect(run({ admin: true, enabled: true, verdict: 'verified' })).resolves.toBe(true);
    const nonAdmin = run({ admin: false, enabled: true, verdict: 'verified' });
    await expect(nonAdmin).rejects.toBeInstanceOf(ForbiddenException);
    await nonAdmin.catch((error: ForbiddenException) => expect(error.getResponse()).not.toEqual(ADMIN_IDENTITY_ASSERTION_REQUIRED_BODY));
  });
});
