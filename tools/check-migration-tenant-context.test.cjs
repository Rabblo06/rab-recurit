'use strict';
// node --test tools/check-migration-tenant-context.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const check = require('./check-migration-tenant-context.cjs');

const ROOT = path.resolve(__dirname, '..');
const ts = check.loadTypeScript();
const rules = (src) => check.analyseMigration(ts, 'm.ts', src).map((f) => f.rule);

const migration = (body) => `import { MigrationInterface, QueryRunner } from 'typeorm';
export class M1786730000000 implements MigrationInterface {
  name = 'M1786730000000';
  public async up(queryRunner: QueryRunner): Promise<void> {
${body}
  }
  public async down(): Promise<void> {}
}
`;
const q = (sql) => `    await queryRunner.query(\`${sql}\`);`;

test('the repository typescript loads (without it the check refuses to pass)', () => {
  assert.ok(ts);
});

test('organisation-scan: a DO-block loop over core.organisation fails (the StaffDocumentPermissions1786722310000 shape)', () => {
  const sql = `DO $g$ DECLARE o record; BEGIN
      FOR o IN SELECT id FROM core.organisation ORDER BY id LOOP
        PERFORM set_config('rab.organisation_id', o.id::text, true);
        INSERT INTO core.role_permission (role_id, permission_id, organisation_id) SELECT 1, 2, o.id;
      END LOOP; END $g$;`;
  assert.deepEqual(rules(migration(q(sql))), ['organisation-scan', 'role-permission-insert']);
});

test('organisation-scan: a TypeScript loop over a SELECT from core.organisation fails, in every spelling', () => {
  assert.deepEqual(rules(migration("    const orgs = await queryRunner.query('SELECT id FROM core.organisation');")), ['organisation-scan']);
  assert.deepEqual(rules(migration(q('SELECT id FROM "core"."organisation"'))), ['organisation-scan']);
  assert.deepEqual(rules(migration(q('SELECT id FROM core . organisation o'))), ['organisation-scan']);
  assert.deepEqual(rules(migration(q('SELECT r.id FROM core.role r JOIN core.organisation o ON o.id = r.organisation_id'))), ['organisation-scan']);
  assert.deepEqual(rules(migration(q('UPDATE core.organisation SET name = name'))), ['organisation-scan']);
});

test('organisation-scan: other tables whose name starts with organisation are not core.organisation', () => {
  assert.deepEqual(rules(migration(q('SELECT 1 FROM core.organisation_setting s'))), []);
});

test('the worker_list_organisations keyset loop with a per-organisation binding passes', () => {
  const sql = `DO $b$ DECLARE o record; v_after uuid; v_n integer; BEGIN
      FOR o IN SELECT l.organisation_id FROM core.worker_list_organisations(v_after, 100) l LOOP
        PERFORM set_config('rab.organisation_id', o.organisation_id::text, true);
        SELECT count(*) INTO v_n FROM core.role r WHERE r.organisation_id = o.organisation_id;
      END LOOP; END $b$;`;
  assert.deepEqual(rules(migration(q(sql))), []);
});

test('the defective StaffDocumentPermissions1786722310000 is caught by all three rules', () => {
  const dir = path.join(ROOT, 'packages/rab-server/src/database/typeorm/core/migrations');
  const defective = '1786722310000-StaffDocumentPermissions.ts';
  const found = check.analyseMigration(ts, defective, fs.readFileSync(path.join(dir, defective), 'utf8')).map((f) => f.rule).sort();
  assert.deepEqual(found, ['organisation-scan', 'organisation-scan', 'role-permission-insert', 'unscoped-count']);
});

test('role-permission-insert: any INSERT INTO core.role_permission in a migration fails (grants to existing organisations are upgrade commands)', () => {
  assert.deepEqual(rules(migration(q('INSERT INTO core.role_permission (role_id, permission_id, organisation_id) SELECT 1, 2, 3'))), ['role-permission-insert']);
  assert.deepEqual(rules(migration(q('insert into "core"."role_permission" (role_id) values (1)'))), ['role-permission-insert']);
  // Even the "correct" worker_list_organisations loop: the rule is about WHERE the work lives, not how it enumerates.
  const loop = `DO $b$ DECLARE o record; BEGIN
      FOR o IN SELECT l.organisation_id FROM core.worker_list_organisations(NULL, 100) l LOOP
        PERFORM set_config('rab.organisation_id', o.organisation_id::text, true);
        INSERT INTO core.role_permission (role_id, permission_id, organisation_id) SELECT 1, 2, o.organisation_id;
      END LOOP; END $b$;`;
  assert.deepEqual(rules(migration(q(loop))), ['role-permission-insert']);
});

