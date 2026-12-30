import { ForbiddenException, HttpException } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import { AuditAction, AuditService } from '../../audit/audit.service';
import { EnvironmentService } from '../../environment/environment.service';
import { PlatformAdminService } from '../../platform-admin/platform-admin.service';
import { TenantContextService } from '../../tenant/tenant-context.service';
import { hashIssuedRecoveryCode, hashRecoveryCode, normaliseIssuedRecoveryCode, normaliseRecoveryCode } from '../mfa/recovery-codes';
import { ORGANISATION_CEO_CHECK_SQL } from '../two-factor/organisation-ceo';
import { RefreshTokenService } from '../token/services/refresh-token.service';
import { IssuedRecoveryCodeRow, IssuedRecoveryCodeStore, PendingIssuedRecoveryCodeStore } from '../two-factor/two-factor-stores';
import { AuthService, RequestMeta } from './auth.service';
import { LoginSecondFactorPolicyService } from './login-second-factor-policy.service';
import { MfaChallengeService, PendingLogin } from './mfa-challenge.service';
import { MfaFactorService } from './mfa-factor.service';
import { MfaLoginService } from './mfa-login.service';
import { MfaSecurityNoticeService } from './mfa-security-notice.service';
import { SecurityVersionService } from './security-version.service';

/**
 * PR 4 (API contract 7.4b; lead review of #507, item 3): redeeming an ISSUED one-time recovery code at the sign-in
 * challenge. Drives the REAL `MfaLoginService.verifyChallenge` against an in-memory "database" with transaction
 * semantics: every write made inside `runInTenantContext` lands only if the callback resolves, and is discarded when it
 * throws (exactly what the real transaction does). So each refusal can assert what did NOT change: the code is still
 * unused, the factor still on, no session revoked, no notice queued.
 *
 * The in-memory issued-code store follows the TW-5 §5.4 contract (issue revokes earlier live codes; the peek returns
 * only a live, unexpired, unrevoked code; consume flips used_at once). The same behaviour on the real table is tested
 * when the TW-5 migration lands (H68).
 */
const ORG = '00000000-0000-4000-8000-0000000e0001';
const USER = '00000000-0000-4000-8000-0000000e0002';
const ISSUER = '00000000-0000-4000-8000-0000000e0003';
const TOKEN = 'mfc_redeem_spec';

interface Db {
  codes: Array<{ id: string; userId: string; hash: string; issuedBy: string; expiresAt: number; usedAt: number | null; revokedAt: number | null }>;
  backupHashes: string[];
  factorOn: boolean;
  sessionsRevoked: number;
  securityVersion: number;
  notices: string[];
  audit: Array<{ action: string; opts: Record<string, unknown> }>;
  /** Owner H169: how many of the member's own-email changes are still open (the §127 cancel closes them all). */
  openEmailChanges?: number;
}

const clone = (db: Db): Db => JSON.parse(JSON.stringify(db)) as Db;
/** The fake transaction's working copy (see `runInTenantContext` below). */
const dbOf = (manager: EntityManager): Db => (manager as unknown as { db: Db }).db;

class InMemoryIssuedCodes extends IssuedRecoveryCodeStore {
  private seq = 0;
  async issue(manager: EntityManager, input: { userId: string; organisationId: string; issuedBy: string; codeHash: string; ttlMs: number }): Promise<{ expiresAt: Date }> {
    const now = Date.now();
    for (const c of dbOf(manager).codes) if (c.userId === input.userId && c.usedAt === null && c.revokedAt === null) c.revokedAt = now;
    const expiresAt = now + input.ttlMs;
    dbOf(manager).codes.push({ id: `code-${++this.seq}`, userId: input.userId, hash: input.codeHash, issuedBy: input.issuedBy, expiresAt, usedAt: null, revokedAt: null });
    return { expiresAt: new Date(expiresAt) };
  }
  async findRedeemable(manager: EntityManager, userId: string, codeHash: string): Promise<IssuedRecoveryCodeRow | null> {
    const c = dbOf(manager).codes.find((x) => x.userId === userId && x.hash === codeHash && x.usedAt === null && x.revokedAt === null && x.expiresAt > Date.now());
    return c ? { id: c.id, issuedBy: c.issuedBy } : null;
  }
  async consume(manager: EntityManager, id: string): Promise<boolean> {
    const c = dbOf(manager).codes.find((x) => x.id === id && x.usedAt === null);
    if (!c) return false;
    c.usedAt = Date.now();
    return true;
  }
  async revokeAllForUser(manager: EntityManager, userId: string): Promise<number> {
    let n = 0;
    for (const c of dbOf(manager).codes) if (c.userId === userId && c.usedAt === null && c.revokedAt === null) (c.revokedAt = Date.now()), (n += 1);
    return n;
  }
}

