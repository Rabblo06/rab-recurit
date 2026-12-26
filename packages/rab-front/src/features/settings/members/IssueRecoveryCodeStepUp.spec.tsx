import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import axios, {
  type AxiosAdapter,
  type InternalAxiosRequestConfig,
} from 'axios';

import { api } from '../../../shared/api';
import { markUnauthenticated } from '../../../shared/lib/auth-session';
import StepUpHost from '../../auth/stepup/StepUpHost';
import MembersPage from './MembersPage';

/**
 * Security review of #511 (HIGH): the "Confirm it's you" prompt must be usable while the recovery-code dialog's request
 * waits on it. The REAL api client (its step-up interceptor), the REAL StepUpHost and the REAL dialog and focus trap,
 * against a recording adapter: 403 STEP_UP_REQUIRED, then the proof, then one replay answered 200. The network is
 * mocked here only. (jsdom has no layout, so the stacking order is pinned by the CSS rule below.)
 */
jest.mock('../../../shared/lib/api-base-url', () => ({
  API_BASE_URL: '/rest/v1',
}));

const ROUTE = '/members/user-sam/two-factor/recovery-code';
const ISSUED = {
  recoveryCode: 'ABCD-EFGH-JKLM-NPQR',
  expiresAt: '2026-12-27T12:00:00.000Z',
};
const MEMBERS = [
  {
    userId: 'user-sam',
    firstName: 'Sam',
    lastName: 'Lee',
    email: 'sam@example.test',
    roles: [{ id: 'r1', name: 'Supervisor', isMemberRole: true }],
    status: 'active',
    isOwner: false,
    isSelf: false,
  },
];

let sent: Array<{ method: string; path: string; body: unknown }> = [];
let recoveryAnswers: Array<{ status: number; data: unknown }> = [];
let mfaAnswer: unknown = { hasPassword: true, ssoReauthProviders: [] };

const adapter: AxiosAdapter = async (config: InternalAxiosRequestConfig) => {
  const path = String(config.url)
    .replace(/^.*\/rest\/v1/, '')
    .split('?')[0]!;
  const method = String(config.method).toUpperCase();
  sent.push({
    method,
    path,
    body: config.data ? JSON.parse(String(config.data)) : undefined,
  });
  let answer: { status: number; data: unknown } = {
    status: 200,
    data: { data: [], total: 0 },
  };
  if (path === '/auth/me')
    answer = {
      status: 200,
      data: { id: 'user-ceo', roles: ['ceo'], isPlatformAdmin: false },
    };
  else if (path === '/members')
    answer = { status: 200, data: { data: MEMBERS, total: 1 } };
  else if (path === '/leadership/capabilities')
    answer = { status: 200, data: {} };
  else if (path === '/auth/mfa') answer = { status: 200, data: mfaAnswer };
  else if (path === '/auth/step-up')
    answer = { status: 200, data: { ok: true } };
  else if (path === ROUTE)
    answer = recoveryAnswers.shift() ?? { status: 500, data: {} };
  const response = {
    data: answer.data,
    status: answer.status,
    statusText: String(answer.status),
    headers: {},
    config,
  };
  if (answer.status >= 400)
    throw Object.assign(
      new axios.AxiosError(
        `HTTP ${answer.status}`,
        undefined,
        config,
        undefined,
        response,
      ),
      { response },
    );
  return response;
};

const STEP_UP_403 = {
  status: 403,
  data: {
    statusCode: 403,
    code: 'STEP_UP_REQUIRED',
    mfa: false,
    message: 'Confirm it’s you to continue.',
  },
};

function mount() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/settings/workspace/members?tab=team']}>
        <MembersPage />
        <StepUpHost />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 60));
  });
const recoveryPosts = () =>
  sent.filter((s) => s.method === 'POST' && s.path === ROUTE);

beforeEach(() => {
  sent = [];
  recoveryAnswers = [];
  mfaAnswer = { hasPassword: true, ssoReauthProviders: [] };
  api.defaults.adapter = adapter;
  axios.defaults.adapter = adapter;
  markUnauthenticated();
});

afterEach(() => {
  api.defaults.adapter = undefined;
  axios.defaults.adapter = undefined;
});

async function issueAndReachStepUp() {
  mount();
  fireEvent.click(
    await screen.findByRole('button', {
      name: 'Issue a recovery code for Sam Lee',
    }),
  );
  const dialog = await screen.findByRole('dialog', {
    name: 'Issue a recovery code for Sam Lee?',
  });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Issue code' }));
  const prompt = await screen.findByRole('dialog', {
    name: 'Confirm it’s you',
  });
  await settle(); // the recovery dialog's focus-trap timers have run
  return { dialog, prompt };
}

/** A prompt left open stays shared inside the api module and would swallow the next test's 403: cancel it. */
async function cancelPrompt() {
  const prompt = screen.queryByRole('dialog', { name: 'Confirm it’s you' });
  if (prompt)
    fireEvent.click(within(prompt).getByRole('button', { name: 'Cancel' }));
  await settle();
}

