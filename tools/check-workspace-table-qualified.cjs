#!/usr/bin/env node
/**
 * Workspace-table qualification ratchet (Part C2-0, HWS-AUDIT-C2-SIZING.md §7 layer 1).
 *
 * Goal of Part C2 (Twenty style): every runtime query names a workspace business table schema-qualified, through the
 * runtime primitive `businessTables(manager)` (packages/rab-server/src/engine/core-modules/tenant/business-tables.ts):
 *     const t = businessTables(manager);  manager.query(`SELECT … FROM ${t.shift} s …`)
 * instead of relying on the transaction-local search_path. This check stops NEW unqualified references while the module PRs
 * (C2-2 … C2-6b) convert the existing ones, and shrinks to an empty baseline in C2-7.
 *
 * It parses production TypeScript under packages/rab-server/src and packages/rab-worker/src with the TypeScript compiler API
 * (comments are never seen; `+` chains and `[…].join()` are merged into one SQL unit). Excluded: specs, __tests__, test
 * helpers, core migrations, gated migrations, and packages/rab-server/src/database/typeorm/workspace-schema/** (DDL,
 * template and provisioning code that already takes the schema explicitly; §2.4). Rules, per site:
 *   unqualified           FROM / JOIN / INTO / UPDATE / TABLE / ONLY <workspace table> with no schema, in a string or template
 *                         that contains an upper-case SQL keyword;
 *   core-qualified        core.<workspace table> / "core".<workspace table> (the legacy pre-cutover copies);
 *   other-qualified       any other qualifier — `${schema}.shift`, `"${q}".shift`, public.shift — that is not exactly the
 *                         primitive form `${t.<table>}` / `${tables.<table>}`;
 *   qb-string-table       a string table argument to a QueryBuilder from / into / update / delete / *join* call;
 *   search-path-switch    set_config('search_path' … / SET [LOCAL] search_path outside the binders in SEARCH_PATH_BINDERS;
 *   global-entity-access  getRepository(<workspace entity>), @InjectRepository(<workspace entity>) or
 *                         <dataSource|connection>.manager.<method>(<workspace entity>): a repository / manager that is not the
 *                         transaction's schema-bound manager.
 * Workspace tables come from database/typeorm/workspace-schema/workspace-tables.ts (WORKSPACE_TABLES); workspace entities
 * are the @Entity classes mapped to one of them without a `schema` option.
 *
 * Ratchet: tools/workspace-table-qualified.baseline.json records, per file and rule, how many sites exist today. The check
 * FAILS when a file/rule has MORE sites than its baseline (a new unqualified reference: qualify it with businessTables()), and
 * also when it has FEWER (a stale baseline: lower the entry, or delete it at zero, in the same PR). The baseline may only
 * shrink. Since C2-7 it is EMPTY and must stay empty: a non-empty `files` object fails the check (assertEmptyBaseline), even
 * when its counts match the tree, so no unqualified site can be re-admitted by adding a baseline row.
 *
 *   node tools/check-workspace-table-qualified.cjs                    # exit 1 on a new site or a stale baseline entry
 *   node tools/check-workspace-table-qualified.cjs --list             # print every site (for the module PRs)
 *   node tools/check-workspace-table-qualified.cjs --write-baseline   # rewrite the baseline; refuses to GROW any entry
 *
 * LIMITS (stated): SQL assembled across functions from variables, a second table in a comma-separated FROM list, a table
 * name read from data and lower-case SQL keywords are not seen; counts are per file and rule, so moving a site inside a file
 * is not a change. The runtime layer covers what this cannot: the search_path trap (CREWFLOW_TEST_SEARCH_PATH_TRAP=true,
 * NODE_ENV=test) makes every binder bind search_path '' so any unqualified table fails with 42P01 in the integration suites.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const { execFileSync } = require('node:child_process');
const businessTableRef = require('./lib/business-table-ref.cjs');

const ROOT = path.resolve(__dirname, '..');
const SCAN = ['packages/rab-server/src', 'packages/rab-worker/src'];
const BASELINE_REL = 'tools/workspace-table-qualified.baseline.json';
const BASELINE_FILE = path.join(ROOT, BASELINE_REL);
/** Matched against the REPO-RELATIVE path (forward slashes), never the absolute one (review #7). */
const EXCLUDE = [
  /\.spec\.ts$/, /\.test\.ts$/, /\.e2e-spec\.ts$/, /\.d\.ts$/, /(?:^|\/)__tests__\//, /(?:^|\/)test\//, /(?:^|\/)testing\//,
  /(?:^|\/)migrations\//, /(?:^|\/)gated-migrations\//, /^packages\/rab-server\/src\/database\/typeorm\/workspace-schema\//,
];
const isExcluded = (rel) => EXCLUDE.some((re) => re.test(rel));
/**
 * Review #3: the binder-only half of business-tables.ts. Only these files may import or call it; module code uses
 * businessTables / boundBusinessSchema / peekBusinessSchema.
 */
