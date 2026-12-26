jest.mock('../../shared/components/arc/hold-to-confirm/hold-to-confirm', () => ({ __esModule:true, default: ({label,onConfirm,disabled,confirmed}:any) => <button disabled={disabled} onClick={onConfirm}>{confirmed ? "Done" : label}</button> }));
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { api } from '../../shared/api';
import UserDetailPanel from './UserDetailPanel';
import { toast } from '../../shared/lib/toast';

const confirmDeletePassword = async () => { const d = screen.getByRole('dialog', { name: 'Confirm it’s you' }); await userEvent.type(within(d).getByLabelText('Your current password'), 'my-own-password'); await userEvent.click(within(d).getByRole('button', { name: 'Delete' })); };

jest.mock('../../shared/api', () => ({
  api: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock('../../shared/lib/toast', () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warning: jest.fn() },
}));

const mockApi = api as unknown as { get: jest.Mock; post: jest.Mock; patch: jest.Mock; delete: jest.Mock };

function staffRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: 'staff-1',
    staffRef: 'STAFF 1',
    email: 'jordan@example.test',
    firstName: 'Jordan',
    lastName: 'QA',
    phone: null,
    dateOfBirth: null,
    avatarKey: null,
    employmentStatus: 'active',
    startDate: null,
    defaultPayRatePence: 0,
    createdAt: new Date().toISOString(),
    createdByName: null,
    accountStatus: 'active',
    invitationStatus: null,
    mustResetPassword: false,
    pendingInvite: null,
    emergencyContactName: null,
    emergencyContactRelationship: null,
    emergencyContactPhone: null,
    jobRoleId: null,
    preferredName: null,
    employmentType: null,
    address: null,
    city: null,
    postcode: null,
    otherSkills: null,
    yearsExperience: null,
    availableDays: null,
    preferredShiftTimes: null,
    maxHoursPerWeek: null,
    rightToWorkStatus: null,
    documentType: null,
    expiryDate: null,
    languages: null,
    notes: null,
    ...overrides,
  };
}

function managerRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: 'manager-1',
    email: 'bob@example.test',
    firstName: 'Bob',
    lastName: 'Manager',
    phone: null,
    avatarKey: null,
    type: 'internal',
    jobTitle: null,
    createdAt: new Date().toISOString(),
    accountStatus: 'active',
    invitationStatus: null,
    mustResetPassword: false,
    pendingInvite: null,
    ...overrides,
  };
}

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <UserDetailPanel />
    </QueryClientProvider>,
  );
}

const openStaffDetail = (id = 'staff-1') => act(() => {
  document.dispatchEvent(new CustomEvent('open-user-detail', { detail: { id, type: 'staff' } }));
});

const openManagerDetail = (id = 'manager-1') => act(() => {
  document.dispatchEvent(new CustomEvent('open-user-detail', { detail: { id, type: 'manager' } }));
});

// The record's name renders twice (drawer header title + Overview summary)
// — `getAllByText` instead of `getByText` throughout this file, since a
// bare `getByText` throws "Found multiple elements" against either.
const waitForLoaded = (name: string) => waitFor(() => expect(screen.getAllByText(name).length).toBeGreaterThan(0));

beforeEach(() => {
  (URL as any).createObjectURL = jest.fn(() => 'blob:mock-preview-url');
  (URL as any).revokeObjectURL = jest.fn();
  Object.values(mockApi).forEach((m) => m.mockReset());
  mockApi.get.mockImplementation((url: string) => {
    if (url === '/job-roles') return Promise.resolve({ data: [] });
    if (url === '/staff/staff-1') return Promise.resolve({ data: staffRecord() });
    if (url === '/managers/manager-1') return Promise.resolve({ data: managerRecord() });
    return Promise.reject(new Error(`unexpected ${url}`));
  });
});

