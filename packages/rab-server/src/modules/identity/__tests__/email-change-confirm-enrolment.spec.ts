import { UserStatus } from '@rab/shared';
import { ForbiddenException } from '@nestjs/common';

import {
  CONFIRM_ENROLMENT_REQUIRED_CODE,
  CONFIRM_ENROLMENT_REQUIRED_MESSAGE,
  CONFIRM_ENROLMENT_REQUIRED_REASON,
  EmailChangeService,
} from '../services/email-change.service';

/**
 * Owner H123 at the confirm step (lead, 27 Dec): while the organisation requires two-factor and the member has not
 * enrolled, a link opened earlier must not complete (fail closed). Layer 2: `confirm()` itself refuses, whatever calls it.
 * The real-database version (email, sessions and request unchanged) is in own-email-change.integration.spec.ts.
 */
const TOKEN = 'a'.repeat(64);

function harness(requirement: 'none' | 'verify' | 'enroll' | Error, inTx: { switchOn?: boolean; totpEnabled?: boolean } = {}) {
  const order: string[] = [];
  const writes: string[] = [];
  const manager = {
    query: jest.fn(async (sql: string) => {
      if (/^\s*(UPDATE|INSERT|DELETE)|SAVEPOINT|unlink_provider/i.test(sql)) writes.push(sql);
      if (sql.includes('organisation_id = $1 AND email = $2')) return [];
      if (sql.includes('email_registered_in_another_organisation')) return [{ taken: false }];
      if (sql.includes('FROM core.email_change_request') && sql.includes('FOR UPDATE')) order.push('request.lock');
      if (sql.includes('FROM core.email_change_request')) return [{ id: 'r1', new_email: 'new@example.test', requested_by: 'u1' }];
      if (sql.includes('FROM core."user"') && sql.includes('FOR UPDATE')) order.push('user.lock');
      if (sql.includes('FROM core."user"'))
        return [{ id: 'u1', email: 'old@example.test', first_name: 'Pat', status: UserStatus.ACTIVE, totp_enabled: inTx.totpEnabled ?? false }];
      if (sql.includes('is_active_platform_admin')) return [{ ok: false }];
      return [];
    }),
  };
  const dataSource = { query: jest.fn(async () => [{ requestId: 'r1', organisationId: 'o1', userId: 'u1' }]) };
  const tenantContext = { runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => unknown) => fn(manager)) };
  const refreshTokens = { revokeAllForUser: jest.fn() };
  const securityVersion = { bumpUser: jest.fn() };
  const audit = { record: jest.fn() };
  const outbox = { enqueue: jest.fn(async () => ({ id: 'row' })), tryFastPublish: jest.fn() };
  const secondFactor = {
    requirementFor: jest.fn(async () => {
      if (requirement instanceof Error) throw requirement;
      return requirement;
    }),
  };
  const organisationRequirement = {
    readForShare: jest.fn(async () => {
      order.push('switch.readForShare');
      return inTx.switchOn ?? false;
    }),
  };
  const service = new EmailChangeService(
    dataSource as never,
    tenantContext as never,
    refreshTokens as never,
    securityVersion as never,
    audit as never,
    outbox as never,
    { publish: jest.fn() } as never,
    secondFactor as never,
    organisationRequirement as never,
  );
  Object.assign(service, { entityCache: { invalidate: jest.fn(async () => undefined) } });
  return { service, writes, order, secondFactor, organisationRequirement, refreshTokens, securityVersion, audit, outbox };
}

