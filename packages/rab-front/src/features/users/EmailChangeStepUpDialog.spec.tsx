import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { api } from '../../shared/api';
import { MFA_STATUS_KEY } from '../auth/mfa/mfaApi';
import EmailChangeStepUpDialog, { OWN_MFA_STATUS_QUERY_KEY } from './EmailChangeStepUpDialog';

jest.mock('../../shared/api', () => ({ api: { get: jest.fn() } }));
const mockGet = (api as unknown as { get: jest.Mock }).get;

const refusal = (code: string, message = 'x') => ({ isAxiosError: true, response: { status: 403, data: { code, message } } });

function mount(onSubmit: jest.Mock, mfa: (() => Promise<unknown>) | { enabled: boolean } = { enabled: false }) {
  mockGet.mockImplementation((url: string) =>
    url !== '/auth/mfa' ? Promise.reject(new Error(url)) : typeof mfa === 'function' ? mfa().then((data) => ({ data })) : Promise.resolve({ data: mfa }),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <EmailChangeStepUpDialog newEmail="new@example.test" onSubmit={onSubmit} onCancel={jest.fn()} />
    </QueryClientProvider>,
  );
}

const send = () => screen.getByRole('button', { name: 'Send confirmation link' });
const typePassword = (value = 'my-own-password') =>
  fireEvent.change(screen.getByLabelText('Your current password'), { target: { value } });

beforeEach(() => mockGet.mockReset());

it('shares the Security page’s own two-factor status cache entry (same key, no cross-feature import in the dialog)', () => {
  expect(OWN_MFA_STATUS_QUERY_KEY).toEqual(MFA_STATUS_KEY);
});

it('two-factor off: asks for the administrator’s own password only, explains the change is pending, and submits it', async () => {
  const onSubmit = jest.fn().mockResolvedValue(undefined);
  mount(onSubmit);
  expect(screen.getByText(/keeps its current email until that link is used/)).toBeInTheDocument();
  await waitFor(() => expect(mockGet).toHaveBeenCalledWith('/auth/mfa'));
  typePassword();
  await waitFor(() => expect(send()).toBeEnabled());
  expect(screen.queryByLabelText('Authenticator code')).not.toBeInTheDocument();
  fireEvent.click(send());
  await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ currentPassword: 'my-own-password' }));
});

it('waits for the status: no request can go out while it is still loading', async () => {
  const onSubmit = jest.fn();
  let resolve!: (v: unknown) => void;
  const pending = new Promise((r) => { resolve = r; });
  mount(onSubmit, () => pending);
  typePassword();
  expect(send()).toBeDisabled();
  fireEvent.submit(send().closest('form')!);
  expect(onSubmit).not.toHaveBeenCalled();
  resolve({ enabled: true });
  expect(await screen.findByLabelText('Authenticator code')).toBeInTheDocument();
});

it('two-factor on: also needs a 6-digit authenticator code, says a recovery code won’t work, and sends both together', async () => {
  const onSubmit = jest.fn().mockResolvedValue(undefined);
  mount(onSubmit, { enabled: true });
  const code = await screen.findByLabelText('Authenticator code');
  expect(screen.getByText('The 6-digit code from your authenticator app. A recovery code won’t work here.')).toBeInTheDocument();
  typePassword();
  expect(send()).toBeDisabled(); // no code yet
  fireEvent.change(code, { target: { value: 'ABCD-1234' } }); // letters never reach the field
  expect(code).toHaveValue('1234');
  expect(send()).toBeDisabled();
  fireEvent.change(code, { target: { value: '123 456' } });
  expect(send()).toBeEnabled();
  fireEvent.click(send());
  await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ currentPassword: 'my-own-password', code: '123456' }));
});

it('STEP_UP_MFA_REQUIRED (the status could not be read): the code field appears with a clear message; nothing changed', async () => {
  const onSubmit = jest.fn().mockRejectedValueOnce(refusal('STEP_UP_MFA_REQUIRED')).mockResolvedValueOnce(undefined);
  mount(onSubmit, () => Promise.reject(new Error('offline')));
  typePassword();
  await waitFor(() => expect(send()).toBeEnabled());
  fireEvent.click(send());
  expect(await screen.findByRole('alert')).toHaveTextContent('Enter the 6-digit code from your authenticator app to confirm this change.');
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  expect(screen.getByLabelText('Your current password')).toHaveValue('my-own-password');
  expect(onSubmit).toHaveBeenCalledWith({ currentPassword: 'my-own-password' });
  fireEvent.change(screen.getByLabelText('Authenticator code'), { target: { value: '654321' } });
  fireEvent.click(send());
  await waitFor(() => expect(onSubmit).toHaveBeenLastCalledWith({ currentPassword: 'my-own-password', code: '654321' }));
});