describe('the recovery-code dialog and the "Confirm it\'s you" prompt', () => {
  // Inner hooks run before the setup file's unmount, so the prompt is still mounted here.
  afterEach(cancelPrompt);

  it('403 STEP_UP_REQUIRED: the prompt keeps focus, typing works, submit replays the POST once, and the code appears', async () => {
    recoveryAnswers = [STEP_UP_403, { status: 200, data: ISSUED }];
    const { prompt } = await issueAndReachStepUp();

    const password = within(prompt).getByLabelText('Your current password');
    expect(document.activeElement).toBe(password);
    password.focus();
    fireEvent.focusIn(password);
    await settle();
    expect(document.activeElement).toBe(password); // the recovery dialog's trap yields to the prompt

    fireEvent.change(password, { target: { value: 'correct horse battery' } });
    fireEvent.click(within(prompt).getByRole('button', { name: 'Continue' }));

    expect(await screen.findByText('ABCD-EFGH-JKLM-NPQR')).toBeInTheDocument();
    expect(recoveryPosts()).toHaveLength(2); // the original and exactly one replay
    expect(sent.filter((s) => s.path === '/auth/step-up')).toHaveLength(1);
    expect(
      screen.queryByRole('dialog', { name: 'Confirm it’s you' }),
    ).not.toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen
          .getByRole('dialog', { name: 'Recovery code for Sam Lee' })
          .contains(document.activeElement),
      ).toBe(true),
    );
  });

  it('Escape reaches the prompt (the trap no longer swallows it): nothing is issued, and the dialog says so', async () => {
    recoveryAnswers = [STEP_UP_403];
    const { dialog } = await issueAndReachStepUp();

    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: 'Escape',
    });

    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Confirm it’s you' }),
      ).not.toBeInTheDocument(),
    );
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Confirm it’s you to issue a recovery code. Nothing was issued.',
    );
    expect(recoveryPosts()).toHaveLength(1);
    expect(screen.queryByText('ABCD-EFGH-JKLM-NPQR')).not.toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: 'Cancel' }),
    ).toBeEnabled();
    // Re-review B: focus comes back into the recovery dialog (its "Issue code" opener was disabled), never <body>.
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true),
    );
  });

  // Re-review A: only the TOPMOST trap acts, wherever focus is (jsdom moves no focus on Tab by itself, so a Tab the
  // browser would have carried out of the prompt shows here as a key press nobody handled).
  it('Shift+Tab from the password field stays in the prompt', async () => {
    recoveryAnswers = [STEP_UP_403];
    const { prompt } = await issueAndReachStepUp();
    const password = within(prompt).getByLabelText('Your current password');
    expect(document.activeElement).toBe(password);

    const handled = !fireEvent.keyDown(password, {
      key: 'Tab',
      shiftKey: true,
    });

    expect(handled).toBe(true);
    expect(prompt.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(
      within(prompt).getByRole('button', { name: 'Cancel' }),
    );
  });

  it('with focus on <body>: Tab moves into the prompt, and Escape closes the prompt (never the dialog below)', async () => {
    recoveryAnswers = [STEP_UP_403];
    const { dialog, prompt } = await issueAndReachStepUp();

    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: 'Tab' });
    expect(document.activeElement).toBe(
      within(prompt).getByLabelText('Your current password'),
    );

    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Confirm it’s you' }),
      ).not.toBeInTheDocument(),
    );
    expect(dialog).toBeInTheDocument();
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Confirm it’s you to issue a recovery code. Nothing was issued.',
    );
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true),
    );
  });

  it('an account with no password (hasPassword: false): the keyboard reaches "Continue with Google"', async () => {
    recoveryAnswers = [STEP_UP_403];
    mfaAnswer = { hasPassword: false, ssoReauthProviders: ['google'] };
    const { prompt } = await issueAndReachStepUp();
    const provider = await within(prompt).findByRole('button', {
      name: 'Continue with Google',
    });

    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(document.body, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(provider);
    fireEvent.keyDown(provider, { key: 'Tab' });
    expect(prompt.contains(document.activeElement)).toBe(true);
  });

  it('the prompt is a top layer: portalled to <body>, its overlay class stacked above the account-security modals', async () => {
    // jsdom applies no stylesheet: pin that StepUpHost imports the rule this test reads (re-review C).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const source = (
      require('node:fs') as typeof import('node:fs')
    ).readFileSync(require.resolve('../../auth/stepup/StepUpHost.tsx'), 'utf8');
    expect(source).toMatch(/^import '\.\/step-up\.css';$/m);

    recoveryAnswers = [STEP_UP_403];
    const { prompt } = await issueAndReachStepUp();
    const overlay = prompt.closest('.modal-overlay')!;
    expect(overlay.classList.contains('step-up-layer')).toBe(true);
    expect(overlay.parentElement).toBe(document.body);

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require('node:fs') as typeof import('node:fs');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const path = require('node:path') as typeof import('node:path');
    const zOf = (file: string, selector: string) => {
      const css = fs.readFileSync(path.join(__dirname, file), 'utf8');
      const rule = css.slice(css.indexOf(selector));
      return Number(/z-index:\s*(\d+)/.exec(rule)?.[1]);
    };
    const stepUp = zOf(
      '../../auth/stepup/step-up.css',
      '.modal-overlay.step-up-layer',
    );
    expect(stepUp).toBeGreaterThan(
      zOf(
        '../../auth/mfa/ui/account-security.css',
        '.modal-overlay.acs-modal-layer',
      ),
    );
    expect(stepUp).toBeGreaterThan(
      zOf(
        '../../scheduling/availability-conflict.css',
        '.modal-overlay.availability-conflict-overlay',
      ),
    );
  });
});
