import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import PayrollRecordsView from './PayrollRecordsView';
import { VIRTUALIZE_ABOVE_ROWS, VIRTUAL_OVERSCAN_ROWS, VIRTUAL_ROW_ESTIMATE_PX } from './useVirtualTableRows';
import type { PayrollPeriodRow } from './payrollModel';

/**
 * W4: a payroll month can hold thousands of attendance records. Only the rows in view (plus the overscan) are in the
 * DOM, the true row count is exposed, and select-all / bulk approval still act on every record, not on the drawn ones.
 */
const VIEWPORT_PX = 400;

function record(i: number): PayrollPeriodRow {
  // Newest first is the default sort, so record i is drawn at row i.
  const startsAt = new Date(Date.UTC(2026, 9, 28, 12) - i * 60_000);
  const endsAt = new Date(startsAt.getTime() + 8 * 3_600_000);
  return {
    attendanceId: `att-${i}`, payrollRecordId: `rec-${i}`, payrollStatus: 'pending_approval', stage: 'ready', attendanceStatus: 'approved',
    staffProfileId: `sp-${i}`, staffName: `Staff ${String(i).padStart(4, '0')}`, staffRef: null, staffEmail: `s${i}@example.test`, staffStatus: 'active',
    defaultRatePence: 1200, roleName: 'Waiter', venueName: 'The Grand', startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(),
    workedMinutes: 480, payRatePence: 1200, amountPence: 9600, ownHours: false, statement: null,
    allocation: { status: 'allocated', payrollPeriod: { id: 'p-1', start: '2026-10-12', end: '2026-10-25' }, payday: '2026-11-04', originalPeriod: null, runId: null, runStatus: null },
  };
}
const records = (n: number) => Array.from({ length: n }, (_, i) => record(i));

function mount(rows: PayrollPeriodRow[], { scroller = true }: { scroller?: boolean } = {}) {
  const onBulkApprove = jest.fn().mockResolvedValue(true);
  const view = <PayrollRecordsView rows={rows} timezone="Europe/London" filter={{ stage: '', venue: '' }} canApprove busy={false} onBulkApprove={onBulkApprove} />;
  const utils = render(scroller ? <div className="page-scroll" data-testid="scroller">{view}</div> : view);
  return { ...utils, onBulkApprove };
}

const dataRows = () => screen.getByRole('region', { name: 'Payroll records' }).querySelectorAll('tbody tr:not(.virtual-row-spacer)');
const table = () => screen.getByRole('table');

beforeAll(() => {
  // jsdom has no layout: give the page scroller a viewport height; rows keep the 40px estimate.
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.classList.contains('page-scroll') ? VIEWPORT_PX : 0; },
  });
  // ...and a scroll range, so a scroll position far down the list is not read as an overscroll.
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.classList.contains('page-scroll') ? 10_000_000 : 0; },
  });
  // The table body moves up as the page scrolls (the scrollMargin measurement reads it).
  jest.spyOn(HTMLTableSectionElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLTableSectionElement) {
    const top = -(this.closest<HTMLElement>('.page-scroll')?.scrollTop ?? 0);
    return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  });
});
afterAll(() => {
  jest.restoreAllMocks();
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
});

