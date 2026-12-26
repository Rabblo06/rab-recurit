#!/usr/bin/env node
/**
 * Migration tenant-context rules (§75, owner decisions 2026-12-09). Two silent-no-op shapes keep reaching core migrations, and
 * one kind of work no longer belongs in a migration at all:
 *
 *   organisation-scan  the migration reads or updates `core.organisation` outside a function body (a DO block loop
 *                      `FOR o IN SELECT id FROM core.organisation`, or a TypeScript loop over `runner.query('SELECT id FROM
 *                      core.organisation')`). `core.organisation` is FORCE ROW LEVEL SECURITY and owned by `rab_secure_owner`
 *                      (PreAuthTablesForceOwnerOnly1786721400000): every migration identity (`crewflow_owner`, `crewflow`)
 *                      sees ZERO rows there, so the loop body never runs and the migration "succeeds" having done nothing
 *                      (StaffDocumentPermissions1786722310000 granted nothing to existing organisations this way). Per-tenant
 *                      data work belongs in an upgrade command (engine/core-modules/upgrade/upgrade-commands/); where a
 *                      migration truly must visit organisations, enumerate them through `core.worker_list_organisations(after,
 *                      limit)` (SECURITY DEFINER, keyset pages) and bind `rab.organisation_id` per organisation, as
 *                      EmailOutboxSecretBodyScrub1786719710000 does.
 *   unscoped-count     a SQL text that calls count(...) over a row-level-security core table (`FROM` / `JOIN core.<table>`)
 *                      with no tenant context bound EARLIER IN THE SAME SQL TEXT (`set_config('rab.organisation_id', <not
 *                      ''>, ...)` or `SET [LOCAL] rab.organisation_id`). Without context the policy hides every tenant row,
 *                      so a post-condition like "unexpected = 0" passes vacuously (StaffDocumentPermissions1786722310000's
 *                      post-condition did). Every core table has RLS except NO_RLS_CORE_TABLES (CLAUDE.md, check-rls-coverage):
 *                      the FORCE tables filter every migration identity, and the NOT-FORCE ones still filter `crewflow` (only
 *                      their owner `rab_secure_owner` is exempt), so all of them count as "filtered" here. Run the check
 *                      per organisation under that organisation's context instead.
 *   role-permission-insert  the migration inserts into `core.role_permission` (outside a function body). Migrations never
 *                      create organisations, so such an insert is a grant to EXISTING organisations' roles, which since the
 *                      owner decision of 2026-12-09 is an upgrade command: one declaration of
 *                      upgrade-commands/system-role-grants.ts (`systemRoleGrantCommand`), run per organisation by the upgrade
 *                      runner (skips existing grants, logs each organisation, dry run, a failure is that workspace's failed
 *                      logbook row). New organisations get their defaults from ROLE_DEFS / STAFF_ROLE_PERMISSIONS.
 *
 * Function bodies (`CREATE [OR REPLACE] FUNCTION | PROCEDURE ... AS $tag$ ... $tag$` or `AS '...'`) are skipped: they run
 * at call time under their own owner and context, and their posture is held by the semantic posture golden and review.
 *
 * Scope: core migrations (core/migrations, core/gated-migrations). Migrations up to FROZEN_THROUGH (the newest core migration on
 * origin/main when the rule landed) are frozen and never edited, so their findings are recorded, per file and rule, in
 * tools/migration-tenant-context.baseline.json (dated). The check FAILS on any finding not covered by that file, on a
 * baseline count that does not match the tree exactly (both ways), on a baseline entry for a file that does not exist, and on
 * a baseline entry for a migration newer than FROZEN_THROUGH (a new migration can never be admitted by adding a row).
 * Exemption for a reviewed reason only: `// tenant-context-reviewed: <reason of 20+ characters>` on the line where the
 * string starts or the line directly above it.
 *
 * Reads the TypeScript AST (the repository's `typescript`): only string and template literal text is scanned, so comments
 * do not count; `${...}` becomes a placeholder. LIMITS (stated): SQL assembled across several literals or functions, a
 * tenant context bound by a SEPARATE query before the count (use the reviewed comment), a table name read from data, and a
 * count whose binding is cleared again before it runs are not understood; review and the integration suites cover them.
 *
 *   node tools/check-migration-tenant-context.cjs          # exit 1 on a finding or a stale baseline
 *   node tools/check-migration-tenant-context.cjs --all    # also print the frozen (baselined) findings, line by line
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const MIGRATION_DIRS = ['packages/rab-server/src/database/typeorm/core/migrations', 'packages/rab-server/src/database/typeorm/core/gated-migrations'];
const BASELINE_REL = 'tools/migration-tenant-context.baseline.json';
/** The newest core migration on origin/main when the rule landed (1786723620000-WorkspaceStaffWriteGuard). */
const FROZEN_THROUGH = 1786723620000;
/** Core tables without row-level security (no tenant data, no organisation_id): CLAUDE.md, tools/check-rls-coverage.ts. */
const NO_RLS_CORE_TABLES = Object.freeze(['migrations', 'permission', 'oauth_transaction_state']);
const RULES = Object.freeze(['organisation-scan', 'unscoped-count', 'role-permission-insert']);
const PLACEHOLDER = '\u0000';
const REVIEWED = /\/\/\s*tenant-context-reviewed:\s*(.{20,})$/;

