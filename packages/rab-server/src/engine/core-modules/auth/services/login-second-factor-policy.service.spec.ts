import { EnvironmentService } from '../../environment/environment.service';
import { TenantContextService } from '../../tenant/tenant-context.service';
import { OrganisationTwoFactorRequirementStore, PendingOrganisationTwoFactorRequirementStore } from '../two-factor/two-factor-stores';
import { LoginSecondFactorPolicyService, SecondFactorSubject } from './login-second-factor-policy.service';

/** The pending store (TW-2 not migrated yet) — every organisation reads "not required". */
const pendingStore = new PendingOrganisationTwoFactorRequirementStore();
const switchStore = (value: boolean): OrganisationTwoFactorRequirementStore => ({ read: jest.fn(async () => value), readForShare: jest.fn(async () => value), write: jest.fn() });

function policyWith(flags: Record<string, unknown>, facts: { totpEnabled: boolean; isInitialManager: boolean }, store: OrganisationTwoFactorRequirementStore = pendingStore) {
  const env = { get: (key: string) => flags[key] ?? (key === 'AUTH_MFA_MOBILE_POLICY' ? 'exempt' : false) } as unknown as EnvironmentService;
  const manager = {
    query: jest.fn(async (sql: string) => (sql.includes('totp_enabled') ? [{ totp_enabled: facts.totpEnabled }] : facts.isInitialManager ? [{ '?column?': 1 }] : [])),
  };
  const tenant = { runInTenantContext: jest.fn(async (_ctx: unknown, run: (m: typeof manager) => unknown) => run(manager)) } as unknown as TenantContextService;
  return new LoginSecondFactorPolicyService(env, tenant, store);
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

describe('LoginSecondFactorPolicyService (wave 4)', () => {
  it("defaults: nobody is enforced, an un-enrolled account answers 'none' (no lockout on deploy)", async () => {
    const policy = policyWith({}, { totpEnabled: false, isInitialManager: true });
    for (const roles of [['ceo'], ['manager'], ['org_admin'], ['custom_x']]) {
      expect(await policy.requirementFor(subject({ roles, isPlatformAdmin: true }))).toBe('none');
    }
  });

  it("an ENROLLED account is always 'verify' on web, whatever the flags", async () => {
    expect(await policyWith({}, { totpEnabled: true, isInitialManager: false }).requirementFor(subject())).toBe('verify');
  });

  it.each([
    ['AUTH_MFA_ENFORCE_PLATFORM_ADMIN', subject({ isPlatformAdmin: true, roles: [] }), false],
    ['AUTH_MFA_ENFORCE_ORGANISATION_OWNER', subject({ roles: ['ceo'] }), false],
    ['AUTH_MFA_ENFORCE_INITIAL_MANAGER', subject({ roles: ['manager'] }), true],
    ['AUTH_MFA_ENFORCE_OTHER_WEB_USERS', subject({ roles: ['custom_ops'] }), false],
  ])("%s → 'enroll' for that class only", async (flag, who, initial) => {
    expect(await policyWith({ [flag]: true }, { totpEnabled: false, isInitialManager: initial }).requirementFor(who)).toBe('enroll');
    // The same flag does not reach an unrelated identity (a plain staff member).
    expect(await policyWith({ [flag]: true }, { totpEnabled: false, isInitialManager: false }).requirementFor(subject({ roles: ['staff'], applicationTarget: 'manager_web' }))).toBe('none');
  });

  it("STEP 1 (abuse): an ENROLLED staff / venue manager is 'verify' on every mobile target, under every AUTH_MFA_MOBILE_POLICY value", async () => {
    const enrolled = { totpEnabled: true, isInitialManager: false };
    for (const policy of ['exempt', 'require']) {
      for (const [roles, applicationTarget] of [
        [['staff'], 'staff_app'],
        [['venue_manager'], 'venue_manager_app'],
        [['staff', 'venue_manager'], 'venue_manager_app'],
        [['staff', 'venue_manager'], 'staff_app'],
        [['staff'], 'manager_web'],
      ] as Array<[string[], SecondFactorSubject['applicationTarget']]>) {
        expect(await policyWith({ AUTH_MFA_MOBILE_POLICY: policy }, enrolled).requirementFor(subject({ roles, applicationTarget }))).toBe('verify');
      }
    }
  });

  it("the mobile exemption only suppresses forced ENROLMENT of the workforce ('exempt'); 'require' lets the flags reach them", async () => {
    const none = { totpEnabled: false, isInitialManager: false };
    const flags = { AUTH_MFA_ENFORCE_OTHER_WEB_USERS: true, AUTH_MFA_ENFORCE_PLATFORM_ADMIN: true, AUTH_MFA_ENFORCE_ORGANISATION_OWNER: true, AUTH_MFA_ENFORCE_INITIAL_MANAGER: true };
    // Exempt (default): no enforced class matches pure workforce roles anyway, and the exemption answers 'none' first.
    expect(await policyWith(flags, none).requirementFor(subject({ roles: ['staff'], applicationTarget: 'staff_app' }))).toBe('none');
    // Not enrolled + no flag: nobody is forced, whatever the policy value.
    expect(await policyWith({ AUTH_MFA_MOBILE_POLICY: 'require' }, none).requirementFor(subject({ roles: ['venue_manager'], applicationTarget: 'venue_manager_app' }))).toBe('none');
  });

  it('fails closed: a DB error on a staff mobile sign-in propagates (it used to skip the lookup and answer none)', async () => {
    const env = { get: (key: string) => (key === 'AUTH_MFA_MOBILE_POLICY' ? 'exempt' : false) } as unknown as EnvironmentService;
    const tenant = { runInTenantContext: async () => { throw new Error('db down'); } } as unknown as TenantContextService;
    await expect(new LoginSecondFactorPolicyService(env, tenant, pendingStore).requirementFor(subject({ roles: ['staff'], applicationTarget: 'staff_app' }))).rejects.toThrow('db down');
  });

  it.each([
    ['a manager', { roles: ['manager'] }],
    ['a CEO', { roles: ['ceo'] }],
    ['an org admin', { roles: ['org_admin'] }],
    ['a manager who is also staff', { roles: ['staff', 'manager'] }],
    ['a custom-role member', { roles: ['custom_ops'] }],
    ['a platform admin with workforce roles', { roles: ['staff'], isPlatformAdmin: true }],
    ['a platform admin with no role', { roles: [], isPlatformAdmin: true }],
    ['an identity with no role at all', { roles: [] }],
  ] as Array<[string, Partial<SecondFactorSubject>]>)("ABUSE (M10-1): %s on a mobile target is NOT exempt — enrolled ⇒ 'verify'", async (_label, who) => {
    const enrolled = { totpEnabled: true, isInitialManager: false };
    for (const applicationTarget of ['staff_app', 'venue_manager_app'] as const) {
      expect(await policyWith({}, enrolled).requirementFor(subject({ ...who, applicationTarget }))).toBe('verify');
    }
  });

  it("ABUSE (M10-1): an ENFORCED higher-tier identity without a factor gets 'enroll' on mobile (never a silent password-only session)", async () => {
    const none = { totpEnabled: false, isInitialManager: true };
    expect(await policyWith({ AUTH_MFA_ENFORCE_INITIAL_MANAGER: true }, none).requirementFor(subject({ roles: ['manager'], applicationTarget: 'staff_app' }))).toBe('enroll');
    expect(await policyWith({ AUTH_MFA_ENFORCE_PLATFORM_ADMIN: true }, none).requirementFor(subject({ roles: [], isPlatformAdmin: true, applicationTarget: 'venue_manager_app' }))).toBe('enroll');
    // Un-enforced, un-enrolled manager on mobile: nothing to verify, no lockout.
    expect(await policyWith({}, { totpEnabled: false, isInitialManager: false }).requirementFor(subject({ roles: ['manager'], applicationTarget: 'staff_app' }))).toBe('none');
    // Web enforcement never reaches the workforce on mobile.
    expect(await policyWith({ AUTH_MFA_ENFORCE_OTHER_WEB_USERS: true }, { totpEnabled: false, isInitialManager: false }).requirementFor(subject({ roles: ['venue_manager'], applicationTarget: 'venue_manager_app' }))).toBe('none');
  });

  it('fails closed: an account invisible in its own tenant context is an error, never "none"', async () => {
    const env = { get: () => false } as unknown as EnvironmentService;
    const tenant = { runInTenantContext: async (_c: unknown, run: (m: { query: () => Promise<unknown[]> }) => unknown) => run({ query: async () => [] }) } as unknown as TenantContextService;
    await expect(new LoginSecondFactorPolicyService(env, tenant, pendingStore).requirementFor(subject())).rejects.toThrow();
  });

  describe("PR 4: the organisation's \"Require two-factor\" switch (OR-ed with the env flags)", () => {
    const none = { totpEnabled: false, isInitialManager: false };

    it("the PENDING store (TW-2 not migrated) never reads as required: 'none' and not enforced for every role, flags off", async () => {
      for (const who of [subject(), subject({ roles: ['ceo'] }), subject({ roles: [], isPlatformAdmin: true }), subject({ roles: ['staff'], applicationTarget: 'staff_app' })]) {
        const policy = policyWith({}, none);
        expect(await policy.requirementFor(who)).toBe('none');
        expect(await policy.isEnforced(who)).toBe(false);
      }
      expect(await pendingStore.read()).toBe(false);
    });

    it("switch on → an un-enrolled web member gets 'enroll' and is enforced (turning MFA off then signs out everywhere, H67 2a)", async () => {
      for (const roles of [['manager'], ['ceo'], ['org_admin'], ['custom_ops'], ['staff']]) {
        const policy = policyWith({}, none, switchStore(true));
        expect(await policy.requirementFor(subject({ roles }))).toBe('enroll');
        expect(await policy.isEnforced(subject({ roles }))).toBe(true);
      }
    });

    it("switch on and already enrolled → 'verify'", async () => {
      expect(await policyWith({}, { totpEnabled: true, isInitialManager: false }, switchStore(true)).requirementFor(subject())).toBe('verify');
    });

    it("switch off → 'none'; the env flags still apply on their own (OR, until their retirement PR)", async () => {
      expect(await policyWith({}, none, switchStore(false)).requirementFor(subject())).toBe('none');
      expect(await policyWith({ AUTH_MFA_ENFORCE_OTHER_WEB_USERS: true }, none, switchStore(false)).requirementFor(subject())).toBe('enroll');
    });

    it("H67 (1a): the switch covers EVERYONE — staff and Venue Managers on the phones are not exempt from it", async () => {
      for (const [roles, applicationTarget] of [[['staff'], 'staff_app'], [['venue_manager'], 'venue_manager_app'], [['staff', 'venue_manager'], 'staff_app'], [['manager'], 'staff_app']] as const) {
        for (const policyValue of ['exempt', 'require']) {
          const policy = policyWith({ AUTH_MFA_MOBILE_POLICY: policyValue }, none, switchStore(true));
          expect(await policy.requirementFor(subject({ roles: [...roles], applicationTarget }))).toBe('enroll');
        }
      }
    });

    it("the mobile-workforce exemption still applies to the retiring env flags only (switch off)", async () => {
      const flag = { AUTH_MFA_ENFORCE_OTHER_WEB_USERS: true };
      expect(await policyWith(flag, none, switchStore(false)).requirementFor(subject({ roles: ['staff'], applicationTarget: 'staff_app' }))).toBe('none');
      expect(await policyWith(flag, none, switchStore(false)).requirementFor(subject({ roles: ['manager'], applicationTarget: 'staff_app' }))).toBe('enroll');
    });

    it('the switch is read for the subject organisation, in its own tenant context', async () => {
      const store = switchStore(true);
      await policyWith({}, none, store).requirementFor(subject({ organisationId: 'org-x' }));
      expect(store.read).toHaveBeenCalledWith(expect.anything(), 'org-x');
    });

    it('enrolmentCouldFollowFactorRemoval: a superset — the switch OR any env flag, whatever the roles', async () => {
      const manager = {} as never;
      expect(await policyWith({}, none).enrolmentCouldFollowFactorRemoval(manager, 'o')).toEqual({ organisationRequiresTwoFactor: false, enrolmentCouldFollow: false });
      expect(await policyWith({}, none, switchStore(true)).enrolmentCouldFollowFactorRemoval(manager, 'o')).toEqual({ organisationRequiresTwoFactor: true, enrolmentCouldFollow: true });
      for (const flag of ['AUTH_MFA_ENFORCE_PLATFORM_ADMIN', 'AUTH_MFA_ENFORCE_ORGANISATION_OWNER', 'AUTH_MFA_ENFORCE_INITIAL_MANAGER', 'AUTH_MFA_ENFORCE_OTHER_WEB_USERS']) {
        expect(await policyWith({ [flag]: true }, none).enrolmentCouldFollowFactorRemoval(manager, 'o')).toEqual({ organisationRequiresTwoFactor: false, enrolmentCouldFollow: true });
      }
    });

    it('fails closed: a store error propagates (no session on an unknown requirement)', async () => {
      const failing: OrganisationTwoFactorRequirementStore = { read: jest.fn(async () => { throw new Error('store down'); }), readForShare: jest.fn(), write: jest.fn() };
      await expect(policyWith({}, none, failing).requirementFor(subject())).rejects.toThrow('store down');
    });
  });
});
