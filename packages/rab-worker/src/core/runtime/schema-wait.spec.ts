import { SchemaCompatibilityError } from '@rab/server/database/boot-checks/schema-compatibility';

import { CATALOG_FACTS_SQL, type CatalogFacts } from '@rab/server/database/owner-login/install-state';

import { classifyBootFailure } from './boot-supervisor';
import {
  classifyEmptyDatabase,
  type EmptyDatabaseClock,
  type EmptyDatabaseVerdict,
  isLedgerAbsentError,
  isPendingOnly,
  LEDGER_APPEARED_RECHECKS,
  resolveEmptyDatabaseWaitMs,
  resolveSchemaWaitMs,
  SchemaWaitConfigError,
  waitForCompatibleSchema,
  waitForWorkerSchemaOn,
} from './schema-wait';

/** The Worker's bounded wait for "schema current" (it never migrates; the API start or the release step does). */
function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}
const pending = (n = 1) => new SchemaCompatibilityError('pending-migrations', ['pending'], `${n} migration(s) are not applied.`);

describe('worker schema wait', () => {
  it('pending, then compatible: waits (polling), logs once per change, then returns', async () => {
    const c = clock();
    const results = [pending(3), pending(3), pending(1), null];
    const logs: string[] = [];
    const r = await waitForCompatibleSchema({
      check: async () => {
        const next = results.shift();
        if (next) throw next;
      },
      maxWaitMs: 900_000,
      log: (l) => logs.push(l),
      ...c,
    });
    expect(r).toEqual({ waitedMs: 30_000, checks: 4 });
    expect(logs.filter((l) => l.includes('waiting'))).toHaveLength(2); // 3 pending (logged once), then 1 pending
    expect(logs.at(-1)).toMatch(/now compatible .* after 30 s/);
  });

  it('compatible at once: no wait, no log', async () => {
    const logs: string[] = [];
    expect(await waitForCompatibleSchema({ check: async () => undefined, maxWaitMs: 1000, log: (l) => logs.push(l), ...clock() })).toEqual({ waitedMs: 0, checks: 1 });
    expect(logs).toEqual([]);
  });

  it('still pending at the limit: refused (bounded), naming the limit; the Worker never migrates', async () => {
    await expect(waitForCompatibleSchema({ check: async () => Promise.reject(pending()), maxWaitMs: 60_000, log: () => undefined, ...clock() })).rejects.toThrow(
      /still pending after \d+ s \(CREWFLOW_WORKER_SCHEMA_WAIT_SECONDS limit 60 s\)\. The Worker never migrates/,
    );
  });

  it('anything but pending-only is NOT a wait: refused at once (unknown / interleaved migration, unreadable ledger, other errors)', async () => {
    const cases = [
      new SchemaCompatibilityError('schema-compatibility', ['pending', 'ledger-interleaved'], 'mixed'),
      new SchemaCompatibilityError('schema-compatibility', ['ledger-ahead'], 'ahead'),
      new SchemaCompatibilityError('pending-migrations', [], 'the migration ledger could not be read'),
      new Error('connection refused'),
    ];
    for (const error of cases) {
      let checks = 0;
      await expect(
        waitForCompatibleSchema({
          check: async () => {
            checks += 1;
            throw error;
          },
          maxWaitMs: 900_000,
          log: () => undefined,
          ...clock(),
        }),
      ).rejects.toBe(error);
      expect(checks).toBe(1);
    }
    expect(isPendingOnly(pending())).toBe(true);
  });

  it('a limit of 0 refuses on the first pending (the previous behaviour); shutdown stops the wait', async () => {
    await expect(waitForCompatibleSchema({ check: async () => Promise.reject(pending()), maxWaitMs: 0, log: () => undefined, ...clock() })).rejects.toThrow(/still pending/);
    // Idle-quiet D: a named error, so the start-up keeps waiting for the migration in-process instead of exiting.
    await expect(waitForCompatibleSchema({ check: async () => Promise.reject(pending()), maxWaitMs: 0, log: () => undefined, ...clock() })).rejects.toMatchObject({
      name: 'SchemaPendingTimeoutError',
    });
    await expect(
      waitForCompatibleSchema({ check: async () => Promise.reject(pending()), maxWaitMs: 900_000, log: () => undefined, shouldAbort: () => true, ...clock() }),
    ).rejects.toThrow(/shutdown requested/);
  });

  it('CREWFLOW_WORKER_SCHEMA_WAIT_SECONDS: whole seconds 0..3600, default 900', () => {
    expect(resolveSchemaWaitMs({})).toBe(900_000);
    expect(resolveSchemaWaitMs({ CREWFLOW_WORKER_SCHEMA_WAIT_SECONDS: '0' })).toBe(0);
    expect(resolveSchemaWaitMs({ CREWFLOW_WORKER_SCHEMA_WAIT_SECONDS: '3600' })).toBe(3_600_000);
    for (const bad of ['3601', '-1', '10m', ' 5']) expect(() => resolveSchemaWaitMs({ CREWFLOW_WORKER_SCHEMA_WAIT_SECONDS: bad })).toThrow(SchemaWaitConfigError);
  });
});

