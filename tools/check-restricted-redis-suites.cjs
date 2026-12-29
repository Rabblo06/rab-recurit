#!/usr/bin/env node
'use strict';
/**
 * Owner answers 2026-12-19 (R1/R2/R7) and 2026-12-21: every rab-server / rab-worker test suite that talks to the real Redis
 * runs in ci-worker's `restricted-redis-acl` job too, as the RESTRICTED `crewflow` ACL user, so a new Redis caller (Phase B's
 * session cache, a new limiter, a new queue) cannot reach production having only ever run as an unrestricted user. That job
 * selects its suites with two fixed path regexes (`worker='...'` and `server='...'` in the step "Queue, QueueEvents,
 * rate-limiter, scheduler and cache:flush suites as the restricted crewflow user" of .github/workflows/ci-worker.yaml).
 * This check fails when a real-Redis suite is missing from its package's regex. There is no exception list: a suite that
 * cannot run as `crewflow` is the owner's decision, not this file's.
 *
 * A REAL-Redis suite is a *.spec.ts file under packages/rab-server/src or packages/rab-worker/src that jest runs by default
 * (not under __tests__/load/ or, in rab-worker, __tests__/pdf-equality/: the jest configs' testPathIgnorePatterns) and that
 * itself opens, or helps open, a connection to the Redis the job points REDIS_URL at:
 *   1. it imports the shared test-Redis helper (`helpers/test-redis` in rab-server, `helpers/test-redis-admin` in rab-worker),
 *      which exists only for suites that run against that Redis; or
 *   2. it constructs `new Redis(...)` / `new IORedis(...)` whose FIRST argument is the job's Redis: `process.env.REDIS_URL`,
 *      `process.env.TEST_REDIS_URL`, a bare `REDIS_URL` / `TEST_REDIS_URL` binding (the suites copy the env value into one),
 *      `<x>.get('REDIS_URL')` (the EnvironmentService value) or `testRedisAdminUrl()`. BullMQ Queue / Worker / QueueEvents
 *      are built on such a client, so they are covered by this rule.
 * Not counted (they never reach the job's Redis through the test's own client): unit specs that mock ioredis or build a
 * client with no URL / an options object, a client on a deliberately dead address (`'redis://127.0.0.1:1'`, `{ port: 1 }`),
 * a separate disposable Redis (the OOM Redis of audit-ship-durable / redis-oom-outbox-fallback), any other first argument
 * (`new Redis(url)` in a child-process script), comment lines, and suites that reach Redis only through
 * the application's own clients (an AppModule boot). The rule is deliberately narrow; widening it is a reviewed change here.
 *
 * Matching follows jest: `--testFile` becomes testPathPattern, an unanchored, case-insensitive regex tested against the
 * file's path (here the repo-relative path, a suffix of the absolute one jest sees); the worker regex selects among rab-worker's files only, the server regex among rab-server's. Fails closed:
 * a missing workflow, step, or regex line, or a regex that does not compile, is a failure, never "nothing to check".
 *
 *   node tools/check-restricted-redis-suites.cjs [repo root]
 */
const fs = require('node:fs');
const path = require('node:path');

const WORKFLOW = '.github/workflows/ci-worker.yaml';
const JOB = 'restricted-redis-acl:';
const STEP = '- name: Queue, QueueEvents, rate-limiter, scheduler and cache:flush suites as the restricted crewflow user';
const PACKAGES = [
  { name: 'rab-worker', variable: 'worker', dir: 'packages/rab-worker/src', ignore: ['/__tests__/load/', '/__tests__/pdf-equality/'] },
  { name: 'rab-server', variable: 'server', dir: 'packages/rab-server/src', ignore: ['/__tests__/load/'] },
];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-esm', 'dist-cjs', 'coverage', '.nx']);
const SPEC_FILE = /\.spec\.ts$/;

const HELPER_IMPORT = /\bfrom\s+['"][^'"]*\/helpers\/test-redis(?:-admin)?['"]|\brequire\(\s*['"][^'"]*\/helpers\/test-redis(?:-admin)?['"]\s*\)/;
const REDIS_ARG = String.raw`(?:process\.env\.(?:TEST_)?REDIS_URL\b|(?:TEST_)?REDIS_URL\b|[\w.]+\.get\(\s*['"]REDIS_URL['"]\s*\)|testRedisAdminUrl\(\s*\))`;
const NEW_CLIENT = new RegExp(String.raw`\bnew\s+(?:IORedis|Redis)\s*(?:<[^>()]*>)?\s*\(\s*${REDIS_ARG}`);
const COMMENT_LINE = /^\s*(?:\/\/|\*|\/\*)/;
const INLINE_BLOCK_COMMENT = /\/\*.*?\*\//g;

