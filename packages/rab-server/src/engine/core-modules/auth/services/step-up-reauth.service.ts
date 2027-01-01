import { createHash, randomBytes } from 'node:crypto';

import { ForbiddenException, HttpException, HttpStatus, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import { AuditAction, AuditService } from '../../audit/audit.service';
import { EnvironmentService } from '../../environment/environment.service';
import { TOKEN_BUCKET_SCRIPT } from '../../rate-limit/token-bucket';
import { AuthContext } from '../../tenant/auth-context.interface';
import { TenantContextService } from '../../tenant/tenant-context.service';
import { AuthCacheRedisClientProvider } from './auth-cache-redis-client.provider';
import { MfaFactorService } from './mfa-factor.service';
import { PasswordHashingService } from './password-hashing.service';
import { maskRedisSecrets } from '../../../worker-shared/redis-connection-profiles';

type StepUpCtx = Pick<AuthContext, 'organisationId' | 'workspaceId' | 'userId'> & Partial<Pick<AuthContext, 'sessionId' | 'inspectedBy'>>;

export interface StepUpProof {
  currentPassword: string;
  /** Six-digit TOTP, or (where allowed) a one-time recovery code. */
  code?: string;
}

/**
 * Account security step 1 (P4/P6): a proof whose password is OPTIONAL — absent, the caller must instead hold a fresh
 * step-up grant for THIS session (see `assertIdentityProof` / `assertProofOrRecentStepUp`).
 */
export interface OptionalPasswordProof {
  currentPassword?: string;
  code?: string;
  /**
   * Owner decision 5: the one action this proof is for (an ACTION_BOUND_STEP_UP_ACTIONS member). When present and the factor
   * was verified, a single-use grant bound to this session AND this action is recorded beside the ordinary grant.
   */
  action?: ActionBoundStepUpAction;
}

/**
 * How a step-up grant was earned. `password` = POST /auth/step-up with the password; `sso_reauth` = a forced provider
 * re-authentication of a provider identity already linked to this account (OidcReauthService); `sign_in` = the fresh
 * credential sign-in that created the session (lane D). A grant written before step 1 carries no `via`: it can only
 * have come from POST /auth/step-up, so it is read as `password`.
 */
export type StepUpGrantVia = 'password' | 'sso_reauth' | 'sign_in';

interface StepUpGrant {
  u: string;
  mfa: boolean;
  at: number;
  via: StepUpGrantVia;
}

const PASSWORD_MESSAGE = 'Re-enter your current password to continue.';

/**
 * How many step-up password checks may be attempted (every entry point here that checks a password: POST /auth/step-up,
 * the inline proofs, the legacy password-only sites). Code constants like ADMIN_MFA_RESET_LIMIT, in two buckets debited
 * together in one atomic token-bucket step (a check refused by either bucket burns neither):
 *
 * - STEP_UP_PASSWORD_LIMIT, per user AND session (owner H114 (b), 1 Jan 2027; #525 review Low-2): 10, refilling over
 *   15 minutes (one more every 90 s), the number the single per-user bucket had. Someone holding a stolen live session
 *   but not the password is slowed to ten guesses, then one per 90 s, on THAT session only: the real user's other
 *   sessions keep their own ten, so one session can no longer lock the account out of every step-up.
 * - STEP_UP_PASSWORD_USER_CEILING, per user across every session: 30 over the same 15 minutes (3 x), so guessing stays
 *   bounded however many sessions it is spread over. One session alone refills at a third of the ceiling's rate, so it
 *   can never empty the ceiling by itself.
 *
 * A correct password empties this session's count and the account's ceiling (as the single bucket was emptied), never
 * another session's. A check with no session id (none reaches here from a request today) shares one "no session" bucket
 * at the per-session numbers. Fail closed: Redis unavailable or a malformed reply -> 503, never "allow".
 * Keys (the same atomic token bucket the sign-in limiter uses; only hashes, never an id in clear; the braces around the
 * user hash are literal, a Redis Cluster hash tag, so both keys of the one EVAL share a slot):
 * `crewflow:<NODE_ENV>:login-rate:step-up-password:{<sha256(userId)>}` (ceiling) and
 * `crewflow:<NODE_ENV>:login-rate:step-up-password:{<sha256(userId)>}:session:<sha256(sessionId)>` (per session).
 */
export const STEP_UP_PASSWORD_LIMIT = { capacity: 10, windowMs: 15 * 60 * 1000 } as const;
export const STEP_UP_PASSWORD_USER_CEILING = { capacity: 30, windowMs: 15 * 60 * 1000 } as const;

/**
 * Lane D (M10-2): the sensitive operations gated by `assertRecentStepUp` (recorded on the refusal audit row). Adding an
 * operation = calling `assertRecentStepUp(ctx, '<action>')` in its service before any write, plus an abuse-case test.
 */
export const STEP_UP_ACTIONS = [
  'organisation.auth_providers.update',
  'platform.smtp_config.update',
  // SMTP-TLS-01 follow-up: the SMTP test can use the STORED SMTP password.
  'platform.smtp_config.test',
  'platform.maintenance_mode.update',
  'platform.admin_inspect.start',
  'role.create',
  'role.update',
  'role.delete',
  'member.role.change',
  'member.suspend',
  'member.reinstate',
  'user.deactivate',
  'user.reactivate',
  'user.password_reset',
  // 'user.email.change' and 'user.pending_email.change' are gone (H103, owner 27 Dec 04:15, like Twenty): no one changes
  // another person's email, so the routes that needed them were removed.
  // Admin panel follow-up (B3 / P7): organisation suspension, "Sign out everywhere", queue job retry/delete and email
  // replay name themselves on the refusal audit row (and need a fresh step-up grant, which an SSO-only admin earns by
  // re-authenticating — no inline password field). Platform-admin grant/revoke left this list with owner rules R.4
  // (H100 (a)): they take the actor's own fresh authenticator code in the request (`assertFreshCurrentCode`).
  'organisation.suspend',
  'organisation.reactivate',
  'user.sessions.revoke',
  'platform.queue_jobs.retry',
  'platform.queue_jobs.delete',
  'platform.email.replay',
  // AI Phase 1 (AI-F2): a platform administrator turning one organisation's AI switch on or off.
  'organisation.ai.update',
  // AI Phase 1 "real models only" (D7): the organisation's CEO pinning or clearing a tier's model in Settings → AI.
  'organisation.ai.model.update',
  // AI Phase 5a (security rule 6.4, PHASE5_TWENTY_PLAN §2.3): approving a HIGH-impact AI write proposal (more than 10
  // people affected; `AI_PROPOSAL_STEP_UP_ACTION` in @rab/shared). Normal-impact approvals need no step-up (D4).
  'ai.proposal.approve_high_impact',
  // AI Phase 4 (P4-D4): the organisation's CEO creating, editing, deleting or switching a skill in Settings → AI.
  'organisation.ai.skill.update',
  // C1 / CD-4 (p4 merge): the CEO setting, replacing or clearing the workspace instructions.
  'organisation.ai.instructions.update',
  // AI Phase 6a (storage only until EX-3): the CEO creating, editing or deleting an agent, its triggers or its role flags.
  'organisation.ai.agent.update',
  // Owner decision 5 (2026-11-21): approving pay needs a fresh proof (password + the authenticator code when enrolled) at the
  // moment of approval, on top of the maker-checker rule. Approve / bulk-approve of payroll records, and finalising a run.
  'payroll.record.approve',
  'payroll.run.finalise',
  // M5 payroll adjustments (owner decisions 3 + 5): approving a correction, bonus or expense needs a fresh proof.
  'payroll.adjustment.approve',
  // M5 holiday pay (owner decision 4): the organisation's rolled-up rate or "payroll provider handles it".
  'payroll.holiday_pay.update',
] as const;
export type StepUpAction = (typeof STEP_UP_ACTIONS)[number];

/**
 * Owner decision 5 (2026-11-21, "a fresh 2FA check at approval, no override"): actions that need a proof made FOR THEM.
 * `assertFreshSecondFactorForAction` refuses an approver with no authenticator factor, never accepts a sign-in grant or a
 * grant earned for another action, and burns the grant on use (one proof = one approval call). Lane P2 adds
 * `payroll.adjustment.approve` and `payroll.holiday_pay.update` here (each must also be in STEP_UP_ACTIONS).
 */
export const ACTION_BOUND_STEP_UP_ACTIONS = ['payroll.record.approve', 'payroll.run.finalise', 'payroll.adjustment.approve', 'payroll.holiday_pay.update'] as const satisfies readonly StepUpAction[];
export type ActionBoundStepUpAction = (typeof ACTION_BOUND_STEP_UP_ACTIONS)[number];

/**
 * #529 review LOW-1: the audit name of an action proved by `assertFreshCurrentCode` (the actor's own fresh code in the
 * request). Deliberately NOT part of STEP_UP_ACTIONS, so `assertRecentStepUp` can never accept a window grant for them.
 */
export type FreshCodeAuditAction = 'platform.admin.grant' | 'platform.admin.revoke';

type FailureReason = 'password' | 'password_rate_limited' | 'mfa_code' | 'mfa_code_missing' | 'step_up_required' | 'sso_reauth_required' | 'mfa_enrolment_required';

const ENROLMENT_MESSAGE = 'Set up two-step sign-in (an authenticator app) in your account settings before you approve pay.';

/**
 * P2.8 — "sudo mode" for destructive actions. The caller's EXISTING session already proves who they are; this proves
 * they can still produce the password (and, since wave 4, their second factor), right now — a hijacked-but-live session
 * (stolen cookie/token) cannot alone perform the action. It reuses the exact `PasswordHashingService` primitive login
 * uses and is timing-uniform with login's wrong-password path: an account with no password (OAuth-only) still runs one
 * real argon2 verify against a dummy hash. Every assertion THROWS (never a boolean a caller could forget to check).
 *
 * Wave 4 lane MFA — three entry points:
 *  - `assertPasswordAndSecondFactor(ctx, proof)`: password AND (if the account has MFA) a current code, inline in the
 *    same request. Used by MFA management (disable, regenerate recovery codes) and the platform-admin MFA reset — always,
 *    no flag. The code is replay-protected and burned in its own committed transaction.
 *  - `stepUp(ctx, proof)` + `assertRecentStepUp(ctx)`: `POST /auth/step-up` records a grant for THIS session (Redis,
 *    AUTH_STEP_UP_WINDOW_SECONDS, default 5 min; keyed by a hash of the session id); any service can then require a recent
 *    password+MFA proof without its own password field. Fail closed: Redis unavailable ⇒ 503.
 *  - `assertCurrentPassword(ctx, password, mfaCode?)`: the pre-existing password-only call sites (platform-admin
 *    grant/revoke, organisation suspend/reactivate, user deletion). With AUTH_STEP_UP_MFA_FOR_LEGACY_ACTIONS=true an
 *    enrolled actor must ALSO present `mfaCode` or hold a recent step-up.
 *    Default false until those dialogs gain a code field (see the security trade-off in WAVE4_LANE_MFA_REPORT.md).
 *
 * Lane D (M10-2) — `assertRecentStepUp` now HAS callers: every sensitive operation listed in `STEP_UP_ACTIONS` calls it
 * in its SERVICE (layer 2; a controller check alone would not count). A fresh credential sign-in (`completeLogin`:
 * password / Google / Microsoft, plus the second factor whenever the account has one) records the same grant for the
 * session it creates (`recordSignInGrant`) — OIDC `max_age` semantics: "authenticated within the window" — so a user
 * who has just signed in is not asked again, while a session that is older than the window (a stolen cookie, an
 * unattended machine) must re-prove password (+ code) through `POST /auth/step-up`. A refresh or a session restore never
 * creates a grant; a cross-host login handoff only carries the source session's grant over, with its ORIGINAL time.
 *
 * Admin Inspect contexts (`ctx.inspectedBy`) are always refused: an inspecting admin never re-authenticates as the target.
 * Every failure is audited (`auth.step_up_failed`, reason only) in a transaction of its own.
 */
@Injectable()
export class StepUpReauthService {
  private readonly logger = new Logger(StepUpReauthService.name);
  private dummyHashPromise?: Promise<string>;

  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly passwordHashing: PasswordHashingService,
    private readonly factors: MfaFactorService,
    private readonly audit: AuditService,
    private readonly env: EnvironmentService,
    private readonly redis: AuthCacheRedisClientProvider,
  ) {}

  private getDummyHash(): Promise<string> {
    this.dummyHashPromise ??= this.passwordHashing.hash(randomBytes(32).toString('hex'));
    return this.dummyHashPromise;
  }

  /**
   * Reads via `core.auth_find_password_hash_by_user_id` — a SECURITY DEFINER function, never a plain
   * `manager.findOne(User, { select: ['passwordHash'] })`. `RevokeUserPasswordHashSelectFromApp1786669800000` revoked
   * `rab_app`'s SELECT on `password_hash`; see `AuthFindPasswordHashByUserId1786703000000`.
   *
   * Wave 4: with AUTH_STEP_UP_MFA_FOR_LEGACY_ACTIONS=true, an actor with MFA must also present `mfaCode` (TOTP only) or
   * hold a recent `/auth/step-up` grant for this session.
   */
  async assertCurrentPassword(ctx: StepUpCtx, currentPassword: string, mfaCode?: string): Promise<void> {
    this.refuseInspection(ctx);
    await this.verifyPassword(ctx, currentPassword);
    if (this.env.get('AUTH_STEP_UP_MFA_FOR_LEGACY_ACTIONS') !== true) return;
    if (!(await this.hasMfa(ctx))) return;
    if (mfaCode !== undefined && mfaCode !== '') {
      await this.verifySecondFactor(ctx, mfaCode, false);
      return;
    }
    if (await this.hasRecentGrant(ctx, true)) return;
    await this.recordFailure(ctx, 'mfa_code_missing');
    throw new ForbiddenException({ code: 'STEP_UP_MFA_REQUIRED', message: 'Enter the code from your authenticator app to continue.' });
  }

  /**
   * Owner rules 26 Dec 21:00, R.2 / R.3 / R.4 (like Twenty's `assertFreshStepUpAuthenticationOrThrow`,
   * two-factor-authentication.service.ts:338-374, used by generateTwoFactorAuthenticationBackupCodes): a fresh CURRENT
   * authenticator code in THIS request, nothing else. TOTP only: no backup or recovery code, no password, and neither a
   * session grant nor an earlier step-up window ever stands in for it. The account must have two-factor on
   * (`opts.notEnabled` is thrown otherwise, checked first so no attempt is spent). A missing code is 403
   * STEP_UP_MFA_REQUIRED with `opts.requiredMessage`; a wrong or replayed code is 403 STEP_UP_MFA_INVALID. The code is
   * burned in its own committed transaction (replay protection holds even if the caller's action then fails), and every
   * attempt costs the per-user factor bucket; all audited.
   */
  async assertFreshCurrentCode(
    ctx: StepUpCtx,
    code: string | null | undefined,
    opts: { requiredMessage: string; notEnabled: HttpException; action?: FreshCodeAuditAction },
  ): Promise<void> {
    this.refuseInspection(ctx);
    if (!(await this.hasMfa(ctx))) {
      await this.recordFailure(ctx, 'mfa_enrolment_required', opts.action);
      throw opts.notEnabled;
    }
    // #529 review INFO-3: a JSON null is a missing code (no attempt spent), never a wrong one.
    if (code === undefined || code === null || code === '') {
      await this.recordFailure(ctx, 'mfa_code_missing', opts.action);
      throw new ForbiddenException({ code: 'STEP_UP_MFA_REQUIRED', message: opts.requiredMessage });
    }
    await this.verifySecondFactor(ctx, code, false, opts.action);
  }

  /**
   * Owner H103 / §R.4 (changing your own email), like Twenty's `assertStepUpAuthenticationIfEnabledOrThrow`
   * (user.resolver.ts:799-806): when the account has two-factor on, a fresh CURRENT authenticator code in this request
   * (TOTP only, replay-protected, no grant stands in); when it is off, nothing (no code and no password). Admin Inspect is
   * always refused. Missing → 403 STEP_UP_MFA_REQUIRED, wrong or replayed → 403 STEP_UP_MFA_INVALID; both audited.
   */
  async assertCurrentCodeIfEnabled(ctx: StepUpCtx, code: string | undefined, opts: { requiredMessage: string }): Promise<void> {
    this.refuseInspection(ctx);
    if (!(await this.hasMfa(ctx))) return;
    if (code === undefined || code === '') {
      await this.recordFailure(ctx, 'mfa_code_missing');
      throw new ForbiddenException({ code: 'STEP_UP_MFA_REQUIRED', message: opts.requiredMessage });
    }
    await this.verifySecondFactor(ctx, code, false);
  }

  /**
   * Password AND — when the account has an enabled factor — a current code, both in this request. Returns which factor
   * was used (null when the account has none). `allowRecoveryCode` lets a user who lost their device still disable or
   * regenerate with a recovery code (single use).
   */
  async assertPasswordAndSecondFactor(ctx: StepUpCtx, proof: StepUpProof, opts: { allowRecoveryCode: boolean }): Promise<{ method: 'totp' | 'recovery_code' | null }> {
    this.refuseInspection(ctx);
    await this.verifyPassword(ctx, proof.currentPassword);
    if (!(await this.hasMfa(ctx))) return { method: null };
    const method = await this.verifySecondFactor(ctx, proof.code, opts.allowRecoveryCode);
    return { method };
  }

  /**
   * `POST /auth/step-up`: proves password (+ factor when enrolled) and records a short grant for this session.
   *
   * Account security step 1 (P6): with NO password, this completes an SSO re-authentication instead — the session must
   * already hold a fresh `sso_reauth` grant (a forced provider re-authentication of a linked identity), and an enrolled
   * account adds its current TOTP here, which upgrades that grant to `mfa: true` WITHOUT extending it (same `at`, same
   * remaining lifetime). Without such a grant the answer is the usual password refusal; nothing is recorded.
   */
  async stepUp(ctx: StepUpCtx, proof: OptionalPasswordProof): Promise<{ validUntil: string; mfa: boolean }> {
    if (!ctx.sessionId) throw new ForbiddenException(PASSWORD_MESSAGE);
    if (proof.currentPassword === undefined || proof.currentPassword === '') return this.completeSsoStepUp(ctx, proof.code, proof.action);
    if (proof.action !== undefined && !(await this.hasMfa(ctx))) await this.refuseUnenrolled(ctx, proof.action);
    const { method } = await this.assertPasswordAndSecondFactor(ctx, { currentPassword: proof.currentPassword, code: proof.code }, { allowRecoveryCode: false });
    const windowMs = this.env.get('AUTH_STEP_UP_WINDOW_SECONDS') * 1000;
    const grant = JSON.stringify({ u: ctx.userId, mfa: method !== null, at: Date.now(), via: 'password' } satisfies StepUpGrant);
    try {
      await this.redis.client.set(this.grantKey(ctx.sessionId), grant, 'PX', windowMs);
      if (proof.action !== undefined && method === 'totp') await this.writeActionGrant(ctx.sessionId, ctx.userId, proof.action, 'password', windowMs);
    } catch (error) {
      throw this.unavailable(error);
    }
    await this.tenantContext.runInTenantContext({ ...ctx, role: '' } as AuthContext, (manager) =>
      this.audit.record(manager, ctx, AuditAction.STEP_UP_SUCCEEDED, { targetUserId: ctx.userId, metadata: { method: method ?? 'password' } }),
    );
    return { validUntil: new Date(Date.now() + windowMs).toISOString(), mfa: method !== null };
  }

  /**
   * A recent `stepUp()` on THIS session (same user, within the window). When the account has MFA, the grant must have
   * included the factor. Throws 403 STEP_UP_REQUIRED otherwise.
   */
  async assertRecentStepUp(ctx: StepUpCtx, action?: StepUpAction): Promise<void> {
    this.refuseInspection(ctx);
    const mfa = await this.hasMfa(ctx);
    if (await this.hasRecentGrant(ctx, mfa)) return;
    await this.recordFailure(ctx, 'step_up_required', action);
    // `mfa` tells the client which proof the dialog must collect (never anything about another account).
    throw new ForbiddenException({ code: 'STEP_UP_REQUIRED', mfa, message: 'Confirm it’s you to continue.' });
  }

  /**
   * Owner decision 5: the proof an approval action needs, checked in the SERVICE before any write.
   *  - the actor must have an enabled authenticator factor (403 STEP_UP_MFA_ENROLMENT_REQUIRED otherwise; no password-only path);
   *  - THIS session must hold a grant recorded by `POST /auth/step-up` with `action` = this action and a verified TOTP code
   *    (never a sign-in grant, never the ordinary session grant, never a grant for another action), within the window;
   *  - the grant is read and deleted in one Redis GETDEL, so it serves exactly one call (a second approval needs a new code).
   * Refusals are audited with the action and answered 403 STEP_UP_REQUIRED with `action`, so the web dialog asks for a
   * proof for this action. Redis unavailable ⇒ 503 (fail closed). Admin Inspect is refused.
   */
  async assertFreshSecondFactorForAction(ctx: StepUpCtx, action: ActionBoundStepUpAction): Promise<void> {
    this.refuseInspection(ctx);
    if (!(await this.hasMfa(ctx))) await this.refuseUnenrolled(ctx, action);
    let raw: string | null = null;
    if (ctx.sessionId) {
      try {
        raw = await this.redis.client.getdel(this.actionGrantKey(ctx.sessionId, action));
      } catch (error) {
        throw this.unavailable(error);
      }
    }
    if (raw && this.validActionGrant(raw, ctx.userId)) return;
    await this.recordFailure(ctx, 'step_up_required', action);
    throw new ForbiddenException({ code: 'STEP_UP_REQUIRED', mfa: true, action, message: 'Confirm it’s you with your authenticator code to continue.' });
  }

  private validActionGrant(raw: string, userId: string): boolean {
    try {
      const g = JSON.parse(raw) as { u?: string; mfa?: boolean; at?: number; via?: string };
      if (g.u !== userId || g.mfa !== true || typeof g.at !== 'number') return false;
      if (g.via !== 'password' && g.via !== 'sso_reauth') return false; // never a sign-in grant
      return Date.now() - g.at <= this.env.get('AUTH_STEP_UP_WINDOW_SECONDS') * 1000;
    } catch {
      return false;
    }
  }

  private async refuseUnenrolled(ctx: StepUpCtx, action: StepUpAction): Promise<never> {
    await this.recordFailure(ctx, 'mfa_enrolment_required', action);
    throw new ForbiddenException({ code: 'STEP_UP_MFA_ENROLMENT_REQUIRED', message: ENROLMENT_MESSAGE });
  }

  private async writeActionGrant(sessionId: string, userId: string, action: ActionBoundStepUpAction, via: 'password' | 'sso_reauth', ttlMs: number): Promise<void> {
    await this.redis.client.set(this.actionGrantKey(sessionId, action), JSON.stringify({ u: userId, mfa: true, at: Date.now(), via } satisfies StepUpGrant), 'PX', ttlMs);
  }

  private actionGrantKey(sessionId: string, action: ActionBoundStepUpAction): string {
    return `${this.grantKey(sessionId)}:action:${action}`;
  }

  /**
   * Account security step 1 (P4): the admin-reset proof. An inline password (+ the actor's own current TOTP ONLY when
   * the actor is enrolled — an un-enrolled admin is never forced to enrol) or, with no inline password, exactly
   * `assertRecentStepUp(ctx, action)`: a fresh grant for this session (password step-up, SSO re-authentication or a fresh
   * sign-in) that included the factor whenever the actor has one.
   */
  async assertProofOrRecentStepUp(ctx: StepUpCtx, action: StepUpAction, proof: OptionalPasswordProof): Promise<{ via: 'inline' | 'grant'; method: 'totp' | 'recovery_code' | null }> {
    this.refuseInspection(ctx);
    if (proof.currentPassword !== undefined && proof.currentPassword !== '') {
      const { method } = await this.assertPasswordAndSecondFactor(ctx, { currentPassword: proof.currentPassword, code: proof.code }, { allowRecoveryCode: false });
      return { via: 'inline', method };
    }
    if (proof.code !== undefined && proof.code !== '') {
      // A code without a password is only meaningful as the second half of an SSO step-up (POST /auth/step-up).
      await this.recordFailure(ctx, 'password', action);
      throw new ForbiddenException(PASSWORD_MESSAGE);
    }
    await this.assertRecentStepUp(ctx, action);
    return { via: 'grant', method: null };
  }

  /**
   * Account security step 1 (P2/P6): identity proof for the account's OWN second-factor changes (enrolment start,
   * recovery-code regeneration, disable). Accepted proof of "it is really you, now":
   *   - the current password inline, or
   *   - a fresh grant of THIS session earned with the password (POST /auth/step-up) or by an SSO re-authentication of a
   *     linked identity, or — for an account that HAS NO PASSWORD only — the fresh SSO sign-in that created the session.
   * A password account's own fresh sign-in grant never counts here (it must re-type the password), so a stolen session
   * that is merely young cannot re-key or remove the factor.
   * When `requireFactor` and the account is enrolled, a current code (TOTP, or a recovery code when allowed) must ALSO be
   * presented inline in this request — a grant never substitutes for it. Throws 403 otherwise; nothing is written.
   */
  async assertIdentityProof(
    ctx: StepUpCtx,
    proof: OptionalPasswordProof,
    opts: { requireFactor: boolean; allowRecoveryCode: boolean },
  ): Promise<{ proof: StepUpGrantVia; method: 'totp' | 'recovery_code' | null }> {
    this.refuseInspection(ctx);
    let proved: StepUpGrantVia;
    if (proof.currentPassword !== undefined && proof.currentPassword !== '') {
      await this.verifyPassword(ctx, proof.currentPassword);
      proved = 'password';
    } else {
      const grant = await this.readGrant(ctx);
      const acceptable = grant !== null && (grant.via === 'password' || grant.via === 'sso_reauth' || (grant.via === 'sign_in' && !(await this.hasPassword(ctx))));
      if (!grant || !acceptable) {
        await this.recordFailure(ctx, 'step_up_required');
        throw new ForbiddenException({ code: 'STEP_UP_REQUIRED', mfa: await this.hasMfa(ctx), message: 'Confirm it’s you to continue.' });
      }
      proved = grant.via;
    }
    if (!opts.requireFactor || !(await this.hasMfa(ctx))) return { proof: proved, method: null };
    const method = await this.verifySecondFactor(ctx, proof.code, opts.allowRecoveryCode);
    return { proof: proved, method };
  }

  /**
   * Account security step 1 (P6): records the grant earned by a validated SSO re-authentication (provider identity ==
   * an identity linked to THIS user; `auth_time` fresh). Keyed by the session-id HASH the OAuth transaction was bound to,
   * so the raw session id never needs to be stored. `mfa` is always false here: an enrolled account adds its code through
   * POST /auth/step-up (`completeSsoStepUp`). Fails closed: a Redis error is a 503, never a silent "granted".
   */
  async recordSsoReauthGrant(sessionIdHash: string, userId: string): Promise<void> {
    if (!/^[0-9a-f]{64}$/.test(sessionIdHash)) throw new Error('step-up: malformed session hash');
    const windowMs = this.env.get('AUTH_STEP_UP_WINDOW_SECONDS') * 1000;
    try {
      await this.redis.client.set(this.grantKeyFromHash(sessionIdHash), JSON.stringify({ u: userId, mfa: false, at: Date.now(), via: 'sso_reauth' } satisfies StepUpGrant), 'PX', windowMs);
    } catch (error) {
      throw this.unavailable(error);
    }
  }

  /** Whether this account has a password at all (boolean only — the hash never leaves the DEFINER function). */
  async hasPassword(ctx: StepUpCtx): Promise<boolean> {
    return (await this.readPasswordHash(ctx)) !== null;
  }

  /**
   * Lane D (M10-2): a fresh credential sign-in counts as a step-up for the session it just created, for the same window
   * (`AUTH_STEP_UP_WINDOW_SECONDS`). Called ONLY by `AuthService.completeLogin` after the session is issued; `mfa` is true
   * only when the second factor was actually verified in this sign-in. Best effort: a Redis failure costs the user one
   * extra step-up prompt later and never fails the sign-in.
   */
  async recordSignInGrant(sessionId: string, userId: string, mfa: boolean): Promise<void> {
    const windowMs = this.env.get('AUTH_STEP_UP_WINDOW_SECONDS') * 1000;
    try {
      await this.redis.client.set(this.grantKey(sessionId), JSON.stringify({ u: userId, mfa, at: Date.now(), via: 'sign_in' } satisfies StepUpGrant), 'PX', windowMs);
    } catch (error) {
      this.logger.warn(`sign-in step-up grant not recorded: ${maskRedisSecrets((error as Error).message)}`);
    }
  }

  /**
   * Lane D (M10-2): the cross-host login handoff replaces the source session with a new one; a grant the SOURCE session
   * held is carried over with its ORIGINAL timestamp and remaining lifetime (never extended, never created from nothing).
   * Best effort, same as above.
   */
  async carryGrantOver(sourceSessionId: string, targetSessionId: string, userId: string): Promise<void> {
    try {
      const raw = await this.redis.client.get(this.grantKey(sourceSessionId));
      if (!raw) return;
      const grant = JSON.parse(raw) as { u?: string; at?: number };
      if (grant.u !== userId || typeof grant.at !== 'number') return;
      const remaining = grant.at + this.env.get('AUTH_STEP_UP_WINDOW_SECONDS') * 1000 - Date.now();
      if (remaining <= 0) return;
      await this.redis.client.set(this.grantKey(targetSessionId), raw, 'PX', remaining);
      await this.redis.client.del(this.grantKey(sourceSessionId));
    } catch (error) {
      this.logger.warn(`step-up grant not carried over the login handoff: ${maskRedisSecrets((error as Error).message)}`);
    }
  }

  /** Ends any grant held by this session (after a disable/reset, or logout). Best effort. */
  async clearGrant(sessionId: string | undefined): Promise<void> {
    if (!sessionId) return;
    try {
      await this.redis.client.del(this.grantKey(sessionId));
    } catch (error) {
      this.logger.warn(`step-up grant clear failed: ${maskRedisSecrets((error as Error).message)}`);
    }
  }

  // ------------------------------------------------------------------ internals

  private refuseInspection(ctx: StepUpCtx): void {
    if (ctx.inspectedBy) throw new ForbiddenException('This is not available while inspecting another account.');
  }

  private readPasswordHash(ctx: StepUpCtx): Promise<string | null> {
    return this.tenantContext.runInTenantContext({ ...ctx, role: '' } as AuthContext, async (manager) => {
      const [row] = await manager.query<Array<{ passwordHash: string | null }>>('SELECT "passwordHash" FROM core.auth_find_password_hash_by_user_id($1)', [ctx.userId]);
      return row?.passwordHash ?? null;
    });
  }

  /** P6: the second half of an SSO step-up (see `stepUp`). */
  private async completeSsoStepUp(ctx: StepUpCtx, code: string | undefined, action?: ActionBoundStepUpAction): Promise<{ validUntil: string; mfa: boolean }> {
    this.refuseInspection(ctx);
    const grant = await this.readGrant(ctx);
    if (!grant || grant.via !== 'sso_reauth') {
      await this.recordFailure(ctx, 'sso_reauth_required');
      throw new ForbiddenException(PASSWORD_MESSAGE);
    }
    const windowMs = this.env.get('AUTH_STEP_UP_WINDOW_SECONDS') * 1000;
    const validUntil = new Date(grant.at + windowMs).toISOString();
    if (!(await this.hasMfa(ctx))) {
      if (action !== undefined) await this.refuseUnenrolled(ctx, action);
      return { validUntil, mfa: false };
    }
    // Decision 5: an action-bound proof always needs a code verified NOW, even when the SSO grant already carries the factor.
    if (grant.mfa && action === undefined) return { validUntil, mfa: true };
    const method = await this.verifySecondFactor(ctx, code, false);
    const remaining = grant.at + windowMs - Date.now();
    if (remaining <= 0) {
      await this.recordFailure(ctx, 'sso_reauth_required');
      throw new ForbiddenException(PASSWORD_MESSAGE);
    }
    try {
      await this.redis.client.set(this.grantKey(ctx.sessionId!), JSON.stringify({ ...grant, mfa: true } satisfies StepUpGrant), 'PX', remaining);
      if (action !== undefined && method === 'totp') await this.writeActionGrant(ctx.sessionId!, ctx.userId, action, 'sso_reauth', remaining);
    } catch (error) {
      throw this.unavailable(error);
    }
    await this.tenantContext.runInTenantContext({ ...ctx, role: '' } as AuthContext, (manager) =>
      this.audit.record(manager, ctx, AuditAction.STEP_UP_SUCCEEDED, { targetUserId: ctx.userId, metadata: { method, via: 'sso_reauth' } }),
    );
    return { validUntil, mfa: true };
  }

  private async verifyPassword(ctx: StepUpCtx, currentPassword: string): Promise<void> {
    // Debited BEFORE the hash is checked, so a wrong guess always costs; a refused attempt checks nothing.
    await this.admitPasswordAttempt(ctx);
    const hash = await this.readPasswordHash(ctx);
    const valid = hash
      ? await this.passwordHashing.verify(hash, currentPassword)
      : await this.passwordHashing.verify(await this.getDummyHash(), currentPassword).then(() => false);
    if (!valid) {
      await this.recordFailure(ctx, 'password');
      throw new ForbiddenException(PASSWORD_MESSAGE);
    }
    await this.clearPasswordAttempts(ctx);
  }

  /** STEP_UP_PASSWORD_LIMIT (this session) and STEP_UP_PASSWORD_USER_CEILING (this user): 429 STEP_UP_RATE_LIMITED (Retry-After seconds in `retryAfter`), or 503 when Redis fails. */
  private async admitPasswordAttempt(ctx: StepUpCtx): Promise<void> {
    let reply: unknown;
    try {
      // Session bucket first, then the user ceiling: both must pay, or neither is debited (TOKEN_BUCKET_SCRIPT).
      reply = await this.redis.client.eval(
        TOKEN_BUCKET_SCRIPT,
        2,
        this.sessionPasswordBucketKey(ctx),
        this.passwordBucketKey(ctx.userId),
        JSON.stringify([
          { capacity: STEP_UP_PASSWORD_LIMIT.capacity, windowMs: STEP_UP_PASSWORD_LIMIT.windowMs, cost: 1 },
          { capacity: STEP_UP_PASSWORD_USER_CEILING.capacity, windowMs: STEP_UP_PASSWORD_USER_CEILING.windowMs, cost: 1 },
        ]),
      );
    } catch (error) {
      throw this.unavailable(error);
    }
    if (!Array.isArray(reply) || reply.length !== 3) throw this.unavailable(new Error('unexpected token-bucket reply'));
    if (Number(reply[0]) === 1) return;
    const retryAfter = Math.max(1, Math.ceil(Math.max(1000, Number(reply[2])) / 1000));
    const minutes = Math.max(1, Math.ceil(retryAfter / 60));
    await this.recordFailure(ctx, 'password_rate_limited');
    throw new HttpException(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        code: 'STEP_UP_RATE_LIMITED',
        message: `Too many password attempts. Please try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
        retryAfter,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /**
   * After a correct password: this session's count and the account's ceiling, never another session's (owner H114 b).
   * Best effort: a Redis failure only leaves the counts to refill on their own.
   */
  private async clearPasswordAttempts(ctx: StepUpCtx): Promise<void> {
    try {
      await this.redis.client.del(this.sessionPasswordBucketKey(ctx), this.passwordBucketKey(ctx.userId));
    } catch (error) {
      this.logger.warn(`step-up password count not cleared: ${maskRedisSecrets((error as Error).message)}`);
    }
  }

  /**
   * The per-user ceiling (STEP_UP_PASSWORD_USER_CEILING). The hashed user id is a Redis Cluster hash tag (`{...}`), shared
   * with the per-session key below, so the two-key EVAL always lands on one slot and can never fail with CROSSSLOT.
   */
  private passwordBucketKey(userId: string): string {
    return `crewflow:${this.env.get('NODE_ENV')}:login-rate:step-up-password:{${createHash('sha256').update(userId).digest('hex')}}`;
  }

  /** The per-user-and-session bucket (STEP_UP_PASSWORD_LIMIT). No session id: one shared "no session" bucket. */
  private sessionPasswordBucketKey(ctx: StepUpCtx): string {
    const session = ctx.sessionId ? createHash('sha256').update(ctx.sessionId).digest('hex') : 'no-session';
    return `${this.passwordBucketKey(ctx.userId)}:session:${session}`;
  }

  /**
   * AS-12 (owner H86, like Twenty impersonation-authorization.service.ts): whether `userId` has two-factor ON, read inside
   * the caller's own transaction (Admin Inspect start and the inspect guard). The same read as `hasMfa`, no new SQL.
   * Fail closed: anything but an enabled TOTP factor is false.
   */
  async hasTwoFactorTx(manager: EntityManager, userId: string): Promise<boolean> {
    return (await this.factors.state(manager, userId))?.totpEnabled === true;
  }

  private async hasMfa(ctx: StepUpCtx): Promise<boolean> {
    return this.tenantContext.runInTenantContext({ ...ctx, role: '' } as AuthContext, async (manager) => (await this.factors.state(manager, ctx.userId))?.totpEnabled === true);
  }

  /** Burns the code in its OWN committed transaction (replay protection survives whatever the caller does next). */
  private async verifySecondFactor(ctx: StepUpCtx, code: string | undefined, allowRecoveryCode: boolean, action?: FreshCodeAuditAction): Promise<'totp' | 'recovery_code'> {
    await this.factors.admitAttempt(ctx.userId);
    const verified = await this.tenantContext.runInTenantContext({ ...ctx, role: '' } as AuthContext, async (manager) => {
      const result = await this.factors.verify(manager, ctx.userId, code, { allowRecoveryCode });
      if (result?.method === 'recovery_code') {
        await this.audit.record(manager, ctx, AuditAction.MFA_RECOVERY_CODE_USED, { targetUserId: ctx.userId, metadata: { purpose: 'step_up', remaining: result.recoveryCodesRemaining } });
      }
      return result;
    });
    if (!verified) {
      await this.recordFailure(ctx, 'mfa_code', action);
      throw new ForbiddenException({ code: 'STEP_UP_MFA_INVALID', message: 'That code didn’t work. Enter the current code from your authenticator app.' });
    }
    return verified.method;
  }

  private async hasRecentGrant(ctx: StepUpCtx, requireMfa: boolean): Promise<boolean> {
    const grant = await this.readGrant(ctx);
    if (!grant) return false;
    return requireMfa ? grant.mfa === true : true;
  }

  /** This session's grant when it belongs to this user and is inside the window; null otherwise. Redis error ⇒ 503. */
  private async readGrant(ctx: StepUpCtx): Promise<StepUpGrant | null> {
    if (!ctx.sessionId) return null;
    let raw: string | null;
    try {
      raw = await this.redis.client.get(this.grantKey(ctx.sessionId));
    } catch (error) {
      throw this.unavailable(error);
    }
    if (!raw) return null;
    try {
      const grant = JSON.parse(raw) as { u?: string; mfa?: boolean; at?: number; via?: string };
      if (typeof grant.u !== 'string' || grant.u !== ctx.userId || typeof grant.at !== 'number') return null;
      if (Date.now() - grant.at > this.env.get('AUTH_STEP_UP_WINDOW_SECONDS') * 1000) return null;
      const via: StepUpGrantVia = grant.via === 'sso_reauth' || grant.via === 'sign_in' ? grant.via : 'password';
      return { u: grant.u, mfa: grant.mfa === true, at: grant.at, via };
    } catch {
      return null;
    }
  }

  private grantKey(sessionId: string): string {
    return this.grantKeyFromHash(createHash('sha256').update(sessionId).digest('hex'));
  }

  private grantKeyFromHash(sessionIdHash: string): string {
    return `crewflow:${this.env.get('NODE_ENV')}:step-up:${sessionIdHash}`;
  }

  /** Audits a refused step-up in its own transaction (it must survive the request's failure). Never throws. */
  private async recordFailure(ctx: StepUpCtx, reason: FailureReason, action?: StepUpAction | FreshCodeAuditAction): Promise<void> {
    try {
      await this.tenantContext.runInTenantContext({ ...ctx, role: '' } as AuthContext, (manager) =>
        this.audit.record(manager, ctx, AuditAction.STEP_UP_FAILED, { targetUserId: ctx.userId, metadata: action ? { reason, action } : { reason } }),
      );
    } catch (error) {
      this.logger.warn(`step-up failure audit not written: ${maskRedisSecrets((error as Error).message)}`);
    }
  }

  private unavailable(error: unknown): ServiceUnavailableException {
    this.logger.warn(`step-up grant store unavailable (Redis): ${maskRedisSecrets((error as Error)?.message ?? 'unknown')}; refused with 503`);
    return new ServiceUnavailableException({ statusCode: HttpStatus.SERVICE_UNAVAILABLE, code: 'STEP_UP_UNAVAILABLE', message: 'This is temporarily unavailable. Try again in a moment.', retryAfter: 5 });
  }
}
