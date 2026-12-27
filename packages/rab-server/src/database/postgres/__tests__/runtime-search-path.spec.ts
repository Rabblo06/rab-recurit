import { runtimeSearchPathPinned, RUNTIME_SEARCH_PATH_MODE, SearchPathTrapRefused } from '../runtime-search-path';

/**
 * Recruit §8 S8-2: which runtime sessions open with `-c search_path=pg_catalog,pg_temp` (create-pg-pool's
 * pinnedSearchPath). Option P pins them everywhere; option N only under the test-only search_path trap.
 */
describe('runtimeSearchPathPinned (recruit §8, S8-2)', () => {
  it('ships option P: the runtime pools are pinned in every environment', () => {
    expect(RUNTIME_SEARCH_PATH_MODE).toBe('pinned');
    for (const env of [{}, { NODE_ENV: 'production' }, { NODE_ENV: 'test' }, { NODE_ENV: 'development' }]) {
      expect(runtimeSearchPathPinned(env, 'pinned')).toBe(true);
    }
  });

  it('option N: only the test-only trap pins, and only with NODE_ENV=test and exactly "true"', () => {
    expect(runtimeSearchPathPinned({}, 'server-default')).toBe(false);
    expect(runtimeSearchPathPinned({ NODE_ENV: 'production' }, 'server-default')).toBe(false);
    expect(runtimeSearchPathPinned({ CREWFLOW_TEST_SEARCH_PATH_TRAP: 'true', NODE_ENV: 'test' }, 'server-default')).toBe(true);
  });

  it('S8-4: a mis-set trap is refused (throws) in both modes, never ignored', () => {
    for (const mode of ['pinned', 'server-default'] as const) {
      expect(() => runtimeSearchPathPinned({ CREWFLOW_TEST_SEARCH_PATH_TRAP: 'true', NODE_ENV: 'production' }, mode)).toThrow(SearchPathTrapRefused);
      expect(() => runtimeSearchPathPinned({ CREWFLOW_TEST_SEARCH_PATH_TRAP: '1', NODE_ENV: 'test' }, mode)).toThrow(SearchPathTrapRefused);
    }
  });
});
