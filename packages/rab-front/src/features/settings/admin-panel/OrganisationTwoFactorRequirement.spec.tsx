import { fireEvent, screen, waitFor, within } from '@testing-library/react';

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
  routeGet(get, { [base]: view(false) });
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
  routeGet(get, { [base]: view(true) });
  renderWithQuery(<OrganisationSettingsSection organisationId="org-1" />);
  await screen.findByRole('checkbox', {
    name: 'Require two-factor authentication',
  });
  patch.mockResolvedValueOnce({ data: view(false) });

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
