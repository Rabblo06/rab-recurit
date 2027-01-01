import type { DataSource } from 'typeorm';

import { apiIndicator, formatUptime } from './api.indicator';
import { DATABASE_INDICATOR_SQL, databaseIndicator } from './database.indicator';
import type { HealthRedisReader } from './health-redis-reader';
import { formatBytes, parseRedisMemoryInfo, readRedisInfoToken } from './parse-redis-info.util';
import { redisIndicator, redisMemoryAlert } from './redis.indicator';
import { schedulerIndicator } from './scheduler.indicator';
import { formatAge, heartbeatAgeSeconds, oldestWaitingAgeSeconds, workerIndicator } from './worker.indicator';
import { FAIR_TICKET_CAP } from '../../../worker-shared/fair-queue';

/**
 * Phase X Part 2, X2.4: the Health tab indicators (pure parts and status rules). The values against a real PostgreSQL and
 * Redis, the audit, the 403 and the "no Redis write" check are in `admin-health-indicators.integration.spec.ts`.
 */

/** An in-memory Redis with ONLY the read commands the indicators may use; any other property access throws. */
function fakeRedis(data: {
  strings?: Record<string, string>;
  lists?: Record<string, number>;
  /** The last element (index -1) of a list: the oldest waiting BullMQ job id. */
  listTails?: Record<string, string>;
  zsets?: Record<string, number>;
  /** Recruit §9: the first member (index 0, the next job BullMQ starts) of a `prioritized` set. */
  zsetHeads?: Record<string, string>;
  /** Recruit §9: every member of a sorted set in score order (the `fair:enq` index). */
  zsetMembers?: Record<string, string[]>;
  hashes?: Record<string, Record<string, string>>;
  info?: Record<string, string>;
}) {
  const calls: string[] = [];
  const reader = {
    info: async (section?: string) => {
      calls.push(`info ${section}`);
      return data.info?.[section ?? ''] ?? '';
    },
    get: async (key: string) => {
      calls.push(`get ${key}`);
      return data.strings?.[key] ?? null;
    },
    hgetall: async (key: string) => {
      calls.push(`hgetall ${key}`);
      return data.hashes?.[key] ?? {};
    },
    hget: async (key: string, field: string) => {
      calls.push(`hget ${key} ${field}`);
      return data.hashes?.[key]?.[field] ?? null;
    },
    lindex: async (key: string, index: number) => {
      calls.push(`lindex ${key} ${index}`);
      return index === -1 ? (data.listTails?.[key] ?? null) : null;
    },
    llen: async (key: string) => {
      calls.push(`llen ${key}`);
      return data.lists?.[key] ?? 0;
    },
    zcard: async (key: string) => {
      calls.push(`zcard ${key}`);
      return data.zsets?.[key] ?? 0;
    },
    zrange: async (key: string, start: number, stop: number) => {
      calls.push(`zrange ${key} ${start} ${stop}`);
      const members = data.zsetMembers?.[key];
      if (members) return members.slice(start, stop + 1);
      const head = data.zsetHeads?.[key];
      return start === 0 && head ? [head] : [];
    },
    zscore: async (key: string, member: string) => {
      calls.push(`zscore ${key} ${member}`);
      return data.zsetMembers?.[key]?.includes(member) || data.zsetHeads?.[key] === member ? '1' : null;
    },
  };
  const client = new Proxy(reader, {
    get(target, prop) {
      if (prop in target) return target[prop as keyof typeof target];
      if (prop === 'then') return undefined;
      throw new Error(`indicator used a non-read Redis member: ${String(prop)}`);
    },
  }) as unknown as HealthRedisReader;
  return { client, calls };
}

const INFO_MEMORY = '# Memory\r\nused_memory:1048576\r\nused_memory_human:1.00M\r\nused_memory_peak:2097152\r\nmaxmemory:67108864\r\nmaxmemory_human:64.00M\r\nmaxmemory_policy:noeviction\r\n';
const INFO_SERVER = '# Server\r\nredis_version:7.2.4\r\nredis_mode:standalone\r\nexecutable:/data/planted-path/redis-server\r\nconfig_file:/etc/planted.conf\r\n';

