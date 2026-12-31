'use strict';
/**
 * Tests for tools/check-workspace-table-qualified.cjs (Part C2-0 ratchet) and for the C2-0 exemption in
 * tools/check-sql-injection.cjs. Node built-ins plus the repo's own `typescript` (the scanner parses with it).
 *   node --test tools/check-workspace-table-qualified.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const check = require('./check-workspace-table-qualified.cjs');
const sqlLint = require('./check-sql-injection.cjs');

const TABLES = check.loadTables();
const ENTITIES = new Set(['Shift', 'Venue', 'StaffProfile']);
const FILE = 'packages/rab-server/src/modules/x/services/x.service.ts';
const rules = (src, file = FILE) => check.scanSource(file, src, TABLES, ENTITIES).map((s) => s.rule);

test('the table list is the 23 WORKSPACE_TABLES', () => {
  assert.equal(TABLES.length, 23);
  for (const t of ['shift', 'shift_assignment', 'staff_profile', 'payslip_document', 'venue_manager_staff']) assert.ok(TABLES.includes(t), t);
});

test('flags an unqualified business-table reference in a string, a template, a + chain and a join()', () => {
  assert.deepEqual(rules("m.query('SELECT id FROM shift WHERE id = $1', [id]);"), ['unqualified']);
  assert.deepEqual(rules('m.query(`SELECT 1 FROM shift_assignment sa JOIN venue v ON v.id = sa.venue_id`);'), ['unqualified', 'unqualified']);
  assert.deepEqual(rules("const sql = 'SELECT id ' + 'FROM staff_profile WHERE ' + cond;"), ['unqualified']);
  assert.deepEqual(rules("const sql = ['UPDATE job_offer', 'SET status = $1'].join(' ');"), ['unqualified']);
  assert.deepEqual(rules('m.query(`INSERT INTO "payroll_record" (id) VALUES ($1)`);'), ['unqualified']);
});

// The real primitive import, as module code (server relative path) and Worker code ('@rab/server/…') write it.
const IMPORT = "import { businessTables } from '../../../engine/core-modules/tenant/business-tables';\n";
const WORKER_IMPORT = "import { businessTables } from '@rab/server/engine/core-modules/tenant/business-tables';\n";
const WORKER_FILE = 'packages/rab-worker/src/queues/rab-shifts/x.job.ts';

test('accepts ${X.<table>} only when X is `const X = businessTables(…)` in an enclosing scope and not quoted (review #1)', () => {
  assert.deepEqual(rules(IMPORT + 'const t = businessTables(m); m.query(`SELECT 1 FROM ${t.shift} s JOIN ${t.venue} v ON v.id = s.venue_id`);'), []);
  assert.deepEqual(rules(IMPORT + 'async function f(m) { const tables = businessTables(m); return run(async () => m.query(`UPDATE ${tables.shift_assignment} SET status = $1`)); }'), []);
  assert.deepEqual(rules(IMPORT + "const t = businessTables(m); const sql = 'SELECT 1 FROM ' + t.venue + ' WHERE id = $1';"), []);
  assert.deepEqual(rules(WORKER_IMPORT + 'const t = businessTables(m); m.query(`SELECT 1 FROM ${t.attendance}`);', WORKER_FILE), []);
  assert.deepEqual(
    rules("import { businessTables } from './business-tables';\nconst t = businessTables(m); m.query(`SELECT 1 FROM ${t.venue}`);", 'packages/rab-server/src/engine/core-modules/tenant/x.ts'),
    [],
  );
  // The name alone is not enough:
  assert.deepEqual(rules(IMPORT + 'const t = body; m.query(`SELECT 1 FROM ${t.venue}`);'), ['other-qualified']);
  assert.deepEqual(rules(IMPORT + 'm.query(`UPDATE ${tables.shift_assignment} SET status = $1`);'), ['other-qualified']);
  assert.deepEqual(rules(IMPORT + 'let t = businessTables(m); m.query(`SELECT 1 FROM ${t.venue}`);'), ['other-qualified']);
  assert.deepEqual(rules(IMPORT + 'const t = businessTables(m); function g(t) { return m.query(`SELECT 1 FROM ${t.venue}`); }'), ['other-qualified']);
  assert.deepEqual(rules(IMPORT + 'const { venue } = businessTables(m); const t = { venue }; m.query(`SELECT 1 FROM ${t.venue}`);'), ['other-qualified']);
  assert.deepEqual(rules(IMPORT + "const t = body; const sql = 'SELECT 1 FROM ' + t.venue;"), ['other-qualified']);
  // Quoted, even when it is the primitive:
  assert.deepEqual(rules(IMPORT + "const t = businessTables(m); m.query(`SELECT 1 FROM shift_log WHERE name = '${t.venue}'`);"), ['other-qualified']);
  assert.deepEqual(rules(IMPORT + 'const t = businessTables(m); m.query(`SELECT 1 FROM "${t.venue}"`);'), ['other-qualified']);
});

test('re-review MEDIUM: the businessTables CALLEE must be the real non-aliased import; a hoisted var voids the const', () => {
  const q = 'const t = businessTables(req.body); m.query(`SELECT 1 FROM ${t.shift}`);';
  // Re-check Low: only THE primitive module path counts, not any path ending in tenant/business-tables.
  assert.deepEqual(rules("import { businessTables } from './evil/tenant/business-tables';\n" + q), ['other-qualified']);
  assert.deepEqual(rules("import { businessTables } from 'evil-pkg/tenant/business-tables';\n" + q), ['other-qualified']);
  assert.deepEqual(rules("import { businessTables } from '../../tenant/business-tables';\n" + q, WORKER_FILE), ['other-qualified']); // a worker-side tenant/ dir
  assert.deepEqual(rules("import { businessTables } from '@rab/server/engine/core-modules/tenant/business-tables.evil';\n" + q, WORKER_FILE), ['other-qualified']);
  assert.deepEqual(rules("import { businessTables } from '../../../engine/core-modules/tenant/../tenant/business-tables';\n" + q), []); // resolves to it
  assert.deepEqual(rules("import { businessTables } from '../tenant/business-tables';\n" + q, 'packages/rab-server/src/engine/core-modules/user-deletion/x.ts'), []);
  assert.deepEqual(check.secondPrimitiveModules([
    'packages/rab-server/src/engine/core-modules/tenant/business-tables.ts',
    'packages/rab-server/src/modules/foo/tenant/business-tables.ts',
    'packages/rab-worker/src/tenant/business-tables.ts',
  ]).map((s) => [s.file, s.rule]), [
    ['packages/rab-server/src/modules/foo/tenant/business-tables.ts', 'business-schema-bind'],
    ['packages/rab-worker/src/tenant/business-tables.ts', 'business-schema-bind'],
  ]);
  assert.deepEqual(rules('const businessTables = (x) => x; ' + q), ['other-qualified']); // local fake callee
  assert.deepEqual(rules("import { evil as businessTables } from '../../../engine/core-modules/tenant/business-tables';\n" + q), ['other-qualified']); // aliased import
  assert.deepEqual(rules("import { businessTables } from './somewhere-else';\n" + q), ['other-qualified']); // wrong module
  assert.deepEqual(rules("import { businessTables } from './business-tables';\n" + q), ['other-qualified']); // ./business-tables outside tenant/
  assert.deepEqual(rules(q), ['other-qualified']); // missing import
  assert.deepEqual(rules(IMPORT + 'function f(businessTables) { ' + q + ' }'), ['other-qualified']); // parameter shadows the import
  assert.deepEqual(rules("import type { businessTables } from '../../../engine/core-modules/tenant/business-tables';\n" + q), ['other-qualified']); // type-only
  assert.deepEqual(rules(IMPORT + 'function f(m) { const t = businessTables(m); if (x) { var t = body; } return m.query(`SELECT 1 FROM ${t.shift}`); }'), ['other-qualified']); // var hoist
  assert.deepEqual(rules(IMPORT + 'function f(m) { const t = businessTables(m); return m.query(`SELECT 1 FROM ${t.shift}`); } function g() { var t = 1; }'), []); // var in another function
});

test('the binder-only functions are flagged outside the binders (review #3)', () => {
  const mod = 'packages/rab-server/src/modules/venue/services/venue.service.ts';
  assert.deepEqual(rules("import { bindBusinessSchema, businessTables } from '../../../engine/core-modules/tenant/business-tables';", mod), ['business-schema-bind']);
  assert.deepEqual(rules("import { snapshotBusinessSchema as s } from '../tenant/business-tables'; restoreBusinessSchema(m, x);", mod), ['business-schema-bind', 'business-schema-bind']);
  assert.deepEqual(rules("import * as bt from '../tenant/business-tables';", mod), ['business-schema-bind']);
  assert.deepEqual(rules("import { businessTables, boundBusinessSchema, peekBusinessSchema } from '../tenant/business-tables';", mod), []);
  // Re-review LOW: re-export, require() and import() cannot hide the name.
  assert.deepEqual(rules("export { bindBusinessSchema as attach } from '../tenant/business-tables';", mod), ['business-schema-bind']);
  assert.deepEqual(rules("const { bindBusinessSchema: b } = require('../tenant/business-tables');", mod), ['business-schema-bind']);
  assert.deepEqual(rules("const bt = await import('../tenant/business-tables'); bt['bindBusinessSchema'](m, 'core', null);", mod), ['business-schema-bind']);
  const binder = 'packages/rab-server/src/engine/core-modules/tenant/tenant-context.service.ts';
  assert.ok(check.BUSINESS_SCHEMA_BINDERS.includes(binder));
  assert.deepEqual(rules("import { bindBusinessSchema } from './business-tables'; bindBusinessSchema(m, 'core', null);", binder), []);
});

test('excludes are matched on the repo-relative path, not the absolute one (review #7)', () => {
  assert.equal(check.isExcluded('packages/rab-server/src/modules/x/x.service.spec.ts'), true);
  assert.equal(check.isExcluded('packages/rab-server/src/__tests__/integration/a.ts'), true);
  assert.equal(check.isExcluded('packages/rab-server/src/database/typeorm/workspace-schema/provision-workspace-schema.ts'), true);
  assert.equal(check.isExcluded('packages/rab-server/src/modules/x/services/x.service.ts'), false);
});

test('compareToBase: the committed baseline may only shrink against the base branch (review #2)', () => {
  const base = { 'a.ts': { unqualified: 2 }, 'b.ts': { 'core-qualified': 1 } };
  assert.deepEqual(check.compareToBase(base, base).grown, []);
  assert.deepEqual(check.compareToBase(base, { 'a.ts': { unqualified: 1 } }).grown, []); // a decrease and a removed entry pass
  const plusOne = check.compareToBase(base, { 'a.ts': { unqualified: 3 }, 'b.ts': { 'core-qualified': 1 } }).grown;
  assert.deepEqual(plusOne.map((g) => `${g.file}:${g.rule}:${g.base}->${g.head}`), ['a.ts:unqualified:2->3']);
  const newFile = check.compareToBase(base, { ...base, 'c.ts': { unqualified: 1 } }).grown;
  assert.deepEqual(newFile.map((g) => [g.file, g.newKey]), [['c.ts', true]]);
  const newRule = check.compareToBase(base, { ...base, 'a.ts': { unqualified: 2, 'other-qualified': 1 } }).grown;
  assert.deepEqual(newRule.map((g) => [g.file, g.rule, g.newKey]), [['a.ts', 'other-qualified', true]]);
  assert.throws(() => check.readBaselineAt('--output=x'), /not a plain git ref/);
});

test('flags core.<table>, any other qualifier, a QueryBuilder string table and a non-binder search_path switch', () => {
  assert.deepEqual(rules("m.query('SELECT 1 FROM core.shift');"), ['core-qualified']);
  assert.deepEqual(rules('m.query(`SELECT 1 FROM "core"."venue"`);'), ['core-qualified']);
  assert.deepEqual(rules('m.query(`SELECT 1 FROM ${schema}.shift`);'), ['other-qualified']);
  assert.deepEqual(rules('m.query(`SELECT 1 FROM "${schema}"."attendance"`);'), ['other-qualified']);
  assert.deepEqual(rules("m.query('SELECT 1 FROM public.job_role');"), ['other-qualified']);
  assert.deepEqual(rules("qb.select('x').from('shift', 's');"), ['qb-string-table']);
  assert.deepEqual(rules("qb.leftJoin('core.venue', 'v', 'v.id = s.venue_id');"), ['qb-string-table']);
  assert.deepEqual(rules("m.query(`SELECT set_config('search_path', $1, true)`, [s]);"), ['search-path-switch']);
  assert.deepEqual(rules("m.query('SET LOCAL search_path TO core');"), ['search-path-switch']);
  // Re-review LOW: the parameterised form (the setting name is not a literal), and 'search_path' as a query parameter.
  assert.deepEqual(rules("m.query('SELECT set_config($1, $2, true)', [name, s]);"), ['search-path-switch']);
  assert.deepEqual(rules("m.query('SELECT 1', ['search_path', s]);"), ['search-path-switch']);
  assert.deepEqual(rules("m.query('SELECT set_config($1,$2,true)', ['search_path', s]);"), ['search-path-switch', 'search-path-switch']);
  assert.deepEqual(rules("m.query(`SELECT set_config('rab.team_shift_id', $1, true)`, [id]);"), []); // a literal, non-search_path name
  // Re-check Low: spelling variants and comments.
  assert.deepEqual(rules(`m.query(\`SELECT "set_config"('search_path', $1, true)\`, [s]);`), ['search-path-switch']);
  assert.deepEqual(rules("m.query(`SELECT pg_catalog.set_config ( 'search_path', $1, true)`, [s]);"), ['search-path-switch']);
  assert.deepEqual(rules(`m.query(\`SELECT set_config('"search_path"', $1, true)\`, [s]);`), ['search-path-switch']);
  assert.deepEqual(rules("m.query(`SELECT set_config(/* hidden */ 'search_path', $1, true)`, [s]);"), ['search-path-switch']);
  assert.deepEqual(rules("m.query(`SELECT 1;\n-- note\nSET \"search_path\" TO core`);"), ['search-path-switch']);
  assert.deepEqual(rules("m.query('RESET search_path');"), ['search-path-switch']);
  assert.deepEqual(rules("m.query('RESET ALL');"), ['search-path-switch']);
  assert.deepEqual(rules("m.query('DISCARD ALL');"), ['search-path-switch']);
  assert.deepEqual(rules("m.query(`SELECT 1 -- set_config('search_path', 'x', true)\n`);"), []); // only inside a SQL comment
  assert.deepEqual(rules("m.query('RESET ROLE');"), []);
  // Part D: versioned workspace upgrade commands name the schema themselves (other-qualified only, version dirs only);
  // the fingerprint measurement script may pin search_path.
  const cmd = 'packages/rab-server/src/engine/core-modules/upgrade/upgrade-commands/0-6/staff-profile-member-select.ts';
  const ddl = 'export const sql = (schemaName) => `CREATE POLICY p ON ${schemaName}.staff_profile FOR SELECT USING (true)`;';
  assert.deepEqual(rules(ddl, cmd), []);
  assert.deepEqual(rules("m.query('SELECT 1 FROM shift');", cmd), ['unqualified']); // other rules still apply there
  assert.deepEqual(rules(ddl, 'packages/rab-server/src/engine/core-modules/upgrade/upgrade-commands/registry.ts'), ['other-qualified']);
  assert.deepEqual(rules(ddl), ['other-qualified']); // module code
  assert.deepEqual(rules("c.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);", 'packages/rab-server/src/database/typeorm/scripts/generate-workspace-fingerprints.ts'), []);
  const c3 = 'packages/rab-server/src/engine/core-modules/upgrade/upgrade-commands/0-7/hws-cutover.ts';
  assert.deepEqual(rules("q(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);", c3), []);
  assert.deepEqual(rules("q(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);", 'packages/rab-server/src/engine/core-modules/upgrade/upgrade-commands/0-7/other.ts'), ['search-path-switch']);
  assert.deepEqual(rules("q('SELECT 1 FROM core.shift');", c3), ['core-qualified']); // only the search_path pin is waived
  // #253: the semantic posture read pins its own read-only transaction and restores a caller's value.
  const posture = 'packages/rab-server/src/database/posture-drift/semantic-posture.ts';
  assert.deepEqual(rules("q(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, public, pg_temp', true)`);", posture), []);
  assert.deepEqual(rules("q('SELECT 1 FROM core.shift');", posture), ['core-qualified']); // only the search_path pin is waived
});

