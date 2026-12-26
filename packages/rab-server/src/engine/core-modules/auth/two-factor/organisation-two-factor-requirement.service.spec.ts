import { ForbiddenException, HttpException } from '@nestjs/common';

import { AuditAction, AuditService } from '../../audit/audit.service';
import { PlatformAdminService } from '../../platform-admin/platform-admin.service';
import { AuthContext } from '../../tenant/auth-context.interface';
import { TenantContextService } from '../../tenant/tenant-context.service';
import { SecurityVersionService } from '../services/security-version.service';
import { StepUpReauthService } from '../services/step-up-reauth.service';
import { ORGANISATION_CEO_CHECK_SQL } from './organisation-ceo';
import { OrganisationTwoFactorRequirementService } from './organisation-two-factor-requirement.service';
import { OrganisationTwoFactorRequirementStore, PendingIssuedRecoveryCodeStore, PendingOrganisationTwoFactorRequirementStore, TWO_FACTOR_SETTING_UNAVAILABLE } from './two-factor-stores';

/**
 * PR 4 (API contract C5): the organisation's "Require two-factor" switch. Layer 2 lives in the service, so every denial
 * is asserted on the SERVICE called directly (no guard in front). The CEO definition itself (an archived profile, a role
 * key mismatch, another organisation) is a real-database matter: see
 * __tests__/integration/two-factor-requirement-and-issued-codes.integration.spec.ts.
 */
const ORG = '00000000-0000-4000-8000-0000000c0001';
const OTHER_ORG = '00000000-0000-4000-8000-0000000c0002';
const CEO = '00000000-0000-4000-8000-0000000c0003';

function harness(opts: { isCeo?: boolean; isAdmin?: boolean; store?: OrganisationTwoFactorRequirementStore; auditFails?: boolean; noStepUp?: boolean } = {}) {
  const boundContexts: unknown[] = [];
  const manager = {
    query: jest.fn(async (sql: string) => (sql === ORGANISATION_CEO_CHECK_SQL ? [{ is_ceo: opts.isCeo === true }] : [])),
  };
  const tenantContext = {
    runInTenantContext: jest.fn(async (ctx: unknown, fn: (m: unknown) => unknown) => {
      boundContexts.push(ctx);
      return fn(manager);
    }),
  } as unknown as TenantContextService;
  const audit = {
    record: jest.fn(async () => {
      if (opts.auditFails) throw new Error('audit insert failed');
    }),
  };
  const platformAdmin = { isPlatformAdminTx: jest.fn(async () => opts.isAdmin === true) };
  const securityVersion = { bumpOrganisation: jest.fn(async () => undefined) };
  const store = opts.store ?? new PendingOrganisationTwoFactorRequirementStore();
  const stepUp = {
    assertRecentStepUp: jest.fn(async () => {
      if (opts.noStepUp) throw new ForbiddenException({ code: 'STEP_UP_REQUIRED', mfa: true });
    }),
  };
  const service = new OrganisationTwoFactorRequirementService(
    tenantContext,
    audit as unknown as AuditService,
    platformAdmin as unknown as PlatformAdminService,
    securityVersion as unknown as SecurityVersionService,
    store,
    stepUp as unknown as StepUpReauthService,
  );
  return { service, manager, audit, platformAdmin, securityVersion, boundContexts, stepUp };
}

function fakeStore(initial: boolean, visible = true) {
  let value = initial;
  return {
    read: jest.fn(async () => value),
    write: jest.fn(async (_m: unknown, _org: string, next: boolean) => {
      if (!visible) return null;
      const previous = value;
      value = next;
      return { previous };
    }),
    get value() {
      return value;
    },
  };
}

const ctx = (over: Partial<AuthContext> = {}): AuthContext => ({ organisationId: ORG, workspaceId: null, userId: CEO, role: 'ceo', ...over });

async function status(run: () => Promise<unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    await run();
    return { status: 200, body: {} };
  } catch (error) {
    if (error instanceof HttpException) return { status: error.getStatus(), body: error.getResponse() as Record<string, unknown> };
    return { status: -1, body: { message: (error as Error).message } };
  }
}

