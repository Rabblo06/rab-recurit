import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  BOOT_RETRY_MAX_MS,
  BootRefusal,
  classifyBootFailure,
  createRefusalHold,
  describeBootFailure,
  GatedWorker,
  OWNER_LOGIN_RETRY_MS,
  probeRedisOnce,
  RedisProbeClient,
  retryTransientBootStep,
  startGatedWorkers,
} from './boot-supervisor';

/**
 * Idle-quiet D: the Worker waits for PostgreSQL and Redis in-process (1 s doubling to 60 s) instead of exiting, and a refusal
 * holds (one line, everything closed, up and idle) instead of exiting into a restart loop.
 */

const named = (name: string, message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { name }, extra);
const pgError = (code: string, message = 'x') => Object.assign(new Error(message), { code });
const SECOND = 1_000;

class ExitCalled extends Error {
  constructor(readonly code: number) {
    super(`exit(${code})`);
  }
}

/** A fake sleep that records each delay and a log that records each line. */
function retryHarness() {
  const delays: number[] = [];
  const lines: string[] = [];
  return { deps: { sleep: async (ms: number) => void delays.push(ms), log: (l: string) => void lines.push(l) }, delays, lines };
}

describe('classifyBootFailure', () => {
  it.each([
    ['a refused TCP connection', pgError('ECONNREFUSED')],
    ['a reset connection', pgError('ECONNRESET')],
    ['a DNS failure while the peer starts', pgError('EAI_AGAIN')],
    ['57P03 cannot_connect_now (starting up)', pgError('57P03')],
    ['57P01 admin shutdown', pgError('57P01')],
    ['53300 too many connections', pgError('53300')],
    ['08006 connection failure', pgError('08006')],
    ['pg: Connection terminated unexpectedly', new Error('Connection terminated unexpectedly')],
    ['pg: timeout expired', new Error('timeout expired')],
    ['Neon proxy: data transfer quota (402)', pgError('XX000', 'Your project has exceeded the data transfer quota. Upgrade your plan to increase limits.')],
    ['Neon proxy: compute time quota', pgError('XX000', 'Your account or project has exceeded the compute time quota. Upgrade your plan to increase limits.')],
    ['Neon proxy: compute node not reachable', pgError('XX000', "Couldn't connect to compute node")],
    ['the identity probe could not connect', named('RuntimeDbError', 'Cannot reach the primary database (driver code ECONNREFUSED). Refusing to start.', { driverCode: 'ECONNREFUSED' })],
    ['the identity probe met a Neon proxy refusal (XX000, message hidden)', named('RuntimeDbError', 'Cannot reach ... (driver code XX000)', { driverCode: 'XX000' })],
    ['the session probe could not connect', named('PgSessionProbeError', 'cannot open the two ... (driver code 57P03)', { driverCode: '57P03' })],
    ['the boot gates found the database unreachable', named('DatabaseBootGateError', 'stayed unreachable', { gate: 'connect', driverCode: 'ECONNREFUSED' })],
    ['the boot gates found it unreachable without a code (Connection terminated)', named('DatabaseBootGateError', 'stayed unreachable', { gate: 'connect', driverCode: 'no-code' })],
    ['TypeORM QueryFailedError over a dropped connection', named('QueryFailedError', 'query failed', { driverError: pgError('57P01') })],
    ['happy-eyeballs AggregateError', Object.assign(new AggregateError([pgError('ECONNREFUSED'), pgError('ECONNREFUSED')], 'all failed'))],
    ['ioredis: Connection is closed.', new Error('Connection is closed.')],
    ["ioredis: Stream isn't writeable", new Error("Stream isn't writeable and enableOfflineQueue options is false")],
    ['ioredis: Command timed out', new Error('Command timed out')],
    ['Redis loading its data set', new Error('LOADING Redis is loading the dataset in memory')],
    ['ioredis MaxRetriesPerRequestError', named('MaxRetriesPerRequestError', 'Reached the max retries per request limit')],
    ['migrations still pending (the API has not finished migrating)', named('SchemaPendingTimeoutError', '[worker-schema-wait] refused: migrations are still pending')],
  ])('transient: %s', (_label, error) => {
    expect(classifyBootFailure(error)).toBe('transient');
  });

  it.each([
    ['a deployment-identity mismatch', named('RuntimeDbError', 'runtime identity mismatch between A and B. Refusing to start.')],
    ['a deployment-identity marker refusal (wrapped)', named('RuntimeDbError', 'The deployment identity marker ... Refusing to start.')],
    ['a forbidden variable in the environment', named('RuntimeDbError', 'DATABASE_URL_UNPOOLED is present in the worker process\'s environment. Refusing to start.')],
    ['a wrong password after the owner-password wait (28P01)', named('RuntimeDbError', 'Cannot reach (driver code 28P01)', { driverCode: '28P01' })],
    ['a missing database (3D000)', named('RuntimeDbError', 'Cannot reach (driver code 3D000)', { driverCode: '3D000' })],
    ['a TLS verification failure', named('RuntimeDbError', 'Cannot reach (driver code SELF_SIGNED_CERT_IN_CHAIN)', { driverCode: 'SELF_SIGNED_CERT_IN_CHAIN' })],
    ['posture drift at boot', named('DatabaseBootGateError', 'semantic posture differs', { gate: 'semantic-posture' })],
    ['a FORCE RLS gate refusal', named('DatabaseBootGateError', 'FORCE RLS off', { gate: 'force-rls' })],
    ['a connect-gate configuration refusal (no driver code)', named('DatabaseBootGateError', 'endpoint is not configured', { gate: 'connect' })],
    ['a DeploymentIdentityError whose text mentions a dropped connection', named('DeploymentIdentityError', 'Connection terminated while binding: mismatch')],
    ['a schema refusal', named('SchemaCompatibilityError', 'ledger ahead', { findings: ['ahead'] })],
    ['a session probe finding (not session-stable)', named('PgSessionProbeError', 'is not session-stable (two connections share one backend). Refusing to start.')],
    ['a runtime-isolation refusal', named('RuntimeIsolationError', 'read-only root missing')],
    ['a Redis preflight refusal', named('RedisPreflightError', 'maxmemory-policy allkeys-lru')],
    ['Redis authentication', new Error('NOAUTH Authentication required.')],
    ['Redis wrong password', new Error('WRONGPASS invalid username-password pair')],
    ['the runtime role check', new Error('Refusing to start: runtime role "x" has BYPASSRLS/SUPERUSER — row-level security would not apply.')],
    ['a runtime search_path pin refusal (H144 (a))', named('RuntimeSearchPathPinError', 'Worker runtime pool: the session search_path is "public", not "pg_catalog,pg_temp".')],
    ['a programming error', new TypeError("Cannot read properties of undefined (reading 'x')")],
    ['an already-logged refusal', new BootRefusal(new Error('x'))],
    ['nothing at all', undefined],
  ])('refusal: %s', (_label, error) => {
    expect(classifyBootFailure(error)).toBe('refusal');
  });

  it('logs a code or class, never the driver message (which can name a host and port)', () => {
    const error = Object.assign(new Error('connect ECONNREFUSED 10.1.2.3:5432'), { code: 'ECONNREFUSED' });
    expect(describeBootFailure(error)).toBe('code ECONNREFUSED');
    expect(describeBootFailure(named('RuntimeDbError', 'Cannot reach db.internal', { driverCode: '57P03' }))).toBe('RuntimeDbError code 57P03');
    expect(describeBootFailure(new Error('Connection is closed. host=redis.internal'))).toBe('unknown error');
  });
});

