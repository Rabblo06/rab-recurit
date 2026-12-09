import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import CookieNotice from './CookieNotice';

// The e2e suites start every browser as a returning user who has acknowledged this notice
// (rab-e2e-testing/web/support/cookie-notice.ts uses the same key), so the notice's own behaviour is proven here.
const KEY = 'crewflow.cookie-notice.v1';

beforeEach(() => localStorage.clear());

it('shows the essential-storage notice until it is acknowledged, then remembers the choice', async () => {
  const first = render(<CookieNotice />);
  expect(screen.getByRole('complementary', { name: 'Cookies and storage' })).toHaveTextContent('We use essential cookies and browser storage');
  fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
  await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Cookies and storage' })).toBeNull());
  expect(localStorage.getItem(KEY)).toBe('acknowledged');
  first.unmount();

  render(<CookieNotice />);
  expect(screen.queryByRole('complementary', { name: 'Cookies and storage' })).toBeNull();
});

it('details explain the storage in use and offer no tracker switches; Close keeps the notice', async () => {
  render(<CookieNotice />);
  fireEvent.click(screen.getByRole('button', { name: 'Cookies and storage' }));
  const notice = screen.getByRole('complementary', { name: 'Cookies and storage' });
  expect(await screen.findByText('Essential storage — always on')).toBeInTheDocument();
  expect(notice).toHaveTextContent('does not enable analytics or advertising trackers');
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByRole('switch')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(await screen.findByRole('button', { name: 'Cookies and storage' })).toBeInTheDocument();
  expect(localStorage.getItem(KEY)).toBeNull();
});
