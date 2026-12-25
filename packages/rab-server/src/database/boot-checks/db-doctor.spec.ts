import { ConnectionBudgetError } from '../runtime/connection-budget';
import { type BootGateReport, DatabaseBootGateError } from './database-boot-gate-rules';
import type { RunBootGatesOptions } from './database-boot-gates';
import { checksFromRefusal, DB_DOCTOR_CHECK_ORDER, redactLine, runDbDoctor } from './db-doctor';

/**
 * One-URL plan §2.7 db:doctor. The gates are injected (their own behaviour is covered by the gate specs and, on a real
 * database, by database-boot-gates.integration.spec.ts); the connection budget runs for real against a fake capacity row.
 */
const CAPACITY_ROW = {
  max_connections: 100,
  superuser_reserved: 3,
  reserved: 0,
  provider_reserved: 0,
  role_limit: -1,
  login: 'crewflow_owner',
  database_limit: -1,
};

function report(overrides: Partial<BootGateReport> = {}): BootGateReport {
  return {
    processName: 'api',
    role: 'crewflow_owner',
    serverVersionNum: 170000,
    database: 'rab',
    identity: 'unbound',
    tls: true,
    forceRlsTables: 12,
    warnings: [],
    grants: { dueWork: 'none', dispatchClaims: 'none' } as unknown as BootGateReport['grants'],
    dispatchNotify: 'absent',
    loginAttributes: { superuser: false, bypassRls: false, createRole: false, createRoleMarked: false },
    ...overrides,
  };
}

function gatesReturning(r: BootGateReport, capacity: Record<string, unknown> | Error = CAPACITY_ROW) {
  const calls: Array<{ processName: string; options: RunBootGatesOptions }> = [];
  const gates = async (processName: 'api' | 'worker' | 'cli', options: RunBootGatesOptions) => {
    calls.push({ processName, options });
    await options.afterGates?.(async () => {
      if (capacity instanceof Error) throw capacity;
      return [capacity];
    });
    return r;
  };
  return { gates, calls };
}

const DECLARED = { NODE_ENV: 'test', PG_EXPECTED_API_INSTANCES: '2', PG_EXPECTED_WORKER_INSTANCES: '1' };

async function doctor(gates: Parameters<typeof runDbDoctor>[0]['gates'], env: Record<string, string> = DECLARED) {
  const lines: string[] = [];
  const result = await runDbDoctor({ processName: 'api', env, gates, ownPoolMax: 10, log: (l) => lines.push(l) });
  return { result, lines, text: lines.join('\n') };
}

