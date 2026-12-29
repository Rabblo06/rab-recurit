import { Command, CommandRunner, Option } from 'nest-commander';
import { DataSource } from 'typeorm';

import { TenantContextService } from '../engine/core-modules/tenant/tenant-context.service';
import { NO_SHOW_SCAN_WINDOW_DAYS } from '../modules/attendance/services/no-show-policy';
import { NoShowBacklogReportService } from '../modules/attendance/services/no-show-backlog-report';

interface Options {
  organisation?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `shift:no-show-backlog [--organisation <id>]`
 *
 * ONE-OFF, READ-ONLY roll-out report (owner decision 2026-12-18, item 4b) — see `NoShowBacklogReportService`. Run once by
 * the operator when the release carrying the shift monitor's NO_SHOW_SCAN_WINDOW_DAYS window is deployed: per workspace,
 * the still-confirmed, never-checked-in seats on shifts that ended more than that many days ago and that the Worker never
 * flagged (it never will now), for a manager's manual review; plus, per workspace, the past shifts that never reached
 * completed / cancelled, by month. It writes nothing, claims no worker_event, and sends no notification or email.
 *
 * Guards: the CLI's own (DB_TARGET, ALLOW_PRODUCTION_DB_COMMANDS and the deployment identity in production, the restricted
 * owner login) and, in the service, a refusal of any superuser or RLS-exempt session. Prints ids, venue names, statuses,
 * times and counts; never a staff name, URL or credential. Exit 0 when the report completed.
 */
@Command({ name: 'shift:no-show-backlog', description: `READ-ONLY: seats on shifts that ended over ${NO_SHOW_SCAN_WINDOW_DAYS} days ago that never got a no-show flag, per workspace` })
export class ShiftNoShowBacklogCommand extends CommandRunner {
  constructor(
    private readonly dataSource: DataSource,
    private readonly tenantContext: TenantContextService,
  ) {
    super();
  }

  @Option({ flags: '--organisation <id>', description: 'Limit to one organisation id' })
  parseOrganisation(value: string): string {
    if (!UUID.test(value)) throw new Error('--organisation must be a UUID');
    return value.toLowerCase();
  }

  async run(_params: string[], options: Options): Promise<void> {
    const report = await new NoShowBacklogReportService(this.dataSource, this.tenantContext).report({ organisationId: options.organisation });
    for (const s of report.seats) {
      // eslint-disable-next-line no-console
      console.log(
        `[shift:no-show-backlog] seat organisation=${s.organisationId} workspace=${s.workspaceId} assignment=${s.assignmentId} shift=${s.shiftId} ` +
          `venue=${JSON.stringify(s.venueName)} shift_status=${s.shiftStatus} starts=${s.startsAt} ends=${s.endsAt}`,
      );
    }
    for (const w of report.workspaces) {
      // eslint-disable-next-line no-console
      console.log(
        `[shift:no-show-backlog] workspace organisation=${w.organisationId} workspace=${w.workspaceId} backlog_seats=${w.backlogSeats} ` +
          `unfinished_past_shifts_by_month=${JSON.stringify(w.unfinishedPastShifts)}`,
      );
    }
    // eslint-disable-next-line no-console
    console.log(
      `[shift:no-show-backlog] report (read-only): ${report.seats.length} seat(s) in ${report.workspaces.filter((w) => w.backlogSeats > 0).length} workspace(s) ` +
        `for manual review; nothing was changed and nothing was sent` +
        (report.skippedWorkspaces ? `; ${report.skippedWorkspaces} workspace(s) not routable yet were skipped` : ''),
    );
  }
}
