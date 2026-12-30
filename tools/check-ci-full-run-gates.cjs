#!/usr/bin/env node
'use strict';
/**
 * CI capacity (owner 2026-12-27 22:40): "Drafts run light tests, and the full suite runs before a PR goes ready."
 *
 * A draft pull request without the `ci-full` label is a LIGHT run: ci-e2e, ci-server, ci-worker (since CI speed Step 2) and
 * ci-pdf-equality skip their heavy suites. This check proves, from the workflow files themselves, that such a skip can never turn into a passing required
 * gate on a ready pull request (or on main, the nightly schedule or a manual run):
 *
 *   1. .github/workflows/changed-files.yaml computes `full`, and its step answers 'false' ONLY for a pull_request event on a
 *      draft without the ci-full label. The step's own shell is executed here for every combination (and for missing or
 *      unexpected values, which must be a full run). The output is wired through the job and the workflow_call outputs.
 *   2. Each gated workflow (ci-e2e, ci-server, ci-worker, ci-pdf-equality) is triggered on ready_for_review and labeled as well as
 *      opened/synchronize/reopened, so marking a light draft ready (or adding ci-full) starts its full run.
 *   3. Each gate job always runs (`if: always()`, no continue-on-error anywhere in it) and depends on `changed`.
 *   4. Each gate's own Python is executed here with synthetic `needs` results: a light run with something to run FAILS
 *      whether its suites were skipped or not; a missing or malformed `full` FAILS; a full run passes only when every
 *      suite succeeded; nothing to run passes in both modes.
 *   5. Each heavy job's `if:` requires full == 'true' (what actually saves the capacity on a draft).
 *
 * CI speed Step 2 (owner 2026-12-28) adds, for these four and for ci-security:
 *   6. The gate's `if:` is exactly always(), never `!cancelled()` (in a cancelled run that gate would be "skipped", and
 *      branch protection counts a skipped required check as passing; always() runs it and it fails). A required gate workflow has no paths/paths-ignore on pull_request (a required check that never starts
 *      blocks the merge), and cancels in progress only on pull_request: a push to main is grouped by its own commit.
 *   8. Every workflow in the folder (review I-5 / L-1): one with a pull_request trigger cancels in progress only on
 *      pull_request, and groups a push by its commit when it has a push trigger; no workflow path-filters its push trigger
 *      (owner rule: nothing skipped on main).
 *   7. ci-security: CodeQL, rls-coverage and image-gate are skipped only on a pull_request whose `changes` succeeded and
 *      whose output for that job (code, rls, image_paths) is exactly 'false' (each job's `if:` is checked verbatim), and the
 *      gate's Python, run here, accepts that skip and nothing else (push, schedule, dispatch, a failed filter, a missing
 *      output or any other job skipped all FAIL).
 *
 * Fails closed: a missing file, job, step or expression is a failure, never "nothing to check". Node built-ins plus the
 * real YAML parser (`yaml`, a root devDependency installed by yarn-install); python3 and bash run the extracted scripts.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const FULL = "needs.changed.outputs.full == 'true'";
// Exactly always(): `!cancelled()` would leave a cancelled run's gate "skipped", which branch protection counts as passing.
const GATE_IFS = ['always()'];
const PR_ONLY_CANCEL = "${{ github.event_name == 'pull_request' }}";
const MAIN_BY_COMMIT = "github.event_name == 'push' && github.sha";
const REQUIRED_TYPES = ['opened', 'synchronize', 'reopened', 'ready_for_review', 'labeled'];
const GATED = {
  'ci-e2e.yaml': { gate: 'ci-e2e gate', heavy: ['web-mocked', 'web-isolated', 'web-ai-visual', 'web-live', 'web-live-shards'] },
  'ci-server.yaml': { gate: 'ci-server gate', heavy: ['prepare', 'test', 'test-search-path-trap'] },
  'ci-pdf-equality.yaml': { gate: 'ci-pdf-equality gate', heavy: ['pdf-equality'] },
  'ci-worker.yaml': { gate: 'ci-worker gate', heavy: ['prepare', 'test', 'phase-d', 'test-search-path-trap', 'restricted-redis-acl'] },
};

function loadYaml() {
  try {
    return require('yaml');
  } catch (error) {
    throw new Error(`the YAML parser is not installed (run yarn install): ${error.message}`);
  }
}

function readWorkflow(dir, file) {
  const p = path.join(dir, file);
  if (!fs.existsSync(p)) throw new Error(`${file}: missing`);
  return loadYaml().parse(fs.readFileSync(p, 'utf8'));
}

/** Runs the changed-files `mode` step's shell with the given env; returns the `full` value it wrote. */
function runModeStep(script, env) {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ci-full-')), 'out');
  fs.writeFileSync(out, '');
  const r = spawnSync('bash', ['-c', script], { env: { PATH: process.env.PATH, ...env, GITHUB_OUTPUT: out }, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`changed-files mode step exited ${r.status}: ${r.stderr}`);
  const lines = fs.readFileSync(out, 'utf8').split('\n').filter((l) => l.startsWith('full='));
  if (lines.length !== 1) throw new Error(`changed-files mode step wrote ${lines.length} full= lines`);
  return lines[0].slice('full='.length);
}

function checkChangedFiles(dir, problems) {
  const wf = readWorkflow(dir, 'changed-files.yaml');
  const outValue = wf?.on?.workflow_call?.outputs?.full?.value;
  if (outValue !== '${{ jobs.filter.outputs.full }}') problems.push(`changed-files.yaml: workflow_call output full is ${JSON.stringify(outValue)}`);
  const job = wf?.jobs?.filter;
  if (!job) return problems.push('changed-files.yaml: no filter job');
  if (job.outputs?.full !== '${{ steps.mode.outputs.full }}') problems.push(`changed-files.yaml: filter job output full is ${JSON.stringify(job.outputs?.full)}`);
  const steps = (job.steps || []).filter((s) => s.id === 'mode');
  if (steps.length !== 1) return problems.push(`changed-files.yaml: ${steps.length} steps with id mode`);
  const step = steps[0];
  if (step.if !== undefined) problems.push('changed-files.yaml: the mode step must always run (it has an if:)');
  if (step['continue-on-error'] !== undefined || job['continue-on-error'] !== undefined) problems.push('changed-files.yaml: continue-on-error on the mode step or the filter job');
  const wantEnv = {
    EVENT: '${{ github.event_name }}',
    DRAFT: '${{ github.event.pull_request.draft }}',
    CI_FULL: "${{ contains(github.event.pull_request.labels.*.name, 'ci-full') }}",
  };
  for (const [k, v] of Object.entries(wantEnv)) {
    if (step.env?.[k] !== v) problems.push(`changed-files.yaml: mode step env ${k} is ${JSON.stringify(step.env?.[k])}, expected ${v}`);
  }
  if (typeof step.run !== 'string') return problems.push('changed-files.yaml: the mode step has no run script');
  const cases = [
    [{ EVENT: 'pull_request', DRAFT: 'true', CI_FULL: 'false' }, 'false'],
    [{ EVENT: 'pull_request', DRAFT: 'true', CI_FULL: 'true' }, 'true'],
    [{ EVENT: 'pull_request', DRAFT: 'false', CI_FULL: 'false' }, 'true'],
    [{ EVENT: 'pull_request', DRAFT: '', CI_FULL: 'false' }, 'true'],
    [{ EVENT: 'pull_request', DRAFT: 'TRUE', CI_FULL: 'false' }, 'true'],
    [{ EVENT: 'push', DRAFT: '', CI_FULL: 'false' }, 'true'],
    [{ EVENT: 'push', DRAFT: 'true', CI_FULL: 'false' }, 'true'],
    [{ EVENT: 'schedule', DRAFT: '', CI_FULL: '' }, 'true'],
    [{ EVENT: 'workflow_dispatch', DRAFT: '', CI_FULL: '' }, 'true'],
    [{ EVENT: '', DRAFT: '', CI_FULL: '' }, 'true'],
  ];
  for (const [env, want] of cases) {
    let got;
    try {
      got = runModeStep(step.run, env);
    } catch (error) {
      problems.push(error.message);
      continue;
    }
    if (got !== want) problems.push(`changed-files.yaml: mode step gave full=${got} for ${JSON.stringify(env)}, expected ${want}`);
  }
  return problems;
}

/**
 * Splits a job-level `if:` expression at the top level (outside parentheses and quotes) on `op`. `${{ … }}` is unwrapped.
 * Used to require `full == 'true'` as a TOP-LEVEL conjunct of every heavy job (review #589 I1): a substring match would
 * accept `needs.changed.outputs.full == 'true' || true`.
 */
function splitTopLevel(expr, op) {
  let e = String(expr).trim();
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(e);
  if (wrapped) e = wrapped[1].trim();
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < e.length; i++) {
    const c = e[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0 && e.startsWith(op, i)) {
      parts.push(e.slice(start, i).trim());
      start = i + op.length;
      i += op.length - 1;
    }
  }
  parts.push(e.slice(start).trim());
  return parts;
}

