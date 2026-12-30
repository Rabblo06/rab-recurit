import * as fs from 'fs';
import * as path from 'path';

import { stripComments } from '../helpers/strip-comments';

/**
 * H144 (a), review L-1 of 126169983: the boot check of each pinned runtime pool is wired at exactly one place per pool, after
 * that pool's runtime-role check and before the process takes any work (the API's `app.listen`, the Worker's consumers via
 * `ProcessorExplorer.explore()`). The function itself is covered by runtime-search-path.spec.ts and the replica's by
 * replica-validation.spec.ts; this pins the WIRING, so a refactor that drops or reorders one call fails here.
 */
const SERVER_SRC = path.resolve(__dirname, '../..');
const WORKER_SRC = path.resolve(__dirname, '../../../../rab-worker/src');

const code = (file: string) =>
  stripComments(fs.readFileSync(file, 'utf8'), file);
const SERVER_MAIN = code(path.join(SERVER_SRC, 'main.ts'));
const WORKER_MAIN = code(path.join(WORKER_SRC, 'main.ts'));
const REPLICA_VALIDATION = code(
  path.join(SERVER_SRC, 'database/runtime/replica/replica-validation.ts'),
);
const REPLICA_SERVICE = code(
  path.join(SERVER_SRC, 'database/runtime/replica/pg-replica.service.ts'),
);

/** The index of the ONE occurrence of `needle` in `text` (fails when it is missing or appears more than once). */
function once(text: string, needle: string): number {
  const first = text.indexOf(needle);
  expect({ needle, found: first >= 0 }).toEqual({ needle, found: true });
  expect({
    needle,
    again: text.indexOf(needle, first + needle.length) >= 0,
  }).toEqual({ needle, again: false });
  return first;
}

function sources(root: string): string[] {
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(
      (d) =>
        d.isFile() && d.name.endsWith('.ts') && !d.name.endsWith('.spec.ts'),
    )
    .map((d) => path.join(d.parentPath, d.name))
    .filter((f) => !/[\\/]__tests__[\\/]/.test(f));
}

describe('H144 (a): the runtime search_path boot check is wired on every pinned pool (static, review L-1)', () => {
  it('API runtime pool: once, after its runtime-role check, before app.listen', () => {
    const role = once(
      SERVER_MAIN,
      `assertRuntimeDbRole(app.get(DataSource), 'API server')`,
    );
    const pin = once(
      SERVER_MAIN,
      `assertRuntimeSearchPathPinned('API runtime pool', (sql) => app.get(DataSource).query(sql))`,
    );
    const listen = once(SERVER_MAIN, 'app.listen(');
    expect(role).toBeLessThan(pin);
    expect(pin).toBeLessThan(listen);
  });

  it("Worker runtime pool and session-lock pool: once each, after each pool's role check, before the consumers start", () => {
    const runtimeRole = once(
      WORKER_MAIN,
      `assertRuntimeDbRole(runtimeDataSource, 'worker')`,
    );
    const runtimePin = once(
      WORKER_MAIN,
      `assertRuntimeSearchPathPinned('Worker runtime pool', (sql) => runtimeDataSource.query(sql))`,
    );
    const lockRole = once(
      WORKER_MAIN,
      `assertRuntimeDbRole(directDataSource, 'worker-direct')`,
    );
    const lockPin = once(
      WORKER_MAIN,
      `assertRuntimeSearchPathPinned('Worker session-lock pool', (sql) => directDataSource.query(sql))`,
    );
    const consumers = once(
      WORKER_MAIN,
      'appContext.get(ProcessorExplorer).explore()',
    );
    expect(runtimeRole).toBeLessThan(runtimePin);
    expect(lockRole).toBeLessThan(lockPin);
    expect(runtimePin).toBeLessThan(consumers);
    expect(lockPin).toBeLessThan(consumers);
    // Both are boot steps: a refusal goes through refuseStartup (final), never a silent continue.
    expect(WORKER_MAIN).toContain(
      `bootStep('runtime search_path pin', () => assertRuntimeSearchPathPinned('Worker runtime pool'`,
    );
    expect(WORKER_MAIN).toContain(
      `bootStep('session-lock search_path pin', () => assertRuntimeSearchPathPinned('Worker session-lock pool'`,
    );
  });

  it('read replica: once in validateReplica, before the cluster checks, with the flag the pool was built with', () => {
    const validate = once(
      REPLICA_VALIDATION,
      'export async function validateReplica(',
    );
    const pin = once(
      REPLICA_VALIDATION,
      `assertRuntimeSearchPathPinned('replica pool', (sql) => replica(sql), input.pinnedSearchPath === true)`,
    );
    const cluster = once(
      REPLICA_VALIDATION,
      `await primary('SELECT pg_catalog.current_database()::text AS database')`,
    );
    expect(validate).toBeLessThan(pin);
    expect(pin).toBeLessThan(cluster);
    expect(REPLICA_VALIDATION).toContain(
      `throw new ReplicaConfigurationError('search-path', error.message)`,
    );
    // The pool and the check read the same flag.
    once(REPLICA_SERVICE, 'pinnedSearchPath: runtimeSearchPathPinned(env),');
    once(
      REPLICA_SERVICE,
      'production, pinnedSearchPath: runtimeSearchPathPinned(env) });',
    );
  });

  it('H144 option (ii): the Worker passes the boot check to the daily checks once, gated on the runtime pin', () => {
    const wiring = once(WORKER_MAIN, 'orphanSearchPathPin: {');
    const gate = once(
      WORKER_MAIN,
      "bootStep('workspace daily checks', () => startWorkspaceDailyCheckLoops({",
    );
    expect(gate).toBeLessThan(wiring);
    expect(WORKER_MAIN.slice(gate, wiring)).toContain(
      '...(runtimeSearchPathPinned()',
    );
    expect(WORKER_MAIN.slice(wiring, wiring + 300)).toContain(
      'assertRuntimeSearchPathPinned(label, query, true)',
    );
  });

  it('no other production file calls the boot check (a new call site is reviewed here first)', () => {
    const callers: string[] = [];
    for (const [pkg, root] of [
      ['rab-server', SERVER_SRC],
      ['rab-worker', WORKER_SRC],
    ] as const) {
      for (const f of sources(root)) {
        const rel = `${pkg}/${path.relative(root, f).replace(/\\/g, '/')}`;
        if (rel === 'rab-server/database/postgres/runtime-search-path.ts')
          continue;
        if (/\bassertRuntimeSearchPathPinned\(/.test(code(f)))
          callers.push(rel);
      }
    }
    expect(callers.sort()).toEqual([
      'rab-server/database/runtime/replica/replica-validation.ts',
      'rab-server/main.ts',
      'rab-worker/main.ts',
    ]);
  });
});
