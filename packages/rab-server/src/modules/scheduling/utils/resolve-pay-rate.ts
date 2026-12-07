import { EntityManager } from 'typeorm';

import { JobRole } from '../entities/job-role.entity';
import { VenueRoleRate } from '../entities/venue-role-rate.entity';

/**
 * Rate resolution, `assignment → staff role rate → venue role rate → org default` (rab-workforce-architecture.md §1 A6):
 * staff-specific overrides don't exist yet, so this resolves venue role rate → job role default. An explicit
 * `payRatePence` always wins over both. Moved unchanged out of SchedulingService.resolvePayRate (which delegates here) so
 * the offer confirmation path (apply-offer-confirmation.ts) re-snapshots a per-person role's rate with the SAME precedence,
 * never a second copy. Reads through the caller's tenant-bound transaction (`manager`), so RLS and the workspace schema apply.
 */
export async function resolvePayRate(
  manager: EntityManager,
  params: { venueId: string; jobRoleId: string; startsAt: string; payRatePence?: number },
): Promise<number> {
  if (params.payRatePence !== undefined) return params.payRatePence;

  const rate = await manager
    .createQueryBuilder(VenueRoleRate, 'r')
    .where('r.venue_id = :venueId', { venueId: params.venueId })
    .andWhere('r.job_role_id = :jobRoleId', { jobRoleId: params.jobRoleId })
    .andWhere('r.effective_from <= :start', { start: params.startsAt })
    .andWhere('(r.effective_to IS NULL OR r.effective_to >= :start)', { start: params.startsAt })
    .orderBy('r.effective_from', 'DESC')
    .getOne();
  if (rate) return rate.payRatePence;

  const jobRole = await manager.findOne(JobRole, { where: { id: params.jobRoleId } });
  return jobRole?.defaultRatePence ?? 0;
}
