import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { randomBytes } from 'node:crypto';

import { findLegacyRepeatables } from '../../core/scheduler/legacy-repeatable-check';
import { CHECK_EXIT, CHECK_REDIS_OPTIONS, runLegacyScheduleCheck } from '../../tools/check-bullmq-legacy-schedules';
import { scanKeys, testRedisAdminUrl } from './helpers/test-redis-admin';

/**
 * Phase F-5 (PR #647 prerequisite): the READ-ONLY legacy repeatable-job check against a REAL Redis (REDIS_URL = the
 * disposable test Redis). Every test uses its own random prefixes, so it never sees another run's keys (or the real `bull:`).
 *  - seeded legacy entries (the exact layouts bullmq 5 wrote: an old `name:id:endDate:tz:pattern` member with no metadata
 *    hash, and an md5 member whose hash has no `ic`) → FOUND, exit 2;
 *  - a real job scheduler made by the installed bullmq's `upsertJobScheduler` → PASS, exit 0;
 *  - it writes nothing: it runs as an ACL user allowed SCAN, TYPE, ZSCAN and HEXISTS only, with READ-only key access
 *    (`%R~*`); any other command would fail with NOPERM and the ACL LOG would record it. Every key is byte-identical after.
 * In ci-worker's restricted-redis-acl job REDIS_URL is the production-shaped `crewflow` user, which may not run ACL: there
 * the check runs as `crewflow` itself (the job's ACL LOG check fails the run on any denial) and the ACL-user case is skipped.
 */
jest.setTimeout(60_000);
const REDIS_URL = process.env.REDIS_URL;
const RESTRICTED_JOB = process.env.CREWFLOW_TEST_REDIS_RESTRICTED_ACL === 'true';
const describeIf = REDIS_URL ? describe : describe.skip;

const OLD_CRON = 'nightly-digest::::0 3 * * *';
const OLD_EVERY = 'tick:42:1767225600000:Europe/London:60000';
const V5_HASHED = randomBytes(16).toString('hex'); // bullmq 5's md5 of the repeat options

