import {
  CAPABILITY_MFA_ENROL,
  CAPABILITY_MFA_VERIFY,
  CLIENT_UPDATE_REQUIRED_BODY,
  CLIENT_UPDATE_REQUIRED_ENROL_BODY,
  capabilityForSecondFactor,
  clientCannotFinishSecondFactor,
  clientUpdateRequiredBody,
  hasClientCapability,
  parseClientCapabilities,
} from './client-capabilities';

describe('X-Client-Capabilities parsing (account security step 1, P3)', () => {
  it.each([
    ['mfa-verify', true],
    ['MFA-VERIFY', true],
    [' mfa-verify , mfa-enrol ', true],
    ['mfa-enrol,Mfa-Verify', true],
    ['mfa-enrol', false],
    ['', false],
    ['mfa-verifyx', false],
    ['xmfa-verify', false],
    ['mfa verify', false],
  ])('%j → mfa-verify %s', (raw, expected) => {
    expect(hasClientCapability(parseClientCapabilities(raw), CAPABILITY_MFA_VERIFY)).toBe(expected);
  });

  it('fails closed on missing, oversized or repeated headers', () => {
    expect(parseClientCapabilities(undefined)).toEqual([]);
    expect(parseClientCapabilities(`${'a,'.repeat(300)}mfa-verify`)).toEqual([]);
    expect(hasClientCapability(parseClientCapabilities(['mfa-enrol', 'mfa-verify']), CAPABILITY_MFA_VERIFY)).toBe(true);
    expect(hasClientCapability(undefined, CAPABILITY_MFA_VERIFY)).toBe(false);
  });

  // Admin sign-in like Twenty, PR 4a (API contract §7 C7).
  it('each requirement has its own token: verify → mfa-verify, enroll → mfa-enrol', () => {
    expect(CAPABILITY_MFA_ENROL).toBe('mfa-enrol');
    expect(capabilityForSecondFactor('verify')).toBe(CAPABILITY_MFA_VERIFY);
    expect(capabilityForSecondFactor('enroll')).toBe(CAPABILITY_MFA_ENROL);
    expect(clientUpdateRequiredBody('verify')).toBe(CLIENT_UPDATE_REQUIRED_BODY);
    expect(clientUpdateRequiredBody('enroll')).toBe(CLIENT_UPDATE_REQUIRED_ENROL_BODY);
    expect(CLIENT_UPDATE_REQUIRED_ENROL_BODY.code).toBe(CLIENT_UPDATE_REQUIRED_BODY.code);
  });

  it.each([
    // requirement, mobile transport, header, refused?
    ['none', true, undefined, false],
    ['none', false, undefined, false],
    ['verify', false, undefined, false],
    ['enroll', false, undefined, false],
    ['verify', true, 'mfa-verify', false],
    ['verify', true, 'mfa-enrol', true],
    ['verify', true, undefined, true],
    ['enroll', true, 'mfa-enrol', false],
    ['enroll', true, 'MFA-ENROL', false],
    ['enroll', true, 'mfa-verify,mfa-enrol', false],
    ['enroll', true, 'mfa-verify', true],
    ['enroll', true, undefined, true],
    ['enroll', true, '', true],
    ['enroll', true, 'mfa-enroll', true],
    ['enroll', true, `${'a,'.repeat(300)}mfa-enrol`, true],
  ] as const)('requirement %s, mobile %s, header %j → refused %s', (requirement, mobile, raw, refused) => {
    expect(clientCannotFinishSecondFactor(requirement, mobile, parseClientCapabilities(raw))).toBe(refused);
  });
});
