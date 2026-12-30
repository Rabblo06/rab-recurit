import { fireEvent, screen, waitFor, within } from '@testing-library/react';

import { api } from '../../../shared/api';
import GeneralTab from './GeneralTab';
import { ME, renderWithQuery, routeGet, user } from './adminPanelTestKit';

jest.mock('../../../shared/api', () => ({ api: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() } }));
jest.mock('./OrganisationDetailHost', () => ({ openOrganisationDetailDrawer: jest.fn() }));
const get = api.get as jest.Mock;
const post = api.post as jest.Mock;

const enrolled = user();
const notEnrolled = user({ id: 'u2-00000-4000-8000-000000000002', firstName: 'Sam', lastName: 'Patel', email: 'sam@example.test', roleKeys: ['venue_manager'], roles: ['Venue Manager'], twoFactor: { enabled: false, enabledAt: null, recoveryCodesRemaining: null, recoveryCodesTotal: null } });
const otherAdmin = user({ id: 'u3-00000-4000-8000-000000000003', firstName: 'Jordan', lastName: 'Lee', email: 'jordan@crewflow.test', isPlatformAdmin: true });
const me = user({ id: ME.id, firstName: 'Issac', lastName: 'Admin', email: 'issac@crewflow.test', isPlatformAdmin: true });

function routes(searchSpy?: jest.Mock) {
  routeGet(get, {
    '/auth/mfa': { enabled: true },
    '/admin/general': { version: 'v0.3.0', latestVersion: null, commit: null },
    '/admin/overview': { organisations: { total: 7, active: 6, suspended: 1 }, users: { total: 1284, signedInLast7Days: 412 }, sessions: { active: 538, platformAdminSessionsToday: 31 }, platformAdmins: { active: 2 }, workspaces: { ready: 11, creating: 1, failed: 1, other: 0 } },
    '/admin/migrations': { applied: 211, latest: 'AdminPanelReadFunctions1786720100000', pending: 0 },
    '/admin/platform-admins': [
      { userId: ME.id, firstName: 'Issac', lastName: 'Admin', email: 'issac@crewflow.test', organisationName: 'HQ', twoFactorEnabled: true, grantedAt: '2026-09-02T00:00:00Z', grantedBy: null, isYou: true },
      { userId: otherAdmin.id, firstName: 'Jordan', lastName: 'Lee', email: 'jordan@crewflow.test', organisationName: 'HQ', twoFactorEnabled: false, grantedAt: '2026-10-14T00:00:00Z', grantedBy: { userId: ME.id, name: 'Issac Admin' }, isYou: false },
    ],
    '/admin/users/search': (params?: Record<string, unknown>) => {
      searchSpy?.(params);
      return [enrolled, notEnrolled, otherAdmin, me];
    },
    [`/admin/users/${enrolled.id}/summary`]: { ...enrolled, sessions: { total: 3, managerWeb: 2, venueManagerApp: 1, staffApp: 0 }, lastSignInProvider: 'google', failedSignIns24h: 0 },
  });
}

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  routes();
});

it('stat cards show the server’s numbers; a missing commit is "Unknown", never invented', async () => {
  renderWithQuery(<GeneralTab meId={ME.id} />);
  await waitFor(() => expect(screen.getByText('1,284')).toBeTruthy());
  expect(screen.getByText('v0.3.0')).toBeTruthy();
  expect(screen.getByText(/Commit Unknown · 211 migrations applied/)).toBeTruthy();
  expect(screen.getByText('6 active · 1 suspended')).toBeTruthy();
  expect(screen.getByText('412 signed in this week')).toBeTruthy();
  expect(screen.getByText('31 platform-admin sessions today')).toBeTruthy();
});

it('User security table: On/Off badge, enabled date, "8 of 10" recovery codes, organisation + role columns, footer copy', async () => {
  renderWithQuery(<GeneralTab meId={ME.id} />);
  const table = await screen.findByRole('region', { name: 'User security' });
  await waitFor(() => expect(within(table).getByText('Alex Morgan')).toBeTruthy());
  const row = within(table).getByText('Alex Morgan').closest('tr')!;
  expect(within(row).getByText('On')).toBeTruthy();
  expect(within(row).getByText('8 of 10')).toBeTruthy();
  expect(within(row).getByText('Example Agency Ltd')).toBeTruthy();
  expect(within(row).getByText('CEO')).toBeTruthy();
  expect(screen.getByText('A user who lost their phone signs in with a recovery code.')).toBeTruthy();
  for (const copy of ['Available to every role', 'Verified on every platform', 'Secure account recovery']) expect(screen.getByText(copy)).toBeTruthy();
});

