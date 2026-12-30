import { MigrationInterface, QueryRunner } from 'typeorm';

import {
  NO_SHOW_RETENTION_FUNCTION,
  NO_SHOW_RETENTION_SIGNATURE_SQL,
  PURGE_TERMINAL_WORKER_EVENT_BEFORE_SQL,
  PURGE_TERMINAL_WORKER_EVENT_SKIPS_NO_SHOW_SQL,
} from '../outbox-retention-no-show-sql';

/**
 * BUG-014 (SQL-REVIEW §97 C.1, owner H39): the generic terminal worker_event purge never deletes a `no_show` row, so a
 * provisional no-show flag outlives OUTBOX_RETENTION_WORKER_EVENT_DAYS while its seat is unresolved. SQL and reasoning:
 * ../outbox-retention-no-show-sql.ts (FROZEN with this migration).
 *
 * One DDL statement each way (CREATE OR REPLACE of core.purge_terminal_worker_event(interval,integer)); no table, index,
 * policy, grant or row is touched. Owner, DEFINER flag, search_path and ACL are read before and after and must be equal,
 * and the owner must be crewflow (the table owner; FORCE RLS on core.worker_event still binds the definer). Runs as the
 * bootstrap identity or crewflow. Transactional (CREATE OR REPLACE FUNCTION takes no table lock).
 */
export class WorkerEventNoShowRetention1786724510000 implements MigrationInterface {
  name = 'WorkerEventNoShowRetention1786724510000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.replace(queryRunner, PURGE_TERMINAL_WORKER_EVENT_SKIPS_NO_SHOW_SQL);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.replace(queryRunner, PURGE_TERMINAL_WORKER_EVENT_BEFORE_SQL);
  }

  private async replace(queryRunner: QueryRunner, definition: string): Promise<void> {
    const [{ ok }] = await queryRunner.query(`SELECT pg_has_role(current_user, 'crewflow', 'USAGE') AS ok`);
    if (!ok) throw new Error(`${this.name} must run as crewflow or the bootstrap identity (the worker_event table owner)`);
    const before = await this.signature(queryRunner);
    if (before === null) throw new Error(`${this.name}: ${NO_SHOW_RETENTION_FUNCTION} does not exist (OutboxRetentionReplay1786719940000 first)`);
    if (!before.startsWith('crewflow|')) throw new Error(`${this.name}: ${NO_SHOW_RETENTION_FUNCTION} is not owned by crewflow; refusing (${before})`);
    await queryRunner.query(definition);
    const after = await this.signature(queryRunner);
    if (after !== before) {
      throw new Error(`${this.name}: the replaced function's owner/ACL differs from before; refusing (before=${before} after=${after})`);
    }
  }

  /** Owner, DEFINER flag, search_path and ACL (role names only), or null when the function does not exist. */
  private async signature(queryRunner: QueryRunner): Promise<string | null> {
    const rows: Array<{ sig: string }> = await queryRunner.query(NO_SHOW_RETENTION_SIGNATURE_SQL);
    return rows[0]?.sig ?? null;
  }
}
