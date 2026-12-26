import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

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
 * PR 4 (API contract 7.4b), owner rules R.3/R.4 (26 Dec): issuing a member's one-time recovery code needs the ISSUER's
 * own fresh authenticator code (`code`, six digits; no backup code, no step-up window), like Twenty's
 * `generateRecoveryCode` (two-factor-authentication-recovery.service.ts). Optional here so a missing code reaches the
 * service and gets its own 403 STEP_UP_MFA_REQUIRED, not a validation 400. Any other field sent — a `userId`, an
 * `organisationId`, an expiry — is a 400 under the global `forbidNonWhitelisted`, never silently ignored.
 */
export class IssueRecoveryCodeDto {
  @IsOptional()
  @IsString()
  @MaxLength(32)
  code?: string;
}
