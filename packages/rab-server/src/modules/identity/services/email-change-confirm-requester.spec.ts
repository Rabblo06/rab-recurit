import { BadRequestException } from '@nestjs/common';

import { EmailChangeService } from './email-change.service';

/**
 * #525 separate review F2 (H103, like Twenty): H103 removed every route that STARTED a change of someone else's email, but
 * a request a manager or CEO made before the deploy could still be confirmed for up to 24 h afterwards. confirm() now
 * applies only a request whose `requested_by` is the user whose email changes. Any other request is refused with the same
 * uniform invalid-link 400, and nothing is written: no email change, no session, password, provider-link or security-version
 * change, no audit row, no notice, no cancel row (the request simply expires).
 */
const TOKEN = 'a'.repeat(64);
const USER = '11111111-1111-4111-8111-111111111111';
const MANAGER = '22222222-2222-4222-8222-222222222222';
const INVALID_LINK = 'This confirmation link is invalid or has expired.';

function build(requestedBy: string | null) {
  const managerQuery = jest.fn(async (sql: string) => {
    if (sql.includes('FROM core.email_change_request')) return [{ id: 'req-1', new_email: 'new@example.test', requested_by: requestedBy }];
    // The own-request path continues to the user lock; an inactive account cancels, which is enough for this spec.
    if (sql.includes('FROM core."user"')) return [{ id: USER, email: 'old@example.test', first_name: 'Ada', status: 'SUSPENDED' }];
    return [];
  });
  const dataSource = { query: jest.fn(async () => [{ requestId: 'req-1', organisationId: 'org-1', userId: USER }]) };
  const tenantContext = { runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => Promise<unknown>) => fn({ query: managerQuery })) };
  const refreshTokens = { revokeAllForUser: jest.fn() };
  const securityVersion = { bumpUser: jest.fn() };
  const audit = { record: jest.fn() };
  const outbox = { enqueue: jest.fn(), tryFastPublish: jest.fn() };
  const queue = { publish: jest.fn() };
  // #557 (owner H123 / I1): confirm()'s two-factor checks. Nothing required and the switch off, so they never refuse here.
  const secondFactor = { requirementFor: jest.fn(async () => 'none') };
  const organisationRequirement = { readForShare: jest.fn(async () => false) };
  const service = new EmailChangeService(
    dataSource as never,
    tenantContext as never,
    refreshTokens as never,
    securityVersion as never,
    audit as never,
    outbox as never,
    queue as never,
    secondFactor as never,
    organisationRequirement as never,
  );
  const entityCache = { invalidate: jest.fn() };
  Object.assign(service, { entityCache });
  return { service, managerQuery, refreshTokens, securityVersion, audit, outbox, entityCache, organisationRequirement };
}

describe('EmailChangeService.confirm only applies a request the person made for their own email (#525 F2, H103)', () => {
  it.each([
    ['a manager or CEO started it (before H103 removed those routes)', MANAGER],
    ['its requester was deleted (requested_by is NULL)', null],
  ])('refuses with the uniform invalid-link 400 when %s, and writes nothing', async (_label, requestedBy) => {
    const t = build(requestedBy);
    const outcome = t.service.confirm(TOKEN);
    await expect(outcome).rejects.toBeInstanceOf(BadRequestException);
    await expect(outcome).rejects.toThrow(INVALID_LINK);

    // Only the request was read (and locked); the user row was never touched and no statement wrote anything.
    expect(t.managerQuery).toHaveBeenCalledTimes(1);
    expect(t.managerQuery.mock.calls[0]![0]).toContain('FROM core.email_change_request');
    expect(t.managerQuery.mock.calls.some(([sql]) => /^\s*(UPDATE|INSERT|DELETE)\b/i.test(String(sql)))).toBe(false); // (its SELECT ... FOR UPDATE is the read)
    expect(t.refreshTokens.revokeAllForUser).not.toHaveBeenCalled();
    expect(t.securityVersion.bumpUser).not.toHaveBeenCalled();
    expect(t.audit.record).not.toHaveBeenCalled();
    expect(t.outbox.enqueue).not.toHaveBeenCalled();
    expect(t.entityCache.invalidate).not.toHaveBeenCalled();
    // F2 runs first: the "Require two-factor" switch (#557 I1's share-locked read) is never read for a refused request.
    expect(t.organisationRequirement.readForShare).not.toHaveBeenCalled();
  });

  it("goes on past the check for the person's own request (requested_by is the user)", async () => {
    const t = build(USER);
    await expect(t.service.confirm(TOKEN)).rejects.toThrow(INVALID_LINK); // the seeded account is not active
    expect(t.managerQuery.mock.calls.some(([sql]) => String(sql).includes('FROM core."user"'))).toBe(true);
  });
});