const CORE = '(?:"core"|core)\\s*\\.\\s*';
const ORGANISATION_SCAN = new RegExp(`\\b(?:FROM|JOIN|UPDATE)\\s+(?:ONLY\\s+)?${CORE}(?:"organisation"|organisation)(?![\\w$"])`, 'gi');
const ROLE_PERMISSION_INSERT = new RegExp(`\\bINSERT\\s+INTO\\s+(?:ONLY\\s+)?${CORE}(?:"role_permission"|role_permission)(?![\\w$"])`, 'gi');
const CORE_TABLE_READ = new RegExp(`\\b(?:FROM|JOIN)\\s+(?:ONLY\\s+)?${CORE}("(?:[^"]|"")+"|[A-Za-z_][\\w$]*)`, 'gi');
const COUNT = /\bcount\s*\(/i;
const BINDING = [
  // The lookahead starts right after the comma / operator (not after \s*, which could backtrack past the space).
  /\bset_config\s*\(\s*'rab\.organisation_id'\s*,(?!\s*''\s*[,)])/i,
  /\bSET\s+(?:LOCAL\s+)?"?rab\.organisation_id"?\s*(?:=|TO)(?!\s*(?:''|DEFAULT\b))/i,
];
const ROUTINE_HEAD = /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\b/gi;

function loadTypeScript(root = ROOT) {
  try {
    return require(require.resolve('typescript', { paths: [root] }));
  } catch {
    return null;
  }
}

/** Every string / template literal of a source file: its text (interpolations as PLACEHOLDER) and its start line (1-based). */
function literalsOf(ts, fileName, src) {
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out = [];
  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      out.push({ text: node.text, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
    } else if (ts.isTemplateExpression(node)) {
      const text = node.head.text + node.templateSpans.map((s) => PLACEHOLDER + s.literal.text).join('');
      out.push({ text, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/**
 * The SQL text with every function / procedure body blanked out (same length, newlines kept, so positions and line numbers
 * still map). A body is `AS $tag$ ... $tag$` or `AS '...'` after CREATE [OR REPLACE] FUNCTION | PROCEDURE. An interpolated
 * or unterminated body is left in place (fail closed: it is scanned).
 */
function withoutRoutineBodies(text) {
  let out = text;
  for (const head of text.matchAll(ROUTINE_HEAD)) {
    const after = head.index + head[0].length;
    const asMatch = /\bAS\s+(\$[A-Za-z_]*\$|')/i.exec(text.slice(after));
    if (!asMatch) continue;
    const bodyStart = after + asMatch.index + asMatch[0].length;
    let bodyEnd = -1;
    if (asMatch[1] === "'") {
      for (let i = bodyStart; i < text.length; i += 1) {
        if (text[i] === "'") {
          if (text[i + 1] === "'") i += 1;
          else {
            bodyEnd = i;
            break;
          }
        }
      }
    } else {
      bodyEnd = text.indexOf(asMatch[1], bodyStart);
    }
    if (bodyEnd < 0) continue;
    out = out.slice(0, bodyStart) + out.slice(bodyStart, bodyEnd).replace(/[^\n]/g, ' ') + out.slice(bodyEnd);
  }
  return out;
}

function normaliseTable(t) {
  return t.replace(/^"|"$/g, '').replace(/""/g, '"').toLowerCase();
}

/** Findings for one migration source. Each: { line, rule, message }. */
function analyseMigration(ts, fileName, src) {
  const lines = src.split(/\r?\n/);
  const findings = [];
  for (const lit of literalsOf(ts, fileName, src)) {
    const sql = withoutRoutineBodies(lit.text);
    const lineOf = (index) => lit.line + sql.slice(0, index).split('\n').length - 1;
    const reviewed = (line) => [lit.line, lit.line - 1, line, line - 1].some((n) => n >= 1 && REVIEWED.test((lines[n - 1] ?? '').trim()));
    for (const m of sql.matchAll(ORGANISATION_SCAN)) {
      const line = lineOf(m.index);
      if (!reviewed(line)) {
        findings.push({ line, rule: 'organisation-scan', message: `${m[0].replace(/\s+/g, ' ')}: core.organisation is FORCE RLS; a migration sees 0 rows. Enumerate with core.worker_list_organisations(after, limit) and bind rab.organisation_id per organisation` });
      }
    }
    for (const m of sql.matchAll(ROLE_PERMISSION_INSERT)) {
      const line = lineOf(m.index);
      if (!reviewed(line)) {
        findings.push({ line, rule: 'role-permission-insert', message: `${m[0].replace(/\s+/g, ' ')}: grants to existing organisations' roles belong in an upgrade command (upgrade-commands/system-role-grants.ts, systemRoleGrantCommand), not a migration` });
      }
    }
    const countIndex = sql.search(COUNT);
    if (countIndex < 0) continue;
    const filtered = [...sql.matchAll(CORE_TABLE_READ)].filter((m) => !NO_RLS_CORE_TABLES.includes(normaliseTable(m[1])));
    if (filtered.length === 0) continue;
    const bindingAt = Math.min(...BINDING.map((re) => sql.search(re)).map((i) => (i < 0 ? Infinity : i)));
    if (bindingAt < countIndex) continue;
    const line = lineOf(countIndex);
    if (!reviewed(line)) {
      const tables = [...new Set(filtered.map((t) => `core.${normaliseTable(t[1])}`))].join(', ');
      findings.push({ line, rule: 'unscoped-count', message: `count(...) over ${tables} with no rab.organisation_id bound earlier in the same SQL: RLS hides every tenant row, so the result is 0 and a post-condition passes vacuously. Count per organisation under its context` });
    }
  }
  return findings;
}

function timestampOf(file) {
  const m = /^(\d{13})-/.exec(path.basename(file));
  return m ? Number(m[1]) : null;
}

function migrationFiles(root = ROOT) {
  const files = [];
  for (const dir of MIGRATION_DIRS) {
    const abs = path.join(root, dir);
    if (!fs.existsSync(abs)) continue;
    for (const f of fs.readdirSync(abs).sort()) if (/\.ts$/.test(f) && !/\.spec\.ts$/.test(f)) files.push(path.posix.join(dir, f));
  }
  return files;
}

/** Per file and rule counts of the tree's findings. */
function countFindings(ts, root, files) {
  const counts = {};
  const detail = {};
  for (const rel of files) {
    const found = analyseMigration(ts, rel, fs.readFileSync(path.join(root, rel), 'utf8'));
    if (found.length === 0) continue;
    detail[rel] = found;
    counts[rel] = {};
    for (const f of found) counts[rel][f.rule] = (counts[rel][f.rule] ?? 0) + 1;
  }
  return { counts, detail };
}

function loadBaseline(root) {
  const file = path.join(root, BASELINE_REL);
  if (!fs.existsSync(file)) return { error: `${BASELINE_REL} is missing` };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return { error: `${BASELINE_REL} is not valid JSON (${e.message})` };
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.files !== 'object' || parsed.files === null) return { error: `${BASELINE_REL} has no "files" object` };
  if (typeof parsed.frozenOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(parsed.frozenOn)) return { error: `${BASELINE_REL} needs a "frozenOn" date (YYYY-MM-DD)` };
  return { files: parsed.files };
}

/** Problems comparing the tree against the baseline. Pure: used by main() and the tests. */
function compare(counts, baselineFiles, existing) {
  const problems = [];
  for (const [rel, rules] of Object.entries(baselineFiles)) {
    const ts13 = timestampOf(rel);
    if (ts13 === null || ts13 > FROZEN_THROUGH) problems.push(`${rel}: baseline entries are only for frozen migrations (timestamp <= ${FROZEN_THROUGH}); fix the migration instead`);
    if (!existing.has(rel)) problems.push(`${rel}: in the baseline but no such migration (remove the entry)`);
    for (const [rule, n] of Object.entries(rules)) {
      if (!RULES.includes(rule)) problems.push(`${rel}: unknown rule "${rule}" in the baseline`);
      else if (!Number.isInteger(n) || n < 1) problems.push(`${rel} [${rule}]: baseline count must be a positive integer`);
    }
  }
  for (const rel of new Set([...Object.keys(counts), ...Object.keys(baselineFiles)])) {
    for (const rule of RULES) {
      const have = counts[rel]?.[rule] ?? 0;
      const allowed = baselineFiles[rel]?.[rule] ?? 0;
      if (have > allowed) problems.push(`${rel} [${rule}]: ${have} finding(s), baseline allows ${allowed}`);
      else if (have < allowed) problems.push(`${rel} [${rule}]: ${have} finding(s) but the baseline records ${allowed} (stale: frozen migrations never change, so the baseline is wrong)`);
    }
  }
  return problems;
}

function main(argv = process.argv.slice(2), root = ROOT) {
  const ts = loadTypeScript(root);
  if (!ts) {
    console.error('check-migration-tenant-context: the repository typescript package could not be loaded (run yarn install); refusing to pass');
    return 1;
  }
  const files = migrationFiles(root);
  const unnamed = files.filter((f) => timestampOf(f) === null);
  for (const f of unnamed) console.error(`${f}: no 13-digit timestamp prefix; refusing to guess whether the rule applies`);
  const baseline = loadBaseline(root);
  if (baseline.error) {
    console.error(`check-migration-tenant-context: ${baseline.error}`);
    return 1;
  }
  const { counts, detail } = countFindings(ts, root, files);
  for (const [rel, found] of Object.entries(detail)) {
    const frozen = Object.prototype.hasOwnProperty.call(baseline.files, rel) && timestampOf(rel) <= FROZEN_THROUGH;
    if (frozen && !argv.includes('--all')) continue;
    for (const f of found) console[frozen ? 'log' : 'error'](`${rel}:${f.line} [${f.rule}]${frozen ? ' (frozen, baselined)' : ''} ${f.message}`);
  }
  const problems = compare(counts, baseline.files, new Set(files));
  for (const p of problems) console.error(p);
  if (problems.length > 0 || unnamed.length > 0) {
    console.error(`check-migration-tenant-context: ${problems.length + unnamed.length} problem(s)`);
    return 1;
  }
  console.log(`check-migration-tenant-context: OK (${files.length} core migration(s); ${Object.keys(baseline.files).length} frozen file(s) baselined through ${FROZEN_THROUGH})`);
  return 0;
}

module.exports = { analyseMigration, compare, countFindings, literalsOf, loadTypeScript, main, migrationFiles, withoutRoutineBodies, FROZEN_THROUGH, NO_RLS_CORE_TABLES, PLACEHOLDER, BASELINE_REL };

if (require.main === module) process.exitCode = main();
