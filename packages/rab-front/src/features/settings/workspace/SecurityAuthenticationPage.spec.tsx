import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import SecurityAuthenticationPage, {
  MFA_STATUS_QUERY_KEY,
} from './SecurityAuthenticationPage';
import { MFA_STATUS_KEY } from '../../auth/mfa/mfaApi';
import { api } from '../../../shared/api';
import { toast } from '../../../shared/lib/toast';

jest.mock('../../../shared/api', () => ({
  api: { get: jest.fn(), patch: jest.fn() },
}));
jest.mock('../../../shared/lib/toast', () => ({
  toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() },
}));
const get = api.get as jest.Mock;
const patch = api.patch as jest.Mock;
const toastSuccess = toast.success as jest.Mock;
const toastError = toast.error as jest.Mock;

const PROVIDERS = {
  password: { organisationEnabled: false, systemEnabled: true },
  google: { organisationEnabled: true, systemEnabled: true },
  microsoft: { organisationEnabled: true, systemEnabled: false },
};
const httpError = (status: number, data: unknown = {}) =>
  Object.assign(new Error(`HTTP ${status}`), {
    isAxiosError: true,
    response: { status, data, headers: {} },
  });

function mount() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <SecurityAuthenticationPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return qc;
}
const requireSwitch = () =>
  screen.getByRole('switch', { name: 'Require two-factor authentication' });

beforeEach(() => {
  jest.clearAllMocks();
});

/** W6-E2E-04: the tenant sees its sign-in methods READ-ONLY; a platform administrator changes them. */
it('shows the organisation sign-in methods read-only, with no control that could change them', async () => {
  get.mockResolvedValue({ data: PROVIDERS });
  mount();

  expect(
    await screen.findByText(
      'Managed by your platform administrator. Contact them to change these settings.',
    ),
  ).toBeInTheDocument();
  expect(screen.getByLabelText('Password sign-in off')).toBeInTheDocument();
  expect(screen.getByLabelText('Google sign-in on')).toBeInTheDocument();
  expect(screen.getByLabelText('Microsoft sign-in off')).toBeInTheDocument(); // unavailable on the deployment
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByRole('switch')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  // A server without the two-factor switch: no row at all.
  expect(screen.queryByText('Require two-factor authentication')).toBeNull();
  expect(get).toHaveBeenCalledWith('/workspace/security');
  expect(patch).not.toHaveBeenCalled();
});

