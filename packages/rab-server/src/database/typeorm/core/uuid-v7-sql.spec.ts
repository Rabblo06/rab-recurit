import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { QueryRunner } from 'typeorm';

import {
  UUID_V7_ROW_ID_DEFAULTS_DOWN_SQL,
  UUID_V7_ROW_ID_DEFAULTS_UP_SQL,
  UuidV7RowIdDefaults1786725000000,
} from './migrations/1786725000000-UuidV7RowIdDefaults';
import {
  UUID_V7_DEFAULT_TABLES,
  UUID_V7_GRANTS_SQL,
  UUID_V7_NATIVE_FUNCTION_SQL,
  UUID_V7_PORTABLE_FUNCTION_SQL,
  uuidV7FunctionSqlFor,
} from './uuid-v7-sql';

/**
 * Phase D-4 (owner H51; SQL-REVIEW-DB-PRS.md §103, with the §176 parse fix to §A.2 and §176 addendum B, H231: both bodies plpgsql): what UuidV7RowIdDefaults1786725000000
 * emits must be EXACTLY the approved text. The approved blocks are committed verbatim in uuid-v7.approved-*.sql, copied
 * from §103 (A.1, A.3, the §B up template with its three placeholders, the §B down block) and §176 (A.2 AFTER), not from
 * the migration. Their SHA-256 below pins them to the review text: a changed byte in a committed copy fails here too.
 * Any change to the SQL goes back to the owner first, together with these files and hashes.
 */
const file = (name: string) => readFileSync(join(__dirname, `uuid-v7.approved-${name}.sql`), 'utf8');
const block = (name: string) => file(name).replace(/\n$/, '');
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const collapse = (sql: string) => sql.replace(/\s+/g, ' ').trim();
/** Escapes every RegExp metacharacter, the backslash included, so a literal matches only itself. */
const escapeRegExp = (literal: string) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** SHA-256 of each review block, exactly as it stands in SQL-REVIEW-DB-PRS.md (the fenced text plus its final newline). */
const REVIEW_SHA256 = {
  'a1-native': '88dcbbf4a181f097d63cb848bbcd62b2b5cf58e5ce814483efb33788fe90d820', // §176 addendum B (H231) A.1: §103 §A.1 as LANGUAGE plpgsql
  'a2-portable': 'e890ca427acb234b4e81208a7c79c7a7cb27cd971ce0a5cc74345174daa81b4c', // §176 addendum B (H231) A.2: the §176 AFTER expression as LANGUAGE plpgsql
  'a3-grants': '5c994c8c542e1191c86c178273138c8a406e4f0001821652cba3c6bac89ab259', // §103 §A.3
  'b-up-template': 'ead581a1675749472e82339c65ee39e74cac7fc9f850b1cd598edc91bcb1198d', // §103 §B up
  'b-down': '8bd0092403fdb29f59efcc8f978fe750ff3ff83b24debec79532f6e74d24988b', // §103 §B down
} as const;

/** §B up with A.1 / A.2 / A.3 put in at its three placeholders (each placeholder occurs exactly once). */
function assembledUp(): string {
  const template = block('b-up-template');
  for (const placeholder of ['<A.1 text, verbatim>', '<A.2 text, verbatim>', '-- then A.3 verbatim']) {
    expect(template.split(placeholder)).toHaveLength(2);
  }
  return template
    .replace('<A.1 text, verbatim>', () => block('a1-native'))
    .replace('<A.2 text, verbatim>', () => block('a2-portable'))
    .replace('-- then A.3 verbatim', () => block('a3-grants'));
}

async function emitted(direction: 'up' | 'down'): Promise<string[]> {
  const queries: string[] = [];
  const queryRunner = { query: async (sql: string, params?: unknown[]) => void queries.push(params === undefined ? sql : `${sql} -- params`) } as unknown as QueryRunner;
  await new UuidV7RowIdDefaults1786725000000()[direction](queryRunner);
  return queries;
}

