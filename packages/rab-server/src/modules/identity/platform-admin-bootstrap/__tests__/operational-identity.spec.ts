import type { EntityManager } from 'typeorm';

import {
  registerUserSessionCacheInvalidator,
  unregisterUserSessionCacheInvalidator,
  type UserSessionCacheInvalidator,
} from '../../../../engine/core-modules/auth/services/user-session-cache-invalidation';
import { ManagerProfile } from '../../../manager/entities/manager-profile.entity';
import { Role } from '../../entities';
import { ensureOperationalIdentity } from '../services/operational-identity';

/**
 * §7 session-cache write-path census: `ensureOperationalIdentity` writes `user_role` (and `role_permission` for a new CEO
 * role), both inputs of the cached sign-in snapshot, so it deletes the user's cached entries after the commit.
 */
describe('ensureOperationalIdentity — session cache', () => {
  const afterCommit = jest.fn();
  const invalidator: UserSessionCacheInvalidator = { afterCommit };

  beforeEach(() => {
    afterCommit.mockReset();
    registerUserSessionCacheInvalidator(invalidator);
  });
  afterEach(() => unregisterUserSessionCacheInvalidator(invalidator));

  function fakeManager(existingProfile: boolean): EntityManager {
    return {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === ManagerProfile) return existingProfile ? { id: 'mp-1' } : null;
        if (entity === Role) return { id: 'role-ceo' };
        return null;
      }),
      insert: jest.fn(async () => ({ identifiers: [] })),
    } as unknown as EntityManager;
  }

  it('deletes the cached entries of the user after granting the operational identity', async () => {
    const manager = fakeManager(false);
    await expect(ensureOperationalIdentity(manager, 'org-1', 'user-1')).resolves.toBe(true);
    expect(afterCommit).toHaveBeenCalledTimes(1);
    expect(afterCommit).toHaveBeenCalledWith(manager, { kind: 'user', userId: 'user-1' }, 'operational_identity_granted');
  });

  it('changes nothing and deletes nothing when the user already has a manager profile', async () => {
    const manager = fakeManager(true);
    await expect(ensureOperationalIdentity(manager, 'org-1', 'user-1')).resolves.toBe(false);
    expect(manager.insert).not.toHaveBeenCalled();
    expect(afterCommit).not.toHaveBeenCalled();
  });
});
