import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { QueryRunner } from 'typeorm';

import {
  FIRST_RUN_PLATFORM_ADMIN_DOWN_SQL,
  FIRST_RUN_PLATFORM_ADMIN_UP_SQL,
  FirstRunPlatformAdmin1786724490000,
} from './migrations/1786724490000-FirstRunPlatformAdmin';

/**
 * TW-11 (owner H66/H90, SQL-REVIEW-DB-PRS.md §117): the SQL FirstRunPlatformAdmin1786724490000 emits must be EXACTLY the
 * approved text. The approved UP and DOWN blocks are committed verbatim in first-run-platform-admin.approved-{up,down}.sql
 * (copied from §117, not from the migration). Any changed token, byte or statement order fails here; a change to the SQL
 * goes back to the owner first, together with these two files.
 */
const approved = (kind: 'up' | 'down') => readFileSync(join(__dirname, `first-run-platform-admin.approved-${kind}.sql`), 'utf8');
const collapse = (sql: string) => sql.replace(/\s+/g, ' ').trim();

async function emitted(direction: 'up' | 'down'): Promise<string[]> {
  const queries: string[] = [];
  const queryRunner = { query: async (sql: string, params?: unknown[]) => void queries.push(params === undefined ? sql : `${sql} -- params`) } as unknown as QueryRunner;
  await new FirstRunPlatformAdmin1786724490000()[direction](queryRunner);
  return queries;
}

describe('FirstRunPlatformAdmin1786724490000 emits exactly the approved §117 SQL', () => {
  it.each(['up', 'down'] as const)('%s: one query, byte-identical to the approved block (and equal with whitespace collapsed)', async (direction) => {
    const queries = await emitted(direction);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toBe(approved(direction));
    expect(collapse(queries[0]!)).toBe(collapse(approved(direction)));
  });

  it('the exported constants are the emitted text (nothing is added around them)', async () => {
    expect((await emitted('up'))[0]).toBe(FIRST_RUN_PLATFORM_ADMIN_UP_SQL);
    expect((await emitted('down'))[0]).toBe(FIRST_RUN_PLATFORM_ADMIN_DOWN_SQL);
  });

  it('pins the security-relevant tokens of the approved text (a self-check of the committed copy)', () => {
    const up = collapse(approved('up'));
    expect(up.match(/SECURITY DEFINER SET search_path = pg_catalog, pg_temp/g)).toHaveLength(2);
    expect(up.match(/OWNER TO rab_secure_owner;/g)).toHaveLength(2);
    expect(up.match(/FROM PUBLIC;/g)).toHaveLength(2);
    expect(up.match(/GRANT EXECUTE ON FUNCTION [^;]+ TO crewflow_app;/g)).toHaveLength(2);
    expect(up).not.toMatch(/TO crewflow[ ,;]|TO PUBLIC|BYPASSRLS|ROW LEVEL SECURITY|CREATE POLICY|ALTER TABLE/);
    expect(up).toContain("PERFORM pg_advisory_xact_lock(hashtext('rab_bootstrap_platform_admin'));");
    expect(collapse(approved('down'))).not.toMatch(/DELETE|TRUNCATE|UPDATE/);
  });
});
