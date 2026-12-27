import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import axios from 'axios';

import { api } from '../../../shared/api';
import { installStepUpRetry, registerStepUpHandler } from '../../../shared/lib/step-up-retry';
import { MFA_STATUS_KEY } from '../../auth/mfa/mfaApi';
import { OWN_CODE_SET_UP_FIRST } from './AdminActionDialog';
import { OWN_MFA_STATUS_QUERY_KEY } from './AdminRightsDialog';
import { adminApi } from './adminPanelApi';
import { renderWithQuery, routeGet } from './adminPanelTestKit';
import PlatformAdminsTable from './PlatformAdminsTable';

/**
 * Owner rule R.4 (tw-be #529, H100 (a)): granting or removing platform admin needs the acting admin's own current
 * authenticator code in the request. The network is mocked here only.
 */
jest.mock('../../../shared/api', () => ({ api: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() } }));
const get = api.get as jest.Mock;
const post = api.post as jest.Mock;
const del = api.delete as jest.Mock;

const axiosError = (status: number, data: Record<string, unknown>) => ({ isAxiosError: true, response: { status, data } });
const admins = [
  { userId: 'me', firstName: 'Me', lastName: 'Admin', email: 'me@x.test', organisationName: 'A', twoFactorEnabled: true, grantedAt: '2026-10-01T00:00:00Z', grantedBy: null, isYou: true },
  { userId: 'u2', firstName: 'Sam', lastName: 'Lee', email: 'sam@x.test', organisationName: 'B', twoFactorEnabled: false, grantedAt: '2026-10-02T00:00:00Z', grantedBy: null, isYou: false },
];

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  del.mockReset();
});

