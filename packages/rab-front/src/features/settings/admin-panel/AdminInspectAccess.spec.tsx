import { fireEvent, screen, waitFor, within } from '@testing-library/react';

import { api } from '../../../shared/api';
import { OWN_CODE_SET_UP_FIRST } from './AdminActionDialog';
import { ADMIN_ERROR_TEXT, type AdminPlatformAdmin } from './adminPanelApi';
import { renderWithQuery, routeGet } from './adminPanelTestKit';
import PlatformAdminsTable from './PlatformAdminsTable';

/**
 * AS-12 (tw-be #573, owner H86 + H100, like Twenty's `canImpersonate`): a per-platform-admin Admin Inspect switch, changed
 * with a reason and the acting admin's own current authenticator code. The switch exists only when the list says, per
 * row, whether the right is on; it is never shown for yourself. The network is mocked here only.
 */
jest.mock('../../../shared/api', () => ({ api: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() } }));
const get = api.get as jest.Mock;
const patch = api.patch as jest.Mock;

const axiosError = (status: number, data: Record<string, unknown>) => ({ isAxiosError: true, response: { status, data } });
const row = (over: Partial<AdminPlatformAdmin>): AdminPlatformAdmin => ({
  userId: 'u2',
  firstName: 'Sam',
  lastName: 'Lee',
  email: 'sam@x.test',
  organisationName: 'B',
  twoFactorEnabled: true,
  grantedAt: '2026-10-02T00:00:00Z',
  grantedBy: null,
  isYou: false,
  ...over,
});
const me = row({ userId: 'me', firstName: 'Me', lastName: 'Admin', email: 'me@x.test', isYou: true });

beforeEach(() => {
  get.mockReset();
  patch.mockReset();
});

function renderTable(admins: AdminPlatformAdmin[], ownMfa: unknown = { enabled: true }) {
  routeGet(get, { '/auth/mfa': ownMfa });
  return renderWithQuery(<PlatformAdminsTable admins={admins} loading={false} error={false} onAdd={jest.fn()} />);
}
const confirmButton = (dialog: HTMLElement, name: string) => within(dialog).getByRole('button', { name }) as HTMLButtonElement;
async function fill(dialog: HTMLElement, code = '123456') {
  fireEvent.change(within(dialog).getByLabelText('Reason (saved to the audit log)'), { target: { value: 'Covers support this week' } });
  fireEvent.change(await within(dialog).findByLabelText('Your authenticator code'), { target: { value: code } });
}

it('no column and no switch while the list does not say whether the right is on (never guessed)', () => {
  renderTable([me, row({})]);
  expect(screen.queryByRole('columnheader', { name: 'Admin Inspect' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Turn on' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Turn off' })).toBeNull();
});

it('shows On/Off per row; yourself gets the state but no switch (the server refuses it)', () => {
  renderTable([{ ...me, canImpersonate: true }, row({ canImpersonate: false }), row({ userId: 'u3', email: 'kim@x.test', firstName: 'Kim', canImpersonate: true })]);
  expect(screen.getByRole('columnheader', { name: 'Admin Inspect' })).toBeTruthy();
  const mine = screen.getByText('Me Admin (you)').closest('tr')!;
  expect(within(mine).queryByRole('button', { name: /Turn (on|off)/ })).toBeNull();
  expect(within(mine).getAllByText('On').length).toBeGreaterThan(0);
  expect(within(screen.getByText('Sam Lee').closest('tr')!).getByRole('button', { name: 'Turn on' })).toBeTruthy();
  expect(within(screen.getByText('Kim Lee').closest('tr')!).getByRole('button', { name: 'Turn off' })).toBeTruthy();
});

