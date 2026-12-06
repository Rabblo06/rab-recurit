import { act, fireEvent, render, screen, within } from '@testing-library/react';
import DateInput, { isoToDisplay } from './DateInput';

beforeEach(() => {
  window.matchMedia = jest.fn().mockImplementation((media: string) => ({
    matches: true, media, onchange: null, addListener: jest.fn(), removeListener: jest.fn(),
    addEventListener: jest.fn(), removeEventListener: jest.fn(), dispatchEvent: jest.fn(),
  }));
});

it('keeps typed British dates and calendar-day values without UTC conversion', () => {
  const onChange = jest.fn();
  render(<DateInput value="2026-11-23" onChange={onChange} />);
  const input = screen.getByPlaceholderText('DD/MM/YYYY');
  fireEvent.change(input, { target: { value: '01/12/2026' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onChange).toHaveBeenLastCalledWith('2026-12-01');
  expect(isoToDisplay('2026-12-01')).toBe('01/12/2026');
});

it('rejects impossible dates and values outside inclusive limits', () => {
  const onChange = jest.fn();
  render(<DateInput value="" min="2026-11-20" max="2026-12-15" onChange={onChange} />);
  const input = screen.getByPlaceholderText('DD/MM/YYYY');
  for (const value of ['31/11/2026', '19/11/2026', '16/12/2026']) {
    fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key: 'Enter' });
  }
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '20/11/2026' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onChange).toHaveBeenLastCalledWith('2026-11-20');
});

it('uses the Arc calendar inside the existing portal and commits a bounded pick', () => {
  const onChange = jest.fn();
  const { container } = render(<DateInput value="2026-11-23" min="2026-11-20" max="2026-12-15" onChange={onChange} />);
  fireEvent.focus(screen.getByPlaceholderText('DD/MM/YYYY'));
  const dialog = screen.getByRole('dialog', { name: 'Choose date' });
  expect(container.contains(dialog)).toBe(false);
  expect(dialog.querySelector('[data-date="2026-11-19"]')).toBeDisabled();
  fireEvent.click(dialog.querySelector('[data-date="2026-11-24"]')!);
  expect(onChange).toHaveBeenLastCalledWith('2026-11-24');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByPlaceholderText('DD/MM/YYYY')).toHaveFocus();
});

it('preserves the newer UI numeric formatting, month/year jumps and Clear', () => {
  const onChange = jest.fn();
  render(<DateInput value="2026-11-23" autoFormat onChange={onChange} />);
  const input = screen.getByPlaceholderText('DD/MM/YYYY');
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: '01122026' } });
  expect(input).toHaveValue('01/12/2026');
  fireEvent.click(screen.getByRole('button', { name: 'Choose month and year, November 2026' }));
  fireEvent.click(screen.getByRole('button', { name: 'Choose year, 2026' }));
  fireEvent.click(screen.getByRole('button', { name: '2025' }));
  fireEvent.click(screen.getByRole('button', { name: 'December 2025' }));
  expect(screen.getByRole('button', { name: 'Choose month and year, December 2025' })).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
  expect(onChange).toHaveBeenLastCalledWith('');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('has one combined caption, keeps browsing uncommitted and supports a quick leap-year jump', () => {
  const onChange = jest.fn();
  render(<DateInput value="2026-11-23" onChange={onChange} />);
  const input = screen.getByPlaceholderText('DD/MM/YYYY');
  fireEvent.focus(input);
  expect(screen.queryAllByRole('combobox')).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: 'Choose month and year, November 2026' }));
  expect(screen.getByRole('button', { name: 'November 2026' })).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: 'Choose year, 2026' }));
  fireEvent.click(screen.getByRole('button', { name: 'Next 12 years' }));
  fireEvent.click(screen.getByRole('button', { name: '2028' }));
  fireEvent.click(screen.getByRole('button', { name: 'February 2028' }));
  expect(onChange).not.toHaveBeenCalled();
  expect(input).toHaveValue('23/11/2026');
  const caption = screen.getByRole('button', { name: 'Choose month and year, February 2028' });
  expect(caption).toHaveFocus();
  const leapDay = screen.getByRole('dialog').querySelector('[data-present] [data-date="2028-02-29"]')!;
  expect(leapDay).toBeEnabled();
  fireEvent.click(leapDay);
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(onChange).toHaveBeenLastCalledWith('2028-02-29');
  expect(input).toHaveFocus();
});

