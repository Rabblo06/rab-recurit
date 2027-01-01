import { render, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import LegalPage, { formatLegalDate } from './LegalPage';
import TermsPage from './TermsPage';
import PrivacyPage from './PrivacyPage';
import type { LegalDocument } from './content/types';
import { api } from '../../shared/api';
import {
  getSessionStatus,
  markUnauthenticated,
} from '../../shared/lib/auth-session';

// The pages must never call the API. The mock makes any call visible (and keeps a real network out of the test).
jest.mock('../../shared/api', () => ({
  api: {
    get: jest.fn(),
    post: jest.fn(),
    put: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
// The "being prepared" state is pinned here, so these tests stay true after the owner's text lands in the real modules.
jest.mock('./content/terms', () => ({ termsContent: null }));
jest.mock('./content/privacy', () => ({ privacyContent: null }));

const mockApi = api as unknown as Record<
  'get' | 'post' | 'put' | 'patch' | 'delete',
  jest.Mock
>;

// Test-only fixture: placeholder structure, not legal wording.
const FIXTURE: LegalDocument = {
  lastUpdated: '2027-01-15',
  sections: [
    {
      heading: 'Fixture heading one',
      paragraphs: ['Fixture paragraph 1a.', 'Fixture paragraph 1b.'],
    },
    {
      heading: 'Fixture heading two',
      paragraphs: ['Fixture paragraph 2a.'],
      items: ['Fixture item A', 'Fixture item B'],
    },
  ],
};

function renderAt(path: string, ui: ReactElement) {
  return render(<MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>);
}

beforeEach(() => {
  Object.values(mockApi).forEach((fn) => fn.mockReset());
  markUnauthenticated();
});

afterEach(() => {
  for (const fn of Object.values(mockApi)) expect(fn).not.toHaveBeenCalled();
});

describe.each([
  ['/terms', 'Terms of Service', () => <TermsPage />],
  ['/privacy', 'Privacy Policy', () => <PrivacyPage />],
])('%s', (path, title, page) => {
  it('renders signed out, with the page title and the neutral "being prepared" notice and no date', () => {
    expect(getSessionStatus()).not.toBe('authenticated');
    renderAt(path, page());
    expect(
      screen.getByRole('heading', { level: 1, name: title }),
    ).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(
      'This page is being prepared.',
    );
    expect(screen.queryByText(/Last updated/)).toBeNull();
    expect(screen.queryAllByRole('heading', { level: 2 })).toHaveLength(0);
    expect(document.querySelector('time')).toBeNull();
    expect(
      screen.getByRole('link', { name: 'Back to sign in' }),
    ).toHaveAttribute('href', '/login');
  });
});

describe('LegalPage with content supplied', () => {
  it('renders every section in order, its paragraphs and list, and the "Last updated" date from the content', () => {
    renderAt(
      '/terms',
      <LegalPage title="Terms of Service" content={FIXTURE} />,
    );
    expect(
      screen.getByRole('heading', { level: 1, name: 'Terms of Service' }),
    ).toBeInTheDocument();
    expect(screen.queryByText('This page is being prepared.')).toBeNull();
    expect(
      screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent),
    ).toEqual(['Fixture heading one', 'Fixture heading two']);
    expect(screen.getByText('Fixture paragraph 1a.')).toBeInTheDocument();
    expect(screen.getByText('Fixture paragraph 1b.')).toBeInTheDocument();
    expect(screen.getByText('Fixture paragraph 2a.')).toBeInTheDocument();
    const list = screen.getByRole('list');
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Fixture item A', 'Fixture item B']);
    expect(screen.getByText(/Last updated/)).toHaveTextContent(
      'Last updated 15 January 2027',
    );
    expect(document.querySelector('time')).toHaveAttribute(
      'dateTime',
      '2027-01-15',
    );
  });
});

describe('formatLegalDate', () => {
  it('formats an ISO calendar date in UK style without shifting the day', () => {
    expect(formatLegalDate('2027-01-01')).toBe('1 January 2027');
    expect(formatLegalDate('2026-12-31')).toBe('31 December 2026');
  });
  it('shows anything that is not a real ISO calendar date exactly as written', () => {
    expect(formatLegalDate('2027-02-30')).toBe('2027-02-30');
    expect(formatLegalDate('1 Jan 2027')).toBe('1 Jan 2027');
  });
});