describe('parse-redis-info.util (Twenty parse-redis-memory-info.util.ts)', () => {
  it('reads used_memory and maxmemory as integers, line-anchored', () => {
    expect(parseRedisMemoryInfo(INFO_MEMORY)).toEqual({ usedMemoryBytes: 1_048_576, maxMemoryBytes: 67_108_864 });
  });
  it('undefined when either field is missing (never a guessed number)', () => {
    expect(parseRedisMemoryInfo('# Memory\r\nused_memory:1024\r\n')).toBeUndefined();
    expect(parseRedisMemoryInfo('maxmemory:0\r\n')).toBeUndefined();
  });
  it('does not confuse used_memory with used_memory_human / used_memory_peak', () => {
    expect(parseRedisMemoryInfo('used_memory_peak:99\r\nused_memory_human:1.00M\r\nused_memory:5\r\nmaxmemory:0\r\n')).toEqual({ usedMemoryBytes: 5, maxMemoryBytes: 0 });
  });
  it('a token field only matches a short allowlisted value (a path never passes)', () => {
    expect(readRedisInfoToken(INFO_SERVER, 'redis_version')).toBe('7.2.4');
    expect(readRedisInfoToken(INFO_SERVER, 'executable')).toBeUndefined();
  });
  it('formats bytes in binary units', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1_048_576)).toBe('1.0 MB');
    expect(formatBytes(67_108_864)).toBe('64.0 MB');
  });
});

describe('api indicator (Twenty app.health.ts)', () => {
  it('healthy; version, short commit, Node version and uptime; an unexpected version string is not echoed', () => {
    const card = apiIndicator({ version: '2.4.0', commit: 'abcdef1234567890abcdef', nodeVersion: 'v24.1.0', uptimeSeconds: 3_725 });
    expect(card).toMatchObject({ key: 'api', status: 'healthy', detail: 'Version 2.4.0 · Node v24.1.0 · up 1 h 2 min' });
    expect(card.facts).toContainEqual({ label: 'Commit', value: 'abcdef123456' });
    expect(apiIndicator({ version: '<script>', commit: null, nodeVersion: 'v24', uptimeSeconds: 1 }).detail).toContain('Version unknown');
    expect(formatUptime(90_000)).toBe('1 d 1 h');
  });
});

describe('database indicator (Twenty database.health.ts)', () => {
  it('connections vs max_connections from ONE read-only statistics SELECT', async () => {
    const query = jest.fn().mockResolvedValue([{ connections: 12, max_connections: '100', superuser_reserved_connections: 3, reserved_connections: '0', server_version_num: '160004' }]);
    const card = await databaseIndicator({ query, driver: {} } as unknown as DataSource);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(DATABASE_INDICATOR_SQL);
    expect(DATABASE_INDICATOR_SQL).toMatch(/^SELECT\b/);
    expect(DATABASE_INDICATOR_SQL).not.toMatch(/\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|GRANT|SET\s)/i);
    expect(card.status).toBe('healthy');
    // Utilisation against the slots an ordinary role can use: 100 − 3 superuser-reserved − 0 reserved = 97.
    expect(card.detail).toMatch(/^PostgreSQL 16 · \d+ ms · 12 of 97 usable connections \(12%\)$/);
    expect(card.facts).toEqual(
      expect.arrayContaining([
        { label: 'Connections', value: '12 of 97 usable (12%)' },
        { label: 'max_connections', value: '100' },
        { label: 'Reserved slots', value: '3 superuser · 0 reserved' },
      ]),
    );
  });
  it('PostgreSQL 16 reserved_connections are taken out of the usable slots too', async () => {
    const query = jest.fn().mockResolvedValue([{ connections: 45, max_connections: 100, superuser_reserved_connections: 3, reserved_connections: 7, server_version_num: 160004 }]);
    const card = await databaseIndicator({ query, driver: {} } as unknown as DataSource);
    expect(card.facts).toContainEqual({ label: 'Connections', value: '45 of 90 usable (50%)' });
  });
  it('an unexpected row throws (the probe wrapper turns it into a fixed "unavailable" card)', async () => {
    await expect(databaseIndicator({ query: jest.fn().mockResolvedValue([{}]), driver: {} } as unknown as DataSource)).rejects.toThrow();
  });
});