const BIND_FUNCTIONS = Object.freeze(['bindBusinessSchema', 'unbindBusinessSchema', 'withBusinessSchema', 'withBusinessSchemaScope', 'snapshotBusinessSchema', 'restoreBusinessSchema']);
const BUSINESS_SCHEMA_BINDERS = Object.freeze([
  'packages/rab-server/src/engine/core-modules/tenant/business-tables.ts',
  'packages/rab-server/src/engine/core-modules/tenant/tenant-context.service.ts',
  'packages/rab-server/src/engine/core-modules/tenant/workspace-execution-context.ts',
  'packages/rab-server/src/engine/core-modules/user-deletion/user-deletion.service.ts',
  'packages/rab-server/src/command/seed-ai-demo.command.ts',
  'packages/rab-worker/src/queues/rab-maintenance/account-invite-cleanup.job.ts',
  'packages/rab-server/src/modules/manager/services/organisation-onboarding.service.ts',
]);
/**
 * The binders that set search_path themselves (§2.3) — each also records the schema for businessTables(manager) and honours
 * the trap. Adding a file here is a reviewed change: it must take the schema only from the registry or the constant 'core'.
 */
const SEARCH_PATH_BINDERS = Object.freeze([
  'packages/rab-server/src/engine/core-modules/tenant/tenant-context.service.ts',
  'packages/rab-server/src/engine/core-modules/tenant/workspace-execution-context.ts',
  'packages/rab-server/src/engine/core-modules/user-deletion/user-deletion.service.ts',
  'packages/rab-server/src/command/seed-ai-demo.command.ts',
  'packages/rab-worker/src/queues/rab-maintenance/account-invite-cleanup.job.ts',
  'packages/rab-server/src/modules/manager/services/organisation-onboarding.service.ts',
  // Not business-table binders: the upgrade command runner pins search_path to pg_catalog for a command and restores it;
  // the operator-run owner bootstrap pins its own session to pg_catalog, pg_temp.
  'packages/rab-server/src/engine/core-modules/upgrade/workspace-command-runner.ts',
  'packages/rab-server/src/database/typeorm/scripts/owner-login/owner-bootstrap-sql.ts',
  // Not business-table binders either: the upgrade engine's parameterised set_config of its own GUC
  // (pg_catalog.set_config($1, $2, true) with the constant UPGRADE_SCOPE_SETTING) and its session reset of role / rab.*.
  'packages/rab-server/src/engine/core-modules/upgrade/upgrade-migration.service.ts',
  'packages/rab-server/src/engine/core-modules/upgrade/workspace-step-checks-sql.ts',
  // A measurement tool, not runtime: the operator/dev fingerprint generator runs each structural command on a throwaway
  // database with search_path pinned to pg_catalog, pg_temp, exactly as the runner does (0b, #146).
  'packages/rab-server/src/database/typeorm/scripts/generate-workspace-fingerprints.ts',
  // Not a business-table binder: the C3 cutover instance command (0.7.0, not registered until its release PR) pins its own
  // transactions to the constant 'pg_catalog, pg_temp' (every name it uses is core.-qualified or pg_catalog.); it binds no
  // business schema and never calls businessTables.
  'packages/rab-server/src/engine/core-modules/upgrade/upgrade-commands/0-7/hws-cutover.ts',
  // Not a business-table binder: the per-organisation command bind pins search_path to 'pg_catalog, pg_temp' (approved §78)
  // so a command body can never resolve an unqualified name; owner-approved 2026-12-11.
  'packages/rab-server/src/engine/core-modules/upgrade/organisation-command-runner.ts',
  // Not a business-table binder: the semantic posture read pins its own read-only transaction to the constant
  // 'pg_catalog, public, pg_temp' so rendered catalog names never depend on a session search_path, and restores a caller's
  // value; it reads pg_catalog only and binds no business schema (#253, review of #251 F5).
  'packages/rab-server/src/database/posture-drift/semantic-posture.ts',
]);
/**
 * Part D workspace upgrade COMMANDS: versioned, frozen DDL (`upgrade-commands/<major>-<minor>/*.ts`) whose `sql(schemaName)`
 * names each workspace's schema itself — the runner derives and regex-validates `workspace_<32 hex>` and binds no business
 * schema (the same reason database/typeorm/workspace-schema/** is excluded). Only `other-qualified` is waived there, and
 * only in the version directories: registry.ts / upgrade-command.ts / workspace-upgrade-command.ts stay fully scanned, and
 * every other rule (unqualified, core-qualified, search-path-switch, business-schema-bind, …) still applies. Module code
 * cannot use this: the pattern is anchored to the engine's upgrade tree, which modules/ never contains.
 */
