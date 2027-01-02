import { API_START_CACHE_BUMP_FAIL_CLOSED, API_START_CACHE_BUMP_FAILED_EXIT, bumpEntityCacheAtApiStart } from './api-start-cache-epoch';

describe('H250: the entity-cache epoch bump at rab-api start (api-start-cache-epoch.ts)', () => {
  const REDIS = 'redis://crewflow:SECRETREDISPW@rab-redis:6379';

  it('bumps the entitycache namespace (only that one) and exits 0', async () => {
    const lines: string[] = [];
    const flush = jest.fn(async (_ns: string) => undefined);
    const r = await bumpEntityCacheAtApiStart({ env: { REDIS_URL: REDIS, NODE_ENV: 'production' }, log: (l) => lines.push(l), flush });
    expect(r).toEqual({ exitCode: 0, outcome: 'bumped' });
    expect(flush).toHaveBeenCalledTimes(1);
    expect(flush.mock.calls[0]?.[0]).toBe('entitycache');
    expect(lines.join('\n')).toMatch(/epoch bumped before serving/);
  });

  it('DENIAL: a failed bump is fatal (exit 68, fail closed) and never prints the Redis URL', async () => {
    const lines: string[] = [];
    const flush = jest.fn(async () => {
      throw new Error(`ECONNREFUSED ${REDIS}`);
    });
    const r = await bumpEntityCacheAtApiStart({ env: { REDIS_URL: REDIS, NODE_ENV: 'production' }, log: (l) => lines.push(l), flush });
    expect(r).toEqual({ exitCode: API_START_CACHE_BUMP_FAILED_EXIT, outcome: 'failed' });
    expect(API_START_CACHE_BUMP_FAILED_EXIT).toBe(68);
    const out = lines.join('\n');
    expect(out).toMatch(/\[cache-epoch\] REFUSED/);
    expect(out).not.toContain('SECRETREDISPW');
    expect(out).not.toContain('rab-redis:6379');
  });

  it('DENIAL: a bump that hangs is fatal after the timeout (exit 68)', async () => {
    const flush = jest.fn(() => new Promise<never>(() => undefined));
    const r = await bumpEntityCacheAtApiStart({ env: { REDIS_URL: REDIS, NODE_ENV: 'production' }, log: () => undefined, flush, timeoutMs: 20 });
    expect(r.exitCode).toBe(68);
  });

  it('no REDIS_URL: no shared cache, nothing to bump (exit 0, the flush is never called)', async () => {
    const flush = jest.fn(async () => undefined);
    for (const value of [undefined, '', '   ']) {
      const r = await bumpEntityCacheAtApiStart({ env: { REDIS_URL: value }, log: () => undefined, flush });
      expect(r).toEqual({ exitCode: 0, outcome: 'no-redis' });
    }
    expect(flush).not.toHaveBeenCalled();
  });

  it('as built the switch is fail closed', () => {
    expect(API_START_CACHE_BUMP_FAIL_CLOSED).toBe(true);
  });

  it('the revert switch (failClosed false): a failed bump warns and serves (exit 0), the URL still not printed', async () => {
    const lines: string[] = [];
    const flush = jest.fn(async () => {
      throw new Error(`ECONNREFUSED ${REDIS}`);
    });
    const r = await bumpEntityCacheAtApiStart({ env: { REDIS_URL: REDIS, NODE_ENV: 'production' }, log: (l) => lines.push(l), flush, failClosed: false });
    expect(r).toEqual({ exitCode: 0, outcome: 'warned' });
    expect(lines.join('\n')).toMatch(/\[cache-epoch\] WARNING/);
    expect(lines.join('\n')).not.toContain('SECRETREDISPW');
  });
});