describe('UserDetailPanel — Staff avatar (Part 3/4)', () => {
  it('renders the avatar as a clickable upload button for a Staff record', async () => {
    mount();
    openStaffDetail();
    await waitForLoaded('Jordan QA');
    expect(screen.getByRole('button', { name: 'Change photo' })).toBeTruthy();
  });

  it('picking a file uploads immediately to POST /staff/:id/avatar and invalidates the record on success', async () => {
    mockApi.post.mockResolvedValue({ data: { avatarKey: 'file-99' } });
    mount();
    openStaffDetail();
    await waitForLoaded('Jordan QA');

    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File([new Uint8Array(10)], 'avatar.png', { type: 'image/png' });
    await userEvent.upload(input, file);

    await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith(
      '/staff/staff-1/avatar',
      expect.anything(),
      expect.objectContaining({ headers: expect.objectContaining({ 'Content-Type': 'multipart/form-data' }) }),
    ));
    const call = mockApi.post.mock.calls[0]!;
    expect(call[1]).toBeInstanceOf(FormData);
    expect((call[1] as FormData).get('file')).toBe(file);
  });

  it('shows "Remove photo" only once an avatar exists, and it calls DELETE /staff/:id/avatar', async () => {
    mockApi.get.mockImplementation((url: string) => {
      if (url === '/job-roles') return Promise.resolve({ data: [] });
      if (url === '/staff/staff-1') return Promise.resolve({ data: staffRecord({ avatarKey: 'file-1' }) });
      return Promise.reject(new Error(`unexpected ${url}`));
    });
    mockApi.delete.mockResolvedValue({ data: { avatarKey: null } });
    mount();
    openStaffDetail();
    await waitForLoaded('Jordan QA');

    const removeButton = screen.getByRole('button', { name: 'Remove photo' });
    await userEvent.click(removeButton);
    await waitFor(() => expect(mockApi.delete).toHaveBeenCalledWith('/staff/staff-1/avatar'));
  });

  it('shows a disabled delete icon when there is no avatar yet', async () => {
    mount();
    openStaffDetail();
    await waitForLoaded('Jordan QA');
    expect(screen.getByRole('button', { name: 'Remove photo' })).toBeDisabled();
  });

  it('a Manager record renders the plain, non-interactive avatar — no Manager avatar endpoint exists yet', async () => {
    mount();
    openManagerDetail();
    await waitForLoaded('Bob Manager');
    expect(screen.queryByRole('button', { name: 'Change photo' })).toBeNull();
  });
});

describe('UserDetailPanel — lifecycle actions match the account state machine', () => {
  const openMenu = async () => userEvent.click(await screen.findByRole('button', { name: 'More actions' }));
  const withManager = (overrides: Record<string, unknown>) => {
    mockApi.get.mockImplementation((url: string) => {
      if (url === '/job-roles') return Promise.resolve({ data: [] });
      if (url === '/managers/manager-1') return Promise.resolve({ data: managerRecord(overrides) });
      return Promise.reject(new Error(`unexpected ${url}`));
    });
  };

  it('accepted Venue Manager (password set, not signed in): shows the real type and state, offers no Reset/Reactivate', async () => {
    withManager({ type: 'venue', accountStatus: 'invited', invitationStatus: 'accepted', pendingInvite: { sendNumber: 1, maxSendAttempts: 3 } });
    mount();
    openManagerDetail();
    await waitForLoaded('Bob Manager');
    expect(screen.getAllByText('Awaiting first sign-in').length).toBeGreaterThan(0);
    expect(screen.queryByText('Pending — invite not sent')).toBeNull();
    expect(screen.getByText(/becomes active the first time they sign in to the ADOLPHUS mobile app/)).toBeInTheDocument();
    await openMenu();
    expect(screen.queryByRole('button', { name: /Reset password/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Reactivate/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Send a new setup link/ })).toBeInTheDocument();
  });

  it('invited with no invitation sent: offers Send invitation, not Reset/Reactivate', async () => {
    withManager({ accountStatus: 'invited', invitationStatus: null, pendingInvite: null });
    mount();
    openManagerDetail();
    await waitForLoaded('Bob Manager');
    await openMenu();
    expect(screen.getByRole('button', { name: /Send invitation/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Reset password/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Reactivate/ })).toBeNull();
  });

  it('active: Reset password and Suspend; suspended: Reactivate; deactivated: neither', async () => {
    withManager({ accountStatus: 'active' });
    const { unmount } = mount();
    openManagerDetail();
    await waitForLoaded('Bob Manager');
    await openMenu();
    expect(screen.getByRole('button', { name: /Reset password/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Suspend/ })).toBeInTheDocument();
    unmount();

    withManager({ accountStatus: 'suspended' });
    const second = mount();
    openManagerDetail();
    await waitForLoaded('Bob Manager');
    await openMenu();
    expect(screen.getByRole('button', { name: /Reactivate/ })).toBeInTheDocument();
    second.unmount();

    withManager({ accountStatus: 'deactivated' });
    mount();
    openManagerDetail();
    await waitForLoaded('Bob Manager');
    await openMenu();
    expect(screen.queryByRole('button', { name: /Reactivate/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Reset password/ })).toBeNull();
  });

  it('labels a CEO as CEO and the Initial Manager as such', async () => {
    withManager({ type: 'ceo' });
    const { unmount } = mount();
    openManagerDetail();
    await waitForLoaded('Bob Manager');
    expect(screen.getByText('Manager • CEO')).toBeInTheDocument();
    unmount();
    withManager({ type: 'internal', isInitialManager: true });
    mount();
    openManagerDetail();
    await waitForLoaded('Bob Manager');
    expect(screen.getByText('Manager • Initial Manager')).toBeInTheDocument();
  });

  it('Hold completion opens the current-password step-up (decision 73 b); only the password submit deletes, and a refusal is shown', async () => {
    withManager({accountStatus:'active'});
    mockApi.delete.mockRejectedValue({response:{status:403,data:{message:'Re-enter your current password to continue.'}}});
    mount();openManagerDetail();await waitForLoaded('Bob Manager');await openMenu();
    await userEvent.click(screen.getByRole('button',{name:'Hold to delete user'}));
    expect(mockApi.delete).not.toHaveBeenCalled();
    expect(screen.getByText(/shifts, attendance and payroll history are kept/)).toBeInTheDocument();
    await confirmDeletePassword();
    await waitFor(()=>expect(mockApi.delete).toHaveBeenCalledWith('/managers/manager-1', { data: { currentPassword: 'my-own-password' } }));
    await waitFor(()=>expect(toast.error).toHaveBeenCalledWith('Re-enter your current password to continue.'));
  });
});


