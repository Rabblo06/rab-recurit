import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * H222 (owner-approved 2027-01-01 03:05 UTC, exactly as written, after its separate security review): the Worker's DELETE on
 * `core.notification`, as its own permissive policy.
 *
 * Why: the Phase D-1 N1/N2 purge `core.purge_expired_notifications` (RetentionPurgeFunctions1786724930000) is SECURITY
 * INVOKER and runs as crewflow_app inside the Worker's per-organisation scope (runScopedForOrg: rab.actor_type = 'worker'),
 * bound by FORCE RLS. Today its DELETE passes only through the org-wide FOR ALL policy `notification_tenant`. SF-5 (#210,
 * not merged) drops that policy and leaves no DELETE policy, so once both are merged the purge would delete 0 rows with no
 * error and retention would silently stop. This policy, the same predicate as SF-5's notification_select_worker, keeps the
 * purge working either way: additive now (notification_tenant already allows the same rows), the only DELETE path after SF-5.
 *
 * What it allows: DELETE of the bound organisation's notifications, only while the server-set worker marker is bound. With
 * no tenant context bound, core.current_org() is NULL, so the predicate is NULL and no row matches (fail closed). A human
 * request context binds rab.actor_type '' (tenant-context.service.ts), so it gains nothing.
 * What it does NOT change: ENABLE / FORCE ROW LEVEL SECURITY, every other policy, every grant (nothing to PUBLIC); no
 * function, no trigger. down() drops exactly this policy.
 *
 * Not production-approved (N1, production-migration-approval.ts).
 */
export class NotificationDeleteWorker1786724990000 implements MigrationInterface {
  name = 'NotificationDeleteWorker1786724990000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE POLICY notification_delete_worker ON core.notification FOR DELETE USING (organisation_id = core.current_org() AND current_setting('rab.actor_type', true) = 'worker');`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP POLICY IF EXISTS notification_delete_worker ON core.notification;`);
  }
}
