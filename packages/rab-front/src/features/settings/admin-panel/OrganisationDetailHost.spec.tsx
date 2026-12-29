import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import OrganisationDetailHost, { openOrganisationDetailDrawer } from './OrganisationDetailHost';
import { api } from '../../../shared/api';
import { TOAST_EVENT } from '../../../shared/lib/toast';

jest.mock('../../../shared/api', () => ({ api: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() } }));
const get = api.get as jest.Mock;
const patch = api.patch as jest.Mock;

const DETAIL = {
  id: 'org-1', name: 'Northside Hospitality', slug: 'northside', suspended: false, createdAt: '2026-01-01T00:00:00Z',
  ceo: { id: 'u-1', email: 'ceo@northside.test', firstName: 'Jane', lastName: 'Doe', accountStatus: 'active', invitationStatus: null, pendingInvite: null },
};
const SETTINGS = {
  organisation: { id: 'org-1', name: 'Northside Hospitality', slug: 'northside', logoKey: null, timezone: 'Europe/London' },
  authProviders: {
    password: { organisationEnabled: true, systemEnabled: true },
    google: { organisationEnabled: true, systemEnabled: true },
    microsoft: { organisationEnabled: false, systemEnabled: false },
  },
};

/** Mirrors the shell: the page lives in the main content; the host is mounted once as a direct child of .app-layout. */
function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <div className="app-layout" data-testid="app-layout">
        <div className="main-content"><div className="settings-page">page</div></div>
        <OrganisationDetailHost />
      </div>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  get.mockReset().mockImplementation((url: string) => {
    if (url === '/admin/organisations/org-1') return Promise.resolve({ data: DETAIL });
    if (url === '/admin/organisations/org-1/settings') return Promise.resolve({ data: SETTINGS });
    throw new Error(`unexpected GET ${url}`);
  });
  patch.mockReset();
});

it('W6-E2E-01: the organisation drawer opens docked as a direct child of .app-layout, never inside a settings page', async () => {
  mount();
  expect(document.querySelector('.side-panel-dock')).toBeNull();
  act(() => openOrganisationDetailDrawer('org-1'));
  expect(await screen.findByText('ceo@northside.test')).toBeInTheDocument();
  const dock = document.querySelector('.side-panel-dock')!;
  // The push-layout dock only has a height as a flex child of the .app-layout row; nested in the block .settings-page it
  // collapsed to 0 px (overflow hidden) — invisible and unclickable.
  expect(dock.parentElement).toBe(screen.getByTestId('app-layout'));
  expect(dock.closest('.settings-page')).toBeNull();
});

it('W6-E2E-04: a platform admin turns password sign-in off only after confirming, through the admin route', async () => {
  patch.mockResolvedValue({ data: { ...SETTINGS, authProviders: { ...SETTINGS.authProviders, password: { organisationEnabled: false, systemEnabled: true } } } });
  mount();
  act(() => openOrganisationDetailDrawer('org-1'));
  const password = await screen.findByRole('checkbox', { name: 'Password sign-in' });
  expect(password).toBeChecked();
  fireEvent.click(password);
  expect(patch).not.toHaveBeenCalled(); // nothing is sent before the explicit confirmation
  fireEvent.click(await screen.findByRole('button', { name: 'Turn off password sign-in' }));
  await waitFor(() => expect(patch).toHaveBeenCalledWith('/admin/organisations/org-1/settings/security', { passwordAuthEnabled: false }));
  expect(patch.mock.calls.some(([url]) => String(url).startsWith('/workspace'))).toBe(false);
  expect(screen.getByRole('checkbox', { name: 'Microsoft sign-in' })).toBeDisabled(); // unavailable on the deployment
});

/**
 * Review N1 (#497): the drawer keys the settings section by organisation (`key={org.id}`). Without it, the same section
 * instance re-renders for the next organisation, and a "Try again" left by a failed save would replay its variables
 * through the NEW organisation's route.
 */
it('review N1: a failed sign-in-method save on org-1, retried after switching to a cached org-2, never reaches org-2', async () => {
  const DETAIL_2 = { ...DETAIL, id: 'org-2', name: 'Other Org', slug: 'other-org', ceo: null };
  const SETTINGS_2 = { ...SETTINGS, organisation: { ...SETTINGS.organisation, id: 'org-2', name: 'Other Org', slug: 'other-org' } };
  get.mockImplementation((url: string) => {
    if (url === '/admin/organisations/org-1') return Promise.resolve({ data: DETAIL });
    if (url === '/admin/organisations/org-1/settings') return Promise.resolve({ data: SETTINGS });
    if (url === '/admin/organisations/org-2') return Promise.resolve({ data: DETAIL_2 });
    if (url === '/admin/organisations/org-2/settings') return Promise.resolve({ data: SETTINGS_2 });
    throw new Error(`unexpected GET ${url}`);
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  // org-2 is already cached, so the switch renders it in the same pass (the case a missing key would get wrong).
  qc.setQueryData(['admin', 'organisations', 'org-2'], DETAIL_2);
  qc.setQueryData(['admin', 'organisations', 'org-2', 'settings'], SETTINGS_2);
  const actions: Array<() => void> = [];
  const onToast = (e: Event) => {
    const action = (e as CustomEvent<{ variant?: string; action?: { onClick: () => void } }>).detail?.action;
    if (action) actions.push(action.onClick);
  };
  document.addEventListener(TOAST_EVENT, onToast);
  try {
    render(
      <QueryClientProvider client={qc}>
        <div className="app-layout">
          <OrganisationDetailHost />
        </div>
      </QueryClientProvider>,
    );
    act(() => openOrganisationDetailDrawer('org-1'));
    const google = await screen.findByRole('checkbox', { name: 'Google sign-in' });
    patch.mockRejectedValueOnce({ isAxiosError: true, response: { status: 500, data: {}, headers: {} } });
    fireEvent.click(google);
    await waitFor(() => expect(actions).toHaveLength(1)); // the sign-in-method save still offers "Try again"
    expect(patch).toHaveBeenCalledWith('/admin/organisations/org-1/settings/security', { googleAuthEnabled: false });

    act(() => openOrganisationDetailDrawer('org-2'));
    expect(await screen.findByDisplayValue('Other Org')).toBeInTheDocument();
    patch.mockResolvedValue({ data: SETTINGS_2 });
    act(() => actions[0]());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(patch.mock.calls.filter(([url]) => String(url).startsWith('/admin/organisations/org-2'))).toHaveLength(0);
  } finally {
    document.removeEventListener(TOAST_EVENT, onToast);
  }
});
