import { HttpException } from '@nestjs/common';

import { buildRegistry } from '../../../../__tests__/support/ai/tool-fakes';
import { AiAccessRevokedError } from '../../../ai/exceptions/ai.exceptions';
import type { Program, ReadPort, RunResult } from '../../runner/runner.contract';
import { LOGIC_FUNCTION_SERVER_MAX_WALL_MS } from '../constants/execution.constants';
import { LogicFunctionNotAvailableException } from '../exceptions/execution.exceptions';
import { effectiveWallMs, LogicFunctionExecutorService, LogicFunctionProgram, timeoutFailure } from '../services/logic-function-executor.service';
import { LogicFunctionReadPortFactory } from '../services/logic-function-read-port.service';
import { LogicFunctionPermissionService } from '../../logic-function-permission/services/logic-function-permission.service';
import type { LogicFunctionRunner } from '../../logic-function-drivers/interfaces/logic-function-runner.port';
import { DisabledLogicFunctionDriver } from '../../logic-function-drivers/disabled.driver';
import { ExpressionLogicFunctionDriver } from '../../logic-function-drivers/expression.driver';

const ids = {
  organisationId: '11111111-1111-4111-8111-111111111111',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  userId: '33333333-3333-4333-8333-333333333333',
  sessionId: '44444444-4444-4444-8444-444444444444',
};
const program = (patch: Partial<LogicFunctionProgram> = {}): LogicFunctionProgram => ({ mode: 'code', source: 'export const main = (params) => params.hours * params.rate;', guided: null, timeoutSeconds: 300, ...patch });
const PROGRAM: Program = { type: 'Program', paramName: 'params', parameters: [], readLookup: null, statements: [], result: { type: 'Null', pos: { line: 1, column: 1 } }, nodeCount: 1 };
const stats = { steps: 1, durationMs: 1, readCalls: 0 };
const meta = { action: 'tested' as const, trigger: 'test' as const, functionId: null, version: null };

function make(opts: { evaluate?: LogicFunctionRunner['evaluate']; audited?: boolean; disabled?: boolean; admit?: () => Promise<{ release: () => Promise<void> }>; describe?: ReadPort['describe']; read?: ReadPort['read'] } = {}) {
  const access = { assertFunctionRunAllowed: jest.fn(async () => ({ timezone: 'Europe/London', provider: 'not_configured' as const })) };
  const release = jest.fn(async () => undefined);
  const throttle = { admit: jest.fn(opts.admit ?? (async () => ({ release }))) };
  const port: ReadPort = { describe: jest.fn(opts.describe ?? (async () => null)), read: jest.fn(opts.read ?? (async () => ({ ok: false as const, reason: 'failed' as const }))) };
  const readPorts = { create: jest.fn(() => port) };
  const audit = { record: jest.fn(async () => opts.audited ?? true) };
  const runner: LogicFunctionRunner = {
    parse: jest.fn(() => ({ ok: true as const, program: PROGRAM })),
    parseInput: jest.fn((text: string) => ({ ok: true as const, value: JSON.parse(text) as unknown })),
    evaluate: jest.fn(opts.evaluate ?? (async (): Promise<RunResult> => ({ ok: true, value: { gross: 112 }, text: '{\n  "gross": 112\n}', outputBytes: 13, stats }))),
  };
  const permission = new LogicFunctionPermissionService(access as never, {} as never, {} as never);
  const drivers = { driver: jest.fn(() => (opts.disabled ? new DisabledLogicFunctionDriver() : new ExpressionLogicFunctionDriver(runner))) };
  const service = new LogicFunctionExecutorService(permission, throttle as never, readPorts as never, audit as never, drivers as never);
  return { service, access, throttle, release, readPorts, port, audit, runner, drivers };
}

