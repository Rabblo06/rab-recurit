import * as fs from 'node:fs';
import * as path from 'node:path';

import * as citextSql from '../../database/typeorm/core/host-label-citext-compare-sql';
import { HostLabelCitextCompare1786724560000 } from '../../database/typeorm/core/migrations/1786724560000-HostLabelCitextCompare';

/**
 * BUG-039 (HostLabelCitextCompare1786724560000, SQL-REVIEW §132 section 6, test 5 plus the migration's refusals without a
 * database). In a function whose search_path lacks `public` (where citext lives), a bare `col = p_x` on a citext column
 * resolves through citext's implicit cast to a case-sensitive `text = text` that cannot use the citext unique index; the
 * fix is citext's own `OPERATOR(public.=)`. This guard reads the host-label SQL modules and fails on any such bare compare
 * on the known citext columns (`slug`, `subdomain`, `email`) except the superseded, frozen definitions listed below.
 */
const CORE = path.resolve(__dirname, '../../database/typeorm/core');
const BARE = /\b(slug|subdomain|email)\s*=\s*p_[a-z_]+/g;
const COMMENT_LINE = /^\s*(\/\/|\/\*\*?|\*|--)/;

/**
 * Bare compares that remain on purpose, all in frozen modules and all superseded on a migrated database:
 *  - host-label-namespace-sql.ts (HostLabelNamespace1786719820000): its up() workspace_subdomain_taken and
 *    organisation_slug_taken, and its down() bodies (4);
 *  - organisation-slug-reserved-sql.ts (#550, OrganisationSlugReserved1786724530000): its up() and down() bodies (2);
 *  - host-label-citext-compare-sql.ts: the two down() bodies, §132 3a and 3b, restored byte for byte (2).
 * A new bare compare anywhere in these modules fails; so does one in this migration's up() SQL.
 */
const ALLOWED = new Map<string, number>([
  ['host-label-namespace-sql.ts', 4],
  ['organisation-slug-reserved-sql.ts', 2],
  ['host-label-citext-compare-sql.ts', 2],
]);

const sqlLines = (text: string): string[] => text.split('\n').filter((line) => !COMMENT_LINE.test(line));
const bareCompares = (text: string): string[] => sqlLines(text).flatMap((line) => line.match(BARE) ?? []);

