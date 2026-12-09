import { UnrecoverableError } from 'bullmq';

import { WorkspaceProvisioningWakeConsumer } from './workspace-provisioning-wake.processors';

/**
 * Idle-quiet G: the crewflow-workspace-provisioning consumer only WAKES the provisioning cycle. It never passes an id on
 * (the cycle re-reads every pending workspace itself) and fails a malformed payload closed, without waking anything.
 */
const ORG = '11111111-1111-4111-8111-111111111111';
const WS = '33333333-3333-4333-8333-333333333333';

function consumer(target?: { wake: jest.Mock }) {
  const deps = { get: () => ({ workspaceProvisioningWake: target }) };
  return new WorkspaceProvisioningWakeConsumer(deps as never);
}

describe('WorkspaceProvisioningWakeConsumer (idle-quiet G)', () => {
  it('a valid wake wakes the cycle once, with no argument (the ids select nothing)', async () => {
    const wake = jest.fn();
    await expect(consumer({ wake }).wake({ data: { organisationId: ORG, workspaceId: WS } } as never)).resolves.toEqual({ outcome: 'woken' });
    expect(wake).toHaveBeenCalledTimes(1);
    expect(wake).toHaveBeenCalledWith();
  });

  it.each<[string, unknown]>([
    ['no payload', undefined],
    ['an array', [ORG, WS]],
    ['a missing workspace', { organisationId: ORG }],
    ['a non-UUID workspace', { organisationId: ORG, workspaceId: 'workspace_abc' }],
    ['a non-UUID organisation', { organisationId: 'org-1', workspaceId: WS }],
    ['an extra key (a status, a schema name)', { organisationId: ORG, workspaceId: WS, schemaStatus: 'READY' }],
  ])('ABUSE: %s is failed closed (UnrecoverableError) and wakes nothing', async (_label, data) => {
    const wake = jest.fn();
    await expect(consumer({ wake }).wake({ data } as never)).rejects.toBeInstanceOf(UnrecoverableError);
    expect(wake).not.toHaveBeenCalled();
  });

  it('before main.ts points the target at the loops: nothing to wake, the job completes (the start-up cycle covers it)', async () => {
    await expect(consumer(undefined).wake({ data: { organisationId: ORG, workspaceId: WS } } as never)).resolves.toEqual({ outcome: 'not-ready' });
  });
});
