import { HttpException, ServiceUnavailableException } from '@nestjs/common';

import { LOGIC_FUNCTION_CONCURRENCY, LOGIC_FUNCTION_LEASE_TTL_MS, LOGIC_FUNCTION_RATE_ACTION } from '../../logic-function-executor/constants/execution.constants';
import { LogicFunctionConcurrencyException, LogicFunctionLimiterUnavailableException } from '../../logic-function-executor/exceptions/execution.exceptions';
import { LOGIC_FUNCTION_LEASE_SCRIPT, LogicFunctionExecutionThrottleService } from '../services/logic-function-execution-throttle.service';

const actor = { userId: 'user-1', organisationId: 'org-1' };

function make(evalImpl: (...args: unknown[]) => Promise<unknown>, rateImpl: () => Promise<void> = async () => undefined) {
  const evalMock = jest.fn(evalImpl);
  const zrem = jest.fn(async () => 1);
  const rate = { admit: jest.fn(rateImpl) };
  const service = new LogicFunctionExecutionThrottleService(rate as never, { client: { eval: evalMock, zrem } } as never, { get: () => 'test' } as never);
  return { service, evalMock, zrem, rate };
}

describe('LogicFunctionExecutionThrottleService (rate + concurrency, fail closed)', () => {
  it('debits the shared EXPENSIVE buckets first, then takes ONE lease in the actor and organisation sets (hashed keys)', async () => {
    const { service, evalMock, rate } = make(async () => [1, 0]);
    const lease = await service.admit(actor);
    expect(rate.admit).toHaveBeenCalledWith(LOGIC_FUNCTION_RATE_ACTION, actor);
    const [script, keyCount, userKey, orgKey, , ttl, perActor, perOrg] = evalMock.mock.calls[0]!;
    expect(script).toBe(LOGIC_FUNCTION_LEASE_SCRIPT);
    expect(keyCount).toBe(2);
    expect(userKey).toMatch(/^crewflow:test:logic-function-lease:user:[0-9a-f]{64}$/);
    expect(orgKey).toMatch(/^crewflow:test:logic-function-lease:organisation:[0-9a-f]{64}$/);
    expect(`${userKey}${orgKey}`).not.toContain('user-1');
    expect([ttl, perActor, perOrg]).toEqual([String(LOGIC_FUNCTION_LEASE_TTL_MS), String(LOGIC_FUNCTION_CONCURRENCY.perActor), String(LOGIC_FUNCTION_CONCURRENCY.perOrganisation)]);
    await lease.release();
    await lease.release();
  });

  it('a rate refusal (429) never takes a slot', async () => {
    const { service, evalMock } = make(async () => [1, 0], async () => { throw new HttpException('limited', 429); });
    await expect(service.admit(actor)).rejects.toBeInstanceOf(HttpException);
    expect(evalMock).not.toHaveBeenCalled();
  });

  it('concurrency overflow (actor or organisation set full) is a 429 CONCURRENCY_LIMIT', async () => {
    await expect(make(async () => [0, 1]).service.admit(actor)).rejects.toBeInstanceOf(LogicFunctionConcurrencyException);
    const error = (await make(async () => [0, 2]).service.admit(actor).catch((e: unknown) => e)) as HttpException;
    expect(error.getStatus()).toBe(429);
    expect(error.getResponse()).toMatchObject({ code: 'CONCURRENCY_LIMIT' });
  });

  it('fails closed: a Redis error or an unexpected reply is a 503, never allowed', async () => {
    await expect(make(async () => { throw new Error('redis://user:secret@host ECONNREFUSED'); }).service.admit(actor)).rejects.toBeInstanceOf(LogicFunctionLimiterUnavailableException);
    await expect(make(async () => 'OK').service.admit(actor)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('release removes exactly this lease from both sets (once); a failed release is harmless', async () => {
    const { service, zrem } = make(async () => [1, 0]);
    const lease = await service.admit(actor);
    await lease.release();
    expect(zrem).toHaveBeenCalledTimes(2);
    const [[k1, id1], [k2, id2]] = zrem.mock.calls as unknown as Array<[string, string]>;
    expect(k1).not.toBe(k2);
    expect(id1).toBe(id2);
    await lease.release();
    expect(zrem).toHaveBeenCalledTimes(2);
    const broken = make(async () => [1, 0]);
    broken.zrem.mockRejectedValue(new Error('down'));
    await expect((await broken.service.admit(actor)).release()).resolves.toBeUndefined();
  });

  it('the lease script never flushes, scans or touches a key it was not given', () => {
    expect(LOGIC_FUNCTION_LEASE_SCRIPT).not.toMatch(/FLUSH|KEYS\s*\(|SCAN|DEL\b/i);
    expect(LOGIC_FUNCTION_LEASE_SCRIPT.match(/KEYS\[(\d)\]/g)!.every((k) => k === 'KEYS[1]' || k === 'KEYS[2]')).toBe(true);
  });
});