describe('Require two-factor authentication (owner 2026-12-26, like Twenty)', () => {
  /** Answers `/workspace/security` with `security` and `/auth/me` with `me`. */
  const serve = (security: object, me: object) =>
    get.mockImplementation(async (url: string) => ({
      data: url === '/auth/me' ? me : security,
    }));

  it('shows a read-only badge, never a control, when the server says the caller cannot change it', async () => {
    serve(
      {
        ...PROVIDERS,
        twoFactorRequired: true,
        canChangeTwoFactorRequirement: false,
      },
      { isPlatformAdmin: false, roles: ['MANAGER'] },
    );
    mount();

    expect(
      await screen.findByLabelText('Require two-factor authentication on'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Only your organisation’s CEO can change this here.'),
    ).toBeInTheDocument();
    await waitFor(() => expect(get).toHaveBeenCalledWith('/auth/me'));
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(patch).not.toHaveBeenCalled();
  });

  /** C5 (12-26): the tenant route is CEO-only; a platform admin changes it in Admin Panel → Organisations. */
  it('gives a platform admin the read-only row and a link to this organisation in the admin panel, never the switch', async () => {
    serve(
      {
        ...PROVIDERS,
        twoFactorRequired: false,
        canChangeTwoFactorRequirement: false,
      },
      { isPlatformAdmin: true, roles: ['MANAGER'], organisationId: 'org-7' },
    );
    mount();

    const link = await screen.findByRole('link', {
      name: 'Change this in the admin panel',
    });
    expect(link).toHaveAttribute('href', '/settings/admin');
    expect(
      screen.getByLabelText('Require two-factor authentication off'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(patch).not.toHaveBeenCalled();

    // C5: the link opens that organisation's admin page (the shell's organisation drawer), not just the panel.
    const opened: unknown[] = [];
    const onOpen = (e: Event) => opened.push((e as CustomEvent).detail);
    document.addEventListener('open-admin-organisation', onOpen);
    fireEvent.click(link);
    document.removeEventListener('open-admin-organisation', onOpen);
    expect(opened).toEqual([{ id: 'org-7' }]);
  });

  it('does not ask who the caller is when the server already offers the CEO the switch', async () => {
    serve(
      {
        ...PROVIDERS,
        twoFactorRequired: false,
        canChangeTwoFactorRequirement: true,
      },
      { isPlatformAdmin: true, roles: ['CEO'] },
    );
    mount();

    expect(await screen.findByRole('switch')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
    expect(get).not.toHaveBeenCalledWith('/auth/me');
  });

  it('turns it on only after the confirm dialog, and only once the server has saved it', async () => {
    get.mockResolvedValue({
      data: {
        ...PROVIDERS,
        twoFactorRequired: false,
        canChangeTwoFactorRequirement: true,
      },
    });
    let answer!: (value: unknown) => void;
    patch.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    mount();

    await screen.findByRole('switch', {
      name: 'Require two-factor authentication',
    });
    expect(requireSwitch()).not.toBeChecked();
    fireEvent.click(requireSwitch());
    // Nothing is sent before the confirmation, and the switch has not moved.
    expect(patch).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      'No one is signed out now.',
    );
    expect(requireSwitch()).not.toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: 'Require two-factor' }));
    // The organisation is never sent: the server takes it from the session.
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith('/workspace/security/two-factor', {
        twoFactorRequired: true,
      }),
    );
    expect(patch.mock.calls[0][1]).not.toHaveProperty('organisationId');
    // In flight: still off and disabled (no optimistic flip).
    await waitFor(() => expect(requireSwitch()).toBeDisabled());
    expect(requireSwitch()).not.toBeChecked();

    get.mockResolvedValue({
      data: {
        ...PROVIDERS,
        twoFactorRequired: true,
        canChangeTwoFactorRequirement: true,
      },
    });
    answer({ data: { twoFactorRequired: true } });
    await waitFor(() => expect(requireSwitch()).toBeChecked());
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    expect(toastSuccess.mock.calls[0][0]).toBe(
      'Two-factor authentication is now required.',
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('does not send anything when the confirm dialog is cancelled', async () => {
    get.mockResolvedValue({
      data: {
        ...PROVIDERS,
        twoFactorRequired: false,
        canChangeTwoFactorRequirement: true,
      },
    });
    mount();

    fireEvent.click(
      await screen.findByRole('switch', {
        name: 'Require two-factor authentication',
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(patch).not.toHaveBeenCalled();
    expect(requireSwitch()).not.toBeChecked();
  });

  it('turns it off without a dialog', async () => {
    get.mockResolvedValue({
      data: {
        ...PROVIDERS,
        twoFactorRequired: true,
        canChangeTwoFactorRequirement: true,
      },
    });
    patch.mockResolvedValue({ data: { twoFactorRequired: false } });
    mount();

    await screen.findByRole('switch', {
      name: 'Require two-factor authentication',
    });
    get.mockResolvedValue({
      data: {
        ...PROVIDERS,
        twoFactorRequired: false,
        canChangeTwoFactorRequirement: true,
      },
    });
    fireEvent.click(requireSwitch());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith('/workspace/security/two-factor', {
        twoFactorRequired: false,
      }),
    );
    await waitFor(() => expect(requireSwitch()).not.toBeChecked());
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    expect(toastSuccess.mock.calls[0][0]).toBe(
      'Two-factor authentication is no longer required.',
    );
  });

  it.each([
    ['403 (not the CEO; the UI was bypassed)', 403],
    ['404 (answered the same as a 403)', 404],
  ])('keeps the server value and says so on a %s', async (_label, status) => {
    get.mockResolvedValue({
      data: {
        ...PROVIDERS,
        twoFactorRequired: false,
        canChangeTwoFactorRequirement: true,
      },
    });
    patch.mockRejectedValue(
      httpError(status, { code: 'FORBIDDEN', message: 'Forbidden resource' }),
    );
    mount();

    fireEvent.click(
      await screen.findByRole('switch', {
        name: 'Require two-factor authentication',
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Require two-factor' }));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(toastError.mock.calls[0][0]).toBe('You can’t change this setting.');
    expect(requireSwitch()).not.toBeChecked();
    expect(toastSuccess).not.toHaveBeenCalled();
    // The page re-reads the server's value after the failure.
    await waitFor(() =>
      expect(
        get.mock.calls.filter(([url]) => url === '/workspace/security').length,
      ).toBeGreaterThan(1),
    );
  });

  it('shows the generic failure copy for a server error and keeps the old value', async () => {
    get.mockResolvedValue({
      data: {
        ...PROVIDERS,
        twoFactorRequired: true,
        canChangeTwoFactorRequirement: true,
      },
    });
    patch.mockRejectedValue(httpError(500));
    mount();

    fireEvent.click(
      await screen.findByRole('switch', {
        name: 'Require two-factor authentication',
      }),
    );
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(toastError.mock.calls[0][0]).toBe(
      'Could not change the two-factor requirement. Please try again.',
    );
    expect(requireSwitch()).toBeChecked();
  });

  it('review L2: an answer without the field as a boolean is not a confirmation; the page re-reads', async () => {
    get.mockResolvedValue({
      data: {
        ...PROVIDERS,
        twoFactorRequired: false,
        canChangeTwoFactorRequirement: true,
      },
    });
    patch.mockResolvedValue({ data: {} });
    mount();

    fireEvent.click(
      await screen.findByRole('switch', {
        name: 'Require two-factor authentication',
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Require two-factor' }));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(requireSwitch()).not.toBeChecked();
    await waitFor(() =>
      expect(
        get.mock.calls.filter(([url]) => url === '/workspace/security').length,
      ).toBeGreaterThan(1),
    );
  });
});

it('the account-security status key it invalidates is the auth feature’s own (kept equal without a cross-feature import)', () => {
  expect(MFA_STATUS_QUERY_KEY).toEqual(MFA_STATUS_KEY);
});
