#!/usr/bin/env node
'use strict';
/**
 * Affected-only server tests on pull requests (CI audit 2026-12-09, owner decision 5).
 *
 *   node tools/ci-affected-tests.cjs --project packages/rab-server --event "$GITHUB_EVENT_NAME" \
 *     --base <sha> --head <sha> --out <file.json> [--max-shards 3] [--target-seconds 1200]
 *
 * Decides how much of one Jest project a CI run executes and writes the decision to --out (JSON) and, when set, to
 * $GITHUB_OUTPUT (mode, shards, shard_count, tests):
 *
 *   full      every test, --max-shards shards. ALWAYS for anything that is not a pull request (push to main, the nightly
 *             schedule, a manual run), and on a pull request whenever ANY changed path is not provably selectable (rules
 *             below). Fail closed: an unknown kind of change runs everything.
 *   affected  pull request whose every relevant change is a .ts source file of the project, added or modified. Runs the
 *             tests Jest's dependency graph relates to those files (`--findRelatedTests`), PLUS every spec that reads
 *             files or spawns processes at run time (the static "architecture" scans, migration-directory readers,
 *             CLI/child-process suites, and the specs importing test code that does so; test code is found by name
 *             AND by the import graph, see testCodeFiles): a static import graph cannot see those dependencies, so
 *             they always run. Shards: enough for --target-seconds each, at most
 *             --max-shards, never more than the number of tests.
 *   none      pull request with no relevant change to this project (only possible when every changed path is ignorable).
 *
 * A changed path is SELECTABLE when: status A or M (a deletion or rename runs everything), under <project>/src/, a .ts
 * file and not a .d.ts, not under src/database/ (migrations, RLS, boot checks: the test database itself is built from
 * them), and not a file the project's jest.config.ts names (globalSetup, setupFiles, testEnvironment, mappers).
 * A changed path is IGNORABLE when it is under a client package no server or worker code can import (rab-front,
 * rab-mobile, rab-website, rab-e2e-testing) AND no run-time file reader (the test-code set above) names that package
 * (a spec that reads its files has to name it). Anything else (root manifests, yarn.lock, rab-shared, rab-emails, rab-docker, rab-worker,
 * tools/, .github/, docs, a .json/.sql/.cjs/.md file inside the project) → full.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const IGNORABLE_PACKAGES = ['rab-front', 'rab-mobile', 'rab-website', 'rab-e2e-testing'];
// File-system reads, child processes, and imports/requires of a COMPUTED path (Jest's dependency graph already follows
// literal `import('x')` / `require('x')`). `exec(` only as a bare call: `re.exec(` is a RegExp, not a process.
// Over-matching is the safe direction (an extra input only adds tests), so the fs and TypeScript-compiler entry points
// are listed broadly, with their promise and callback forms.
const DYNAMIC_ACCESS =
  /\b(readFileSync|readFile|readdirSync|readdir|opendirSync|opendir|statSync|stat|lstatSync|lstat|readlinkSync|readlink|realpathSync|existsSync|accessSync|access|globSync|createReadStream|spawn|spawnSync|execFile|execFileSync|execSync|fork|createProgram|createSourceFile)\s*\(|(?<![.\w])exec\s*\(|child_process|fs\/promises|fs\.promises|ts-morph|fast-glob|\bglob\s*\(|require\.resolve\s*\(|\brequire\s*\(\s*[^'"`\s)]|\bimport\s*\(\s*[^'"`\s)]/;
// Relative module references: import/export ... from, side-effect and dynamic import, require, jest.mock & co.
const RELATIVE_REFERENCE =
  /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|\bjest\.(?:mock|doMock|unmock|requireActual|requireMock)\s*\(\s*)(['"`])(\.{1,2}\/[^'"`]+)\1/g;

function parseArgs(argv) {
  const o = { maxShards: 3, targetSeconds: 1200 };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--project') o.project = v;
    else if (k === '--event') o.event = v;
    else if (k === '--base') o.base = v;
    else if (k === '--head') o.head = v;
    else if (k === '--out') o.out = v;
    else if (k === '--max-shards') o.maxShards = Number(v);
    else if (k === '--target-seconds') o.targetSeconds = Number(v);
    else if (k === '--changes') o.changes = v; // test seam: a file of "<status>\t<path>" lines instead of git diff
    else throw new Error(`unknown argument ${k}`);
    i += 1;
  }
  if (!o.project || !o.event || !o.out) throw new Error('--project, --event and --out are required');
  if (!Number.isInteger(o.maxShards) || o.maxShards < 1) throw new Error('--max-shards must be a positive integer');
  if (!(o.targetSeconds > 0)) throw new Error('--target-seconds must be positive');
  return o;
}

/** "<status>\t<path>" lines → [{status, path}]. --no-renames: a rename is a D plus an A. */
function parseNameStatus(text) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [status, ...rest] = l.split('\t');
      return { status: status.charAt(0), path: rest.join('\t').split('\\').join('/') };
    });
}

