import { DEFAULT_LIMITS } from '../../runner/runner.contract';
import { DisabledLogicFunctionDriver, LogicFunctionDriverDisabledError } from '../disabled.driver';
import { ExpressionLogicFunctionDriver } from '../expression.driver';
import { LogicFunctionDriverService } from '../services/logic-function-driver.service';
import { LogicFunctionLookupsService } from '../../logic-function-permission/services/logic-function-lookups.service';
import { LogicFunctionNotAvailableException } from '../../logic-function-executor/exceptions/execution.exceptions';
import type { LogicFunctionRunner } from '../interfaces/logic-function-runner.port';

function runner(): LogicFunctionRunner & { [k: string]: jest.Mock } {
  return {
    parse: jest.fn(() => ({ ok: false as const, errors: [] })),
    parseInput: jest.fn(() => ({ ok: true as const, value: {} })),
    evaluate: jest.fn(async () => ({ ok: true as const, value: 1, text: '1', outputBytes: 1, stats: { steps: 1, durationMs: 1, readCalls: 0 } })),
  } as never;
}

describe('logic-function drivers (Twenty driver pattern; no user code ever executed)', () => {
  it('the platform AI switch picks the driver PER RUN: off → disabled, on → expression; a config error → disabled', () => {
    const config = { enabled: false };
    const r = runner();
    const service = new LogicFunctionDriverService(config as never, r);
    expect(service.driver().kind).toBe('disabled');
    config.enabled = true;
    expect(service.driver().kind).toBe('expression');
    const broken = new LogicFunctionDriverService(
      {
        get enabled(): boolean {
          throw new Error('env');
        },
      } as never,
      r,
    );
    expect(broken.driver().kind).toBe('disabled');
  });

  it('the disabled driver parses, reads and evaluates nothing', async () => {
    const d = new DisabledLogicFunctionDriver();
    expect(() => d.parse()).toThrow(LogicFunctionDriverDisabledError);
    expect(() => d.parseInput()).toThrow(LogicFunctionDriverDisabledError);
    await expect(d.evaluate()).rejects.toBeInstanceOf(LogicFunctionDriverDisabledError);
  });

  it('the expression driver only delegates to the safe runner, with the limits and signal it was given', async () => {
    const r = runner();
    const d = new ExpressionLogicFunctionDriver(r);
    const signal = new AbortController().signal;
    d.parse('src', DEFAULT_LIMITS);
    d.parseInput('{}', DEFAULT_LIMITS);
    await d.evaluate({} as never, {}, {} as never, DEFAULT_LIMITS, signal);
    expect(r.parse).toHaveBeenCalledWith('src', DEFAULT_LIMITS);
    expect(r.parseInput).toHaveBeenCalledWith('{}', DEFAULT_LIMITS);
    expect(r.evaluate).toHaveBeenCalledWith({}, {}, {}, DEFAULT_LIMITS, signal);
  });
});

describe('LogicFunctionLookupsService (Guided picker; no model needed)', () => {
  const ctx = { organisationId: '11111111-1111-4111-8111-111111111111', workspaceId: '22222222-2222-4222-8222-222222222222', userId: '33333333-3333-4333-8333-333333333333', sessionId: '44444444-4444-4444-8444-444444444444' };

  it('gates first, then lists the lookups whose backing tool flag is held now', async () => {
    const gate = { actor: { ...ctx, timezone: 'Europe/London' }, provider: 'not_configured' };
    const permission = { assertCanRun: jest.fn(async () => gate), permittedLookups: jest.fn(async () => [{ name: 'find_shifts', label: 'List shifts', fields: ['total'], nameFilter: true, limit: true }]) };
    const registry = { readLookup: jest.fn(() => ({ permission: 'schedule.view' })) };
    const service = new LogicFunctionLookupsService(permission as never, registry as never);
    expect(await service.permitted(ctx as never)).toEqual({ lookups: [{ name: 'find_shifts', label: 'List shifts', fields: ['total'], nameFilter: true, limit: true }] });
    expect(permission.assertCanRun).toHaveBeenCalledWith(ctx);
    const flagOf = (permission.permittedLookups.mock.calls[0] as unknown as [unknown, (n: string) => unknown])[1];
    expect(flagOf('find_shifts')).toBe('schedule.view');
  });

  it('a refused gate or an Inspect session is the uniform 404, and nothing is listed', async () => {
    const permission = { assertCanRun: jest.fn(async () => Promise.reject(new LogicFunctionNotAvailableException())), permittedLookups: jest.fn() };
    const service = new LogicFunctionLookupsService(permission as never, { readLookup: jest.fn() } as never);
    await expect(service.permitted(ctx as never)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    await expect(service.permitted({ ...ctx, inspectedBy: '55555555-5555-4555-8555-555555555555' } as never)).rejects.toBeInstanceOf(LogicFunctionNotAvailableException);
    expect(permission.permittedLookups).not.toHaveBeenCalled();
  });
});
