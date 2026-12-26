import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import { api } from '../../shared/api';
import { markAuthenticated } from '../../shared/lib/auth-session';
import { pageNavigation } from '../../shared/lib/sign-out';
import LogoutDialog from './LogoutDialog';

/** Owner WB2: "Log out" is a full page reload with this tab's sessionStorage cleared, never a client-side route change. */
jest.mock('../../shared/api', () => ({
  api: { post: jest.fn() },
  broadcastLogout: jest.fn(),
  withAuthLock: jest.fn((fn: () => Promise<unknown>) => fn()),
}));
const post = api.post as jest.Mock;

it('Log out revokes on the server, clears sessionStorage and the query cache, and reloads the page at /login', async () => {
  post.mockResolvedValue({ status: 204 });
  const assign = jest.spyOn(pageNavigation, 'assign').mockImplementation(() => {});
  markAuthenticated('token');
  window.sessionStorage.setItem('cf-self-service-workspace', '1');
  const qc = new QueryClient();
  qc.setQueryData(['offers'], [{ id: 'o1' }]);

  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/settings']}>
        <Routes>
          <Route path="/settings" element={<LogoutDialog open onClose={() => {}} />} />
          <Route path="/login" element={<div>CLIENT-SIDE LOGIN</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Log out' }));

  await waitFor(() => expect(assign).toHaveBeenCalledWith('/login'));
  expect(post).toHaveBeenCalledWith('/auth/logout');
  expect(window.sessionStorage.length).toBe(0);
  expect(qc.getQueryData(['offers'])).toBeUndefined();
  expect(screen.queryByText('CLIENT-SIDE LOGIN')).toBeNull();
  assign.mockRestore();
});
