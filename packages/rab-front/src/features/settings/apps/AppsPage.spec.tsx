import { fireEvent, render, screen, within } from '@testing-library/react';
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
  // H80 item 8: as in the demo, only the way back (the header names the page).
  expect(screen.getByRole('link', { name: 'Back to logic functions' })).toHaveAttribute('href', '/settings/apps/custom/functions');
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

// Owner H80 items 4 and 5 (match the demo): Views is Name / Object / Fields; Permission flags shows friendly names,
// descriptions and the server's Access answer; both have a filter beside the search.
describe('Standard lists: demo columns and the filter', () => {
  const flag = (key: string, allowed?: boolean) => ({ key, label: key, description: null, href: '/settings/workspace/members/roles', allowed });
  beforeEach(() => {
    api.get.mockImplementation(async (url: string) => {
      if (url !== '/apps/standard') throw new Error(`unexpected GET ${url}`);
      return {
        data: {
          resources: [
            { key: 'views', section: 'interface', available: false, count: 0, items: [], unavailableReason: 'not_in_crewflow' },
            {
              key: 'permissionFlags',
              section: 'access',
              available: true,
              count: 4,
              items: [flag('settings.edit', true), flag('payroll.approve', false), flag('report.export', true), { ...flag('future.flag'), description: 'From the server' }],
            },
          ],
        },
      };
    });
  });

  it('Views has the Name / Object / Fields headers and a filter', async () => {
    const { container } = mount('/settings/apps/standard/views');
    expect(await screen.findByText('Not part of Crewflow.')).toBeInTheDocument();
    expect([...container.querySelectorAll('.cfa-head > span')].map((n) => n.textContent)).toEqual(['Name', 'Object', 'Fields']);
    expect(screen.getByRole('button', { name: 'Filter by object' })).toBeInTheDocument();
  });

  it('Permission flags: friendly name, description and Access; an unknown key keeps its key and the server text', async () => {
    const { container } = mount('/settings/apps/standard/permissions');
    const row = (await screen.findByText('Manage workspace preferences')).closest('.cfa-row') as HTMLElement;
    expect(row).toHaveTextContent('Workspace');
    expect(row).toHaveTextContent('Allowed');
    expect((screen.getByText('Approve payroll').closest('.cfa-row') as HTMLElement)).toHaveTextContent('Not allowed');
    expect((screen.getByText('future.flag').closest('.cfa-row') as HTMLElement)).toHaveTextContent('From the server');
    expect(screen.queryByText('settings.edit')).toBeNull();
    expect([...container.querySelectorAll('.cfa-head > span')].map((n) => n.textContent)).toEqual(['Name', 'Description', 'Access']);
  });

  it('the Access filter narrows the rows to one value, and All brings them back', async () => {
    mount('/settings/apps/standard/permissions');
    await screen.findByText('Manage workspace preferences');
    fireEvent.click(screen.getByRole('button', { name: 'Filter by access' }));
    const menu = screen.getByRole('menu', { name: 'Filter by access' });
    expect(within(menu).getAllByRole('menuitemradio').map((b) => b.textContent)).toEqual(['All', 'Allowed', 'Not allowed']);
    fireEvent.click(within(menu).getByRole('menuitemradio', { name: 'Not allowed' }));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByText('Approve payroll')).toBeInTheDocument();
    expect(screen.queryByText('Manage workspace preferences')).toBeNull();
    expect(screen.getByRole('button', { name: 'Filter by access: Not allowed' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Filter by access: Not allowed' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'All' }));
    expect(screen.getByText('Manage workspace preferences')).toBeInTheDocument();
  });

  it('Escape closes the filter menu without changing the rows', async () => {
    mount('/settings/apps/standard/permissions');
    await screen.findByText('Manage workspace preferences');
    fireEvent.click(screen.getByRole('button', { name: 'Filter by access' }));
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByText('Approve payroll')).toBeInTheDocument();
    expect(screen.getByText('Manage workspace preferences')).toBeInTheDocument();
  });
});
