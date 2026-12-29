import { ConflictException, ForbiddenException, HttpException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import QRCode from 'qrcode';

import { AuditAction, AuditService } from '../../audit/audit.service';
import { EnvironmentService } from '../../environment/environment.service';
import { PlatformAdminService } from '../../platform-admin/platform-admin.service';
import { AuthContext } from '../../tenant/auth-context.interface';
import { TenantContextService } from '../../tenant/tenant-context.service';
import { capabilityForSecondFactor, clientCannotFinishSecondFactor, clientUpdateRequiredBody } from '../constants/client-capabilities';
import { hashIssuedRecoveryCode, normaliseIssuedRecoveryCode, normaliseRecoveryCode } from '../mfa/recovery-codes';
import { base32Encode, formatManualKey, totpProvisioningUri } from '../mfa/totp';
import { isOrganisationCeoTx } from '../two-factor/organisation-ceo';
import { IssuedRecoveryCodeStore } from '../two-factor/two-factor-stores';
import { AuthService, LoginResult, RequestMeta } from './auth.service';
import { LoginSecondFactorPolicyService } from './login-second-factor-policy.service';
import { MfaChallengeService, PendingLogin } from './mfa-challenge.service';
import { MfaFactorService } from './mfa-factor.service';
import { MfaSecurityNoticeService } from './mfa-security-notice.service';
import { SecurityVersionService } from './security-version.service';
import { cancelOpenEmailChangesTx } from './email-change-security-reset';
import { retryOnceOnDeadlock } from '../../../utils/retry-once-on-deadlock';
import { RefreshTokenService } from '../token/services/refresh-token.service';

export interface EnrolmentMaterial {
  /** `otpauth://` URI — shown once (QR + "can't scan?" manual key), never stored or logged by the server. */
  otpauthUri: string;
  /** PNG data URL of the same URI, rendered server-side so no QR library or third-party service sees the secret. */
  qrDataUrl: string;
  manualKey: string;
}

/**
 * Account security step 1 — the challenge's failure answers are distinct, STABLE codes a client maps to its screens, each
 * with a `state` the clients can switch on:
 *   - MFA_CODE_INVALID (401, state `invalid_code`) + `attemptsRemaining`: the TRUE number of further attempts this
 *     challenge will accept, from the atomic Redis counter (AUTH_MFA_CHALLENGE_MAX_ATTEMPTS − attempts counted so far).
 *     0 means the next attempt is refused as exhausted — clients show "start again".
 *   - MFA_CHALLENGE_EXPIRED (401, state `expired`): unknown, malformed, expired, already-used or other-transport token —
 *     one identical body, so a token that never existed is indistinguishable from one that lapsed (non-enumerating).
 *   - MFA_CHALLENGE_EXHAUSTED (401, state `locked`): this challenge was destroyed by too many wrong codes.
 *   - MFA_RATE_LIMITED (429, state `locked`, Retry-After): the per-user attempt bucket (LoginAttemptLimiterService).
 * None of them carries any account detail (no email, no name, no remaining recovery codes).
 */
const CHALLENGE_GONE = { code: 'MFA_CHALLENGE_EXPIRED', state: 'expired', message: 'Your sign-in expired. Please sign in again.' } as const;
const CHALLENGE_EXHAUSTED = { code: 'MFA_CHALLENGE_EXHAUSTED', state: 'locked', message: 'Too many incorrect codes. Please sign in again.' } as const;
const CODE_INVALID_MESSAGE = 'That code didn’t work. Check your authenticator app and try again.';
const codeInvalid = (attemptsRemaining: number) => ({ code: 'MFA_CODE_INVALID', state: 'invalid_code', message: CODE_INVALID_MESSAGE, attemptsRemaining }) as const;
/** PR 4: thrown INSIDE the redeem transaction so it rolls back with the issued code still unused. */
class IssuedCodeRedeemAborted extends Error {
  constructor(
    readonly reason: 'client_update_required' | 'invalid' | 'stale',
    readonly organisationRequiresTwoFactor = false,
    /** #512 review Info 4: why a code that WAS found is refused, for the audit row only (the client still gets MFA_CODE_INVALID). */
    readonly refusal: IssuedCodeRefusal | null = null,
  ) {
    super(`issued recovery code redeem aborted: ${reason}`);
  }
}
/** Audit-only reasons a live issued code is refused at redeem. Never sent to the client. */
type IssuedCodeRefusal = 'issuer_no_longer_allowed' | 'target_is_platform_admin';
type RedeemResult = { kind: 'redeemed'; securityVersion: number } | { kind: 'refused'; refusal: IssuedCodeRefusal };

/** Attempts this challenge will still accept after the one just counted (never negative). */
const remainingAfter = (attempt: { attempt: number; maxAttempts: number }) => Math.max(0, attempt.maxAttempts - attempt.attempt);
/** Thrown inside the enrolment transaction on a refused code, so the H148 cancel that ran first rolls back with it. */
class EnrolmentRefused extends Error {}

/**
 * Wave 4 lane MFA — finishing a sign-in that `AuthService.completeLogin` turned into a challenge.
 *
 * verify (requirement `verify`): count the attempt on the challenge (atomic, bounded) → per-user attempt bucket →
 * check the TOTP (±1 step, replay-protected) or a recovery code (single use) in a transaction that COMMITS on its own
 * → consume the challenge (atomic DEL; exactly one caller wins) → `AuthService.completeChallengedLogin` (re-checks every
 * gate, issues the session). A failed code is audited; the response is uniform (no hint whether the code was "close").
 *
 * enrolment (requirement `enroll`, an enforced role without a factor): `startEnrolment` stages a fresh server-generated
 * secret for that account and returns the provisioning material once; `confirmEnrolment` checks a code against the
 * staged secret, stores ten hashed recovery codes, enables MFA (the confirming step is recorded, so it can never be
 * replayed), consumes the challenge and issues the session. The clear recovery codes are returned once with it.
 *
 * The transport is part of the binding: a challenge issued to the mobile app cannot be finished over web and vice versa.
 */
@Injectable()
export class MfaLoginService {
  private readonly logger = new Logger(MfaLoginService.name);

  constructor(
    private readonly challenges: MfaChallengeService,
    private readonly factors: MfaFactorService,
    private readonly authService: AuthService,
    private readonly tenantContext: TenantContextService,
    private readonly audit: AuditService,
    private readonly env: EnvironmentService,
    private readonly refreshTokens: RefreshTokenService,
    private readonly securityVersion: SecurityVersionService,
    private readonly notices: MfaSecurityNoticeService,
    private readonly issuedCodes: IssuedRecoveryCodeStore,
    private readonly policy: LoginSecondFactorPolicyService,
    private readonly platformAdmin: PlatformAdminService,
  ) {}

  async verifyChallenge(token: unknown, code: unknown, mobile: boolean, meta: RequestMeta): Promise<LoginResult> {
    const { login, attempt } = await this.admitted(token, mobile, 'verify');
    await this.factors.admitAttempt(login.userId);
    // PR 4: anything shaped like a recovery code (a backup code or an issued one-time code) also costs one attempt of
    // the recovery bucket (5 per 15 min per user, 429 MFA_RECOVERY_RATE_LIMITED), before it is checked.
    // R.3 (26 Dec): an issued code is 20 characters in groups of 5, a backup code 16 in groups of 4; the shapes never
    // overlap, so at most one of these is set.
    const backupCode = normaliseRecoveryCode(code);
    const issuedCode = normaliseIssuedRecoveryCode(code);
    if (backupCode || issuedCode) await this.factors.admitRecoveryAttempt(login.userId);
    const ctx = this.ctxFor(login);
    const verified = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      const result = await this.factors.verify(manager, login.userId, code, { allowRecoveryCode: true });
      if (result) {
        await this.audit.record(manager, ctx, AuditAction.MFA_CHALLENGE_SUCCEEDED, { targetUserId: login.userId, metadata: { method: result.method, authProvider: login.authProvider } });
        if (result.method === 'recovery_code') {
          await this.audit.record(manager, ctx, AuditAction.MFA_RECOVERY_CODE_USED, { targetUserId: login.userId, metadata: { purpose: 'sign_in', remaining: result.recoveryCodesRemaining } });
        }
      }
      return result;
    });
    if (verified) return this.finish(token as string, login, meta);
    // PR 4: not the factor and not a backup code — maybe a one-time code issued by the CEO or a platform administrator.
    const redeemed = issuedCode ? await this.redeemIssuedCode(login, issuedCode, meta) : null;
    if (redeemed?.kind === 'redeemed') return this.finishAfterFactorRemoved(token as string, login, redeemed.securityVersion, meta);
    // A refused issued code gets its own audit reason; the answer to the client is the same MFA_CODE_INVALID either way.
    await this.recordFailure(ctx, login, redeemed?.kind === 'refused' ? redeemed.refusal : 'code');
    throw new UnauthorizedException(codeInvalid(remainingAfter(attempt)));
  }

  async startEnrolment(token: unknown, mobile: boolean): Promise<EnrolmentMaterial> {
    const { login } = await this.admitted(token, mobile, 'enroll');
    const ctx = this.ctxFor(login);
    const secret = await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      const staged = await this.factors.stageNewSecret(manager, login.userId);
      if (staged) await this.audit.record(manager, ctx, AuditAction.MFA_ENROLMENT_STARTED, { targetUserId: login.userId, metadata: { during: 'sign_in' } });
      return staged;
    });
    // Already enabled (e.g. enrolled from another tab meanwhile): this challenge can no longer enrol.
    if (!secret) throw new ConflictException({ code: 'MFA_ALREADY_ENABLED', message: 'Two-factor authentication is already set up. Please sign in again.' });
    return this.material(login.email, secret);
  }

  async confirmEnrolment(token: unknown, code: unknown, mobile: boolean, meta: RequestMeta): Promise<LoginResult & { recoveryCodes: string[] }> {
    const { login, attempt } = await this.admitted(token, mobile, 'enroll');
    await this.factors.admitAttempt(login.userId);
    const ctx = this.ctxFor(login);
    // #557 delta review L2: a deadlock with a concurrent own-email request() (user row → request row) is retried once.
    const enrolledOutcome = await retryOnceOnDeadlock(() =>
      this.tenantContext.runInTenantContext(ctx, async (manager) => {
        // Owner H148 (a), 28 Dec 09:00 (#557 delta review L1): the approved §127 cancel, FIRST (the request row before the
        // user row mfa_enable_totp writes, the order confirm() uses), in the transaction that turns two-factor on, so no
        // moment exists with two-factor on and the open change still alive. A refused code throws and rolls it back.
        const emailChangeCancelled = await cancelOpenEmailChangesTx(manager, login.userId);
        const enrolled = await this.factors.confirmEnrolment(manager, login.userId, code);
        if (!enrolled) throw new EnrolmentRefused();
        // #512 review L1: enrolling again revokes every issued code still live (none should be; belt and braces).
        await this.issuedCodes.revokeAllForUser(manager, login.userId);
        await this.audit.record(manager, ctx, AuditAction.MFA_ENABLED, { targetUserId: login.userId, metadata: { during: 'sign_in', recoveryCodes: enrolled.length, emailChangeCancelled } });
        // Account security step 1 (P7): the account is told its factor was turned on (no secret or code in the email).
        return { enrolled, notice: await this.notices.enqueue(manager, login.organisationId, login.userId, 'enabled') };
      }),
    ).catch((error: unknown) => {
      if (error instanceof EnrolmentRefused) return null;
      throw error;
    });
    const codes = enrolledOutcome?.enrolled ?? null;
    if (enrolledOutcome) this.notices.publish(enrolledOutcome.notice);
    if (!codes) {
      await this.recordFailure(ctx, login, 'enrolment_code');
      throw new UnauthorizedException(codeInvalid(remainingAfter(attempt)));
    }
    // Enabling MFA is a security change: the account's security version moves, which ends every other session and
    // would also invalidate this challenge's snapshot — so the pending login is refreshed to the new version first.
    const refreshed = { ...login, securityVersion: await this.bumpAndRevokeOthers(ctx) };
    const result = await this.finish(token as string, refreshed, meta);
    return { ...result, recoveryCodes: codes };
  }

  async cancel(token: unknown): Promise<void> {
    await this.challenges.discard(token);
  }

  /** QR (PNG data URL, rendered locally) + URI + grouped manual key. Exposed for authenticated enrolment too. */
  async material(accountName: string, secret: Buffer): Promise<EnrolmentMaterial> {
    const secretBase32 = base32Encode(secret);
    const otpauthUri = totpProvisioningUri({ issuer: this.env.get('AUTH_MFA_ISSUER'), accountName, secretBase32 });
    const qrDataUrl = await QRCode.toDataURL(otpauthUri, { errorCorrectionLevel: 'M', margin: 1, width: 220 });
    return { otpauthUri, qrDataUrl, manualKey: formatManualKey(secretBase32) };
  }

  // ------------------------------------------------------------------ internals

  /**
   * Admin sign-in like Twenty, PR 4 (API contract 7.4b; Twenty two-factor-authentication-recovery.service.ts:350 resets
   * 2FA and revokes every session): redeems an ISSUED one-time recovery code at a `verify` challenge, in ONE transaction
   * bound to the member's organisation:
   *   1. the locking peek (`findRedeemable`, FOR UPDATE) — null → not an issued code (the caller answers MFA_CODE_INVALID);
   *   2. the PR 4a capability gate, BEFORE anything is consumed (lead review of #507, item 3): when the re-run gate could
   *      answer `enroll` (`enrolmentCouldFollowFactorRemoval`, a deliberate superset) and this is a mobile client without
   *      `mfa-enrol`, the transaction is ROLLED BACK — the code stays unused, the factor stays on, no session is revoked,
   *      no notice is queued — and the answer is 409 CLIENT_UPDATE_REQUIRED with one MFA_CLIENT_UPDATE_REQUIRED audit row;
   *   3. consume (single use), turn the factor off, revoke the member's other live codes and EVERY session, bump the
   *      security version, audit, and queue the `issued_recovery_code_used` notice — all or nothing.
   * The notice is published after commit. Returns the new security version, or null for "not an issued code".
   */
  private async redeemIssuedCode(login: PendingLogin, normalised: string, meta: RequestMeta): Promise<RedeemResult | null> {
    const ctx = this.ctxFor(login);
    // Same transport rule as AuthService.completeLogin (any non-web target counts as mobile), from what the sign-in asked for.
    const mobileTransport = login.mobile || (login.requestedApplicationTarget !== null && login.requestedApplicationTarget !== 'manager_web');
    let outcome: { notice: { id: string; organisationId: string } | null; securityVersion: number } | null;
    try {
      // #557 delta review L2: a deadlock with a concurrent own-email request() (user row → request row) is retried once.
      outcome = await retryOnceOnDeadlock(() => this.tenantContext.runInTenantContext(ctx, async (manager) => {
        const found = await this.issuedCodes.findRedeemable(manager, login.userId, hashIssuedRecoveryCode(normalised));
        if (!found) return null;
        // #512 review H1: the challenge is bound to the account's security version when it was issued. A password reset,
        // revocation or MFA change since then kills it here too (the TOTP path gets this from completeChallengedLogin,
        // which this path cannot rely on because it moves the version itself). Row-locked, so nothing changes it meanwhile.
        const [account] = await manager.query<Array<{ security_version: string | number; status: string }>>(
          'SELECT security_version, status FROM core."user" WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE',
          [login.userId],
        );
        if (!account || Number(account.security_version) !== login.securityVersion) throw new IssuedCodeRedeemAborted('stale');
        // #512 review M1 (part): an account that could not finish signing in anyway keeps its factor and its code.
        if (account.status !== 'active' && account.status !== 'invited') throw new IssuedCodeRedeemAborted('stale');
        // #512 review L1: the issuer must STILL be allowed to issue it (this organisation's CEO, or a live platform admin),
        // and, for a CEO's code, the member must not have become a platform administrator since (R.3). Otherwise the code is dead.
        // The CEO check reads the issuer's own manager_profile and role rows, which the member's RLS view cannot see (a
        // member without manager.manage sees only its own profile and its workspace). So it runs bound as the issuer, in
        // the same organisation and transaction, and the member's identity is bound again before anything is written.
        const issuerIsPlatformAdmin = await this.platformAdmin.isPlatformAdminTx(manager, { userId: found.issuedBy });
        let issuerIsCeo = false;
        if (!issuerIsPlatformAdmin) {
          await this.tenantContext.bindCoreIdentityGucs(manager, { organisationId: login.organisationId, workspaceId: null, userId: found.issuedBy, role: '' });
          try {
            issuerIsCeo = await isOrganisationCeoTx(manager, found.issuedBy, login.organisationId);
          } finally {
            // The member's binding back. bindCoreIdentityGucs also resets admin_scope and the team / upgrade scopes to '',
            // so nothing in this transaction may set those before this point and rely on them after it (nothing does).
            await this.tenantContext.bindCoreIdentityGucs(manager, ctx);
          }
        }
        if (!(issuerIsPlatformAdmin || issuerIsCeo)) throw new IssuedCodeRedeemAborted('invalid', false, 'issuer_no_longer_allowed');
        // R.3 (26 Dec, like Twenty's generateRecoveryCode): only a platform administrator may recover a platform
        // administrator. A code a CEO issued is dead once its member holds the claim; an administrator's code is not.
        if (!issuerIsPlatformAdmin && (await this.platformAdmin.isPlatformAdminTx(manager, { userId: login.userId }))) {
          throw new IssuedCodeRedeemAborted('invalid', false, 'target_is_platform_admin');
        }
        const { organisationRequiresTwoFactor, enrolmentCouldFollow } = await this.policy.enrolmentCouldFollowFactorRemoval(manager, login.organisationId);
        if (enrolmentCouldFollow && clientCannotFinishSecondFactor('enroll', mobileTransport, meta.clientCapabilities)) {
          throw new IssuedCodeRedeemAborted('client_update_required', organisationRequiresTwoFactor);
        }
        // Owner H169 (29 Dec 13:30): the approved §127 cancel, after every check (so a refusal, which returns or throws above,
        // cancels nothing, and the H95 rule "the issuer-bound read comes before any write" holds) and before the first write.
        // Bound as the member, in the member's organisation. A failed consume or factor-off below throws and rolls it back.
        const emailChangeCancelled = await cancelOpenEmailChangesTx(manager, login.userId);
        if (!(await this.issuedCodes.consume(manager, found.id))) throw new IssuedCodeRedeemAborted('invalid');
        // The challenge is a `verify` one, so a factor existed; if it was switched off meanwhile, nothing is consumed.
        if (!(await this.factors.disable(manager, login.userId))) throw new IssuedCodeRedeemAborted('invalid');
        await this.issuedCodes.revokeAllForUser(manager, login.userId);
        await this.refreshTokens.revokeAllForUser(manager, login.userId, 'mfa_issued_recovery_code');
        await this.securityVersion.bumpUser(manager, login.userId);
        await this.audit.record(manager, ctx, AuditAction.MFA_CHALLENGE_SUCCEEDED, { targetUserId: login.userId, metadata: { method: 'issued_recovery_code', authProvider: login.authProvider } });
        await this.audit.record(manager, ctx, AuditAction.MFA_ISSUED_RECOVERY_CODE_REDEEMED, { targetUserId: login.userId, metadata: { issuerId: found.issuedBy, organisationRequiresTwoFactor } });
        await this.audit.record(manager, ctx, AuditAction.MFA_DISABLED, { targetUserId: login.userId, metadata: { via: 'issued_recovery_code', emailChangeCancelled } });
        const notice = await this.notices.enqueue(manager, login.organisationId, login.userId, 'issued_recovery_code_used');
        const [row] = await manager.query<Array<{ security_version: string | number }>>('SELECT security_version FROM core."user" WHERE id = $1', [login.userId]);
        return { notice, securityVersion: Number(row?.security_version) };
      }));
    } catch (error) {
      if (!(error instanceof IssuedCodeRedeemAborted)) throw error;
      if (error.reason === 'invalid') return error.refusal ? { kind: 'refused', refusal: error.refusal } : null;
      if (error.reason === 'stale') throw new UnauthorizedException(CHALLENGE_GONE);
      await this.tenantContext.runInTenantContext(ctx, (manager) =>
        this.audit.record(manager, ctx, AuditAction.MFA_CLIENT_UPDATE_REQUIRED, {
          targetUserId: login.userId,
          metadata: { requirement: 'enroll', during: 'issued_recovery_code', authProvider: login.authProvider, organisationRequiresTwoFactor: error.organisationRequiresTwoFactor, requiredCapability: capabilityForSecondFactor('enroll') },
        }),
      );
      throw new ConflictException(clientUpdateRequiredBody('enroll'));
    }
    if (!outcome) return null;
    this.notices.publish(outcome.notice);
    return { kind: 'redeemed', securityVersion: outcome.securityVersion };
  }

  /**
   * After an issued code turned the factor off: consume the challenge, then run the sign-in convergence point again with
   * the NEW security version and the second-factor gate ON (200 with a session, or 409 `enroll` with a fresh challenge
   * when the organisation requires two-factor). Every answer carries `twoFactorTurnedOff: true`, also when the challenge
   * was lost meanwhile or a later gate (organisation suspended, sign-in method off, application access, workspace host)
   * refuses the sign-in — two-factor is never removed silently (#512 review M1: such a refusal is decorated, not hidden).
   */
  private async finishAfterFactorRemoved(token: string, login: PendingLogin, securityVersion: number, meta: RequestMeta): Promise<LoginResult> {
    let consumed: boolean;
    try {
      consumed = await this.challenges.consume(token);
    } catch {
      consumed = false; // Redis down after the commit: the factor IS off, so say so (the email is queued either way).
    }
    if (!consumed) throw new UnauthorizedException({ ...CHALLENGE_GONE, twoFactorTurnedOff: true });
    try {
      return await this.authService.completeChallengedLogin({ ...login, securityVersion }, meta, { afterFactorRemoved: true });
    } catch (error) {
      if (!(error instanceof HttpException)) throw error;
      const response = error.getResponse();
      if (typeof response === 'object' && response !== null && (response as { twoFactorTurnedOff?: unknown }).twoFactorTurnedOff === true) throw error;
      const body = typeof response === 'string' ? { message: response } : (response as Record<string, unknown>);
      throw new HttpException({ ...body, twoFactorTurnedOff: true }, error.getStatus());
    }
  }

  private async admitted(token: unknown, mobile: boolean, requirement: PendingLogin['requirement']): Promise<{ login: PendingLogin; attempt: { attempt: number; maxAttempts: number } }> {
    const attempt = await this.challenges.attempt(token);
    if (!attempt.ok) {
      throw new UnauthorizedException(attempt.reason === 'exhausted' ? CHALLENGE_EXHAUSTED : CHALLENGE_GONE);
    }
    // Bound to the transport the sign-in started on, and to the step it is waiting for.
    if (attempt.login.mobile !== mobile) throw new UnauthorizedException(CHALLENGE_GONE);
    if (attempt.login.requirement !== requirement) {
      throw new ForbiddenException({ code: 'MFA_WRONG_STEP', message: requirement === 'enroll' ? 'This sign-in needs your existing authenticator code.' : 'This sign-in needs two-factor setup first.' });
    }
    return { login: attempt.login, attempt: { attempt: attempt.attempt, maxAttempts: attempt.maxAttempts } };
  }

  private ctxFor(login: PendingLogin): AuthContext {
    return { organisationId: login.organisationId, workspaceId: null, userId: login.userId, role: '' };
  }

  /** Single use: only the caller whose DEL removed the challenge may issue the session. */
  private async finish(token: string, login: PendingLogin, meta: RequestMeta): Promise<LoginResult> {
    if (!(await this.challenges.consume(token))) throw new UnauthorizedException(CHALLENGE_GONE);
    return this.authService.completeChallengedLogin(login, meta);
  }

  /** Every session of the account ends (the challenge's sign-in gets a brand-new one) and its security version moves. */
  private async bumpAndRevokeOthers(ctx: AuthContext): Promise<number> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      await this.refreshTokens.revokeAllForUser(manager, ctx.userId, 'mfa_enabled');
      await this.securityVersion.bumpUser(manager, ctx.userId);
      const [row] = await manager.query<Array<{ security_version: string | number }>>('SELECT security_version FROM core."user" WHERE id = $1', [ctx.userId]);
      return Number(row?.security_version);
    });
  }

  private async recordFailure(ctx: AuthContext, login: PendingLogin, reason: 'code' | 'enrolment_code' | IssuedCodeRefusal): Promise<void> {
    try {
      await this.tenantContext.runInTenantContext(ctx, (manager) =>
        this.audit.record(manager, ctx, AuditAction.MFA_CHALLENGE_FAILED, { targetUserId: login.userId, metadata: { reason, authProvider: login.authProvider } }),
      );
    } catch (error) {
      this.logger.warn(`mfa failure audit not written: ${(error as Error).message}`);
    }
  }
}
