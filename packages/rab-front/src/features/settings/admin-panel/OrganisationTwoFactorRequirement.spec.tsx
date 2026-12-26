import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';

import { api } from '../../../shared/api';
import { TOAST_EVENT, type ToastDetail } from '../../../shared/lib/toast';
import { renderWithQuery, routeGet } from './adminPanelTestKit';
import OrganisationSettingsSection, {
  type OrganisationSettingsView,
} from './OrganisationSettingsSection';

jest.mock('../../../shared/api', () => ({
  api: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

/**
 * Admin Panel → Organisation → "Require two-factor authentication" (owner 2026-12-26, like Twenty's workspace switch).
 * The platform admin's route is the existing `PATCH /admin/organisations/:id/settings/security`; the server re-checks the
 * platform admin, answers 404 for an unknown organisation and audits the change. The checkbox only moves on the
 * server's answer.
 */
const get = api.get as jest.Mock;
const patch = api.patch as jest.Mock;
const base = '/admin/organisations/org-1/settings';
const axiosError = (status: number, data: Record<string, unknown> = {}) => ({
  isAxiosError: true,
  response: { status, data, headers: {} },
});

const view = (twoFactorRequired?: boolean): OrganisationSettingsView => ({
  organisation: {
    id: 'org-1',
    name: 'Example Agency Ltd',
    slug: 'example-agency',
    logoKey: null,
    timezone: 'Europe/London',
  },
  authProviders: {
    password: { organisationEnabled: true, systemEnabled: true },
    google: { organisationEnabled: false, systemEnabled: true },
    microsoft: { organisationEnabled: false, systemEnabled: true },
  },
  ...(twoFactorRequired === undefined ? {} : { twoFactorRequired }),
});

let toasts: ToastDetail[] = [];
const onToast = (e: Event) =>
  toasts.push((e as CustomEvent<ToastDetail>).detail);
beforeEach(() => {
  toasts = [];
  document.addEventListener(TOAST_EVENT, onToast);
  get.mockReset();
  patch.mockReset();
});
afterEach(() => document.removeEventListener(TOAST_EVENT, onToast));

const box = () =>
  screen.getByRole('checkbox', { name: 'Require two-factor authentication' });

it('has no two-factor row on a server that does not send the field', async () => {
  routeGet(get, { [base]: view() });
  renderWithQuery(<OrganisationSettingsSection organisationId="org-1" />);
  await screen.findByLabelText('Password sign-in');
  expect(
    screen.queryByRole('checkbox', {
      name: 'Require two-factor authentication',
    }),
  ).toBeNull();
});

it('turns it on after the confirm dialog; the box moves only on the server answer', async () => {
  // The server's stored value: the re-read after the save (review L1) must show what it holds.
  let stored = false;
  routeGet(get, { [base]: () => view(stored) });
  renderWithQuery(<OrganisationSettingsSection organisationId="org-1" />);
  await screen.findByRole('checkbox', {
    name: 'Require two-factor authentication',
  });

  fireEvent.click(box());
  const confirm = screen.getByRole('alertdialog');
  expect(
    within(confirm).getByText(
      'Require two-factor authentication for Example Agency Ltd?',
    ),
  ).toBeInTheDocument();
  expect(patch).not.toHaveBeenCalled();
  expect(box()).not.toBeChecked();

  let answer: (v: unknown) => void = () => undefined;
  patch.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  fireEvent.click(
    within(confirm).getByRole('button', { name: 'Require two-factor' }),
  );
  await waitFor(() =>
    expect(patch).toHaveBeenCalledWith(`${base}/security`, {
      twoFactorRequired: true,
    }),
  );
  expect(box()).not.toBeChecked();
  expect(toasts).toEqual([]);

  stored = true;
  answer({ data: view(true) });
  await waitFor(() => expect(box()).toBeChecked());
  expect(toasts).toEqual([
    expect.objectContaining({
      variant: 'success',
      message: 'Two-factor authentication is now required.',
    }),
  ]);
  expect(patch).toHaveBeenCalledTimes(1);
});

it('turns it off without a dialog', async () => {
  let stored = true;
  routeGet(get, { [base]: () => view(stored) });
  renderWithQuery(<OrganisationSettingsSection organisationId="org-1" />);
  await screen.findByRole('checkbox', {
    name: 'Require two-factor authentication',
  });
  patch.mockImplementationOnce(async () => {
    stored = false;
    return { data: view(false) };
  });

  fireEvent.click(box());
  expect(screen.queryByRole('alertdialog')).toBeNull();
  await waitFor(() =>
    expect(patch).toHaveBeenCalledWith(`${base}/security`, {
      twoFactorRequired: false,
    }),
  );
  await waitFor(() => expect(box()).not.toBeChecked());
  expect(toasts).toEqual([
    expect.objectContaining({
      variant: 'success',
      message: 'Two-factor authentication is no longer required.',
    }),
  ]);
});

const errors = () => toasts.filter((t) => t.variant === 'error');
const openAndConfirm = async () => {
  fireEvent.click(
    await screen.findByRole('checkbox', {
      name: 'Require two-factor authentication',
    }),
  );
  fireEvent.click(
    within(screen.getByRole('alertdialog')).getByRole('button', {
      name: 'Require two-factor',
    }),
  );
};

it('review L3: a 403 and a 404 give the identical message', async () => {
  const messageFor = async (status: number) => {
    toasts = [];
    get.mockReset();
    patch.mockReset();
    routeGet(get, { [base]: view(false) });
    const { unmount } = renderWithQuery(
      <OrganisationSettingsSection organisationId="org-1" />,
    );
    patch.mockRejectedValueOnce(
      axiosError(status, {
        message: status === 403 ? 'Forbidden resource' : 'Not Found',
      }),
    );
    await openAndConfirm();
    await waitFor(() => expect(errors()).toHaveLength(1));
    const text = errors()[0].message;
    unmount();
    return text;
  };
  const forbidden = await messageFor(403);
  const notFound = await messageFor(404);
  expect(forbidden).toBe('You can’t change this setting.');
  expect(notFound).toBe(forbidden);
});

it('review M1: a failed save offers no "Try again", so nothing can be replayed against another organisation', async () => {
  const base2 = '/admin/organisations/org-2/settings';
  routeGet(get, {
    [base]: view(false),
    [base2]: {
      ...view(false),
      organisation: {
        ...view(false).organisation,
        id: 'org-2',
        name: 'Other Org',
      },
    },
  });
  const { qc, rerender } = renderWithQuery(
    <OrganisationSettingsSection organisationId="org-1" />,
  );
  patch.mockRejectedValueOnce(axiosError(500, {}));
  await openAndConfirm();
  await waitFor(() => expect(errors()).toHaveLength(1));
  expect(errors()[0].action).toBeUndefined();

  rerender(
    <QueryClientProvider client={qc}>
      <OrganisationSettingsSection organisationId="org-2" />
    </QueryClientProvider>,
  );
  await screen.findByDisplayValue('Other Org');
  // Whatever the toast carried, running it must not reach org-2.
  errors()[0].action?.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(
    patch.mock.calls.filter(([url]) => String(url).startsWith(base2)),
  ).toHaveLength(0);
  expect(patch).toHaveBeenCalledTimes(1);
});

it('review L1: after a failure the box shows what the server holds on the re-read', async () => {
  let stored = false;
  routeGet(get, { [base]: () => view(stored) });
  renderWithQuery(<OrganisationSettingsSection organisationId="org-1" />);
  // The save reached the server but the answer was lost (network error); the server now holds "on".
  patch.mockImplementationOnce(async () => {
    stored = true;
    throw { isAxiosError: true, message: 'Network Error' };
  });
  await openAndConfirm();
  await waitFor(() => expect(errors()).toHaveLength(1));
  await waitFor(() => expect(box()).toBeChecked());
});

it('review L2: an answer without the field as a boolean is not a confirmation', async () => {
  routeGet(get, { [base]: view(false) });
  renderWithQuery(<OrganisationSettingsSection organisationId="org-1" />);
  patch.mockResolvedValueOnce({ data: {} });
  await openAndConfirm();
  await waitFor(() => expect(errors()).toHaveLength(1));
  expect(toasts.some((t) => t.variant === 'success')).toBe(false);
  expect(box()).not.toBeChecked();
});

it('a server error (5xx) keeps the old value with the failure copy', async () => {
  routeGet(get, { [base]: view(true) });
  renderWithQuery(<OrganisationSettingsSection organisationId="org-1" />);
  patch.mockRejectedValueOnce(axiosError(500, {}));
  fireEvent.click(
    await screen.findByRole('checkbox', {
      name: 'Require two-factor authentication',
    }),
  );
  await waitFor(() => expect(errors()).toHaveLength(1));
  expect(errors()[0].message).toBe(
    'Could not change the two-factor requirement. Please try again.',
  );
  expect(box()).toBeChecked();
});

it('a refusal (unknown organisation, 404) keeps the old value and shows one error', async () => {
  routeGet(get, { [base]: view(false) });
  renderWithQuery(<OrganisationSettingsSection organisationId="org-1" />);
  await screen.findByRole('checkbox', {
    name: 'Require two-factor authentication',
  });
  patch.mockRejectedValueOnce(axiosError(404, { message: 'Not Found' }));

  fireEvent.click(box());
  fireEvent.click(
    within(screen.getByRole('alertdialog')).getByRole('button', {
      name: 'Require two-factor',
    }),
  );
  await waitFor(() =>
    expect(toasts.filter((t) => t.variant === 'error')).toHaveLength(1),
  );
  expect(box()).not.toBeChecked();
  expect(toasts.some((t) => t.variant === 'success')).toBe(false);
});
