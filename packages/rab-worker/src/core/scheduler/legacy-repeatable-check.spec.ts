import {
  escapeGlob,
  findLegacyRepeatables,
  findLegacyRepeatablesWithin,
  formatVerdict,
  hasLegacyRepeatableKeyShape,
  LegacyCheckTimeoutError,
  logLegacyRepeatableReport,
  queueOfRepeatKey,
} from './legacy-repeatable-check';
import { CHECK_EXIT, CHECK_REDIS_OPTIONS, runLegacyScheduleCheck } from '../../tools/check-bullmq-legacy-schedules';

/**
 * Phase F-5: the read-only legacy repeatable-job check. Unit level: the key-shape rule, the classification, the output
 * (counts only, never a member or a URL), and that the check sends SCAN / TYPE / ZSCAN / HEXISTS and nothing else. The
 * integration spec runs it against a real Redis as an ACL user allowed only those four commands.
 */

/** Redis MATCH glob → RegExp: `*`, `?` and backslash escapes (all this spec needs). */
function globToRegExp(glob: string): RegExp {
  const lit = (c: string) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '\\') re += lit(glob[++i] ?? '');
    else if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else re += lit(c);
  }
  return new RegExp(`^${re}$`, 's');
}

/** An in-memory Redis holding zsets and hashes, answering only the four read commands; every method access is recorded. */
function fakeRedis(data: { zsets?: Record<string, string[]>; hashes?: Record<string, Record<string, string>>; strings?: string[] }) {
  const zsets = data.zsets ?? {};
  const hashes = data.hashes ?? {};
  const strings = new Set(data.strings ?? []);
  const touched: string[] = [];
  const impl = {
    scan: async (_cursor: string, _m: 'MATCH', pattern: string) => {
      const re = globToRegExp(pattern);
      return ['0', [...Object.keys(zsets), ...Object.keys(hashes), ...strings].filter((k) => re.test(k))] as [string, string[]];
    },
    type: async (key: string) => (key in zsets ? 'zset' : key in hashes ? 'hash' : strings.has(key) ? 'string' : 'none'),
    // ZSCAN replies member, score, member, score ...; one duplicate on purpose (ZSCAN may repeat an element).
    zscan: async (key: string) => ['0', (zsets[key] ?? []).flatMap((m, i) => (i === 0 ? [m, '1', m, '1'] : [m, '1']))] as [string, string[]],
    hexists: async (key: string, field: string) => (hashes[key] && field in hashes[key]! ? 1 : 0),
  };
  const redis = new Proxy(impl, {
    get(target, prop: string) {
      touched.push(prop);
      return (target as Record<string, unknown>)[prop];
    },
  });
  return { redis: redis as never, touched };
}

const P = 'crewflow:unit:bull';
const OLD_CRON = 'nightly-digest::::0 3 * * *';
const OLD_EVERY = 'tick:42:1767225600000:Europe/London:60000';
const V5_HASHED = '3f2b8c1d4e5f60718293a4b5c6d7e8f9';
const SCHEDULER = 'crewflow:crewflow-scan-email:email-dispatch';

describe('hasLegacyRepeatableKeyShape (bullmq 6 refuses these)', () => {
  it.each([
    [OLD_CRON, true],
    [OLD_EVERY, true],
    ['name:id::tz:*/5 * * * *', true],
    ['a:b:c:d:60000', false], // endDate "c" is not numeric
    ['name:id:::', false], // empty suffix
    ['name:id:::pattern-without-space', false],
    [SCHEDULER, false], // a Crewflow scheduler id: three segments
    [V5_HASHED, false],
    ['x:y:z', false],
  ])('%s → %s', (member, expected) => {
    expect(hasLegacyRepeatableKeyShape(member)).toBe(expected);
    // bullmq 6 exports its own test (PR #647): once installed, ours must agree with it on every case.
    const upstream = (jest.requireActual('bullmq') as { isLegacyRepeatableJobKey?: (key: string) => boolean }).isLegacyRepeatableJobKey;
    if (typeof upstream === 'function') expect(upstream(member)).toBe(expected);
  });
});

describe('key helpers', () => {
  it('escapes glob characters so MATCH only matches the literal prefix', () => {
    expect(escapeGlob('a*b?c[d]e\\f')).toBe('a\\*b\\?c\\[d\\]e\\\\f');
  });
  it('reads the queue segment of <prefix>:<queue>:repeat, and hides an unprintable one', () => {
    expect(queueOfRepeatKey(`${P}:rab-email:repeat`, P)).toBe('rab-email');
    expect(queueOfRepeatKey(`${P}:rab-email:repeat:abc`, P)).toBeNull();
    expect(queueOfRepeatKey(`other:rab-email:repeat`, P)).toBeNull();
    expect(queueOfRepeatKey(`${P}:a b\n:repeat`, P)).toBe('(unprintable name)');
  });
});

