import { IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * Body of the user delete and personal-data erasure routes (staff, managers, venue managers).
 *
 * Owner decision H87 (26 Dec): these routes no longer ask for the caller's password, like Twenty. Until the web stops
 * sending it (follow-up after the open web PRs land), `currentPassword` is still accepted so an older client keeps
 * working, and it is ignored: it is never checked, logged or stored. A one-line server PR removes the field afterwards.
 * Every other field is still rejected (400) by the global `forbidNonWhitelisted` pipe. The ignored value is capped at
 * 1024 characters (the bound `currentPassword` has on the two-factor routes, `auth/dto/mfa.dto.ts`), so an old or
 * hostile client cannot push an oversized value through it. Follow-up: delete this field, and the cap with it, once the
 * web no longer sends it.
 */
export class DestructiveActionBodyDto {
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  currentPassword?: string;
}