// ---------------------------------------------------------------------------------------------- BUG-020 empty database
/** The refusal readLedgerNames raises for an unreadable ledger, with the SQLSTATE it now carries. */
const unreadable = (sqlState: string) =>
  new SchemaCompatibilityError('pending-migrations', [], `Refusing to start the worker process: the migration ledger could not be read (SQLSTATE ${sqlState}).`, sqlState);
const absent = () => unreadable('42P01');

function emptyWait(verdicts: Array<EmptyDatabaseVerdict | Error>, maxWaitMs = 600_000, clock: EmptyDatabaseClock = { firstSeenAt: null }) {
  const calls = { isEmpty: 0 };
  return {
    calls,
    wait: {
      maxWaitMs,
      clock,
      isEmpty: async () => {
        calls.isEmpty += 1;
        const v = verdicts.length > 1 ? verdicts.shift()! : verdicts[0];
        if (v instanceof Error) throw v;
        return v;
      },
    },
  };
}

describe('worker schema wait: a still-empty database (BUG-020)', () => {
  it('isLedgerAbsentError: only the unreadable-ledger refusal with SQLSTATE 42P01', () => {
    expect(isLedgerAbsentError(absent())).toBe(true);
    for (const no of [
      unreadable('42501'), // a ledger that exists but this login may not read
      unreadable('no-sqlstate'),
      new SchemaCompatibilityError('pending-migrations', [], 'could not be read'), // no SQLSTATE recorded
      new SchemaCompatibilityError('pending-migrations', ['pending'], 'pending', '42P01'), // findings: not the read error
      new SchemaCompatibilityError('schema-compatibility', [], 'x', '42P01'), // another gate
      Object.assign(new Error('relation "core.migrations" does not exist'), { code: '42P01' }), // a raw driver error
      null,
      '42P01',
    ]) {
      expect(isLedgerAbsentError(no)).toBe(false);
    }
  });

  it('empty, then the API creates the schema: waits (logs once), then the normal pending wait and start', async () => {
    const c = clock();
    const results = [absent(), absent(), absent(), pending(5), null];
    const logs: string[] = [];
    const e = emptyWait(['empty']);
    const r = await waitForCompatibleSchema({
      check: async () => {
        const next = results.shift();
        if (next) throw next;
      },
      maxWaitMs: 900_000,
      log: (l) => logs.push(l),
      emptyDatabase: e.wait,
      ...c,
    });
    expect(r.checks).toBe(5);
    expect(e.calls.isEmpty).toBe(3);
    expect(logs.filter((l) => /no migration ledger yet \(empty or bootstrap-only database\)/.test(l))).toHaveLength(1);
    expect(logs[0]).toMatch(/waiting \(bounded, 600 s in total\)/);
    expect(logs.at(-1)).toMatch(/now compatible/);
  });

  it('still empty at the limit: ONE refusal line naming the limit, a refusal for the start-up (held, never retried)', async () => {
    const logs: string[] = [];
    let checks = 0;
    const e = emptyWait(['empty'], 60_000);
    const error = (await waitForCompatibleSchema({
      check: async () => {
        checks += 1;
        throw absent();
      },
      maxWaitMs: 900_000,
      log: (l) => logs.push(l),
      emptyDatabase: e.wait,
      ...clock(),
    }).then(
      () => new Error('the wait resolved'),
      (x: unknown) => x,
    )) as Error;
    expect(error).toMatchObject({ name: 'EmptyDatabaseWaitExpiredError' });
    expect(error.message).toMatch(
      /^\[worker-schema-wait\] refused: the database is still empty after 60 s \(CREWFLOW_WORKER_EMPTY_DB_WAIT_SECONDS limit 60 s\): no migration ledger yet \(empty or bootstrap-only database\)\. The Worker never migrates/,
    );
    expect(checks).toBe(7); // 0, 10, ..., 60 s: never past the limit
    expect(logs).toHaveLength(1); // the waiting line once; the refusal line is printed by refuseStartup
    expect(classifyBootFailure(error)).toBe('refusal');
  });

  it('the limit is a hard total across re-runs of the step: a shared clock is never restarted', async () => {
    const shared: EmptyDatabaseClock = { firstSeenAt: null };
    let t = 0;
    const deps = { now: () => t, sleep: async (ms: number) => void (t += ms) };
    // First run: 30 s empty, then a transient error ends the step (bootStep would re-run it).
    let n = 0;
    await expect(
      waitForCompatibleSchema({
        check: async () => {
          n += 1;
          if (n > 3) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
          throw absent();
        },
        maxWaitMs: 900_000,
        log: () => undefined,
        emptyDatabase: emptyWait(['empty'], 60_000, shared).wait,
        ...deps,
      }),
    ).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(shared.firstSeenAt).toBe(0);
    t += 20_000; // the step's own backoff
    let second = 0;
    await expect(
      waitForCompatibleSchema({
        check: async () => {
          second += 1;
          throw absent();
        },
        maxWaitMs: 900_000,
        log: () => undefined,
        emptyDatabase: emptyWait(['empty'], 60_000, shared).wait,
        ...deps,
      }),
    ).rejects.toMatchObject({ name: 'EmptyDatabaseWaitExpiredError' });
    expect(t).toBe(60_000); // 30 s + 20 s backoff + 10 s: the total, not a fresh 60 s
    expect(second).toBe(2);
  });

  it('a ledger that exists but cannot be read, any other SQLSTATE, a foreign database: refused at once, unchanged', async () => {
    for (const [error, verdicts, classified] of [
      [unreadable('42501'), ['empty'], 0], // never classified: not a 42P01
      [unreadable('no-sqlstate'), ['empty'], 0],
      [absent(), ['other'], 1], // FOREIGN (a schema that is not Crewflow's, objects in public, core owned by someone else)
    ] as Array<[Error, EmptyDatabaseVerdict[], number]>) {
      let checks = 0;
      const e = emptyWait(verdicts);
      await expect(
        waitForCompatibleSchema({
          check: async () => {
            checks += 1;
            throw error;
          },
          maxWaitMs: 900_000,
          log: () => undefined,
          emptyDatabase: e.wait,
          ...clock(),
        }),
      ).rejects.toBe(error);
      expect(checks).toBe(1);
      expect(e.calls.isEmpty).toBe(classified);
      expect(classifyBootFailure(error)).toBe('refusal');
    }
  });

  it('a classifier error is thrown unchanged (never a wait): a decision is a refusal, an outage is the step\'s transient retry', async () => {
    for (const [boom, kind] of [
      [Object.assign(new Error('permission denied for table pg_class'), { code: '42501' }), 'refusal'],
      [Object.assign(new Error('relation does not exist'), { code: '42P01' }), 'refusal'],
      [Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }), 'transient'],
      [Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), 'transient'],
    ] as Array<[Error, string]>) {
      const shared: EmptyDatabaseClock = { firstSeenAt: null };
      let n = 0;
      const e = emptyWait(['empty', boom], 600_000, shared);
      await expect(
        waitForCompatibleSchema({
          check: async () => {
            n += 1;
            throw absent();
          },
          maxWaitMs: 900_000,
          log: () => undefined,
          emptyDatabase: e.wait,
          ...clock(),
        }),
      ).rejects.toBe(boom);
      expect(n).toBe(2);
      expect(classifyBootFailure(boom)).toBe(kind);
      expect(shared.firstSeenAt).toBe(0); // a re-run of the step keeps counting from the first "still empty"
    }
  });

  it('a database that stops being empty in another way mid-wait (FOREIGN): the original refusal, at once', async () => {
    const original = absent();
    let n = 0;
    const e = emptyWait(['empty', 'empty', 'other']);
    await expect(
      waitForCompatibleSchema({
        check: async () => {
          n += 1;
          throw original;
        },
        maxWaitMs: 900_000,
        log: () => undefined,
        emptyDatabase: e.wait,
        ...clock(),
      }),
    ).rejects.toBe(original);
    expect(n).toBe(3);
  });

  it('a limit that is not a multiple of the poll: the last sleep ends exactly at the limit', async () => {
    const c = clock();
    const at: number[] = [];
    await expect(
      waitForCompatibleSchema({
        check: async () => {
          at.push(c.now());
          throw absent();
        },
        maxWaitMs: 900_000,
        log: () => undefined,
        emptyDatabase: emptyWait(['empty'], 25_000).wait,
        ...c,
      }),
    ).rejects.toMatchObject({ name: 'EmptyDatabaseWaitExpiredError', message: expect.stringMatching(/after 25 s \(CREWFLOW_WORKER_EMPTY_DB_WAIT_SECONDS limit 25 s\)/) });
    expect(at).toEqual([0, 10_000, 20_000, 25_000]);
  });

  it('F1: the ledger appeared between the two reads: checked again at once, at most LEDGER_APPEARED_RECHECKS times', async () => {
    const c = clock();
    const results = [absent(), null];
    const e = emptyWait(['ledger-present']);
    const r = await waitForCompatibleSchema({
      check: async () => {
        const next = results.shift();
        if (next) throw next;
      },
      maxWaitMs: 900_000,
      log: () => undefined,
      emptyDatabase: e.wait,
      ...c,
    });
    expect(r).toEqual({ waitedMs: 0, checks: 2 });
    // A ledger the classifier always sees but the read never finds is no race: refused with the original error.
    const original = absent();
    let checks = 0;
    await expect(
      waitForCompatibleSchema({
        check: async () => {
          checks += 1;
          throw original;
        },
        maxWaitMs: 900_000,
        log: () => undefined,
        emptyDatabase: emptyWait(['ledger-present']).wait,
        ...clock(),
      }),
    ).rejects.toBe(original);
    expect(checks).toBe(LEDGER_APPEARED_RECHECKS + 1);
  });

  it('no empty-database wait configured (limit 0): a 42P01 refuses at once, as before', async () => {
    const error = absent();
    await expect(waitForCompatibleSchema({ check: async () => Promise.reject(error), maxWaitMs: 900_000, log: () => undefined, ...clock() })).rejects.toBe(error);
  });

  it('shutdown stops the empty-database wait', async () => {
    await expect(
      waitForCompatibleSchema({
        check: async () => Promise.reject(absent()),
        maxWaitMs: 900_000,
        log: () => undefined,
        shouldAbort: () => true,
        emptyDatabase: emptyWait(['empty']).wait,
        ...clock(),
      }),
    ).rejects.toThrow(/shutdown requested/);
  });

  it('CREWFLOW_WORKER_EMPTY_DB_WAIT_SECONDS: whole seconds 0..600, default 600 (it can only shorten the wait)', () => {
    expect(resolveEmptyDatabaseWaitMs({})).toBe(600_000);
    expect(resolveEmptyDatabaseWaitMs({ CREWFLOW_WORKER_EMPTY_DB_WAIT_SECONDS: '' })).toBe(600_000);
    expect(resolveEmptyDatabaseWaitMs({ CREWFLOW_WORKER_EMPTY_DB_WAIT_SECONDS: '0' })).toBe(0);
    expect(resolveEmptyDatabaseWaitMs({ CREWFLOW_WORKER_EMPTY_DB_WAIT_SECONDS: '120' })).toBe(120_000);
    expect(resolveEmptyDatabaseWaitMs({ CREWFLOW_WORKER_EMPTY_DB_WAIT_SECONDS: '600' })).toBe(600_000);
    for (const bad of ['601', '3600', '-1', '10m', ' 5', '1e3', '0x10']) {
      expect(() => resolveEmptyDatabaseWaitMs({ CREWFLOW_WORKER_EMPTY_DB_WAIT_SECONDS: bad })).toThrow(SchemaWaitConfigError);
    }
    expect(classifyBootFailure(new SchemaWaitConfigError('x'))).toBe('refusal');
  });
});

