import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import LogicFunctionEditor from './LogicFunctionEditor';
import { declaredParameters, nextName } from './utils/logicFunctionDraft';

jest.mock('../../../shared/api', () => ({ api: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() } }));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { api } = require('../../../shared/api') as { api: Record<'get' | 'post' | 'patch' | 'delete', jest.Mock> };

const LOOKUPS = { lookups: [{ name: 'list_unfilled_shifts', label: 'Unfilled shifts', fields: ['date', 'venue', 'openPlaces'], nameFilter: true, limit: true }] };

function Where() {
  const l = useLocation();
  return <output data-testid="where">{l.pathname + l.search}</output>;
}

function mount(path = '/settings/apps/custom/functions/new?tab=settings') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/settings/apps/custom/functions', path]} initialIndex={1}>
        <Routes>
          <Route path="/settings/apps/custom/functions/new" element={<LogicFunctionEditor id={null} />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  jest.resetAllMocks();
  api.get.mockImplementation(async (url: string) => {
    if (url === '/logic-functions') return { data: { items: [{ id: 'a', name: 'new-tool' }] } };
    if (url === '/logic-function-lookups') return { data: LOOKUPS };
    if (url === '/ai/availability') return { data: { available: true, reason: null } };
    throw new Error(`unexpected GET ${url}`);
  });
});

const notConfigured = () => {
  const base = api.get.getMockImplementation()!;
  api.get.mockImplementation(async (url: string) => (url === '/ai/availability' ? { data: { available: false, reason: 'not_configured' } } : base(url)));
};

