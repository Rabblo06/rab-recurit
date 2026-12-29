#!/usr/bin/env node
'use strict';
/**
 * Step 6 (owner rule "never flush Redis broadly"): fail CI if FLUSHALL or FLUSHDB appears in non-test code anywhere in the
 * repository. A whole-database flush would delete BullMQ jobs and schedulers, rate-limit state, MFA / step-up state and every
 * cache at once. Clearing a cache is `cache:flush <namespace>` (rab-server cache-flush.ts): SCAN over one allow-listed
 * namespace, never a database-wide command.
 *
 * A TRIPWIRE for accidental use, not a barrier (a determined author can build the command name at runtime). The barrier is
 * the image compose's Redis ACL (`-flushall -flushdb`) and code review.
 *
 * Scanned: every .ts/.tsx/.js/.cjs/.mjs/.sh/.ps1/.yml/.yaml/.json/.toml/.conf/.acl/.py file and every Dockerfile under
 * packages/ and tools/ and .github/,
 * except node_modules / build output and test code: *.spec.* / *.test.* files and __tests__/, test/ and tests/ directories
 * (integration suites flush their own dedicated, disposable Redis index).
 * What fails (case-insensitive; comment lines starting with //, * or # and inline block comments are skipped so
 * documentation may name the rule):
 *   - JS/TS: a member access (`.flushall`, `?.flushdb`, with or without the call on the same line) or the command as a
 *     string literal on its own (`'FLUSHALL'`,
 *     `"flushdb"`, a template literal), which is how call() / sendCommand() / a Command object would issue it;
 *   - shell, YAML, Redis config, Python: the word anywhere on a non-comment line (`redis-cli FLUSHALL`, a compose command),
 *     except an ACL denial token (`-flushall`, `-flushdb`, e.g. redis-users.acl.example).
 * A JS string that merely mentions the words in a sentence (a gate's refusal message listing the denied commands) passes.
 *
 *   node tools/check-no-redis-flushall.cjs [repo root]
 */
const fs = require('node:fs');
const path = require('node:path');

const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-esm', 'dist-cjs', 'coverage', '.nx', '.git', 'build', '.next', '.expo', 'Pods', 'DerivedData', '__tests__', 'test', 'tests', '.dart_tool']);
const EXT = /\.(?:c|m)?[jt]sx?$|\.(?:sh|ps1|ya?ml|json|toml|conf|acl|py)$|^Dockerfile(?:\.[\w.-]+)?$/;
const TEST_FILE = /\.(?:spec|test|e2e-spec)\.[^.]+$/;
const WORD = /flush(?:all|db)/gi;
const JS_CALL = /\.\s*flush(?:all|db)\b|(['"`])flush(?:all|db)\1/i;
const JS_FILE = /\.(?:c|m)?[jt]sx?$/;
const COMMENT_LINE = /^\s*(?:\/\/|\*|\/\*|#)/;
/** Inline block comments are removed first, so `/* note *\/ await redis.flushall()` is still seen. */
const INLINE_BLOCK_COMMENT = /\/\*.*?\*\//g;

/** Problems in one file's text (pure; exported for the tests). `kind` is 'js' or 'other'. Each is `line N`, never content. */
function scanText(text, kind = 'js') {
  const problems = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = kind === 'js' ? raw.replace(INLINE_BLOCK_COMMENT, ' ') : raw;
    if (COMMENT_LINE.test(line)) return;
    if (kind === 'js') {
      if (JS_CALL.test(line)) problems.push(`line ${i + 1}`);
      return;
    }
    for (const m of line.matchAll(WORD)) {
      if (line[m.index - 1] === '-') continue; // ACL denial: -flushall / -flushdb
      problems.push(`line ${i + 1}`);
      return;
    }
  });
  return problems;
}

function* sourceFiles(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) yield* sourceFiles(path.join(dir, e.name));
    } else if (EXT.test(e.name) && !TEST_FILE.test(e.name) && !e.name.endsWith('.d.ts')) {
      yield path.join(dir, e.name);
    }
  }
}

function check(root) {
  const problems = [];
  let files = 0;
  for (const top of ['packages', 'tools', '.github']) {
    for (const file of sourceFiles(path.join(root, top))) {
      if (path.resolve(file) === path.resolve(__filename)) continue; // this guard names the words it looks for
      files += 1;
      for (const p of scanText(fs.readFileSync(file, 'utf8'), JS_FILE.test(file) ? 'js' : 'other')) problems.push(`${path.relative(root, file).replace(/\\/g, '/')}: ${p}`);
    }
  }
  return { problems, files };
}

if (require.main === module) {
  const root = path.resolve(process.argv[2] || path.join(__dirname, '..'));
  const { problems, files } = check(root);
  if (problems.length) {
    console.error(`check-no-redis-flushall: FAILED - FLUSHALL / FLUSHDB in non-test code (use cache:flush <namespace>):\n  ${problems.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`check-no-redis-flushall: OK (${files} files, no FLUSHALL / FLUSHDB outside tests)`);
}

module.exports = { scanText, check };
