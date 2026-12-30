import { act, render, screen } from '@testing-library/react';
import { DashboardPageSkeleton, DelayedFallback, StandalonePageSkeleton } from './RouteFallback';
import { settingsContentKey } from '../../features/settings/layout/settingsContentKey';

describe('route fallbacks (fast first navigation)', () => {
  afterEach(() => jest.useRealTimers());

  it('shows nothing for the first 150 ms, then the skeleton (no flash on a preloaded page)', () => {
    jest.useFakeTimers();
    render(<DelayedFallback><p>skeleton</p></DelayedFallback>);
    expect(screen.queryByText('skeleton')).toBeNull();
    act(() => { jest.advanceTimersByTime(149); });
    expect(screen.queryByText('skeleton')).toBeNull();
    act(() => { jest.advanceTimersByTime(1); });
    expect(screen.getByText('skeleton')).toBeTruthy();
  });

  it('settings pages each get their own boundary, but the role editor keeps ONE across its steps (its unsaved draft survives)', () => {
    expect(settingsContentKey('/settings/profile')).toBe('/settings/profile');
    expect(settingsContentKey('/settings/workspace/members')).toBe('/settings/workspace/members');
    const editor = settingsContentKey('/settings/workspace/members/roles/r-1');
    expect(settingsContentKey('/settings/workspace/members/roles/r-1/objects')).toBe(editor);
    expect(settingsContentKey('/settings/workspace/members/roles/r-1/objects/shift')).toBe(editor);
    expect(settingsContentKey('/settings/workspace/members/roles/r-2')).not.toBe(editor);
  });

  it('W2: the pages outside the shell and the Dashboard show a loading skeleton built from the existing pieces', () => {
    const { unmount } = render(<StandalonePageSkeleton />);
    const standalone = screen.getByRole('status', { name: 'Loading page' });
    expect(standalone).toHaveAttribute('aria-busy', 'true');
    expect(standalone).toHaveClass('standalone-state-page');
    expect(standalone.querySelectorAll('.skeleton').length).toBeGreaterThan(0);
    unmount();
    render(<DashboardPageSkeleton />);
    expect(screen.getByRole('status', { name: 'Loading page' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('status', { name: 'Loading dashboard' })).toBeInTheDocument();
  });

  it('W2: every page is lazy; only Login and the shell are static imports of App.tsx', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require('node:fs') as typeof import('node:fs');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const path = require('node:path') as typeof import('node:path');
    const app = fs.readFileSync(path.join(__dirname, '../../App.tsx'), 'utf8');
    const staticFeatureImports = [...app.matchAll(/^import\s+(\w+)\s+from\s+'\.\/features\/([^']+)';/gm)].map((m) => m[2]);
    // Login is the first screen; the rest are gates/guards and host plumbing, not pages.
    expect(staticFeatureImports.sort()).toEqual([
      'auth/Login',
      'auth/admin-proxy/AdminProxyGate',
      'auth/stepup/StepUpHost',
      'settings/CeoRoute',
      'settings/PlatformAdminRoute',
      'workspace-host/WorkspaceHostGate',
    ]);
    expect(app).toMatch(/const NotFound = lazyWithPreload\(/);
    const pages = fs.readFileSync(path.join(__dirname, '../../shell/consolePages.ts'), 'utf8');
    expect(pages).toMatch(/export const Dashboard = lazyWithPreload\(\(\) => import\('\.\.\/features\/dashboard\/Dashboard'\)\)/);
    expect(pages).toMatch(/export const UpNextRoute = lazyWithPreload\(\(\) => import\('\.\/UpNextRoute'\)\)/);
  });
});