describe('classifyEmptyDatabase: the install-state classifier mapped to the wait (BUG-020)', () => {
  const base: CatalogFacts = { coreExists: false, coreOwner: null, coreRelations: 0, hasLedger: false, workspaceSchemas: 0, otherSchemas: [], publicForeignObjects: 0 };
  function fake(facts: Partial<CatalogFacts>, ledger: string[] = []) {
    const statements: string[] = [];
    const query = async (sql: string) => {
      statements.push(sql);
      if (sql === CATALOG_FACTS_SQL) return [{ ...base, ...facts }];
      if (sql === 'SELECT name FROM core.migrations') return ledger.map((name) => ({ name }));
      throw new Error(`unexpected statement: ${sql}`);
    };
    return { query, statements };
  }

  it('EMPTY (no core schema) and BOOTSTRAP-PARTIAL (core owned by rab_owner, no relation) are "empty"; only the catalog is read', async () => {
    for (const facts of [{}, { coreExists: true, coreOwner: 'rab_owner', coreRelations: 0 }]) {
      const f = fake(facts);
      expect(await classifyEmptyDatabase(f.query, ['A1'])).toBe('empty');
      expect(f.statements).toEqual([CATALOG_FACTS_SQL]);
    }
  });

  it('a ledger now exists: "ledger-present" (whatever it holds), without reading the ledger', async () => {
    for (const ledger of [[], ['A1']]) {
      const f = fake({ coreExists: true, coreOwner: 'rab_owner', coreRelations: 1, hasLedger: true }, ledger);
      expect(await classifyEmptyDatabase(f.query, ['A1'])).toBe('ledger-present');
      expect(f.statements).toEqual([CATALOG_FACTS_SQL]);
    }
  });

  it('anything foreign is "other": never a wait', async () => {
    for (const facts of [
      { otherSchemas: ['billing'] },
      { publicForeignObjects: 1 },
      { workspaceSchemas: 1 },
      { coreExists: true, coreOwner: 'crewflow_owner', coreRelations: 0 }, // core not created by the bootstrap
      { coreExists: true, coreOwner: 'rab_owner', coreRelations: 3 }, // relations but no ledger
    ]) {
      expect(await classifyEmptyDatabase(fake(facts).query, ['A1'])).toBe('other');
    }
  });

  it('waitForWorkerSchemaOn: a limit of 0 never calls the classifier (F4); a limit > 0 waits on a real EMPTY catalog', async () => {
    const statements: string[] = [];
    const query = async (sql: string) => {
      statements.push(sql);
      if (sql === 'SELECT name FROM core.migrations') throw Object.assign(new Error('relation "core.migrations" does not exist'), { code: '42P01' });
      if (sql === CATALOG_FACTS_SQL) return [base];
      return [];
    };
    await expect(
      waitForWorkerSchemaOn(query, { expected: ['A1'], production: true, maxWaitMs: 0, log: () => undefined, emptyDatabaseWait: { maxWaitMs: 0, clock: { firstSeenAt: null } }, ...clock() }),
    ).rejects.toMatchObject({ name: 'SchemaCompatibilityError', ledgerSqlState: '42P01' });
    expect(statements).not.toContain(CATALOG_FACTS_SQL);
    statements.length = 0;
    await expect(
      waitForWorkerSchemaOn(query, { expected: ['A1'], production: true, maxWaitMs: 0, log: () => undefined, emptyDatabaseWait: { maxWaitMs: 20_000, clock: { firstSeenAt: null } }, ...clock() }),
    ).rejects.toMatchObject({ name: 'EmptyDatabaseWaitExpiredError' });
    expect(statements.filter((s) => s === CATALOG_FACTS_SQL)).toHaveLength(3); // 0, 10, 20 s
  });
});