test('§84 C5: REVIEWED_CORE_QUALIFIED admits exactly its (file, core.<table>, count) entries, for core-qualified only', () => {
  const drop = 'packages/rab-server/src/database/typeorm/core/drop-core-workspace-copies-sql.ts';
  const disp = 'packages/rab-server/src/database/typeorm/core/worker-dispatch-pointer-sql.ts';
  // Exactly the four owner-approved entries (2026-12-17), each with a written reason; a fifth is a reviewed change.
  assert.deepEqual(
    check.REVIEWED_CORE_QUALIFIED.map((e) => `${e.file}|${e.ref}|${e.count}`).sort(),
    [`${drop}|core.attendance_break|1`, `${drop}|core.attendance_sync_receipt|1`, `${drop}|core.user_note|1`, `${disp}|core.payroll_record|1`].sort(),
  );
  for (const e of check.REVIEWED_CORE_QUALIFIED) assert.ok(typeof e.reason === 'string' && e.reason.length >= 40, `${e.ref}: a written reason`);
  assert.ok(Object.isFrozen(check.REVIEWED_CORE_QUALIFIED) && check.REVIEWED_CORE_QUALIFIED.every((e) => Object.isFrozen(e)));
  assert.deepEqual(rules("q('SELECT count(*) FROM core.user_note UNION ALL SELECT count(*) FROM core.attendance_break UNION ALL SELECT count(*) FROM core.attendance_sync_receipt');", drop), []);
  // One more occurrence, another table, the quoted form or another file is still a new site.
  assert.deepEqual(rules("q('SELECT 1 FROM core.user_note'); q('SELECT 1 FROM core.user_note');", drop), ['core-qualified']);
  assert.deepEqual(rules("q('SELECT 1 FROM core.shift');", drop), ['core-qualified']);
  assert.deepEqual(rules('q(`SELECT 1 FROM "core".user_note`);', drop), ['core-qualified']);
  assert.deepEqual(rules("q(`SELECT to_regclass('core.payroll_record') IS NOT NULL AS present`);", disp), []);
  assert.deepEqual(rules("q('SELECT 1 FROM core.payroll_record'); q('SELECT 1 FROM core.payroll_record');", disp), ['core-qualified']);
  assert.deepEqual(rules("q('SELECT 1 FROM core.user_note');", disp), ['core-qualified']);
  assert.deepEqual(rules("q('SELECT 1 FROM core.user_note');"), ['core-qualified']);
  // Every other rule still applies in the reviewed files.
  assert.deepEqual(rules('q(`SELECT 1 FROM ${schema}.shift`);', drop), ['other-qualified']);
  assert.deepEqual(rules("q('SELECT 1 FROM shift');", drop), ['unqualified']);
  assert.deepEqual(rules("q('SELECT 1 FROM core.payroll_record');", drop), ['core-qualified']); // the dispatch entry is not the drop file's
  assert.deepEqual(rules("q('SELECT 1 FROM core.venue');", disp), ['core-qualified']);
  assert.deepEqual(rules("q('SELECT 1 FROM core.user_note');", 'packages/rab-server/src/database/typeorm/core/other-sql.ts'), ['core-qualified']);
});