function harness(opts: { orgRequires?: boolean; envFlag?: boolean; mobile?: boolean; requestedApplicationTarget?: PendingLogin['requestedApplicationTarget']; store?: IssuedRecoveryCodeStore; challengeLost?: boolean; challengeConsumeThrows?: boolean; recoveryLimited?: boolean; issuerAdmin?: boolean; issuerCeo?: boolean; ceoUserId?: string; ceoCheckThrows?: boolean; bindThrowsOn?: 1 | 2; targetAdmin?: boolean; status?: string; completeThrows?: HttpException } = {}) {
  let db: Db = { codes: [], backupHashes: [], factorOn: true, sessionsRevoked: 0, securityVersion: 7, notices: [], audit: [] };
  // Who the transaction is bound as: the CEO check only sees the issuer's rows when bound as the issuer (as under RLS).
  let boundUser: string | null = null;
  /** Every write (and the CEO read) with the identity the transaction was bound as at that moment (H95 review). */
  const log: Array<{ op: string; boundAs: string | null }> = [];
  const note = (op: string) => void log.push({ op, boundAs: boundUser });
  let bindCalls = 0;
  const tenantContext = {
    bindCoreIdentityGucs: jest.fn(async (_m: unknown, ctx: { userId: string }) => {
      bindCalls += 1;
      // #512 review L-D (b): the bind to the issuer (1st) or back to the member (2nd) failing.
      if (opts.bindThrowsOn === bindCalls) throw new Error(`bind ${bindCalls} failed`);
      boundUser = ctx.userId;
    }),
    runInTenantContext: jest.fn(async (ctx: { userId?: string }, fn: (m: unknown) => unknown) => {
      boundUser = ctx?.userId ?? null;
      const manager: { db: Db; query: jest.Mock } = {
        db: clone(db),
        query: jest.fn(async (sql: string) => {
          if (sql === ORGANISATION_CEO_CHECK_SQL) {
            note('ceo-check');
            if (opts.ceoCheckThrows) throw new Error('ceo check failed');
            return [{ is_ceo: opts.issuerCeo === true && boundUser === (opts.ceoUserId ?? ISSUER) }];
          }
          if (sql.includes('UPDATE core.email_change_request')) {
            note('emailChange.cancel');
            const n = manager.db.openEmailChanges ?? 0;
            manager.db.openEmailChanges = 0;
            return [[], n];
          }
          if (sql.includes('FOR NO KEY UPDATE')) return [{ security_version: String(manager.db.securityVersion), status: opts.status ?? 'active' }];
          if (sql.includes('security_version FROM core."user"')) return [{ security_version: manager.db.securityVersion }];
          return [];
        }),
      };
      const result = await fn(manager); // a throw discards manager.db (rollback)
      db = manager.db; // commit
      return result;
    }),
  } as unknown as TenantContextService;
  const login: PendingLogin = {
    v: 1,
    requirement: 'verify',
    userId: USER,
    organisationId: ORG,
    email: 'member@example.test',
    firstName: 'Mem',
    status: 'active',
    mustResetPassword: false,
    authProvider: 'password',
    mobile: opts.mobile ?? false,
    requestedApplicationTarget: opts.requestedApplicationTarget ?? (opts.mobile ? 'staff_app' : null),
    providerLink: null,
    securityVersion: 7,
    createdAt: Date.now(),
  };
  const challenges = {
    attempt: jest.fn(async () => ({ ok: true, login, attempt: 1, maxAttempts: 5, pendingSecret: null })),
    consume: jest.fn(async () => {
      if (opts.challengeConsumeThrows) throw new Error('redis down');
      return !opts.challengeLost;
    }),
  };
  const factors = {
    admitAttempt: jest.fn(async () => undefined),
    admitRecoveryAttempt: jest.fn(async () => {
      if (opts.recoveryLimited) throw new HttpException({ code: 'MFA_RECOVERY_RATE_LIMITED', state: 'locked', retryAfter: 60 }, 429);
    }),
    // TOTP never matches here; a BACKUP code matches only its own hash domain.
    verify: jest.fn(async (manager: { db: Db }, _u: string, input: unknown) => {
      const n = normaliseRecoveryCode(input);
      const i = n ? manager.db.backupHashes.indexOf(hashRecoveryCode(n)) : -1;
      if (i < 0) return null;
      manager.db.backupHashes.splice(i, 1);
      return { method: 'recovery_code', recoveryCodesRemaining: manager.db.backupHashes.length };
    }),
    disable: jest.fn(async (manager: { db: Db }) => {
      note('factor.disable');
      if (!manager.db.factorOn) return false;
      manager.db.factorOn = false;
      manager.db.backupHashes = [];
      return true;
    }),
  };
  const audit = { record: jest.fn(async (manager: { db: Db }, _ctx: unknown, action: string, o: Record<string, unknown>) => void (note(`audit:${action}`), manager.db.audit.push({ action, opts: o }))) };
  const refreshTokens = { revokeAllForUser: jest.fn(async (manager: { db: Db }) => void (note('sessions.revoke'), (manager.db.sessionsRevoked += 1))) };
  const securityVersion = { bumpUser: jest.fn(async (manager: { db: Db }) => void (note('version.bump'), (manager.db.securityVersion += 1))) };
  const notices = {
    enqueue: jest.fn(async (manager: { db: Db }, _o: string, _u: string, kind: string) => {
      note('notice.enqueue');
      manager.db.notices.push(kind);
      return { id: `n-${manager.db.notices.length}`, organisationId: ORG };
    }),
    publish: jest.fn(),
  };
  const env = { get: (key: string) => (key === 'AUTH_MFA_ENFORCE_OTHER_WEB_USERS' ? opts.envFlag === true : false) } as unknown as EnvironmentService;
  const policy = new LoginSecondFactorPolicyService(env, tenantContext, { read: jest.fn(async () => opts.orgRequires === true), readForShare: jest.fn(async () => opts.orgRequires === true), write: jest.fn() });
  const authService = {
    completeChallengedLogin: jest.fn(async () => {
      if (opts.completeThrows) throw opts.completeThrows;
      return { accessToken: 'a', twoFactorTurnedOff: true };
    }),
  };
  const platformAdmin = { isPlatformAdminTx: jest.fn(async (_m: unknown, who: { userId: string }) => (who.userId === ISSUER ? opts.issuerAdmin !== false : opts.targetAdmin === true)) };
  const store = opts.store ?? new InMemoryIssuedCodes();
  if (!opts.store) {
    const consume = store.consume.bind(store);
    const revokeAll = store.revokeAllForUser.bind(store);
    store.consume = async (m, id) => (note('code.consume'), consume(m, id));
    store.revokeAllForUser = async (m, u) => (note('codes.revoke'), revokeAll(m, u));
  }
  const service = new MfaLoginService(
    challenges as unknown as MfaChallengeService,
    factors as unknown as MfaFactorService,
    authService as unknown as AuthService,
    tenantContext,
    audit as unknown as AuditService,
    env,
    refreshTokens as unknown as RefreshTokenService,
    securityVersion as unknown as SecurityVersionService,
    notices as unknown as MfaSecurityNoticeService,
    store,
    policy,
    platformAdmin as unknown as PlatformAdminService,
  );
  /** Issues a code the way IssuedRecoveryCodeService does (hash only), committed. */
  const issue = async (code: string, ttlMs = 60 * 60 * 1000, issuedBy = ISSUER) =>
    tenantContext.runInTenantContext({} as never, (m) => store.issue(m as never, { userId: USER, organisationId: ORG, issuedBy, codeHash: hashIssuedRecoveryCode(normaliseIssuedRecoveryCode(code)!), ttlMs }));
  const verify = async (code: string, caps?: string[]): Promise<{ status: number; body: Record<string, unknown> }> => {
    const meta: RequestMeta = { ip: '203.0.113.9', ...(caps ? { clientCapabilities: caps } : {}) };
    try {
      return { status: 200, body: (await service.verifyChallenge(TOKEN, code, login.mobile, meta)) as unknown as Record<string, unknown> };
    } catch (error) {
      if (error instanceof HttpException) return { status: error.getStatus(), body: error.getResponse() as Record<string, unknown> };
      throw error;
    }
  };
  return { db: () => db, openEmailChange: () => void (db.openEmailChanges = 1), tenantContext, log, bumpVersion: () => void (db.securityVersion += 1), issue, verify, factors, challenges, authService, notices, setBackup: (code: string) => void db.backupHashes.push(hashRecoveryCode(normaliseRecoveryCode(code)!)) };
}

