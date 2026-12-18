import { DataSource, EntityManager } from 'typeorm';

import { businessTables } from '../../../engine/core-modules/tenant/business-tables';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { assignmentTimeSql } from '../../scheduling/utils/assignment-time';
import { NO_SHOW_GRACE_MINUTES, NO_SHOW_SCAN_WINDOW_DAYS } from './no-show-policy';

/**
 * READ-ONLY roll-out report (owner decision 2026-12-18, backend speed sweep item 4b), driven only by the
 * `shift:no-show-backlog` CLI command; no job, no schedule, no endpoint. It writes nothing and sends nothing.
 *
 * Since the shift monitor's provisional no-show scan looks back only NO_SHOW_SCAN_WINDOW_DAYS after a shift ends, a seat
 * on an OLDER past shift that never got a no-show flag is never flagged by the Worker. This lists those seats once, per
 * workspace, for a manager's manual review: exactly the seats the scan would still have flagged without the window
 * (confirmed, never checked in, no attendance row, start + grace passed, shift neither cancelled nor completed, and no
 * `no-show:<assignment>` worker_event, which is what would make the Worker's claim a no-op).
 *
 * It also counts, per workspace and month of the shift's end, the past shifts that never reached a final state
 * (status neither completed nor cancelled), so the owner can see whether that backlog grows. Counting only; nothing is
 * cancelled, completed or re-stated.
 *
 * Every read runs per workspace inside that tenant's context (SET LOCAL + FORCE RLS) and a READ ONLY transaction, with
 * the organisation from the trusted workspace registry, never from the operator. A superuser or RLS-exempt session is
 * refused (layer 2; the CLI's boot gates check the same).
 */

export interface NoShowBacklogSeat {
  organisationId: string;
  workspaceId: string;
  assignmentId: string;
  shiftId: string;
  venueName: string;
  shiftStatus: string;
  startsAt: string;
  endsAt: string;
}

export interface WorkspaceBacklogSummary {
  organisationId: string;
  workspaceId: string;
  backlogSeats: number;
  /** Past shifts (ended) that are neither completed nor cancelled: month of ends_at (UTC, YYYY-MM) -> status -> count. */
  unfinishedPastShifts: Record<string, Record<string, number>>;
}

export interface NoShowBacklogReport {
  seats: NoShowBacklogSeat[];
  workspaces: WorkspaceBacklogSummary[];
  /** Workspaces listed by the registry but not routable yet (still being provisioned): skipped and counted. */
  skippedWorkspaces: number;
}

interface Scope {
  organisation_id: string;
  workspace_id: string;
}

const PAGE = 100;

/** The same two not-yet-routable codes the Worker's walks and `ShiftCompletionRepair` skip; every other refusal is rethrown. */
function isNotYetRoutable(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'WorkspaceRoutingError') return false;
  const code = (error as { code?: unknown }).code;
  return code === 'registry-missing' || code === 'not-ready';
}

export class NoShowBacklogReportService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly tenantContext: TenantContextService,
  ) {}

  /** Fail closed: the session must not be a superuser or RLS-exempt. */
  async assertRestrictedSession(): Promise<void> {
    const [row] = await this.dataSource.query<Array<{ exempt: boolean }>>(
      `SELECT (r.rolsuper OR r.rolbypassrls) AS exempt FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`,
    );
    if (!row || row.exempt) throw new Error('refused: shift:no-show-backlog must run as the restricted runtime login, never a superuser or BYPASSRLS role');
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

  private async readIn<T>(scope: Scope, fn: (m: EntityManager) => Promise<T>): Promise<T | null> {
    try {
      return await this.tenantContext.runInTenantContext(
        { organisationId: scope.organisation_id, workspaceId: scope.workspace_id, userId: '', role: '' },
        (m: EntityManager) => fn(m),
        // Read-only from the binding statement on: any write in this transaction fails with 25006.
        { readOnly: true },
      );
    } catch (error) {
      if (!isNotYetRoutable(error)) throw error;
      return null;
    }
  }

  async report(opts: { organisationId?: string } = {}): Promise<NoShowBacklogReport> {
    await this.assertRestrictedSession();
    const out: NoShowBacklogReport = { seats: [], workspaces: [], skippedWorkspaces: 0 };
    for await (const scope of this.scopes(opts.organisationId)) {
      const read = await this.readIn(scope, async (m) => {
        const t = businessTables(m);
        const seats = await m.query<Array<{ assignment_id: string; shift_id: string; venue_name: string; shift_status: string; starts_at: Date; ends_at: Date }>>(
          // sql-injection-reviewed: code-constant SQL fragment from a helper called with literal aliases; values are bound $n parameters.
          `SELECT sa.id AS assignment_id, s.id AS shift_id, v.name AS venue_name, s.status AS shift_status,
                  ${assignmentTimeSql().start} AS starts_at, s.ends_at
             FROM ${t.shift_assignment} sa
             JOIN ${t.shift} s ON s.id = sa.shift_id
             JOIN ${t.venue} v ON v.id = s.venue_id
            WHERE sa.organisation_id = $1
              AND sa.status = 'confirmed'
              AND s.status NOT IN ('cancelled', 'completed')
              AND sa.checked_in_at IS NULL
              AND ${assignmentTimeSql().start} <= now() - make_interval(mins => $2)
              AND s.ends_at <= now() - make_interval(days => $3)
              AND NOT EXISTS (SELECT 1 FROM ${t.attendance} a WHERE a.shift_assignment_id = sa.id)
              AND NOT EXISTS (SELECT 1 FROM core.worker_event we WHERE we.event_key = 'no-show:' || sa.id::text)
            ORDER BY s.ends_at, sa.id`,
          [scope.organisation_id, NO_SHOW_GRACE_MINUTES, NO_SHOW_SCAN_WINDOW_DAYS],
        );
        const months = await m.query<Array<{ month: string; status: string; n: number }>>(
          `SELECT to_char(date_trunc('month', s.ends_at AT TIME ZONE 'UTC'), 'YYYY-MM') AS month, s.status, count(*)::int AS n
             FROM ${t.shift} s
            WHERE s.organisation_id = $1
              AND s.ends_at < now()
              AND s.status NOT IN ('cancelled', 'completed')
            GROUP BY 1, 2
            ORDER BY 1, 2`,
          [scope.organisation_id],
        );
        return { seats, months };
      });
      if (!read) {
        out.skippedWorkspaces += 1;
        continue;
      }
      for (const r of read.seats) {
        out.seats.push({
          organisationId: scope.organisation_id,
          workspaceId: scope.workspace_id,
          assignmentId: r.assignment_id,
          shiftId: r.shift_id,
          venueName: r.venue_name,
          shiftStatus: r.shift_status,
          startsAt: new Date(r.starts_at).toISOString(),
          endsAt: new Date(r.ends_at).toISOString(),
        });
      }
      const unfinishedPastShifts: Record<string, Record<string, number>> = {};
      for (const r of read.months) (unfinishedPastShifts[r.month] ??= {})[r.status] = Number(r.n);
      out.workspaces.push({ organisationId: scope.organisation_id, workspaceId: scope.workspace_id, backlogSeats: read.seats.length, unfinishedPastShifts });
    }
    return out;
  }
}