/** The '<rootDir>/...' files a jest.config.ts names: a change to one of them changes how EVERY test runs. */
function jestConfigFiles(projectDir) {
  const out = new Set();
  for (const name of ['jest.config.ts', 'jest.config.js', 'jest.config.cjs']) {
    const p = path.join(projectDir, name);
    if (!fs.existsSync(p)) continue;
    for (const m of fs.readFileSync(p, 'utf8').matchAll(/<rootDir>\/([^'"`]+)/g)) {
      const rel = m[1].replace(/\.[cm]?[tj]s$/, '');
      out.add(`${projectDir}/${rel}`.split('\\').join('/'));
    }
  }
  return out;
}

function walk(dir, files = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, files);
    else files.push(p.split(path.sep).join('/'));
  }
  return files;
}

/** Classifies every changed path. Returns { selectable[], fullReasons[], ignored[] }. */
function classify(changes, projectDir, srcText) {
  const project = projectDir.split('\\').join('/').replace(/\/$/, '');
  const configFiles = jestConfigFiles(project);
  const selectable = [];
  const fullReasons = [];
  const ignored = [];
  for (const { status, path: p } of changes) {
    const top = IGNORABLE_PACKAGES.find((pkg) => p.startsWith(`packages/${pkg}/`));
    if (top) {
      if (srcText.includes(top)) fullReasons.push(`${p}: ${project}/src mentions ${top}`);
      else ignored.push(p);
      continue;
    }
    if (!p.startsWith(`${project}/src/`)) {
      fullReasons.push(`${p}: outside ${project}/src`);
      continue;
    }
    if (status !== 'A' && status !== 'M') {
      fullReasons.push(`${p}: status ${status} (a deletion or rename runs everything)`);
      continue;
    }
    if (!p.endsWith('.ts') || p.endsWith('.d.ts')) {
      fullReasons.push(`${p}: not a .ts source file`);
      continue;
    }
    if (p.startsWith(`${project}/src/database/`)) {
      fullReasons.push(`${p}: under src/database (the test database is built from it)`);
      continue;
    }
    if (configFiles.has(p.replace(/\.ts$/, ''))) {
      fullReasons.push(`${p}: named by jest.config`);
      continue;
    }
    selectable.push(p);
  }
  return { selectable, fullReasons, ignored };
}

const NAMED_TEST_FILE = /\.spec\.ts$|\/__tests__\/|\/__mocks__\/|\/helpers?\/|\.helpers?\.ts$|\.fixtures?\.ts$/;

/**
 * Which source files are test code, found by name AND by the import graph, so a helper nobody named "*.helper.ts" is
 * still found:
 *   - every spec and every file whose name or folder marks it as test code (NAMED_TEST_FILE);
 *   - every other file whose importers are all test code (repeated until nothing changes): a module only tests use;
 *   - every other file no source file imports (an entry point, or a module referenced in a way this parse cannot see).
 *     Jest resolves those itself, so as a --findRelatedTests input one selects exactly the specs that really import it.
 * A runtime module (imported by at least one runtime module) is not test code, so a runtime file reader such as a
 * storage driver does not pull in every test that boots the app.
 */
function testCodeFiles(projectDir) {
  const files = walk(path.join(projectDir, 'src')).filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'));
  const known = new Set(files);
  const resolve = (from, spec) => {
    const base = path.posix.join(path.posix.dirname(from), spec);
    for (const c of [base, `${base}.ts`, `${base}/index.ts`, base.replace(/\.[cm]?js$/, '.ts')]) if (known.has(c)) return c;
    return null;
  };
  const importers = new Map(files.map((f) => [f, new Set()]));
  const texts = new Map();
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    texts.set(f, text);
    for (const m of text.matchAll(RELATIVE_REFERENCE)) {
      const target = resolve(f, m[2]);
      if (target && target !== f) importers.get(target).add(f);
    }
  }
  const test = new Set(files.filter((f) => NAMED_TEST_FILE.test(f)));
  for (let changed = true; changed; ) {
    changed = false;
    for (const f of files) {
      if (test.has(f)) continue;
      const by = importers.get(f);
      if (by.size > 0 && [...by].every((i) => test.has(i))) {
        test.add(f);
        changed = true;
      }
    }
  }
  const unimported = files.filter((f) => !test.has(f) && importers.get(f).size === 0);
  return { test: [...test], unimported, texts };
}