describe('LogicFunctionExecutorService (one run: gate, limits, runner, audit)', () => {
  describe('gate (re-read for every run)', () => {
    it('passes the verified ids to the AI gate and returns the org timezone and the TRUTHFUL provider state', async () => {
      const { service, access } = make();
      const gate = await service.gate(ids);
      expect(access.assertFunctionRunAllowed).toHaveBeenCalledWith(ids);
      expect(gate).toEqual({ actor: { ...ids, timezone: 'Europe/London' }, provider: 'not_configured' });
    });

    it.each(['permission', 'eligibility', 'organisation_disabled', 'platform_disabled', 'session', 'account'])('an AI gate refusal (%s) is the uniform 404 LOGIC_FUNCTION_NOT_AVAILABLE', async (reason) => {
      const { service, access } = make();
      access.assertFunctionRunAllowed.mockRejectedValueOnce(new AiAccessRevokedError(reason));
      await expect(service.gate(ids)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    });

    it('a context without a workspace or a session is refused before any read', async () => {
      const { service, access } = make();
      await expect(service.gate({ ...ids, workspaceId: '' })).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
      await expect(service.gate({ ...ids, sessionId: '' })).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
      expect(access.assertFunctionRunAllowed).not.toHaveBeenCalled();
    });

    it('a role revoked between two runs applies on the second (nothing cached)', async () => {
      const { service, access } = make();
      await service.gate(ids);
      access.assertFunctionRunAllowed.mockRejectedValueOnce(new AiAccessRevokedError('permission'));
      await expect(service.gate(ids)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    });
  });

  describe('execute', () => {
    const gate = { actor: { ...ids, timezone: 'Europe/London' }, provider: 'available' as const };

    it('the disabled driver (platform AI off) refuses with the uniform 404 before any slot, read, runner call or audit', async () => {
      const { service, throttle, runner, audit, readPorts } = make({ disabled: true });
      await expect(service.execute(gate, program(), { text: '{}' }, meta)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
      expect(throttle.admit).not.toHaveBeenCalled();
      expect(readPorts.create).not.toHaveBeenCalled();
      expect(runner.parse).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('the driver is picked per run (an AI switch flipped off between two runs applies on the second)', async () => {
      const { service, drivers } = make();
      await service.execute(gate, program(), { text: '{}' }, meta);
      drivers.driver.mockReturnValueOnce(new DisabledLogicFunctionDriver());
      await expect(service.execute(gate, program(), { text: '{}' }, meta)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
      expect(drivers.driver).toHaveBeenCalledTimes(2);
    });

    it('redaction: a runner failure message carrying a path, URL or stack never leaves; READ_FAILED / INTERNAL get the fixed text', async () => {
      const { service } = make({ evaluate: async () => ({ ok: false, error: { code: 'TYPE_ERROR', message: 'bad at /srv/app/x.ts https://u:p@host/ \n    at foo (/srv/a.js:1:1)' }, stats }) });
      const out = await service.execute(gate, program(), { text: '{}' }, meta);
      expect(out.ok).toBe(false);
      expect(JSON.stringify(out)).not.toMatch(/srv|u:p@|at foo/);
      const failed = make({ evaluate: async () => ({ ok: false, error: { code: 'READ_FAILED', message: 'row 42 belongs to Jane' }, stats }) });
      expect(JSON.stringify(await failed.service.execute(gate, program(), { text: '{}' }, meta))).not.toContain('Jane');
    });

    it('runs the REAL runner output (never simulated), releases the lease, audits ids + outcome only', async () => {
      const { service, release, audit, runner, readPorts } = make();
      const out = await service.execute(gate, program(), { text: '{"hours":8,"rate":14}' }, { action: 'tested', trigger: 'test', functionId: 'f', version: 2 });
      expect(out).toMatchObject({ ok: true, value: { gross: 112 }, provider: 'available' });
      expect(runner.parseInput).toHaveBeenCalledWith('{"hours":8,"rate":14}', expect.objectContaining({ wallTimeMs: 300_000 > LOGIC_FUNCTION_SERVER_MAX_WALL_MS ? LOGIC_FUNCTION_SERVER_MAX_WALL_MS : 300_000 }));
      expect(readPorts.create).toHaveBeenCalledWith(gate.actor, null, expect.anything());
      expect(release).toHaveBeenCalledTimes(1);
      const entry = (audit.record.mock.calls[0] as unknown as [unknown, Record<string, unknown>])[1];
      expect(entry).toMatchObject({ action: 'tested', trigger: 'test', functionId: 'f', version: 2, outcome: 'ok' });
      expect(JSON.stringify(entry)).not.toMatch(/hours|rate|112|main/);
    });

    it('the read port is bound to the program\'s ONE statically named lookup', async () => {
      const { service, runner, readPorts } = make();
      (runner.parse as jest.Mock).mockReturnValueOnce({ ok: true, program: { ...PROGRAM, readLookup: 'find_shifts' } });
      await service.execute(gate, program(), { text: '{}' }, meta);
      expect(readPorts.create).toHaveBeenCalledWith(gate.actor, 'find_shifts', expect.anything());
    });

    it('a parse error returns the runner\'s first error with its line, reads nothing and still audits the failure', async () => {
      const { service, runner, readPorts, audit } = make();
      (runner.parse as jest.Mock).mockReturnValueOnce({ ok: false, errors: [{ code: 'UNSUPPORTED_SYNTAX', message: 'x', line: 3, column: 5 }] });
      const out = await service.execute(gate, program(), { text: '{}' }, meta);
      expect(out).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED_SYNTAX', line: 3, column: 5 } });
      expect(readPorts.create).not.toHaveBeenCalled();
      expect((audit.record.mock.calls[0] as unknown as [unknown, { outcome: string }])[1].outcome).toBe('UNSUPPORTED_SYNTAX');
    });

    it('invalid JSON input fails with the runner code before evaluation', async () => {
      const { service, runner } = make();
      (runner.parseInput as jest.Mock).mockReturnValueOnce({ ok: false, error: { code: 'INVALID_JSON', message: 'Enter valid JSON.' } });
      const out = await service.execute(gate, program(), { text: '{' }, meta);
      expect(out).toMatchObject({ ok: false, error: { code: 'INVALID_JSON' } });
      expect(runner.evaluate).not.toHaveBeenCalled();
    });

    it('oversized AI-tool input is INPUT_TOO_LARGE before the runner sees it', async () => {
      const { service, runner } = make();
      const out = await service.execute(gate, program(), { value: { text: 'x'.repeat(9_000) } }, meta);
      expect(out).toMatchObject({ ok: false, error: { code: 'INPUT_TOO_LARGE' } });
      expect(runner.evaluate).not.toHaveBeenCalled();
    });

    it('timeout: the wall-time signal aborts the run and the answer is TIMEOUT (draft untouched, nothing written)', async () => {
      const { service, audit, release } = make({
        evaluate: (_p, _i, _r, _l, signal) => new Promise<RunResult>((resolve) => signal!.addEventListener('abort', () => resolve({ ok: false, error: { code: 'ABORTED', message: 'x' }, stats }))),
      });
      const out = await service.execute(gate, program({ timeoutSeconds: 1 }), { text: '{}' }, meta);
      expect(out).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
      expect(out.durationMs).toBeGreaterThanOrEqual(900);
      expect(release).toHaveBeenCalled();
      expect((audit.record.mock.calls[0] as unknown as [unknown, { outcome: string }])[1].outcome).toBe('TIMEOUT');
    }, 5_000);

    it('timeout during a lookup: the caller gets TIMEOUT at once, but the lease is held until the DB read itself settles', async () => {
      // The REAL read port over the fake registry: the backing domain read never answers until the test says so (a
      // statement still running on PostgreSQL after the run's wall time).
      const built = buildRegistry();
      const tenant = { runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => Promise<unknown>) => fn({})) };
      const flags = { userHasPermissionTx: jest.fn(async () => true) };
      const readPorts = new LogicFunctionReadPortFactory(built.registry, new LogicFunctionPermissionService({} as never, tenant as never, flags as never));
      let settle!: (rows: unknown) => void;
      let started = false;
      built.svc.schedulingAssistant.assistantFindShifts = (() => {
        started = true;
        return new Promise((resolve) => (settle = resolve));
      }) as never;
      const release = jest.fn(async () => undefined);
      const audit = { record: jest.fn(async () => true) };
      const drivers = { driver: () => new ExpressionLogicFunctionDriver({ parse: jest.fn(), parseInput: (text: string) => ({ ok: true as const, value: JSON.parse(text) as unknown }), evaluate: jest.fn() }) };
      const service = new LogicFunctionExecutorService({} as never, { admit: async () => ({ release }) } as never, readPorts, audit as never, drivers as never);
      const guided = { lookup: 'find_shifts', dateFilter: 'today' as const, nameFilter: null, limit: 5 };
      const out = await service.execute(gate, program({ mode: 'guided', source: '', guided, timeoutSeconds: 1 }), { text: '{}' }, meta);
      expect(started).toBe(true);
      expect(out).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
      // The answer is back; the read is still running: the slot is NOT free yet.
      await new Promise((r) => setImmediate(r));
      expect(release).not.toHaveBeenCalled();
      settle({ shifts: [], listed: 0 });
      await new Promise((r) => setImmediate(r));
      expect(release).toHaveBeenCalledTimes(1);
    }, 5_000);

    it('timeout during a lookup whose read then FAILS: the lease is still freed once the read settles', async () => {
      const built = buildRegistry();
      const tenant = { runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => Promise<unknown>) => fn({})) };
      const flags = { userHasPermissionTx: jest.fn(async () => true) };
      const readPorts = new LogicFunctionReadPortFactory(built.registry, new LogicFunctionPermissionService({} as never, tenant as never, flags as never));
      let fail!: (e: unknown) => void;
      built.svc.schedulingAssistant.assistantFindShifts = (() => new Promise((_resolve, reject) => (fail = reject))) as never;
      const release = jest.fn(async () => undefined);
      const drivers = { driver: () => new ExpressionLogicFunctionDriver({ parse: jest.fn(), parseInput: (text: string) => ({ ok: true as const, value: JSON.parse(text) as unknown }), evaluate: jest.fn() }) };
      const service = new LogicFunctionExecutorService({} as never, { admit: async () => ({ release }) } as never, readPorts, { record: async () => true } as never, drivers as never);
      const guided = { lookup: 'find_shifts', dateFilter: 'today' as const, nameFilter: null, limit: 5 };
      expect(await service.execute(gate, program({ mode: 'guided', source: '', guided, timeoutSeconds: 1 }), { text: '{}' }, meta)).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
      expect(release).not.toHaveBeenCalled();
      fail(new Error('canceling statement due to statement timeout'));
      await new Promise((r) => setImmediate(r));
      expect(release).toHaveBeenCalledTimes(1);
    }, 5_000);

    it('a client cancel (external signal) aborts the run as ABORTED', async () => {
      const { service } = make({
        evaluate: (_p, _i, _r, _l, signal) => new Promise<RunResult>((resolve) => signal!.addEventListener('abort', () => resolve({ ok: false, error: { code: 'ABORTED', message: 'x' }, stats }))),
      });
      const c = new AbortController();
      const pending = service.execute(gate, program(), { text: '{}' }, meta, c.signal);
      setTimeout(() => c.abort(), 10);
      expect(await pending).toMatchObject({ ok: false, error: { code: 'ABORTED' } });
    });

    it('concurrency or rate overflow refuses the run (429) before the runner, with no audit of a run that never started', async () => {
      const { service, runner, audit } = make({ admit: async () => { throw new HttpException({ code: 'CONCURRENCY_LIMIT' }, 429); } });
      await expect(service.execute(gate, program(), { text: '{}' }, meta)).rejects.toBeInstanceOf(HttpException);
      expect(runner.evaluate).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('no unaudited data release: a successful run whose audit row failed is withheld (INTERNAL)', async () => {
      const { service } = make({ audited: false });
      const out = await service.execute(gate, program(), { text: '{}' }, meta);
      expect(out).toMatchObject({ ok: false, error: { code: 'INTERNAL' } });
      expect(JSON.stringify(out)).not.toContain('112');
    });

    it('a runner that throws (contract breach) is INTERNAL with no text, and the lease is still released', async () => {
      const { service, release } = make({ evaluate: async () => { throw new Error('secret detail'); } });
      const out = await service.execute(gate, program(), { text: '{}' }, meta);
      expect(out).toMatchObject({ ok: false, error: { code: 'INTERNAL' } });
      expect(JSON.stringify(out)).not.toContain('secret');
      expect(release).toHaveBeenCalled();
    });

    describe('guided mode', () => {
      const guided = { lookup: 'find_shifts', dateFilter: 'today' as const, nameFilter: null, limit: 5 };
      it('a lookup the actor may not use (flag removed) is READ_NOT_PERMITTED and nothing is read', async () => {
        const { service, port } = make();
        const out = await service.execute(gate, program({ mode: 'guided', source: '', guided }), { text: '{}' }, meta);
        expect(out).toMatchObject({ ok: false, error: { code: 'READ_NOT_PERMITTED' } });
        expect(port.read).not.toHaveBeenCalled();
      });
      it('reads the saved filters (input may override date / name only) and returns the real data', async () => {
        const { service, port } = make({ describe: async () => ({ name: 'find_shifts', params: [], fields: ['total'] }), read: async () => ({ ok: true, data: { total: 4 } }) });
        const out = await service.execute(gate, program({ mode: 'guided', source: '', guided: { ...guided, nameFilter: 'River' } }), { text: '{"date":"tomorrow"}' }, meta);
        expect(out).toMatchObject({ ok: true, value: { total: 4 } });
        expect((port.read as jest.Mock).mock.calls[0]!.slice(0, 2)).toEqual(['find_shifts', { date: 'tomorrow', name: 'River', limit: 5 }]);
      });
      it('a lookup that takes no limit (fill rate, venue summary, availability) is never sent one', async () => {
        for (const lookup of ['get_fill_rate', 'get_venue_summary', 'get_staff_availability']) {
          const { service, port } = make({ describe: async () => ({ name: lookup, params: [], fields: ['total'] }), read: async () => ({ ok: true, data: { total: 1 } }) });
          const out = await service.execute(gate, program({ mode: 'guided', source: '', guided: { ...guided, lookup } }), { text: '{}' }, meta);
          expect(out.ok).toBe(true);
          expect((port.read as jest.Mock).mock.calls[0]![1]).toEqual({ date: 'today' });
        }
      });
      it('any other input key or a non-string value is INVALID_PARAMETER', async () => {
        const { service, port } = make({ describe: async () => ({ name: 'find_shifts', params: [], fields: [] }) });
        for (const text of ['{"venueId":"x"}', '{"date":5}', '[]']) {
          const out = await service.execute(gate, program({ mode: 'guided', source: '', guided }), { text }, meta);
          expect(out.ok).toBe(false);
        }
        expect(port.read).not.toHaveBeenCalled();
      });
    });
  });

  it('TIMEOUT text shows the EFFECTIVE limit: the server cap when it is lower than the function timeout', () => {
    expect(timeoutFailure(300, effectiveWallMs(300))).toEqual({ code: 'TIMEOUT', message: "Stopped after 30 seconds: the server runs a function for at most 30 seconds (this function's timeout is 300 seconds)." });
    expect(timeoutFailure(5, effectiveWallMs(5))).toEqual({ code: 'TIMEOUT', message: "Stopped after 5 seconds: this function's timeout." });
  });

  it('effective wall time: the function timeout (1..900 s), capped by the server', () => {
    expect(effectiveWallMs(1)).toBe(1_000);
    expect(effectiveWallMs(900)).toBe(LOGIC_FUNCTION_SERVER_MAX_WALL_MS);
    expect(effectiveWallMs(0)).toBe(1_000);
    expect(effectiveWallMs(5.5)).toBe(1_000);
    expect(effectiveWallMs(10_000)).toBe(LOGIC_FUNCTION_SERVER_MAX_WALL_MS);
  });
});
