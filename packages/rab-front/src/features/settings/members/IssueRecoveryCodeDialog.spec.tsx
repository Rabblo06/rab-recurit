import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';

import { api } from '../../../shared/api';
import MembersPage from './MembersPage';
import { canOfferRecoveryCode } from './TeamMembersPanel';
import { MFA_STATUS_KEY } from '../../auth/mfa/mfaApi';
import {
  groupRecoveryCode,
  issueRecoveryCodeErrorText,
  OWN_MFA_STATUS_QUERY_KEY,
} from './IssueRecoveryCodeDialog';

/**
 * Owner rules R.3/R.4: a CEO issues a one-time recovery code for a member, with their own current authenticator code in
 * the request. The network is mocked here only; production calls the real `POST
 * /members/:userId/two-factor/recovery-code`.
 */
jest.mock('../../../shared/api', () => ({
  api: { get: jest.fn(), post: jest.fn(), patch: jest.fn() },
}));
jest.mock('../../../shared/lib/toast', () => ({
  toast: {
    success: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    warning: jest.fn(),
  },
}));

const get = api.get as jest.Mock;
const post = api.post as jest.Mock;

const member = (over: Record<string, unknown> = {}) => ({
  userId: 'user-sam',
  firstName: 'Sam',
  lastName: 'Lee',
  email: 'sam@example.test',
  roles: [{ id: 'role-1', name: 'Supervisor', isMemberRole: true }],
  status: 'active',
  isOwner: false,
  isSelf: false,
  ...over,
});
const SELF = member({
  userId: 'user-ceo',
  firstName: 'Casey',
  lastName: 'Owner',
  email: 'ceo@example.test',
  isSelf: true,
  isOwner: true,
  roles: [],
});
const INVITED = member({
  userId: 'user-new',
  firstName: 'Nia',
  lastName: 'New',
  email: 'nia@example.test',
  status: 'invited',
});
const CODE = 'ABCDE-FGHJK-MNPQR-STVWX';
const ISSUED = {
  recoveryCode: CODE,
  expiresAt: '2026-12-27T12:00:00.000Z',
};

function mount({
  roles = ['ceo'],
  members = [SELF, member(), INVITED],
  ownMfa = { enabled: true },
}: {
  roles?: string[];
  members?: unknown[];
  ownMfa?: { enabled: boolean };
} = {}) {
  get.mockImplementation((url: string) => {
    if (url === '/auth/mfa') return Promise.resolve({ data: ownMfa });
    if (url === '/auth/me')
      return Promise.resolve({
        data: { id: 'user-ceo', roles, isPlatformAdmin: false },
      });
    if (url === '/leadership/capabilities')
      return Promise.resolve({ data: {} });
    if (url.startsWith('/manager-workspaces/me'))
      return Promise.resolve({ data: { id: 'workspace', name: 'Northwind' } });
    if (url.startsWith('/members'))
      return Promise.resolve({
        data: { data: members, total: members.length },
      });
    return Promise.resolve({ data: { data: [], total: 0 } });
  });
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/settings/workspace/members?tab=team']}>
        <MembersPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { qc };
}

const apiError = (
  status: number,
  data: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) =>
  Object.assign(new Error(`HTTP ${status}`), {
    isAxiosError: true,
    response: { status, data: { statusCode: status, ...data }, headers },
  });

async function openFor(name: string) {
  fireEvent.click(
    await screen.findByRole('button', {
      name: `Issue a recovery code for ${name}`,
    }),
  );
  return screen.findByRole('dialog');
}

/** The issuer types their own current authenticator code, then issues. */
async function issueWithCode(dialog: HTMLElement, code = '123456') {
  fireEvent.change(within(dialog).getByLabelText('Your authenticator code'), {
    target: { value: code },
  });
  const button = within(dialog).getByRole('button', { name: 'Issue code' });
  // Enabled once the issuer's own two-factor status has loaded.
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}

const membersRequests = () =>
  get.mock.calls.filter(([url]) => String(url).startsWith('/members')).length;

beforeEach(() => {
  get.mockReset();
  post.mockReset();
});

