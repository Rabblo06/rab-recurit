import { BadRequestException, ConflictException, HttpException, HttpStatus } from '@nestjs/common';
import { DataSource, EntityManager, QueryFailedError } from 'typeorm';

import { AuditAction, AuditService } from '../../../../engine/core-modules/audit/audit.service';
import { PasswordHashingService } from '../../../../engine/core-modules/auth/services/password-hashing.service';
import { EnvironmentService } from '../../../../engine/core-modules/environment/environment.service';
import { InvitationRateLimitService } from '../../../../engine/core-modules/rate-limit/invitation-rate-limit.service';
import { TenantContextService } from '../../../../engine/core-modules/tenant/tenant-context.service';
import { ensureOperationalIdentity } from '../../platform-admin-bootstrap/services/operational-identity';
import { FIRST_RUN_CREATE_SQL, FIRST_RUN_IS_OPEN_SQL, FIRST_RUN_SLUG_TAKEN_SQL, FirstRunService, firstRunOrganisationSlug } from '../services/first-run.service';

jest.mock('../../platform-admin-bootstrap/services/operational-identity', () => ({ ensureOperationalIdentity: jest.fn() }));

/**
 * Unit spec (no database) for FirstRunService, the layer-2 rules of the first-run sign-up (§117). The same guarantees against
 * PostgreSQL (lock, one admin, rollback, closed for good) are in first-run-platform-admin.integration.spec.ts.
 */
