import { ApplicationTarget } from '../../application-access';
import { EmailOutboxStatus, PasswordResetTokenPurposeType } from '@rab/shared';
import { Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { EntityManager } from 'typeorm';

import { EmailOutbox, PasswordResetToken } from '../../../identity/entities';

const DEFAULT_TTL_MS = 48 * 60 * 60 * 1000; // 48h — matches the offer-expiry convention elsewhere in this app

type ConsumedRow = {
  id: string;
  organisation_id: string;
  user_id: string;
  application_target: ApplicationTarget | null;
  purpose: string;
  expires_at: Date;
  used_at: Date;
  created_at: Date;
};

export interface IssuedPasswordResetToken {
  id: string;
  token: string;
  expiresAt: Date;
}

/**
 * Opaque, hashed at rest — same convention as `RefreshTokenService`
 * (SHA-256 of the raw token; the raw token is returned once to the caller,
 * who is responsible for putting it in an email link, and is never stored
 * itself). Backs the initial-setup, forgot-password, and admin-reset flows
 * off one mechanism — `purpose` is audit metadata, not a different
 * validation path.
 */
@Injectable()
export class PasswordResetTokenService {
  private hash(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  /** Exposed so `AuthService.resetPassword()` can resolve a presented token's owning org via `core.auth_find_password_reset_token_org` before any tenant context exists — see PreAuthLookupFunctions1786667400000. */
  hashToken(token: string): string {
    return this.hash(token);
  }

  /**
   * Invalidates every unused token this user already holds (any purpose —
   * a stale initial-setup or forgot-password link is just as much a live
   * credential as the one being issued now) before inserting the new one,
   * so only ever one reset token is valid for a given user at a time. Runs
   * on the same `manager` the insert below uses, so it's atomic with it
   * under whatever transaction the caller (always `runInTenantContext`)
   * already opened — no separate transaction needed here.
   */
  async issue(
    manager: EntityManager,
    params: { organisationId: string; userId: string; purpose: PasswordResetTokenPurposeType; applicationTarget?: ApplicationTarget; ttlMs?: number },
  ): Promise<IssuedPasswordResetToken> {
    const token = randomBytes(32).toString('hex');
    // Whole seconds, at least one. The deadline itself is computed by the DATABASE clock below (never the API's), the same
    // clock consume() compares it with — so API clock skew can neither shorten nor stretch a 5-minute link.
    const ttlSeconds = Math.max(1, Math.ceil((params.ttlMs ?? DEFAULT_TTL_MS) / 1000));

    await manager
      .createQueryBuilder()
      .update(PasswordResetToken)
      .set({ usedAt: () => 'now()' })
      .where('user_id = :userId AND used_at IS NULL', { userId: params.userId })
      .execute();

    // A superseded token's outbox job (if the mail hasn't gone out yet)
    // must not still send — same reasoning as AccountInviteService.commit's
    // identical bracket, mirrored here for the password-reset family.
    await manager
      .createQueryBuilder()
      .update(EmailOutbox)
      .set({ status: EmailOutboxStatus.CANCELLED, cancelledAt: () => 'now()' })
      .where(
        `password_reset_token_id IN (SELECT id FROM core.password_reset_token WHERE user_id = :userId) AND status IN (:...open)`,
        { userId: params.userId, open: [EmailOutboxStatus.PENDING, EmailOutboxStatus.QUEUED, EmailOutboxStatus.PROCESSING, EmailOutboxStatus.RETRY] },
      )
      .execute();

    const [inserted] = await manager.query<Array<{ id: string; expires_at: Date }>>(
      `INSERT INTO core.password_reset_token (organisation_id, user_id, token_hash, purpose, application_target, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6))
       RETURNING id, expires_at`,
      [params.organisationId, params.userId, this.hash(token), params.purpose, params.applicationTarget ?? null, ttlSeconds],
    );
    if (!inserted) throw new Error('password reset token insert returned no row');

    return { id: inserted.id, token, expiresAt: new Date(inserted.expires_at) };
  }

  /**
   * Looks the token up by hash and marks it used atomically (an UPDATE ...
   * WHERE used_at IS NULL, so a concurrent double-consume can't both
   * succeed) — returns null for an unknown, expired, or already-used
   * token rather than distinguishing which, so callers can't use response
   * differences to probe token validity.
   */
  async consume(manager: EntityManager, presentedToken: string): Promise<PasswordResetToken | null> {
    // One statement, decided by the database clock: unknown, used and expired all match no row (one answer for all three).
    const tokenHash = this.hash(presentedToken);
    const result = await manager.query<[ConsumedRow[], number] | ConsumedRow[]>(
      `UPDATE core.password_reset_token
          SET used_at = now()
        WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
        RETURNING id, organisation_id, user_id, application_target, purpose, expires_at, used_at, created_at`,
      [tokenHash],
    );
    // TypeORM's postgres driver returns [rows, affectedCount] for an UPDATE … RETURNING.
    const rows = (Array.isArray(result[0]) ? result[0] : result) as ConsumedRow[];
    const row = rows[0];
    if (!row) return null;
    return Object.assign(new PasswordResetToken(), {
      id: row.id,
      organisationId: row.organisation_id,
      userId: row.user_id,
      applicationTarget: row.application_target ?? undefined,
      tokenHash,
      purpose: row.purpose as PasswordResetTokenPurposeType,
      expiresAt: new Date(row.expires_at),
      usedAt: new Date(row.used_at),
      createdAt: new Date(row.created_at),
    });
  }
}