test('recruit §8 S8-1: flags an extension type or function written without a schema, in every file, binders included', () => {
  assert.deepEqual(rules('m.query(`SELECT u.id FROM core.auth_find_users_by_email($1::citext) u`, [e]);'), ['unqualified-extension']);
  assert.deepEqual(rules('m.query(`SELECT 1 FROM core.f($1 :: "citext")`, [e]);'), ['unqualified-extension']);
  assert.deepEqual(rules("m.query('SELECT CAST($1 AS citext) AS e');"), ['unqualified-extension']);
  assert.deepEqual(rules("m.query('SELECT $1::citext[] AS e');"), ['unqualified-extension']);
  assert.deepEqual(rules("m.query('SELECT unaccent($1) AS n');"), ['unqualified-extension']);
  assert.deepEqual(rules("m.query('SELECT similarity(a, b) FROM core.organisation');"), ['unqualified-extension']);
  assert.deepEqual(rules("m.query('SELECT encode(digest($1, \\'sha256\\'), \\'hex\\')');"), ['unqualified-extension']);
  const binder = 'packages/rab-server/src/engine/core-modules/tenant/tenant-context.service.ts';
  assert.deepEqual(rules('m.query(`SELECT $1::citext`, [e]);', binder), ['unqualified-extension']);
  // Qualified forms, look-alike names, comments and non-SQL strings pass.
  assert.deepEqual(rules('m.query(`SELECT u.id FROM core.auth_find_users_by_email($1::public.citext) u`, [e]);'), []);
  assert.deepEqual(rules("m.query('SELECT CAST($1 AS public.citext), public.unaccent($2), public.similarity(a, b)');"), []);
  assert.deepEqual(rules("m.query('SELECT core.immutable_unaccent(lower($1)) AS n, x.citext_col FROM core.organisation x');"), []);
  assert.deepEqual(rules("m.query(`SELECT 1 -- $1::citext, unaccent(x)\n`);"), []);
  assert.deepEqual(rules("const msg = 'run unaccent(x) on the ::citext value';"), []); // not SQL (no upper-case keyword)
  assert.deepEqual(rules("const h = createHash('sha256').update(hmac(salted, 'Client Key')).digest();"), []); // TypeScript, not SQL text
});

