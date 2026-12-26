import { IsBoolean } from 'class-validator';

/**
 * Admin sign-in like Twenty, PR 4 (API contract C5): `PATCH /workspace/security/two-factor`, CEO only. The one declared
 * field; anything else (an `organisationId` included) is a 400 under the global `forbidNonWhitelisted`. The organisation
 * is always the session's.
 */
export class UpdateTwoFactorRequirementDto {
  @IsBoolean()
  twoFactorRequired!: boolean;
}

/**
 * PR 4 (API contract 7.4b): issuing a member's one-time recovery code takes NO fields for now (H64 may add the issuer's
 * own `code`). Declared anyway so any field sent — a `userId`, an `organisationId`, an expiry — is a 400 under the
 * global `forbidNonWhitelisted`, never silently ignored.
 */
export class IssueRecoveryCodeDto {}
