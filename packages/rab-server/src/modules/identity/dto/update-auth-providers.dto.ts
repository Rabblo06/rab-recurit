import { IsBoolean, IsOptional } from 'class-validator';

/** Settings -> Security -> Authentication (P1C.1B). Every field optional — a partial patch, same shape as UpdateWorkspaceDto. */
export class UpdateAuthProvidersDto {
  @IsOptional()
  @IsBoolean()
  passwordAuthEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  googleAuthEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  microsoftAuthEnabled?: boolean;

  /**
   * Admin sign-in like Twenty, PR 4 (API contract C5): the organisation's "Require two-factor" switch, set by a platform
   * administrator on the admin-panel route only (the CEO has its own route). Applied in the same transaction as the
   * sign-in methods when both are sent. Until the TW-2 migration (H68) a request carrying it answers 503 and changes
   * nothing.
   */
  @IsOptional()
  @IsBoolean()
  twoFactorRequired?: boolean;
}
