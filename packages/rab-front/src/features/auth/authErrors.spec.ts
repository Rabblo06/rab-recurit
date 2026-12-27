import { AMBIGUOUS_ACCOUNTS_MESSAGE, INVALID_CREDENTIALS_MESSAGE, ORGANISATION_SUSPENDED_MESSAGE, loginDestination, loginError, postAuthSuccessCopy, retryAfterSeconds, safeApplicationTarget, SessionNotEstablishedError, WRONG_WORKSPACE_SIGN_IN_MESSAGE } from './authErrors';

describe('authentication error and return routing', () => {
  it.each([
    [401, 'Invalid email or password.'],
    [403, 'This account does not have access to the Manager system.'],
    [503, 'Unable to sign in right now. Please try again.'],
  ])('maps HTTP %s distinctly', (status, message) => {
    expect(loginError({ response: { status } }).message).toBe(message);
  });
  it('W6-E2E-02: a sign-in refused on another workspace host says so (never "Unable to reach the server") and carries the server URL', () => {
    const failure = loginError({ response: { status: 404, data: { code: 'WORKSPACE_HOST_SIGN_IN_REFUSED', message: 'Not found.', canonicalUrl: 'https://app.example.com' } } });
    expect(failure).toEqual({ message: WRONG_WORKSPACE_SIGN_IN_MESSAGE, cooldown: 0, signInUrl: 'https://app.example.com' });
    expect(failure.message).not.toMatch(/reach the server/);
    // An ordinary 404 is not that.
    expect(loginError({ response: { status: 404, data: {} } }).message).toBe('Unable to sign in right now. Please try again.');
  });
  it('W6-E2E-02: credentials accepted but the session could not be read back is not a network failure', () => {
    expect(loginError(new SessionNotEstablishedError()).message).toMatch(/finish signing you in/);
    expect(loginError(new SessionNotEstablishedError()).message).not.toMatch(/reach the server/);
  });
  it('feedback follow-up: a wrong email and a wrong password get the SAME result (the server answers both with one body)', () => {
    // rab-server AuthService.login: `UnauthorizedException('Invalid email or password.')` for both, same timing.
    const wrongEmail = loginError({ response: { status: 401, data: { statusCode: 401, message: 'Invalid email or password.', error: 'Unauthorized' } } });
    const wrongPassword = loginError({ response: { status: 401, data: { statusCode: 401, message: 'Invalid email or password.', error: 'Unauthorized' } } });
    expect(wrongEmail).toEqual(wrongPassword);
    expect(wrongEmail).toEqual({ message: INVALID_CREDENTIALS_MESSAGE, cooldown: 0 });
  });
  it('feedback follow-up: AMBIGUOUS_ACCOUNTS (sent only after the password matched two accounts) gets its own plain message', () => {
    expect(loginError({ response: { status: 401, data: { code: 'AMBIGUOUS_ACCOUNTS', message: 'x' } } })).toEqual({ message: AMBIGUOUS_ACCOUNTS_MESSAGE, cooldown: 0 });
  });
  it('ORGANISATION_SUSPENDED (sent only after the credential verified) gets its own message', () => {
    expect(loginError({ response: { status: 401, data: { code: 'ORGANISATION_SUSPENDED', message: 'x' } } })).toEqual({ message: ORGANISATION_SUSPENDED_MESSAGE, cooldown: 0 });
  });
  it('a 401 is never branched on its message text: without a code it stays uniform', () => {
    expect(loginError({ response: { status: 401, data: { message: 'This organisation has been suspended. Contact your administrator.' } } }).message).toBe(INVALID_CREDENTIALS_MESSAGE);
    // An unknown code is also uniform: only the listed, post-verification code is distinguished.
    expect(loginError({ response: { status: 401, data: { code: 'SOMETHING_ELSE' } } }).message).toBe(INVALID_CREDENTIALS_MESSAGE);
  });
  it('maps network failures without blaming the password', () => {
    expect(loginError({}).message).toBe('Unable to reach the server. Check your connection and try again.');
  });
  it('respects Retry-After and does not call a 429 invalid credentials', () => {
    expect(loginError({ response: { status: 429, headers: { 'retry-after': '240' } } })).toEqual({
      message: 'Too many sign-in attempts. Please try again in 4 minutes.', cooldown: 240,
    });
    expect(retryAfterSeconds('Fri, 18 Sep 2026 12:04:00 GMT', Date.parse('2026-09-18T12:00:00Z'))).toBe(240);
  });
  it('tw-be C1 (review L5): every sign-in limit gets copy built from the Retry-After minutes only, never from the server message', () => {
    // One body per bucket (email + IP, email, IP), each with its own server message and wait.
    const buckets = [
      { message: 'email+ip bucket: try again in 15 minutes', retryAfter: 900 },
      { message: 'email bucket says something else', retryAfter: 61 },
      { message: 'ip bucket: slow down', retryAfter: 30 },
    ];
    const answers = buckets.map(({ message, retryAfter }) => {
      const data = { code: 'LOGIN_RATE_LIMITED', message, retryAfter };
      const byHeader = loginError({ response: { status: 429, headers: { 'retry-after': String(retryAfter) }, data } });
      const byBody = loginError({ response: { status: 429, headers: {}, data } });
      expect(byBody).toEqual(byHeader);
      expect(byHeader.message).not.toContain(message);
      expect(byHeader.message).not.toBe(INVALID_CREDENTIALS_MESSAGE);
      return byHeader;
    });
    expect(answers).toEqual([
      { message: 'Too many sign-in attempts. Please try again in 15 minutes.', cooldown: 900 },
      { message: 'Too many sign-in attempts. Please try again in 2 minutes.', cooldown: 61 },
      { message: 'Too many sign-in attempts. Please try again in 1 minute.', cooldown: 30 },
    ]);
    // The same wait with a different server message (another bucket) gives the identical answer.
    const other = loginError({ response: { status: 429, headers: { 'retry-after': '900' }, data: { code: 'LOGIN_RATE_LIMITED', message: 'ip bucket: slow down', retryAfter: 900 } } });
    expect(other).toEqual(answers[0]);
  });
  it('tw-be C1: the limiter being unavailable (503, fail closed) is a short wait, never a sign-in or a credentials message', () => {
    expect(loginError({ response: { status: 503, headers: { 'retry-after': '5' }, data: { code: 'RATE_LIMIT_UNAVAILABLE' } } })).toEqual({
      message: 'Sign-in is busy right now. Please try again in a few seconds.', cooldown: 5,
    });
    // Any other 503 keeps the generic copy, without a cooldown.
    expect(loginError({ response: { status: 503, data: {} } })).toEqual({ message: 'Unable to sign in right now. Please try again.', cooldown: 0 });
  });
  it('only returns fixed internal application destinations', () => {
    expect(loginDestination('manager_web')).toBe('/login');
    expect(loginDestination('staff_app')).toBe('rab://login');
    expect(loginDestination('venue_manager_app')).toBe('rab://login');
    expect(safeApplicationTarget('//evil.example')).toBeNull();
    expect(safeApplicationTarget('https://evil.example')).toBeNull();
  });

  // Required once activation/reset pages move to the separate accounts
  // domain — a relative '/login' there would open the accounts site's own
  // page instead of the Manager app, so the backend-supplied absolute URL
  // must be used for the manager case, while Staff/Venue Manager must never
  // be routed into the Manager web app regardless of what's passed in.
  it('uses the backend-supplied absolute URL for manager_web once the account pages are on a separate domain', () => {
    expect(loginDestination('manager_web', 'https://app.rabworkspaceteams.co.uk/login')).toBe('https://app.rabworkspaceteams.co.uk/login');
    expect(loginDestination('manager_web')).toBe('/login'); // falls back when no absolute URL was supplied
  });

  it('never routes Staff or Venue Manager into the Manager web app, even if an absolute URL is supplied', () => {
    expect(loginDestination('staff_app', 'https://app.rabworkspaceteams.co.uk/login')).toBe('rab://login');
    expect(loginDestination('venue_manager_app', 'https://app.rabworkspaceteams.co.uk/login')).toBe('rab://login');
  });

  it('post-auth success copy: Manager gets a "Continue to Manager Portal" action to the absolute Manager app URL', () => {
    expect(postAuthSuccessCopy('manager_web', 'https://app.rabworkspaceteams.co.uk/login')).toEqual({
      actionLabel: 'Continue to Manager Portal',
      loginHref: 'https://app.rabworkspaceteams.co.uk/login',
    });
  });

  it('post-auth success copy: Staff and Venue Manager are told to use the mobile app, never the Manager dashboard', () => {
    expect(postAuthSuccessCopy('staff_app')).toEqual({
      description: 'You can now sign in using the ADOLPHUS mobile app.',
      actionLabel: 'Open the app',
      loginHref: 'rab://login',
    });
    expect(postAuthSuccessCopy('venue_manager_app')).toEqual({
      description: 'You can now sign in using the ADOLPHUS mobile app.',
      actionLabel: 'Open the app',
      loginHref: 'rab://login',
    });
  });
});