function openRemove(ownMfa: unknown = { enabled: true }) {
  routeGet(get, ownMfa === undefined ? {} : { '/auth/mfa': ownMfa });
  renderWithQuery(<PlatformAdminsTable admins={admins} loading={false} error={false} onAdd={jest.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  return screen.getByRole('dialog');
}
const removeButton = (dialog: HTMLElement) => within(dialog).getByRole('button', { name: 'Remove' }) as HTMLButtonElement;

async function submitWithCode(dialog: HTMLElement, code = '123456') {
  fireEvent.change(within(dialog).getByLabelText('Reason (saved to the audit log)'), { target: { value: 'Left the company' } });
  fireEvent.change(await within(dialog).findByLabelText('Your authenticator code'), { target: { value: code } });
  await waitFor(() => expect(removeButton(dialog).disabled).toBe(false));
  fireEvent.click(removeButton(dialog));
}

it('reads the existing two-factor status entry (the same key as the Security page), with no new query key', () => {
  expect(OWN_MFA_STATUS_QUERY_KEY).toEqual(MFA_STATUS_KEY);
});

it('the dialog asks for the code only: no password field, no "only if you use 2FA" wording', async () => {
  const dialog = openRemove();
  expect(await within(dialog).findByLabelText('Your authenticator code')).toBeTruthy();
  expect(within(dialog).queryByLabelText('Your password')).toBeNull();
  expect(within(dialog).queryByText(/only if you use 2FA/)).toBeNull();
  expect(within(dialog).getByText(/Confirm with the current code from your authenticator app\./)).toBeTruthy();
});

it('while the admin’s own status loads, nothing can be sent', async () => {
  get.mockImplementation(() => new Promise(() => undefined));
  renderWithQuery(<PlatformAdminsTable admins={admins} loading={false} error={false} onAdd={jest.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  const dialog = screen.getByRole('dialog');
  expect(removeButton(dialog).disabled).toBe(true);
  fireEvent.submit(dialog.querySelector('form')!);
  await new Promise((r) => setTimeout(r, 0));
  expect(del).not.toHaveBeenCalled();
});

it('an admin without two-factor of their own: the set-up-first message, no code field, nothing can be sent', async () => {
  const dialog = openRemove({ enabled: false });
  expect(await within(dialog).findByText(OWN_CODE_SET_UP_FIRST)).toBeTruthy();
  expect(within(dialog).queryByLabelText('Your authenticator code')).toBeNull();
  expect(removeButton(dialog).disabled).toBe(true);
  fireEvent.change(within(dialog).getByLabelText('Reason (saved to the audit log)'), { target: { value: 'Left the company' } });
  fireEvent.submit(dialog.querySelector('form')!);
  await new Promise((r) => setTimeout(r, 0));
  expect(del).not.toHaveBeenCalled();
});

it('an unreadable status still shows the field: the server decides', async () => {
  const dialog = openRemove(undefined); // GET /auth/mfa answers 404 here
  expect(await within(dialog).findByLabelText('Your authenticator code')).toBeTruthy();
  await waitFor(() => expect(removeButton(dialog).disabled).toBe(false));
});

it('403 STEP_UP_MFA_ENROLMENT_REQUIRED: the set-up-first message is announced, the field goes away, nothing more can be sent', async () => {
  del.mockRejectedValue(axiosError(403, { code: 'STEP_UP_MFA_ENROLMENT_REQUIRED', message: 'Set up two-factor authentication on your own account to manage platform admins.' }));
  const dialog = openRemove();
  await submitWithCode(dialog);
  expect((await within(dialog).findByRole('alert')).textContent).toBe(OWN_CODE_SET_UP_FIRST);
  expect(within(dialog).queryByLabelText('Your authenticator code')).toBeNull();
  expect(removeButton(dialog).disabled).toBe(true);
  expect(del).toHaveBeenCalledTimes(1);
});

it.each([
  ['STEP_UP_MFA_REQUIRED', 'Enter the 6-digit code from your authenticator app.'],
  ['STEP_UP_MFA_INVALID', 'That code didn’t work. Enter the current code from your authenticator app.'],
])('403 %s: shown under the code field, the spent code is cleared, the reason kept, no toast', async (code, text) => {
  del.mockRejectedValue(axiosError(403, { code, message: 'x' }));
  const dialog = openRemove();
  await submitWithCode(dialog);
  const alert = await within(dialog).findByRole('alert');
  expect(alert.textContent).toBe(text);
  const field = within(dialog).getByLabelText('Your authenticator code') as HTMLInputElement;
  expect(field.value).toBe('');
  expect(field.getAttribute('aria-invalid')).toBe('true');
  expect(field.getAttribute('aria-describedby')).toBe(alert.id);
  expect((within(dialog).getByLabelText('Reason (saved to the audit log)') as HTMLTextAreaElement).value).toBe('Left the company');
});

it('a code that is not 6 digits is never sent', async () => {
  const dialog = openRemove();
  await submitWithCode(dialog, '12345');
  expect(within(dialog).getByRole('alert').textContent).toBe('Enter the 6-digit code from your authenticator app.');
  expect(del).not.toHaveBeenCalled();
});

describe('the shared "Confirm it’s you" prompt never opens over these two routes', () => {
  it('both requests carry the per-request opt-out the shared interceptor honours', async () => {
    post.mockResolvedValue({ data: { granted: true, revokedSessions: 0 } });
    del.mockResolvedValue({ data: { revoked: true } });
    await adminApi.grantPlatformAdmin('u2', 'On call', '123456');
    await adminApi.revokePlatformAdmin('u2', 'Left', '654321');
    expect(post).toHaveBeenCalledWith('/admin/platform-admins/u2', { reason: 'On call', code: '123456' }, { _stepUpRetried: true });
    expect(del).toHaveBeenCalledWith('/admin/platform-admins/u2', { _stepUpRetried: true, data: { reason: 'Left', code: '654321' } });
  });

  it('through the REAL step-up interceptor, a 403 STEP_UP_MFA_REQUIRED on either request goes back to the dialog; the prompt handler is never called', async () => {
    // The exact configs adminApi sends (captured from the mocked transport) replayed through a real axios instance with the
    // real shared interceptor installed.
    post.mockResolvedValue({ data: { granted: true, revokedSessions: 0 } });
    del.mockResolvedValue({ data: { revoked: true } });
    await adminApi.grantPlatformAdmin('u2', 'On call', '');
    await adminApi.revokePlatformAdmin('u2', 'Left', '');
    const grantConfig = post.mock.calls[0][2] as Record<string, unknown>;
    const revokeConfig = del.mock.calls[0][1] as Record<string, unknown>;

    const handler = jest.fn().mockResolvedValue(true);
    const unregister = registerStepUpHandler(handler);
    const instance = axios.create({
      adapter: (config) => Promise.reject(Object.assign(new Error('403'), { isAxiosError: true, config, response: { status: 403, data: { code: 'STEP_UP_MFA_REQUIRED' }, headers: {}, config } })),
    });
    installStepUpRetry(instance);
    try {
      await expect(instance.post('/admin/platform-admins/u2', { reason: 'On call', code: '' }, { ...grantConfig })).rejects.toMatchObject({ response: { status: 403 } });
      await expect(instance.delete('/admin/platform-admins/u2', { ...revokeConfig })).rejects.toMatchObject({ response: { status: 403 } });
      expect(handler).not.toHaveBeenCalled();
      // Control: the same answer WITHOUT the opt-out does open the prompt, so the assertion above can fail.
      await instance.post('/admin/some-other-route', {}).catch(() => undefined);
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
  });
});