/** Why a spec file's text counts as a real-Redis suite, or null (pure; exported for the tests). */
function realRedisReason(text) {
  const lines = text.split(/\r?\n/).map((raw) => raw.replace(INLINE_BLOCK_COMMENT, ' ')).filter((line) => !COMMENT_LINE.test(line));
  if (lines.some((line) => HELPER_IMPORT.test(line))) return 'imports the test-Redis helper';
  if (lines.some((line) => NEW_CLIENT.test(line))) return 'opens a client on REDIS_URL';
  return null;
}

/** The value of `<variable>='...'` inside the restricted step of ci-worker.yaml's restricted-redis-acl job. Throws if absent. */
function readRegexes(workflowText) {
  const lines = workflowText.split(/\r?\n/);
  const job = lines.findIndex((l) => l.trim() === JOB);
  if (job < 0) throw new Error(`job ${JOB.slice(0, -1)} not found in ${WORKFLOW}`);
  const jobIndent = lines[job].search(/\S/);
  let end = lines.length;
  for (let i = job + 1; i < lines.length; i += 1) {
    if (lines[i].trim() && lines[i].search(/\S/) <= jobIndent) {
      end = i;
      break;
    }
  }
  const step = lines.findIndex((l, i) => i > job && i < end && l.trim() === STEP);
  if (step < 0) throw new Error(`step "${STEP.slice(8)}" not found in job ${JOB.slice(0, -1)}`);
  const stepIndent = lines[step].search(/\S/);
  let stepEnd = end;
  for (let i = step + 1; i < end; i += 1) {
    if (lines[i].trim() && lines[i].search(/\S/) <= stepIndent) {
      stepEnd = i;
      break;
    }
  }
  const out = {};
  for (const { variable } of PACKAGES) {
    const found = [];
    const assignment = new RegExp(`^\\s*${variable}='([^']+)'\\s*$`);
    for (let i = step + 1; i < stepEnd; i += 1) {
      const m = assignment.exec(lines[i]);
      if (m) found.push(m[1]);
    }
    if (found.length !== 1) throw new Error(`expected exactly one ${variable}='...' line in that step, found ${found.length}`);
    try {
      out[variable] = new RegExp(found[0], 'i'); // jest's testPathPattern is case-insensitive
    } catch (e) {
      throw new Error(`${variable} regex does not compile: ${e.message}`);
    }
  }
  return out;
}

function* specFiles(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) yield* specFiles(path.join(dir, e.name));
    } else if (SPEC_FILE.test(e.name)) {
      yield path.join(dir, e.name);
    }
  }
}

/** Every real-Redis suite per package, and those its package's regex does not select. */
function check(root) {
  const workflowPath = path.join(root, WORKFLOW);
  if (!fs.existsSync(workflowPath)) throw new Error(`${WORKFLOW} not found`);
  const regexes = readRegexes(fs.readFileSync(workflowPath, 'utf8'));
  const suites = [];
  const missing = [];
  for (const pkg of PACKAGES) {
    const base = path.join(root, pkg.dir);
    if (!fs.existsSync(base)) throw new Error(`${pkg.dir} not found`);
    for (const file of specFiles(base)) {
      const rel = path.relative(root, file).replace(/\\/g, '/');
      if (pkg.ignore.some((p) => `/${rel}`.includes(p))) continue;
      const reason = realRedisReason(fs.readFileSync(file, 'utf8'));
      if (!reason) continue;
      suites.push(rel);
      // Jest tests the absolute path; the repo-relative path is its suffix, so a checkout directory's name cannot match.
      if (!regexes[pkg.variable].test(`/${rel}`)) missing.push(`${rel} (${pkg.name}, ${reason}): add it to ${pkg.variable}='...'`);
    }
  }
  if (!suites.length) throw new Error('no real-Redis suite found at all: the detection or the paths are broken');
  return { suites, missing };
}

if (require.main === module) {
  const root = path.resolve(process.argv[2] || path.join(__dirname, '..'));
  let result;
  try {
    result = check(root);
  } catch (e) {
    console.error(`check-restricted-redis-suites: FAILED - ${e.message}`);
    process.exit(1);
  }
  if (result.missing.length) {
    console.error(
      `check-restricted-redis-suites: FAILED - real-Redis suites that ci-worker's restricted-redis-acl job does not run as the restricted crewflow user (${WORKFLOW}):\n  ${result.missing.join('\n  ')}`,
    );
    process.exit(1);
  }
  console.log(`check-restricted-redis-suites: OK (${result.suites.length} real-Redis suites, all run as the restricted crewflow user)`);
}

module.exports = { realRedisReason, readRegexes, check };
