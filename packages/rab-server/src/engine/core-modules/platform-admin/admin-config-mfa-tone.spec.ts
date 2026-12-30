import { ForbiddenException } from '@nestjs/common';

import { AdminConfigService } from './admin-config.service';

/**
 * Owner rules R.1 (26 Dec): the Admin panel Security tab no longer has a server-wide "Force 2FA" row, nor the mobile-policy
 * row: AUTH_MFA_ENFORCE_* and AUTH_MFA_MOBILE_POLICY are retired (two-factor is optional for everyone; an organisation
 * requires it with its own setting). Unit-level: the env is a plain map, the platform-admin check is the real
 * assertActivePlatformAdmin over a stub.
 */
function service(env: Record<string, unknown>, isPlatformAdmin = true): AdminConfigService {
  const envService = { get: (key: string) => env[key] };
  const platformAdmin = { isPlatformAdmin: async () => isPlatformAdmin };
  const keyring = { getKeyringSummary: () => ({ activeKid: 'derived-v1', kids: ['derived-v1'] }) };
  return new AdminConfigService(envService as never, {} as never, platformAdmin as never, {} as never, {} as never, keyring as never, keyring as never);
}

describe('AdminConfigService.security(): no server-wide two-factor switch (owner rules R.1)', () => {
  it('neither retired row is listed, whatever the environment still holds', async () => {
    const { switches } = await service({ AUTH_MFA_ENFORCE_PLATFORM_ADMIN: true, AUTH_MFA_MOBILE_POLICY: 'require', AUTH_MFA_ENROLMENT_ENABLED: true }).security({ userId: 'u-1' } as never);
    expect(switches.map((s) => s.variable)).not.toEqual(expect.arrayContaining(['AUTH_MFA_ENFORCE_*']));
    expect(switches.map((s) => s.variable)).not.toContain('AUTH_MFA_MOBILE_POLICY');
    expect(switches.find((s) => s.variable === 'AUTH_MFA_ENROLMENT_ENABLED')).toMatchObject({ state: 'On', tone: 'ok' });
  });

  it('a caller who is not a platform admin gets 403 before any setting is read', async () => {
    const env = new Proxy({}, { get: () => { throw new Error('read before the check'); } });
    await expect(service(env as Record<string, unknown>, false).security({ userId: 'u-2' } as never)).rejects.toBeInstanceOf(ForbiddenException);
  });
});