describe('Settings → Members: a CEO issues a one-time recovery code (§7.4b)', () => {
  it('only a CEO sees the action, and only for another, active member', async () => {
    mount();
    expect(
      await screen.findByRole('button', {
        name: 'Issue a recovery code for Sam Lee',
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', {
        name: 'Issue a recovery code for Casey Owner',
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', {
        name: 'Issue a recovery code for Nia New',
      }),
    ).not.toBeInTheDocument();
    expect(canOfferRecoveryCode({ isSelf: false, status: 'suspended' })).toBe(
      false,
    );
    expect(canOfferRecoveryCode({ isSelf: true, status: 'active' })).toBe(
      false,
    );
  });

  it('a manager never sees it', async () => {
    mount({ roles: ['manager'] });
    expect(await screen.findByText('Sam Lee')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Issue a recovery code/ }),
    ).not.toBeInTheDocument();
  });

  it('confirm first, nothing sent until then; Cancel sends nothing', async () => {
    mount();
    const dialog = await openFor('Sam Lee');
    expect(
      within(dialog).getByText('Issue a recovery code for Sam Lee?'),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        /turns two-factor authentication off for their account/,
      ),
    ).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument(),
    );
    expect(post).not.toHaveBeenCalled();
  });

  it('200: sends only the issuer’s code; shows the recovery code once, grouped, with its expiry; Done drops it and it is never cached', async () => {
    post.mockResolvedValue({ data: ISSUED });
    const { qc } = mount();
    const dialog = await openFor('Sam Lee');
    await issueWithCode(dialog);

    expect(await screen.findByText(CODE)).toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]).toEqual([
      '/members/user-sam/two-factor/recovery-code',
      { code: '123456' }, // the issuer's own code only: organisation and issuer come from the session
      { _stepUpRetried: true }, // never the shared "Confirm it's you" prompt
    ]);
    expect(screen.getByText('Recovery code for Sam Lee')).toBeInTheDocument();
    expect(screen.getByText(/It works once and expires/)).toBeInTheDocument();
    // §7.4b: each issue revokes the member's earlier unused code.
    expect(
      screen.getByText(/Any earlier code stops working\./),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/You won’t see this code again/),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() =>
      expect(screen.queryByText(CODE)).not.toBeInTheDocument(),
    );
    expect(
      JSON.stringify(
        qc
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain(CODE);
    expect(
      JSON.stringify(
        qc
          .getMutationCache()
          .getAll()
          .map((m) => m.state.data),
      ),
    ).not.toContain(CODE);

    // Reopening starts again at the confirmation: the code is gone.
    const again = await openFor('Sam Lee');
    expect(within(again).queryByText(CODE)).not.toBeInTheDocument();
    expect(
      within(again).getByRole('button', { name: 'Issue code' }),
    ).toBeInTheDocument();
  });

  it('Copy code writes only the code to the clipboard', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    post.mockResolvedValue({ data: ISSUED });
    mount();
    await issueWithCode(await openFor('Sam Lee'));
    fireEvent.click(await screen.findByRole('button', { name: /Copy code/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(CODE));
    expect(
      await screen.findByRole('button', { name: /Copied/ }),
    ).toBeInTheDocument();
  });

  it.each([
    [
      '400 MFA_RECOVERY_SELF',
      apiError(400, { code: 'MFA_RECOVERY_SELF' }),
      'You can’t issue a recovery code for your own account.',
    ],
    [
      '404 outside the organisation',
      apiError(404, { message: 'Not found' }),
      'Sam Lee is no longer a member of this workspace.',
    ],
    [
      '409 MFA_NOT_ENABLED',
      apiError(409, { code: 'MFA_NOT_ENABLED' }),
      'Sam Lee doesn’t have two-factor authentication turned on',
    ],
    [
      '429 with Retry-After',
      apiError(
        429,
        { code: 'MFA_RECOVERY_ISSUE_RATE_LIMITED' },
        { 'retry-after': '1800' },
      ),
      'Try again in 30 minutes.',
    ],
    [
      '409 MFA_RECOVERY_NOT_AVAILABLE (a platform-admin member, CEO route)',
      apiError(409, { code: 'MFA_RECOVERY_NOT_AVAILABLE' }),
      'A recovery code for this account can’t be issued here. Contact platform support.',
    ],
    [
      '409 MFA_RECOVERY_REQUIRES_SECOND_ADMIN (the admin route’s code, same line)',
      apiError(409, { code: 'MFA_RECOVERY_REQUIRES_SECOND_ADMIN' }),
      'A recovery code for this account can’t be issued here. Contact platform support.',
    ],
    [
      '503 MFA_RECOVERY_ISSUE_UNAVAILABLE (not available on this server yet)',
      apiError(503, { code: 'MFA_RECOVERY_ISSUE_UNAVAILABLE' }),
      'Recovery codes aren’t available yet.',
    ],
    [
      '403 STEP_UP_MFA_INVALID (a wrong or replayed code)',
      apiError(403, { code: 'STEP_UP_MFA_INVALID' }),
      'That code didn’t work. Check your authenticator app and try again. Nothing was issued.',
    ],
    [
      '403 STEP_UP_MFA_REQUIRED',
      apiError(403, { code: 'STEP_UP_MFA_REQUIRED' }),
      'Enter the 6-digit code from your authenticator app. Nothing was issued.',
    ],
    [
      '403 STEP_UP_REQUIRED (an older server that still wants a session window)',
      apiError(403, { code: 'STEP_UP_REQUIRED' }),
      'For your security, sign out and sign back in, then try again. Nothing was issued.',
    ],
    ['500', apiError(500), 'The recovery code couldn’t be issued. Try again.'],
    [
      'a network failure',
      new Error('Network Error'),
      'The recovery code couldn’t be issued. Try again.',
    ],
  ])(
    '%s: explained in the dialog, nothing shown as a code, the spent code cleared, can try again with a new one',
    async (_name, error, text) => {
      post.mockRejectedValue(error);
      mount();
      const dialog = await openFor('Sam Lee');
      await issueWithCode(dialog);
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(text);
      expect(
        within(dialog).queryByRole('list', { name: 'Recovery code' }),
      ).not.toBeInTheDocument();
      expect(
        within(dialog).getByLabelText('Your authenticator code'),
      ).toHaveValue('');
      expect(
        within(dialog).getByRole('button', { name: 'Issue code' }),
      ).toBeDisabled();
      expect(post).toHaveBeenCalledTimes(1);
      fireEvent.change(
        within(dialog).getByLabelText('Your authenticator code'),
        { target: { value: '654321' } },
      );
      expect(
        within(dialog).getByRole('button', { name: 'Issue code' }),
      ).toBeEnabled();
    },
  );

  it('shares the issuer’s own two-factor status cache entry (same key, no extra import in the dialog)', () => {
    expect(OWN_MFA_STATUS_QUERY_KEY).toEqual(MFA_STATUS_KEY);
  });

  it('an issuer without two-factor of their own: "Set up two-factor on your own account first.", no code field, nothing can be sent', async () => {
    mount({ ownMfa: { enabled: false } });
    const dialog = await openFor('Sam Lee');
    expect(
      await within(dialog).findByText(
        /Set up two-factor on your own account first\./,
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).queryByLabelText('Your authenticator code'),
    ).not.toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: 'Issue code' }),
    ).toBeDisabled();
    fireEvent.submit(
      within(dialog)
        .getByRole('button', { name: 'Issue code' })
        .closest('form')!,
    );
    expect(post).not.toHaveBeenCalled();
  });

  it('the server says the issuer has no two-factor (STEP_UP_MFA_ENROLMENT_REQUIRED): the same state, the field goes away', async () => {
    post.mockRejectedValue(
      apiError(403, { code: 'STEP_UP_MFA_ENROLMENT_REQUIRED' }),
    );
    mount();
    const dialog = await openFor('Sam Lee');
    await issueWithCode(dialog);
    expect(
      await within(dialog).findByText(
        /Set up two-factor on your own account first\./,
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).queryByLabelText('Your authenticator code'),
    ).not.toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: 'Issue code' }),
    ).toBeDisabled();
  });

  it('no code, or not 6 digits: Issue code stays disabled; letters never reach the field', async () => {
    mount();
    const dialog = await openFor('Sam Lee');
    const field = within(dialog).getByLabelText('Your authenticator code');
    const issue = within(dialog).getByRole('button', { name: 'Issue code' });
    expect(issue).toBeDisabled();
    fireEvent.change(field, { target: { value: '12ab3' } });
    expect(field).toHaveValue('123');
    expect(issue).toBeDisabled();
    fireEvent.submit(issue.closest('form')!);
    expect(post).not.toHaveBeenCalled();
  });

  it('a raw 20-character code is shown and copied in groups of 5', () => {
    expect(groupRecoveryCode('abcdefghjkmnpqrstvwx')).toBe(CODE);
    expect(groupRecoveryCode(CODE)).toBe(CODE);
    expect(groupRecoveryCode('ABCD-EFGH-JKMN-PQRS')).toBe(
      'ABCD-EFGH-JKMN-PQRS',
    );
  });

  it('404 also refreshes the member list', async () => {
    post.mockRejectedValue(apiError(404));
    mount();
    const dialog = await openFor('Sam Lee');
    const before = membersRequests();
    await issueWithCode(dialog);
    await within(dialog).findByRole('alert');
    await waitFor(() => expect(membersRequests()).toBeGreaterThan(before));
  });

  it.each(['MFA_RECOVERY_NOT_AVAILABLE', 'MFA_RECOVERY_REQUIRES_SECOND_ADMIN'])(
    'the platform-admin refusal (%s) never says "Try again" and never names a platform role',
    (code) => {
      const text = issueRecoveryCodeErrorText(
        apiError(409, { code }),
        'Sam Lee',
      );
      expect(text).not.toMatch(/try again/i);
      expect(text).not.toMatch(/admin/i);
    },
  );

  it('after the 200, focus is inside the dialog, on Copy code', async () => {
    post.mockResolvedValue({ data: ISSUED });
    mount();
    const dialog = await openFor('Sam Lee');
    await issueWithCode(dialog);
    await screen.findByText(CODE);
    const issuedDialog = screen.getByRole('dialog', {
      name: 'Recovery code for Sam Lee',
    });
    await waitFor(() =>
      expect(issuedDialog.contains(document.activeElement)).toBe(true),
    );
    expect(document.activeElement).toBe(
      within(issuedDialog).getByRole('button', { name: /Copy code/ }),
    );
  });

  it('the code is never stored, logged, or put in the URL or title', async () => {
    // Each argument as JSON (an object logged with the code inside must not pass as "[object Object]").
    const asLogged = (arg: unknown): string => {
      if (arg instanceof Error)
        return `${arg.name}: ${arg.message} ${JSON.stringify(arg)}`;
      try {
        return JSON.stringify(arg) ?? String(arg);
      } catch {
        return String(arg);
      }
    };
    const setItem = jest.spyOn(Storage.prototype, 'setItem');
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
      (level) => jest.spyOn(console, level).mockImplementation(() => undefined),
    );
    post.mockResolvedValue({ data: ISSUED });
    mount();
    await issueWithCode(await openFor('Sam Lee'));
    await screen.findByText(CODE);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));

    const seen = JSON.stringify([
      setItem.mock.calls,
      ...logs.map((spy) => spy.mock.calls.map((call) => call.map(asLogged))),
    ]);
    expect(seen).not.toContain(CODE);
    expect(window.location.href).not.toContain(CODE);
    expect(document.title).not.toContain(CODE);
    setItem.mockRestore();
    logs.forEach((spy) => spy.mockRestore());
  });

  it('offline: the request is never held back to be sent later; the error shows at once', async () => {
    const offline = Object.assign(new Error('Network Error'), {
      isAxiosError: true,
      code: 'ERR_NETWORK',
    });
    post.mockRejectedValue(offline);
    try {
      mount();
      const dialog = await openFor('Sam Lee');
      onlineManager.setOnline(false);
      await issueWithCode(dialog);
      expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
      expect(post).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(CODE)).not.toBeInTheDocument();

      await act(async () => {
        onlineManager.setOnline(true);
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(post).toHaveBeenCalledTimes(1); // never resumed when the connection comes back
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('a 200 without a usable code shows an error, never an empty code', async () => {
    post.mockResolvedValue({ data: { expiresAt: ISSUED.expiresAt } });
    mount();
    const dialog = await openFor('Sam Lee');
    await issueWithCode(dialog);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'The recovery code couldn’t be issued.',
    );
    expect(
      within(dialog).queryByRole('list', { name: 'Recovery code' }),
    ).not.toBeInTheDocument();
  });

  it('one request at a time: Issue code and Cancel are disabled while it is with the server', async () => {
    let resolve!: (value: unknown) => void;
    post.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    mount();
    const dialog = await openFor('Sam Lee');
    await issueWithCode(dialog);
    expect(
      await within(dialog).findByRole('button', { name: 'Issuing…' }),
    ).toBeDisabled();
    expect(
      within(dialog).getByRole('button', { name: 'Cancel' }),
    ).toBeDisabled();
    fireEvent.submit(
      within(dialog).getByRole('button', { name: 'Issuing…' }).closest('form')!,
    );
    expect(post).toHaveBeenCalledTimes(1);
    await act(async () => resolve({ data: ISSUED }));
  });

  it('error text: 503 MFA_RECOVERY_ISSUE_UNAVAILABLE never says "Try again"', () => {
    expect(
      issueRecoveryCodeErrorText(
        apiError(503, { code: 'MFA_RECOVERY_ISSUE_UNAVAILABLE' }),
        'Sam',
      ),
    ).toBe('Recovery codes aren’t available yet.');
  });

  it('error text: a 429 without Retry-After still gives a whole number of minutes', () => {
    expect(issueRecoveryCodeErrorText(apiError(429), 'Sam')).toMatch(
      /Try again in \d+ minutes?\./,
    );
  });
});