describe('redis indicator (Twenty redis.health.ts + parse-redis-memory-info)', () => {
  it('version and memory from INFO server + INFO memory only', async () => {
    const { client, calls } = fakeRedis({ info: { server: INFO_SERVER, memory: INFO_MEMORY } });
    const card = await redisIndicator(client, true);
    expect(calls.sort()).toEqual(['info memory', 'info persistence', 'info server', 'info stats']);
    expect(card.status).toBe('healthy');
    expect(card.detail).toMatch(/^Redis 7\.2\.4 · 1\.0 MB of 64\.0 MB \(2%\) · \d+ ms$/);
    expect(card.facts).toEqual(expect.arrayContaining([{ label: 'Eviction policy', value: 'noeviction' }, { label: 'Peak memory', value: '2.0 MB' }]));
    expect(JSON.stringify(card)).not.toMatch(/planted/);
  });
  it('INFO memory without used_memory/maxmemory: warning "memory not reported", version kept (Redis answered: never "Not reachable")', async () => {
    const { client } = fakeRedis({ info: { server: INFO_SERVER, memory: '# Memory\r\nused_memory_human:1.00M\r\n' } });
    const card = await redisIndicator(client, true);
    expect(card.status).toBe('warning');
    expect(card.detail).toMatch(/^Redis 7\.2\.4 · memory not reported · \d+ ms$/);
    expect(card.facts).toContainEqual({ label: 'Version', value: '7.2.4' });
  });
  it('no maxmemory limit is said in words; no password keeps the existing warning', async () => {
    const { client } = fakeRedis({ info: { server: INFO_SERVER, memory: 'used_memory:2048\r\nmaxmemory:0\r\n' } });
    const card = await redisIndicator(client, false);
    expect(card.status).toBe('warning');
    expect(card.detail).toContain('2.0 KB · no maxmemory limit');
    expect(card.detail).toContain('no password set');
  });
  it('Step 6: evicted keys, rejected connections, an evicting policy and a failed AOF write each warn, by number only', async () => {
    const stats = '# Stats\r\nevicted_keys:12\r\nrejected_connections:3\r\ntotal_error_replies:5\r\n';
    const persistence = '# Persistence\r\naof_enabled:1\r\naof_last_write_status:err\r\n';
    const memory = INFO_MEMORY.replace('maxmemory_policy:noeviction', 'maxmemory_policy:allkeys-lru');
    const card = await redisIndicator(fakeRedis({ info: { server: INFO_SERVER, memory, stats, persistence } }).client, true);
    expect(card.status).toBe('warning');
    expect(card.detail).toContain('12 evicted keys · 3 rejected connections · eviction policy allkeys-lru · AOF write failing');
    expect(card.facts).toEqual(
      expect.arrayContaining([
        { label: 'Evicted keys', value: '12' },
        { label: 'Rejected connections', value: '3' },
        { label: 'Command errors', value: '5' },
        { label: 'AOF', value: 'on · last write err' },
      ]),
    );
  });
  it('Step 6: zero evictions, zero rejections, noeviction and AOF ok stay healthy', async () => {
    const stats = '# Stats\r\nevicted_keys:0\r\nrejected_connections:0\r\ntotal_error_replies:0\r\n';
    const persistence = '# Persistence\r\naof_enabled:1\r\naof_last_write_status:ok\r\n';
    const card = await redisIndicator(fakeRedis({ info: { server: INFO_SERVER, memory: INFO_MEMORY, stats, persistence } }).client, true);
    expect(card.status).toBe('healthy');
    expect(card.facts).toContainEqual({ label: 'AOF', value: 'on · last write ok' });
  });
  it('Step 6: a separate queue Redis (REDIS_QUEUE_URL) adds its own facts; unreachable makes the card degraded', async () => {
    const cache = fakeRedis({ info: { server: INFO_SERVER, memory: INFO_MEMORY } });
    const queue = fakeRedis({ info: { server: INFO_SERVER, memory: INFO_MEMORY, stats: 'evicted_keys:4\r\n' } });
    const card = await redisIndicator(cache.client, true, { client: queue.client, passwordSet: true });
    expect(card.status).toBe('warning');
    expect(card.detail).toContain('queue Redis: 4 evicted keys');
    expect(card.facts).toEqual(expect.arrayContaining([{ label: 'Queue Redis version', value: '7.2.4' }, { label: 'Queue Redis evicted keys', value: '4' }]));
    expect(queue.calls.sort()).toEqual(['info memory', 'info persistence', 'info server', 'info stats']);

    const dead = { info: async () => Promise.reject(new Error('connect ECONNREFUSED')) } as unknown as HealthRedisReader;
    const down = await redisIndicator(fakeRedis({ info: { server: INFO_SERVER, memory: INFO_MEMORY } }).client, true, { client: dead, passwordSet: true });
    expect(down.status).toBe('degraded');
    expect(down.facts).toContainEqual({ label: 'Queue Redis', value: 'Not reachable' });
    expect(JSON.stringify(down)).not.toContain('ECONNREFUSED');
  });

  // Owner decision 5e: alerts at 70 % and 90 % of maxmemory (Redis refuses writes at 100 % with noeviction).
  const MAX = 512 * 1024 * 1024;
  const memoryAt = (ratio: number) => `# Memory\r\nused_memory:${Math.ceil(MAX * ratio)}\r\nmaxmemory:${MAX}\r\nmaxmemory_policy:noeviction\r\n`;
  it.each([
    [0.5, 'healthy', null],
    [0.69, 'healthy', null],
    [0.7, 'warning', /memory at 70% of maxmemory \(alert at 70%\)/],
    [0.85, 'warning', /memory at 85% of maxmemory/],
    [0.9, 'degraded', /memory at 90% of maxmemory \(critical at 90%: Redis refuses writes at 100%\)/],
    [1.01, 'degraded', /memory at 101% of maxmemory/],
  ])('memory at %p of maxmemory → %s', async (ratio, status, text) => {
    const card = await redisIndicator(fakeRedis({ info: { server: INFO_SERVER, memory: memoryAt(ratio as number) } }).client, true);
    expect(card.status).toBe(status);
    if (text) expect(card.detail).toMatch(text as RegExp);
    else expect(card.detail).not.toMatch(/of maxmemory \(/);
  });

  it('memory alert: none without a maxmemory limit; the queue Redis is alerted on too', async () => {
    expect(redisMemoryAlert({ usedMemoryBytes: 10, maxMemoryBytes: 0 })).toBeNull();
    expect(redisMemoryAlert({ usedMemoryBytes: undefined, maxMemoryBytes: MAX })).toBeNull();
    const card = await redisIndicator(fakeRedis({ info: { server: INFO_SERVER, memory: memoryAt(0.1) } }).client, true, {
      client: fakeRedis({ info: { server: INFO_SERVER, memory: memoryAt(0.95) } }).client,
      passwordSet: true,
    });
    expect(card.status).toBe('degraded');
    expect(card.detail).toMatch(/queue Redis memory at 95% of maxmemory/);
  });
});

describe('worker indicator (Twenty worker.health.ts)', () => {
  const queues = [
    { name: 'rab-email', prefix: 'bull' },
    { name: 'crewflow-scan-offers', prefix: 'crewflow:test:bull' },
  ];
  const data = {
    strings: { 'rab:worker:heartbeat': String(1_000_000 - 4_000) },
    lists: { 'bull:rab-email:wait': 3, 'bull:rab-email:paused': 1, 'bull:rab-email:active': 2, 'crewflow:test:bull:crewflow-scan-offers:wait': 1 },
    zsets: { 'bull:rab-email:prioritized': 1, 'bull:rab-email:delayed': 4, 'bull:rab-email:failed': 7, 'crewflow:test:bull:crewflow-scan-offers:failed': 2 },
  };
  it('heartbeat + per-queue failed / waiting (wait + paused, as BullMQ) / prioritized / active / delayed, read with LLEN/ZCARD/GET only', async () => {
    const { client, calls } = fakeRedis(data);
    const card = await workerIndicator(client, { heartbeatKey: 'rab:worker:heartbeat', heartbeatTtlSeconds: 30, queues, nowMs: () => 1_000_000 });
    expect(card).toMatchObject({ key: 'worker', status: 'healthy', detail: 'Heartbeat 4 s ago · 9 failed · 6 waiting across 2 queues' });
    expect(card.facts).toEqual([
      { label: 'Heartbeat', value: '4 s ago' },
      { label: 'Oldest waiting job', value: 'None waiting' },
      { label: 'rab-email', value: '7 failed · 4 waiting · 1 prioritized · 2 active · 4 delayed' },
      { label: 'crewflow-scan-offers', value: '2 failed · 1 waiting · 0 prioritized · 0 active · 0 delayed' },
    ]);
    // No job hash is read when no list tail or prioritized head exists (the fake returns null / [] for every read here).
    expect(new Set(calls.map((c) => c.split(' ')[0]))).toEqual(new Set(['get', 'llen', 'lindex', 'zcard', 'zrange']));
  });
  it('stale heartbeat = degraded, missing heartbeat = unavailable (existing rule); counts never change the status', async () => {
    const stale = await workerIndicator(fakeRedis(data).client, { heartbeatKey: 'rab:worker:heartbeat', heartbeatTtlSeconds: 3, queues, nowMs: () => 1_000_000 });
    expect(stale.status).toBe('degraded');
    const none = await workerIndicator(fakeRedis({}).client, { heartbeatKey: 'rab:worker:heartbeat', heartbeatTtlSeconds: 30, queues, nowMs: () => 1_000_000 });
    expect(none).toMatchObject({ status: 'unavailable', detail: 'No worker heartbeat seen. · 0 failed · 0 waiting across 2 queues' });
    expect(heartbeatAgeSeconds('not-a-number', 1)).toBeNull();
  });
  it('Step 6: oldest waiting job age from LINDEX wait -1 (paused -1 when paused) and the job hash timestamp, read-only', async () => {
    const withOldest = {
      ...data,
      listTails: { 'bull:rab-email:wait': '41', 'crewflow:test:bull:crewflow-scan-offers:paused': '7' },
      hashes: { 'bull:rab-email:41': { timestamp: String(1_000_000 - 90_000) }, 'crewflow:test:bull:crewflow-scan-offers:7': { timestamp: String(1_000_000 - 600_000) } },
    };
    const { client, calls } = fakeRedis(withOldest);
    const card = await workerIndicator(client, { heartbeatKey: 'rab:worker:heartbeat', heartbeatTtlSeconds: 30, queues, nowMs: () => 1_000_000 });
    expect(card.status).toBe('healthy');
    expect(card.detail).toBe('Heartbeat 4 s ago · 9 failed · 6 waiting across 2 queues · oldest waiting 10 min');
    expect(card.facts).toContainEqual({ label: 'Oldest waiting job', value: '10 min' });
    expect(card.facts).toContainEqual({ label: 'rab-email', value: '7 failed · 4 waiting · 1 prioritized · 2 active · 4 delayed · oldest waiting 90 s' });
    expect(new Set(calls.map((c) => c.split(' ')[0]))).toEqual(new Set(['get', 'llen', 'lindex', 'hget', 'zcard', 'zrange']));
    expect(calls).toContain('hget bull:rab-email:41 timestamp');
  });
  it('Recruit §9: a fair queue (jobs wait in `prioritized`, `wait` empty) reports the age of the next prioritized job, read-only', async () => {
    const { client, calls } = fakeRedis({
      zsetHeads: { 'bull:rab-email:prioritized': 'email-outbox.a.attempt.0' },
      hashes: { 'bull:rab-email:email-outbox.a.attempt.0': { timestamp: String(1_000_000 - 120_000) } },
    });
    expect(await oldestWaitingAgeSeconds(client, queues[0]!, 1_000_000)).toBe(120);
    expect(calls).toEqual([
      'lindex bull:rab-email:wait -1',
      'lindex bull:rab-email:paused -1',
      'zrange bull:rab-email:prioritized 0 0',
      'hget bull:rab-email:email-outbox.a.attempt.0 timestamp',
      'zrange bull:rab-email:fair:enq 0 9',
    ]);
  });
  it('Recruit §9 (review L4): the REALLY oldest job, not the next to run: the first `fair:enq` entry still prioritized', async () => {
    const { client, calls } = fakeRedis({
      // B's new job runs next (lowest ticket); A's job has waited longest; `gone` already started (skipped).
      zsetHeads: { 'bull:rab-email:prioritized': 'b-new' },
      zsetMembers: { 'bull:rab-email:fair:enq': ['gone', 'a-old', 'b-new'], 'bull:rab-email:prioritized': ['b-new', 'a-old'] },
      hashes: { 'bull:rab-email:b-new': { timestamp: String(1_000_000 - 5_000) }, 'bull:rab-email:a-old': { timestamp: String(1_000_000 - 500_000) } },
    });
    expect(await oldestWaitingAgeSeconds(client, queues[0]!, 1_000_000)).toBe(500);
    expect(calls).toEqual(expect.arrayContaining(['zscore bull:rab-email:prioritized gone', 'zscore bull:rab-email:prioritized a-old', 'hget bull:rab-email:a-old timestamp']));
    expect(calls.filter((c) => c.startsWith('zscore'))).toHaveLength(2);
    // A queue that is not fair never reads the index.
    const scan = fakeRedis({ zsetHeads: { 'crewflow:test:bull:crewflow-scan-offers:prioritized': 'x' } });
    await oldestWaitingAgeSeconds(scan.client, queues[1]!, 1_000_000);
    expect(scan.calls.some((c) => c.includes('fair:enq'))).toBe(false);
  });
  it('Recruit §9 (review L4/L5): the headline counts prioritized jobs; a fair queue shows its ticket use and the cap', async () => {
    const backlog = { strings: { 'rab:worker:heartbeat': String(1_000_000 - 4_000), 'bull:rab-email:fair:top': '9999' }, zsets: { 'bull:rab-email:prioritized': 10_000 } };
    const card = await workerIndicator(fakeRedis(backlog).client, { heartbeatKey: 'rab:worker:heartbeat', heartbeatTtlSeconds: 30, queues, nowMs: () => 1_000_000 });
    expect(card.detail).toBe('Heartbeat 4 s ago · 0 failed · 10000 waiting across 2 queues');
    expect(card.facts).toContainEqual({ label: 'rab-email fair tickets', value: `9,999 of ${FAIR_TICKET_CAP.toLocaleString('en-GB')} used` });
    expect(card.facts!.some((f) => f.label === 'crewflow-scan-offers fair tickets')).toBe(false);
    const capped = { ...backlog, strings: { ...backlog.strings, 'bull:rab-email:fair:top': String(FAIR_TICKET_CAP) } };
    const at = await workerIndicator(fakeRedis(capped).client, { heartbeatKey: 'rab:worker:heartbeat', heartbeatTtlSeconds: 30, queues, nowMs: () => 1_000_000 });
    expect(at.status).toBe('healthy'); // counts never change the status
    expect(at.detail).toContain('fair queue ticket cap reached (rab-email): FIFO until idle');
    expect(at.facts).toContainEqual({ label: 'rab-email fair tickets', value: expect.stringContaining('(cap reached: FIFO until the queue is idle)') });
  });
  it('Recruit §9: with jobs in both `wait` and `prioritized`, the older of the two is reported', async () => {
    const both = {
      listTails: { 'bull:rab-email:wait': '1' },
      zsetHeads: { 'bull:rab-email:prioritized': '2' },
      hashes: { 'bull:rab-email:1': { timestamp: String(1_000_000 - 30_000) }, 'bull:rab-email:2': { timestamp: String(1_000_000 - 300_000) } },
    };
    expect(await oldestWaitingAgeSeconds(fakeRedis(both).client, queues[0]!, 1_000_000)).toBe(300);
    const waitOlder = { ...both, hashes: { 'bull:rab-email:1': { timestamp: String(1_000_000 - 400_000) }, 'bull:rab-email:2': { timestamp: String(1_000_000 - 300_000) } } };
    expect(await oldestWaitingAgeSeconds(fakeRedis(waitOlder).client, queues[0]!, 1_000_000)).toBe(400);
  });
  it('Step 6: a job with no usable timestamp (or taken between the two reads) is not reported', async () => {
    const { client } = fakeRedis({ listTails: { 'bull:rab-email:wait': '9' }, hashes: { 'bull:rab-email:9': { timestamp: 'x' } } });
    expect(await oldestWaitingAgeSeconds(client, queues[0]!, 1_000_000)).toBeNull();
    expect(await oldestWaitingAgeSeconds(fakeRedis({}).client, queues[0]!, 1_000_000)).toBeNull();
    expect(formatAge(59)).toBe('59 s');
    expect(formatAge(600)).toBe('10 min');
    expect(formatAge(10_800)).toBe('3 h');
  });
  it('Step 6: with a separate queue Redis, the heartbeat is read from REDIS_URL and every queue key from the queue Redis', async () => {
    const cache = fakeRedis({ strings: data.strings });
    const queue = fakeRedis({ lists: data.lists, zsets: data.zsets });
    const card = await workerIndicator(cache.client, { heartbeatKey: 'rab:worker:heartbeat', heartbeatTtlSeconds: 30, queues, nowMs: () => 1_000_000, queueClient: queue.client });
    expect(card).toMatchObject({ status: 'healthy', detail: 'Heartbeat 4 s ago · 9 failed · 6 waiting across 2 queues' });
    expect(cache.calls).toEqual(['get rab:worker:heartbeat']);
    expect(queue.calls.every((c) => !c.includes('rab:worker'))).toBe(true);
    expect(queue.calls.length).toBeGreaterThan(0);
  });
});

describe('scheduler indicator (BullMQ getJobSchedulersCount = ZCARD <prefix>:<queue>:repeat)', () => {
  const scanQueues = ['crewflow-scan-a', 'crewflow-scan-b'];
  const base = { statusKey: 'rab:worker:scheduler', fallbackPrefix: 'crewflow:test:bull', scanQueues, nowMs: () => 1_000_000 };
  const zsets = { 'crewflow:prod:bull:crewflow-scan-a:repeat': 3, 'crewflow:prod:bull:crewflow-scan-b:repeat': 2 };

  it('Step 6: with a separate queue Redis, the report is read from REDIS_URL and the :repeat sets from the queue Redis', async () => {
    const cache = fakeRedis({ hashes: { 'rab:worker:scheduler': { mode: 'bullmq', prefix: 'crewflow:prod:bull', schedulers: '5', missing: '0', reconciledAt: String(1_000_000 - 20_000) } } });
    const queue = fakeRedis({ zsets });
    const card = await schedulerIndicator(cache.client, { ...base, configuredMode: 'bullmq', queueClient: queue.client });
    expect(card).toMatchObject({ status: 'healthy', detail: '5 BullMQ schedulers · last report 20 s ago' });
    expect(cache.calls).toEqual(['hgetall rab:worker:scheduler']);
    expect(queue.calls).toEqual(['zcard crewflow:prod:bull:crewflow-scan-a:repeat', 'zcard crewflow:prod:bull:crewflow-scan-b:repeat']);
  });
  it('interval mode with no bullmq report: healthy, count shown', async () => {
    const { client, calls } = fakeRedis({});
    const card = await schedulerIndicator(client, { ...base, configuredMode: 'interval' });
    expect(card).toMatchObject({ key: 'scheduler', status: 'healthy', detail: 'Interval mode: scans run on Worker timers · 0 BullMQ schedulers in Redis' });
    expect(calls).toEqual(['hgetall rab:worker:scheduler', 'zcard crewflow:test:bull:crewflow-scan-a:repeat', 'zcard crewflow:test:bull:crewflow-scan-b:repeat']);
  });
  it('bullmq: counts under the reported prefix and matches the last report → healthy', async () => {
    const { client } = fakeRedis({ zsets, hashes: { 'rab:worker:scheduler': { mode: 'bullmq', prefix: 'crewflow:prod:bull', schedulers: '5', missing: '0', reconciledAt: String(1_000_000 - 20_000), registration: 'api' } } });
    const card = await schedulerIndicator(client, { ...base, configuredMode: 'bullmq' });
    expect(card).toMatchObject({ status: 'healthy', detail: '5 BullMQ schedulers · last report 20 s ago' });
    expect(card.facts).toEqual(expect.arrayContaining([{ label: 'crewflow-scan-a', value: '3 schedulers' }, { label: 'Expected (last report)', value: '5' }, { label: 'Last report', value: '20 s ago · registered by the API' }]));
  });
  it('bullmq: fewer schedulers than reported, or a reported missing one → degraded', async () => {
    const fewer = await schedulerIndicator(fakeRedis({ zsets, hashes: { 'rab:worker:scheduler': { mode: 'bullmq', prefix: 'crewflow:prod:bull', schedulers: '7', missing: '0' } } }).client, { ...base, configuredMode: 'bullmq' });
    expect(fewer).toMatchObject({ status: 'degraded', detail: '5 of 7 BullMQ schedulers in Redis: some scans are not being triggered.' });
    const missing = await schedulerIndicator(fakeRedis({ zsets, hashes: { 'rab:worker:scheduler': { mode: 'bullmq', prefix: 'crewflow:prod:bull', schedulers: '5', missing: '1' } } }).client, { ...base, configuredMode: 'bullmq' });
    expect(missing.status).toBe('degraded');
  });
  it('bullmq: zero schedulers in Redis → degraded (Redis lost its schedules); no recent report but schedulers present → warning', async () => {
    const lost = await schedulerIndicator(fakeRedis({}).client, { ...base, configuredMode: 'bullmq' });
    expect(lost).toMatchObject({ status: 'degraded', detail: 'No BullMQ schedulers in Redis: scans are not being triggered.' });
    const unreported = await schedulerIndicator(fakeRedis({ zsets: { 'crewflow:test:bull:crewflow-scan-a:repeat': 2 } }).client, { ...base, configuredMode: 'bullmq' });
    expect(unreported).toMatchObject({ status: 'warning', detail: '2 BullMQ schedulers in Redis · no recent reconcile report from a Worker' });
  });
  it('a malformed report prefix is ignored (falls back to the API prefix, never builds a key from it)', async () => {
    const { client, calls } = fakeRedis({ hashes: { 'rab:worker:scheduler': { mode: 'bullmq', prefix: 'bad prefix*', schedulers: '5' } } });
    await schedulerIndicator(client, { ...base, configuredMode: 'interval' });
    expect(calls.some((c) => c.includes('bad prefix'))).toBe(false);
  });
});