describe('Triggers: AI tool live, workflow triggers "Coming soon" (owner decision 2026-12-25)', () => {
  const SOON = ['HTTP', 'Cron', 'Database event', 'Workflow action'];

  it('shows the four workflow triggers greyed out with a disabled switch that cannot be turned on', async () => {
    mount('/settings/apps/custom/functions/new?tab=triggers');
    for (const label of SOON) {
      const toggle = await screen.findByRole('switch', { name: `${label} (coming soon)` });
      expect(toggle).toBeDisabled();
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-checked', 'false');
      expect(toggle.closest('section')).toHaveAttribute('aria-disabled', 'true');
      expect(toggle.closest('section')).toHaveTextContent('Coming soon');
    }
    expect(screen.queryByLabelText('Expression')).toBeNull();
    expect(screen.queryByText('Method')).toBeNull();
  });

  it('keeps the AI tool switch working and lists its parameters', async () => {
    mount('/settings/apps/custom/functions/new?tab=triggers');
    const ai = await screen.findByRole('switch', { name: 'AI tool' });
    expect(ai).toBeEnabled();
    expect(ai).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('a')).toBeInTheDocument();
    expect(screen.getByText('number')).toBeInTheDocument();
    fireEvent.click(ai);
    expect(ai).toHaveAttribute('aria-checked', 'false');
  });

  it('never sends a trigger setting: only isTool for the AI tool', async () => {
    api.post.mockResolvedValue({ data: { id: '0b8f2f8e-8a4e-4c51-9d55-0d1d2b0c7a11', isTool: true } });
    mount();
    fireEvent.change(await screen.findByLabelText('Function name'), { target: { value: 'shift-gross' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    const sent = api.post.mock.calls[0]![1];
    expect(sent).not.toHaveProperty('triggers');
    expect(sent).not.toHaveProperty('toolInputSchema');
    expect(sent.isTool).toBe(true);
  });

  it('offers no sample-input button for a workflow trigger', async () => {
    mount('/settings/apps/custom/functions/new?tab=test');
    expect(await screen.findByRole('button', { name: 'Fill sample input' })).toBeInTheDocument();
    for (const label of SOON) expect(screen.queryByRole('button', { name: `${label} sample input` })).toBeNull();
  });

  it('says so truthfully when no AI provider is set up, and not otherwise', async () => {
    const { unmount } = mount('/settings/apps/custom/functions/new?tab=triggers');
    await screen.findByRole('switch', { name: 'AI tool' });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/ai/availability'));
    expect(screen.queryByText(/AI isn't set up yet/)).toBeNull();
    unmount();
    notConfigured();
    mount('/settings/apps/custom/functions/new?tab=triggers');
    expect(await screen.findByText(/AI isn't set up yet/)).toHaveTextContent('You can still save it and run it on the Test tab.');
  });
});

describe('nextName', () => {
  it('starts at new-tool and skips names already taken, ignoring case', () => {
    expect(nextName([])).toBe('new-tool');
    expect(nextName(['New-Tool', 'new-tool-2'])).toBe('new-tool-3');
  });
});

describe('declaredParameters', () => {
  it('reads string, number and boolean fields of main, optional ones not required', () => {
    expect(declaredParameters('export const main = async (params: { a: string; b?: number; c: boolean }) => ({})')).toEqual([
      { name: 'a', type: 'string', required: true, description: 'Input for a.' },
      { name: 'b', type: 'number', required: false, description: 'Input for b.' },
      { name: 'c', type: 'boolean', required: true, description: 'Input for c.' },
    ]);
  });
  it('ignores unsupported types and returns nothing when there is no main', () => {
    expect(declaredParameters('export const main = async (p: { a: Date; b: string }) => ({})').map((p) => p.name)).toEqual(['b']);
    expect(declaredParameters('const x = 1;')).toEqual([]);
  });
  it('caps the list at 10 fields', () => {
    const fields = Array.from({ length: 12 }, (_, i) => `f${i}: string`).join('; ');
    expect(declaredParameters(`export const main = async (p: { ${fields} }) => ({})`)).toHaveLength(10);
  });
});

describe('New function editor', () => {
  it('creates nothing on load and proposes a unique name', async () => {
    mount();
    expect(await screen.findByLabelText('Function name')).toHaveValue('new-tool-2');
    expect(api.post).not.toHaveBeenCalled();
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('Cancel on an untouched draft leaves without saving or asking', async () => {
    const confirm = jest.spyOn(window, 'confirm');
    mount();
    fireEvent.click(await screen.findByRole('link', { name: 'Cancel' }));
    expect(await screen.findByTestId('where')).toHaveTextContent('/settings/apps/custom/functions');
    expect(confirm).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('Cancel on an edited draft asks first and stays when the person declines', async () => {
    const confirm = jest.spyOn(window, 'confirm').mockReturnValue(false);
    mount();
    fireEvent.change(await screen.findByLabelText('Function name'), { target: { value: 'shift-gross' } });
    fireEvent.click(screen.getByRole('link', { name: 'Cancel' }));
    expect(confirm).toHaveBeenCalledWith('Discard your unsaved changes?');
    expect(screen.getByLabelText('Function name')).toHaveValue('shift-gross');
    expect(api.post).not.toHaveBeenCalled();
  });

  it('refuses a name that breaks the pattern without calling the server', async () => {
    mount();
    fireEvent.change(await screen.findByLabelText('Function name'), { target: { value: '9bad' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('lower-case letters');
    expect(api.post).not.toHaveBeenCalled();
  });

  it('refuses a duplicate name without calling the server', async () => {
    mount();
    fireEvent.change(await screen.findByLabelText('Function name'), { target: { value: 'new-tool' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a unique function name.');
    expect(api.post).not.toHaveBeenCalled();
  });

  it.each(['0', '901', '2.5', ''])('refuses a timeout of %p seconds', async (value) => {
    mount('/settings/apps/custom/functions/new?tab=settings');
    fireEvent.change(await screen.findByLabelText('Timeout in seconds'), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('between 1 and 900');
    expect(api.post).not.toHaveBeenCalled();
  });

  it('saves only the declared fields and opens the saved function', async () => {
    api.post.mockResolvedValue({ data: { id: '0b8f2f8e-8a4e-4c51-9d55-0d1d2b0c7a11', isTool: true } });
    mount();
    fireEvent.change(await screen.findByLabelText('Function name'), { target: { value: 'shift-gross' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    const [url, sent] = api.post.mock.calls[0]!;
    expect(url).toBe('/logic-functions');
    expect(Object.keys(sent).sort()).toEqual(['description', 'guided', 'isTool', 'mode', 'name', 'source', 'timeoutSeconds']);
    expect(sent).not.toHaveProperty('organisationId');
    expect(sent.guided).toBeNull();
    expect(await screen.findByTestId('where')).toHaveTextContent('/settings/apps/custom/functions/0b8f2f8e-8a4e-4c51-9d55-0d1d2b0c7a11');
  });

  it("a save refused by the AI tool limit shows the server's message on the Triggers tab", async () => {
    const message = 'You can have AI tool turned on for at most 20 functions. Turn it off for another function first.';
    api.post.mockRejectedValue(Object.assign(new Error('conflict'), { isAxiosError: true, response: { status: 409, data: { statusCode: 409, code: 'LOGIC_FUNCTION_TOOL_LIMIT', message } } }));
    mount();
    // Wait for the loaded editor (the proposed name and an enabled Save), so the click is never on a half-loaded form.
    const field = await screen.findByLabelText('Function name');
    await waitFor(() => expect(field).toHaveValue('new-tool-2'));
    fireEvent.change(field, { target: { value: 'shift-gross' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(await screen.findByRole('switch', { name: 'AI tool' })).toBeInTheDocument();
    expect(screen.queryByText('The function could not be saved. Check your connection and try again.')).toBeNull();
  });

  it('shows the hidden-function state when the server says Apps functions are not available', async () => {
    api.get.mockImplementation(async (url: string) => {
      if (url === '/logic-function-lookups') return { data: LOOKUPS };
      throw Object.assign(new Error('nope'), { isAxiosError: true, response: { status: 404, data: { code: 'LOGIC_FUNCTION_NOT_AVAILABLE' } } });
    });
    mount();
    expect(await screen.findByRole('link', { name: 'Back to logic functions' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Function name')).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
  });
});