it('turning it on sends { canImpersonate: true, reason, code } with no shared prompt, then refreshes the list', async () => {
  patch.mockResolvedValue({ data: { changed: true, canImpersonate: true, endedInspectSessions: 0 } });
  renderTable([me, row({ canImpersonate: false })]);
  fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByText(/They also need two-factor on their own account to use it\./)).toBeTruthy();
  expect(within(dialog).queryByLabelText('Your password')).toBeNull();
  await fill(dialog);
  await waitFor(() => expect(confirmButton(dialog, 'Turn on').disabled).toBe(false));
  fireEvent.click(confirmButton(dialog, 'Turn on'));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
  const [url, body, config] = patch.mock.calls[0];
  expect(url).toBe('/admin/platform-admins/u2/access');
  expect(body).toEqual({ canImpersonate: true, reason: 'Covers support this week', code: '123456' });
  expect(config).toMatchObject({ _stepUpRetried: true });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('turning it off says open inspect sessions end, and sends canImpersonate: false', async () => {
  patch.mockResolvedValue({ data: { changed: true, canImpersonate: false, endedInspectSessions: 2 } });
  renderTable([me, row({ canImpersonate: true })]);
  fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByText(/any inspect session they have open ends now/)).toBeTruthy();
  await fill(dialog);
  await waitFor(() => expect(confirmButton(dialog, 'Turn off').disabled).toBe(false));
  fireEvent.click(confirmButton(dialog, 'Turn off'));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
  expect(patch.mock.calls[0][1]).toMatchObject({ canImpersonate: false });
});

it('an admin without two-factor of their own: the set-up-first message, nothing can be sent', async () => {
  renderTable([me, row({ canImpersonate: false })], { enabled: false });
  fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
  const dialog = screen.getByRole('dialog');
  expect(await within(dialog).findByText(OWN_CODE_SET_UP_FIRST)).toBeTruthy();
  expect(within(dialog).queryByLabelText('Your authenticator code')).toBeNull();
  expect(confirmButton(dialog, 'Turn on').disabled).toBe(true);
  fireEvent.submit(dialog.querySelector('form')!);
  await new Promise((r) => setTimeout(r, 0));
  expect(patch).not.toHaveBeenCalled();
});

it('a 409 PLATFORM_ADMIN_SELF_ACCESS_CHANGE refusal shows its own line and changes nothing', async () => {
  const code = 'PLATFORM_ADMIN_SELF_ACCESS_CHANGE';
  patch.mockRejectedValue(axiosError(409, { code, message: 'server text' }));
  renderTable([me, row({ canImpersonate: false })]);
  fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
  const dialog = screen.getByRole('dialog');
  await fill(dialog);
  await waitFor(() => expect(confirmButton(dialog, 'Turn on').disabled).toBe(false));
  fireEvent.click(confirmButton(dialog, 'Turn on'));
  expect(await within(dialog).findByText(ADMIN_ERROR_TEXT[code]!)).toBeTruthy();
  expect(screen.getByRole('dialog')).toBeTruthy();
});

it('403 STEP_UP_MFA_ENROLMENT_REQUIRED (#573, the same code as #529): the set-up-first state, the field goes away, nothing more is sent', async () => {
  patch.mockRejectedValue(axiosError(403, { code: 'STEP_UP_MFA_ENROLMENT_REQUIRED', message: 'Turn on two-factor authentication for your own account first.' }));
  renderTable([me, row({ canImpersonate: false })]);
  fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
  const dialog = screen.getByRole('dialog');
  await fill(dialog);
  await waitFor(() => expect(confirmButton(dialog, 'Turn on').disabled).toBe(false));
  fireEvent.click(confirmButton(dialog, 'Turn on'));
  expect(await within(dialog).findByText(OWN_CODE_SET_UP_FIRST)).toBeTruthy();
  expect(within(dialog).queryByLabelText('Your authenticator code')).toBeNull();
  expect(confirmButton(dialog, 'Turn on').disabled).toBe(true);
  fireEvent.submit(dialog.querySelector('form')!);
  await new Promise((r) => setTimeout(r, 0));
  expect(patch).toHaveBeenCalledTimes(1);
});

it('a wrong code is shown under the code field', async () => {
  patch.mockRejectedValue(axiosError(403, { code: 'STEP_UP_MFA_INVALID', message: 'Invalid code.' }));
  renderTable([me, row({ canImpersonate: false })]);
  fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
  const dialog = screen.getByRole('dialog');
  await fill(dialog, '000000');
  await waitFor(() => expect(confirmButton(dialog, 'Turn on').disabled).toBe(false));
  fireEvent.click(confirmButton(dialog, 'Turn on'));
  expect(await within(dialog).findByText(ADMIN_ERROR_TEXT.STEP_UP_MFA_INVALID!)).toBeTruthy();
});

it('INSPECT_NOT_ALLOWED (starting Inspect without the right or without two-factor) has a clear message', () => {
  expect(ADMIN_ERROR_TEXT.INSPECT_NOT_ALLOWED).toMatch(/Admin Inspect right/);
  expect(ADMIN_ERROR_TEXT.INSPECT_NOT_ALLOWED).toMatch(/two-factor/);
});