/** Test code (see testCodeFiles) that reads files or spawns processes at run time (see the header). */
function dynamicAccessFiles(projectDir) {
  const { test, unimported, texts } = testCodeFiles(projectDir);
  return [...new Set([...test, ...unimported])]
    .filter((f) => DYNAMIC_ACCESS.test(withoutComments(texts.get(f))))
    .sort();
}

/**
 * Drops comments that START a line: block comments and // lines (prose like "import (first)" is not a dynamic import).
 * Only line-leading ones, so a string such as 'src/**' + '/*.ts' inside code can never open a "comment" that hides code.
 */
function withoutComments(text) {
  return text.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '').replace(/^[ \t]*\/\/.*$/gm, '');
}

function listRelatedTests(projectDir, files) {
  if (!files.length) return [];
  const jestBin = require.resolve('jest/bin/jest');
  const rel = files.map((f) => path.relative(projectDir, f));
  const out = execFileSync(process.execPath, [jestBin, '--listTests', '--json', '--findRelatedTests', ...rel], {
    cwd: projectDir,
    encoding: 'utf8',
    maxBuffer: 64 << 20,
    env: { ...process.env, NODE_OPTIONS: process.env.NODE_OPTIONS || '--max-old-space-size=2048' },
  });
  const start = out.indexOf('[');
  const tests = JSON.parse(out.slice(start));
  return tests.map((t) => path.relative(projectDir, t).split(path.sep).join('/')).sort();
}

function shardCount(tests, projectDir, maxShards, targetSeconds) {
  if (!tests.length) return 1;
  let timings = {};
  try {
    timings = JSON.parse(fs.readFileSync(path.join(projectDir, 'jest-shard-timings.json'), 'utf8')).files || {};
  } catch {
    timings = {};
  }
  const known = Object.values(timings).filter((v) => typeof v === 'number').sort((a, b) => a - b);
  const median = known.length ? known[Math.floor(known.length / 2)] : 10;
  const seconds = tests.reduce((s, t) => s + (typeof timings[t] === 'number' ? timings[t] : median), 0);
  return Math.max(1, Math.min(maxShards, tests.length, Math.ceil(seconds / targetSeconds)));
}

