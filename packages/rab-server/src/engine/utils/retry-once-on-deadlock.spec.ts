import { isDeadlock, retryOnceOnDeadlock } from './retry-once-on-deadlock';

const deadlock = () => Object.assign(new Error('deadlock detected'), { code: '40P01' });

describe('retryOnceOnDeadlock (#557 delta review L2)', () => {
  it('a deadlock victim is run once more and its second answer is returned', async () => {
    const run = jest.fn().mockRejectedValueOnce(deadlock()).mockResolvedValueOnce('ok');
    await expect(retryOnceOnDeadlock(run)).resolves.toBe('ok');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('exactly one retry: a second deadlock is thrown unchanged', async () => {
    const second = deadlock();
    const run = jest.fn().mockRejectedValueOnce(deadlock()).mockRejectedValueOnce(second);
    await expect(retryOnceOnDeadlock(run)).rejects.toBe(second);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('any other error is thrown at once, never retried (a refusal is never re-attempted)', async () => {
    for (const error of [new Error('boom'), Object.assign(new Error('serialization'), { code: '40001' }), Object.assign(new Error('unique'), { code: '23505' })]) {
      const run = jest.fn().mockRejectedValueOnce(error).mockResolvedValueOnce('ok');
      await expect(retryOnceOnDeadlock(run)).rejects.toBe(error);
      expect(run).toHaveBeenCalledTimes(1);
    }
  });

  it('recognises the SQLSTATE on the error or on a TypeORM driverError', () => {
    expect(isDeadlock({ code: '40P01' })).toBe(true);
    expect(isDeadlock({ driverError: { code: '40P01' } })).toBe(true);
    expect(isDeadlock({ code: '40001' })).toBe(false);
    expect(isDeadlock(null)).toBe(false);
    expect(isDeadlock(undefined)).toBe(false);
  });
});