const OTHER_QUALIFIED_EXEMPT = /^packages\/rab-server\/src\/engine\/core-modules\/upgrade\/upgrade-commands\/\d+-\d+\/[^/]+\.ts$/;
/**
 * §84 C5 (DropCoreWorkspaceCopies1786724500000): the reviewed core.<workspace table> references that the migration dropping
 * the copies, and the check that tolerates their absence, must name. EXACT (file, reference, count), rule `core-qualified`
 * only, never a whole file or another rule: one more occurrence, another table or another file is still a new site. These
 * are not runtime reads of the legacy copies (what this rule stops): they are the drop itself and its preconditions, and
 * once the migration has run the tables no longer exist, so any query naming them fails with 42P01. Adding an entry is an
 * owner-reviewed change, like the baseline it stands beside (which stays empty).
 */
const DROP_SQL = 'packages/rab-server/src/database/typeorm/core/drop-core-workspace-copies-sql.ts';
const DISPATCH_SQL = 'packages/rab-server/src/database/typeorm/core/worker-dispatch-pointer-sql.ts';
const REVIEWED_CORE_QUALIFIED = Object.freeze([
  Object.freeze({
    file: DROP_SQL, ref: 'core.user_note', count: 1,
    reason: 'U3b of the drop (owner-approved SQL, §84a rule (b)): user_note has no workspace_id, so its rows that a verified cutover did not cover are counted by name',
  }),
  Object.freeze({
    file: DROP_SQL, ref: 'core.attendance_break', count: 1,
    reason: 'U3b of the drop (owner-approved SQL, §84a rule (b)): attendance_break was never copied by the 0.7.0 cutover, so any row refuses; counted by name',
  }),
  Object.freeze({
    file: DROP_SQL, ref: 'core.attendance_sync_receipt', count: 1,
    reason: 'U3b of the drop (owner-approved SQL, §84a rule (b)): attendance_sync_receipt was never copied by the 0.7.0 cutover, so any row refuses; counted by name',
  }),
  Object.freeze({
    file: DISPATCH_SQL, ref: 'core.payroll_record', count: 1,
    reason: 'dispatchTriggerProblems() (owner-approved 2026-12-17): to_regclass() existence test; the core statement-pointer trigger set is checked only while core.payroll_record exists',
  }),
]);
/** REVIEWED_CORE_QUALIFIED of one file as { ref: count }. */
const reviewedCoreQualifiedOf = (rel) => Object.fromEntries(REVIEWED_CORE_QUALIFIED.filter((e) => e.file === rel).map((e) => [e.ref, e.count]));
const RULES = Object.freeze(['unqualified', 'core-qualified', 'other-qualified', 'qb-string-table', 'search-path-switch', 'global-entity-access', 'business-schema-bind']);

function ts() {
  const mod = businessTableRef.loadTypeScript(ROOT);
  if (!mod) throw new Error('check-workspace-table-qualified needs the repository\'s `typescript` (run yarn install).');
  return mod;
}

const loadTables = (root = ROOT) => businessTableRef.loadTables(root);

function patterns(tables) {
  // Longest first, so `shift` never shadows `shift_assignment` even before the look-ahead.
  const T = [...tables].sort((a, b) => b.length - a.length).join('|');
  const Q = '(?:"[^"\\n]*"|\\$\\{[^}]*\\}|"\\$\\{[^}]*\\}"|[A-Za-z_][\\w]*)';
  return {
    // keyword-anchored reference; group 2 = qualifier (with its dot), group 3 = table
    ref: new RegExp(`\\b(FROM|JOIN|INTO|UPDATE|TABLE|ONLY)\\s+(${Q}\\s*\\.\\s*)?"?(${T})"?(?![\\w$."])`, 'g'),
    // any qualified reference anywhere (catches the second table of a comma list when it is qualified)
    qual: new RegExp(`(${Q})\\s*\\.\\s*"?(${T})"?(?![\\w$."(])`, 'g'),
    qbTable: new RegExp(`^(?:"?core"?\\.)?"?(${T})"?$`),
  };
}