function decide(o, deps = {}) {
  const project = o.project.split('\\').join('/').replace(/\/$/, '');
  const full = (reasons) => ({ mode: 'full', shards: o.maxShards, reasons, inputs: [], tests: [] });
  if (o.event !== 'pull_request') return full([`event ${o.event}: everything runs`]);
  let changesText;
  if (o.changes) changesText = fs.readFileSync(o.changes, 'utf8');
  else {
    if (!o.base || !o.head) return full(['no base/head: everything runs']);
    changesText = execFileSync('git', ['diff', '--name-status', '--no-renames', o.base, o.head], { encoding: 'utf8', maxBuffer: 64 << 20 });
  }
  const changes = parseNameStatus(changesText);
  if (!changes.length) return full(['no changed paths found (unexpected): everything runs']);
  // Only a spec or helper that reads files at run time can depend on a client package's files, and it has to name it.
  const dynamic = (deps.dynamicAccessFiles || dynamicAccessFiles)(project);
  const srcText = dynamic.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const { selectable, fullReasons, ignored } = classify(changes, project, srcText);
  if (fullReasons.length) return { ...full(fullReasons), ignored };
  if (!selectable.length) return { mode: 'none', shards: 1, reasons: ['no relevant change to this project'], inputs: [], tests: [], ignored };
  const inputs = [...new Set([...selectable, ...dynamic])].sort();
  const tests = (deps.listRelatedTests || listRelatedTests)(project, inputs);
  if (!tests.length) return { mode: 'none', shards: 1, reasons: ['no test relates to the changed files'], inputs, tests, ignored, selectable, dynamicCount: dynamic.length };
  const shards = shardCount(tests, project, o.maxShards, o.targetSeconds);
  return { mode: 'affected', shards, reasons: [`${selectable.length} changed source file(s)`], inputs, tests, ignored, selectable, dynamicCount: dynamic.length };
}

/**
 * The form `--findRelatedTests` needs when it reaches Jest through `nx run rab-server:test`: posix paths relative to the
 * WORKSPACE root. The @nx/jest executor runs Jest with cwd = the workspace root, and Jest resolves each related path
 * against config.cwd (that cwd), not against the project's rootDir. A project-relative `src/...` therefore names a file
 * that doesn't exist, no test relates to it, and Jest exits 1 with "No tests found" (#410's ci-server, all shards).
 * (listRelatedTests is different: it runs Jest itself with cwd = the project dir, so it passes project-relative paths.)
 */
function workspaceRelative(files, workspaceRoot) {
  return files.map((f) => path.relative(workspaceRoot, path.resolve(workspaceRoot, f)).split(path.sep).join('/'));
}

function main(argv) {
  const o = parseArgs(argv);
  const d = decide(o);
  const result = { ...d, inputs: workspaceRelative(d.inputs, path.resolve(__dirname, '..')) };
  fs.writeFileSync(o.out, `${JSON.stringify(result, null, 2)}\n`);
  const lines = [
    `mode=${d.mode}`,
    `shard_count=${d.shards}`,
    `shards=${JSON.stringify(Array.from({ length: d.shards }, (_, i) => i + 1))}`,
    `tests=${d.tests.length}`,
  ];
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  process.stdout.write(`${lines.join('\n')}\n`);
  for (const r of d.reasons.slice(0, 20)) process.stdout.write(`  reason: ${r}\n`);
  if (d.reasons.length > 20) process.stdout.write(`  reason: ... and ${d.reasons.length - 20} more\n`);
  if (d.ignored && d.ignored.length) process.stdout.write(`  ignored (client packages): ${d.ignored.length}\n`);
  if (d.mode === 'affected') process.stdout.write(`  related tests: ${d.tests.length} (inputs: ${d.selectable.length} changed + ${d.dynamicCount} run-time file readers)\n`);
  return 0;
}

if (require.main === module) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    process.stderr.write(`ci-affected-tests: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}

module.exports = { parseNameStatus, classify, decide, dynamicAccessFiles, testCodeFiles, shardCount, jestConfigFiles, workspaceRelative, DYNAMIC_ACCESS };
