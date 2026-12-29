import { Command, CommandRunner, Option } from 'nest-commander';
import { DataSource } from 'typeorm';

import { TenantContextService } from '../engine/core-modules/tenant/tenant-context.service';
import { LegacyNoShowReport } from '../modules/attendance/services/legacy-no-show-report';

interface Options {
  organisation?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `attendance:no-show-review-report [--organisation <id>]`
 *
 * BUG-004 deploy step (owner decision 2026-12-19), READ-ONLY: lists every seat already `no_show` with no attendance,
 * per organisation / workspace, read in that workspace's own tenant context in a READ ONLY transaction (see
 * `LegacyNoShowReport`). It has no write mode: a seat that should not stay a no-show is resolved by a manager in the
 * shift report ("Record attendance"), never by this command.
 *
 * Guards: the CLI's own (DB_TARGET, ALLOW_PRODUCTION_DB_COMMANDS and the deployment identity in production, the boot
 * gates) and, in the body, a refusal of any superuser or RLS-exempt session. Prints ids, venue names and times; never a
 * staff name, URL or credential. Exit 0 = report printed.
 */
@Command({ name: 'attendance:no-show-review-report', description: 'READ-ONLY: list seats already no_show with no attendance (BUG-004 deploy review)' })
export class AttendanceNoShowReviewReportCommand extends CommandRunner {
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
    const report = new LegacyNoShowReport(this.dataSource, this.tenantContext);
    const rows = await report.list({ organisationId: options.organisation });
    const perOrganisation = new Map<string, number>();
    for (const r of rows) {
      perOrganisation.set(r.organisationId, (perOrganisation.get(r.organisationId) ?? 0) + 1);
      // eslint-disable-next-line no-console
      console.log(
        `[attendance:no-show-review-report] organisation=${r.organisationId} workspace=${r.workspaceId} shift=${r.shiftId} ` +
          `assignment=${r.shiftAssignmentId} staffProfile=${r.staffProfileId} venue=${JSON.stringify(r.venueName)} ` +
          `scheduledStart=${r.scheduledStart} shiftStatus=${r.shiftStatus} review=${r.review} workerFlaggedAt=${r.workerFlaggedAt ?? '-'}`,
      );
    }
    for (const [organisationId, n] of perOrganisation) {
      // eslint-disable-next-line no-console
      console.log(`[attendance:no-show-review-report] organisation=${organisationId} seats=${n}`);
    }
    // eslint-disable-next-line no-console
    console.log(
      `[attendance:no-show-review-report] read-only: ${rows.length} seat(s) in ${perOrganisation.size} organisation(s); nothing was changed` +
        (report.skippedWorkspaces ? `; ${report.skippedWorkspaces} workspace(s) not routable yet were skipped` : ''),
    );
  }
}