it('STEP_UP_MFA_INVALID: a wrong code is shown under the field, the code is cleared, the dialog stays open', async () => {
  const onSubmit = jest.fn().mockRejectedValue(refusal('STEP_UP_MFA_INVALID'));
  mount(onSubmit, { enabled: true });
  fireEvent.change(await screen.findByLabelText('Authenticator code'), { target: { value: '000000' } });
  typePassword();
  fireEvent.click(send());
  expect(await screen.findByRole('alert')).toHaveTextContent('That code didn’t work. Check your authenticator app and try again.');
  expect(screen.getByLabelText('Authenticator code')).toHaveValue('');
  expect(screen.getByLabelText('Authenticator code')).toHaveAttribute('aria-invalid', 'true');
  expect(send()).toBeDisabled();
  expect(screen.getByRole('dialog')).toBeInTheDocument();
});

it('a wrong password is shown under the password field; the dialog stays open', async () => {
  const onSubmit = jest.fn().mockRejectedValue({ response: { status: 403, data: { message: 'Re-enter your current password to continue.' } } });
  mount(onSubmit);
  typePassword('wrong');
  await waitFor(() => expect(send()).toBeEnabled());
  fireEvent.click(send());
  expect(await screen.findByRole('alert')).toHaveTextContent('That password didn’t work. Check it and try again.');
  expect(screen.getByLabelText('Your current password')).toHaveAttribute('aria-invalid', 'true');
  expect(screen.getByRole('dialog')).toBeInTheDocument();
});

it('a leftover STEP_UP_REQUIRED after a submit is never a silent dead end: it says to sign in again', async () => {
  const onSubmit = jest.fn().mockRejectedValue(refusal('STEP_UP_REQUIRED', 'Confirm your own current password to change this email.'));
  mount(onSubmit, { enabled: true });
  fireEvent.change(await screen.findByLabelText('Authenticator code'), { target: { value: '123456' } });
  typePassword();
  fireEvent.click(send());
  expect(await screen.findByRole('alert')).toHaveTextContent('For your security, sign out and sign back in, then try this change again.');
  expect(screen.getByLabelText('Authenticator code')).toHaveValue('');
  expect(screen.getByRole('dialog')).toBeInTheDocument();
});

it('any other refusal after a submit that carried a code (a 409 on the target) clears the spent code and shows the server message', async () => {
  const onSubmit = jest.fn().mockRejectedValue({ isAxiosError: true, response: { status: 409, data: { code: 'EMAIL_TAKEN', message: 'That email is already in use.' } } });
  mount(onSubmit, { enabled: true });
  fireEvent.change(await screen.findByLabelText('Authenticator code'), { target: { value: '123456' } });
  typePassword();
  fireEvent.click(send());
  expect(await screen.findByRole('alert')).toHaveTextContent('That email is already in use.');
  expect(screen.getByLabelText('Authenticator code')).toHaveValue('');
  expect(screen.getByLabelText('Your current password')).toHaveValue('my-own-password');
  expect(send()).toBeDisabled();
});

it('an invited target: the same proof, with copy that says the invitation’s address is corrected (no confirmation link)', async () => {
  const onSubmit = jest.fn().mockResolvedValue(undefined);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mockGet.mockResolvedValue({ data: { enabled: true } });
  render(
    <QueryClientProvider client={qc}>
      <EmailChangeStepUpDialog newEmail="new@example.test" invited onSubmit={onSubmit} onCancel={jest.fn()} />
    </QueryClientProvider>,
  );
  expect(screen.getByText(/The pending invitation will use/)).toBeInTheDocument();
  expect(screen.queryByText(/confirmation link/)).not.toBeInTheDocument();
  fireEvent.change(await screen.findByLabelText('Authenticator code'), { target: { value: '123456' } });
  typePassword();
  fireEvent.click(screen.getByRole('button', { name: 'Change email' }));
  await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ currentPassword: 'my-own-password', code: '123456' }));
});

it('a password-less actor (STEP_UP_UNAVAILABLE) is told why; too many password attempts (429 STEP_UP_RATE_LIMITED) says when to retry', async () => {
  const onSubmit = jest
    .fn()
    .mockRejectedValueOnce(refusal('STEP_UP_UNAVAILABLE'))
    .mockRejectedValueOnce({ isAxiosError: true, response: { status: 429, data: { code: 'STEP_UP_RATE_LIMITED', retryAfter: 120 } } });
  mount(onSubmit);
  typePassword();
  await waitFor(() => expect(send()).toBeEnabled());
  fireEvent.click(send());
  expect(await screen.findByRole('alert')).toHaveTextContent('Your account signs in without a password, so it can’t confirm this change.');
  fireEvent.click(send());
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Too many attempts. Try again in 2 minutes.'));
  expect(screen.getByRole('dialog')).toBeInTheDocument();
});