const SQLISH = /\b(SELECT|INSERT|UPDATE|DELETE|WITH|FROM|JOIN|TRUNCATE|MERGE)\b/;
// A runtime switch: set_config('search_path', …) or a statement that starts with SET [LOCAL|SESSION] search_path, RESET
// search_path, RESET ALL or DISCARD ALL. Not the `SET search_path = …` attribute of CREATE FUNCTION / ALTER DATABASE /
// ALTER ROLE (DDL that pins a function's own path). Variants (re-check Low): a quoted function name (`"set_config"(`,
// `pg_catalog.set_config (`), a quoted setting (`'"search_path"'`, `SET "search_path"`), and SQL comments anywhere
// (stripped before matching, so `set_config(/* x */'search_path'` and `-- …` lines cannot hide or fake a match).
const SET_CONFIG_CALL = 'set_config"?\\s*\\(\\s*';
const SEARCH_PATH_SET_CONFIG = new RegExp(`${SET_CONFIG_CALL}'\\s*"?search_path"?\\s*'`, 'i');
// Re-review LOW: set_config whose setting NAME is not a string literal (`set_config($1, …)`, `set_config(${x}, …)`,
// `set_config(x.name, …)`) can set search_path through a parameter; outside the binders that is a switch too.
const SET_CONFIG_DYNAMIC_NAME = new RegExp(`${SET_CONFIG_CALL}(?!')`, 'i');
const SEARCH_PATH_STATEMENT = /(?:^|;)\s*(?:SET\s+(?:LOCAL\s+|SESSION\s+)?"?search_path"?(?![\w])|RESET\s+(?:"?search_path"?(?![\w])|ALL\b)|DISCARD\s+ALL\b)/im;
const DDL_WITH_PATH_ATTRIBUTE = /\b(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)|ALTER\s+(?:DATABASE|ROLE|USER|FUNCTION|PROCEDURE))\b/i;
const stripSqlComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
const isSearchPathSwitch = (raw) => {
  const text = stripSqlComments(raw);
  return SEARCH_PATH_SET_CONFIG.test(text) || SET_CONFIG_DYNAMIC_NAME.test(text) || (SEARCH_PATH_STATEMENT.test(text) && !DDL_WITH_PATH_ATTRIBUTE.test(text));
};
const BUSINESS_TABLES_SPECIFIER = /(?:^|\/)business-tables(?:\.[cm]?[jt]s)?$/;
const QB_METHODS = new Set(['from', 'into', 'update', 'delete', 'leftJoin', 'leftJoinAndSelect', 'innerJoin', 'innerJoinAndSelect',
  'leftJoinAndMapOne', 'leftJoinAndMapMany', 'innerJoinAndMapOne', 'innerJoinAndMapMany']);
const MANAGER_METHODS = new Set(['find', 'findOne', 'findOneBy', 'findBy', 'findOneOrFail', 'findOneByOrFail', 'findAndCount', 'findAndCountBy',
  'save', 'insert', 'update', 'delete', 'count', 'countBy', 'exists', 'existsBy', 'increment', 'decrement', 'upsert', 'remove', 'softDelete',
  'softRemove', 'restore', 'createQueryBuilder', 'sum', 'max', 'min', 'average', 'clear', 'getRepository', 'preload']);