/** R.3 (26 Dec): an issued code is 20 characters in groups of 5; a backup code stays 16 in groups of 4. */
const CODE = 'ABCDE-FGHJK-MNPQR-STVWX';
const OTHER = 'ZZZZZ-YYYYY-XXXXX-WWWWW';
const BACKUP = 'ABCD-EFGH-JKMN-PQRS';
const actions = (db: Db) => db.audit.map((a) => a.action);

describe('MfaLoginService — redeeming an issued recovery code (PR 4)', () => {
  describe('the PR 4a capability gate runs BEFORE anything is consumed', () => {
    it.each([
      ['no header (an old build)', undefined],
      ['mfa-verify only', ['mfa-verify']],
    ])('ABUSE: mobile with %s, organisation requires two-factor → 409 CLIENT_UPDATE_REQUIRED; code unused, factor on, nothing revoked, no notice, one audit row', async (_l, caps) => {
      const h = harness({ orgRequires: true, mobile: true });
      await h.issue(CODE);
      const res = await h.verify(CODE, caps);
      expect(res).toMatchObject({ status: 409, body: { code: 'CLIENT_UPDATE_REQUIRED' } });
      expect(res.body).not.toHaveProperty('twoFactorTurnedOff');
      const db = h.db();
      expect(db.codes[0]).toMatchObject({ usedAt: null, revokedAt: null });
      expect(db.factorOn).toBe(true);
      expect(db.sessionsRevoked).toBe(0);
      expect(db.securityVersion).toBe(7);
      expect(db.notices).toEqual([]);
      expect(actions(db)).toEqual([AuditAction.MFA_CLIENT_UPDATE_REQUIRED]);
      expect(db.audit[0]!.opts).toMatchObject({ targetUserId: USER, metadata: { requirement: 'enroll', during: 'issued_recovery_code', requiredCapability: 'mfa-enrol' } });
      expect(h.challenges.consume).not.toHaveBeenCalled();
      expect(h.authService.completeChallengedLogin).not.toHaveBeenCalled();
      // The code still works once the app is updated.
      expect((await h.verify(CODE, ['mfa-verify', 'mfa-enrol'])).status).toBe(200);
    });

    it('a non-web target on a web transport counts as mobile too', async () => {
      const h = harness({ orgRequires: true, mobile: false, requestedApplicationTarget: 'venue_manager_app' });
      await h.issue(CODE);
      expect((await h.verify(CODE)).body).toMatchObject({ code: 'CLIENT_UPDATE_REQUIRED' });
      expect(h.db().codes[0]!.usedAt).toBeNull();
    });

    it('an AUTH_MFA_ENFORCE_* flag alone also arms the gate (superset: enrolment could follow)', async () => {
      const h = harness({ envFlag: true, mobile: true });
      await h.issue(CODE);
      expect((await h.verify(CODE)).body).toMatchObject({ code: 'CLIENT_UPDATE_REQUIRED' });
      expect(h.db().factorOn).toBe(true);
    });
  });

  describe('a successful redeem', () => {
    it.each([
      ['web, organisation requires two-factor', { orgRequires: true }, undefined, true],
      ['web, organisation does not require it', { orgRequires: false }, undefined, false],
      ['mobile with mfa-enrol, organisation requires it', { orgRequires: true, mobile: true }, ['mfa-verify', 'mfa-enrol'], true],
      ['mobile without mfa-enrol, organisation does not require it (no enrolment can follow)', { orgRequires: false, mobile: true }, ['mfa-verify'], false],
    ])('%s: factor off, every session and other code revoked, version bumped, audited, notice queued, gate re-run with twoFactorTurnedOff', async (_l, o, caps, requires) => {
      const h = harness(o);
      await h.issue(CODE);
      const res = await h.verify(CODE, caps);
      expect(res.status).toBe(200);
      const db = h.db();
      expect(db.codes[0]!.usedAt).not.toBeNull();
      expect(db.factorOn).toBe(false);
      expect(db.sessionsRevoked).toBe(1);
      expect(db.securityVersion).toBe(8);
      expect(db.notices).toEqual(['issued_recovery_code_used']);
      expect(h.notices.publish).toHaveBeenCalledWith({ id: 'n-1', organisationId: ORG });
      expect(actions(db)).toEqual([AuditAction.MFA_CHALLENGE_SUCCEEDED, AuditAction.MFA_ISSUED_RECOVERY_CODE_REDEEMED, AuditAction.MFA_DISABLED]);
      const redeemed = db.audit.find((a) => a.action === AuditAction.MFA_ISSUED_RECOVERY_CODE_REDEEMED)!;
      expect(redeemed.opts).toEqual({ targetUserId: USER, metadata: { issuerId: ISSUER, organisationRequiresTwoFactor: requires } });
      expect(JSON.stringify(db.audit)).not.toContain(normaliseIssuedRecoveryCode(CODE)!);
      expect(JSON.stringify(db.audit)).not.toContain(hashIssuedRecoveryCode(normaliseIssuedRecoveryCode(CODE)!));
      expect(h.challenges.consume).toHaveBeenCalledWith(TOKEN);
      expect(h.authService.completeChallengedLogin).toHaveBeenCalledWith(expect.objectContaining({ userId: USER, securityVersion: 8 }), expect.anything(), { afterFactorRemoved: true });
    });

    it('works once: the same code a second time is MFA_CODE_INVALID', async () => {
      const h = harness();
      await h.issue(CODE);
      expect((await h.verify(CODE)).status).toBe(200);
      expect(await h.verify(CODE)).toMatchObject({ status: 401, body: { code: 'MFA_CODE_INVALID' } });
    });

    it('a new issue revokes the earlier code: only the newest redeems', async () => {
      const h = harness();
      await h.issue(CODE);
      await h.issue(OTHER);
      expect(await h.verify(CODE)).toMatchObject({ status: 401, body: { code: 'MFA_CODE_INVALID' } });
      expect(h.db().factorOn).toBe(true);
      expect((await h.verify(OTHER)).status).toBe(200);
    });

    it('an expired code (past its hour) is MFA_CODE_INVALID and changes nothing', async () => {
      const h = harness();
      await h.issue(CODE, -1);
      expect(await h.verify(CODE)).toMatchObject({ status: 401, body: { code: 'MFA_CODE_INVALID' } });
      expect(h.db().factorOn).toBe(true);
      expect(h.db().notices).toEqual([]);
    });

    it('a challenge lost after the redeem still says two-factor was turned off (never silent)', async () => {
      const h = harness({ challengeLost: true });
      await h.issue(CODE);
      expect(await h.verify(CODE)).toMatchObject({ status: 401, body: { code: 'MFA_CHALLENGE_EXPIRED', twoFactorTurnedOff: true } });
      expect(h.db().notices).toEqual(['issued_recovery_code_used']);
    });
  });

  describe('#512 security review: checks that run before anything is consumed', () => {
    const untouched = (db: Db) => {
      expect(db.codes[0]).toMatchObject({ usedAt: null, revokedAt: null });
      expect(db.factorOn).toBe(true);
      expect(db.sessionsRevoked).toBe(0);
      expect(db.notices).toEqual([]);
    };

    it('ABUSE (H1): the account security version moved since the challenge (password reset, sign-out everywhere) → 401 MFA_CHALLENGE_EXPIRED, code unused', async () => {
      const h = harness({ orgRequires: true });
      await h.issue(CODE);
      h.bumpVersion();
      expect(await h.verify(CODE)).toMatchObject({ status: 401, body: { code: 'MFA_CHALLENGE_EXPIRED' } });
      untouched(h.db());
      expect(h.db().securityVersion).toBe(8);
      expect(h.authService.completeChallengedLogin).not.toHaveBeenCalled();
    });

    it.each(['suspended', 'deactivated'])('ABUSE (M1): a %s account keeps its factor and its code → 401 MFA_CHALLENGE_EXPIRED', async (status) => {
      const h = harness({ status });
      await h.issue(CODE);
      expect(await h.verify(CODE)).toMatchObject({ status: 401, body: { code: 'MFA_CHALLENGE_EXPIRED' } });
      untouched(h.db());
    });

    it('ABUSE (L1): an issuer who is no longer a platform administrator nor this organisation\'s CEO → MFA_CODE_INVALID, code unused', async () => {
      const h = harness({ issuerAdmin: false, issuerCeo: false });
      await h.issue(CODE);
      expect(await h.verify(CODE)).toMatchObject({ status: 401, body: { code: 'MFA_CODE_INVALID' } });
      untouched(h.db());
      // Info 4: the audit row names why a code that exists was refused; the client answer does not.
      expect(actions(h.db())).toEqual([AuditAction.MFA_CHALLENGE_FAILED]);
      expect(h.db().audit[0]!.opts).toMatchObject({ metadata: { reason: 'issuer_no_longer_allowed' } });
    });

    it('an issuer who is still this organisation\'s CEO keeps the code working', async () => {
      const h = harness({ issuerAdmin: false, issuerCeo: true });
      await h.issue(CODE);
      expect((await h.verify(CODE)).status).toBe(200);
      expect(h.db().factorOn).toBe(false);
      // Checked bound as the issuer, then the member's identity is bound again before the writes.
      const binds = (h.tenantContext.bindCoreIdentityGucs as jest.Mock).mock.calls.map((call) => (call[1] as { userId: string }).userId);
      expect(binds).toEqual([ISSUER, USER]);
    });

    describe('H95 review: the issuer-bound CEO read', () => {
      const bindsOf = (h: ReturnType<typeof harness>) =>
        (h.tenantContext.bindCoreIdentityGucs as jest.Mock).mock.calls.map((call) => (call[1] as { userId: string; organisationId: string }));

      it('every write in the redeem transaction happens bound as the member; only the CEO read is bound as the issuer, and it comes first', async () => {
        const h = harness({ issuerAdmin: false, issuerCeo: true });
        await h.issue(CODE);
        h.log.length = 0; // the issue itself is setup
        expect((await h.verify(CODE)).status).toBe(200);
        const reads = h.log.filter((e) => e.op === 'ceo-check');
        const writes = h.log.filter((e) => e.op !== 'ceo-check');
        expect(reads).toEqual([{ op: 'ceo-check', boundAs: ISSUER }]);
        expect(writes.map((e) => e.op)).toEqual(expect.arrayContaining(['code.consume', 'factor.disable', 'codes.revoke', 'sessions.revoke', 'version.bump', 'notice.enqueue']));
        expect(writes.every((e) => e.boundAs === USER)).toBe(true);
        expect(h.log.findIndex((e) => e.op === 'ceo-check')).toBeLessThan(h.log.findIndex((e) => e.op !== 'ceo-check'));
        // Same organisation both ways: the rebind never changes the organisation.
        expect(bindsOf(h).map((b) => b.organisationId)).toEqual([ORG, ORG]);
      });

      it('ABUSE: the CEO read throwing still binds the member back, writes nothing and consumes nothing', async () => {
        const h = harness({ issuerAdmin: false, issuerCeo: true, ceoCheckThrows: true });
        await h.issue(CODE);
        h.log.length = 0;
        await expect(h.verify(CODE)).rejects.toThrow('ceo check failed');
        expect(bindsOf(h).map((b) => b.userId)).toEqual([ISSUER, USER]);
        expect(h.log).toEqual([{ op: 'ceo-check', boundAs: ISSUER }]);
        untouched(h.db());
      });

      it('the identity bound for the read is the issuer stored on the code row, never anything from the request', async () => {
        const OTHER_ISSUER = '00000000-0000-4000-8000-0000000e0009';
        const h = harness({ issuerAdmin: false, issuerCeo: true, ceoUserId: OTHER_ISSUER });
        await h.issue(CODE, 60 * 60 * 1000, OTHER_ISSUER);
        expect((await h.verify(CODE)).status).toBe(200);
        expect(bindsOf(h).map((b) => b.userId)).toEqual([OTHER_ISSUER, USER]);
        // The request carries only the challenge token, the code and transport metadata: no identity field exists to use.
        expect(bindsOf(h).every((b) => b.userId === OTHER_ISSUER || b.userId === USER)).toBe(true);
      });

      it.each([
        [1, 'the bind to the issuer'],
        [2, 'the bind back to the member'],
      ] as Array<[1 | 2, string]>)('ABUSE (L-D b): bind call %i failing (%s) writes nothing and leaves the code unused', async (bindThrowsOn) => {
        const h = harness({ issuerAdmin: false, issuerCeo: true, bindThrowsOn });
        await h.issue(CODE);
        h.log.length = 0;
        await expect(h.verify(CODE)).rejects.toThrow(`bind ${bindThrowsOn} failed`);
        // Nothing but (at most) the CEO read happened; no write of any kind, and the code is still live.
        expect(h.log.filter((e) => e.op !== 'ceo-check')).toEqual([]);
        expect(h.db().audit).toEqual([]);
        untouched(h.db());
      });

      it('a platform-admin issuer needs no rebind at all (the definer check is used)', async () => {
        const h = harness({ issuerAdmin: true });
        await h.issue(CODE);
        expect((await h.verify(CODE)).status).toBe(200);
        expect(bindsOf(h)).toEqual([]);
      });
    });

    it('ABUSE (L1, R.3): a member who became a platform administrator after a CEO issued the code → MFA_CODE_INVALID, code unused', async () => {
      const h = harness({ issuerAdmin: false, issuerCeo: true, targetAdmin: true });
      await h.issue(CODE);
      expect(await h.verify(CODE)).toMatchObject({ status: 401, body: { code: 'MFA_CODE_INVALID' } });
      untouched(h.db());
      expect(h.db().audit.map((a) => a.opts)).toEqual([expect.objectContaining({ metadata: expect.objectContaining({ reason: 'target_is_platform_admin' }) })]);
    });

    it('R.3, like Twenty: a code a PLATFORM ADMINISTRATOR issued for a platform administrator redeems (factor reset)', async () => {
      const h = harness({ issuerAdmin: true, targetAdmin: true });
      await h.issue(CODE);
      expect((await h.verify(CODE)).status).toBe(200);
      expect(h.db().factorOn).toBe(false);
      expect(actions(h.db())).toContain(AuditAction.MFA_ISSUED_RECOVERY_CODE_REDEEMED);
    });
  });

  describe('#512 security review M1: a refusal after the factor was removed still says so', () => {
    it('a later sign-in gate refusing (e.g. organisation suspended) keeps its status and code and adds twoFactorTurnedOff', async () => {
      const h = harness({ completeThrows: new ForbiddenException({ code: 'ORGANISATION_SUSPENDED', message: 'x' }) });
      await h.issue(CODE);
      expect(await h.verify(CODE)).toMatchObject({ status: 403, body: { code: 'ORGANISATION_SUSPENDED', twoFactorTurnedOff: true } });
      expect(h.db().factorOn).toBe(false);
      expect(h.db().notices).toEqual(['issued_recovery_code_used']);
    });

    it('the challenge store failing after the commit still answers twoFactorTurnedOff', async () => {
      const h = harness({ challengeConsumeThrows: true });
      await h.issue(CODE);
      expect(await h.verify(CODE)).toMatchObject({ status: 401, body: { code: 'MFA_CHALLENGE_EXPIRED', twoFactorTurnedOff: true } });
    });
  });

  describe('limits and the other code kinds', () => {
    it('a wrong recovery-shaped code: MFA_CODE_INVALID, recovery bucket debited, nothing changed', async () => {
      const h = harness();
      await h.issue(CODE);
      expect(await h.verify(OTHER)).toMatchObject({ status: 401, body: { code: 'MFA_CODE_INVALID' } });
      expect(h.factors.admitRecoveryAttempt).toHaveBeenCalledWith(USER);
      expect(h.db().codes[0]!.usedAt).toBeNull();
      expect(actions(h.db())).toEqual([AuditAction.MFA_CHALLENGE_FAILED]);
      expect(h.db().audit[0]!.opts).toMatchObject({ metadata: { reason: 'code' } });
    });

    it('a six-digit code never touches the recovery bucket or the issued codes', async () => {
      const h = harness();
      await h.issue(CODE);
      expect((await h.verify('123456')).status).toBe(401);
      expect(h.factors.admitRecoveryAttempt).not.toHaveBeenCalled();
      expect(h.db().codes[0]!.usedAt).toBeNull();
    });

    it('the recovery bucket (5 per 15 min) refuses BEFORE any code is checked: 429 MFA_RECOVERY_RATE_LIMITED', async () => {
      const h = harness({ recoveryLimited: true });
      await h.issue(CODE);
      expect(await h.verify(CODE)).toMatchObject({ status: 429, body: { code: 'MFA_RECOVERY_RATE_LIMITED' } });
      expect(h.factors.verify).not.toHaveBeenCalled();
      expect(h.db().codes[0]!.usedAt).toBeNull();
      expect(h.db().factorOn).toBe(true);
    });

    it('a BACKUP code still signs in normally (factor kept), and costs a recovery attempt', async () => {
      const h = harness({ orgRequires: true, mobile: true });
      h.setBackup(BACKUP);
      expect((await h.verify(BACKUP, ['mfa-verify'])).status).toBe(200);
      expect(h.factors.admitRecoveryAttempt).toHaveBeenCalledTimes(1);
      expect(h.db().factorOn).toBe(true);
      expect(h.authService.completeChallengedLogin).toHaveBeenCalledWith(expect.anything(), expect.anything());
    });

    it('R.3: the old 16-character shape is never looked up as an issued code (a backup code that does not match is just invalid)', async () => {
      const h = harness();
      await h.issue(CODE);
      expect(await h.verify(BACKUP)).toMatchObject({ status: 401, body: { code: 'MFA_CODE_INVALID' } });
      expect(h.factors.admitRecoveryAttempt).toHaveBeenCalledTimes(1);
      expect(h.db().codes[0]!.usedAt).toBeNull();
    });

    it('with the PENDING store (today) an issued-looking code is simply MFA_CODE_INVALID', async () => {
      const h = harness({ store: new PendingIssuedRecoveryCodeStore() });
      expect(await h.verify(CODE)).toMatchObject({ status: 401, body: { code: 'MFA_CODE_INVALID' } });
      expect(h.db().factorOn).toBe(true);
    });
  });
});