describe('staff field panel presentation',()=>{
  it('uses Pending without invite counters and removes Preferred name',async()=>{
    mockApi.get.mockImplementation((url:string)=>url==='/staff/staff-1'?Promise.resolve({data:staffRecord({accountStatus:'invited',invitationStatus:'pending',pendingInvite:{sendNumber:2}})}):Promise.resolve({data:[]}));
    mount();openStaffDetail();await waitForLoaded('Jordan QA');
    expect(screen.getAllByText('Pending',{exact:true})).toHaveLength(2);
    expect(screen.queryByText(/Pending invite/)).toBeNull();expect(screen.queryByText('Preferred name')).toBeNull();
  });
  it('opens a field with the keyboard and Escape cancels without saving',async()=>{
    mount();openStaffDetail();await waitForLoaded('Jordan QA');
    const value=screen.getByRole('button',{name:'Edit Name value'});value.focus();await userEvent.keyboard('{Enter}');
    const input=screen.getByRole('textbox',{name:'First name'});await userEvent.clear(input);await userEvent.type(input,'Unsaved');await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('button',{name:'Edit Name value'})).toHaveTextContent('Jordan');expect(mockApi.patch).not.toHaveBeenCalled();
  });
});


describe('delete state belongs to its target user', () => {
  const openMenu = () => userEvent.click(screen.getByRole('button', {name:'More actions'}));
  it('shows a fresh hold button for another user after a successful delete', async () => {
    mockApi.get.mockImplementation((url:string)=>Promise.resolve({data:url==='/managers/manager-2'?managerRecord({id:'manager-2',firstName:'Alice'}):url==='/managers/manager-1'?managerRecord():[]}));
    mockApi.delete.mockResolvedValue({});
    mount();openManagerDetail();await waitForLoaded('Bob Manager');await openMenu();
    await userEvent.click(screen.getByRole('button',{name:'Hold to delete user'}));
    await confirmDeletePassword();
    await waitFor(()=>expect(mockApi.delete).toHaveBeenCalledWith('/managers/manager-1', { data: { currentPassword: 'my-own-password' } }));
    await waitFor(()=>expect(toast.success).toHaveBeenCalledWith('User deleted.'));
    openManagerDetail('manager-2');await waitForLoaded('Alice Manager');await waitFor(()=>expect(screen.queryAllByText('Bob Manager')).toHaveLength(0));await openMenu();
    expect(screen.getByRole('button',{name:'Hold to delete user'})).toBeEnabled();
    expect(screen.queryByRole('button',{name:'Done'})).toBeNull();
  });
  it('a late delete response does not close another user or disable their hold button', async () => {
    let finish!: (value:unknown)=>void;
    mockApi.delete.mockImplementation(()=>new Promise(resolve=>{finish=resolve}));
    mockApi.get.mockImplementation((url:string)=>Promise.resolve({data:url==='/managers/manager-2'?managerRecord({id:'manager-2',firstName:'Alice'}):url==='/managers/manager-1'?managerRecord():[]}));
    mount();openManagerDetail();await waitForLoaded('Bob Manager');await openMenu();
    await userEvent.click(screen.getByRole('button',{name:'Hold to delete user'}));
    await confirmDeletePassword();
    openManagerDetail('manager-2');await waitForLoaded('Alice Manager');await waitFor(()=>expect(screen.queryAllByText('Bob Manager')).toHaveLength(0));await openMenu();
    expect(screen.getByRole('button',{name:'Hold to delete user'})).toBeEnabled();
    await act(async()=>{finish({});});
    expect(screen.getByRole('button',{name:'Hold to delete user'})).toBeEnabled();
    expect(screen.queryByRole('button',{name:'Done'})).toBeNull();
  });
});