/** Workspace entity class names: @Entity classes mapped to a workspace table with no `schema` option. */
function workspaceEntities(files, tables) {
  const T = new Set(tables);
  const out = new Set();
  for (const { abs, src } of files) {
    if (!/@Entity\(/.test(src)) continue;
    const sf = ts().createSourceFile(abs, src, ts().ScriptTarget.Latest, true);
    sf.forEachChild((node) => {
      if (!ts().isClassDeclaration(node) || !node.name) return;
      for (const d of ts().getDecorators ? ts().getDecorators(node) ?? [] : node.decorators ?? []) {
        if (!ts().isCallExpression(d.expression) || d.expression.expression.getText(sf) !== 'Entity') continue;
        const [a0] = d.expression.arguments;
        let name = null;
        let schema = false;
        if (a0 && ts().isStringLiteral(a0)) name = a0.text;
        if (a0 && ts().isObjectLiteralExpression(a0)) {
          for (const p of a0.properties) {
            if (!ts().isPropertyAssignment(p)) continue;
            const key = p.name.getText(sf);
            if (key === 'name' && ts().isStringLiteral(p.initializer)) name = p.initializer.text;
            if (key === 'schema') schema = true;
          }
        }
        if (name && T.has(name) && !schema) out.add(node.name.text);
      }
    });
  }
  return out;
}

/** Every site in one file. `rel` is the repo-relative path (forward slashes). */
function scanSource(rel, src, tables, entities) {
  const t = ts();
  const P = patterns(tables);
  const sf = t.createSourceFile(rel, src, t.ScriptTarget.Latest, true);
  const sites = [];
  const handled = new Set();
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const binder = SEARCH_PATH_BINDERS.includes(rel);
  const schemaBinder = BUSINESS_SCHEMA_BINDERS.includes(rel);
  const add = (n, rule, detail) => sites.push({ file: rel, line: lineOf(n), rule, detail: detail.replace(/\s+/g, ' ').slice(0, 100) });
  const reviewedCore = reviewedCoreQualifiedOf(rel);

  // Review #1: `X.<table>` interpolated into SQL counts as qualified ONLY when it is the businessTables(manager) primitive
  // (shared AST helper: X's nearest declaration is `const X = businessTables(…)`, and not between quotes). Any other
  // `X.<table>` (a request body, a row, a renamed variable) is collected here and reported as other-qualified.
  let unverified = [];
  const isCandidate = (e) => {
    let x = e;
    while (x && (t.isParenthesizedExpression(x) || t.isAsExpression(x) || t.isNonNullExpression(x))) x = x.expression;
    return Boolean(x && t.isPropertyAccessExpression(x) && t.isIdentifier(x.name) && tables.includes(x.name.text));
  };
  const isStr = (n) => t.isStringLiteral(n) || t.isNoSubstitutionTemplateLiteral(n) || t.isTemplateExpression(n);
  const strValue = (n) => {
    if (t.isStringLiteral(n) || t.isNoSubstitutionTemplateLiteral(n)) return n.text;
    let s = n.head.text;
    n.templateSpans.forEach((span, i) => {
      const text = span.expression.getText(sf).trim();
      if (isCandidate(span.expression) && !businessTableRef.isPrimitiveSpan(t, n, i, tables)) unverified.push(text);
      s += '${' + text + '}' + span.literal.text;
    });
    return s;
  };
  const flatten = (n) => {
    const parts = [];
    (function collect(x) {
      if (t.isBinaryExpression(x) && x.operatorToken.kind === t.SyntaxKind.PlusToken) { collect(x.left); collect(x.right); }
      else if (t.isParenthesizedExpression(x) && t.isBinaryExpression(x.expression) && x.expression.operatorToken.kind === t.SyntaxKind.PlusToken) collect(x.expression);
      else parts.push(x);
    })(n);
    const texts = parts.map((p) => (isStr(p) ? strValue(p) : null));
    return parts
      .map((p, i) => {
        if (texts[i] !== null) return texts[i];
        const quoted = /['"]$/.test(texts[i - 1] ?? '') || /^['"]/.test(texts[i + 1] ?? '');
        if (isCandidate(p) && (quoted || !businessTableRef.isPrimitiveRefNode(t, p, tables))) unverified.push(p.getText(sf));
        return '${' + p.getText(sf) + '}';
      })
      .join('');
  };

  function recordSql(n, text) {
    const refs = unverified;
    unverified = [];
    if (!binder && isSearchPathSwitch(text)) add(n, 'search-path-switch', text);
    if (!SQLISH.test(text)) return;
    for (const r of refs) add(n, 'other-qualified', `\${${r}} is not from const … = businessTables(manager), or is quoted`);
    const seen = new Set();
    let m;
    P.ref.lastIndex = 0;
    while ((m = P.ref.exec(text))) {
      const qualifier = (m[2] || '').replace(/\s*\.\s*$/, '');
      seen.add(m.index + (m[0].length - m[0].replace(/^\S+\s+/, '').length));
      if (!qualifier) add(n, 'unqualified', `${m[1]} ${m[3]}`);
      else classifyQualified(n, qualifier, m[3]);
    }
    P.qual.lastIndex = 0;
    while ((m = P.qual.exec(text))) {
      if (seen.has(m.index)) continue;
      // Only explicit schema-like qualifiers here; `alias.column`-style text (`s.shift_id`) never matches a table name exactly.
      if (!/^(?:"[^"]*"|\$\{[^}]*\}|"\$\{[^}]*\}"|core|public)$/.test(m[1])) continue;
      classifyQualified(n, m[1], m[2]);
    }
  }
  function classifyQualified(n, qualifier, table) {
    if (/^"?core"?$/.test(qualifier)) {
      const ref = `core.${table}`;
      if (qualifier === 'core' && (reviewedCore[ref] ?? 0) > 0) reviewedCore[ref] -= 1; // REVIEWED_CORE_QUALIFIED, consumed once each
      else add(n, 'core-qualified', `${qualifier}.${table}`);
    }
    else if (!OTHER_QUALIFIED_EXEMPT.test(rel)) add(n, 'other-qualified', `${qualifier}.${table}`);
  }

  function visit(n) {
    if (!handled.has(n)) {
      if (t.isBinaryExpression(n) && n.operatorToken.kind === t.SyntaxKind.PlusToken &&
          !(t.isBinaryExpression(n.parent) && n.parent.operatorToken.kind === t.SyntaxKind.PlusToken)) {
        const parts = [];
        (function collect(x) {
          if (t.isBinaryExpression(x) && x.operatorToken.kind === t.SyntaxKind.PlusToken) { collect(x.left); collect(x.right); } else parts.push(x);
        })(n);
        if (parts.some(isStr)) { parts.forEach((p) => handled.add(p)); recordSql(n, flatten(n)); }
      } else if (t.isArrayLiteralExpression(n) && t.isPropertyAccessExpression(n.parent) && n.parent.name.text === 'join' && n.elements.some(isStr)) {
        n.elements.forEach((e) => handled.add(e));
        recordSql(n, n.elements.map((e) => (isStr(e) ? strValue(e) : '${' + e.getText(sf) + '}')).join(' '));
      } else if (isStr(n)) {
        recordSql(n, strValue(n));
      }
    }
    if (t.isCallExpression(n) && t.isPropertyAccessExpression(n.expression)) {
      const method = n.expression.name.text;
      const recv = n.expression.expression.getText(sf).replace(/\s+/g, '');
      const [a0] = n.arguments;
      if (a0 && QB_METHODS.has(method) && (t.isStringLiteral(a0) || t.isNoSubstitutionTemplateLiteral(a0)) && P.qbTable.test(a0.text)) {
        add(n, 'qb-string-table', `${method}('${a0.text}')`);
      }
      if (a0 && t.isIdentifier(a0) && entities.has(a0.text)) {
        if (method === 'getRepository') add(n, 'global-entity-access', `${recv}.getRepository(${a0.text})`);
        else if (MANAGER_METHODS.has(method) && /(?:^|\.)(?:dataSource|connection|DataSource)\.manager$/.test(recv)) add(n, 'global-entity-access', `${recv}.${method}(${a0.text})`);
      }
    }
    // Review #3: the binder-only functions of business-tables.ts, outside the binders.
    if (!schemaBinder && t.isImportDeclaration(n) && t.isStringLiteral(n.moduleSpecifier) && BUSINESS_TABLES_SPECIFIER.test(n.moduleSpecifier.text)) {
      const named = n.importClause?.namedBindings;
      if (named && t.isNamedImports(named)) {
        for (const el of named.elements) {
          const imported = (el.propertyName ?? el.name).text;
          if (BIND_FUNCTIONS.includes(imported)) add(el, 'business-schema-bind', `import { ${imported} } (binder-only; use businessTables / boundBusinessSchema)`);
        }
      } else if (named && t.isNamespaceImport(named)) add(named, 'business-schema-bind', `import * as ${named.name.text} from business-tables (import only the module-safe names)`);
    }
    // Re-review LOW: re-exports, and require() / import() of the module (destructuring or a computed member would hide
    // the name): any of these outside the binders is flagged, whatever it takes.
    if (!schemaBinder && t.isExportDeclaration(n) && n.moduleSpecifier && t.isStringLiteral(n.moduleSpecifier) && BUSINESS_TABLES_SPECIFIER.test(n.moduleSpecifier.text)) {
      add(n, 'business-schema-bind', `export … from '${n.moduleSpecifier.text}' (re-export of business-tables outside the binders)`);
    }
    if (!schemaBinder && t.isCallExpression(n)) {
      const callee = t.isIdentifier(n.expression) ? n.expression.text : t.isPropertyAccessExpression(n.expression) ? n.expression.name.text : null;
      if (callee && BIND_FUNCTIONS.includes(callee)) add(n, 'business-schema-bind', `${callee}(…) outside the binders`);
      const dynamicLoad = n.expression.kind === t.SyntaxKind.ImportKeyword || (t.isIdentifier(n.expression) && n.expression.text === 'require');
      const [spec] = n.arguments;
      if (dynamicLoad && spec && (t.isStringLiteral(spec) || t.isNoSubstitutionTemplateLiteral(spec)) && BUSINESS_TABLES_SPECIFIER.test(spec.text)) {
        add(n, 'business-schema-bind', `${n.expression.getText(sf)}('${spec.text}') outside the binders (use a static import of the module-safe names)`);
      }
    }
    // Re-review LOW: 'search_path' passed as a query PARAMETER (set_config($1, $2, true) with ['search_path', s]).
    if (!binder && t.isStringLiteral(n) && n.text.toLowerCase() === 'search_path' && t.isArrayLiteralExpression(n.parent)) {
      add(n, 'search-path-switch', `'search_path' as a query parameter`);
    }
    if (t.isDecorator(n) && t.isCallExpression(n.expression) && n.expression.expression.getText(sf) === 'InjectRepository') {
      const [a0] = n.expression.arguments;
      if (a0 && t.isIdentifier(a0) && entities.has(a0.text)) add(n, 'global-entity-access', `@InjectRepository(${a0.text})`);
    }
    t.forEachChild(n, visit);
  }
  visit(sf);
  return sites;
}

/**
 * Re-check Low: a module named business-tables anywhere but the one primitive module
 * (packages/rab-server/src/engine/core-modules/tenant/business-tables.ts) is a look-alike the exemption must never trust;
 * the ratchet reports it (rule business-schema-bind) so it cannot land unnoticed.
 */
function secondPrimitiveModules(rels) {
  const real = `${businessTableRef.PRIMITIVE_MODULE_PATH}.ts`;
  return rels
    .filter((rel) => /(?:^|\/)business-tables\.[cm]?[jt]s$/.test(rel) && rel !== real)
    .map((rel) => ({ file: rel, line: 1, rule: 'business-schema-bind', detail: `a second business-tables module (only ${real} is the primitive)` }));
}

function listFiles(root = ROOT) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        walk(p);
      } else if (entry.name.endsWith('.ts')) out.push(p);
    }
  };
  for (const d of SCAN) walk(path.join(root, d));
  return out.sort();
}

