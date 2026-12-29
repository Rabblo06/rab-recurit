import { DataSource, EntityManager } from 'typeorm';

import { businessTables } from '../../../engine/core-modules/tenant/business-tables';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { assignmentTimeSql } from '../../scheduling/utils/assignment-time';

/**
 * BUG-004 deploy-time REVIEW REPORT (owner decision 2026-12-19). READ-ONLY, driven only by the
 * `attendance:no-show-review-report` CLI command; no job, no schedule, no endpoint, and no write of any kind.
 *
 * Before BUG-004 the Worker moved a confirmed seat to `no_show` when nobody clocked in within NO_SHOW_GRACE_MINUTES.
 * Since BUG-004 it only flags the seat (the `no-show:<assignment>` worker_event) and the seat stays `confirmed`. Seats
 * the Worker marked before the deploy are left exactly as they are (owner: no automatic data change), so they still
 * block that staff member's Check In / Clock In until a manager records their attendance. This report lists them so
 * the owner can review them: every `no_show` seat with no attendance row, per organisation / workspace, read inside
 * that workspace's own tenant context (SET LOCAL + FORCE RLS) in a READ ONLY transaction. `review` tells the
 * Worker's provisional mark (no manager review) apart from a manager-confirmed no-show (reviewed).
 */

export interface LegacyNoShowRow {
  organisationId: string;
  workspaceId: string;
  shiftAssignmentId: string;
  shiftId: string;
  staffProfileId: string;
  venueName: string;
  scheduledStart: string;
  shiftStatus: string;
  review: 'provisional' | 'manager_confirmed';
  /** When the Worker's `no-show:<assignment>` event completed (null: no ledger row, e.g. the manager marked it). */
  workerFlaggedAt: string | null;
}

interface Scope {
  organisation_id: string;
  workspace_id: string;
}

const PAGE = 100;

/** The two "not routable yet" workspace codes the Worker's walks skip (duck-typed; the server cannot import the Worker). */
function isNotYetRoutable(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'WorkspaceRoutingError') return false;
  const code = (error as { code?: unknown }).code;
  return code === 'registry-missing' || code === 'not-ready';
}

/** The report's one statement, on the caller's tenant-bound, READ ONLY manager. $1 = the bound organisation id. */
export function legacyNoShowReportSql(manager: EntityManager): string {
  const t = businessTables(manager);
  // sql-injection-reviewed: businessTables() names and the assignmentTimeSql() code constant; the only value is the bound $1.
  return `SELECT sa.id AS shift_assignment_id, sa.shift_id, sa.staff_profile_id, v.name AS venue_name,
                 ${assignmentTimeSql().start} AS scheduled_start, s.status AS shift_status,
                 sa.attendance_reviewed_at IS NOT NULL AS manager_confirmed, we.processed_at AS worker_flagged_at
            FROM ${t.shift_assignment} sa
            JOIN ${t.shift} s ON s.id = sa.shift_id
            JOIN ${t.venue} v ON v.id = s.venue_id
            LEFT JOIN core.worker_event we ON we.event_key = 'no-show:' || sa.id::text
           WHERE sa.organisation_id = $1
             AND sa.status = 'no_show'
             AND NOT EXISTS (SELECT 1 FROM ${t.attendance} a WHERE a.shift_assignment_id = sa.id)
           ORDER BY scheduled_start, sa.id`;
}

export class LegacyNoShowReport {
  /** Workspaces skipped by the last run because they were not routable yet. */
  skippedWorkspaces = 0;

  constructor(
    private readonly dataSource: DataSource,
    private readonly tenantContext: TenantContextService,
  ) {}

  /** Fail closed: never a superuser or RLS-exempt session (the CLI boot gates check the same; this is layer 2). */
  async assertRestrictedSession(): Promise<void> {
    const [row] = await this.dataSource.query<Array<{ exempt: boolean }>>(
      `SELECT (r.rolsuper OR r.rolbypassrls) AS exempt FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`,
    );
    if (!row || row.exempt) throw new Error('refused: attendance:no-show-review-report must run as the restricted runtime login, never a superuser or BYPASSRLS role');
  }

  private async *scopes(organisationId?: string): AsyncGenerator<Scope> {
    let after: string | null = null;
    for (;;) {
      const page: Scope[] = await this.dataSource.query(`SELECT workspace_id, organisation_id FROM core.worker_list_workspaces($1::uuid, $2::integer)`, [after, PAGE]);
      if (!page.length) return;
      for (const scope of page) if (!organisationId || scope.organisation_id === organisationId) yield scope;
      after = page[page.length - 1]!.workspace_id;
    }
  }

  /** READ-ONLY. Every `no_show` seat with no attendance, per workspace, in that workspace's own tenant context. */
  async list(opts: { organisationId?: string } = {}): Promise<LegacyNoShowRow[]> {
    await this.assertRestrictedSession();
    this.skippedWorkspaces = 0;
    const out: LegacyNoShowRow[] = [];
    for await (const scope of this.scopes(opts.organisationId)) {
      let rows: Array<Record<string, unknown>>;
      try {
        rows = await this.tenantContext.runInTenantContext(
          { organisationId: scope.organisation_id, workspaceId: scope.workspace_id, userId: '', role: '' },
          async (m: EntityManager) => {
            await m.query('SET TRANSACTION READ ONLY');
            return m.query(legacyNoShowReportSql(m), [scope.organisation_id]);
          },
        );
      } catch (error) {
        if (!isNotYetRoutable(error)) throw error;
        this.skippedWorkspaces += 1;
        continue;
      }
      for (const r of rows) {
        out.push({
          organisationId: scope.organisation_id,
          workspaceId: scope.workspace_id,
          shiftAssignmentId: String(r.shift_assignment_id),
          shiftId: String(r.shift_id),
          staffProfileId: String(r.staff_profile_id),
          venueName: String(r.venue_name),
          scheduledStart: new Date(r.scheduled_start as string).toISOString(),
          shiftStatus: String(r.shift_status),
          review: r.manager_confirmed ? 'manager_confirmed' : 'provisional',
          workerFlaggedAt: r.worker_flagged_at ? new Date(r.worker_flagged_at as string).toISOString() : null,
        });
      }
    }
    return out;
  }
}
