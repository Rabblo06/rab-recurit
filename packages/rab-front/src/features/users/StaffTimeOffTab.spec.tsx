import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { api } from '../../shared/api';
import StaffTimeOffTab, { rangeLabel, type TimeOffRow } from './StaffTimeOffTab';

jest.mock('../../shared/api', () => ({ api: { get: jest.fn(), post: jest.fn() } }));
const get = (api as unknown as { get: jest.Mock }).get;
const post = (api as unknown as { post: jest.Mock }).post;

const row = (over: Partial<TimeOffRow>): TimeOffRow => ({
  id: 'r1',
  staffProfileId: 'staff-1',
  startsOn: '2027-03-03',
  endsOn: '2027-03-05',
  status: 'requested',
  note: null,
  declineReason: null,
  decidedAt: null,
  cancelledAt: null,
  createdAt: '2027-02-01T10:00:00Z',
  ...over,
});

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <StaffTimeOffTab staffId="staff-1" staffName="Issac Nepolean" />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  get.mockResolvedValue({
    data: {
      data: [
        row({ id: 'r1', note: 'Family wedding' }),
        row({ id: 'r2', startsOn: '2027-04-10', endsOn: '2027-04-10', status: 'approved' }),
        row({ id: 'r3', status: 'declined', declineReason: 'Rota is full' }),
      ],
      total: 3,
    },
  });
  post.mockResolvedValue({ data: row({}) });
});

describe('StaffTimeOffTab', () => {
  it('formats calendar days without shifting them (both ends inclusive)', () => {
    expect(rangeLabel({ startsOn: '2027-03-03', endsOn: '2027-03-03' })).toBe('3 Mar 2027');
    expect(rangeLabel({ startsOn: '2027-03-30', endsOn: '2027-04-01' })).toBe('30 Mar 2027 – 1 Apr 2027 (3 days)');
  });

  it("lists this staff member's time off with the status in words, from the manager route", async () => {
    mount();
    expect(await screen.findByText('Family wedding', { exact: false })).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith('/staff/staff-1/time-off', { params: { page: 1, limit: 50 } });
    expect(screen.getByText('Awaiting approval')).toBeInTheDocument();
    expect(screen.getByText('Approved')).toBeInTheDocument();
    expect(screen.getByText('Declined')).toBeInTheDocument();
    expect(screen.getByText('Reason: Rota is full')).toBeInTheDocument();
  });

  it('approve is a named action with an empty body (never a status), then the list is refetched', async () => {
    mount();
    await userEvent.click(await screen.findByRole('button', { name: /^Approve time off 3 Mar 2027/ }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/time-off/r1/approve', {}));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  });

  it('decline needs a reason, which is sent as the only field', async () => {
    mount();
    await userEvent.click(await screen.findByRole('button', { name: /^Decline time off 3 Mar 2027/ }));
    const submit = screen.getByRole('button', { name: 'Decline request' });
    expect(submit).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Reason (shown to the staff member)'), '  Short-staffed that week ');
    await userEvent.click(submit);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/time-off/r1/decline', { reason: 'Short-staffed that week' }));
  });

  it('cancelling approved time off asks for confirmation first', async () => {
    mount();
    await userEvent.click(await screen.findByRole('button', { name: /^Cancel time off 10 Apr 2027/ }));
    expect(post).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel time off' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/time-off/r2/cancel', {}));
  });

  it('declined and cancelled rows offer no action (final states)', async () => {
    mount();
    await screen.findByText('Reason: Rota is full');
    // r1 (requested) has Approve + Decline, r2 (approved) has Cancel, r3 (declined) has none: 3 row actions in total.
    expect(screen.getAllByRole('button', { name: /^(Approve|Decline|Cancel) time off / })).toHaveLength(3);
  });

  it('a 403 says so and offers no way to add time off', async () => {
    get.mockRejectedValue({ isAxiosError: true, response: { status: 403, data: { message: 'Forbidden' } } });
    mount();
    expect(await screen.findByText('You do not have permission to view time off.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add time off' })).not.toBeInTheDocument();
  });

  it('adding time off checks both days before anything is sent', async () => {
    mount();
    await userEvent.click(await screen.findByRole('button', { name: 'Add time off' }));
    const form = screen.getByRole('form', { name: 'Add time off' });
    await userEvent.click(within(form).getByRole('button', { name: 'Add time off' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('Choose the first and last day.');
    expect(post).not.toHaveBeenCalled();
  });
});
