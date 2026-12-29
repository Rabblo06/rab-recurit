import { ForbiddenException } from '@nestjs/common';

import { ManagerService } from '../services/manager.service';
import { StaffService } from '../../staff/services/staff.service';

/**
 * #557 delta review L4: an administrator's password reset (ManagerService / StaffService `resetPassword`, which call
 * `AccountLifecycleService.adminResetPassword` inside their transaction) locks the user row (lockLiveUser) and then the
 * open email-change request (the H124 A1 cancel), the reverse of confirm() and the two-factor reactions. A deadlock
 * victim is retried ONCE, as a fresh transaction; the step-up is not asked again; any other error is never retried.
 */
const CTX = { organisationId: 'o1', workspaceId: 'w1', userId: 'admin-1', role: 'manager', sessionId: 's1' };
const deadlock = () => Object.assign(new Error('deadlock detected'), { code: '40P01' });

function fakeWith(runner: 'runInTenantContext' | 'runInWorkspaceContext', outcomes: Array<Error | 'ok'>) {
  const run = jest.fn(async () => {
    const next = outcomes.shift();
    if (next instanceof Error) throw next;
    return undefined;
  });
  return { fake: { stepUpReauth: { assertRecentStepUp: jest.fn(async () => undefined) }, tenantContext: { [runner]: run } }, run };
}

describe.each([
  ['ManagerService.resetPassword', 'runInTenantContext' as const, (fake: unknown) => ManagerService.prototype.resetPassword.call(fake as ManagerService, CTX as never, 'p1')],
  ['StaffService.resetPassword', 'runInWorkspaceContext' as const, (fake: unknown) => StaffService.prototype.resetPassword.call(fake as StaffService, CTX as never, 'p1')],
])('%s: one retry on deadlock (#557 delta review L4)', (_name, runner, call) => {
  it('a deadlock victim is retried once as a fresh transaction; the step-up is asked once', async () => {
    const { fake, run } = fakeWith(runner, [deadlock(), 'ok']);
    await expect(call(fake)).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledTimes(2);
    expect(fake.stepUpReauth.assertRecentStepUp).toHaveBeenCalledTimes(1);
  });

  it('a second deadlock is thrown unchanged', async () => {
    const second = deadlock();
    const { fake, run } = fakeWith(runner, [deadlock(), second]);
    await expect(call(fake)).rejects.toBe(second);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('a refusal is never retried', async () => {
    const refusal = new ForbiddenException('Resetting passwords is not permitted.');
    const { fake, run } = fakeWith(runner, [refusal, 'ok']);
    await expect(call(fake)).rejects.toBe(refusal);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