function scan(root = ROOT) {
  const tables = loadTables(root);
  const all = listFiles(root).map((abs) => ({ abs, rel: path.relative(root, abs).split(path.sep).join('/'), src: fs.readFileSync(abs, 'utf8') }));
  const entities = workspaceEntities(all, tables);
  const runtime = all.filter((f) => !isExcluded(f.rel));
  const sites = [];
  for (const f of runtime) sites.push(...scanSource(f.rel, f.src, tables, entities));
  sites.push(...secondPrimitiveModules(runtime.map((f) => f.rel)));
  return { sites, tables, entities };
}

/** { file: { rule: count } } with files and rules sorted, zero counts omitted. */
function countsOf(sites) {
  const out = {};
  for (const s of sites) ((out[s.file] ??= {})[s.rule] = (out[s.file]?.[s.rule] ?? 0) + 1);
  return sortCounts(out);
}
function sortCounts(counts) {
  const out = {};
  for (const file of Object.keys(counts).sort()) {
    const rules = {};
    for (const rule of RULES) if (counts[file][rule]) rules[rule] = counts[file][rule];
    for (const rule of Object.keys(counts[file]).sort()) if (!RULES.includes(rule) && counts[file][rule]) rules[rule] = counts[file][rule];
    if (Object.keys(rules).length) out[file] = rules;
  }
  return out;
}

