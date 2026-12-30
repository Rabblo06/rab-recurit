import { Suspense } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { importWithRetry, installChunkPreloadErrorReload, isChunkLoadError, lazyWithPreload, reloadOnceForNewBuild } from './lazyWithPreload';

const chunkError = () => new TypeError('Failed to fetch dynamically imported module: https://app.example/assets/Users-abc123.js');
const Page = () => <p>page loaded</p>;

describe('lazyWithPreload (fast first navigation)', () => {
  beforeEach(() => window.sessionStorage.clear());
  afterEach(() => jest.restoreAllMocks());

  it('recognises chunk-load errors and nothing else', () => {
    expect(isChunkLoadError(chunkError())).toBe(true);
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(Object.assign(new Error('x'), { name: 'ChunkLoadError' }))).toBe(true);
    expect(isChunkLoadError(new Error('Cannot read properties of undefined'))).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
  });

  it('retries a failed chunk import once, then recovers', async () => {
    const factory = jest.fn().mockRejectedValueOnce(chunkError()).mockResolvedValueOnce({ default: Page });
    const onReload = jest.fn(() => true);
    await expect(importWithRetry(factory, { retryDelayMs: 0, onReload })).resolves.toEqual({ default: Page });
    expect(factory).toHaveBeenCalledTimes(2);
    expect(onReload).not.toHaveBeenCalled();
  });

  it('a route whose first import fails renders after the retry', async () => {
    jest.useFakeTimers({ advanceTimers: true });
    const factory = jest.fn().mockRejectedValueOnce(chunkError()).mockResolvedValueOnce({ default: Page });
    const Lazy = lazyWithPreload(factory);
    render(<Suspense fallback={<p>loading</p>}><Lazy /></Suspense>);
    expect(screen.getByText('loading')).toBeTruthy();
    await jest.advanceTimersByTimeAsync(500);
    expect(await screen.findByText('page loaded')).toBeTruthy();
    expect(factory).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });

  it('a second chunk failure reloads the page once (the deploy removed the chunk)', async () => {
    const factory = jest.fn().mockRejectedValue(chunkError());
    const onReload = jest.fn(() => true);
    const pending = importWithRetry(factory, { retryDelayMs: 0, onReload });
    // Reloading: the import never settles (React stays suspended instead of flashing an error).
    const settled = await Promise.race([pending.then(() => 'settled', () => 'settled'), new Promise((r) => setTimeout(() => r('pending'), 20))]);
    expect(settled).toBe('pending');
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('never reloads in a loop: a second reload inside the window is refused and the error surfaces', async () => {
    const reload = jest.fn();
    let now = 1_000_000;
    expect(reloadOnceForNewBuild(() => now, reload)).toBe(true);
    now += 5_000;
    expect(reloadOnceForNewBuild(() => now, reload)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    now += 60_000; // a later deploy, outside the window, may reload again
    expect(reloadOnceForNewBuild(() => now, reload)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);

    const factory = jest.fn().mockRejectedValue(chunkError());
    await expect(importWithRetry(factory, { retryDelayMs: 0, onReload: () => false })).rejects.toThrow(/dynamically imported module/);
  });

  it('a non-chunk error is retried once and then thrown, never reloaded', async () => {
    const factory = jest.fn().mockRejectedValue(new Error('boom'));
    const onReload = jest.fn(() => true);
    await expect(importWithRetry(factory, { retryDelayMs: 0, onReload })).rejects.toThrow('boom');
    expect(factory).toHaveBeenCalledTimes(2);
    expect(onReload).not.toHaveBeenCalled();
  });

  it('preload() downloads once and the route reuses it', async () => {
    const factory = jest.fn().mockResolvedValue({ default: Page });
    const Lazy = lazyWithPreload(factory);
    await Lazy.preload();
    await Lazy.preload();
    render(<Suspense fallback={<p>loading</p>}><Lazy /></Suspense>);
    expect(await screen.findByText('page loaded')).toBeTruthy();
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('a failed background preload never reloads the page, and the route tries again', async () => {
    const reloadSpy = jest.fn();
    Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, reload: reloadSpy } });
    const factory = jest.fn()
      .mockRejectedValueOnce(chunkError())
      .mockRejectedValueOnce(chunkError())
      .mockResolvedValueOnce({ default: Page });
    const Lazy = lazyWithPreload(factory);
    await expect(Lazy.preload()).rejects.toThrow();
    expect(reloadSpy).not.toHaveBeenCalled();
    render(<Suspense fallback={<p>loading</p>}><Lazy /></Suspense>);
    expect(await screen.findByText('page loaded')).toBeTruthy();
    expect(factory).toHaveBeenCalledTimes(3);
  });
});

/**
 * #533 review (Low): Vite reports a failed page import as a `vite:preloadError` event, and the app's listener reloads on
 * it. A hover or palette-highlight preload that fails must not reload the page (that could throw away a half-filled
 * form); a route the user actually opened still reloads, so nobody is left on a broken page.
 */
describe('vite:preloadError: only a rendered route reloads', () => {
  const reload = jest.fn();
  const events: Event[] = [];
  /** Imports left pending because the page "is reloading"; settled after each test so none leaks into the next. */
  const reloading: Array<() => void> = [];

  /**
   * Like Vite's import helper (vite/dist/node/chunks/node.js, `handlePreloadError`): report the failure as the event's
   * `payload`; if the app took it (preventDefault) the page is reloading, otherwise throw that SAME error object.
   */
  const failingImport = () => jest.fn(async () => {
    const error = chunkError();
    const event = Object.assign(new Event('vite:preloadError', { cancelable: true }), { payload: error });
    events.push(event);
    window.dispatchEvent(event);
    if (event.defaultPrevented) return new Promise<{ default: typeof Page }>((resolve) => reloading.push(() => resolve({ default: Page })));
    throw error;
  });
  /** Lets the listener's deferred attribution (setTimeout 0) run. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

  beforeAll(() => installChunkPreloadErrorReload());

  afterEach(async () => {
    cleanup();
    reloading.splice(0).forEach((settle) => settle());
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  beforeEach(() => {
    window.sessionStorage.clear();
    reload.mockReset();
    events.length = 0;
    Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, reload } });
  });

  it('(a) a failed hover preload does not reload, and its error stays quiet for the caller to swallow', async () => {
    const factory = failingImport();
    const Lazy = lazyWithPreload(factory);
    await expect(Lazy.preload()).rejects.toThrow(/dynamically imported module/);
    expect(factory).toHaveBeenCalledTimes(2); // retried once, as before
    await settle(); // the deferred attribution has run: both failures were the preload's own
    expect(reload).not.toHaveBeenCalled();
    expect(events.every((event) => !event.defaultPrevented)).toBe(true);
    expect(window.sessionStorage.getItem('crewflow.chunk-reload-at')).toBeNull();
  });

  it('(b) a failed import of a route being rendered still reloads once', async () => {
    const Lazy = lazyWithPreload(failingImport());
    render(<Suspense fallback={<p>loading</p>}><Lazy /></Suspense>);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(events[0].defaultPrevented).toBe(true);
    expect(screen.getByText('loading')).toBeTruthy(); // suspended while the page reloads, no error flash
  });

  it('(c) after a failed preload, opening the page still recovers through the reload', async () => {
    const factory = failingImport();
    const Lazy = lazyWithPreload(factory);
    await expect(Lazy.preload()).rejects.toThrow();
    expect(reload).not.toHaveBeenCalled();
    render(<Suspense fallback={<p>loading</p>}><Lazy /></Suspense>);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(factory).toHaveBeenCalledTimes(3);
  });

  it('a route that opens while its preload is still loading reloads if that import fails', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fail = failingImport();
    const Lazy = lazyWithPreload(jest.fn(async () => { await gate; return fail(); }));
    void Lazy.preload().catch(() => undefined);
    render(<Suspense fallback={<p>loading</p>}><Lazy /></Suspense>); // joins the in-flight preload
    release();
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it('#533 L1: a plain (non-preload) import failing while a background preload is loading still reloads once', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const background = lazyWithPreload(jest.fn(async () => { await gate; return { default: Page }; }));
    const preloading = background.preload(); // in flight, not rendering: the case the listener used to skip
    const plain = failingImport(); // e.g. HealthTab's lazy(() => import('./QueueMetricsChart')) or AddressInput's import
    await expect(plain()).rejects.toThrow(/dynamically imported module/);
    await settle();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(window.sessionStorage.getItem('crewflow.chunk-reload-at')).not.toBeNull(); // the guarded reload, not a blind one
    release();
    await expect(preloading).resolves.toEqual({ default: Page }); // the background preload itself is unaffected
  });

  it('#533 L1: a background preload failing while another background preload is loading still never reloads', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const other = lazyWithPreload(jest.fn(async () => { await gate; return { default: Page }; }));
    const otherPreloading = other.preload();
    const failing = lazyWithPreload(failingImport());
    await expect(failing.preload()).rejects.toThrow(/dynamically imported module/);
    await settle();
    expect(reload).not.toHaveBeenCalled();
    release();
    await otherPreloading;
  });

  it('a preload failing while another route is rendering still lets that route reload', async () => {
    const rendering = lazyWithPreload(failingImport());
    const background = lazyWithPreload(failingImport());
    render(<Suspense fallback={<p>loading</p>}>{(() => { const Rendering = rendering; return <Rendering />; })()}</Suspense>);
    void background.preload().catch(() => undefined);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });
});