test('recruit §8 S8-1, review L-1 of #546: citext values compared with a bare operator (the only silent case)', () => {
  const flagged = [
    "m.query('SELECT u.id FROM core.\"user\" u WHERE u.email = $1::public.citext');",
    "m.query('SELECT u.id FROM core.\"user\" u WHERE u.email LIKE $1::public.citext');",
    "m.query('SELECT u.id FROM core.\"user\" u WHERE u.email NOT ILIKE $1::public.citext');",
    "m.query('SELECT u.id FROM core.\"user\" u WHERE u.email <> $1::public.citext');",
    "m.query('SELECT u.id FROM core.\"user\" u WHERE $1::public.citext = u.email');",
    "m.query('SELECT u.id FROM core.\"user\" u WHERE u.email = CAST($1 AS public.citext)');",
    "m.query(`SELECT o.id FROM core.organisation o WHERE o.slug = 'acme'::public.citext`);",
    "m.query(`SELECT o.id FROM core.organisation o WHERE o.slug = ${slug}::public.citext`);",
  ];
  for (const src of flagged) assert.deepEqual([src, rules(src)], [src, ['unqualified-extension']]);
  // The qualified operator, a cast used as a function argument, and comparisons that are not next to a citext cast pass.
  assert.deepEqual(rules("m.query('SELECT u.id FROM core.\"user\" u WHERE u.email OPERATOR(public.=) $1::public.citext')"), []);
  assert.deepEqual(rules("m.query('SELECT u.id FROM core.\"user\" u WHERE u.email OPERATOR(public.~~) $1::public.citext')"), []);
  assert.deepEqual(rules('m.query(`SELECT u.id, u.status FROM core.auth_find_users_by_email($1::public.citext) u`, [e]);'), []);
  assert.deepEqual(rules("m.query('SELECT u.id FROM core.\"user\" u WHERE u.id = $1::uuid AND u.n >= 2')"), []);
});