describe('pending stores (until the TW-2 / TW-5 migrations, H68)', () => {
  it('the switch never reads as required, and a write answers 503 and changes nothing', async () => {
    const store = new PendingOrganisationTwoFactorRequirementStore();
    expect(await store.read()).toBe(false);
    const res = await status(() => store.write());
    expect(res).toMatchObject({ status: 503, body: { code: TWO_FACTOR_SETTING_UNAVAILABLE } });
  });

  it('no issued code ever exists; issuing answers 503', async () => {
    const store = new PendingIssuedRecoveryCodeStore();
    expect(await store.findRedeemable()).toBeNull();
    expect(await store.consume()).toBe(false);
    expect(await store.revokeAllForUser()).toBe(0);
    expect(await status(() => store.issue())).toMatchObject({ status: 503, body: { code: 'MFA_RECOVERY_ISSUE_UNAVAILABLE' } });
  });
});

describe('OrganisationTwoFactorRequirementService', () => {
  describe('the CEO route (setAsCeo)', () => {
    it.each([
      ['a manager (not the CEO)', { role: 'manager' }],
      ['an org admin', { role: 'org_admin' }],
      ['a member holding every flag', { role: 'custom_all' }],
      ['a platform administrator signed in to the organisation', { role: '' }],
    ])('ABUSE: %s gets 403 FORBIDDEN from the service itself; nothing is written or audited', async (_label, over) => {
      const store = fakeStore(false);
      const h = harness({ isCeo: false, isAdmin: true, store });
      const res = await status(() => h.service.setAsCeo(ctx(over), true));
      expect(res).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
      expect(store.write).not.toHaveBeenCalled();
      expect(store.value).toBe(false);
      expect(h.audit.record).not.toHaveBeenCalled();
      expect(h.securityVersion.bumpOrganisation).not.toHaveBeenCalled();
    });

    it('the CEO check is the two-part definition (live CEO profile AND role key ceo), run for the session user and organisation', async () => {
      expect(ORGANISATION_CEO_CHECK_SQL).toMatch(/mp\.type = 'ceo' AND mp\.archived_at IS NULL/);
      expect(ORGANISATION_CEO_CHECK_SQL).toMatch(/r\.key = 'ceo'/);
      expect(ORGANISATION_CEO_CHECK_SQL).toMatch(/\)\s*AND EXISTS \(/);
      const h = harness({ isCeo: true, store: fakeStore(false) });
      await h.service.setAsCeo(ctx(), true);
      expect(h.manager.query).toHaveBeenCalledWith(ORGANISATION_CEO_CHECK_SQL, [CEO, ORG]);
    });

    it('the CEO turns it on: written for the SESSION organisation, audited with previous/next/changed/via, version bumped', async () => {
      const store = fakeStore(false);
      const h = harness({ isCeo: true, store });
      expect(await h.service.setAsCeo(ctx(), true)).toEqual({ twoFactorRequired: true });
      expect(store.write).toHaveBeenCalledWith(expect.anything(), ORG, true);
      expect(h.boundContexts[0]).toMatchObject({ organisationId: ORG, userId: CEO });
      expect(h.audit.record).toHaveBeenCalledWith(expect.anything(), { organisationId: ORG, userId: CEO }, AuditAction.ORGANISATION_TWO_FACTOR_REQUIREMENT_CHANGED, {
        entityType: 'organisation',
        entityId: ORG,
        metadata: { previous: false, next: true, changed: true, via: 'ceo' },
      });
      expect(h.securityVersion.bumpOrganisation).toHaveBeenCalledWith(expect.anything(), ORG);
    });

    it('a write that changes nothing is still audited (changed: false) and bumps nothing', async () => {
      const h = harness({ isCeo: true, store: fakeStore(true) });
      await h.service.setAsCeo(ctx(), true);
      expect(h.audit.record).toHaveBeenCalledWith(expect.anything(), expect.anything(), AuditAction.ORGANISATION_TWO_FACTOR_REQUIREMENT_CHANGED, expect.objectContaining({ metadata: { previous: true, next: true, changed: false, via: 'ceo' } }));
      expect(h.securityVersion.bumpOrganisation).not.toHaveBeenCalled();
    });

    it('an audit failure fails the call (the transaction rolls the change back)', async () => {
      const h = harness({ isCeo: true, store: fakeStore(false), auditFails: true });
      await expect(h.service.setAsCeo(ctx(), true)).rejects.toThrow('audit insert failed');
    });

    it('with the PENDING store (today): 503 TWO_FACTOR_SETTING_UNAVAILABLE, nothing audited or bumped', async () => {
      const h = harness({ isCeo: true });
      expect(await status(() => h.service.setAsCeo(ctx(), true))).toMatchObject({ status: 503, body: { code: TWO_FACTOR_SETTING_UNAVAILABLE } });
      expect(h.audit.record).not.toHaveBeenCalled();
      expect(h.securityVersion.bumpOrganisation).not.toHaveBeenCalled();
    });

    it('an Admin Inspect session is refused before anything is read', async () => {
      const h = harness({ isCeo: true, store: fakeStore(false) });
      expect((await status(() => h.service.setAsCeo(ctx({ inspectedBy: 'admin-1' }), true))).status).toBe(403);
      expect(h.manager.query).not.toHaveBeenCalled();
    });

    it.each([['a string', 'true'], ['a number', 1], ['null', null], ['missing', undefined]])('layer 2 on the value: %s is a 400', async (_l, value) => {
      const h = harness({ isCeo: true, store: fakeStore(false) });
      expect((await status(() => h.service.setAsCeo(ctx(), value))).status).toBe(400);
    });

    it('ABUSE (#512 review M2): the CEO without a recent step-up of THIS session → 403 STEP_UP_REQUIRED; nothing written or audited', async () => {
      const store = fakeStore(false);
      const h = harness({ isCeo: true, store, noStepUp: true });
      expect(await status(() => h.service.setAsCeo(ctx({ sessionId: 'sess-1' }), false))).toMatchObject({ status: 403, body: { code: 'STEP_UP_REQUIRED' } });
      expect(h.stepUp.assertRecentStepUp).toHaveBeenCalledWith({ organisationId: ORG, workspaceId: null, userId: CEO, sessionId: 'sess-1' }, 'organisation.two_factor_requirement.update');
      expect(store.write).not.toHaveBeenCalled();
      expect(h.audit.record).not.toHaveBeenCalled();
    });

    it('a non-CEO is told 403 FORBIDDEN, never asked to step up', async () => {
      const h = harness({ isCeo: false, store: fakeStore(false) });
      expect(await status(() => h.service.setAsCeo(ctx({ role: 'manager' }), true))).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
      expect(h.stepUp.assertRecentStepUp).not.toHaveBeenCalled();
    });

    it('a context without an organisation is refused (fail closed)', async () => {
      const h = harness({ isCeo: true, store: fakeStore(false) });
      expect((await status(() => h.service.setAsCeo(ctx({ organisationId: null }), true))).status).toBe(403);
    });
  });

  describe('the platform-admin route (setAsPlatformAdmin / applyAsPlatformAdminTx)', () => {
    it('ABUSE: a CEO who is not a live platform administrator is refused; nothing written', async () => {
      const store = fakeStore(false);
      const h = harness({ isCeo: true, isAdmin: false, store });
      expect((await status(() => h.service.setAsPlatformAdmin({ userId: CEO, organisationId: ORG, workspaceId: null }, ORG, true))).status).toBe(403);
      expect(store.write).not.toHaveBeenCalled();
    });

    it('an unknown organisation (row not visible) is 404 and nothing is audited', async () => {
      const h = harness({ isAdmin: true, store: fakeStore(false, false) });
      expect((await status(() => h.service.setAsPlatformAdmin({ userId: 'admin-1', organisationId: ORG, workspaceId: null }, OTHER_ORG, true))).status).toBe(404);
      expect(h.audit.record).not.toHaveBeenCalled();
    });

    it('a live administrator: bound to the TARGET organisation, audited via platform_admin', async () => {
      const store = fakeStore(false);
      const h = harness({ isAdmin: true, store });
      expect(await h.service.setAsPlatformAdmin({ userId: 'admin-1', organisationId: ORG, workspaceId: null }, OTHER_ORG, true)).toEqual({ twoFactorRequired: true });
      expect(h.boundContexts[0]).toMatchObject({ organisationId: OTHER_ORG, userId: 'admin-1' });
      expect(h.platformAdmin.isPlatformAdminTx).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ userId: 'admin-1' }));
      expect(h.audit.record).toHaveBeenCalledWith(expect.anything(), { organisationId: OTHER_ORG, userId: 'admin-1' }, AuditAction.ORGANISATION_TWO_FACTOR_REQUIREMENT_CHANGED, expect.objectContaining({ metadata: { previous: false, next: true, changed: true, via: 'platform_admin' } }));
    });

    it('ABUSE (#512 review M2): an administrator without a recent step-up of their OWN session → 403 STEP_UP_REQUIRED, before the target is touched', async () => {
      const store = fakeStore(false);
      const h = harness({ isAdmin: true, store, noStepUp: true });
      const actor = { userId: 'admin-1', organisationId: ORG, workspaceId: null, sessionId: 'sess-a' };
      expect(await status(() => h.service.setAsPlatformAdmin(actor, OTHER_ORG, false))).toMatchObject({ status: 403, body: { code: 'STEP_UP_REQUIRED' } });
      expect(h.stepUp.assertRecentStepUp).toHaveBeenCalledWith({ organisationId: ORG, workspaceId: null, userId: 'admin-1', sessionId: 'sess-a' }, 'organisation.two_factor_requirement.update');
      expect(h.boundContexts).toEqual([]);
      expect(store.write).not.toHaveBeenCalled();
    });

    it('the in-transaction form re-checks the administrator itself', async () => {
      const h = harness({ isAdmin: false, store: fakeStore(false) });
      await expect(h.service.applyAsPlatformAdminTx(h.manager as never, { userId: 'admin-1' }, ORG, true)).rejects.toBeInstanceOf(HttpException);
    });

    it('an inspecting administrator is refused', async () => {
      const h = harness({ isAdmin: true, store: fakeStore(false) });
      expect((await status(() => h.service.setAsPlatformAdmin({ userId: 'admin-1', organisationId: ORG, workspaceId: null, inspectedBy: 'admin-1' }, ORG, true))).status).toBe(403);
    });
  });

  describe('the read for GET /workspace/security (viewTx)', () => {
    it('canChangeTwoFactorRequirement is true ONLY for the CEO', async () => {
      expect(await harness({ isCeo: true, store: fakeStore(true) }).service.viewTx({ query: jest.fn(async () => [{ is_ceo: true }]) } as never, ctx())).toEqual({
        twoFactorRequired: true,
        canChangeTwoFactorRequirement: true,
      });
      expect(await harness({ store: fakeStore(true) }).service.viewTx({ query: jest.fn(async () => [{ is_ceo: false }]) } as never, ctx({ role: 'manager' }))).toEqual({
        twoFactorRequired: true,
        canChangeTwoFactorRequirement: false,
      });
    });

    it('false for a platform administrator who is not the CEO, and while inspecting', async () => {
      const h = harness({ isAdmin: true, store: fakeStore(false) });
      expect((await h.service.viewTx({ query: jest.fn(async () => [{ is_ceo: false }]) } as never, ctx({ role: '' }))).canChangeTwoFactorRequirement).toBe(false);
      expect((await h.service.viewTx({ query: jest.fn(async () => [{ is_ceo: true }]) } as never, ctx({ inspectedBy: 'admin-1' }))).canChangeTwoFactorRequirement).toBe(false);
    });

    it('with the PENDING store the switch reads false for every organisation', async () => {
      expect((await harness().service.viewTx({ query: jest.fn(async () => [{ is_ceo: true }]) } as never, ctx())).twoFactorRequired).toBe(false);
    });
  });
});