describe('EmailChangeService.confirm: owner H123 enrolment refusal', () => {
  it('ABUSE: enrolment required → 403 STEP_UP_MFA_ENROLMENT_REQUIRED with the plain message; no write, no session ended, no audit, no mail', async () => {
    const h = harness('enroll');
    const error = await h.service.confirm(TOKEN).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).getResponse()).toEqual({
      code: CONFIRM_ENROLMENT_REQUIRED_CODE,
      reason: CONFIRM_ENROLMENT_REQUIRED_REASON,
      message: CONFIRM_ENROLMENT_REQUIRED_MESSAGE,
    });
    expect(CONFIRM_ENROLMENT_REQUIRED_CODE).toBe('STEP_UP_MFA_ENROLMENT_REQUIRED');
    expect(CONFIRM_ENROLMENT_REQUIRED_MESSAGE).toBe(
      'Your organisation requires two-factor authentication. Set it up in Settings → Security, then request the email change again.',
    );
    expect(h.writes).toEqual([]);
    expect(h.refreshTokens.revokeAllForUser).not.toHaveBeenCalled();
    expect(h.securityVersion.bumpUser).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
    expect(h.outbox.enqueue).not.toHaveBeenCalled();
  });

  it('the subject is the account alone: its own user and organisation, no roles, not a platform admin, the web target', async () => {
    const h = harness('enroll');
    await h.service.confirm(TOKEN).catch(() => undefined);
    expect(h.secondFactor.requirementFor).toHaveBeenCalledWith({
      userId: 'u1',
      organisationId: 'o1',
      workspaceId: null,
      roles: [],
      isPlatformAdmin: false,
      applicationTarget: 'manager_web',
    });
  });

  it('ABUSE: the policy read fails → the error propagates and nothing is written (fail closed)', async () => {
    const h = harness(new Error('db down'));
    await expect(h.service.confirm(TOKEN)).rejects.toThrow('db down');
    expect(h.writes).toEqual([]);
  });

  it.each(['none', 'verify'] as const)('policy %s → the change completes as before', async (requirement) => {
    const h = harness(requirement);
    await expect(h.service.confirm(TOKEN)).resolves.toEqual({ confirmed: true });
    expect(h.writes.some((sql) => sql.includes('SET email = $2'))).toBe(true);
    expect(h.refreshTokens.revokeAllForUser).toHaveBeenCalledTimes(1);
  });

  // #557 delta review I1: the switch read again inside the confirm transaction.
  it('I1: the switch is read FOR SHARE inside the transaction, after the request lock and before the user lock, bound to the request\'s organisation', async () => {
    const h = harness('none');
    await h.service.confirm(TOKEN);
    expect(h.order).toEqual(['request.lock', 'switch.readForShare', 'user.lock']);
    expect(h.organisationRequirement.readForShare).toHaveBeenCalledWith(expect.anything(), 'o1');
  });

  it('ABUSE (I1 race): the switch turned on after the pre-transaction read, member not enrolled → the same 403, nothing written', async () => {
    const h = harness('none', { switchOn: true, totpEnabled: false });
    const error = await h.service.confirm(TOKEN).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).getResponse()).toMatchObject({ code: CONFIRM_ENROLMENT_REQUIRED_CODE, reason: CONFIRM_ENROLMENT_REQUIRED_REASON });
    expect(h.writes).toEqual([]);
    expect(h.refreshTokens.revokeAllForUser).not.toHaveBeenCalled();
  });

  it('I1: the switch on and the member enrolled (locked user row) → the change completes', async () => {
    const h = harness('verify', { switchOn: true, totpEnabled: true });
    await expect(h.service.confirm(TOKEN)).resolves.toEqual({ confirmed: true });
  });

  it('ABUSE (I1): the in-transaction switch read fails → the error propagates and nothing is written (fail closed)', async () => {
    const h = harness('none');
    h.organisationRequirement.readForShare.mockRejectedValueOnce(new Error('organisation not visible'));
    await expect(h.service.confirm(TOKEN)).rejects.toThrow('organisation not visible');
    expect(h.writes).toEqual([]);
  });

  it('a malformed token is still the ordinary 400 and the policy is never consulted', async () => {
    const h = harness('enroll');
    await expect(h.service.confirm('nope')).rejects.toThrow('This confirmation link is invalid or has expired.');
    expect(h.secondFactor.requirementFor).not.toHaveBeenCalled();
  });
});
