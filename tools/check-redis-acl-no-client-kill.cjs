#!/usr/bin/env node
'use strict';
/**
 * Owner decision 2026-12-22 (H3 (b)): the CI-only `citest` Redis user (packages/rab-docker/scripts/ci-restricted-redis.cjs)
 * may run CLIENT KILL, for metadata-l1-cache.service.spec's server-side `CLIENT KILL TYPE pubsub`; the production and app
 * ACLs must NEVER grant it. This check fails if any production or app Redis ACL definition in the repository grants CLIENT
 * KILL, directly or through a wider grant:
 *   - `+client|kill`;
 *   - `+client` (the whole CLIENT command, every subcommand including KILL);
 *   - `+@admin` or `+@dangerous` (CLIENT KILL is in both);
 *   - `+@all` / `allcommands` unless `-@admin` AND `-@dangerous` follow its last occurrence in the same user's rules (the
 *     reviewed app command set is `+@all -@admin -@dangerous ...`; a bare `+@all` is refused);
 *   - and, evaluated the way Redis applies ACL rules (left to right, the last rule that matches a command wins), any rule
 *     list whose final word on CLIENT KILL is a grant: e.g. `+@all -@admin -@dangerous +@connection` or `+@slow` (CLIENT
 *     KILL's categories on Redis 7.4 are @admin @slow @dangerous @connection; read with COMMAND INFO client|kill).
 *
 * Which files: COVERED lists every production / app ACL definition (each must exist and yield the users it is expected to
 * define: fails closed if a file moved or its format changed). Every other tracked file is scanned for an ACL definition
 * (an ACL-file `user <name> on|off` line, a compose `- --user` item, a `'--user', '<name>', 'on'|'off'` argument list, an
 * `ACL SETUSER`, a `redis-server ... --user` command line); one that is neither COVERED nor in the reviewed CI_ONLY list is a
 * failure, so a new deploy file or script cannot define Redis users unseen. Tests (`*.test.*`, `*.spec.*`) are not
 * definitions (they build forbidden ACLs on purpose). Markdown is documentation, not configuration.
 *
 *   node tools/check-redis-acl-no-client-kill.cjs [repo root]
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

/** Production / app ACL definitions: path, how to read it, and the users it must define. */
const COVERED = Object.freeze([
  { file: 'packages/rab-docker/docker-compose.production.yml', kind: 'compose', users: ['default', 'crewflow', 'healthcheck'] },
  // The production stack without the bundled database (#446): docker-compose.production.yml minus the db service, the same
  // Redis command line (scripts/compose-external-db.cjs keeps the two equal), so it is read and held to the same rule.
  { file: 'packages/rab-docker/docker-compose.external-db.yml', kind: 'compose', users: ['default', 'crewflow', 'healthcheck'] },
  { file: 'packages/rab-docker/env/redis-users.acl.example', kind: 'aclfile', users: ['default', 'crewflow', 'healthcheck', 'ops'] },
  { file: 'packages/rab-docker/digitalocean/env/redis-users.acl.example', kind: 'aclfile', users: ['default', 'crewflow', 'healthcheck', 'ops'] },
  // The staging image rehearsal writes the app ACL file it runs with (APP_PERMS is substituted into the user lines).
  { file: 'packages/rab-docker/staging/rehearsal/run-image-rehearsal.cjs', kind: 'script', users: ['default', 'crewflow', 'healthcheck', 'ops'] },
]);

/** Reviewed files that define Redis users but are CI-only, never production or the app. */
const CI_ONLY = Object.freeze({
  'packages/rab-docker/scripts/ci-restricted-redis.cjs':
    'CI-only ciaudit / citest users of ci-worker restricted-redis-acl (citest may CLIENT KILL, owner 2026-12-22 H3 (b)); its crewflow user is read from docker-compose.production.yml, which is COVERED',
});

const SELF = new Set(['tools/check-redis-acl-no-client-kill.cjs', 'tools/check-redis-acl-no-client-kill.test.cjs']);
const TEST_FILE = /\.(?:test|spec|full\.test|ops\.test)\.(?:c|m)?[jt]sx?$/;
const SCANNED_EXT = /\.(?:ya?ml|acl|example|conf|cjs|mjs|js|ts|sh|json|toml)$/;