// Owner H169 (29 Dec 13:30): signing in with an administrator-issued recovery code turns two-factor off, so it cancels the
// member's open own-email change too (the approved §127 statement), after every check and before the first write; no
// refusal cancels anything. The real-database version is in own-email-change.integration.spec.ts.
describe('MfaLoginService — an issued recovery code cancels the open own-email change (owner H169)', () => {
  it('a redeemed code cancels it before the first write (after the issuer-bound read), bound as the member, and records emailChangeCancelled on MFA_DISABLED', async () => {
    const h = harness({ issuerAdmin: false, issuerCeo: true });
    await h.issue(CODE);
    h.openEmailChange();
    h.log.length = 0;
    expect((await h.verify(CODE)).status).toBe(200);
    expect(h.db().openEmailChanges).toBe(0);
    expect(h.log.map((e) => e.op).slice(0, 3)).toEqual(['ceo-check', 'emailChange.cancel', 'code.consume']);
    expect(h.log.find((e) => e.op === 'emailChange.cancel')!.boundAs).toBe(USER);
    const disabled = h.db().audit.find((a) => a.action === AuditAction.MFA_DISABLED)!;
    expect(disabled.opts).toMatchObject({ metadata: { via: 'issued_recovery_code', emailChangeCancelled: 1 } });
  });

  it('ABUSE: not an issued code → the same MFA_CODE_INVALID, and the open change stays open (the cancel rolled back)', async () => {
    const h = harness();
    await h.issue(CODE);
    h.openEmailChange();
    const res = await h.verify(OTHER);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'MFA_CODE_INVALID' });
    expect(h.db().openEmailChanges).toBe(1);
    expect(h.db().factorOn).toBe(true);
  });

  it('ABUSE: the capability gate refuses (409 CLIENT_UPDATE_REQUIRED) → the open change stays open', async () => {
    const h = harness({ orgRequires: true, mobile: true });
    await h.issue(CODE);
    h.openEmailChange();
    expect((await h.verify(CODE)).body).toMatchObject({ code: 'CLIENT_UPDATE_REQUIRED' });
    expect(h.db().openEmailChanges).toBe(1);
  });

  it('ABUSE: the issuer may no longer issue (not CEO, not a platform admin) → refused, the open change stays open, nothing cancelled', async () => {
    const h = harness({ issuerAdmin: false, issuerCeo: false });
    await h.issue(CODE);
    h.openEmailChange();
    h.log.length = 0;
    expect((await h.verify(CODE)).status).toBe(401);
    expect(h.db().openEmailChanges).toBe(1);
    expect(h.log.map((e) => e.op)).not.toContain('emailChange.cancel');
  });

  it('ABUSE: a stale challenge (security version moved) → the open change stays open', async () => {
    const h = harness();
    await h.issue(CODE);
    h.openEmailChange();
    h.bumpVersion();
    expect((await h.verify(CODE)).status).toBe(401);
    expect(h.db().openEmailChanges).toBe(1);
  });
});