describe('UserDetailPanel — Phase C1 invitation polling (bounded backoff)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });
  const tick = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
  const recordCalls = () => mockApi.get.mock.calls.filter(([u]: [string]) => u === '/staff/staff-1').length;

  it('re-reads a queued invitation at 2 → 4 → 8 → 15 s (not every 2 s) and stops after 3 minutes', async () => {
    mockApi.get.mockImplementation((url: string) => {
      if (url === '/job-roles') return Promise.resolve({ data: [] });
      if (url === '/staff/staff-1') return Promise.resolve({ data: staffRecord({ accountStatus: 'invited', invitationStatus: 'queued' }) });
      return Promise.resolve({ data: [] });
    });
    mount();
    openStaffDetail();
    await tick(20);
    expect(recordCalls()).toBe(1);
    await tick(2_100);
    expect(recordCalls()).toBe(2);
    await tick(2_000); // ≈ 4.1 s: the old 2 s poll would have fetched again
    expect(recordCalls()).toBe(2);
    await tick(2_100); // ≈ 6.2 s
    expect(recordCalls()).toBe(3);
    await tick(200_000);
    const atWindowEnd = recordCalls();
    expect(atWindowEnd).toBeLessThanOrEqual(16); // 1 load + 2, 6, 14, then every 15 s up to the 3-minute mark
    await tick(600_000);
    expect(recordCalls()).toBe(atWindowEnd);
  });
});

describe('UserDetailPanel — organisation Managers list follows the effective manager.manage (decision 101, F5)', () => {
  const withCapabilities = (manage: boolean) => {
    mockApi.get.mockImplementation((url: string) => {
      if (url === '/job-roles') return Promise.resolve({ data: [] });
      if (url === '/managers/manager-1') return Promise.resolve({ data: managerRecord({ type: 'venue' }) });
      if (url === '/auth/capabilities') return Promise.resolve({ data: { 'manager.manage': manage } });
      return Promise.reject(new Error(`unexpected ${url}`));
    });
  };

  it('without it (a CEO with no workspace and no explicit grant) Timeline, Email, Notes and Assigned staff are not offered', async () => {
    withCapabilities(false);
    mount();
    openManagerDetail();
    await waitForLoaded('Bob Manager');
    await waitFor(() => expect(mockApi.get).toHaveBeenCalledWith('/auth/capabilities'));
    await waitFor(() => expect(screen.queryByText('Timeline')).toBeNull());
    expect(screen.queryByText('Email')).toBeNull();
    expect(screen.queryByText('Notes')).toBeNull();
    expect(screen.queryByText('Assigned staff')).toBeNull();
  });

  it('with it, the Timeline and Email tabs are offered', async () => {
    withCapabilities(true);
    mount();
    openManagerDetail();
    await waitForLoaded('Bob Manager');
    expect(await screen.findByText('Timeline')).toBeInTheDocument();
    expect(screen.getByText('Email')).toBeInTheDocument();
  });
});

