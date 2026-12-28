import {
  render,
  screen,
  fireEvent,
  waitFor,
  act,
} from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { api } from '../../../shared/api';
import { MFA_STATUS_KEY } from '../../auth/mfa/mfaApi';
import type { CurrentProfile } from '../../../shared/hooks/useCurrentProfile';
import EmailChangeSection, {
  COPY,
  OWN_MFA_STATUS_QUERY_KEY,
} from './EmailChangeSection';

jest.mock('../../../shared/api', () => ({
  api: { get: jest.fn(), post: jest.fn() },
}));
// mfaApi.ts is imported only for the key-equality assertion.
jest.mock('../../auth/mfa/mfaApi', () => ({ MFA_STATUS_KEY: ['auth', 'mfa'] }));

const mockApi = api as unknown as { get: jest.Mock; post: jest.Mock };

const base: CurrentProfile = {
  id: 'user-1',
  email: 'me@example.test',
  firstName: 'Mia',
  lastName: 'Zed',
  jobTitle: null,
  avatarKey: null,
};

function refusal(status: number, data: Record<string, unknown>) {
  return Object.assign(new Error('refused'), { response: { status, data } });
}

function mount(
  profile: CurrentProfile,
  mfaEnabled: boolean | 'pending' = false,
) {
  mockApi.get.mockImplementation((url: string) => {
    if (url === '/auth/mfa')
      return mfaEnabled === 'pending'
        ? new Promise(() => {})
        : Promise.resolve({ data: { enabled: mfaEnabled } });
    return Promise.reject(new Error(`unexpected ${url}`));
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (p: CurrentProfile) => (
    <QueryClientProvider client={qc}>
      <EmailChangeSection profile={p} />
    </QueryClientProvider>
  );
  const view = render(tree(profile));
  return {
    ...view,
    reloadProfile: (p: CurrentProfile) => view.rerender(tree(p)),
  };
}

const allowed = { ...base, canChangeEmail: true };
const typeEmail = (value: string) =>
  fireEvent.change(screen.getByLabelText('New email address'), {
    target: { value },
  });
const send = () =>
  fireEvent.click(
    screen.getByRole('button', { name: 'Send verification link' }),
  );

beforeEach(() => {
  mockApi.get.mockReset();
  mockApi.post.mockReset();
});

describe('EmailChangeSection — a person changes their own email (owner H103, like Twenty)', () => {
  it('shares the MFA status cache entry with SecurityPage', () => {
    expect(OWN_MFA_STATUS_QUERY_KEY).toEqual(MFA_STATUS_KEY);
  });

  it('an older server (no canChangeEmail) shows the email read-only and offers no change', () => {
    mount(base);
    expect(screen.getByLabelText('Email address')).toHaveValue(
      'me@example.test',
    );
    expect(screen.getByLabelText('Email address')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Change email' })).toBeNull();
    expect(mockApi.get).not.toHaveBeenCalled();
  });

  it.each([
    ['ORGANISATION_SETTING', COPY.notAllowed],
    ['IMPERSONATING', COPY.impersonating],
    ['MULTIPLE_WORKSPACES', COPY.multipleWorkspaces],
    ['PLATFORM_ADMIN', COPY.platformAdmin],
    ['TWO_FACTOR_ENROLMENT_REQUIRED', COPY.enrolFirst],
    [null, COPY.notAllowed],
  ] as const)(
    'blocked (%s): says why and offers no change',
    (reason, message) => {
      mount({
        ...base,
        canChangeEmail: false,
        emailChangeBlockedReason: reason,
      });
      expect(screen.getByText(message)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Change email' })).toBeNull();
      expect(mockApi.get).not.toHaveBeenCalled();
    },
  );

  it('two-factor off: no code and no password; the link is sent and the email has not changed yet', async () => {
    mockApi.post.mockResolvedValue({
      data: { pendingEmail: 'new@example.test', resendAvailableAt: null },
    });
    mount(allowed, false);
    fireEvent.click(screen.getByRole('button', { name: 'Change email' }));
    await waitFor(() => expect(mockApi.get).toHaveBeenCalledWith('/auth/mfa'));
    expect(screen.queryByLabelText('Authenticator code')).toBeNull();
    expect(screen.queryByLabelText(/password/i)).toBeNull();
    typeEmail('new@example.test');
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Send verification link' }),
      ).toBeEnabled(),
    );
    send();
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledTimes(1));
    const [url, body, config] = mockApi.post.mock.calls[0];
    expect(url).toBe('/profile/email');
    expect(body).toEqual({ newEmail: 'new@example.test' });
    expect(config).toEqual({ _stepUpRetried: true });
    expect(await screen.findByText(/Check your new inbox/)).toBeInTheDocument();
    expect(screen.getByText('new@example.test')).toBeInTheDocument();
    expect(screen.getByText(/The link works for 1 hour/)).toBeInTheDocument();
    expect(screen.getByLabelText('Email address')).toHaveValue(
      'me@example.test',
    );
  });

  it('two-factor on: a 6-digit authenticator code is required and sent with the request; letters are dropped', async () => {
    mockApi.post.mockResolvedValue({
      data: { pendingEmail: 'new@example.test' },
    });
    mount(allowed, true);
    fireEvent.click(screen.getByRole('button', { name: 'Change email' }));
    const codeField = await screen.findByLabelText('Authenticator code');
    typeEmail('new@example.test');
    send();
    expect(await screen.findByText(COPY.codeNeeded)).toBeInTheDocument();
    expect(mockApi.post).not.toHaveBeenCalled();
    fireEvent.change(codeField, { target: { value: '12a34b56' } });
    expect(codeField).toHaveValue('123456');
    send();
    await waitFor(() =>
      expect(mockApi.post).toHaveBeenCalledWith(
        '/profile/email',
        { newEmail: 'new@example.test', code: '123456' },
        { _stepUpRetried: true },
      ),
    );
  });

  it('cannot send while the two-factor status is still loading', async () => {
    mount(allowed, 'pending');
    fireEvent.click(screen.getByRole('button', { name: 'Change email' }));
    typeEmail('new@example.test');
    expect(
      screen.getByRole('button', { name: 'Send verification link' }),
    ).toBeDisabled();
  });

  it('a 403 STEP_UP_MFA_REQUIRED (stale status) reveals the code field; nothing changed', async () => {
    mockApi.post.mockRejectedValueOnce(
      refusal(403, { code: 'STEP_UP_MFA_REQUIRED' }),
    );
    mount(allowed, false);
    fireEvent.click(screen.getByRole('button', { name: 'Change email' }));
    typeEmail('new@example.test');
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Send verification link' }),
      ).toBeEnabled(),
    );
    send();
    expect(
      await screen.findByLabelText('Authenticator code'),
    ).toBeInTheDocument();
    expect(screen.getByText(COPY.codeNeeded)).toBeInTheDocument();
    expect(screen.queryByText(/Check your new inbox/)).toBeNull();
  });

  it('a wrong code is shown under the field and the code is cleared', async () => {
    mockApi.post.mockRejectedValueOnce(
      refusal(403, { code: 'STEP_UP_MFA_INVALID' }),
    );
    mount(allowed, true);
    fireEvent.click(screen.getByRole('button', { name: 'Change email' }));
    const codeField = await screen.findByLabelText('Authenticator code');
    typeEmail('new@example.test');
    fireEvent.change(codeField, { target: { value: '000000' } });
    send();
    expect(await screen.findByText(COPY.codeInvalid)).toBeInTheDocument();
    expect(codeField).toHaveValue('');
    expect(codeField).toHaveAttribute('aria-invalid', 'true');
  });

  it('an address another account uses (409 EMAIL_ALREADY_IN_USE, owner H118) says so', async () => {
    mockApi.post.mockRejectedValueOnce(
      refusal(409, { code: 'EMAIL_ALREADY_IN_USE' }),
    );
    mount(allowed, false);
    fireEvent.click(screen.getByRole('button', { name: 'Change email' }));
    typeEmail('taken@example.test');
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Send verification link' }),
      ).toBeEnabled(),
    );
    send();
    expect(
      await screen.findByText('This email is already in use.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Check your new inbox/)).toBeNull();
  });

  it.each([
    [
      'the same address (409 EMAIL_UNAVAILABLE)',
      refusal(409, { code: 'EMAIL_UNAVAILABLE' }),
    ],
    ['any other 409', refusal(409, {})],
  ])(
    'an address the server refuses as %s gets the unavailable message',
    async (_name, error) => {
      mockApi.post.mockRejectedValueOnce(error);
      mount(allowed, false);
      fireEvent.click(screen.getByRole('button', { name: 'Change email' }));
      typeEmail('taken@example.test');
      await waitFor(() =>
        expect(
          screen.getByRole('button', { name: 'Send verification link' }),
        ).toBeEnabled(),
      );
      send();
      expect(await screen.findByText(COPY.unavailable)).toBeInTheDocument();
    },
  );

  it('the current address gets the same message without a request', async () => {
    mount(allowed, false);
    fireEvent.click(screen.getByRole('button', { name: 'Change email' }));
    typeEmail('ME@example.test');
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Send verification link' }),
      ).toBeEnabled(),
    );
    send();
    expect(await screen.findByText(COPY.unavailable)).toBeInTheDocument();
    expect(mockApi.post).not.toHaveBeenCalled();
  });

  it.each([
    [
      'EMAIL_CHANGE_NOT_ALLOWED',
      refusal(403, { code: 'EMAIL_CHANGE_NOT_ALLOWED' }),
      COPY.notAllowed,
    ],
    [
      'IMPERSONATION_NOT_ALLOWED',
      refusal(403, { code: 'IMPERSONATION_NOT_ALLOWED' }),
      COPY.impersonating,
    ],
    [
      'EMAIL_CHANGE_MULTIPLE_WORKSPACES',
      refusal(409, { code: 'EMAIL_CHANGE_MULTIPLE_WORKSPACES' }),
      COPY.multipleWorkspaces,
    ],
    [
      'STEP_UP_MFA_ENROLMENT_REQUIRED (organisation requires two-factor, not set up yet; owner H123)',
      refusal(403, { code: 'STEP_UP_MFA_ENROLMENT_REQUIRED' }),
      COPY.enrolFirst,
    ],
    [
      'STEP_UP_REQUIRED (older server)',
      refusal(403, { code: 'STEP_UP_REQUIRED' }),
      COPY.signInAgain,
    ],
    [
      '429 with retryAfter',
      refusal(429, { code: 'RATE_LIMITED', retryAfter: 120 }),
      'Too many attempts. Try again in 2 minutes.',
    ],
    [
      '429 RATE_LIMITED from the daily limit (hours away)',
      refusal(429, { code: 'RATE_LIMITED', retryAfter: 20 * 60 * 60 }),
      'Too many attempts. Try again in 20 hours.',
    ],
    [
      'a 400 carrying a refusal code (not a typo)',
      refusal(400, { code: 'EMAIL_CHANGE_REFUSED' }),
      COPY.failed,
    ],
    ['a server error', refusal(500, {}), COPY.failed],
  ])(
    'a refusal %s is explained, never a silent dead end',
    async (_name, error, message) => {
      mockApi.post.mockRejectedValueOnce(error);
      mount(allowed, false);
      fireEvent.click(screen.getByRole('button', { name: 'Change email' }));
      typeEmail('new@example.test');
      await waitFor(() =>
        expect(
          screen.getByRole('button', { name: 'Send verification link' }),
        ).toBeEnabled(),
      );
      send();
      expect(await screen.findByRole('alert')).toHaveTextContent(message);
      expect(screen.queryByText(/Check your new inbox/)).toBeNull();
    },
  );

  it('only a plain validation 400 (no refusal code) is treated as a mistyped address', async () => {
    mockApi.post.mockRejectedValueOnce(
      refusal(400, {
        statusCode: 400,
        message: ['newEmail must be an email'],
        error: 'Bad Request',
      }),
    );
    mount(allowed, false);
    fireEvent.click(screen.getByRole('button', { name: 'Change email' }));
    typeEmail('new@example.test');
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Send verification link' }),
      ).toBeEnabled(),
    );
    send();
    expect(await screen.findByText(COPY.invalidEmail)).toBeInTheDocument();
    expect(screen.queryByText(COPY.failed)).toBeNull();
  });

  describe('resend', () => {
    afterEach(() => jest.useRealTimers());

    it('waits for the cool-down, then sends a new link', async () => {
      jest.useFakeTimers();
      const at = new Date(Date.now() + 30_000).toISOString();
      mockApi.post.mockResolvedValue({ data: { resendAvailableAt: null } });
      mount({
        ...allowed,
        pendingEmailChange: {
          email: 'new@example.test',
          resendAvailableAt: at,
          expiresAt: null,
        },
      });
      const wait = await screen.findByRole('button', {
        name: /Resend link in \d+ s/,
      });
      expect(wait).toBeDisabled();
      act(() => {
        jest.advanceTimersByTime(31_000);
      });
      const ready = screen.getByRole('button', { name: 'Resend link' });
      expect(ready).toBeEnabled();
      fireEvent.click(ready);
      await waitFor(() =>
        expect(mockApi.post).toHaveBeenCalledWith(
          '/profile/email/resend',
          undefined,
          { _stepUpRetried: true },
        ),
      );
      expect(
        await screen.findByText('We sent a new link to new@example.test.'),
      ).toBeInTheDocument();
    });

    it('a 429 starts the cool-down again from retryAfter', async () => {
      mockApi.post.mockRejectedValueOnce(
        refusal(429, { code: 'EMAIL_CHANGE_RESEND_TOO_SOON', retryAfter: 45 }),
      );
      mount({
        ...allowed,
        pendingEmailChange: {
          email: 'new@example.test',
          resendAvailableAt: null,
          expiresAt: null,
        },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Resend link' }));
      expect(
        await screen.findByRole('button', { name: /Resend link in 4[4-5] s/ }),
      ).toBeDisabled();
    });
  });

  it('owner H123: the set-up-first line is the server\'s own text (#557)', () => {
    expect(COPY.enrolFirst).toBe(
      'Your organisation requires two-factor authentication. Set it up in Settings → Security, then request the email change again.',
    );
  });

  it('a resend refused with 403 STEP_UP_MFA_ENROLMENT_REQUIRED (owner H123) shows the set-up-first text and sends no link', async () => {
    mockApi.post.mockRejectedValueOnce(
      refusal(403, {
        code: 'STEP_UP_MFA_ENROLMENT_REQUIRED',
        reason: 'ORGANISATION_REQUIRES_TWO_FACTOR',
      }),
    );
    mount({
      ...allowed,
      pendingEmailChange: {
        email: 'new@example.test',
        resendAvailableAt: null,
        expiresAt: null,
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Resend link' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      COPY.enrolFirst,
    );
    expect(screen.queryByText(/We sent a new link/)).toBeNull();
    expect(mockApi.post).toHaveBeenCalledTimes(1);
  });

  it('a resend answered 404 (nothing pending any more) ends the waiting state and says so', async () => {
    mockApi.post.mockRejectedValueOnce(
      refusal(404, { code: 'EMAIL_CHANGE_NOT_PENDING' }),
    );
    mount({
      ...allowed,
      pendingEmailChange: {
        email: 'new@example.test',
        resendAvailableAt: null,
        expiresAt: null,
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Resend link' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      COPY.noLongerPending,
    );
    expect(screen.queryByText(/Check your new inbox/)).toBeNull();
  });

  it('"check your new inbox" goes once the loaded profile says nothing is pending (opened, expired or replaced)', () => {
    const view = mount({
      ...allowed,
      pendingEmailChange: {
        email: 'new@example.test',
        resendAvailableAt: null,
        expiresAt: null,
      },
    });
    expect(screen.getByRole('status')).toHaveTextContent(
      /Check your new inbox/,
    );
    view.reloadProfile({ ...allowed, pendingEmailChange: null });
    expect(screen.queryByText(/Check your new inbox/)).toBeNull();
  });

  it('a just-sent link still shows while the profile has not been re-read yet (pendingEmailChange still null)', async () => {
    mockApi.post.mockResolvedValue({
      data: { pendingEmail: 'new@example.test', resendAvailableAt: null },
    });
    mount({ ...allowed, pendingEmailChange: null }, false);
    fireEvent.click(screen.getByRole('button', { name: 'Change email' }));
    typeEmail('new@example.test');
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Send verification link' }),
      ).toBeEnabled(),
    );
    send();
    expect(await screen.findByText(/Check your new inbox/)).toBeInTheDocument();
  });

  it('a change waiting for its link still shows after a reload', () => {
    mount({
      ...allowed,
      pendingEmailChange: {
        email: 'new@example.test',
        resendAvailableAt: null,
        expiresAt: null,
      },
    });
    expect(screen.getByRole('status')).toHaveTextContent(
      'Check your new inbox. We sent a link to new@example.test.',
    );
  });
});
