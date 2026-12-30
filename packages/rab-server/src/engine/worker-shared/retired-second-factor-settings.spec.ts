import { RETIRED_SECOND_FACTOR_SETTINGS, retiredSecondFactorSettingsWarning } from './retired-second-factor-settings';

describe('retired second-factor settings (owner rules R.1)', () => {
  it('no retired name set → no warning', () => {
    expect(retiredSecondFactorSettingsWarning({})).toBeNull();
    expect(retiredSecondFactorSettingsWarning({ AUTH_MFA_ENFORCE_PLATFORM_ADMIN: '' })).toBeNull();
  });

  it('each retired name, whatever its value, gives one warning naming it and never the value', () => {
    for (const name of RETIRED_SECOND_FACTOR_SETTINGS) {
      const warning = retiredSecondFactorSettingsWarning({ [name]: 'secret-looking-reason-value' });
      expect(warning).toContain(name);
      expect(warning).not.toContain('secret-looking-reason-value');
    }
    const both = retiredSecondFactorSettingsWarning({ AUTH_MFA_ENFORCE_PLATFORM_ADMIN: 'true', AUTH_MFA_MOBILE_POLICY: 'require' });
    expect(both).toContain('AUTH_MFA_ENFORCE_PLATFORM_ADMIN, AUTH_MFA_MOBILE_POLICY are no longer read');
  });

});