describe('email change step-up (owner H64/H99; BUG-036)', () => {
  // Mirrors the H99 server for a session signed in long ago (no step-up grant): only the inline password + current
  // authenticator code in the request itself is accepted; anything less is 403 STEP_UP_REQUIRED.
  const inlineProofOnly = (result: unknown) => (_url: string, body: { currentPassword?: string; code?: string }) =>
    body.currentPassword === 'my-own-password' && body.code === '123456'
      ? Promise.resolve({ data: result })
      : Promise.reject({ response: { status: 403, data: { code: 'STEP_UP_REQUIRED' } } });
  const editEmail = async (to: string) => {
    const value = screen.getByRole('button', { name: 'Edit Email value' }); value.focus(); await userEvent.keyboard('{Enter}');
    const input = screen.getByRole('textbox', { name: 'Email' }); await userEvent.clear(input); await userEvent.type(input, `${to}{Enter}`);
  };
  const proveInDialog = async (button: string) => {
    const dialog = await screen.findByRole('dialog', { name: 'Confirm it’s you' });
    await userEvent.type(within(dialog).getByLabelText('Your current password'), 'my-own-password');
    await userEvent.type(await within(dialog).findByLabelText('Authenticator code'), '123456');
    await userEvent.click(within(dialog).getByRole('button', { name: button }));
  };

  it('an old session with no grant: one prompt (this dialog), password + code inline → success; every request opts out of the shared prompt', async () => {
    mockApi.get.mockImplementation((url: string) =>
      Promise.resolve({ data: url === '/staff/staff-1' ? staffRecord() : url === '/auth/mfa' ? { enabled: true } : [] }),
    );
    mockApi.patch.mockImplementation(inlineProofOnly({ status: 'pending_verification' }));
    mount(); openStaffDetail(); await waitForLoaded('Jordan QA');
    await editEmail('new@example.test');
    await proveInDialog('Send confirmation link');
    expect(await screen.findByText(/Confirmation link sent to new@example.test/)).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Confirm it’s you' })).not.toBeInTheDocument();
    expect(mockApi.patch).toHaveBeenNthCalledWith(1, '/staff/staff-1/email', { email: 'new@example.test' }, { _stepUpRetried: true });
    expect(mockApi.patch).toHaveBeenLastCalledWith('/staff/staff-1/email', { email: 'new@example.test', currentPassword: 'my-own-password', code: '123456' }, { _stepUpRetried: true });
    for (const call of mockApi.patch.mock.calls) expect(call[2]).toEqual({ _stepUpRetried: true });
  });

  it('an INVITED target opens the same dialog with the same proof; its address is corrected at once (no "link sent")', async () => {
    mockApi.get.mockImplementation((url: string) =>
      Promise.resolve({ data: url === '/staff/staff-1' ? staffRecord({ accountStatus: 'invited', invitationStatus: 'pending' }) : url === '/auth/mfa' ? { enabled: true } : [] }),
    );
    mockApi.patch.mockImplementation(inlineProofOnly({ email: 'new@example.test' }));
    mount(); openStaffDetail(); await waitForLoaded('Jordan QA');
    await editEmail('new@example.test');
    expect(await screen.findByText(/The pending invitation will use/)).toBeInTheDocument();
    await proveInDialog('Change email');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Confirm it’s you' })).not.toBeInTheDocument());
    expect(mockApi.patch).toHaveBeenLastCalledWith('/staff/staff-1/email', { email: 'new@example.test', currentPassword: 'my-own-password', code: '123456' }, { _stepUpRetried: true });
    expect(screen.queryByText(/Confirmation link sent/)).not.toBeInTheDocument();
  });

  it('a dialog submit still answered STEP_UP_REQUIRED (an old window) is not a dead end: the dialog says to sign in again', async () => {
    mockApi.get.mockImplementation((url: string) =>
      Promise.resolve({ data: url === '/staff/staff-1' ? staffRecord() : url === '/auth/mfa' ? { enabled: true } : [] }),
    );
    mockApi.patch.mockRejectedValue({ response: { status: 403, data: { code: 'STEP_UP_REQUIRED' } } });
    mount(); openStaffDetail(); await waitForLoaded('Jordan QA');
    await editEmail('new@example.test');
    await proveInDialog('Send confirmation link');
    const dialog = screen.getByRole('dialog', { name: 'Confirm it’s you' });
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('sign out and sign back in');
    expect(within(dialog).getByLabelText('Authenticator code')).toHaveValue('');
  });
});