describeIf('bullmq legacy schedule check (integration, real Redis)', () => {
  let app: Redis;
  let admin: Redis | null = null; // only outside the restricted job: it creates and removes the read-only ACL user
  const tag = randomBytes(4).toString('hex');
  const legacyPrefix = `crewflow:it-legacy-${tag}:bull`;
  const cleanPrefix = `crewflow:it-clean-${tag}:bull`;
  const readOnlyUser = `crewtest-legacy-check-${tag}`;
  const readOnlyPassword = randomBytes(24).toString('hex');
  let readOnlyUrl: string | null = null;

  /** Every key under the test prefixes with its full DUMP, to prove the check changed nothing. */
  const snapshot = async () => {
    const keys = [...(await scanKeys(app, `${legacyPrefix}:*`)), ...(await scanKeys(app, `${cleanPrefix}:*`))].sort();
    return Promise.all(keys.map(async (k) => [k, (await app.dumpBuffer(k))?.toString('hex')] as const));
  };

  beforeAll(async () => {
    app = new Redis(REDIS_URL!, { maxRetriesPerRequest: 1 });
    // Legacy entries, written exactly as bullmq 5's addRepeatableJob-2.lua left them (ZADD on `repeat`, HMSET without `ic`).
    await app.zadd(`${legacyPrefix}:rab-email:repeat`, 1767225600000, OLD_CRON, 1767225660000, OLD_EVERY, 1767225720000, V5_HASHED);
    await app.hset(`${legacyPrefix}:rab-email:repeat:${V5_HASHED}`, { name: 'tick', every: '60000' });
    // A delayed job of the hashed entry: a `repeat:<id>:<millis>` key that is not a repeat set and must not be counted.
    await app.hset(`${legacyPrefix}:rab-email:repeat:${V5_HASHED}:1767225720000`, { name: 'tick', data: '{}' });
    // Real job schedulers, made by the installed bullmq (they always carry `ic`).
    for (const prefix of [legacyPrefix, cleanPrefix]) {
      const queue = new Queue('crewflow-scan-email', { connection: app, prefix });
      await queue.upsertJobScheduler('crewflow:crewflow-scan-email:email-dispatch', { every: 30_000 }, { name: 'email-dispatch', data: { v: 1 } });
      await queue.close();
    }
    if (!RESTRICTED_JOB) {
      admin = new Redis(testRedisAdminUrl(), { maxRetriesPerRequest: 1 });
      await admin.call('ACL', 'SETUSER', readOnlyUser, 'on', `>${readOnlyPassword}`, 'resetkeys', '%R~*', 'resetchannels', '-@all', '+scan', '+type', '+zscan', '+hexists');
      await admin.call('ACL', 'LOG', 'RESET');
      const url = new URL(REDIS_URL!);
      url.username = readOnlyUser;
      url.password = readOnlyPassword;
      readOnlyUrl = url.toString();
    }
  });

  afterAll(async () => {
    const keys = [...(await scanKeys(app, `${legacyPrefix}:*`)), ...(await scanKeys(app, `${cleanPrefix}:*`))];
    if (keys.length) await app.del(...keys);
    if (admin) {
      await admin.call('ACL', 'DELUSER', readOnlyUser);
      await admin.quit();
    }
    await app.quit();
  });

  const runAs = async (url: string, prefixes: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runLegacyScheduleCheck({
      env: { REDIS_URL: url, NODE_ENV: 'test' },
      connect: (u) => new Redis(u, { ...CHECK_REDIS_OPTIONS }),
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      prefixes,
    });
    return { code, out, err };
  };

  it('classifies the seeded entries: 2 old key shape + 1 without scheduler metadata, the real scheduler is OK', async () => {
    const report = await findLegacyRepeatables(app, [legacyPrefix]);
    expect(report.queues).toEqual([
      { prefix: legacyPrefix, queue: 'crewflow-scan-email', schedulers: 1, legacyKeyShape: 0, legacyNoSchedulerMetadata: 0 },
      { prefix: legacyPrefix, queue: 'rab-email', schedulers: 0, legacyKeyShape: 2, legacyNoSchedulerMetadata: 1 },
    ]);
  });

  it('FOUND (exit 2) with legacy entries, PASS (exit 0) without; the output carries counts and names only', async () => {
    const url = readOnlyUrl ?? REDIS_URL!;
    const found = await runAs(url, [legacyPrefix]);
    expect(found.err).toEqual([]);
    expect(found.code).toBe(CHECK_EXIT.found);
    expect(found.out.at(-1)).toMatch(new RegExp(`: FOUND 3 legacy repeatable-job entries that bullmq 6 refuses \\(${legacyPrefix} rab-email 3\\)`));
    const printed = found.out.join('\n');
    for (const secret of [OLD_CRON, OLD_EVERY, V5_HASHED, 'email-dispatch', readOnlyPassword, 'Europe/London']) expect(printed).not.toContain(secret);

    const clean = await runAs(url, [cleanPrefix]);
    expect(clean.err).toEqual([]);
    expect(clean.code).toBe(CHECK_EXIT.pass);
    expect(clean.out.at(-1)).toMatch(/: PASS - no legacy repeatable-job entries; 1 job scheduler\(s\), all bullmq 6 compatible/);
  });

  it('changes nothing: every key under the test prefixes is byte-identical after a run', async () => {
    const before = await snapshot();
    expect(before.length).toBeGreaterThanOrEqual(6);
    await runAs(readOnlyUrl ?? REDIS_URL!, [legacyPrefix, cleanPrefix]);
    expect(await snapshot()).toEqual(before);
  });

  (RESTRICTED_JOB ? it.skip : it)('runs as an ACL user with SCAN/TYPE/ZSCAN/HEXISTS only and read-only keys: no command is denied', async () => {
    // Control: the user really cannot write, or the passing run below would prove nothing.
    const probe = new Redis(readOnlyUrl!, { ...CHECK_REDIS_OPTIONS });
    probe.on('error', () => undefined);
    await probe.connect();
    await expect(probe.zadd(`${legacyPrefix}:rab-email:repeat`, 1, 'x')).rejects.toThrow(/NOPERM/);
    await expect(probe.hexists(`${legacyPrefix}:rab-email:repeat:${V5_HASHED}`, 'ic')).resolves.toBe(0); // reads are allowed
    probe.disconnect();
    await admin!.call('ACL', 'LOG', 'RESET');

    const res = await runAs(readOnlyUrl!, [legacyPrefix, cleanPrefix]);
    expect(res.err).toEqual([]);
    expect(res.code).toBe(CHECK_EXIT.found);
    const log = (await admin!.call('ACL', 'LOG')) as unknown[];
    const mine = log.filter((entry) => JSON.stringify(entry).includes(readOnlyUser));
    expect(mine).toEqual([]);
  });
});