/** The ratchet: `grown` = new sites (fail), `stale` = baseline above the current count (fail: lower it). */
function compare(current, baseline) {
  const grown = [];
  const stale = [];
  const unknownRules = [];
  const files = new Set([...Object.keys(current), ...Object.keys(baseline)]);
  for (const file of [...files].sort()) {
    const cur = current[file] ?? {};
    const base = baseline[file] ?? {};
    for (const rule of new Set([...Object.keys(cur), ...Object.keys(base)])) {
      if (!RULES.includes(rule)) unknownRules.push({ file, rule });
      const c = cur[rule] ?? 0;
      const b = base[rule] ?? 0;
      if (!Number.isInteger(b) || b < 0) unknownRules.push({ file, rule });
      if (c > b) grown.push({ file, rule, current: c, baseline: b });
      else if (c < b) stale.push({ file, rule, current: c, baseline: b });
    }
  }
  return { grown, stale, unknownRules };
}

/**
 * Review #2: the baseline itself may only shrink against the PR's base branch. `grown` = an entry above the base (or a new
 * file/rule key); a decrease or a removed entry passes. Run in CI as `--base origin/<base branch>`.
 */
function compareToBase(base, head) {
  const grown = [];
  for (const file of Object.keys(head).sort()) {
    for (const [rule, count] of Object.entries(head[file])) {
      const before = base[file]?.[rule];
      if (before === undefined) grown.push({ file, rule, base: 0, head: count, newKey: true });
      else if (count > before) grown.push({ file, rule, base: before, head: count, newKey: false });
    }
  }
  return { grown };
}

function parseBaseline(text, label) {
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || typeof parsed.files !== 'object') throw new Error(`${label}: expected { "files": { … } }`);
  return parsed.files;
}

function readBaseline(file = BASELINE_FILE) {
  if (!fs.existsSync(file)) return null;
  return parseBaseline(fs.readFileSync(file, 'utf8'), path.basename(file));
}