describe('retryTransientBootStep', () => {
  it('database down, then up: retried in-process without exiting, backoff 1 s doubling to 60 s, one line per attempt', async () => {
    const h = retryHarness();
    let calls = 0;
    const value = await retryTransientBootStep(
      'database identity',
      async () => {
        calls += 1;
        if (calls <= 9) throw pgError('ECONNREFUSED', 'connect ECONNREFUSED 10.0.0.5:5432');
        return 'identity ok';
      },
      h.deps,
    );
    expect(value).toBe('identity ok');
    expect(calls).toBe(10);
    expect(h.delays).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60].map((s) => s * SECOND));
    expect(Math.max(...h.delays)).toBe(BOOT_RETRY_MAX_MS);
    expect(h.lines).toHaveLength(9);
    expect(h.lines[0]).toBe(
      '[worker-boot] database identity: not reachable (code ECONNREFUSED), attempt 1; retrying in 1 s. The Worker stays up and unhealthy and runs no job until this step succeeds.',
    );
    expect(h.lines[8]).toContain('attempt 9; retrying in 60 s');
    for (const line of h.lines) expect(line).not.toMatch(/10\.0\.0\.5|5432/);
  });

  it('a Neon quota outage (402) is waited out at the 60 s cap, not restarted every minute', async () => {
    const h = retryHarness();
    let calls = 0;
    await retryTransientBootStep(
      'database identity',
      async () => {
        calls += 1;
        if (calls <= 20) throw named('RuntimeDbError', 'Cannot reach (driver code XX000)', { driverCode: 'XX000' });
      },
      h.deps,
    );
    expect(h.delays.slice(-10)).toEqual(Array(10).fill(BOOT_RETRY_MAX_MS));
    expect(h.lines).toHaveLength(20);
  });

  it('Redis down, then up: the probe is retried with the same backoff; every probe client is closed', async () => {
    const h = retryHarness();
    const clients: Array<{ listeners: number; disconnected: boolean }> = [];
    let connects = 0;
    const createClient = (): RedisProbeClient => {
      const state = { listeners: 0, disconnected: false };
      clients.push(state);
      return {
        on: () => void (state.listeners += 1),
        connect: async () => {
          connects += 1;
          if (connects <= 4) throw pgError('ECONNREFUSED', 'connect ECONNREFUSED rab-redis:6379');
        },
        ping: async () => 'PONG',
        disconnect: () => void (state.disconnected = true),
      };
    };
    await retryTransientBootStep('redis', () => probeRedisOnce(createClient), h.deps);
    expect(connects).toBe(5);
    expect(h.delays).toEqual([1, 2, 4, 8].map((s) => s * SECOND));
    expect(h.lines).toHaveLength(4);
    expect(h.lines[0]).toContain('[worker-boot] redis: not reachable (code ECONNREFUSED), attempt 1; retrying in 1 s');
    expect(clients.every((c) => c.listeners === 1 && c.disconnected)).toBe(true);
  });

  it('Redis answering NOAUTH is a refusal: no retry, no sleep, no line', async () => {
    const h = retryHarness();
    const createClient = (): RedisProbeClient => ({
      on: () => undefined,
      connect: async () => undefined,
      ping: async () => {
        throw new Error('NOAUTH Authentication required.');
      },
      disconnect: () => undefined,
    });
    await expect(retryTransientBootStep('redis', () => probeRedisOnce(createClient), h.deps)).rejects.toThrow(/NOAUTH/);
    expect(h.delays).toEqual([]);
    expect(h.lines).toEqual([]);
  });

  it('a refusal (identity mismatch) is rethrown at once, unchanged: no retry, no sleep, no line', async () => {
    const h = retryHarness();
    const mismatch = named('RuntimeDbError', 'runtime identity mismatch between A and B. Refusing to start.');
    let calls = 0;
    await expect(
      retryTransientBootStep(
        'database identity',
        async () => {
          calls += 1;
          throw mismatch;
        },
        h.deps,
      ),
    ).rejects.toBe(mismatch);
    expect(calls).toBe(1);
    expect(h.delays).toEqual([]);
    expect(h.lines).toEqual([]);
  });

  it('the identity step waits out a 28P01 every 5 min (not every minute), naming it a refused login, not "not reachable"', async () => {
    const h = retryHarness();
    const stale = () => named('RuntimeDbError', 'Cannot reach (driver code 28P01)', { driverCode: '28P01' });
    const slow = { when: (e: unknown) => (e as { driverCode?: unknown }).driverCode === '28P01', reason: 'crewflow_owner login refused', delayMs: OWNER_LOGIN_RETRY_MS };
    let calls = 0;
    await retryTransientBootStep(
      'database identity',
      async () => {
        calls += 1;
        if (calls <= 3) throw stale();
      },
      { ...h.deps, slow },
    );
    expect(calls).toBe(4);
    expect(h.delays).toEqual([300, 300, 300].map((x) => x * SECOND));
    expect(h.lines).toHaveLength(3);
    expect(h.lines[0]).toContain('[worker-boot] database identity: crewflow_owner login refused (RuntimeDbError code 28P01), attempt 1; retrying in 300 s');
    expect(h.lines[0]).not.toContain('not reachable');
    // Without the step's own wait a 28P01 is final (any other step), and an identity mismatch is final either way.
    await expect(retryTransientBootStep('other step', async () => Promise.reject(stale()), h.deps)).rejects.toMatchObject({ driverCode: '28P01' });
    const mismatch = named('RuntimeDbError', 'runtime identity mismatch between A and B. Refusing to start.');
    await expect(retryTransientBootStep('database identity', async () => Promise.reject(mismatch), { ...h.deps, slow })).rejects.toBe(mismatch);
  });

  it('a refusal elsewhere during a retry (held) stops the step at once: no further attempt, no further line', async () => {
    const h = retryHarness();
    let held = false;
    let calls = 0;
    const result = retryTransientBootStep(
      'bullmq scheduler',
      async () => {
        calls += 1;
        if (calls === 2) held = true; // e.g. posture drift found while this step was waiting
        throw pgError('ECONNREFUSED');
      },
      { ...h.deps, stopped: () => held },
    );
    await expect(result).rejects.toBeInstanceOf(BootRefusal);
    expect(calls).toBe(2);
    expect(h.lines).toHaveLength(1);
  });

  it('no full boot or posture re-run per retry: only the failing step runs again', async () => {
    const h = retryHarness();
    const ran = { identity: 0, schema: 0, gates: 0, probe: 0, redis: 0 };
    let redisDownFor = 3;
    // The order main.ts runs them in, each through its own step.
    await retryTransientBootStep('database identity', async () => void (ran.identity += 1), h.deps);
    await retryTransientBootStep('schema wait', async () => void (ran.schema += 1), h.deps);
    await retryTransientBootStep('database boot gates', async () => void (ran.gates += 1), h.deps); // posture is read here
    await retryTransientBootStep('session-lock probe', async () => void (ran.probe += 1), h.deps);
    await retryTransientBootStep(
      'redis',
      async () => {
        ran.redis += 1;
        if (redisDownFor-- > 0) throw new Error('Connection is closed.');
      },
      h.deps,
    );
    expect(ran).toEqual({ identity: 1, schema: 1, gates: 1, probe: 1, redis: 4 });
    expect(h.lines).toHaveLength(3);
    expect(h.lines.every((l) => l.startsWith('[worker-boot] redis:'))).toBe(true);
  });
});

