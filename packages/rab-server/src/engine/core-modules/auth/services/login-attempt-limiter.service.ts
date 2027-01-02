import { HttpException, HttpStatus, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { normalizeEmail } from '@rab/shared';
import ipaddr from 'ipaddr.js';
import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { DataSource } from 'typeorm';

import { EnvironmentService } from '../../environment/environment.service';
import { TOKEN_BUCKET_SCRIPT, TokenBucketDecision, TokenBucketSpec } from '../../rate-limit/token-bucket';
import { isRateLimitBypassEnabled } from '../../throttler/rate-limit-bypass';
import { AuthCacheRedisClientProvider } from './auth-cache-redis-client.provider';
import { maskRedisSecrets } from '../../../worker-shared/redis-connection-profiles';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Retry hint for a 503 (Redis unavailable) — the same value `RabThrottlerGuard` sends for its own fail-closed 503. */
const UNAVAILABLE_RETRY_AFTER_SECONDS = 5;

/** Admin sign-in like Twenty, PR 4 (Twenty two-factor-authentication-recovery-code.constant.ts): recovery-code redemptions per member. */
export const RECOVERY_CODE_REDEMPTION_LIMIT = { capacity: 5, windowMs: 15 * 60 * 1000 } as const;
/** Admin sign-in like Twenty, PR 4: one-time recovery codes issued per issuer (CEO or platform administrator). */
export const ISSUED_RECOVERY_CODE_ISSUE_LIMIT = { capacity: 10, windowMs: 60 * 60 * 1000 } as const;

/**
 * What one `admit()` charged, so the refund on success gives back exactly that (#503 review L2): the same email and IP
 * identifiers, the account bucket only when it was charged, and the known-address generation read at admit time. It is
 * carried through a second-factor challenge (`PendingLogin.limiterCharge`), so a sign-in finished from another address
 * refunds the address that paid, never the one that verified the code. Identifiers only: no secret, nothing a client sets.
 */
export interface LoginAttemptCharge {
  /** The submitted address folded by the database (`LIMITER_EMAIL_KEY_SQL`, owner H75). */
  email: string;
  /** `limiterIpIdentifier` of the client address that was charged. */
  ip: string;
  /** Whether the account-wide bucket was charged (only for an address not known for this email). */
  accountCharged: boolean;
  /** The email's known-address generation when charged (a password reset starts a new one). */
  generation: string;
}

/**
 * Wave 1 lane A — finding D-A1 (targeted login lockout). Owner decision: "per email + IP, slowing down".
 *
 * BEFORE: `AuthService.login` counted failures per EMAIL (`core.auth_count_recent_login_failures`) and refused every
 * attempt — from anyone, anywhere — for 15 minutes once 10 had failed. Anyone who knew an address could keep its owner
 * locked out indefinitely.
 *
 * NOW: password sign-in attempts are metered by the existing atomic Redis token bucket (`rate-limit/token-bucket.ts`,
 * the same script the invitation limits use — not a second limiter) on the bounded auth-cache client. Owner decision
 * 2026-12-26 (ADMIN-SIGNIN-LIKE-TWENTY.md row 6): the limits are Twenty's three buckets, each per 15 minutes
 * (`auth/services/password-sign-in-throttler.service.ts`, `constants/password-sign-in-throttle.constant.ts`):
 *
 *  1. (email, client IP) — AUTH_LOGIN_EMAIL_IP_BURST (10), refilling over AUTH_LOGIN_EMAIL_IP_WINDOW_SECONDS (900). An
 *     attacker only slows down THEIR OWN address. (The 30-per-day second tier was removed with Twenty parity.)
 *  2. client IP, across ALL emails — AUTH_LOGIN_IP_BURST (50) over AUTH_LOGIN_IP_WINDOW_SECONDS (900): one address
 *     spraying many accounts slows down.
 *  3. email, ACCOUNT-WIDE across all IPs — AUTH_LOGIN_ACCOUNT_BURST (100) over AUTH_LOGIN_ACCOUNT_WINDOW_SECONDS (900):
 *     distributed guessing (many IPs, one account) slows down. Applied only to an (email, IP) pair that has NOT signed
 *     in successfully in the last AUTH_LOGIN_KNOWN_IP_TTL_DAYS, so a distributed attack cannot keep the owner out of the
 *     device/network they already use. DELIBERATE DIFFERENCE FROM TWENTY (which has no such exemption; lead decision
 *     2026-12-26): it lets no attacker through, because an attacker's own IP is never a known IP for someone else's
 *     address — see THREAT-MODEL.md.
 *
 * Keys: the email is trimmed and then folded by the database, `lower($1::public.citext)::text` (owner H75, TW-6), exactly as the
 * account lookup's citext column folds it, so two addresses share buckets exactly when they reach the same account (see
 * `LIMITER_EMAIL_KEY_SQL`). DELIBERATE DIFFERENCE FROM TWENTY, which also strips diacritics (#503 review M1): `ädmin@corp.test` is a
 * different account from `admin@corp.test`, and folding them let a reset on an attacker's own look-alike account refill
 * the victim's buckets. The client address is parsed with ipaddr.js `process()` (every IPv4-mapped IPv6 spelling becomes
 * its IPv4 address, every IPv4 spelling its dotted form); any other IPv6 address counts by its /64 (one host usually owns
 * a whole /64).
 *
 * Known addresses are per generation (#503 review L3): a completed password reset starts a new generation for the email,
 * so every address that was known before the reset is charged by the account-wide bucket again until it signs in anew.
 *
 * Every bucket refills continuously, so nothing is ever an indefinite hard lock. All buckets are checked and debited in
 * ONE atomic EVAL (deny-all: a refused attempt writes nothing, so hammering a throttled address never extends its wait).
 * Each attempt costs one token whether or not the password turns out to be right; a FULLY successful sign-in (session
 * issued) then clears that (email, IP)'s own bucket, refunds the one token it spent from the IP bucket and (when it was
 * charged) the account bucket — Twenty's refund on success — and marks the address as known. A successful password
 * reset refills the email's account-wide bucket (Twenty refills on reset). Refusals after a correct password (password
 * sign-in disabled, second factor required, application denied) deliberately clear and refund nothing — doing so would
 * let an attacker learn that a guessed password was correct from the next attempt's 429 behaviour.
 *
 * Uniformity: `admit()` runs for every attempt BEFORE any account lookup, keyed only on the submitted address, so an
 * unknown email and a real one are throttled identically (no enumeration through 429 timing or count).
 *
 * Fail closed: any Redis error/timeout/unexpected reply refuses the attempt with 503 RATE_LIMIT_UNAVAILABLE — the same
 * code and policy as `RabThrottlerGuard` on `@RateLimitRequired` routes (CF-17). Never "allow unlimited".
 *
 * Keys: `crewflow:{NODE_ENV}:login-rate:{scope}:{sha256(identifier)}` — no email address or IP appears in Redis.
 *
 * Bypass: skipped through the same one switch as `RabThrottlerModule` (`isRateLimitBypassEnabled`, X1.2: the explicit
 * switch named in rate-limit-bypass.ts, never in a production runtime, and production refuses to boot with it set). The Jest setup sets it because
 * the integration suite shares one client IP across hundreds of logins; `login-attempt-limiter.integration.spec.ts` turns the
 * real limiter on.
 */
@Injectable()
export class LoginAttemptLimiterService {
  private readonly logger = new Logger(LoginAttemptLimiterService.name);

  constructor(
    private readonly redis: AuthCacheRedisClientProvider,
    private readonly env: EnvironmentService,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * Owner decision H75 (a), SQL draft TW-6 (SQL-REVIEW §108): the email part of every limiter key is folded by the
   * DATABASE, `lower($1::public.citext)::text`, after the JS trim, so it equals the account lookup's citext fold by construction
   * (`a::citext = b::citext` ⇔ equal keys). Pre-auth, on the unbound runtime connection: no table, no tenant context,
   * the same cost for every address. Fails closed with the limiter's own 503: it never falls back to the JS fold.
   */
  private async emailKey(email: string): Promise<string> {
    let rows: Array<{ email_key: string }>;
    try {
      rows = await this.dataSource.query<Array<{ email_key: string }>>(LIMITER_EMAIL_KEY_SQL, [limiterEmailIdentifier(email)]);
    } catch (error) {
      throw this.unavailable(error, 'database');
    }
    const key = rows?.[0]?.email_key;
    if (typeof key !== 'string') throw this.unavailable(new Error('no email key returned'), 'database');
    return key;
  }

  /**
   * Throws 429 (slowed down) or 503 (limiter unavailable). Call BEFORE any account lookup or password verification.
   * Returns what it charged; pass that to `recordSuccess` once a session is issued.
   */
  async admit(email: string, clientIp: string | undefined): Promise<LoginAttemptCharge> {
    const ip = limiterIpIdentifier(clientIp);
    if (this.skipped()) return { email: limiterEmailIdentifier(email), ip, accountCharged: false, generation: '0' };
    const account = await this.emailKey(email);
    const pair = pairIdentifier(account, ip);
    let known: boolean;
    let generation: string;
    try {
      generation = (await this.redis.client.get(this.keyFor('known-generation', account))) ?? '0';
      known = (await this.redis.client.exists(this.keyFor('known-ip', knownIdentifier(pair, generation)))) === 1;
    } catch (error) {
      throw this.unavailable(error);
    }
    const buckets: TokenBucketSpec[] = [
      {
        scope: 'email-ip',
        identifier: pair,
        capacity: this.env.get('AUTH_LOGIN_EMAIL_IP_BURST'),
        windowMs: this.env.get('AUTH_LOGIN_EMAIL_IP_WINDOW_SECONDS') * 1000,
        cost: 1,
      },
      { scope: 'ip', identifier: ip, capacity: this.env.get('AUTH_LOGIN_IP_BURST'), windowMs: this.env.get('AUTH_LOGIN_IP_WINDOW_SECONDS') * 1000, cost: 1 },
    ];
    if (!known) {
      buckets.push({
        scope: 'account',
        identifier: account,
        capacity: this.env.get('AUTH_LOGIN_ACCOUNT_BURST'),
        windowMs: this.env.get('AUTH_LOGIN_ACCOUNT_WINDOW_SECONDS') * 1000,
        cost: 1,
      });
    }
    const decision = await this.consume(buckets);
    if (!decision.admitted) {
      const retryAfter = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
      const minutes = Math.max(1, Math.ceil(retryAfter / 60));
      // Same wording whichever bucket was short: the client only needs to know when to retry.
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          code: 'LOGIN_RATE_LIMITED',
          message: `Too many sign-in attempts. Please try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
          retryAfter,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return { email: account, ip, accountCharged: !known, generation };
  }

  /**
   * Wave 4 lane MFA: one second-factor code attempt (sign-in challenge, enrolment confirmation, step-up, disable,
   * regenerate). Per USER across every IP and challenge — AUTH_MFA_USER_ATTEMPTS_BURST, refilling over
   * AUTH_MFA_USER_ATTEMPTS_WINDOW_SECONDS — so an attacker who already holds the password cannot spread six-digit
   * guesses over many challenges or addresses. Same atomic token bucket and fail-closed 503 as `admit()`; a refused
   * attempt writes nothing. Never cleared by a success (a correct code is not evidence the guesser went away).
   */
  async admitSecondFactor(userId: string): Promise<void> {
    if (this.skipped()) return;
    const decision = await this.consume([
      {
        scope: 'mfa-user',
        identifier: userId,
        capacity: this.env.get('AUTH_MFA_USER_ATTEMPTS_BURST'),
        windowMs: this.env.get('AUTH_MFA_USER_ATTEMPTS_WINDOW_SECONDS') * 1000,
        cost: 1,
      },
    ]);
    if (!decision.admitted) {
      const retryAfter = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
      const minutes = Math.max(1, Math.ceil(retryAfter / 60));
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          code: 'MFA_RATE_LIMITED',
          // Account security step 1: the sign-in screens map this to their "locked / start again" state.
          state: 'locked',
          message: `Too many verification attempts. Please try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
          retryAfter,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * Admin sign-in like Twenty, PR 4: one recovery-code attempt at the sign-in challenge (a backup code or an issued
   * one-time code: any input shaped like a recovery code). Per USER, RECOVERY_CODE_REDEMPTION_LIMIT, on top of the
   * per-user code bucket. Debited BEFORE the code is checked, so a wrong code still costs the attempt. 429
   * MFA_RECOVERY_RATE_LIMITED (state `locked`, Retry-After) or the shared fail-closed 503.
   */
  async admitRecoveryCodeAttempt(userId: string): Promise<void> {
    if (this.skipped()) return;
    const decision = await this.consume([{ scope: 'mfa-recovery', identifier: userId, capacity: RECOVERY_CODE_REDEMPTION_LIMIT.capacity, windowMs: RECOVERY_CODE_REDEMPTION_LIMIT.windowMs, cost: 1 }]);
    if (!decision.admitted) {
      const retryAfter = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          code: 'MFA_RECOVERY_RATE_LIMITED',
          state: 'locked',
          message: 'Too many recovery code attempts. Please try again later.',
          retryAfter,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * Admin sign-in like Twenty, PR 4: one issued recovery code by `issuerUserId` (ISSUED_RECOVERY_CODE_ISSUE_LIMIT).
   * 429 MFA_RECOVERY_ISSUE_RATE_LIMITED (Retry-After) or the shared fail-closed 503.
   */
  async admitIssuedRecoveryCode(issuerUserId: string): Promise<void> {
    if (this.skipped()) return;
    const decision = await this.consume([{ scope: 'mfa-recovery-issue', identifier: issuerUserId, capacity: ISSUED_RECOVERY_CODE_ISSUE_LIMIT.capacity, windowMs: ISSUED_RECOVERY_CODE_ISSUE_LIMIT.windowMs, cost: 1 }]);
    if (!decision.admitted) {
      const retryAfter = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          code: 'MFA_RECOVERY_ISSUE_RATE_LIMITED',
          message: 'You have issued several recovery codes recently. Try again later.',
          retryAfter,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * H243 (owner, 2027-01-01 21:55 / 2027-01-02 05:30; design plan-docs/fixall-0102/h243-design.md): one sign-in renewal
   * whose presented refresh token MATCHED a stored row. Charged per (client address, the row's user), so each person on a
   * shared venue Wi-Fi has their own budget: AUTH_REFRESH_USER_IP_BURST (5) refilling over
   * AUTH_REFRESH_USER_IP_WINDOW_SECONDS (60), i.e. the 5 a minute one person on one address always had. The user comes from
   * the database row (`core.auth_find_refresh_token_org`), never from the client. IPv6 counts by /64. 429
   * REFRESH_RATE_LIMITED (Retry-After) or the shared fail-closed 503. Call BEFORE the renewal does any work.
   */
  async admitRefresh(userId: string, clientIp: string | undefined): Promise<void> {
    if (this.skipped()) return;
    const ip = limiterIpIdentifier(clientIp);
    const decision = await this.consume([
      {
        scope: REFRESH_USER_IP_SCOPE,
        identifier: pairIdentifier(userId, ip),
        capacity: this.env.get('AUTH_REFRESH_USER_IP_BURST'),
        windowMs: this.env.get('AUTH_REFRESH_USER_IP_WINDOW_SECONDS') * 1000,
        cost: 1,
      },
    ]);
    if (!decision.admitted) throw refreshRateLimited(decision.retryAfterMs);
  }

  /**
   * H243: one sign-in renewal whose presented value matched NO stored row. Charged per client address only (IPv6 by /64):
   * AUTH_REFRESH_INVALID_IP_BURST (5) refilling over AUTH_REFRESH_INVALID_IP_WINDOW_SECONDS (60). It never touches a
   * verified person's bucket, nor the bucket of a real but refused token (`refuseMatchedRefresh`), so a junk sender on the
   * venue Wi-Fi (below the address ceiling) neither slows renewals nor turns a signed-out phone's 401 into a 429.
   * It does NOT limit guessing: the lookup still runs for every value (right = 200, wrong = 401 or 429). Guessing is
   * stopped by the token's 256-bit entropy and the per-address ceiling; this bucket only turns a repeated 401 into a
   * back-off 429. 429 REFRESH_RATE_LIMITED or the shared fail-closed 503 (never "refused without counting").
   */
  async chargeUnverifiedRefresh(clientIp: string | undefined): Promise<void> {
    if (this.skipped()) return;
    const decision = await this.consume([
      {
        scope: REFRESH_UNVERIFIED_IP_SCOPE,
        identifier: limiterIpIdentifier(clientIp),
        capacity: this.env.get('AUTH_REFRESH_INVALID_IP_BURST'),
        windowMs: this.env.get('AUTH_REFRESH_INVALID_IP_WINDOW_SECONDS') * 1000,
        cost: 1,
      },
    ]);
    if (!decision.admitted) throw refreshRateLimited(decision.retryAfterMs);
  }

  /**
   * H243: a renewal whose token matched a row (so `admitRefresh` charged that user's bucket) was then REFUSED (revoked,
   * expired, suspended, deleted, wrong application). It was not a verified renewal: give the user's token back (so
   * someone replaying that person's old, dead token on the same Wi-Fi cannot use up the real person's budget), then
   * charge a bucket of THAT token at this address (`tokenHash` = the stored SHA-256, never the token), 5 per 60 s like
   * the unverified one. Not the per-address unverified bucket (#654 review M2): a junk sender keeping that bucket empty
   * must not turn every signed-out phone's 401 into a 429 that the app retries for ever instead of asking to sign in
   * again; a mass revoke (organisation suspended, signed out everywhere) at one venue likewise gives each phone its own
   * 401. Each refused token still backs off on its own after 5. Two separate EVALs on purpose: the refund can never be
   * short, and it must not be skipped when the token bucket is (the script writes nothing for a refused set). Redis
   * failure: 503.
   */
  async refuseMatchedRefresh(userId: string, tokenHash: string, clientIp: string | undefined): Promise<void> {
    if (this.skipped()) return;
    const ip = limiterIpIdentifier(clientIp);
    await this.consume([
      {
        scope: REFRESH_USER_IP_SCOPE,
        identifier: pairIdentifier(userId, ip),
        capacity: this.env.get('AUTH_REFRESH_USER_IP_BURST'),
        windowMs: this.env.get('AUTH_REFRESH_USER_IP_WINDOW_SECONDS') * 1000,
        cost: -1,
      },
    ]);
    const decision = await this.consume([
      {
        scope: REFRESH_REFUSED_TOKEN_IP_SCOPE,
        identifier: pairIdentifier(tokenHash, ip),
        capacity: this.env.get('AUTH_REFRESH_INVALID_IP_BURST'),
        windowMs: this.env.get('AUTH_REFRESH_INVALID_IP_WINDOW_SECONDS') * 1000,
        cost: 1,
      },
    ]);
    if (!decision.admitted) throw refreshRateLimited(decision.retryAfterMs);
  }

  /**
   * After a session has actually been issued: give back exactly what `admit()` charged (`charge`), clear that
   * (email, IP)'s own bucket and remember the address as known for the generation it was charged under (exempt from the
   * account-wide ceiling). Best effort — the sign-in has already succeeded; a Redis failure here only means the address
   * keeps its current counters. A stale generation (a reset in between) is harmless: that key is never read.
   */
  async recordSuccess(charge: LoginAttemptCharge): Promise<void> {
    if (this.skipped()) return;
    const pair = pairIdentifier(charge.email, charge.ip);
    try {
      // Twenty's refund on success: give back the one token this sign-in spent (capped at full, token-bucket.ts).
      const refunds: TokenBucketSpec[] = [
        { scope: 'ip', identifier: charge.ip, capacity: this.env.get('AUTH_LOGIN_IP_BURST'), windowMs: this.env.get('AUTH_LOGIN_IP_WINDOW_SECONDS') * 1000, cost: -1 },
      ];
      if (charge.accountCharged) {
        refunds.push({ scope: 'account', identifier: charge.email, capacity: this.env.get('AUTH_LOGIN_ACCOUNT_BURST'), windowMs: this.env.get('AUTH_LOGIN_ACCOUNT_WINDOW_SECONDS') * 1000, cost: -1 });
      }
      await this.consume(refunds);
      const results = await this.redis.client
        .multi()
        // 'email-ip-daily' is the retired 24 h tier: deleted here so no old counter outlives the change.
        .del(this.keyFor('email-ip', pair), this.keyFor('email-ip-daily', pair))
        .set(this.keyFor('known-ip', knownIdentifier(pair, charge.generation)), '1', 'PX', this.knownTtlMs())
        .exec();
      // ioredis resolves a MULTI whose commands failed (OOM, WRONGTYPE…) with per-command errors: never a silent success.
      this.warnOnFailedCommands('record a successful sign-in', ['DEL email-ip', 'SET known-ip'], results);
    } catch (error) {
      this.logger.warn(`login limiter: could not record a successful sign-in (${maskRedisSecrets((error as Error).message)})`);
    }
  }

  /**
   * After a password reset has COMMITTED: refill this email's buckets, as Twenty does on reset (`auth.resolver.ts:1395`
   * → `refillEmailBuckets`): the account-wide bucket, and the (email, IP) bucket of the address that completed the reset.
   * The owner who just proved control of the mailbox is then not still slowed by a distributed attack's spent tokens.
   * Other addresses' (email, IP) buckets and every per-IP bucket are left alone (they slow only those addresses).
   *
   * It also starts a new known-address generation (#503 review L3): no address that was known before the reset stays
   * exempt from the account-wide ceiling. The generation is a fresh random value (never a counter), so an expired
   * generation key can never bring an old one back. Keyed with `normalizeEmail`, so a look-alike account's buckets
   * move (#503 review M1). Best effort, like `recordSuccess`.
   */
  async refillAfterPasswordReset(email: string, clientIp: string | undefined): Promise<void> {
    if (this.skipped()) return;
    // H75: the same database fold as admit(). Never throws (the reset has committed): one retry, then a warning.
    let account: string | undefined;
    for (let attempt = 1; attempt <= 2 && account === undefined; attempt += 1) {
      try {
        account = await this.emailKey(email);
      } catch {
        this.logger.warn(`login limiter: could not fold the email key after a password reset (attempt ${attempt} of 2)`);
      }
    }
    if (account === undefined) return;
    // #503 re-review L2: the generation first, in its own command, retried once — so a failed DEL can never hide a failed
    // SET, and the security half of this (ending every known-address exemption) gets a second chance. Never throws: the
    // reset has already committed.
    const generationKey = this.keyFor('known-generation', account);
    let generationWritten = false;
    for (let attempt = 1; attempt <= 2 && !generationWritten; attempt += 1) {
      try {
        generationWritten = (await this.redis.client.set(generationKey, randomUUID(), 'PX', this.knownTtlMs())) === 'OK';
        if (!generationWritten) this.logger.warn(`login limiter: SET known-generation after a password reset was not acknowledged (attempt ${attempt} of 2)`);
      } catch (error) {
        this.logger.warn(`login limiter: SET known-generation after a password reset failed (attempt ${attempt} of 2): ${maskRedisSecrets((error as Error).message)}`);
      }
    }
    const keys = [this.keyFor('account', account)];
    if (clientIp) keys.push(this.keyFor('email-ip', pairIdentifier(account, limiterIpIdentifier(clientIp))));
    try {
      const results = await this.redis.client.multi().del(...keys).exec();
      this.warnOnFailedCommands('refill after a password reset', ['DEL account,email-ip'], results);
    } catch (error) {
      this.logger.warn(`login limiter: could not refill after a password reset (${maskRedisSecrets((error as Error).message)})`);
    }
  }

  /** Logs (names only: no email, IP or key) every command of a MULTI that failed. A null result = the MULTI was discarded. */
  private warnOnFailedCommands(what: string, names: readonly string[], results: Array<[Error | null, unknown]> | null): void {
    if (results === null) {
      this.logger.warn(`login limiter: could not ${what} (transaction discarded)`);
      return;
    }
    const failed = results.flatMap(([error], i) => (error ? [`${names[i] ?? `command ${i + 1}`}: ${maskRedisSecrets(error.message)}`] : []));
    if (failed.length > 0) this.logger.warn(`login limiter: could not ${what} (${failed.join('; ')})`);
  }

  /** Exposed for tests: the exact Redis key a scope/identifier uses. */
  keyFor(scope: string, identifier: string): string {
    const digest = createHash('sha256').update(identifier).digest('hex');
    return `crewflow:${this.env.get('NODE_ENV')}:login-rate:${scope}:${digest}`;
  }

  private knownTtlMs(): number {
    return this.env.get('AUTH_LOGIN_KNOWN_IP_TTL_DAYS') * DAY_MS;
  }

  private skipped(): boolean {
    return isRateLimitBypassEnabled(process.env);
  }

  private async consume(buckets: TokenBucketSpec[]): Promise<TokenBucketDecision> {
    const keys = buckets.map((b) => this.keyFor(b.scope, b.identifier));
    const specs = JSON.stringify(buckets.map((b) => ({ capacity: b.capacity, windowMs: b.windowMs, cost: b.cost })));
    let reply: unknown;
    try {
      reply = await this.redis.client.eval(TOKEN_BUCKET_SCRIPT, keys.length, ...keys, specs);
    } catch (error) {
      throw this.unavailable(error);
    }
    if (!Array.isArray(reply) || reply.length !== 3) throw this.unavailable(new Error('unexpected token-bucket reply'));
    const [admitted, shortIndex, retryAfterMs] = reply.map(Number) as [number, number, number];
    if (admitted === 1) return { admitted: true };
    return { admitted: false, scope: buckets[shortIndex - 1]?.scope ?? 'unknown', retryAfterMs: Math.max(1000, retryAfterMs) };
  }

  private unavailable(error: unknown, store: 'Redis' | 'database' = 'Redis'): ServiceUnavailableException {
    // Database errors are not echoed (they could carry the submitted address); Redis messages are masked as before.
    const detail = store === 'Redis' ? maskRedisSecrets((error as Error)?.message ?? 'unknown error') : ((error as { code?: string })?.code ?? 'error');
    this.logger.warn(`login limiter unavailable (${store}): ${detail}; sign-in refused with 503`);
    return new ServiceUnavailableException({
      statusCode: HttpStatus.SERVICE_UNAVAILABLE,
      code: 'RATE_LIMIT_UNAVAILABLE',
      message: 'This is temporarily unavailable. Try again in a moment.',
      retryAfter: UNAVAILABLE_RETRY_AFTER_SECONDS,
    });
  }
}

/** H243: the Redis scopes of the three sign-in renewal buckets (exposed for tests). */
export const REFRESH_USER_IP_SCOPE = 'refresh-user-ip';
export const REFRESH_UNVERIFIED_IP_SCOPE = 'refresh-unverified-ip';
export const REFRESH_REFUSED_TOKEN_IP_SCOPE = 'refresh-refused-token-ip';

/**
 * H243: the one 429 both renewal buckets answer with: the same code and wording whichever bucket was short, so the
 * answer never says which one (the client only needs to know when to retry). `retryAfter` becomes the Retry-After header
 * (AuthController.withRetryAfter).
 */
function refreshRateLimited(retryAfterMs: number): HttpException {
  const retryAfter = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return new HttpException(
    {
      statusCode: HttpStatus.TOO_MANY_REQUESTS,
      code: 'REFRESH_RATE_LIMITED',
      message: `Too many sign-in renewals. Please try again in ${retryAfter} second${retryAfter === 1 ? '' : 's'}.`,
      retryAfter,
    },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

/** The (email, IP) pair key. The IP comes from `resolveClientIp` (TRUSTED_PROXY_CIDRS-aware). */
function pairIdentifier(emailIdentifier: string, ipIdentifier: string): string {
  return `${emailIdentifier}\n${ipIdentifier}`;
}

/** The known-address key for a pair under one generation ('0' = before any reset). */
function knownIdentifier(pair: string, generation: string): string {
  return generation === '0' ? pair : `${pair}\n${generation}`;
}

/**
 * Owner H75 (a), TW-6 (SQL-REVIEW §108), wired: the statement that folds the email part of every limiter key. Its input
 * is `limiterEmailIdentifier` (= `normalizeEmail`), the SAME string `AuthService.login` passes to the citext account
 * lookup, so for any two submitted addresses the keys are equal exactly when the lookup treats them as one address,
 * on any major version and collation. Before, the key was the JS fold alone, which is right only where PostgreSQL's
 * `lower()` changes nothing more on an already JS-lowered string. Checked on PostgreSQL 16, 17 and 18
 * (tw-be-SQL-DRAFT.md TW-6 results).
 */
export const LIMITER_EMAIL_KEY_SQL = 'SELECT lower($1::public.citext)::text AS email_key';

/**
 * The JS step before the database fold: `normalizeEmail` (trim, then `toLowerCase`). NOT Twenty's diacritic folding
 * (#503 review M1): `josé@` and `jose@` are different accounts, and must never share, refill or clear each other's
 * buckets (citext does not fold diacritics either). Used alone only where nothing is keyed (the bypass path).
 */

export function limiterEmailIdentifier(email: string): string {
  return normalizeEmail(email);
}

/**
 * The client address as the limiter keys it, parsed with ipaddr.js `process()` (#503 review I6a): IPv4 in its dotted
 * form; an IPv4-mapped IPv6 address, however it is spelled (`::ffff:1.2.3.4`, `::ffff:102:304`, expanded zeros), as its
 * IPv4 address; any other IPv6 address by its /64 network (Twenty groups IPv6 the same way — one host usually controls a
 * whole /64, so per-address buckets would be trivially sidestepped). A zone index is dropped. Anything unparsable is its
 * own lower-cased literal key ('unknown' when absent).
 */
export function limiterIpIdentifier(clientIp: string | undefined): string {
  if (!clientIp) return 'unknown';
  const raw = clientIp.trim().toLowerCase().replace(/%.*$/, '');
  if (!raw) return 'unknown';
  let parsed: ipaddr.IPv4 | ipaddr.IPv6;
  // #503 re-review I3(1): only something Node itself calls an IP address is parsed; anything else ('1', '3232235777',
  // '010.0.0.1' — forms ipaddr.js would read as an address) is its own literal key.
  try {
    // ipaddr.js 1.x reads an embedded dotted IPv4 tail only in the `::ffff:` form; rewrite any IPv6 dotted tail as its
    // two hex groups first, so `2001:db8:4:7::203.0.113.9` is masked like every other address in its /64.
    const candidate = raw.includes(':') ? raw.replace(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/, (_m, a, b, c, d) => dottedTailAsHex([a, b, c, d])) : raw;
    if (isIP(candidate) === 0 || !ipaddr.isValid(candidate)) return raw;
    parsed = ipaddr.process(candidate);
  } catch {
    return raw;
  }
  if (parsed.kind() === 'ipv4') return parsed.toString();
  return `${(parsed as ipaddr.IPv6).parts.slice(0, 4).map((part) => part.toString(16)).join(':')}::/64`;
}

/** `a.b.c.d` (each 0-255) as the two 16-bit hex groups an IPv6 address carries it in; anything else is left as is. */
function dottedTailAsHex(octets: string[]): string {
  const [a, b, c, d] = octets.map(Number) as [number, number, number, number];
  if ([a, b, c, d].some((n) => n > 255)) return octets.join('.');
  return `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
}
