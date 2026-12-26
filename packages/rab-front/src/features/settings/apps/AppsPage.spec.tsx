import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import AppsPage, { duration } from './AppsPage';

jest.mock('../../../shared/api', () => ({ api: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() } }));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { api } = require('../../../shared/api') as { api: Record<'get' | 'post' | 'patch' | 'delete', jest.Mock> };

const FN = { id: '0b8f2f8e-8a4e-4c51-9d55-0d1d2b0c7a11', name: 'shift-gross', description: 'Gross pay for a shift', timeoutSeconds: 300, version: 1, isTool: true, updatedAt: '2026-12-25T00:00:00Z' };
const custom = (available = true) => ({
  logicFunctions: { available, count: available ? 1 : 0, items: available ? [FN] : [] },
  roles: { available: false, count: 0, items: [] },
  defaultRoles: { available: false, count: 0 },
});

function mount(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/settings/apps/*" element={<AppsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  jest.resetAllMocks();
  api.get.mockImplementation(async (url: string) => {
    if (url === '/apps/custom') return { data: custom() };
    throw new Error(`unexpected GET ${url}`);
  });
});

it('Installed lists Standard and Custom without calling the server', () => {
  mount('/settings/apps');
  expect(screen.getByRole('link', { name: /Standard/ })).toHaveAttribute('href', '/settings/apps/standard');
  expect(screen.getByRole('link', { name: /Custom/ })).toHaveAttribute('href', '/settings/apps/custom');
  expect(api.get).not.toHaveBeenCalled();
});

it('the functions list shows the caller’s functions and a New function link (no create on load)', async () => {
  mount('/settings/apps/custom/functions');
  expect(await screen.findByRole('link', { name: /shift-gross/ })).toHaveAttribute('href', `/settings/apps/custom/functions/${FN.id}`);
  expect(screen.getByRole('link', { name: 'New function' })).toHaveAttribute('href', '/settings/apps/custom/functions/new');
  expect(api.post).not.toHaveBeenCalled();
});

it('hides Logic functions when the server says they are not available to this person', async () => {
  api.get.mockResolvedValue({ data: custom(false) });
  mount('/settings/apps/custom/functions');
  expect(await screen.findByText('This resource is not available to you.')).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'New function' })).toBeNull();
});

it.each(['not-a-uuid', `${FN.id}/extra`])('a malformed function path %p shows the unavailable page without a request', (rest) => {
  mount(`/settings/apps/custom/functions/${rest}`);
  expect(screen.getByText('This function does not exist, or it is not one of yours.')).toBeInTheDocument();
  expect(api.get).not.toHaveBeenCalledWith(expect.stringMatching(/^\/logic-functions\//));
});

it('duration shows whole minutes as min and the rest as seconds', () => {
  expect(duration(300)).toBe('5 min');
  expect(duration(45)).toBe('45 s');
});

it('links only in-app paths from the Standard inventory (an external or script href is plain text)', async () => {
  const item = (key: string, href: string) => ({ key, label: key, description: null, href });
  api.get.mockResolvedValue({
    data: { resources: [{ key: 'views', section: 'interface', available: true, count: 3, items: [item('ok', '/users'), item('ext', 'https://example.test/x'), item('js', 'javascript:alert(1)')] }] },
  });
  mount('/settings/apps/standard/views');
  expect(await screen.findByRole('link', { name: /ok/ })).toHaveAttribute('href', '/users');
  expect(screen.queryByRole('link', { name: /ext/ })).toBeNull();
  expect(screen.queryByRole('link', { name: /js/ })).toBeNull();
  expect(screen.getByText('ext')).toBeInTheDocument();
});

// apps-qa (a)3: a resource the server marks unavailable showed "0" / "No … yet" with no reason.
describe('Standard: the server’s unavailableReason is shown', () => {
  const unavailable = (key: string, section: string, reason: string) => ({ key, section, available: reason !== 'not_in_crewflow', count: 0, items: [], unavailableReason: reason });
  beforeEach(() => {
    api.get.mockImplementation(async (url: string) => {
      if (url !== '/apps/standard') throw new Error(`unexpected GET ${url}`);
      return {
        data: {
          resources: [
            unavailable('views', 'interface', 'not_in_crewflow'),
            { key: 'navigationItems', section: 'interface', available: true, count: 0, items: [] },
            unavailable('aiTools', 'automationAndAi', 'not_permitted'),
            unavailable('aiSkills', 'automationAndAi', 'some_future_code'),
          ],
        },
      };
    });
  });

  it('on the Standard overview, in place of the description', async () => {
    mount('/settings/apps/standard');
    expect(await screen.findByRole('link', { name: /Views.*Not part of Crewflow/ })).toHaveAttribute('href', '/settings/apps/standard/views');
    expect(screen.getByRole('link', { name: /Tools.*Not available to you/ })).toBeInTheDocument();
    // Available with nothing in it: the description stays, no reason is added.
    expect(screen.getByRole('link', { name: /Navigation items/ })).toHaveTextContent('Shortcuts in the workspace sidebar');
    // A code this client does not know shows no reason (none is guessed) and keeps the description.
    expect(screen.getByRole('link', { name: /Skills/ })).toHaveTextContent('Instructions for your AI assistant');
    expect(screen.getByRole('link', { name: /Skills/ })).not.toHaveTextContent(/Not part of Crewflow|Not available to you/);
  });

  it.each([
    ['views', 'Not part of Crewflow.'],
    ['tools', 'Not available to you.'],
  ])('on the %s list, instead of "No … yet"', async (slug, text) => {
    mount(`/settings/apps/standard/${slug}`);
    expect(await screen.findByText(text)).toHaveAttribute('role', 'status');
    expect(screen.queryByText(/ yet\.$/)).toBeNull();
  });

  it('an available but empty list still says "No … yet", and an unknown code adds nothing', async () => {
    const view = mount('/settings/apps/standard/navigation');
    expect(await screen.findByText('No navigation items yet.')).toHaveAttribute('role', 'status');
    view.unmount();
    mount('/settings/apps/standard/skills');
    expect(await screen.findByText('No skills yet.')).toHaveAttribute('role', 'status');
  });
});