describe('FirstRunService', () => {
  const STRONG = 'Correct-Horse-42-battery';
  const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';
  const input = { email: ' Ada@Example.TEST ', firstName: ' Ada ', lastName: ' Lovelace ', organisationName: '  Analytical   Engines ', password: STRONG };
  const meta = { ip: '203.0.113.7', userAgent: 'jest-agent' };

  const NIL_UUID = '00000000-0000-0000-0000-000000000000';
  let open: boolean | null;
  /** The labels the mocked §91 check answers "taken" for (reserved exact labels like `demo`, or names already used). */
  let refused: Set<string>;
  let row: Record<string, unknown> | undefined;
  let manager: { query: jest.Mock };
  let dataSource: { query: jest.Mock; transaction: jest.Mock };
  let audit: { record: jest.Mock };
  let tenant: { bindCoreIdentityGucs: jest.Mock };
  let hashing: { hash: jest.Mock };
  let rateLimit: { assertCanRedeem: jest.Mock };
  let service: FirstRunService;

  beforeEach(() => {
    open = true;
    refused = new Set(['demo', 'organisation']);
    row = { outcome: 'CREATED', user_id: 'u1', organisation_id: 'o1' };
    manager = { query: jest.fn(async () => (row ? [row] : [])) };
    dataSource = {
      query: jest.fn(async (sql: string, params?: unknown[]) =>
        sql === FIRST_RUN_SLUG_TAKEN_SQL ? [{ organisation_slug_taken: refused.has(String(params![0])) }] : [{ open }],
      ),
      transaction: jest.fn(async (isolation: string, fn: (m: EntityManager) => Promise<unknown>) => {
        if (isolation !== 'READ COMMITTED') throw new Error(`unexpected isolation ${isolation}`);
        return fn(manager as unknown as EntityManager);
      }),
    };
    audit = { record: jest.fn() };
    tenant = { bindCoreIdentityGucs: jest.fn() };
    hashing = { hash: jest.fn(async () => HASH) };
    rateLimit = { assertCanRedeem: jest.fn() };
    (ensureOperationalIdentity as jest.Mock).mockReset().mockResolvedValue(true);
    const env = { get: jest.fn((key: string) => (key === 'APP_URL' ? 'https://crew.example.test/' : undefined)) };
    service = new FirstRunService(
      dataSource as unknown as DataSource,
      audit as unknown as AuditService,
      tenant as unknown as TenantContextService,
      hashing as unknown as PasswordHashingService,
      rateLimit as unknown as InvitationRateLimitService,
      env as unknown as EnvironmentService,
    );
  });

  it('isOpen: only an explicit true opens it (fail closed on null, false or no row)', async () => {
    expect(await service.isOpen()).toBe(true);
    expect(dataSource.query).toHaveBeenCalledWith(FIRST_RUN_IS_OPEN_SQL);
    for (const value of [false, null]) {
      open = value;
      expect(await service.isOpen()).toBe(false);
    }
    dataSource.query.mockResolvedValueOnce([]);
    expect(await service.isOpen()).toBe(false);
  });

  it('CREATED: one call to the function with normalised input and an argon2id hash, then identity, two audit rows, the login URL', async () => {
    expect(await service.signUp(input, meta)).toEqual({ managerLoginUrl: 'https://crew.example.test/login' });
    expect(rateLimit.assertCanRedeem).toHaveBeenCalledWith('203.0.113.7');
    expect(hashing.hash).toHaveBeenCalledWith(STRONG);
    expect(manager.query).toHaveBeenCalledTimes(1);
    expect(manager.query).toHaveBeenCalledWith(FIRST_RUN_CREATE_SQL, ['ada@example.test', 'Ada', 'Lovelace', 'Analytical Engines', 'analytical-engines', HASH]);
    expect(tenant.bindCoreIdentityGucs).toHaveBeenCalledWith(manager, { organisationId: 'o1', workspaceId: null, userId: 'u1', role: '' });
    expect(ensureOperationalIdentity).toHaveBeenCalledWith(manager, 'o1', 'u1');
    expect(audit.record).toHaveBeenCalledTimes(2);
    expect(audit.record.mock.calls[0]![2]).toBe(AuditAction.ORGANISATION_CREATED);
    expect(audit.record.mock.calls[0]![3]).toMatchObject({ entityType: 'organisation', entityId: 'o1', actorUserId: 'u1', metadata: { slug: 'analytical-engines', via: 'first_run' } });
    expect(audit.record.mock.calls[1]![2]).toBe(AuditAction.PLATFORM_ADMIN_BOOTSTRAPPED);
    expect(audit.record.mock.calls[1]![3]).toEqual({ targetUserId: 'u1', actorUserId: 'u1', metadata: { via: 'first_run_signup', ip: '203.0.113.7', userAgent: 'jest-agent' } });
    // The password never leaves the service except as the hash, and never reaches the audit row.
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(STRONG);
  });

  it('abuse case 2/10 (closed install): null BEFORE any hashing, transaction or write', async () => {
    open = false;
    expect(await service.signUp(input, meta)).toBeNull();
    expect(hashing.hash).not.toHaveBeenCalled();
    expect(dataSource.transaction).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('abuse case 1 (lost the race): the function answers CLOSED under the lock → null, nothing else written', async () => {
    row = { outcome: 'CLOSED', user_id: null, organisation_id: null };
    expect(await service.signUp(input, meta)).toBeNull();
    expect(tenant.bindCoreIdentityGucs).not.toHaveBeenCalled();
    expect(ensureOperationalIdentity).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('abuse case 9: the per-IP limit refuses first (429), before the install is even checked', async () => {
    rateLimit.assertCanRedeem.mockRejectedValue(new HttpException({ statusCode: 429, code: 'INVITATION_RATE_LIMITED' }, HttpStatus.TOO_MANY_REQUESTS));
    await expect(service.signUp(input, meta)).rejects.toMatchObject({ status: 429 });
    expect(dataSource.query).not.toHaveBeenCalled();
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['a weak password', { password: 'password' }],
    ['a password equal to the email (any case)', { email: 'Ada9@Example.test', password: 'ADA9@example.TEST' }],
    ['a missing first name', { firstName: '   ' }],
    ['a missing last name', { lastName: '' }],
    ['a 121-character organisation name', { organisationName: 'x'.repeat(121) }],
    ['a blank email', { email: '  ' }],
  ])('abuse case 6: %s → 400, the function is never called', async (_label, patch) => {
    await expect(service.signUp({ ...input, ...patch }, meta)).rejects.toBeInstanceOf(BadRequestException);
    expect(hashing.hash).not.toHaveBeenCalled();
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('fail closed: an unexpected answer from the function throws (rolls back) and audits nothing', async () => {
    for (const bad of [undefined, { outcome: 'GRANTED_EXISTING', user_id: 'u1', organisation_id: 'o1' }, { outcome: 'CREATED', user_id: null, organisation_id: 'o1' }]) {
      row = bad;
      await expect(service.signUp(input, meta)).rejects.toThrow(/unexpected answer/);
    }
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('abuse case 11 (unit half): a failure after the function call propagates, so the transaction rolls back', async () => {
    (ensureOperationalIdentity as jest.Mock).mockRejectedValue(new Error('incomplete permission catalogue'));
    await expect(service.signUp(input, meta)).rejects.toThrow('incomplete permission catalogue');
    expect(audit.record).not.toHaveBeenCalled();
  });

  it("the function's own input refusal (22023) becomes a plain 400 with no SQL text", async () => {
    const error = new QueryFailedError('SELECT …', [], new Error('first_run_create_platform_admin: organisation slug …'));
    (error as unknown as { code: string }).code = '22023';
    manager.query.mockRejectedValue(error);
    await expect(service.signUp(input, meta)).rejects.toThrow(new BadRequestException('Check the details and try again.'));
  });

  it('a long user agent is cut to 512 characters in the audit row; a missing one is null', async () => {
    await service.signUp(input, { ip: '203.0.113.7', userAgent: 'a'.repeat(2000) });
    expect((audit.record.mock.calls[1]![3].metadata.userAgent as string).length).toBe(512);
    audit.record.mockClear();
    await service.signUp(input, { ip: '203.0.113.7', userAgent: null });
    expect(audit.record.mock.calls[1]![3].metadata.userAgent).toBeNull();
  });

  describe('§161 A: the §91 slug check before the transaction (candidates as onboarding)', () => {
    const slugsChecked = (): unknown[] => dataSource.query.mock.calls.filter(([sql]) => sql === FIRST_RUN_SLUG_TAKEN_SQL).map(([, params]) => params);
    const slugSent = (): unknown => manager.query.mock.calls[0]![1][4];

    it('a free slug: one §91 call with the candidate and the nil UUID, before the transaction', async () => {
      await service.signUp(input, meta);
      expect(slugsChecked()).toEqual([['analytical-engines', NIL_UUID]]);
      expect(dataSource.query.mock.invocationCallOrder.at(-1)!).toBeLessThan(dataSource.transaction.mock.invocationCallOrder[0]!);
      expect(FIRST_RUN_SLUG_TAKEN_SQL).toBe('SELECT core.organisation_slug_taken($1, $2) AS organisation_slug_taken');
    });

    it.each([
      ['API', 'org-api'],
      ['api', 'org-api'],
      ['Crewflow', 'org-crewflow'],
      ['WWW', 'org-www'],
      ['API Team', 'org-api-team'],
      ['Crewflow Staffing', 'org-crewflow-staffing'],
    ])('abuse case: the reserved label %p never becomes the slug → %p', async (organisationName, expected) => {
      await service.signUp({ ...input, organisationName }, meta);
      expect(slugSent()).toBe(expected);
      expect(slugsChecked()).toEqual([[expected, NIL_UUID]]);
    });

    it('a label the check refuses (reserved "demo") gets the next free suffix, like onboarding: "Demo" → demo-2', async () => {
      await service.signUp({ ...input, organisationName: 'Demo' }, meta);
      expect(slugsChecked()).toEqual([['demo', NIL_UUID], ['demo-2', NIL_UUID]]);
      expect(slugSent()).toBe('demo-2');
    });

    it('a name with no letters falls back to "organisation", which is reserved → organisation-2', async () => {
      await service.signUp({ ...input, organisationName: '!!!' }, meta);
      expect(slugSent()).toBe('organisation-2');
    });

    it('abuse case: a taken label gives no 500 — after 50 refused candidates a 409, and nothing is written', async () => {
      refused = { has: () => true } as unknown as Set<string>;
      await expect(service.signUp({ ...input, organisationName: 'Demo' }, meta)).rejects.toBeInstanceOf(ConflictException);
      expect(slugsChecked()).toHaveLength(50);
      expect(slugsChecked()[49]).toEqual(['demo-50', NIL_UUID]);
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(manager.query).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it("a 63-character name keeps every candidate inside the function's 63-character shape", async () => {
      const long = 'b'.repeat(63);
      refused = new Set([long]);
      await service.signUp({ ...input, organisationName: long }, meta);
      expect(slugSent()).toBe(`${'b'.repeat(61)}-2`);
      for (const [candidate] of slugsChecked() as string[][]) expect(candidate).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
    });

    it('a long reserved-prefix name is cut after the org- prefix, still 63 characters at most', async () => {
      await service.signUp({ ...input, organisationName: `api ${'c'.repeat(80)}` }, meta);
      expect(slugSent()).toBe(`org-api-${'c'.repeat(55)}`);
      expect(String(slugSent())).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
    });

    it('a closed install never runs the slug check', async () => {
      open = false;
      await service.signUp({ ...input, organisationName: 'API' }, meta);
      expect(slugsChecked()).toEqual([]);
    });
  });

  describe('firstRunOrganisationSlug', () => {
    it.each([
      ['Analytical Engines', 'analytical-engines'],
      ['  --Acme & Co.--  ', 'acme-co'],
      ['!!!', 'organisation'],
      [`${'a'.repeat(62)} b`, 'a'.repeat(62)],
      ['b'.repeat(200), 'b'.repeat(63)],
    ])('%p → %p (always the function’s ^[a-z0-9][a-z0-9-]{0,62}$)', (name, slug) => {
      expect(firstRunOrganisationSlug(name)).toBe(slug);
      expect(firstRunOrganisationSlug(name)).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
    });
  });
});