it('never rolls a leap-day selection into March while browsing a non-leap February', () => {
  const onChange = jest.fn();
  render(<DateInput value="2028-02-29" onChange={onChange} />);
  fireEvent.focus(screen.getByPlaceholderText('DD/MM/YYYY'));
  fireEvent.click(screen.getByRole('button', { name: 'Choose month and year, February 2028' }));
  fireEvent.click(screen.getByRole('button', { name: 'Previous year' }));
  fireEvent.click(screen.getByRole('button', { name: 'February 2027' }));
  expect(screen.getByPlaceholderText('DD/MM/YYYY')).toHaveValue('29/02/2028');
  expect(onChange).not.toHaveBeenCalled();
  const dialog = screen.getByRole('dialog');
  expect(dialog.querySelector('[data-date="2027-02-29"]')).toBeNull();
  fireEvent.click(dialog.querySelector('[data-present] [data-date="2027-02-28"]')!);
  expect(onChange).toHaveBeenLastCalledWith('2027-02-28');
});

it('disables out-of-range months, year pages and days, including partial boundary months', () => {
  const onChange = jest.fn();
  render(<DateInput value="2026-11-23" min="2026-11-20" max="2026-12-15" onChange={onChange} />);
  fireEvent.focus(screen.getByPlaceholderText('DD/MM/YYYY'));
  fireEvent.click(screen.getByRole('button', { name: 'Choose month and year, November 2026' }));
  expect(screen.getByRole('button', { name: 'October 2026' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'November 2026' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Next year' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Previous year' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Choose year, 2026' }));
  expect(within(screen.getByRole('group', { name: 'Choose year' })).getAllByRole('button')).toHaveLength(1);
  expect(screen.getByRole('button', { name: 'Next 12 years' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: '2026' }));
  fireEvent.click(screen.getByRole('button', { name: 'December 2026' }));
  const dialog = screen.getByRole('dialog');
  expect(dialog.querySelector('[data-present] [data-date="2026-12-16"]')).toBeDisabled();
  fireEvent.click(dialog.querySelector('[data-present] [data-date="2026-12-15"]')!);
  expect(onChange).toHaveBeenLastCalledWith('2026-12-15');
});

it('supports keyboard choice navigation and Escape returns focus to the original field', () => {
  render(<DateInput value="2026-11-23" onChange={jest.fn()} />);
  const input = screen.getByPlaceholderText('DD/MM/YYYY');
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(screen.getByRole('dialog').querySelector('[data-present] [data-date="2026-11-23"]')).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: 'Choose month and year, November 2026' }));
  fireEvent.keyDown(screen.getByRole('button', { name: 'November 2026' }), { key: 'Home' });
  expect(screen.getByRole('button', { name: 'January 2026' })).toHaveFocus();
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
  expect(screen.getByRole('button', { name: 'April 2026' })).toHaveFocus();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(input).toHaveFocus();
});

it('opens an empty future-bounded field at its minimum without committing a date', () => {
  const onChange = jest.fn();
  render(<DateInput value="" min="2090-06-12" max="2091-07-10" onChange={onChange} />);
  fireEvent.focus(screen.getByPlaceholderText('DD/MM/YYYY'));
  expect(screen.getByRole('button', { name: 'Choose month and year, June 2090' })).toBeInTheDocument();
  expect(onChange).not.toHaveBeenCalled();
});

it('responds to live reduced-motion changes in both the calendar and inline chooser', () => {
  let matches = false;
  const listeners = new Set<() => void>();
  window.matchMedia = jest.fn().mockImplementation((media: string) => ({
    get matches() { return matches; }, media, onchange: null,
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    addListener: jest.fn(), removeListener: jest.fn(), dispatchEvent: jest.fn(),
  }));
  const { unmount } = render(<DateInput value="2026-11-23" onChange={jest.fn()} />);
  fireEvent.focus(screen.getByPlaceholderText('DD/MM/YYYY'));
  expect(screen.getByRole('dialog').querySelector('section')).not.toHaveAttribute('data-reduced-motion');
  act(() => { matches = true; [...listeners].forEach(listener => listener()); });
  expect(screen.getByRole('dialog').querySelector('section')).toHaveAttribute('data-reduced-motion', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Choose month and year, November 2026' }));
  const chooser = screen.getByRole('dialog').querySelector('.date-period-chooser');
  expect(chooser).toHaveAttribute('data-reduced-motion', 'true');
  act(() => { matches = false; [...listeners].forEach(listener => listener()); });
  expect(chooser).not.toHaveAttribute('data-reduced-motion');
  unmount();
  expect(listeners.size).toBe(0);
});