test('role-permission-insert: reads, deletes, other tables and function bodies are not inserts into core.role_permission', () => {
  assert.deepEqual(rules(migration(q('DELETE FROM core.role_permission_audit WHERE false'))), []);
  assert.deepEqual(rules(migration(q('INSERT INTO core.role_permission_history (x) VALUES (1)'))), []);
  assert.deepEqual(rules(migration(q('CREATE FUNCTION core.g() RETURNS void LANGUAGE sql AS $f$ INSERT INTO core.role_permission (role_id) VALUES (NULL) $f$'))), []);
});

test('function bodies are skipped ($tag$ and single-quoted), but a DO block in the same SQL text is still scanned', () => {
  const fn = `CREATE OR REPLACE FUNCTION core.list_orgs() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER AS $fn$
        SELECT o.id FROM core.organisation o
      $fn$`;
  assert.deepEqual(rules(migration(q(fn))), []);
  assert.deepEqual(rules(migration(q("CREATE FUNCTION core.f() RETURNS bigint LANGUAGE sql AS 'SELECT count(*) FROM core.role WHERE key = ''x'''"))), []);
  const both = `${fn};
      DO $d$ BEGIN PERFORM 1 FROM core.organisation; END $d$;`;
  assert.deepEqual(rules(migration(q(both))), ['organisation-scan']);
});

test('withoutRoutineBodies keeps the length and the newlines (line numbers still map); an unterminated body stays scanned', () => {
  const text = 'CREATE FUNCTION f() RETURNS int AS $x$\nSELECT 1\nFROM core.organisation\n$x$ LANGUAGE sql';
  const out = check.withoutRoutineBodies(text);
  assert.equal(out.length, text.length);
  assert.equal(out.split('\n').length, text.split('\n').length);
  assert.ok(!out.includes('organisation'));
  const open = 'CREATE FUNCTION f() RETURNS int AS $x$ SELECT 1 FROM core.organisation';
  assert.equal(check.withoutRoutineBodies(open), open);
});

test('unscoped-count: a post-condition count over an RLS core table with no tenant context fails', () => {
  const sql = `SELECT (SELECT count(*) FROM core.role_permission rp JOIN core.role r ON r.id = rp.role_id WHERE r.key = 'x')::int AS unexpected`;
  assert.deepEqual(rules(migration(q(sql))), ['unscoped-count']);
  assert.deepEqual(rules(migration(q('SELECT COUNT (*) AS n FROM "core"."staff_document"'))), ['unscoped-count']);
});

test('unscoped-count: counts over the core tables without RLS pass (permission, migrations, oauth_transaction_state)', () => {
  assert.deepEqual(rules(migration(q("SELECT count(*)::int AS perms FROM core.permission WHERE key LIKE 'staff_document.%'"))), []);
  assert.deepEqual(rules(migration(q('SELECT count(*) FROM core.migrations'))), []);
  assert.deepEqual(rules(migration(q('SELECT count(*) FROM core.oauth_transaction_state'))), []);
});

test('unscoped-count: the binding must come BEFORE the count and must not be the empty (clearing) value', () => {
  const bound = "DO $c$ DECLARE n int; BEGIN PERFORM set_config('rab.organisation_id', 'a0000000-0000-0000-0000-000000000000', true); SELECT count(*) INTO n FROM core.role; END $c$;";
  assert.deepEqual(rules(migration(q(bound))), []);
  const setLocal = "SET LOCAL rab.organisation_id = 'a0000000-0000-0000-0000-000000000000'; SELECT count(*) FROM core.role;";
  assert.deepEqual(rules(migration(q(setLocal))), []);
  const cleared = "DO $c$ DECLARE n int; BEGIN PERFORM set_config('rab.organisation_id', '', true); SELECT count(*) INTO n FROM core.role; END $c$;";
  assert.deepEqual(rules(migration(q(cleared))), ['unscoped-count']);
  const after = "DO $c$ DECLARE n int; BEGIN SELECT count(*) INTO n FROM core.role; PERFORM set_config('rab.organisation_id', 'a0000000-0000-0000-0000-000000000000', true); END $c$;";
  assert.deepEqual(rules(migration(q(after))), ['unscoped-count']);
});