test('recruit §8 S8-1, review L-1 of #546: the whole pgcrypto family, lower-case SQL, `--` in a literal, QueryBuilder fragments', () => {
  for (const fn of ['encrypt', 'decrypt', 'encrypt_iv', 'decrypt_iv', 'pgp_sym_encrypt_bytea', 'pgp_sym_decrypt_bytea', 'pgp_pub_encrypt_bytea', 'pgp_pub_decrypt_bytea', 'pgp_key_id', 'pgp_armor_headers']) {
    const src = `m.query('SELECT ${fn}($1, $2) AS x');`;
    assert.deepEqual([fn, rules(src)], [fn, ['unqualified-extension']]);
    assert.deepEqual([fn, rules(`m.query('SELECT public.${fn}($1, $2) AS x');`)], [fn, []]);
  }
  // gen_random_uuid is core since PostgreSQL 13 (pg_catalog); pgp_sym_encrypt is not double-counted as encrypt.
  assert.deepEqual(rules("m.query('SELECT gen_random_uuid() AS id');"), []);
  assert.deepEqual(check.scanSource(FILE, "m.query('SELECT pgp_sym_encrypt($1, $2) AS x');", TABLES, ENTITIES).map((x) => x.detail), [
    'pgp_sym_encrypt( without a schema: write public.pgp_sym_encrypt(',
  ]);
  // Lower-case SQL.
  assert.deepEqual(rules("m.query('select $1::citext as e');"), ['unqualified-extension']);
  assert.deepEqual(rules("m.query('select u.id from core.organisation u where unaccent(u.name) = $1');"), ['unqualified-extension']);
  // `--` inside a string literal or a quoted identifier is not a comment; a real comment still is.
  assert.deepEqual(rules("m.query(\"SELECT '--', $1::citext\");"), ['unqualified-extension']);
  assert.deepEqual(rules("m.query(`SELECT 'it''s -- not a comment', unaccent($1)`);"), ['unqualified-extension']);
  assert.deepEqual(rules("m.query('SELECT \"a--b\".x, $1::citext FROM core.organisation \"a--b\"');"), ['unqualified-extension']);
  assert.deepEqual(rules("m.query(`SELECT 1 -- $1::citext, unaccent(x)\n`);"), []);
  // QueryBuilder fragments with no SQL keyword of their own.
  assert.deepEqual(rules("qb.where('u.email = :e::citext', { e });"), ['unqualified-extension']);
  assert.deepEqual(rules("qb.andWhere('x = CAST(:e AS citext)', { e });"), ['unqualified-extension']);
  assert.deepEqual(rules("qb.orWhere('unaccent(u.name) = :n', { n });"), ['unqualified-extension']);
  assert.deepEqual(rules("qb.where('u.email = :e::public.citext', { e });"), ['unqualified-extension']); // bare = next to a citext cast
  assert.deepEqual(rules("qb.where('u.email OPERATOR(public.=) :e::public.citext', { e });"), []);
  assert.deepEqual(rules("qb.addSelect('public.unaccent(u.name)', 'n');"), []);
  // Prose and non-fragment strings stay out.
  assert.deepEqual(rules("const msg = 'run unaccent(x) on the ::citext value';"), []);
  assert.deepEqual(rules("logger.warn('decrypt(x) failed');"), []);
});