/** The baseline as committed at `ref` (git show, no shell), or null when that ref has no baseline file yet. */
function readBaselineAt(ref, root = ROOT) {
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(ref) || ref.startsWith('-')) throw new Error(`--base: not a plain git ref: ${JSON.stringify(ref)}`);
  let text;
  try {
    text = execFileSync('git', ['show', `${ref}:${BASELINE_REL}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const stderr = String(error.stderr ?? '');
    if (/does not exist in|exists on disk, but not in/.test(stderr)) return null;
    throw new Error(`--base: git show ${ref}:${BASELINE_REL} failed: ${stderr.trim().split('\n')[0]}`);
  }
  return parseBaseline(text, `${ref}:${BASELINE_REL}`);
}

/** C2-7: the baseline is empty for good. Returns the offending file keys (none = OK). */
function assertEmptyBaseline(baseline) {
  return Object.keys(baseline ?? {});
}

function baselineDocument(counts) {
  return {
    _comment: [
      'Part C2 ratchet (tools/check-workspace-table-qualified.cjs). Per file and rule: the number of workspace-table references',
      'that are not yet schema-qualified through businessTables(manager). This file may only SHRINK: a module PR that qualifies',
      'sites lowers or deletes its rows in the same PR. Never raise a count; qualify the new reference instead. C2-7: empty.',
    ],
    files: counts,
  };
}

function main(argv) {
  const baseIdx = argv.indexOf('--base');
  if (baseIdx !== -1) {
    const ref = argv[baseIdx + 1];
    if (!ref) { console.error('[workspace-table-qualified] --base needs a git ref'); return 1; }
    const head = readBaseline();
    if (!head) { console.error(`[workspace-table-qualified] ${BASELINE_REL} is missing.`); return 1; }
    const base = readBaselineAt(ref);
    if (!base) { console.log(`[workspace-table-qualified] ${ref} has no ${BASELINE_REL} yet: nothing to compare (the PR that adds it).`); return 0; }
    const { grown } = compareToBase(base, head);
    for (const g of grown) console.log(`GROWN  ${g.rule.padEnd(21)} ${g.file}: ${g.newKey ? 'new entry' : `${g.base} ->`} ${g.head}. The baseline may only shrink against ${ref}.`);
    console.log(`[workspace-table-qualified] baseline vs ${ref}: ${grown.length} grown entr${grown.length === 1 ? 'y' : 'ies'}.`);
    return grown.length ? 1 : 0;
  }
  const { sites } = scan();
  const current = countsOf(sites);
  if (argv.includes('--list')) {
    for (const s of sites) console.log(`${s.rule.padEnd(21)} ${s.file}:${s.line}  ${s.detail}`);
  }
  const baseline = readBaseline();
  if (argv.includes('--write-baseline')) {
    if (baseline) {
      const { grown } = compare(current, baseline);
      if (grown.length) {
        for (const g of grown) console.error(`REFUSED (would grow) ${g.rule} ${g.file}: ${g.baseline} -> ${g.current}`);
        console.error('[workspace-table-qualified] the baseline may only shrink: qualify the new references with businessTables(manager).');
        return 1;
      }
    }
    fs.writeFileSync(BASELINE_FILE, JSON.stringify(baselineDocument(current), null, 2) + '\n');
    console.log(`[workspace-table-qualified] baseline written: ${sites.length} site(s) in ${Object.keys(current).length} file(s).`);
    return 0;
  }
  if (!baseline) {
    console.error(`[workspace-table-qualified] ${path.relative(ROOT, BASELINE_FILE)} is missing.`);
    return 1;
  }
  const nonEmpty = assertEmptyBaseline(baseline);
  for (const f of nonEmpty) console.log(`BASELINE ${f}: C2-7 emptied the baseline; it must stay {}. Qualify the site with businessTables(manager) instead.`);
  const { grown, stale, unknownRules } = compare(current, baseline);
  for (const g of grown) {
    console.log(`NEW    ${g.rule.padEnd(21)} ${g.file}: ${g.current} site(s), baseline ${g.baseline}. Qualify it: const t = businessTables(manager); … \${t.<table>}`);
    for (const s of sites.filter((x) => x.file === g.file && x.rule === g.rule)) console.log(`         ${s.file}:${s.line}  ${s.detail}`);
  }
  for (const s of stale) console.log(`STALE  ${s.rule.padEnd(21)} ${s.file}: ${s.current} site(s), baseline ${s.baseline}. Lower the baseline entry (delete it at 0).`);
  for (const u of unknownRules) console.log(`BAD    baseline entry ${u.file} / ${u.rule}: unknown rule or not a non-negative integer.`);
  const baselineTotal = Object.values(baseline).reduce((n, rules) => n + Object.values(rules).reduce((a, b) => a + (Number(b) || 0), 0), 0);
  console.log(`[workspace-table-qualified] ${sites.length} unqualified site(s) (baseline ${baselineTotal}); ${grown.length} grown, ${stale.length} stale. (A static scan with stated limits: see the header.)`);
  return grown.length || stale.length || unknownRules.length || nonEmpty.length ? 1 : 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { REVIEWED_CORE_QUALIFIED, assertEmptyBaseline, scan, scanSource, secondPrimitiveModules, loadTables, workspaceEntities, countsOf, compare, compareToBase, baselineDocument, readBaseline, readBaselineAt, isExcluded, RULES, SEARCH_PATH_BINDERS, BUSINESS_SCHEMA_BINDERS };