describe('createRefusalHold', () => {
  function holdHarness(options: { releaseTimeoutMs?: number; env?: Record<string, string | undefined> } = {}) {
    const lines: string[] = [];
    const exits: number[] = [];
    let keptAlive = 0;
    const hold = createRefusalHold({
      log: (l) => void lines.push(l),
      exit: (code: number): never => {
        exits.push(code);
        throw new ExitCalled(code);
      },
      keepAlive: () => void (keptAlive += 1),
      releaseTimeoutMs: options.releaseTimeoutMs ?? 1_000,
      env: options.env ?? {},
    });
    return { hold, lines, exits, keptAlive: () => keptAlive };
  }
  /** Lets the hold's async body run up to its never-settling promise. */
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('a refusal (identity mismatch): one line, every resource closed in reverse order, no job processed, up and idle, no exit', async () => {
    const h = holdHarness();
    const closed: string[] = [];
    let jobsProcessed = 0;
    let consumersOpen = true;
    // A fake consumer that would run a job on every tick while it is open.
    const tick = () => {
      if (consumersOpen) jobsProcessed += 1;
    };
    h.hold.onRefusal(() => void closed.push('redis'));
    h.hold.onRefusal(async () => {
      consumersOpen = false;
      closed.push('consumers');
    });
    h.hold.onRefusal(() => void closed.push('runtime'));

    // What main.ts does: refuseStartup logs the one line, the start-up unwinds, the hold takes over.
    const refusal = named('RuntimeDbError', 'runtime identity mismatch between A and B. Refusing to start.');
    expect(classifyBootFailure(refusal)).toBe('refusal');
    let settled = false;
    void h.hold.hold(`[runtime-db-guard] refused: ${refusal.message}`).then(() => (settled = true));
    await settle();
    tick();
    tick();

    expect(h.lines).toEqual(['[runtime-db-guard] refused: runtime identity mismatch between A and B. Refusing to start.']);
    expect(closed).toEqual(['runtime', 'consumers', 'redis']);
    expect(jobsProcessed).toBe(0);
    expect(h.exits).toEqual([]);
    expect(h.keptAlive()).toBe(1);
    expect(h.hold.held).toBe(true);
    expect(settled).toBe(false); // never resolves: no re-run of the start-up, no exit for the restart policy to loop on
  });

  it('no hot loop: a second refusal neither logs again nor re-runs anything', async () => {
    const h = holdHarness();
    let closes = 0;
    h.hold.onRefusal(() => void (closes += 1));
    const first = h.hold.hold('[worker-boot] refused once');
    const second = h.hold.hold('[worker-boot] refused twice');
    await settle();
    expect(second).toBe(first);
    expect(h.lines).toEqual(['[worker-boot] refused once']);
    expect(closes).toBe(1);
    expect(h.keptAlive()).toBe(1);
  });

  it('an already-logged refusal (null line) adds no line', async () => {
    const h = holdHarness();
    void h.hold.hold(null);
    await settle();
    expect(h.lines).toEqual([]);
    expect(h.keptAlive()).toBe(1);
  });

  it('fail closed: a resource that cannot be closed makes it exit non-zero rather than idle with a live consumer', async () => {
    const h = holdHarness();
    h.hold.onRefusal(() => {
      throw new Error('close failed');
    });
    await expect(h.hold.hold('[worker-boot] refused')).rejects.toBeInstanceOf(ExitCalled);
    expect(h.exits).toEqual([1]);
    expect(h.keptAlive()).toBe(0);
    expect(h.lines[1]).toMatch(/could not all be closed: exiting so no job can run/);
  });

  it('fail closed: a close that hangs past the bound exits non-zero', async () => {
    const h = holdHarness({ releaseTimeoutMs: 20 });
    h.hold.onRefusal(() => new Promise(() => undefined));
    await expect(h.hold.hold('[worker-boot] refused')).rejects.toBeInstanceOf(ExitCalled);
    expect(h.exits).toEqual([1]);
  });

  it('unhealthy at once: the per-instance heartbeat file is removed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boot-hold-'));
    const file = path.join(dir, 'heartbeat.json');
    fs.writeFileSync(file, '{"v":1}');
    try {
      const h = holdHarness({ env: { CREWFLOW_INSTANCE_HEALTH_FILE: file } });
      void h.hold.hold('[worker-boot] refused');
      await settle();
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('refusal hold: a resource registered after the hold began', () => {
  it('is closed at once (a step that finished while another refused leaves nothing open)', async () => {
    const lines: string[] = [];
    const hold = createRefusalHold({ log: (l) => void lines.push(l), keepAlive: () => undefined, env: {} });
    const closed: string[] = [];
    hold.onRefusal(() => void closed.push('early'));
    void hold.hold('[worker-boot] refused: identity mismatch');
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toEqual(['early']);
    hold.onRefusal(() => void closed.push('late consumer'), { stopsJobs: true });
    hold.onRefusal(() => void closed.push('late pool'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toEqual(['early', 'late consumer', 'late pool']);
    expect(lines).toEqual(['[worker-boot] refused: identity mismatch']);
  });

  it('registered while the hold is still closing the others: closed too, not lost', async () => {
    const hold = createRefusalHold({ log: () => undefined, keepAlive: () => undefined, env: {} });
    const closed: string[] = [];
    let releaseSlow: () => void = () => undefined;
    hold.onRefusal(() => new Promise<void>((resolve) => (releaseSlow = () => (closed.push('slow'), resolve()))));
    void hold.hold(null);
    await new Promise((resolve) => setImmediate(resolve));
    hold.onRefusal(() => void closed.push('late'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toEqual(['late']);
    releaseSlow();
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toEqual(['late', 'slow']);
  });

  it('fail closed: a late resource that cannot be closed exits non-zero', async () => {
    const exits: number[] = [];
    const lines: string[] = [];
    const hold = createRefusalHold({
      log: (l) => void lines.push(l),
      exit: (code: number): never => {
        exits.push(code);
        throw new ExitCalled(code);
      },
      keepAlive: () => undefined,
      env: {},
    });
    void hold.hold(null);
    await new Promise((resolve) => setImmediate(resolve));
    expect(exits).toEqual([]);
    hold.onRefusal(() => Promise.reject(new Error('close failed')));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(exits).toEqual([1]);
    expect(lines).toHaveLength(1);
  });
});

describe('refusal hold: job processors stop first (security review F2)', () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('with a slow closer registered after the consumers, every consumer and scan worker close starts first, in parallel', async () => {
    const events: string[] = [];
    const hold = createRefusalHold({ log: () => undefined, exit: (() => undefined) as unknown as (code: number) => never, keepAlive: () => undefined, env: {} });
    hold.onRefusal(() => void events.push('redis'));
    hold.onRefusal(
      () =>
        new Promise<void>((resolve) => {
          events.push('consumers:start');
          setTimeout(() => {
            events.push('consumers:done');
            resolve();
          }, 5);
        }),
      { stopsJobs: true },
    );
    hold.onRefusal(
      () =>
        new Promise<void>((resolve) => {
          events.push('slow-pool:start');
          setTimeout(resolve, 10);
        }),
    );
    hold.onRefusal(() => void events.push('scan-workers:start'), { stopsJobs: true });
    void hold.hold('[worker-boot] refused');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(events.slice(0, 2).sort()).toEqual(['consumers:start', 'scan-workers:start']);
    expect(events.indexOf('slow-pool:start')).toBeGreaterThan(events.indexOf('consumers:done'));
    expect(events.at(-1)).toBe('redis');
  });

  it('a BootRestart hold closes everything, then exits 1 after the delay (one fresh start per delay, never a hot loop)', async () => {
    const exits: number[] = [];
    const scheduled: number[] = [];
    let closed = 0;
    let fire: (() => void) | null = null;
    const hold = createRefusalHold({
      log: () => undefined,
      exit: ((code: number) => void exits.push(code)) as unknown as (code: number) => never,
      keepAlive: () => undefined,
      schedule: (fn, ms) => {
        scheduled.push(ms);
        fire = fn;
      },
      env: {},
    });
    hold.onRefusal(() => void (closed += 1));
    void hold.hold(null, { exitAfterMs: 300_000 });
    await settle();
    expect(closed).toBe(1);
    expect(scheduled).toEqual([300_000]);
    expect(exits).toEqual([]);
    (fire as unknown as () => void)();
    expect(exits).toEqual([1]);
  });
});

describe('gated start: no consumer runs before every gate passed (security review F1)', () => {
  function fakeWorkers(n: number) {
    const runs: number[] = [];
    const workers: GatedWorker[] = Array.from({ length: n }, (_v, i) => ({ run: async () => void runs.push(i) }));
    return { workers, runs };
  }

  it('Redis preflight and provisioning failing transiently: no run() until the last gate passed, then every worker runs once', async () => {
    const h = retryHarness();
    const { workers, runs } = fakeWorkers(5); // consumers + scan workers, created stopped
    let preflightDown = 2;
    let provisioningDown = 3;
    const hold = createRefusalHold({ log: () => undefined, keepAlive: () => undefined, env: {} });
    const stopped = () => hold.held;
    await retryTransientBootStep(
      'bullmq scheduler',
      async () => {
        expect(runs).toEqual([]);
        if (preflightDown-- > 0) throw new Error('Connection is closed.');
      },
      { ...h.deps, stopped },
    );
    await retryTransientBootStep(
      'workspace provisioning',
      async () => {
        expect(runs).toEqual([]);
        if (provisioningDown-- > 0) throw pgError('57P03');
      },
      { ...h.deps, stopped },
    );
    expect(runs).toEqual([]);
    expect(startGatedWorkers(workers, { held: () => hold.held, onError: () => undefined })).toBe(5);
    await new Promise((resolve) => setImmediate(resolve));
    expect(runs.sort()).toEqual([0, 1, 2, 3, 4]);
  });

  it('a refusal (Redis preflight, provisioning identity) before the start: no worker ever runs', async () => {
    const h = retryHarness();
    const { workers, runs } = fakeWorkers(3);
    const hold = createRefusalHold({ log: () => undefined, keepAlive: () => undefined, env: {} });
    let closed = 0;
    hold.onRefusal(() => void (closed += 1), { stopsJobs: true });
    await expect(
      retryTransientBootStep('bullmq scheduler', async () => Promise.reject(named('RedisPreflightError', 'maxmemory-policy allkeys-lru')), { ...h.deps, stopped: () => hold.held }),
    ).rejects.toMatchObject({ name: 'RedisPreflightError' });
    void hold.hold('[worker-scheduler] refused: maxmemory-policy allkeys-lru');
    await new Promise((resolve) => setImmediate(resolve));
    expect(startGatedWorkers(workers, { held: () => hold.held, onError: () => undefined })).toBe(0);
    expect(runs).toEqual([]);
    expect(closed).toBe(1);
  });

  it('no provisioning cycle (tenant DDL) runs while the Redis preflight or the wake listener is still waiting', async () => {
    const h = retryHarness();
    const hold = createRefusalHold({ log: () => undefined, keepAlive: () => undefined, env: {} });
    const stopped = () => hold.held;
    let provisioningCycles = 0;
    // The loops' runtime.every runs the first cycle at once: registering them IS starting provisioning.
    const registerProvisioningLoops = () => void (provisioningCycles += 1);
    let preflightDown = 2;
    let listenerDown = 2;
    const order: string[] = [];
    await retryTransientBootStep(
      'bullmq scheduler',
      async () => {
        order.push('preflight');
        expect(provisioningCycles).toBe(0);
        if (preflightDown-- > 0) throw new Error('Connection is closed.');
      },
      { ...h.deps, stopped },
    );
    await retryTransientBootStep(
      'wake listener',
      async () => {
        order.push('listener');
        expect(provisioningCycles).toBe(0);
        if (listenerDown-- > 0) throw pgError('57P01');
      },
      { ...h.deps, stopped },
    );
    expect(provisioningCycles).toBe(0);
    await retryTransientBootStep(
      'workspace provisioning',
      async () => {
        order.push('provisioning');
        registerProvisioningLoops();
      },
      { ...h.deps, stopped },
    );
    expect(order).toEqual(['preflight', 'preflight', 'preflight', 'listener', 'listener', 'listener', 'provisioning']);
    expect(provisioningCycles).toBe(1);
  });

  it('a refusal in the Redis preflight or the wake listener: the provisioning step never runs, so no cycle ever does', async () => {
    const h = retryHarness();
    const hold = createRefusalHold({ log: () => undefined, keepAlive: () => undefined, env: {} });
    let provisioningCycles = 0;
    await expect(
      retryTransientBootStep('wake listener', async () => Promise.reject(named('RuntimeDbRoleError', 'identity mismatch')), { ...h.deps, stopped: () => hold.held }),
    ).rejects.toMatchObject({ name: 'RuntimeDbRoleError' });
    void hold.hold('[worker-boot] refused: identity mismatch');
    await expect(
      retryTransientBootStep('workspace provisioning', async () => void (provisioningCycles += 1), { ...h.deps, stopped: () => hold.held }),
    ).rejects.toBeInstanceOf(BootRefusal);
    expect(provisioningCycles).toBe(0);
  });

  it('a worker whose run() fails is reported, never thrown into the start-up', async () => {
    const errors: unknown[] = [];
    startGatedWorkers([{ run: async () => Promise.reject(new Error('boom')) }], { held: () => false, onError: (e) => void errors.push(e) });
    await new Promise((resolve) => setImmediate(resolve));
    expect(errors).toHaveLength(1);
  });
});
