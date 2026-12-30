import { TenantContextService } from '../../tenant/tenant-context.service';
import { ApplicationTarget } from '../application-access';
import { OrganisationTwoFactorRequirementStore, PendingOrganisationTwoFactorRequirementStore } from '../two-factor/two-factor-stores';
import { LoginSecondFactorPolicyService, SecondFactorSubject } from './login-second-factor-policy.service';

/**
 * Owner rules R.1 (26 Dec 21:00): two-factor is optional for everyone, platform administrators included; the only
 * requirement is the organisation's "Require two-factor" switch; an enrolled factor is always verified.
 */
const pendingStore = new PendingOrganisationTwoFactorRequirementStore();
const switchStore = (value: boolean): OrganisationTwoFactorRequirementStore => ({ read: jest.fn(async () => value), readForShare: jest.fn(async () => value), write: jest.fn() });

function policyWith(facts: { totpEnabled: boolean }, store: OrganisationTwoFactorRequirementStore = pendingStore, opts: { userVisible?: boolean; dbDown?: boolean } = {}) {
  const manager = {
    query: jest.fn(async (sql: string) => {
      if (opts.dbDown) throw new Error('db down');
      if (sql.includes('totp_enabled')) return opts.userVisible === false ? [] : [{ totp_enabled: facts.totpEnabled }];
      return [];
    }),
  };
  const contexts: unknown[] = [];
  const tenant = {
    runInTenantContext: jest.fn(async (ctx: unknown, run: (m: typeof manager) => unknown) => (contexts.push(ctx), run(manager))),
  } as unknown as TenantContextService;
  return { policy: new LoginSecondFactorPolicyService(tenant, store), manager, contexts };
}

const subject = (over: Partial<SecondFactorSubject> = {}): SecondFactorSubject => ({
  userId: 'u',
  organisationId: 'o',
  workspaceId: 'w',
  roles: ['manager'],
  isPlatformAdmin: false,
  applicationTarget: 'manager_web',
  ...over,
});

const EVERYONE: Array<[string, Partial<SecondFactorSubject>]> = [
  ['a platform administrator', { roles: [], isPlatformAdmin: true }],
  ['a CEO', { roles: ['ceo'] }],
  ['a manager', { roles: ['manager'] }],
  ['a custom role', { roles: ['custom_x'] }],
  ['staff on the staff app', { roles: ['staff'], applicationTarget: 'staff_app' as ApplicationTarget }],
  ['a Venue Manager on the phone', { roles: ['venue_manager'], applicationTarget: 'venue_manager_app' as ApplicationTarget }],
];

describe('LoginSecondFactorPolicyService (owner rules R.1)', () => {
  it.each(EVERYONE)("R.1: two-factor is optional — %s without a factor and the switch off answers 'none'", async (_l, over) => {
    expect(await policyWith({ totpEnabled: false }, switchStore(false)).policy.requirementFor(subject(over))).toBe('none');
  });

  it.each(EVERYONE)("ABUSE: %s WITH a factor is always 'verify', switch on or off (nothing downgrades an enrolled account)", async (_l, over) => {
    for (const on of [false, true]) expect(await policyWith({ totpEnabled: true }, switchStore(on)).policy.requirementFor(subject(over))).toBe('verify');
  });

  it.each(EVERYONE)("the switch covers everyone (H67 1a): %s without a factor gets 'enroll' while it is on", async (_l, over) => {
    expect(await policyWith({ totpEnabled: false }, switchStore(true)).policy.requirementFor(subject(over))).toBe('enroll');
  });

  it("the PENDING store (TW-2 not migrated) never reads as required: 'none'", async () => {
    expect(await policyWith({ totpEnabled: false }).policy.requirementFor(subject({ roles: ['ceo'], isPlatformAdmin: true }))).toBe('none');
  });

  it('the switch is read for the subject organisation, in its own tenant context', async () => {
    const store = switchStore(true);
    const { policy, contexts } = policyWith({ totpEnabled: false }, store);
    await policy.requirementFor(subject({ organisationId: 'org-9', userId: 'user-9' }));
    expect(store.read).toHaveBeenCalledWith(expect.anything(), 'org-9');
    expect(contexts).toEqual([{ organisationId: 'org-9', workspaceId: 'w', userId: 'user-9', role: '' }]);
  });

  it('enrolmentCouldFollowFactorRemoval: exactly the organisation switch', async () => {
    for (const on of [false, true]) {
      const { policy } = policyWith({ totpEnabled: false }, switchStore(on));
      expect(await policy.enrolmentCouldFollowFactorRemoval({} as never, 'o')).toEqual({ organisationRequiresTwoFactor: on, enrolmentCouldFollow: on });
    }
  });

  it('fails closed: a DB error propagates (no session on an unknown requirement)', async () => {
    await expect(policyWith({ totpEnabled: false }, pendingStore, { dbDown: true }).policy.requirementFor(subject({ roles: ['staff'], applicationTarget: 'staff_app' }))).rejects.toThrow('db down');
  });

  it('fails closed: an account invisible in its own tenant context is an error, never "none"', async () => {
    await expect(policyWith({ totpEnabled: false }, pendingStore, { userVisible: false }).policy.requirementFor(subject())).rejects.toThrow(/not visible/);
  });

  it('fails closed: a store error propagates', async () => {
    const failing: OrganisationTwoFactorRequirementStore = { read: jest.fn(async () => { throw new Error('store down'); }), readForShare: jest.fn(), write: jest.fn() };
    await expect(policyWith({ totpEnabled: false }, failing).policy.requirementFor(subject())).rejects.toThrow('store down');
  });
});
