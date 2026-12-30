import { PG_PINNED_SEARCH_PATH } from '../create-pg-pool';
import {
  assertRuntimeSearchPathPinned,
  PINNED_SEARCH_PATH_ELEMENTS,
  RUNTIME_SEARCH_PATH_READ_SQL,
  RuntimeSearchPathPinError,
  runtimeSearchPathPinned,
  RUNTIME_SEARCH_PATH_MODE,
  SearchPathTrapRefused,
  searchPathIsPinned,
} from '../runtime-search-path';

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

/** H144 (a): the boot check on every pinned runtime pool (SQL draft plan-docs/587-h144-SQL-DRAFT.md). */
describe('assertRuntimeSearchPathPinned (H144 (a))', () => {
  const answering = (value: unknown) => {
    const seen: string[] = [];
    const query = async (sql: string) => {
      seen.push(sql);
      return [{ search_path: value }];
    };
    return { seen, query };
  };

  it('reads the session search_path with exactly the approved statement, and the pin is the startup option', async () => {
    expect(RUNTIME_SEARCH_PATH_READ_SQL).toBe("SELECT pg_catalog.current_setting('search_path') AS search_path");
    expect(PINNED_SEARCH_PATH_ELEMENTS.join(',')).toBe(PG_PINNED_SEARCH_PATH);
    const { seen, query } = answering('pg_catalog,pg_temp');
    await expect(assertRuntimeSearchPathPinned('API runtime pool', query, true)).resolves.toBe('checked');
    expect(seen).toEqual([RUNTIME_SEARCH_PATH_READ_SQL]);
  });

  it.each(['pg_catalog,pg_temp', 'pg_catalog, pg_temp', ' pg_catalog ,  pg_temp '])('accepts %j', (value) => {
    expect(searchPathIsPinned(value)).toBe(true);
  });

  it.each([
    ['the server default', '"$user", public'],
    ['public only', 'public'],
    ['pg_catalog alone', 'pg_catalog'],
    ['an extra schema after the pin', 'pg_catalog,pg_temp,public'],
    ['an extra schema before the pin', 'public,pg_catalog,pg_temp'],
    ['the pin reversed', 'pg_temp,pg_catalog'],
    ['a quoted pin', '"pg_catalog","pg_temp"'],
    ['an empty value', ''],
    ['no value', undefined],
    ['a non-string', 42],
  ])('refuses %s, naming the pool and the value', async (_label, value) => {
    expect(searchPathIsPinned(value)).toBe(false);
    const error = await assertRuntimeSearchPathPinned('Worker direct pool', answering(value).query, true).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RuntimeSearchPathPinError);
    expect((error as RuntimeSearchPathPinError).pool).toBe('Worker direct pool');
    expect((error as Error).message).toMatch(/^Worker direct pool: the session search_path is ".*", not "pg_catalog,pg_temp"\. .*Refusing to start \(H144\)\.$/s);
  });

  it('truncates a long value in the refusal to 120 characters', async () => {
    const long = `${'x'.repeat(200)},pg_catalog`;
    const error = (await assertRuntimeSearchPathPinned('p', answering(long).query, true).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain(`"${'x'.repeat(120)}..."`);
    expect(error.message).not.toContain('x'.repeat(121));
  });

  it('fails closed when the read fails: the read error itself propagates (the Worker retries it only while unreachable)', async () => {
    const failure = Object.assign(new Error('connection terminated'), { code: 'ECONNRESET' });
    const query = async () => {
      throw failure;
    };
    await expect(assertRuntimeSearchPathPinned('API runtime pool', query, true)).rejects.toBe(failure);
  });

  it('checks nothing on a pool that is not pinned (option N without the trap)', async () => {
    const { seen, query } = answering('"$user", public');
    await expect(assertRuntimeSearchPathPinned('API runtime pool', query, false)).resolves.toBe('not-pinned');
    expect(seen).toEqual([]);
  });
});