/** True when `expr` is `FULL && …` / `… && FULL && …` with no top-level `||` (fail closed on anything else). */
function requiresFull(expr) {
  if (expr === undefined || expr === null) return false;
  if (splitTopLevel(expr, '||').length !== 1) return false;
  return splitTopLevel(expr, '&&').includes(FULL);
}

/** Runs a gate's Python with synthetic needs; returns the exit status. */
function runGate(script, stepEnv, needs, event) {
  const env = { PATH: process.env.PATH };
  for (const [k, v] of Object.entries(stepEnv || {})) if (!String(v).includes('${{')) env[k] = String(v);
  env.RESULTS = JSON.stringify(needs);
  env.EVENT = event;
  const r = spawnSync('bash', ['-c', script], { env, encoding: 'utf8' });
  if (r.error) throw new Error(`could not run the gate script: ${r.error.message}`);
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

function checkGated(dir, file, spec, problems) {
  const wf = readWorkflow(dir, file);
  const types = wf?.on?.pull_request?.types;
  if (!Array.isArray(types)) problems.push(`${file}: on.pull_request.types is not a list`);
  else for (const t of REQUIRED_TYPES) if (!types.includes(t)) problems.push(`${file}: on.pull_request.types lacks ${t}`);
  const jobs = wf?.jobs || {};
  const gateEntries = Object.entries(jobs).filter(([, j]) => j?.name === spec.gate);
  if (gateEntries.length !== 1) return problems.push(`${file}: ${gateEntries.length} jobs named "${spec.gate}"`);
  const [gateId, gate] = gateEntries[0];
  if (!GATE_IFS.includes(gate.if)) problems.push(`${file}: ${gateId} if is ${JSON.stringify(gate.if)}, must be exactly always() (never !cancelled(): a skipped required gate counts as passing)`);
  checkTriggerAndConcurrency(file, wf, problems);
  if (gate['continue-on-error'] !== undefined || (gate.steps || []).some((s) => s['continue-on-error'] !== undefined)) problems.push(`${file}: continue-on-error in ${gateId}`);
  // Review #589 L1: the gate script is executed here directly, so a step condition that keeps it from running in real CI
  // would be invisible to the scenarios below. No step of a gate job may have an `if:` (a skipped step = a passing job).
  (gate.steps || []).forEach((s, i) => {
    if (s.if !== undefined) problems.push(`${file}: step ${i + 1} of ${gateId} has an if: (${JSON.stringify(s.if)}); a gate step must always run`);
  });
  const needs = Array.isArray(gate.needs) ? gate.needs : [gate.needs];
  if (!needs.includes('changed')) problems.push(`${file}: ${gateId} does not depend on changed`);
  for (const h of spec.heavy) {
    if (!jobs[h]) problems.push(`${file}: heavy job ${h} is missing`);
    else if (!requiresFull(jobs[h].if)) problems.push(`${file}: heavy job ${h} runs without ${FULL} as a top-level && condition (if: ${JSON.stringify(jobs[h].if)})`);
    if (!needs.includes(h) && h !== 'web-ai-visual') problems.push(`${file}: ${gateId} does not depend on heavy job ${h}`);
  }
  const step = (gate.steps || []).find((s) => typeof s.run === 'string' && s.run.includes('python3'));
  if (!step) return problems.push(`${file}: ${gateId} has no python gate step`);
  const keys = String(step.env?.FILTER_OUTPUTS || '').split(/\s+/).filter(Boolean);
  if (!keys.length) return problems.push(`${file}: ${gateId} FILTER_OUTPUTS is empty`);
  const deps = needs.filter((n) => n !== 'changed');
  const notOnPr = new Set(String(step.env?.NOT_ON_PULL_REQUESTS || '').split(/\s+/).filter(Boolean));
  const mk = (flag, full, result, extra = {}) => {
    const outputs = Object.fromEntries(keys.map((k) => [k, flag]));
    if (full !== undefined) outputs.full = full;
    const n = { changed: { result: 'success', outputs: { ...outputs, ...extra } } };
    for (const d of deps) n[d] = { result: typeof result === 'function' ? result(d) : result };
    return n;
  };
  const prResult = (ok) => (d) => (notOnPr.has(d) ? 'skipped' : ok);
  const scenarios = [
    ['light run, suites skipped', mk('true', 'false', 'skipped'), 'pull_request', false],
    ['light run, suites somehow succeeded', mk('true', 'false', 'success'), 'pull_request', false],
    ['full output missing', mk('true', undefined, prResult('success')), 'pull_request', false],
    ['full output malformed', mk('true', 'yes', prResult('success')), 'pull_request', false],
    ['full run, a suite skipped', mk('true', 'true', (d) => (d === deps.find((x) => !notOnPr.has(x)) ? 'skipped' : prResult('success')(d))), 'pull_request', false],
    ['full run, a suite failed', mk('true', 'true', (d) => (d === deps.find((x) => !notOnPr.has(x)) ? 'failure' : prResult('success')(d))), 'pull_request', false],
    ['full run on a ready PR, every suite succeeded', mk('true', 'true', prResult('success')), 'pull_request', true],
    ['full run on main, every suite succeeded', mk('true', 'true', 'success'), 'push', true],
    ['nothing to run, light', mk('false', 'false', 'skipped'), 'pull_request', true],
    ['nothing to run, full', mk('false', 'true', 'skipped'), 'pull_request', true],
    ['nothing to run, full output missing', mk('false', undefined, 'skipped'), 'pull_request', false],
  ];
  for (const [label, n, event, pass] of scenarios) {
    const r = runGate(step.run, step.env, n, event);
    if ((r.status === 0) !== pass) problems.push(`${file}: ${gateId} ${pass ? 'failed' : 'passed'} for "${label}" (exit ${r.status}): ${r.out.trim().split('\n').slice(-2).join(' | ')}`);
  }
  return problems;
}

/** Step 2 rules shared by every required gate workflow checked here (6. above). */
function checkTriggerAndConcurrency(file, wf, problems) {
  const pr = wf?.on?.pull_request;
  if (pr && typeof pr === 'object' && (pr.paths !== undefined || pr['paths-ignore'] !== undefined)) {
    problems.push(`${file}: on.pull_request has a paths filter; a required gate must always start (skip heavy jobs inside it instead)`);
  }
  const c = wf?.concurrency;
  if (!c || typeof c !== 'object') return problems.push(`${file}: no concurrency block`);
  if (c['cancel-in-progress'] !== PR_ONLY_CANCEL) problems.push(`${file}: cancel-in-progress is ${JSON.stringify(c['cancel-in-progress'])}, must be ${PR_ONLY_CANCEL} (never cancel main)`);
  if (!String(c.group || '').includes(MAIN_BY_COMMIT) || !String(c.group || '').includes('github.event_name }}')) {
    problems.push(`${file}: concurrency group ${JSON.stringify(c.group)} must include the event and group a push by its commit (${MAIN_BY_COMMIT})`);
  }
  return problems;
}

// ci-security (7. above): job -> its changes output, and the exact `if:` each skippable job must carry.
const SECURITY_SKIPPABLE = { codeql: 'code', 'rls-coverage': 'rls', 'image-gate': 'image_paths' };
const securitySkipIf = (out) => `\${{ !cancelled() && (github.event_name != 'pull_request' || needs.changes.result != 'success' || needs.changes.outputs.${out} != 'false') }}`;

function checkSecurity(dir, problems) {
  const file = 'ci-security.yaml';
  const wf = readWorkflow(dir, file);
  checkTriggerAndConcurrency(file, wf, problems);
  const jobs = wf?.jobs || {};
  if (!jobs.changes || jobs.changes.uses !== './.github/workflows/changed-files.yaml') problems.push(`${file}: no changes job calling changed-files.yaml`);
  const gateEntries = Object.entries(jobs).filter(([, j]) => j?.name === 'ci-security gate');
  if (gateEntries.length !== 1) return problems.push(`${file}: ${gateEntries.length} jobs named "ci-security gate"`);
  const [gateId, gate] = gateEntries[0];
  if (!GATE_IFS.includes(gate.if)) problems.push(`${file}: ${gateId} if is ${JSON.stringify(gate.if)}, must be exactly always() (never !cancelled(): a skipped required gate counts as passing)`);
  if (gate['continue-on-error'] !== undefined || (gate.steps || []).some((s) => s['continue-on-error'] !== undefined)) problems.push(`${file}: continue-on-error in ${gateId}`);
  (gate.steps || []).forEach((s, i) => {
    if (s.if !== undefined) problems.push(`${file}: step ${i + 1} of ${gateId} has an if: (${JSON.stringify(s.if)}); a gate step must always run`);
  });
  const needs = Array.isArray(gate.needs) ? gate.needs : [gate.needs];
  const others = Object.keys(jobs).filter((j) => j !== gateId && j !== 'workspace-table-qualified');
  for (const j of others) if (!needs.includes(j)) problems.push(`${file}: ${gateId} does not depend on ${j}`);
  for (const [job, out] of Object.entries(SECURITY_SKIPPABLE)) {
    if (!jobs[job]) {
      problems.push(`${file}: skippable job ${job} is missing`);
      continue;
    }
    const jn = Array.isArray(jobs[job].needs) ? jobs[job].needs : [jobs[job].needs];
    if (!jn.includes('changes')) problems.push(`${file}: ${job} does not depend on changes`);
    if (jobs[job].if !== securitySkipIf(out)) problems.push(`${file}: ${job} if is ${JSON.stringify(jobs[job].if)}, must be exactly ${securitySkipIf(out)}`);
  }
  for (const j of others) if (!(j in SECURITY_SKIPPABLE) && j !== 'changes' && jobs[j]?.if !== undefined) problems.push(`${file}: ${j} has an if: (${JSON.stringify(jobs[j].if)}); only ${Object.keys(SECURITY_SKIPPABLE).join(', ')} may skip`);
  const step = (gate.steps || []).find((s) => typeof s.run === 'string' && s.run.includes('python3'));
  if (!step) return problems.push(`${file}: ${gateId} has no python gate step`);
  const want = Object.entries(SECURITY_SKIPPABLE).map(([j, o]) => `${j}=${o}`).join(' ');
  if (step.env?.SKIPPABLE !== want) problems.push(`${file}: ${gateId} SKIPPABLE is ${JSON.stringify(step.env?.SKIPPABLE)}, must be ${want}`);
  if (step.env?.EVENT !== '${{ github.event_name }}') problems.push(`${file}: ${gateId} EVENT is ${JSON.stringify(step.env?.EVENT)}`);
  const deps = needs.filter((n) => n !== 'changes');
  const skipJobs = Object.keys(SECURITY_SKIPPABLE);
  const allFalse = Object.fromEntries(Object.values(SECURITY_SKIPPABLE).map((o) => [o, 'false']));
  const mk = (changesResult, outputs, result) => {
    const n = { changes: { result: changesResult, outputs } };
    for (const d of deps) n[d] = { result: typeof result === 'function' ? result(d) : result };
    return n;
  };
  const skipHeavy = (d) => (skipJobs.includes(d) ? 'skipped' : 'success');
  const firstLight = deps.find((d) => !skipJobs.includes(d));
  const scenarios = [
    ['every job succeeded, pull_request', mk('success', allFalse, 'success'), 'pull_request', true],
    ['every job succeeded, push', mk('success', {}, 'success'), 'push', true],
    ['heavy jobs skipped, outputs false, pull_request', mk('success', allFalse, skipHeavy), 'pull_request', true],
    ['heavy jobs skipped on push', mk('success', allFalse, skipHeavy), 'push', false],
    ['heavy jobs skipped on schedule', mk('success', allFalse, skipHeavy), 'schedule', false],
    ['heavy jobs skipped on workflow_dispatch', mk('success', allFalse, skipHeavy), 'workflow_dispatch', false],
    ['heavy jobs skipped, change detection failed', mk('failure', allFalse, skipHeavy), 'pull_request', false],
    ['heavy jobs skipped, outputs missing', mk('success', {}, skipHeavy), 'pull_request', false],
    ['heavy jobs skipped, outputs malformed', mk('success', Object.fromEntries(Object.keys(allFalse).map((o) => [o, 'FALSE'])), skipHeavy), 'pull_request', false],
    ['codeql skipped while code is true', mk('success', { ...allFalse, code: 'true' }, skipHeavy), 'pull_request', false],
    ['a light job skipped', mk('success', allFalse, (d) => (d === firstLight ? 'skipped' : 'success')), 'pull_request', false],
    ['a heavy job failed', mk('success', allFalse, (d) => (d === 'rls-coverage' ? 'failure' : 'success')), 'pull_request', false],
    ['a heavy job cancelled', mk('success', allFalse, (d) => (d === 'image-gate' ? 'cancelled' : 'success')), 'pull_request', false],
    ['changes skipped', mk('skipped', allFalse, skipHeavy), 'pull_request', false],
  ];
  for (const [label, n, event, pass] of scenarios) {
    const r = runGate(step.run, step.env, n, event);
    if ((r.status === 0) !== pass) problems.push(`${file}: ${gateId} ${pass ? 'failed' : 'passed'} for "${label}" (exit ${r.status}): ${r.out.trim().split('\n').slice(-2).join(' | ')}`);
  }
  return problems;
}

/** 8. above: every workflow file in the folder, required or not. */
function checkAllWorkflows(dir, problems) {
  for (const file of fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort()) {
    const wf = readWorkflow(dir, file);
    const on = wf?.on && typeof wf.on === 'object' ? wf.on : {};
    const push = on.push;
    if (push && typeof push === 'object' && (push.paths !== undefined || push['paths-ignore'] !== undefined)) {
      problems.push(`${file}: on.push has a paths filter; a push to main must run it every time`);
    }
    if (!('pull_request' in on)) continue;
    const c = wf?.concurrency;
    if (!c || typeof c !== 'object') {
      problems.push(`${file}: a pull_request workflow without a concurrency block`);
      continue;
    }
    if (c['cancel-in-progress'] !== PR_ONLY_CANCEL) problems.push(`${file}: cancel-in-progress is ${JSON.stringify(c['cancel-in-progress'])}, must be ${PR_ONLY_CANCEL} (never cancel main)`);
    if ('push' in on && !String(c.group || '').includes(MAIN_BY_COMMIT)) problems.push(`${file}: concurrency group ${JSON.stringify(c.group)} must group a push by its commit (${MAIN_BY_COMMIT})`);
  }
  return problems;
}

function check(dir) {
  const problems = [];
  checkChangedFiles(dir, problems);
  for (const [file, spec] of Object.entries(GATED)) checkGated(dir, file, spec, problems);
  checkSecurity(dir, problems);
  checkAllWorkflows(dir, problems);
  return problems;
}

module.exports = { check, runModeStep, requiresFull, GATED, REQUIRED_TYPES, SECURITY_SKIPPABLE };

if (require.main === module) {
  const dir = process.argv[2] || path.join(__dirname, '..', '.github', 'workflows');
  let problems;
  try {
    problems = check(dir);
  } catch (error) {
    problems = [error.message];
  }
  if (problems.length) {
    for (const p of problems) console.error(`::error::${p}`);
    console.error(`${problems.length} problem(s): a light (draft) run could pass a required gate, or a ready PR could skip its full run.`);
    process.exit(1);
  }
  console.log('ci-e2e, ci-server, ci-worker and ci-pdf-equality: a light draft run never passes a gate; ready_for_review and ci-full start the full run.');
  console.log('ci-security: CodeQL, rls-coverage and image-gate skip only on a pull_request whose change filter said false; every gate always starts and never cancels main.');
}