it('owner 27 Dec 2026 (like Twenty): no "Reset 2FA" anywhere: not on a row, not on the user card, no Actions column, and nothing is posted', async () => {
  renderWithQuery(<GeneralTab meId={ME.id} />);
  const table = await screen.findByRole('region', { name: 'User security' });
  await waitFor(() => expect(within(table).getByText('Alex Morgan')).toBeTruthy());
  expect(within(table).queryByRole('columnheader', { name: 'Actions' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Show Alex Morgan' }));
  const card = await screen.findByLabelText('User Alex Morgan');
  expect(within(card).getByRole('button', { name: 'Sign out everywhere' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /reset 2fa|reset two-factor/i })).toBeNull();
  expect(screen.queryByText(/reset 2fa/i)).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

it('role filter (in place of the design’s tabs) re-queries the server with that role', async () => {
  const spy = jest.fn();
  routes(spy);
  renderWithQuery(<GeneralTab meId={ME.id} />);
  await screen.findByRole('button', { name: 'Show Alex Morgan' });
  fireEvent.change(screen.getByLabelText('Filter by role'), { target: { value: 'venue_manager' } });
  await waitFor(() => expect(spy).toHaveBeenCalledWith(expect.objectContaining({ role: 'venue_manager', limit: 25 })));
});

it('searching shows the user card with server-backed sessions, last sign-in provider and failed sign-ins; Inspect stays off', async () => {
  routeGet(get, {
    '/admin/general': { version: 'v0.3.0', latestVersion: null, commit: 'efc4709' },
    '/admin/users/search': (params?: Record<string, unknown>) => (params?.q ? [enrolled] : []),
    [`/admin/users/${enrolled.id}/summary`]: { ...enrolled, sessions: { total: 3, managerWeb: 2, venueManagerApp: 1, staffApp: 0 }, lastSignInProvider: 'google', failedSignIns24h: 0 },
  });
  renderWithQuery(<GeneralTab meId={ME.id} />);
  fireEvent.change(screen.getByLabelText('Search'), { target: { value: enrolled.email } });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  const card = await screen.findByLabelText('User Alex Morgan');
  await waitFor(() => expect(within(card).getByText(/2 web · 1 venue manager app · 3 sessions/)).toBeTruthy());
  expect(within(card).getByText(/Google/)).toBeTruthy();
  expect(within(card).getByText('0 in the last 24 h')).toBeTruthy();
  expect((within(card).getByRole('button', { name: 'Inspect (off)' }) as HTMLButtonElement).disabled).toBe(true);
});

it('platform admins: "(you)" without Remove; bootstrap shown when there is no granting admin', async () => {
  renderWithQuery(<GeneralTab meId={ME.id} />);
  const region = await screen.findByRole('region', { name: 'Platform admins' });
  await waitFor(() => expect(within(region).getByText('Issac Admin (you)')).toBeTruthy());
  expect(within(region).getByText('bootstrap-admin')).toBeTruthy();
  expect(within(region).getAllByRole('button', { name: 'Remove' })).toHaveLength(1);
});

describe('feedback follow-up (FEEDBACK_REPORT §6, Admin panel item 5)', () => {
  it('after "Make platform admin" the card no longer offers it (the cached rows are updated from the server answer)', async () => {
    post.mockResolvedValueOnce({ data: { granted: true, revokedSessions: 1 } });
    renderWithQuery(<GeneralTab meId={ME.id} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show Alex Morgan' }));
    const card = await screen.findByLabelText('User Alex Morgan');
    fireEvent.click(within(card).getByRole('button', { name: 'Make platform admin' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Reason (saved to the audit log)'), { target: { value: 'New on-call engineer' } });
    fireEvent.change(await within(dialog).findByLabelText('Your authenticator code'), { target: { value: '123456' } });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Add platform admin' }).hasAttribute('disabled')).toBe(false));
    get.mockImplementation(() => new Promise(() => undefined));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add platform admin' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(within(screen.getByLabelText('User Alex Morgan')).queryByRole('button', { name: 'Make platform admin' })).toBeNull();
  });
});
