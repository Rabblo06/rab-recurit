import { Transform } from 'class-transformer';
import { IsString, IsUUID, MaxLength, MinLength } from 'class-validator';

/** Longest Venue Manager request-role name (job_role.name is text; this endpoint bounds it, matching the app field). */
export const REQUEST_ROLE_NAME_MAX = 255;

/**
 * Most OUTSTANDING unpriced Venue-Manager-created roles one workspace may hold (security review F6): a role created through
 * POST /shifts/request/roles that is not archived, still has a default rate of 0 and has no venue role rate. The 51st is a
 * 409 until a manager prices or archives one, so a Venue Manager cannot flood the console's role catalogue.
 */
export const REQUEST_ROLE_UNPRICED_CAP = 50;

/**
 * POST /shifts/request/roles (Venue Manager app): a NAME-ONLY job role for the request flow. Deliberately has no rate,
 * workspace, organisation or owner field: with `forbidNonWhitelisted` a body carrying `defaultRatePence`, `organisationId`,
 * `workspaceId` or `createdBy` is a 400, never applied. `venueId` is only a scope probe — it must be one of the caller's
 * assigned venues (404 otherwise); the workspace comes from the session. The new role's default rate is 0 (managers keep
 * rate administration; a request that uses it resolves the venue role rate, then the default).
 */
export class CreateRequestRoleDto {
  @IsUUID()
  venueId!: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(1)
  @MaxLength(REQUEST_ROLE_NAME_MAX)
  name!: string;
}