describe('db:doctor (one-URL plan §2.7)', () => {
  it('healthy: every check OK, one plain-English line each plus a summary', async () => {
    const { result, lines } = await doctor(gatesReturning(report()).gates);
    expect(result.ok).toBe(true);
    expect(result.checks.map((c) => [c.name, c.status])).toEqual(DB_DOCTOR_CHECK_ORDER.map((n) => [n, 'ok']));
    expect(lines).toHaveLength(7);
    expect(lines[0]).toMatch(/^\[db-doctor\] OK {3}roles: the app connects as crewflow_owner/);
    expect(lines[5]).toMatch(/connection-budget: the deployment can open at most \d+ of 97 usable connections/);
    expect(lines[6]).toBe('[db-doctor] healthy: 6 checks, 0 warning(s).');
  });

  it('runs the gates once, as the process it checks for, with a bounded retry; the CLI run names its command', async () => {
    const api = gatesReturning(report());
    await doctor(api.gates);
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0].processName).toBe('api');
    expect(api.calls[0].options.cliCommand).toBeUndefined();
    expect(api.calls[0].options.retry?.attempts).toBe(3);
    const cli = gatesReturning(report({ processName: 'cli' }));
    await runDbDoctor({ processName: 'cli', env: DECLARED, gates: cli.gates, ownPoolMax: 10, log: () => undefined });
    expect(cli.calls[0].options.cliCommand).toBe('db:doctor');
  });

  it('DENIAL: crewflow_owner still holds CREATEROLE: FAIL, even when an admin marked it (stricter than the boot gate)', async () => {
    for (const createRoleMarked of [false, true]) {
      const { result, text } = await doctor(gatesReturning(report({ loginAttributes: { superuser: false, bypassRls: false, createRole: true, createRoleMarked } })).gates);
      expect(result.ok).toBe(false);
      expect(result.checks.find((c) => c.name === 'createrole')?.status).toBe('fail');
      expect(text).toMatch(/FAIL createrole: crewflow_owner can still create roles/);
      expect(text).toMatch(/NOT healthy: createrole failed/);
    }
  });

  it('DENIAL: SUPERUSER or BYPASSRLS on the login fails no-bypass', async () => {
    for (const attrs of [
      { superuser: true, bypassRls: false },
      { superuser: false, bypassRls: true },
    ]) {
      const { result } = await doctor(gatesReturning(report({ loginAttributes: { ...attrs, createRole: false, createRoleMarked: false } })).gates);
      expect(result.ok).toBe(false);
      expect(result.checks.find((c) => c.name === 'no-bypass')?.status).toBe('fail');
    }
  });

  it('DENIAL (fail closed): no login attributes in the report fails no-bypass and createrole', async () => {
    const { result } = await doctor(gatesReturning(report({ loginAttributes: undefined })).gates);
    expect(result.ok).toBe(false);
    expect(result.checks.filter((c) => c.status === 'fail').map((c) => c.name)).toEqual(['no-bypass', 'createrole']);
  });

  it('DENIAL: a role other than crewflow_owner fails roles', async () => {
    const { result } = await doctor(gatesReturning(report({ role: 'crewflow_app' })).gates);
    expect(result.checks[0]).toMatchObject({ name: 'roles', status: 'fail' });
    expect(result.ok).toBe(false);
  });

  it('DENIAL: a boot-gate refusal fails its check and SKIPs every other one; the gate message is kept', async () => {
    for (const [gate, check] of [
      ['role', 'roles'],
      ['force-rls', 'force-rls'],
      ['objects', 'force-rls'],
      ['tls', 'tls'],
      ['identity', 'database'],
      ['connect', 'database'],
    ] as const) {
      const gates = async () => Promise.reject(new DatabaseBootGateError(gate, `refused by ${gate}`));
      const { result, text } = await doctor(gates);
      expect(result.ok).toBe(false);
      expect(result.checks[0]).toMatchObject({ name: check, status: 'fail' });
      expect(result.checks[0].detail).toMatch(new RegExp(`refused by ${gate}`));
      expect(result.checks.slice(1).every((c) => c.status === 'skip')).toBe(true);
      expect(result.checks).toHaveLength(check === 'database' ? 7 : 6);
      expect(text).toMatch(/NOT healthy/);
    }
  });

  it('DENIAL: an unexpected error is named by class and SQLSTATE only: no URL, user name or password reaches a line', async () => {
    const secret = 'Sup3r-Secret-Value';
    const error = Object.assign(new Error(`password authentication failed for postgresql://doadmin:${secret}@db.example:25060/rab`), { code: '28P01' });
    const { result, text } = await doctor(async () => Promise.reject(error));
    expect(result.ok).toBe(false);
    expect(result.checks[0]).toMatchObject({ name: 'database', status: 'fail', detail: 'the checks could not run: Error (SQLSTATE 28P01).' });
    expect(text).not.toContain(secret);
    expect(text).not.toContain('doadmin');
    expect(text).not.toMatch(/postgres(ql)?:\/\//i);
  });

  it('a gate log line is redacted before it is printed', async () => {
    const gates = async (_p: 'api' | 'worker' | 'cli', options: RunBootGatesOptions) => {
      options.log?.('[db-boot-gates] retrying postgres://u:p@h/db');
      return report();
    };
    const { text } = await doctor(gates);
    expect(text).toContain('[db-boot-gates] retrying <url>');
    expect(text).not.toContain('u:p@h');
  });

  it('connection budget: FAIL when the deployment does not fit; WARN (still healthy) when the instance counts are not declared', async () => {
    const tooSmall = await doctor(gatesReturning(report(), { ...CAPACITY_ROW, max_connections: 20 }).gates);
    expect(tooSmall.result.ok).toBe(false);
    expect(tooSmall.result.checks.find((c) => c.name === 'connection-budget')).toMatchObject({ status: 'fail', detail: expect.stringMatching(/connection budget exceeded/) });

    const undeclared = await doctor(gatesReturning(report()).gates, { NODE_ENV: 'test' });
    expect(undeclared.result.ok).toBe(true);
    expect(undeclared.result.checks.find((c) => c.name === 'connection-budget')).toMatchObject({ status: 'warn', detail: expect.stringMatching(/PG_EXPECTED_API_INSTANCES/) });
  });

  it('DENIAL: the capacity read failing (not a budget decision) is a FAIL, never a pass', async () => {
    const { result } = await doctor(gatesReturning(report(), Object.assign(new Error('boom postgres://x:y@z/db'), { code: '57014' })).gates);
    expect(result.ok).toBe(false);
    expect(result.checks.find((c) => c.name === 'connection-budget')).toMatchObject({ status: 'fail', detail: expect.stringMatching(/Error \(SQLSTATE 57014\)/) });
  });

  it('DENIAL (fail closed): gates that never ran the after-gates step leave the budget FAILED', async () => {
    const { result } = await doctor(async () => report());
    expect(result.checks.find((c) => c.name === 'connection-budget')?.status).toBe('fail');
    expect(result.ok).toBe(false);
  });

  it('a pool larger than the budgeted one is a budget FAIL (ConnectionBudgetError)', async () => {
    const lines: string[] = [];
    const result = await runDbDoctor({ processName: 'api', env: DECLARED, gates: gatesReturning(report()).gates, ownPoolMax: 50, log: (l) => lines.push(l) });
    expect(result.checks.find((c) => c.name === 'connection-budget')).toMatchObject({ status: 'fail', detail: expect.stringMatching(/pool max is 50/) });
  });

  it('TLS: off outside production is a WARN (healthy); in production a passed gate means TLS was verified on the client', async () => {
    const dev = await doctor(gatesReturning(report({ tls: false })).gates);
    expect(dev.result.ok).toBe(true);
    expect(dev.result.checks.find((c) => c.name === 'tls')?.status).toBe('warn');
    const prod = await doctor(gatesReturning(report({ tls: null })).gates, { ...DECLARED, NODE_ENV: 'production' });
    expect(prod.result.checks.find((c) => c.name === 'tls')).toMatchObject({ status: 'ok', detail: expect.stringMatching(/verified by this app/) });
  });

  it('DENIAL (security review LOW-1): a role name outside the reviewed layout in a gate refusal never reaches a line', async () => {
    const gates = async () => Promise.reject(new DatabaseBootGateError('role', 'posture: "doadmin" can act as crewflow_owner; "crewflow_app" is fine; "pg_read_all_data" is predefined'));
    const { text } = await doctor(gates);
    expect(text).not.toContain('doadmin');
    expect(text).toContain('"<name not shown>" can act as crewflow_owner');
    expect(text).toContain('"crewflow_app"');
    expect(text).toContain('"pg_read_all_data"');
  });

  it('DENIAL (security review LOW-2): an operator run in a production environment without DB_TARGET=production is refused before connecting', async () => {
    for (const env of [{ NODE_ENV: 'production' }, { NODE_ENV: 'test', RAB_RUNTIME_ENV: 'production' }]) {
      const cli = gatesReturning(report({ processName: 'cli' }));
      const result = await runDbDoctor({ processName: 'cli', env, gates: cli.gates, ownPoolMax: 10, log: () => undefined });
      expect(result.ok).toBe(false);
      expect(result.checks).toEqual([expect.objectContaining({ name: 'database', status: 'fail', detail: expect.stringMatching(/DB_TARGET=production/) })]);
      expect(cli.calls).toHaveLength(0);
    }
    const prod = gatesReturning(report({ processName: 'cli' }));
    const ok = await runDbDoctor({ processName: 'cli', env: { ...DECLARED, NODE_ENV: 'production', DB_TARGET: 'production' }, gates: prod.gates, ownPoolMax: 10, log: () => undefined });
    expect(prod.calls).toHaveLength(1);
    expect(ok.ok).toBe(true);
  });

  it('DENIAL (security review LOW-3): a capacity row without numbers is a budget FAIL, never a pass', async () => {
    const { result } = await doctor(gatesReturning(report(), {}).gates);
    expect(result.ok).toBe(false);
    expect(result.checks.find((c) => c.name === 'connection-budget')).toMatchObject({ status: 'fail', detail: expect.stringMatching(/could not be read as numbers/) });
  });

  it('redactLine and checksFromRefusal are pure helpers', () => {
    expect(redactLine('a postgresql://x:y@h:1/d b')).toBe('a <url> b');
    expect(checksFromRefusal(new ConnectionBudgetError('x'))[0]).toMatchObject({ name: 'database', detail: 'the checks could not run: ConnectionBudgetError.' });
  });
});