describe('findLegacyRepeatables', () => {
  const data = {
    zsets: {
      [`${P}:crewflow-scan-email:repeat`]: [SCHEDULER],
      [`bull:rab-email:repeat`]: [OLD_CRON, OLD_EVERY, V5_HASHED],
    },
    hashes: {
      [`${P}:crewflow-scan-email:repeat:${SCHEDULER}`]: { name: 'email-dispatch', every: '30000', ic: '7' },
      [`bull:rab-email:repeat:${V5_HASHED}`]: { name: 'tick', every: '60000' }, // v5 Queue.add({ repeat }): no ic
      [`bull:rab-email:repeat:${OLD_EVERY}`]: { name: 'tick' }, // old shape with a hash but no ic: still legacy
    },
    strings: [`bull:rab-email:repeat:${V5_HASHED}:1767225600000`, `${P}:x:repeat-not`],
  };

  it('counts job schedulers and both legacy shapes per queue, and sends only SCAN / TYPE / ZSCAN / HEXISTS', async () => {
    const { redis, touched } = fakeRedis(data);
    const report = await findLegacyRepeatables(redis, ['bull', P, P]);
    expect(report.prefixes).toEqual(['bull', P]);
    expect(report.queues).toEqual([
      { prefix: 'bull', queue: 'rab-email', schedulers: 0, legacyKeyShape: 2, legacyNoSchedulerMetadata: 1 },
      { prefix: P, queue: 'crewflow-scan-email', schedulers: 1, legacyKeyShape: 0, legacyNoSchedulerMetadata: 0 },
    ]);
    expect(report).toMatchObject({ schedulers: 1, legacy: 3 });
    expect(new Set(touched)).toEqual(new Set(['scan', 'type', 'zscan', 'hexists']));
  });

  it('FOUND verdict: counts, prefixes and queue names only, never a member or a hash value', async () => {
    const { redis } = fakeRedis(data);
    const line = formatVerdict(await findLegacyRepeatables(redis, ['bull', P]));
    expect(line).toMatch(/^bullmq legacy schedule check: FOUND 3 legacy repeatable-job entries that bullmq 6 refuses \(bull rab-email 3\); 1 job scheduler\(s\) OK/);
    for (const secret of [OLD_CRON, OLD_EVERY, V5_HASHED, SCHEDULER, '0 3 * * *', 'Europe/London', '60000']) expect(line).not.toContain(secret);
  });

  it('PASS when every entry is a job scheduler (and when there is no repeat set at all)', async () => {
    const { redis } = fakeRedis({ zsets: { [`${P}:crewflow-scan-email:repeat`]: [SCHEDULER] }, hashes: { [`${P}:crewflow-scan-email:repeat:${SCHEDULER}`]: { ic: '1' } } });
    expect(formatVerdict(await findLegacyRepeatables(redis, ['bull', P]))).toMatch(/: PASS - no legacy repeatable-job entries; 1 job scheduler\(s\), all bullmq 6 compatible/);
    const empty = fakeRedis({});
    expect(formatVerdict(await findLegacyRepeatables(empty.redis, ['bull', P]))).toMatch(/: PASS - .*0 repeat set\(s\) scanned/);
  });

  it('past the deadline the walk sends no further command (a slow Redis is not kept busy after the timeout)', async () => {
    const calls: string[] = [];
    const slow = {
      scan: async () => {
        calls.push('scan');
        await new Promise((r) => setTimeout(r, 30));
        return ['0', ['bull:rab-email:repeat']] as [string, string[]];
      },
      type: async () => {
        calls.push('type');
        return 'zset';
      },
      zscan: jest.fn(),
      hexists: jest.fn(),
    };
    await expect(findLegacyRepeatablesWithin(slow as never, ['bull'], 10)).rejects.toBeInstanceOf(LegacyCheckTimeoutError);
    await new Promise((r) => setTimeout(r, 60)); // let the abandoned walk reach its next command
    expect(calls).toEqual(['scan']);
    expect(slow.zscan).not.toHaveBeenCalled();
  });

  it('a hung Redis ends in LegacyCheckTimeoutError, not a hang', async () => {
    const hung = { scan: () => new Promise(() => undefined), type: jest.fn(), zscan: jest.fn(), hexists: jest.fn() };
    await expect(findLegacyRepeatablesWithin(hung as never, [P], 20)).rejects.toBeInstanceOf(LegacyCheckTimeoutError);
  });
});