const DEFINITION_MARKERS = [
  // ACL-file line, also inside a string: `user <name> on|off` followed on the same line by an ACL rule word.
  /(?:^|[\s'"`])user\s+[\w.@${}-]+\s+(?:on|off)\b[^\n]*\s(?:[+-]@\w+|[+-]\w+(?:\|[\w-]+)?|nopass|resetpass|resetkeys|resetchannels|allcommands|nocommands|[#>]\S+)(?=\s|$|['"`])/m,
  /^\s*-\s+['"]?--user['"]?\s*$/m, // compose list item
  /['"]--user['"]\s*,\s*['"][\w.-]+['"]\s*,\s*['"](?:on|off)['"]/, // argument array
  /\bACL\s+SETUSER\b/i,
  /redis-server\b[^\n]*\s--user\s/,
];

/** Rules that decide CLIENT KILL, as Redis applies them (last match wins). Categories from COMMAND INFO client|kill. */
const KILL_CATEGORIES = ['@admin', '@slow', '@dangerous', '@connection'];
function decidesClientKill(token) {
  if (token === 'allcommands' || token === '+@all') return 'grant';
  if (token === 'nocommands' || token === '-@all' || token === 'reset') return 'deny';
  const m = /^([+-])(.+)$/.exec(token);
  if (!m) return null;
  const [, sign, what] = m;
  if (KILL_CATEGORIES.includes(what) || what === 'client' || what === 'client|kill') return sign === '+' ? 'grant' : 'deny';
  return null;
}

/** Problems with one user's ordered ACL rules (pure; exported for the tests). */
function aclRuleProblems(rawRules) {
  const rules = rawRules.map((r) => String(r).trim().toLowerCase()).filter(Boolean);
  const problems = [];
  for (const t of rules) {
    if (t === '+client|kill') problems.push('grants +client|kill');
    if (t === '+client') problems.push('grants +client (the whole CLIENT command, CLIENT KILL included)');
    if (t === '+@admin') problems.push('grants +@admin (CLIENT KILL is an @admin command)');
    if (t === '+@dangerous') problems.push('grants +@dangerous (CLIENT KILL is a @dangerous command)');
  }
  const lastAll = Math.max(rules.lastIndexOf('+@all'), rules.lastIndexOf('allcommands'));
  if (lastAll >= 0) {
    const after = rules.slice(lastAll + 1);
    if (!after.includes('-@admin') || !after.includes('-@dangerous')) problems.push(`grants ${rules[lastAll]} without -@admin and -@dangerous after it`);
  }
  let last = null;
  for (const t of rules) {
    const d = decidesClientKill(t);
    if (d) last = { d, t };
  }
  if (last && last.d === 'grant') problems.push(`CLIENT KILL is granted: ${last.t} is the last rule that decides it (rules apply left to right)`);
  return problems;
}

/** A word that only an ACL rule list contains (a category, all/no commands, or a CLIENT rule). */
const ACL_RULE_WORD = /^(?:[+-]@\w+|allcommands|nocommands|[+-]client(?:\|[\w-]+)?)$/i;
const stripQuotes = (s) => s.trim().replace(/^(['"])(.*)\1$/, '$2');

/** Groups a token stream into users at each `--user` / `user` marker: [{ user, rules }]. */
function groupsFromTokens(tokens, marker) {
  const groups = [];
  let cur = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t === marker && i + 1 < tokens.length) {
      cur = { user: tokens[i + 1], rules: [] };
      groups.push(cur);
      i += 1;
    } else if (cur && marker === '--user' && t.startsWith('--')) {
      cur = null;
    } else if (cur) {
      cur.rules.push(t);
    }
  }
  return groups;
}

/** ACL users in an ACL file (`user <name> <rules...>`; `#` comment lines skipped). */
function parseAclFile(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    const m = /^\s*user\s+(\S+)\s*(.*)$/.exec(line);
    if (m) out.push({ user: m[1], rules: m[2].split(/\s+/).filter(Boolean) });
  }
  return out;
}

/** ACL users on redis-server command lines in a compose file: list items (`- --user`, `- name`, ...) or an inline string. */
function parseCompose(text) {
  const out = [];
  let seq = [];
  let seqIndent = -1;
  const flush = () => {
    if (seq.length) out.push(...groupsFromTokens(seq, '--user'));
    seq = [];
    seqIndent = -1;
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    const item = /^(\s*)-\s+(.*?)\s*$/.exec(line);
    if (item) {
      if (seqIndent >= 0 && item[1].length !== seqIndent) flush(); // another list starts
      seqIndent = item[1].length;
      seq.push(stripQuotes(item[2].replace(/\s+#.*$/, '')));
      continue;
    }
    flush();
    if (/redis-server\b/.test(line) && /\s--user\s/.test(line)) out.push(...groupsFromTokens(line.replace(/^[^:]*:\s*/, '').split(/\s+/).map(stripQuotes), '--user'));
  }
  flush();
  return out;
}

/** ACL users in a script: the string literals of each code line (single-line `const X = '...'` constants substituted). */
function parseScript(text) {
  const lines = text.split(/\r?\n/).filter((l) => !/^\s*(?:\/\/|\*|\/\*|#)/.test(l));
  const consts = {};
  for (const l of lines) {
    const m = /\bconst\s+([A-Z_][A-Z0-9_]*)\s*=\s*(['"`])([^'"`$]*)\2\s*;?\s*$/.exec(l);
    if (m) consts[m[1]] = m[3];
  }
  const out = [];
  for (const l of lines) {
    const literals = [...l.matchAll(/'([^']*)'|"([^"]*)"|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? m[3]);
    if (!literals.length) continue;
    const joined = literals.join(' ').replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (all, name) => consts[name] ?? all);
    const tokens = joined.split(/\s+/).filter(Boolean);
    const marker = tokens.includes('--user') ? '--user' : 'user';
    const first = tokens.indexOf(marker);
    // Only a real user definition (`user <name> on|off ...`), never `redis-cli --user <name> --pass ...`.
    const named = first >= 0 ? groupsFromTokens(tokens.slice(first), marker).filter((g) => /^(?:on|off)$/i.test(g.rules[0] ?? '')) : [];
    const before = first >= 0 ? tokens.slice(0, first) : tokens;
    // A rule list held in a string of its own (e.g. the APP_PERMS constant) is checked on its own too.
    if (before.some((t) => ACL_RULE_WORD.test(t))) out.push({ user: '(a rule list)', rules: before });
    out.push(...named);
  }
  return out;
}

const PARSERS = { aclfile: parseAclFile, compose: parseCompose, script: parseScript };

function trackedFiles(root) {
  const out = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out.split('\0').filter(Boolean);
}

/** Problems across the repository (pure but for file reads; `files` overrides `git ls-files` for the tests). */
function check(root, { files } = {}) {
  const problems = [];
  const covered = [];
  for (const { file, kind, users } of COVERED) {
    const abs = path.join(root, file);
    if (!fs.existsSync(abs)) {
      problems.push(`${file}: not found (a production / app ACL definition this check must read; update COVERED if it moved)`);
      continue;
    }
    const groups = PARSERS[kind](fs.readFileSync(abs, 'utf8'));
    const names = new Set(groups.map((g) => g.user));
    for (const u of users) if (!names.has(u)) problems.push(`${file}: user ${u} not found (the file's format changed, or the parser no longer reads it)`);
    for (const g of groups) for (const p of aclRuleProblems(g.rules)) problems.push(`${file}: user ${g.user}: ${p}`);
    covered.push(`${file} (${groups.length} rule sets)`);
  }
  const known = new Set([...COVERED.map((c) => c.file), ...Object.keys(CI_ONLY), ...SELF]);
  const list = files ?? trackedFiles(root);
  let scanned = 0;
  for (const rel of list) {
    const f = rel.replace(/\\/g, '/');
    if (known.has(f) || TEST_FILE.test(f) || !SCANNED_EXT.test(f) || f.split('/').includes('node_modules')) continue;
    const abs = path.join(root, f);
    let text;
    try {
      if (fs.statSync(abs).size > 2 * 1024 * 1024) continue;
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    scanned += 1;
    if (DEFINITION_MARKERS.some((re) => re.test(text))) {
      problems.push(`${f}: defines Redis ACL users but is not reviewed by this check: add it to COVERED (production / app) or CI_ONLY (CI-only, with the reason) in tools/check-redis-acl-no-client-kill.cjs`);
    }
  }
  if (!scanned) problems.push('no file was scanned for Redis ACL definitions: the file list is broken');
  return { problems, covered, scanned };
}

if (require.main === module) {
  const root = path.resolve(process.argv[2] || path.join(__dirname, '..'));
  let result;
  try {
    result = check(root);
  } catch (e) {
    console.error(`check-redis-acl-no-client-kill: FAILED - ${e.message}`);
    process.exit(1);
  }
  if (result.problems.length) {
    console.error(`check-redis-acl-no-client-kill: FAILED - a production or app Redis ACL may grant CLIENT KILL (only the CI-only citest user may):\n  ${result.problems.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`check-redis-acl-no-client-kill: OK (no production or app ACL grants CLIENT KILL: ${result.covered.join(', ')}; ${result.scanned} other files scanned for ACL definitions)`);
}

module.exports = { aclRuleProblems, parseAclFile, parseCompose, parseScript, check, COVERED, CI_ONLY };
