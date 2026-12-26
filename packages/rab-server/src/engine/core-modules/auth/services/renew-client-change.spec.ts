import { renewClientChange } from './auth.service';

describe('renewClientChange (owner H69 1b)', () => {
  const signedIn = { ip: '203.0.113.5', user_agent: 'phone/1' };

  it('same IP and user agent: no change, no audit', () => {
    expect(renewClientChange(signedIn, { ip: '203.0.113.5', userAgent: 'phone/1' })).toBeNull();
  });

  it('another user agent', () => {
    expect(renewClientChange(signedIn, { ip: '203.0.113.5', userAgent: 'curl/8' })).toEqual({
      ipChanged: false,
      userAgentChanged: true,
      ip: '203.0.113.5',
      userAgent: 'curl/8',
    });
  });

  it('another IP address', () => {
    expect(renewClientChange(signedIn, { ip: '198.51.100.7', userAgent: 'phone/1' })).toMatchObject({ ipChanged: true, userAgentChanged: false });
  });

  it('a value missing now but recorded at sign-in counts as a change', () => {
    expect(renewClientChange(signedIn, { ip: undefined, userAgent: undefined })).toEqual({ ipChanged: true, userAgentChanged: true, ip: null, userAgent: null });
  });

  it('a sign-in value never recorded (older rows) is not compared', () => {
    expect(renewClientChange({ ip: null, user_agent: null }, { ip: '198.51.100.7', userAgent: 'curl/8' })).toBeNull();
    expect(renewClientChange({ ip: null, user_agent: 'phone/1' }, { ip: '198.51.100.7', userAgent: 'phone/1' })).toBeNull();
  });

  it('cuts a long user agent to 512 characters', () => {
    const change = renewClientChange(signedIn, { ip: '203.0.113.5', userAgent: 'x'.repeat(2000) });
    expect(change?.userAgent).toHaveLength(512);
  });
});
