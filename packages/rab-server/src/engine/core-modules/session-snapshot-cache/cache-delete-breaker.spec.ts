import {
  CACHE_DELETE_BREAKER_MS,
  cacheDeleteBreakerOpen,
  cacheDeleteBreakerState,
  resetCacheDeleteBreakerForTests,
  tripCacheDeleteBreaker,
} from './cache-delete-breaker';

describe('cache delete breaker (§7, H47 Y3)', () => {
  afterEach(() => resetCacheDeleteBreakerForTests());

  it('is closed until a delete fails', () => {
    expect(cacheDeleteBreakerOpen()).toBe(false);
  });

  it('stays open for 60 s after a failed delete, then closes', () => {
    tripCacheDeleteBreaker('delete_failed', 1_000);
    expect(CACHE_DELETE_BREAKER_MS).toBe(60_000);
    expect(cacheDeleteBreakerOpen(1_000)).toBe(true);
    expect(cacheDeleteBreakerOpen(1_000 + CACHE_DELETE_BREAKER_MS - 1)).toBe(true);
    expect(cacheDeleteBreakerOpen(1_000 + CACHE_DELETE_BREAKER_MS)).toBe(false);
  });

  it('a later failure extends the window; an earlier timestamp never shortens it', () => {
    tripCacheDeleteBreaker('delete_failed', 10_000);
    tripCacheDeleteBreaker('delete_skipped', 30_000);
    tripCacheDeleteBreaker('delete_failed', 5_000);
    expect(cacheDeleteBreakerState(30_000 + CACHE_DELETE_BREAKER_MS - 1).open).toBe(true);
    expect(cacheDeleteBreakerState(30_000 + CACHE_DELETE_BREAKER_MS).open).toBe(false);
  });

  it('keeps only a code label as the reason, never free text (no key, id or Redis message)', () => {
    tripCacheDeleteBreaker('crewflow:test:usersession:v1:tok:abc failed for 00000000-0000-0000-0000-000000000000', 0);
    expect(cacheDeleteBreakerState(0).reason).toBe('unlabelled');
    tripCacheDeleteBreaker('delete_not_scheduled', 0);
    expect(cacheDeleteBreakerState(0).reason).toBe('delete_not_scheduled');
  });
});