test('a binding in a DIFFERENT query of the same migration does not count (the 0.7.0 post-condition shape)', () => {
  const body = [
    q("DO $g$ BEGIN PERFORM set_config('rab.organisation_id', 'a0000000-0000-0000-0000-000000000000', true); END $g$;"),
    q('SELECT count(*)::int AS unexpected FROM core.role_permission'),
  ].join('\n');
  assert.deepEqual(rules(migration(body)), ['unscoped-count']);
});

test('comments are never scanned', () => {
  const body = ['    // FOR o IN SELECT id FROM core.organisation', '    /* SELECT count(*) FROM core.role */', q('SELECT 1')].join('\n');
  assert.deepEqual(rules(migration(body)), []);
});

test('a reviewed comment (20+ characters of reason) exempts; a short reason does not', () => {
  const sql = "    await queryRunner.query('SELECT id FROM core.organisation');";
  const ok = `    // tenant-context-reviewed: runs as rab_secure_owner inside its own definer function call\n${sql}`;
  assert.deepEqual(rules(migration(ok)), []);
  assert.deepEqual(rules(migration(`    // tenant-context-reviewed: fine\n${sql}`)), ['organisation-scan']);
});

test('compare: a finding not in the baseline fails; exact counts pass', () => {
  const rel = 'packages/rab-server/src/database/typeorm/core/migrations/1786722310000-StaffDocumentPermissions.ts';
  const existing = new Set([rel]);
  const counts = { [rel]: { 'organisation-scan': 2, 'unscoped-count': 1 } };
  assert.deepEqual(check.compare(counts, { [rel]: { 'organisation-scan': 2, 'unscoped-count': 1 } }, existing), []);
  assert.equal(check.compare(counts, {}, existing).length, 2);
  assert.match(check.compare(counts, { [rel]: { 'organisation-scan': 2 } }, existing).join('\n'), /unscoped-count\]: 1 finding\(s\), baseline allows 0/);
});

test('compare: a stale (too high) baseline count fails both ways', () => {
  const rel = 'packages/rab-server/src/database/typeorm/core/migrations/1786722310000-StaffDocumentPermissions.ts';
  const out = check.compare({ [rel]: { 'organisation-scan': 1 } }, { [rel]: { 'organisation-scan': 2 } }, new Set([rel]));
  assert.match(out.join('\n'), /stale/);
});

test('compare: a NEW migration can never be admitted by a baseline row, even with matching counts', () => {
  const rel = `packages/rab-server/src/database/typeorm/core/migrations/${check.FROZEN_THROUGH + 1}-NewLoop.ts`;
  const out = check.compare({ [rel]: { 'organisation-scan': 1 } }, { [rel]: { 'organisation-scan': 1 } }, new Set([rel]));
  assert.match(out.join('\n'), /only for frozen migrations/);
});

test('compare: entries for missing files and unknown rules fail', () => {
  const rel = 'packages/rab-server/src/database/typeorm/core/migrations/1786600000000-Gone.ts';
  assert.match(check.compare({}, { [rel]: { 'organisation-scan': 1 } }, new Set()).join('\n'), /no such migration/);
  const real = 'packages/rab-server/src/database/typeorm/core/migrations/1786600000001-Real.ts';
  assert.match(check.compare({}, { [real]: { 'made-up': 1 } }, new Set([real])).join('\n'), /unknown rule/);
});

test('the repository tree matches its dated baseline (the CI invocation)', () => {
  const baseline = JSON.parse(fs.readFileSync(path.join(ROOT, check.BASELINE_REL), 'utf8'));
  assert.match(baseline.frozenOn, /^\d{4}-\d{2}-\d{2}$/);
  const log = console.log;
  const err = console.error;
  const errors = [];
  console.log = () => {};
  console.error = (m) => errors.push(m);
  try {
    assert.equal(check.main([]), 0, errors.join('\n'));
  } finally {
    console.log = log;
    console.error = err;
  }
});