test('review M-1 of #546: workspace-table-qualified is a required part of the "ci-security gate" check', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const yaml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci-security.yaml'), 'utf8');
  const job = (name) => {
    const m = new RegExp(`^ {2}${name}:\\n([\\s\\S]*?)(?=^ {2}\\S|(?![\\s\\S]))`, 'm').exec(yaml);
    assert.ok(m, `job ${name}`);
    return m[1];
  };
  const gate = job('ci-security-gate');
  assert.match(gate, /^ {4}name: ci-security gate$/m);
  assert.match(gate, /^ {4}if: always\(\)$/m);
  const needs = /^ {4}needs: \[([^\]]*)\]$/m.exec(gate);
  assert.ok(needs, 'a one-line needs list');
  assert.ok(needs[1].split(',').map((x) => x.trim()).includes('workspace-table-qualified'));
  // The job can only be skipped by a failed dependency or a job-level condition: it has neither.
  const own = job('workspace-table-qualified');
  assert.doesNotMatch(own, /^ {4}(?:if|needs):/m);
  assert.match(own, /run: node --test tools\/check-workspace-table-qualified\.test\.cjs/);
  assert.match(own, /run: node tools\/check-workspace-table-qualified\.cjs\n/);
  // The gate's own script: every result other than success (failure, cancelled, skipped) fails it.
  const script = /python3 - <<'EOF'\n([\s\S]*?)\n\s*EOF\n/.exec(gate);
  assert.ok(script, 'the gate script');
  const body = script[1].replace(/^ {10}/gm, '');
  const python = ['python3', 'python'].find((bin) => spawnSync(bin, ['-c', 'import sys; sys.exit(0 if sys.version_info[0] == 3 else 1)']).status === 0);
  assert.ok(python, 'python 3 is on PATH (ubuntu-latest has python3)');
  // The gate reads SKIPPABLE (CI speed Step 2, #594) and refuses to run without it; take it from the workflow itself.
  const skippable = /^ {10}SKIPPABLE: (.+)$/m.exec(gate);
  assert.ok(skippable, 'the gate step sets SKIPPABLE');
  const results = (wtq) => JSON.stringify(Object.fromEntries(needs[1].split(',').map((x) => x.trim()).map((k) => [k, { result: k === 'workspace-table-qualified' ? wtq : 'success' }])));
  const runGate = (wtq) => spawnSync(python, ['-c', body], { env: { ...process.env, RESULTS: results(wtq), SKIPPABLE: skippable[1], EVENT: 'push' }, encoding: 'utf8' });
  assert.equal(runGate('success').status, 0, runGate('success').stdout + runGate('success').stderr);
  for (const bad of ['failure', 'skipped', 'cancelled']) {
    const r = runGate(bad);
    assert.equal(r.status, 1, `${bad}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /required jobs did not succeed: \{'workspace-table-qualified': '/);
  }
});

test('the listed pins may switch search_path; DDL that pins a function\'s own search_path is not a switch', () => {
  const binder = 'packages/rab-server/src/engine/core-modules/upgrade/workspace-command-runner.ts';
  assert.ok(check.SEARCH_PATH_BINDERS.includes(binder));
  assert.deepEqual(rules("m.query(`SELECT set_config('search_path', $1, true)`, [s]);", binder), []);
  assert.deepEqual(rules("const ddl = `CREATE FUNCTION core.f() RETURNS int LANGUAGE sql\n  SET search_path = pg_catalog, pg_temp\n  AS 'SELECT 1'`;"), []);
});

test('recruit §8 S8-4: no business binder may set search_path any more', () => {
  for (const rel of [
    'packages/rab-server/src/engine/core-modules/tenant/tenant-context.service.ts',
    'packages/rab-server/src/engine/core-modules/tenant/workspace-execution-context.ts',
    'packages/rab-server/src/engine/core-modules/user-deletion/user-deletion.service.ts',
    'packages/rab-server/src/command/seed-ai-demo.command.ts',
    'packages/rab-worker/src/queues/rab-maintenance/account-invite-cleanup.job.ts',
    'packages/rab-server/src/modules/manager/services/organisation-onboarding.service.ts',
  ]) {
    assert.ok(!check.SEARCH_PATH_BINDERS.includes(rel), rel);
    assert.ok(check.BUSINESS_SCHEMA_BINDERS.includes(rel), rel); // still a businessTables binder
    assert.deepEqual(rules("m.query(`SELECT set_config('search_path', $1, true)`, [s]);", rel), ['search-path-switch']);
  }
});

test('recruit §8 S8-4, owner (a): the two fixed-pin binders may carry exactly the pin and nothing else', () => {
  const PIN = "set_config('search_path', 'pg_catalog,pg_temp', true)";
  assert.equal(check.SEARCH_PATH_PIN_ITEM, PIN);
  assert.deepEqual([...check.FIXED_PIN_BINDERS], [
    'packages/rab-server/src/engine/core-modules/tenant/tenant-context.service.ts',
    'packages/rab-worker/src/queues/rab-maintenance/account-invite-cleanup.job.ts',
  ]);
  // The ratchet's literal is byte for byte the server constant (#587 H144 (b), §154) that the tenant binder appends.
  const fs = require('node:fs');
  const path = require('node:path');
  const server = fs.readFileSync(path.join(__dirname, '..', check.FIXED_PIN_BINDERS[0]), 'utf8');
  assert.ok(server.includes('export const SEARCH_PATH_PIN_ITEM = `' + PIN + '`;'), 'tenant-context.service.ts SEARCH_PATH_PIN_ITEM drifted');
  for (const rel of check.FIXED_PIN_BINDERS) {
    assert.ok(!check.SEARCH_PATH_BINDERS.includes(rel), rel); // not a general binder: only the pin is waived
    // Allowed: the pin as a constant, and appended to a bind (both spacing forms of the rab.* items, as §158 writes them).
    assert.deepEqual(rules('export const SEARCH_PATH_PIN_ITEM = `' + PIN + '`;', rel), []);
    assert.deepEqual(rules("m.query(`SELECT set_config('rab.organisation_id',$1,true), set_config('rab.workspace_id',$2,true), " + PIN + '`, [o, w]);', rel), []);
    assert.deepEqual(rules("m.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), " + PIN + '`, [o, w]);', rel), []);
  }
});