describe('BUG-039 static guard: no bare citext compare in the host-label availability SQL', () => {
  it.each([...ALLOWED.entries()])('%s has exactly the %d reviewed, superseded bare compares', (file, allowed) => {
    expect(bareCompares(fs.readFileSync(path.join(CORE, file), 'utf8'))).toHaveLength(allowed);
  });

  it('the up() definitions use OPERATOR(public.=) for every citext compare and keep a search_path without public', () => {
    for (const sql of [citextSql.WORKSPACE_SUBDOMAIN_TAKEN_CITEXT_SQL, citextSql.ORGANISATION_SLUG_TAKEN_CITEXT_SQL]) {
      expect(bareCompares(sql)).toEqual([]);
      expect(sql).toMatch(/SET search_path TO 'pg_catalog', 'core', 'pg_temp'/);
      expect(sql).toMatch(/(slug|subdomain) OPERATOR\(public\.=\) p_/);
    }
    // The workspace body has one citext compare, the organisation body two (its own slug and the workspace subdomain).
    expect(citextSql.WORKSPACE_SUBDOMAIN_TAKEN_CITEXT_SQL.match(/OPERATOR\(public\.=\) p_/g)).toHaveLength(1);
    expect(citextSql.ORGANISATION_SLUG_TAKEN_CITEXT_SQL.match(/OPERATOR\(public\.=\) p_/g)).toHaveLength(2);
    // BUG-016 (#550) stays in the new organisation body.
    expect(citextSql.ORGANISATION_SLUG_TAKEN_CITEXT_SQL).toContain('RETURN core.host_label_is_reserved(v)');
  });

  it('the up() bodies differ from the down() bodies only in the compare operator and the one BUG-039 comment line', () => {
    const normalise = (sql: string) =>
      sql
        .split('\n')
        .filter((line) => !line.includes('-- BUG-039:'))
        .join('\n')
        .replace(/ OPERATOR\(public\.=\) p_/g, ' = p_')
        .replace(/w\.subdomain = p_slug/, 'w.subdomain OPERATOR(public.=) p_slug'); // already citext-safe before (§132 3b)
    expect(normalise(citextSql.WORKSPACE_SUBDOMAIN_TAKEN_CITEXT_SQL)).toBe(citextSql.WORKSPACE_SUBDOMAIN_TAKEN_BEFORE_SQL);
    expect(normalise(citextSql.ORGANISATION_SLUG_TAKEN_CITEXT_SQL)).toBe(citextSql.ORGANISATION_SLUG_TAKEN_BUG016_SQL);
  });

  it('the detector is not vacuous: it flags a bare compare and ignores the OPERATOR form and comment lines', () => {
    expect(bareCompares('  WHERE slug = p_slug AND x')).toEqual(['slug = p_slug']);
    expect(bareCompares('  WHERE w.subdomain = p_subdomain')).toEqual(['subdomain = p_subdomain']);
    expect(bareCompares('  WHERE email = p_email')).toEqual(['email = p_email']);
    expect(bareCompares('  WHERE slug OPERATOR(public.=) p_slug')).toEqual([]);
    expect(bareCompares(' * a bare `slug = p_slug` resolved')).toEqual([]);
  });

  it('no SQL text in the frozen module interpolates anything', () => {
    const values = Object.values(citextSql);
    expect(values).toHaveLength(8);
    for (const value of values) {
      expect(typeof value).toBe('string');
      expect(value).not.toMatch(/\$\{|`|\\/);
    }
  });
});

describe('HostLabelCitextCompare1786724560000 refusals (fake runner, no database)', () => {
  const SIG = 'rab_secure_owner|definer=true|search_path=pg_catalog, core, pg_temp|crewflow:EXECUTE,crewflow_app:EXECUTE,rab_secure_owner:EXECUTE';

  /** Answers the migration's reads in order; records every statement. `signatures` is consumed one per signature read. */
  const fakeRunner = (opts: { hasBug016?: boolean | null; signatures?: Array<string | null> }) => {
    const statements: string[] = [];
    const signatures = [...(opts.signatures ?? [SIG, SIG, SIG, SIG])];
    return {
      statements,
      runner: {
        isTransactionActive: true,
        query: async (sql: string) => {
          statements.push(sql);
          if (sql === citextSql.ORGANISATION_SLUG_TAKEN_HAS_BUG016_SQL) return opts.hasBug016 === null ? [] : [{ has_bug016: opts.hasBug016 ?? true }];
          if (sql === citextSql.WORKSPACE_SUBDOMAIN_TAKEN_SIGNATURE_SQL || sql === citextSql.ORGANISATION_SLUG_TAKEN_CITEXT_SIGNATURE_SQL) {
            const next = signatures.shift();
            return next === null || next === undefined ? [] : [{ sig: next }];
          }
          return [];
        },
      },
    };
  };
  const ddl = (statements: string[]) => statements.filter((s) => s.startsWith('CREATE OR REPLACE FUNCTION'));

  it('up(): authority, order guard, then per function signature / definition / signature, 4a before 4b', async () => {
    const { runner, statements } = fakeRunner({});
    await new HostLabelCitextCompare1786724560000().up(runner as never);
    expect(statements).toEqual([
      citextSql.HOST_LABEL_CITEXT_COMPARE_AUTHORITY_SQL,
      citextSql.ORGANISATION_SLUG_TAKEN_HAS_BUG016_SQL,
      citextSql.WORKSPACE_SUBDOMAIN_TAKEN_SIGNATURE_SQL,
      citextSql.WORKSPACE_SUBDOMAIN_TAKEN_CITEXT_SQL,
      citextSql.WORKSPACE_SUBDOMAIN_TAKEN_SIGNATURE_SQL,
      citextSql.ORGANISATION_SLUG_TAKEN_CITEXT_SIGNATURE_SQL,
      citextSql.ORGANISATION_SLUG_TAKEN_CITEXT_SQL,
      citextSql.ORGANISATION_SLUG_TAKEN_CITEXT_SIGNATURE_SQL,
    ]);
  });

  it('down(): the same checks, then 3a and 3b', async () => {
    const { runner, statements } = fakeRunner({});
    await new HostLabelCitextCompare1786724560000().down(runner as never);
    expect(ddl(statements)).toEqual([citextSql.WORKSPACE_SUBDOMAIN_TAKEN_BEFORE_SQL, citextSql.ORGANISATION_SLUG_TAKEN_BUG016_SQL]);
    expect(statements[0]).toBe(citextSql.HOST_LABEL_CITEXT_COMPARE_AUTHORITY_SQL);
  });

  it.each([false, null])('refuses before any DDL when the order guard reads %p (#550 has not run)', async (hasBug016) => {
    const { runner, statements } = fakeRunner({ hasBug016 });
    await expect(new HostLabelCitextCompare1786724560000().up(runner as never)).rejects.toThrow(/not BUG-016's/);
    expect(ddl(statements)).toEqual([]);
  });

  it('refuses before any DDL when a function does not exist', async () => {
    const { runner, statements } = fakeRunner({ signatures: [null] });
    await expect(new HostLabelCitextCompare1786724560000().up(runner as never)).rejects.toThrow(/workspace_subdomain_taken\(citext, uuid\) does not exist/);
    expect(ddl(statements)).toEqual([]);
  });

  it.each([
    ['up', 'the ACL', `${SIG.replace(',crewflow_app:EXECUTE', '')}`, 0],
    ['up', 'the owner', SIG.replace('rab_secure_owner|', 'crewflow|'), 0],
    ['up', 'the ACL, on the second function', SIG.replace('crewflow:EXECUTE,', 'PUBLIC:EXECUTE,crewflow:EXECUTE,'), 2],
    ['down', 'the ACL, on the second function', SIG.replace('crewflow:EXECUTE,', 'PUBLIC:EXECUTE,crewflow:EXECUTE,'), 2],
  ] as const)('%s() refuses (so the transaction rolls back) when %s differs after the CREATE OR REPLACE', async (direction, _what, changed, at) => {
    const signatures = [SIG, SIG, SIG, SIG];
    signatures[at + 1] = changed;
    const { runner } = fakeRunner({ signatures });
    await expect(new HostLabelCitextCompare1786724560000()[direction](runner as never)).rejects.toThrow(/signature changed \(owner \/ DEFINER \/ search_path \/ ACL\); refusing/);
  });
});
