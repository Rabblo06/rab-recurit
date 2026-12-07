import { EntityManager } from 'typeorm';

import { JobRole } from '../entities/job-role.entity';
import { VenueRoleRate } from '../entities/venue-role-rate.entity';
import { assertPayRateSet, organisationLocalDate, PayRateRequiredException } from './pay-rate-rules';
import { requestRoleUnpricedError } from './staff-role';

/**
 * THE role-level rate resolution (rab-workforce-architecture.md §1 A6): explicit `payRatePence` → the venue role rate in
 * force on `startsAt` → the job role default. One implementation, used by `SchedulingService.resolvePayRate` (every shift
 * create / request path, which delegates here) and by the per-person request role path (`resolveRequestRolePayRate` below:
 * the approver preview, send and confirmation), so a per-person role is priced under exactly the same rules as a shift.
 * The staff role rate step is applied per seat (staff-role-rate-resolution.ts), never here. Reads through the caller's
 * tenant-bound transaction (`manager`), so RLS and the workspace schema apply.
 *   - Owner decision 40: "in force" uses `startsAt`'s ORGANISATION-LOCAL calendar date (core.organisation.timezone), both
 *     ends inclusive: `effective_from <= day AND (effective_to IS NULL OR effective_to >= day)`; latest effective_from wins.
 *     `organisationLocalDate` fails closed (throws) when no organisation time zone is visible.
 *   - Owner decision 39: a result of £0 (or less, or not a whole number of pence) is refused with PayRateRequiredException
 *     (409 PAY_RATE_REQUIRED, "Set a pay rate for this role first.") on every path — an explicit 0 included.
 */
export async function resolvePayRate(
  manager: EntityManager,
  params: { venueId: string; jobRoleId: string; startsAt: string | Date; payRatePence?: number },
): Promise<number> {
  if (params.payRatePence !== undefined) return assertPayRateSet(params.payRatePence);

  const day = await organisationLocalDate(manager, params.startsAt);
  const rate = await manager
    .createQueryBuilder(VenueRoleRate, 'r')
    .where('r.venue_id = :venueId', { venueId: params.venueId })
    .andWhere('r.job_role_id = :jobRoleId', { jobRoleId: params.jobRoleId })
    .andWhere('r.effective_from <= CAST(:day AS date)', { day })
    .andWhere('(r.effective_to IS NULL OR r.effective_to >= CAST(:day AS date))', { day })
    .orderBy('r.effective_from', 'DESC')
    .getOne();
  if (rate) return assertPayRateSet(rate.payRatePence);

  const jobRole = await manager.findOne(JobRole, { where: { id: params.jobRoleId } });
  return assertPayRateSet(jobRole?.defaultRatePence);
}

/**
 * Owner decision 98 (a): a person a Venue Manager requested in a role DIFFERENT from the shift's (core.shift_staff_role) is
 * priced from THAT role — `resolvePayRate` with no explicit rate (the shift's own rate is ignored), so decisions 39 and 40
 * apply unchanged. Decision 97: a Venue Manager request never takes a per-staff rate, so no staff role rate is read here.
 * A £0 / missing rate is refused with the per-person wording (409 REQUEST_ROLE_UNPRICED) so the approver knows which rate to
 * set; any other error (e.g. no visible organisation time zone) propagates unchanged — fail closed.
 */
export async function resolveRequestRolePayRate(
  manager: EntityManager,
  params: { venueId: string; jobRoleId: string; startsAt: string | Date },
): Promise<number> {
  try {
    return await resolvePayRate(manager, { venueId: params.venueId, jobRoleId: params.jobRoleId, startsAt: params.startsAt });
  } catch (error) {
    if (error instanceof PayRateRequiredException) throw requestRoleUnpricedError();
    throw error;
  }
}