describe('UuidV7RowIdDefaults1786725000000 emits exactly the approved §103 / §176 SQL', () => {
  it.each(Object.entries(REVIEW_SHA256))('the committed copy of %s has the review text SHA-256', (name, hash) => {
    expect(sha256(file(name))).toBe(hash);
  });

  it('up: one query, byte-identical to §B with §A.1 / §A.2 / §A.3 substituted', async () => {
    const queries = await emitted('up');
    expect(queries).toEqual([assembledUp()]);
    expect(queries[0]).toBe(UUID_V7_ROW_ID_DEFAULTS_UP_SQL);
  });

  it('down: one query, byte-identical to §B down', async () => {
    const queries = await emitted('down');
    expect(queries).toEqual([block('b-down')]);
    expect(queries[0]).toBe(UUID_V7_ROW_ID_DEFAULTS_DOWN_SQL);
  });

  it('uuid-v7-sql.ts (the module a later bootstrap hook imports) still holds the same three blocks as the migration', () => {
    expect(UUID_V7_NATIVE_FUNCTION_SQL).toBe(block('a1-native'));
    expect(UUID_V7_PORTABLE_FUNCTION_SQL).toBe(block('a2-portable'));
    expect(UUID_V7_GRANTS_SQL).toBe(block('a3-grants'));
    for (const text of [UUID_V7_NATIVE_FUNCTION_SQL, UUID_V7_PORTABLE_FUNCTION_SQL, UUID_V7_GRANTS_SQL]) expect(UUID_V7_ROW_ID_DEFAULTS_UP_SQL).toContain(text);
    expect(uuidV7FunctionSqlFor(180000)).toBe(UUID_V7_NATIVE_FUNCTION_SQL);
    expect(uuidV7FunctionSqlFor(180007)).toBe(UUID_V7_NATIVE_FUNCTION_SQL);
    expect(uuidV7FunctionSqlFor(170012)).toBe(UUID_V7_PORTABLE_FUNCTION_SQL);
    expect(uuidV7FunctionSqlFor(160016)).toBe(UUID_V7_PORTABLE_FUNCTION_SQL);
  });

  it('pins the security-relevant tokens (a self-check of the committed copies)', () => {
    const up = collapse(UUID_V7_ROW_ID_DEFAULTS_UP_SQL);
    const fns = [UUID_V7_NATIVE_FUNCTION_SQL, UUID_V7_PORTABLE_FUNCTION_SQL].map(collapse);
    for (const fn of fns) {
      expect(fn).toMatch(/^CREATE OR REPLACE FUNCTION core\.uuid_v7\(\) RETURNS uuid LANGUAGE plpgsql VOLATILE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS \$fn\$/);
      // No definer, no dynamic SQL, no table access: the only core name is the function's own.
      expect(fn).not.toMatch(/SECURITY DEFINER|\bEXECUTE\b|\bINSERT\b|\bUPDATE\b|\bDELETE\b|FROM core\./);
      expect(fn.match(/core\./g)).toHaveLength(1);
    }
    expect(collapse(UUID_V7_NATIVE_FUNCTION_SQL)).toContain('AS $fn$ BEGIN RETURN pg_catalog.uuidv7(); END $fn$;');
    expect(collapse(UUID_V7_PORTABLE_FUNCTION_SQL)).toContain('pg_catalog.overlay( pg_catalog.uuid_send(pg_catalog.gen_random_uuid()), pg_catalog.substring(pg_catalog.int8send(t.us / 1000), 3, 6), 1, 6)');
    expect(up).toContain("IF pg_catalog.current_setting('server_version_num')::integer >= 180000 THEN");
    expect(collapse(UUID_V7_GRANTS_SQL)).toBe(
      'ALTER FUNCTION core.uuid_v7() OWNER TO rab_secure_owner; REVOKE ALL ON FUNCTION core.uuid_v7() FROM PUBLIC; ' +
        'GRANT EXECUTE ON FUNCTION core.uuid_v7() TO crewflow_app; GRANT EXECUTE ON FUNCTION core.uuid_v7() TO crewflow; ' +
        "COMMENT ON FUNCTION core.uuid_v7() IS 'RFC 9562 UUID v7 for new row ids (default only). Never read time or order from an id: use created_at.';",
    );
    expect(up).not.toMatch(/TO PUBLIC|BYPASSRLS|ROW LEVEL SECURITY|POLICY|DROP |TRUNCATE|DELETE FROM|UPDATE core\./);
    expect(up).toContain("SET LOCAL lock_timeout = '5s';");
  });

  it('changes exactly the 11 approved id defaults, and never user_session, worker_due_work or a universal_identifier', () => {
    expect([...UUID_V7_DEFAULT_TABLES]).toEqual(['audit_log', 'login_history', 'refresh_token', 'notification', 'push_delivery', 'email_outbox', 'realtime_event', 'worker_event', 'stored_file', 'ai_message', 'ai_usage']);
    const alters = (sql: string, to: string) => [...sql.matchAll(new RegExp(`ALTER TABLE core\\.([a-z_]+) +ALTER COLUMN id SET DEFAULT ${escapeRegExp(to)};`, 'g'))].map((m) => m[1]);
    expect(alters(UUID_V7_ROW_ID_DEFAULTS_UP_SQL, 'core.uuid_v7()')).toEqual([...UUID_V7_DEFAULT_TABLES]);
    expect(alters(UUID_V7_ROW_ID_DEFAULTS_DOWN_SQL, 'gen_random_uuid()')).toEqual([...UUID_V7_DEFAULT_TABLES]);
    expect(UUID_V7_ROW_ID_DEFAULTS_UP_SQL.match(/ALTER TABLE/g)).toHaveLength(11);
    expect(UUID_V7_ROW_ID_DEFAULTS_DOWN_SQL.match(/ALTER TABLE/g)).toHaveLength(11);
    for (const sql of [UUID_V7_ROW_ID_DEFAULTS_UP_SQL, UUID_V7_ROW_ID_DEFAULTS_DOWN_SQL]) {
      expect(sql).not.toMatch(/user_session|worker_due_work|family_id|ALTER COLUMN universal_identifier/);
    }
    // The self-check refuses the migration on drift: exactly 11 core columns, never a universal_identifier default.
    expect(collapse(UUID_V7_ROW_ID_DEFAULTS_UP_SQL)).toContain("IF n <> 11 THEN RAISE EXCEPTION 'uuid_v7 defaults: expected 11 columns, found %', n; END IF;");
    expect(collapse(UUID_V7_ROW_ID_DEFAULTS_UP_SQL)).toContain("WHERE a.attname = 'universal_identifier' AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) LIKE '%uuid_v7%'");
  });
});