describe('Payroll records: long months draw only the visible rows', () => {
  it('puts only the viewport plus overscan in the DOM for 2,000 records', () => {
    mount(records(2000));
    const drawn = dataRows().length;
    const inView = Math.ceil(VIEWPORT_PX / VIRTUAL_ROW_ESTIMATE_PX);
    expect(drawn).toBeGreaterThanOrEqual(inView);
    expect(drawn).toBeLessThanOrEqual(inView + 2 * VIRTUAL_OVERSCAN_ROWS + 1);
    expect(screen.getByText('Staff 0000')).toBeInTheDocument();
    expect(screen.queryByText('Staff 1999')).not.toBeInTheDocument();
    // The footer still counts every record.
    expect(screen.getByText('2000 records · 2000 staff')).toBeInTheDocument();
  });

  it('exposes the true row count to assistive technology and keeps the gaps out of the accessibility tree', () => {
    mount(records(2000));
    expect(table()).toHaveAttribute('aria-rowcount', '2001'); // header + 2,000 records
    const [header, first] = screen.getAllByRole('row');
    expect(header).toHaveAttribute('aria-rowindex', '1');
    expect(first).toHaveAttribute('aria-rowindex', '2');
    expect(within(first!).getByText('Staff 0000')).toBeInTheDocument();
    const spacers = table().querySelectorAll('tr.virtual-row-spacer');
    expect(spacers.length).toBeGreaterThan(0);
    spacers.forEach((s) => expect(s).toHaveAttribute('aria-hidden', 'true'));
    // Spacer rows are never reported as rows.
    expect(screen.getAllByRole('row')).toHaveLength(dataRows().length + 1);
  });

  it('draws the rows at the new position when the page scrolls', async () => {
    mount(records(2000));
    const scroller = screen.getByTestId('scroller');
    act(() => {
      scroller.scrollTop = 1000 * VIRTUAL_ROW_ESTIMATE_PX;
      fireEvent.scroll(scroller);
    });
    await waitFor(() => expect(screen.getByText('Staff 1000')).toBeInTheDocument());
    expect(screen.queryByText('Staff 0000')).not.toBeInTheDocument();
    const row = screen.getByText('Staff 1000').closest('tr')!;
    expect(row).toHaveAttribute('aria-rowindex', '1002');
    expect(dataRows().length).toBeLessThanOrEqual(Math.ceil(VIEWPORT_PX / VIRTUAL_ROW_ESTIMATE_PX) + 2 * VIRTUAL_OVERSCAN_ROWS + 2);
  });

  it('select-all selects and bulk-approves every record, not only the drawn rows', async () => {
    const rows = records(2000);
    const { onBulkApprove } = mount(rows);
    await userEvent.click(screen.getByLabelText('Select all visible records'));
    expect(screen.getByLabelText('Select all visible records')).toBeChecked();
    const dock = screen.getByRole('toolbar', { name: 'Bulk actions for selected records' });
    await userEvent.click(within(dock).getByRole('button', { name: 'Approve shift payroll' }));
    await waitFor(() => expect(onBulkApprove).toHaveBeenCalledTimes(1));
    const [ids, skipped] = onBulkApprove.mock.calls[0]!;
    expect(ids).toHaveLength(2000);
    expect(new Set(ids)).toEqual(new Set(rows.map((r) => r.payrollRecordId)));
    expect(skipped).toBe(0);
  });

  it('a row selected before scrolling is still selected when it is drawn again', async () => {
    mount(records(2000));
    const scroller = screen.getByTestId('scroller');
    await userEvent.click(screen.getByLabelText(/^Select Staff 0001 /));
    // Move focus off the row, or it would (rightly) be kept drawn.
    act(() => (document.activeElement as HTMLElement).blur());
    act(() => { scroller.scrollTop = 1500 * VIRTUAL_ROW_ESTIMATE_PX; fireEvent.scroll(scroller); });
    await waitFor(() => expect(screen.queryByText('Staff 0001')).not.toBeInTheDocument());
    act(() => { scroller.scrollTop = 0; fireEvent.scroll(scroller); });
    await waitFor(() => expect(screen.getByLabelText(/^Select Staff 0001 /)).toBeChecked());
    expect(screen.getByLabelText(/^Select Staff 0002 /)).not.toBeChecked();
  });

  it('keeps the focused row drawn while the page scrolls away from it', async () => {
    mount(records(2000));
    const scroller = screen.getByTestId('scroller');
    const box = screen.getByLabelText(/^Select Staff 0003 /);
    act(() => box.focus());
    expect(box).toHaveFocus();
    act(() => { scroller.scrollTop = 1200 * VIRTUAL_ROW_ESTIMATE_PX; fireEvent.scroll(scroller); });
    await waitFor(() => expect(screen.getByText('Staff 1200')).toBeInTheDocument());
    expect(box).toBeInTheDocument();
    expect(box).toHaveFocus();
    // The kept row still sits at its true position.
    expect(box.closest('tr')).toHaveAttribute('aria-rowindex', '5');
  });

  it('keeps the focused record drawn when new data moves it to another position', async () => {
    const old = records(2000);
    const view = (rows: PayrollPeriodRow[]) => (
      <div className="page-scroll" data-testid="scroller">
        <PayrollRecordsView rows={rows} timezone="Europe/London" filter={{ stage: '', venue: '' }} canApprove busy={false} onBulkApprove={jest.fn()} />
      </div>
    );
    const { rerender } = render(view(old));
    const box = screen.getByLabelText(/^Select Staff 0003 /);
    act(() => box.focus());
    // A refetch brings 100 newer records: the focused one moves from row 3 to row 103, outside the drawn window.
    const newer = Array.from({ length: 100 }, (_, i) => ({ ...record(5000 + i), attendanceId: `new-${i}`, staffName: `New ${i}`,
      startsAt: new Date(Date.UTC(2026, 9, 29, 12) - i * 60_000).toISOString() }));
    rerender(view([...newer, ...old]));
    expect(box).toBeInTheDocument();
    expect(box).toHaveFocus();
    expect(box.closest('tr')).toHaveAttribute('aria-rowindex', '105');
    const scroller = screen.getByTestId('scroller');
    act(() => { scroller.scrollTop = 1500 * VIRTUAL_ROW_ESTIMATE_PX; fireEvent.scroll(scroller); });
    await waitFor(() => expect(screen.getByText('Staff 1400')).toBeInTheDocument());
    expect(box).toHaveFocus();
  });

  it(`renders every row, exactly as before, for ${VIRTUALIZE_ABOVE_ROWS} records or fewer`, () => {
    mount(records(VIRTUALIZE_ABOVE_ROWS));
    expect(dataRows()).toHaveLength(VIRTUALIZE_ABOVE_ROWS);
    expect(table()).not.toHaveAttribute('aria-rowcount');
    expect(table().querySelector('tr.virtual-row-spacer')).toBeNull();
  });

  it('fails open: with no page scroller every row is rendered', () => {
    mount(records(300), { scroller: false });
    expect(dataRows()).toHaveLength(300);
    expect(table()).not.toHaveAttribute('aria-rowcount');
  });

  it('draws every row while the page is printed', () => {
    mount(records(300));
    expect(dataRows().length).toBeLessThan(300);
    act(() => { window.dispatchEvent(new Event('beforeprint')); });
    expect(dataRows()).toHaveLength(300);
    act(() => { window.dispatchEvent(new Event('afterprint')); });
    expect(dataRows().length).toBeLessThan(300);
  });
});