test('recruit §8 S8-4, owner (a), abuse cases: any other search_path value, form or file is refused', () => {
  const PIN = "set_config('search_path', 'pg_catalog,pg_temp', true)";
  const refused = [
    "set_config('search_path', 'pg_catalog,pg_temp,public', true)", // a schema added after the pin
    "set_config('search_path', 'public,pg_catalog,pg_temp', true)", // a schema before it
    "set_config('search_path', 'public', true)",
    "set_config('search_path', '', true)",
    "set_config('search_path', 'pg_catalog, pg_temp', true)", // the spacing of the other pins, not this one
    "set_config('search_path', 'pg_catalog,pg_temp', false)", // session-wide instead of transaction-local
    "set_config('search_path', $3, true)", // a bound value
    "set_config('search_path', 'pg_catalog,pg_temp' || $3, true)",
    "set_config('\"search_path\"', 'pg_catalog,pg_temp', true)", // a quoted setting name
    "pg_catalog.set_config('search_path', 'pg_catalog,pg_temp', true)", // even the qualified spelling is not the item
    "set_config($3, 'pg_catalog,pg_temp', true)", // a dynamic setting name
  ];
  for (const rel of check.FIXED_PIN_BINDERS) {
    for (const item of refused) {
      const src = "m.query(`SELECT set_config('rab.workspace_id', $1, true), " + item + '`, [w]);';
      assert.deepEqual([item, rules(src, rel)], [item, ['search-path-switch']]);
    }
    // The pin does not launder a second switch in the same statement or a SET/RESET statement.
    assert.deepEqual(rules('m.query(`SELECT ' + PIN + ", set_config('search_path', $1, true)`, [s]);", rel), ['search-path-switch']);
    assert.deepEqual(rules("m.query('SET LOCAL search_path = pg_catalog, pg_temp');", rel), ['search-path-switch']);
    assert.deepEqual(rules("m.query('RESET search_path');", rel), ['search-path-switch']);
    // 'search_path' as a bound parameter name is still refused here.
    assert.deepEqual(rules("m.query(`SELECT set_config($1, $2, true)`, ['search_path', s]);", rel), ['search-path-switch', 'search-path-switch']);
  }
  // The exact pin in any file NOT on the list (the other four business binders, a module service) is a switch.
  for (const rel of [
    'packages/rab-server/src/engine/core-modules/tenant/workspace-execution-context.ts',
    'packages/rab-server/src/engine/core-modules/user-deletion/user-deletion.service.ts',
    'packages/rab-server/src/command/seed-ai-demo.command.ts',
    'packages/rab-server/src/modules/manager/services/organisation-onboarding.service.ts',
    FILE,
  ]) {
    assert.deepEqual([rel, rules('m.query(`SELECT ' + PIN + '`);', rel)], [rel, ['search-path-switch']]);
  }
});

test('flags global entity access on a workspace entity, not on a core entity or a bound manager call', () => {
  assert.deepEqual(rules('const r = this.dataSource.getRepository(Shift);'), ['global-entity-access']);
  assert.deepEqual(rules('await this.dataSource.manager.findOne(Venue, { where: { id } });'), ['global-entity-access']);
  assert.deepEqual(rules('class S { constructor(@InjectRepository(StaffProfile) private readonly repo: Repository<StaffProfile>) {} }'), ['global-entity-access']);
  assert.deepEqual(rules('await manager.findOne(Shift, { where: { id } });'), []); // C2-1 (entity layer) covers the bound manager
  assert.deepEqual(rules('const r = this.dataSource.getRepository(User);'), []);
});

test('ignores comments, lower-case prose and look-alike names', () => {
  assert.deepEqual(rules('// SELECT * FROM shift\n/* UPDATE venue SET x */\nconst a = 1;'), []);
  assert.deepEqual(rules("const msg = 'the shift was not found';"), []);
  assert.deepEqual(rules("m.query('SELECT s.shift_id FROM core.shift_log s');"), []);
  assert.deepEqual(rules("m.query('SELECT 1 FROM shifts');"), []);
});