describe('logLegacyRepeatableReport (the Worker start-up line: report only, never throws)', () => {
  const logger = () => ({ log: jest.fn(), warn: jest.fn() });

  it('PASS → log; FOUND → warn', async () => {
    const pass = logger();
    await logLegacyRepeatableReport(fakeRedis({}).redis, ['bull', P], pass, (t) => t);
    expect(pass.log).toHaveBeenCalledWith(expect.stringMatching(/: PASS - /));
    expect(pass.warn).not.toHaveBeenCalled();
    const found = logger();
    await logLegacyRepeatableReport(fakeRedis({ zsets: { 'bull:rab-push:repeat': [OLD_CRON] } }).redis, ['bull', P], found, (t) => t);
    expect(found.warn).toHaveBeenCalledWith(expect.stringMatching(/: FOUND 1 legacy repeatable-job entry that bullmq 6 refuses \(bull rab-push 1\)/));
  });

  it('a Redis error is a masked warning and resolves null (the boot carries on to its own gates)', async () => {
    const failing = { scan: async () => { throw new Error('connect ECONNREFUSED redis://crewflow:hunter2@rab-redis:6379'); } };
    const l = logger();
    await expect(logLegacyRepeatableReport(failing as never, [P], l, () => 'masked')).resolves.toBeNull();
    expect(l.warn).toHaveBeenCalledWith(expect.stringContaining('could not complete (masked)'));
    expect(String(l.warn.mock.calls[0]![0])).not.toContain('hunter2');
  });
});

describe('check-bullmq-legacy-schedules (operator command)', () => {
  const run = async (env: Record<string, string | undefined>, redis: unknown) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runLegacyScheduleCheck({
      env,
      connect: () => Object.assign(redis as object, { on: () => undefined, connect: async () => undefined, disconnect: () => undefined }) as never,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    });
    return { code, out, err };
  };

  it('exit 64 without a Redis URL, and for the forbidden legacy `bull` BULLMQ_PREFIX', async () => {
    expect((await run({}, {})).code).toBe(CHECK_EXIT.config);
    expect((await run({ REDIS_URL: 'redis://x:6379', BULLMQ_PREFIX: 'bull' }, {})).code).toBe(CHECK_EXIT.config);
  });

  it('checks `bull` and the resolved scan prefix; exit 0 on PASS, 2 on FOUND', async () => {
    const pass = await run({ REDIS_URL: 'redis://x:6379', NODE_ENV: 'production' }, fakeRedis({}).redis);
    expect(pass.code).toBe(CHECK_EXIT.pass);
    expect(pass.out.at(-1)).toMatch(/PASS - .*prefixes bull, crewflow:production:bull;/);
    const found = await run(
      { REDIS_QUEUE_URL: 'redis://q:6379', REDIS_URL: 'redis://x:6379', NODE_ENV: 'production' },
      fakeRedis({ zsets: { 'crewflow:production:bull:crewflow-scan-push:repeat': [OLD_EVERY] } }).redis,
    );
    expect(found.code).toBe(CHECK_EXIT.found);
    expect(found.out).toContain('bullmq legacy schedule check: crewflow:production:bull crewflow-scan-push: 0 job scheduler(s), 1 legacy (1 old key shape, 0 without scheduler metadata)');
  });

  it('exit 1 on a Redis error, with the URL and password masked', async () => {
    const url = 'redis://crewflow:s3cretpassw0rd@rab-redis:6379';
    const failing = { scan: async () => { throw new Error(`NOPERM on ${url} s3cretpassw0rd`); } };
    const res = await run({ REDIS_URL: url }, failing);
    expect(res.code).toBe(CHECK_EXIT.failed);
    expect(res.err.join('\n')).not.toContain('s3cretpassw0rd');
    expect(res.err.join('\n')).not.toContain('rab-redis');
  });

  it('connects with no ready check (INFO), no CLIENT SETINFO, no offline queue and no retries', () => {
    expect(CHECK_REDIS_OPTIONS).toMatchObject({ enableReadyCheck: false, disableClientInfo: true, enableOfflineQueue: false, lazyConnect: true });
    expect(CHECK_REDIS_OPTIONS.retryStrategy()).toBeNull();
  });
});