test('workspace entities are the @Entity classes on a workspace table without a schema option', () => {
  const files = [
    { abs: 'a.entity.ts', src: "@Entity({ name: 'shift' })\nexport class Shift {}" },
    { abs: 'b.entity.ts', src: "@Entity({ name: 'user', schema: 'core' })\nexport class User {}" },
    { abs: 'c.entity.ts', src: "@Entity({ name: 'venue', schema: 'core' })\nexport class LegacyVenue {}" },
    { abs: 'd.entity.ts', src: "@Entity('job_role')\nexport class JobRole {}" },
  ];
  assert.deepEqual([...check.workspaceEntities(files, TABLES)].sort(), ['JobRole', 'Shift']);
});

test('the ratchet: more sites than the baseline fails (new), fewer fails (stale), equal passes', () => {
  const base = { 'a.ts': { unqualified: 2 }, 'b.ts': { 'core-qualified': 1 } };
  assert.deepEqual(check.compare({ 'a.ts': { unqualified: 2 }, 'b.ts': { 'core-qualified': 1 } }, base), { grown: [], stale: [], unknownRules: [] });
  const grown = check.compare({ 'a.ts': { unqualified: 3 }, 'b.ts': { 'core-qualified': 1 } }, base);
  assert.equal(grown.grown.length, 1);
  assert.equal(grown.stale.length, 0);
  const newFile = check.compare({ ...base, 'c.ts': { unqualified: 1 } }, base);
  assert.deepEqual(newFile.grown.map((g) => g.file), ['c.ts']);
  const stale = check.compare({ 'a.ts': { unqualified: 1 } }, base);
  assert.deepEqual(stale.stale.map((s) => `${s.file}:${s.rule}:${s.current}`), ['a.ts:unqualified:1', 'b.ts:core-qualified:0']);
  const bad = check.compare({}, { 'a.ts': { 'made-up': 1 } });
  assert.equal(bad.unknownRules.length, 1);
});

test('the committed baseline matches the tree exactly (no new site, no stale entry)', () => {
  const baseline = check.readBaseline();
  assert.ok(baseline, 'tools/workspace-table-qualified.baseline.json exists');
  const { sites } = check.scan();
  const result = check.compare(check.countsOf(sites), baseline);
  assert.deepEqual(result, { grown: [], stale: [], unknownRules: [] });
});

test('C2-7: the committed baseline is empty ({}), and a non-empty baseline is reported even when its counts match', () => {
  assert.deepEqual(check.readBaseline(), {});
  assert.deepEqual(check.assertEmptyBaseline({}), []);
  assert.deepEqual(check.assertEmptyBaseline({ 'packages/rab-server/src/x.ts': { unqualified: 1 } }), ['packages/rab-server/src/x.ts']);
});

test('check-sql-injection: ${X.<table>} needs no review comment only for X = businessTables(…), unquoted (review #1)', () => {
  const imp = IMPORT.trimEnd();
  const sites = (lines, file = 'packages/rab-server/src/modules/x/services/x.service.ts') =>
    sqlLint.scanSource(file, lines.join('\n')).map((s) => (s.reviewed ? 'reviewed' : 'UNREVIEWED'));
  assert.deepEqual(sites([imp, 'const t = businessTables(m);', 'm.query(`SELECT 1 FROM ${t.venue} WHERE id = $1`);']), []);
  assert.deepEqual(sites([imp, 'function f(m) {', '  const tables = businessTables(m);', '  return m.query(`DELETE FROM ${tables.shift} WHERE id = $1`);', '}']), []);
  assert.deepEqual(sites([WORKER_IMPORT.trimEnd(), 'const t = businessTables(m);', 'm.query(`SELECT 1 FROM ${t.attendance} WHERE id = $1`);'], WORKER_FILE), []);
  assert.deepEqual(sites([imp, 'const t = body;', 'm.query(`SELECT 1 FROM ${t.venue} WHERE id = $1`);']), ['UNREVIEWED']);
  assert.deepEqual(sites([imp, 'm.query(`SELECT 1 FROM ${t.venue} WHERE id = $1`);']), ['UNREVIEWED']);
  assert.deepEqual(sites([imp, 'const t = businessTables(m);', "m.query(`SELECT 1 FROM x WHERE name = '${t.venue}'`);"]), ['UNREVIEWED']);
  assert.deepEqual(sites([imp, 'const t = businessTables(m);', 'm.query(`SELECT 1 FROM ${t.venue} WHERE x = ${other}`);']), ['UNREVIEWED']);
  assert.deepEqual(
    sites([imp, 'const t = businessTables(m);', '// sql-injection-reviewed: other is a code constant from the frozen list above', 'm.query(`SELECT 1 FROM ${t.venue} WHERE x = ${other}`);']),
    ['reviewed'],
  );
  // Re-review MEDIUM regressions: a fake/aliased/missing callee and a hoisted var are UNREVIEWED.
  const q = ['const t = businessTables(req.body);', 'm.query(`SELECT 1 FROM ${t.shift} WHERE id = $1`);'];
  assert.deepEqual(sites(['const businessTables = (x) => x;', ...q]), ['UNREVIEWED']);
  assert.deepEqual(sites(["import { evil as businessTables } from '../../../engine/core-modules/tenant/business-tables';", ...q]), ['UNREVIEWED']);
  assert.deepEqual(sites(q), ['UNREVIEWED']);
  assert.deepEqual(sites([imp, 'function f(m) {', '  const t = businessTables(m);', '  if (x) { var t = body; }', '  return m.query(`SELECT 1 FROM ${t.shift} WHERE id = $1`);', '}']), ['UNREVIEWED']);
});
