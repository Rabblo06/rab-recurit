#!/usr/bin/env node
/**
 * Live web e2e in shards (owner CI speed, 2026-12-28, Step 2.3: "live e2e (Chrome) in 3 shards, playwright --shard=N/3").
 *
 * live/run-live.sh runs ONE spec file per Playwright process (the auth throttles are real), so `--shard` cannot be passed
 * to those processes. Instead Playwright itself decides each shard: `playwright test --list --shard=N/M` on the live
 * config, for the browser projects this mode runs, names the (project, spec file) pairs of shard N, and run-live.sh runs
 * exactly those spec files. Every shard also lists the UNSHARDED set, and the `check` command (the ci-e2e job
 * web-live-shards) proves from every shard's plan and run record that:
 *   - the unsharded --list set equals live/live-specs.json (the one list the runner and the coverage check read);
 *   - the shards are exactly 1/M .. M/M, each planned against the same unsharded set;
 *   - no (project, spec) pair is in two shards, and their union is the unsharded set (nothing dropped, nothing doubled);
 *   - every pair a shard planned was run once by run-live.sh and passed, and nothing else was run.
 * Fails closed: a missing file, an empty shard, a malformed shard value or an unknown mode is a failure.
 *
 *   node live/live-shard.mjs plan  --browsers chromium|all [--shard N/M] --out <dir>
 *   node live/live-shard.mjs check --dir <dir: plan.json + ran.tsv, and/or one sub-folder per shard holding them>
 *
 * Node built-ins only (the check runs on a bare runner, without yarn install).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const E2E_DIR = path.resolve(HERE, '..');
const ROOT = path.resolve(E2E_DIR, '../..');

/** "N/M" with 1 <= N <= M <= 20, or '' (unsharded). Anything else throws. */
export function parseShard(value) {
  if (value === undefined || value === null || value === '') return null;
  const m = /^([1-9][0-9]?)\/([1-9][0-9]?)$/.exec(String(value));
  if (!m) throw new Error(`shard must be N/M (e.g. 2/3) or empty, got ${JSON.stringify(value)}`);
  const current = Number(m[1]);
  const total = Number(m[2]);
  if (current > total || total > 20) throw new Error(`shard ${value} is out of range`);
  return { current, total };
}

const pairKey = (project, spec) => `${project}\t${spec}`;
const show = (pair) => pair.replace('\t', ' ');

/** The (project, spec name) pairs live-specs.json says this browser mode runs. */
export function expectedPairs(liveSpecs, browsers) {
  const single = liveSpecs?.singleProjects?.[browsers];
  if (!Array.isArray(single) || !single.length) throw new Error(`live-specs.json has no singleProjects.${browsers}`);
  const out = [];
  for (const stack of ['console', 'qa']) {
    if (!Array.isArray(liveSpecs[stack]) || !liveSpecs[stack].length) throw new Error(`live-specs.json has no ${stack} specs`);
    for (const spec of liveSpecs[stack]) out.push(pairKey(stack, spec));
  }
  if (!Array.isArray(liveSpecs.single) || !liveSpecs.single.length) throw new Error('live-specs.json has no single specs');
  for (const spec of liveSpecs.single) for (const project of single) out.push(pairKey(project, spec));
  return out.sort();
}

/** The (project, spec name) pairs a `playwright test --list --reporter=json` report contains. */
export function listedPairs(report) {
  if ((report?.errors ?? []).length) {
    throw new Error(`playwright --list reported load errors: ${report.errors.map((e) => String(e.message ?? '').split('\n')[0]).join('; ')}`);
  }
  const pairs = new Set();
  const walk = (suites) => {
    for (const s of suites ?? []) {
      for (const spec of s.specs ?? []) {
        const name = path.basename(String(spec.file ?? s.file ?? '')).replace(/\.spec\.ts$/, '');
        if (!name) throw new Error('playwright --list: a test without a file');
        for (const t of spec.tests ?? []) {
          if (!t.projectName) throw new Error(`playwright --list: a test in ${name} without a project`);
          pairs.add(pairKey(t.projectName, name));
        }
      }
      walk(s.suites);
    }
  };
  walk(report?.suites);
  return [...pairs].sort();
}

const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Builds a shard's plan from the unsharded and the sharded --list results. */
export function buildPlan({ browsers, shard, liveSpecs, unsharded, sharded }) {
  if (browsers !== 'chromium' && browsers !== 'all') throw new Error(`browsers must be chromium or all, got ${JSON.stringify(browsers)}`);
  const s = parseShard(shard);
  if (s && browsers !== 'chromium') throw new Error('only the Chromium PR mode is sharded; main, nightly, release and labelled PRs run all browsers in one job');
  const fromJson = expectedPairs(liveSpecs, browsers);
  if (!sameList(unsharded, fromJson)) {
    throw new Error(`the unsharded --list set differs from live/live-specs.json:\n  --list:          ${unsharded.map(show).join(', ')}\n  live-specs.json: ${fromJson.map(show).join(', ')}`);
  }
  const selected = s ? [...sharded].sort() : unsharded;
  if (!selected.length) throw new Error(`shard ${shard} has no live spec at all (it would run nothing, or everything): fail closed`);
  const extra = selected.filter((p) => !unsharded.includes(p));
  if (extra.length) throw new Error(`shard ${shard} lists pairs outside the unsharded set: ${extra.map(show).join(', ')}`);
  // run-live.sh takes spec NAMES: in a sharded run a name must stand for exactly one (project, spec) pair.
  const names = selected.map((p) => p.split('\t')[1]);
  if (s) {
    for (const n of names) {
      if (unsharded.filter((p) => p.split('\t')[1] === n).length !== 1) throw new Error(`spec ${n} runs in more than one project: it cannot be sharded by name`);
    }
  }
  return { browsers, shard: s ? `${s.current}/${s.total}` : '', expected: unsharded, selected, specs: s ? [...new Set(names)].sort() : [] };
}

/** Checks every shard's plan and run record together; returns a list of problems (empty = ok). */
export function checkShards(shards) {
  const problems = [];
  if (!shards.length) return ['no shard plan was found (no live e2e shard reported)'];
  const plans = shards.map((s) => s.plan ?? {});
  let totals;
  try {
    totals = new Set(plans.map((p) => (p.shard ? parseShard(p.shard).total : 1)));
  } catch (error) {
    return [error.message];
  }
  if (totals.size !== 1) return [`the shards disagree on the shard count: ${[...totals].join(', ')}`];
  const total = [...totals][0];
  const seen = plans.map((p) => p.shard || '').sort();
  const want = total === 1 && seen[0] === '' ? [''] : Array.from({ length: total }, (_, i) => `${i + 1}/${total}`).sort();
  if (!sameList(seen, want)) problems.push(`expected shards ${want.join(', ') || '(unsharded)'}, found ${seen.join(', ') || '(none)'}`);
  const expected = plans[0].expected ?? [];
  if (!expected.length) problems.push('the unsharded set is empty');
  for (const p of plans) {
    if (p.browsers !== plans[0].browsers) problems.push(`shard ${p.shard}: browsers ${p.browsers}, others ${plans[0].browsers}`);
    if (!sameList(p.expected ?? [], expected)) problems.push(`shard ${p.shard}: planned against a different unsharded set`);
    if (!(p.selected ?? []).length) problems.push(`shard ${p.shard || '(unsharded)'}: planned nothing`);
  }
  const owner = new Map();
  for (const p of plans) {
    for (const pair of p.selected ?? []) {
      if (owner.has(pair)) problems.push(`${show(pair)} is in shard ${owner.get(pair)} and shard ${p.shard}`);
      else owner.set(pair, p.shard);
    }
  }
  const missing = expected.filter((x) => !owner.has(x));
  const unknown = [...owner.keys()].filter((x) => !expected.includes(x));
  if (missing.length) problems.push(`in no shard: ${missing.map(show).join(', ')}`);
  if (unknown.length) problems.push(`in a shard but not in the unsharded set: ${unknown.map(show).join(', ')}`);
  for (const { plan = {}, ran = [] } of shards) {
    const label = `shard ${plan.shard || '(unsharded)'}`;
    const counts = new Map();
    for (const r of ran) {
      const k = pairKey(r.project, r.spec);
      counts.set(k, (counts.get(k) ?? 0) + 1);
      if (r.result !== 'pass') problems.push(`${label}: ${r.project} ${r.spec} ${r.result ?? '(no result)'}`);
    }
    for (const k of plan.selected ?? []) if (counts.get(k) !== 1) problems.push(`${label}: ${show(k)} ran ${counts.get(k) ?? 0} time(s), expected once`);
    for (const k of counts.keys()) if (!(plan.selected ?? []).includes(k)) problems.push(`${label}: ran ${show(k)}, which it did not plan`);
  }
  return problems;
}

/** run-live.sh's E2E_LIVE_RAN_FILE: one `project<TAB>spec<TAB>pass|fail` line per spec run. */
export function parseRan(text) {
  return String(text)
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => {
      const [project, spec, result] = l.split('\t');
      return { project, spec, result };
    });
}

function list(projects, shard) {
  const args = [path.join(ROOT, 'node_modules/@playwright/test/cli.js'), 'test', '--list', '--reporter=json', '-c', 'playwright.live.config.ts'];
  for (const p of projects) args.push(`--project=${p}`);
  if (shard) args.push(`--shard=${shard}`);
  // Listing loads the specs only (no server, no browser); no database URL, password, secret or token reaches it.
  const env = { ...process.env, FORCE_COLOR: '0' };
  for (const k of Object.keys(env)) if (/DATABASE|PASSWORD|SECRET|TOKEN/.test(k)) delete env[k];
  const raw = execFileSync(process.execPath, args, { cwd: E2E_DIR, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env, stdio: ['ignore', 'pipe', 'pipe'] });
  return listedPairs(JSON.parse(raw.slice(raw.indexOf('{'))));
}

function arg(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] ?? '') : undefined;
}

function main(argv) {
  const cmd = argv[0];
  if (cmd === 'plan') {
    const browsers = arg(argv, '--browsers');
    const shard = arg(argv, '--shard') ?? '';
    const out = arg(argv, '--out');
    if (!out) throw new Error('plan needs --out <dir>');
    parseShard(shard);
    const liveSpecs = JSON.parse(readFileSync(path.join(HERE, 'live-specs.json'), 'utf8'));
    const projects = ['console', 'qa', ...(liveSpecs.singleProjects?.[browsers] ?? [])];
    const unsharded = list(projects, '');
    const sharded = shard ? list(projects, shard) : [];
    const plan = buildPlan({ browsers, shard, liveSpecs, unsharded, sharded });
    mkdirSync(out, { recursive: true });
    writeFileSync(path.join(out, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
    writeFileSync(path.join(out, 'specs.txt'), plan.specs.map((s) => `${s}\n`).join(''));
    writeFileSync(path.join(out, 'ran.tsv'), '');
    console.log(`[e2e-live] shard ${plan.shard || '(unsharded)'} of the ${browsers} live suite: ${plan.selected.length} of ${plan.expected.length} (project, spec) pairs`);
    for (const p of plan.selected) console.log(`[e2e-live]   ${show(p)}`);
    return 0;
  }
  if (cmd === 'check') {
    const dir = arg(argv, '--dir');
    if (!dir || !existsSync(dir)) throw new Error(`check needs --dir <existing dir>, got ${JSON.stringify(dir)}`);
    // actions/download-artifact puts each matched artifact in its own sub-folder, but ONE match directly into --dir.
    const dirs = existsSync(path.join(dir, 'plan.json')) ? [dir] : [];
    for (const name of readdirSync(dir).sort()) if (statSync(path.join(dir, name)).isDirectory()) dirs.push(path.join(dir, name));
    const shards = [];
    for (const d of dirs) {
      const name = path.basename(d);
      const planFile = path.join(d, 'plan.json');
      const ranFile = path.join(d, 'ran.tsv');
      if (!existsSync(planFile) || !existsSync(ranFile)) throw new Error(`${name}: plan.json or ran.tsv is missing`);
      shards.push({ plan: JSON.parse(readFileSync(planFile, 'utf8')), ran: parseRan(readFileSync(ranFile, 'utf8')) });
    }
    const problems = checkShards(shards);
    // Again here, from this checkout's live-specs.json (not only inside each shard's plan step).
    if (shards.length) {
      try {
        const want = expectedPairs(JSON.parse(readFileSync(path.join(HERE, 'live-specs.json'), 'utf8')), shards[0].plan.browsers);
        if (!sameList(shards[0].plan.expected ?? [], want)) problems.push('the planned unsharded set differs from live/live-specs.json');
      } catch (error) {
        problems.push(error.message);
      }
    }
    for (const p of problems) console.error(`::error::live e2e shards: ${p}`);
    if (problems.length) return 1;
    console.log(
      `live e2e shards ok: ${shards.length} shard(s); the union of their ${shards[0].plan.expected.length} (project, spec) pairs equals the unsharded --list set and live-specs.json; each ran once and passed`,
    );
    return 0;
  }
  throw new Error('usage: live-shard.mjs plan --browsers chromium|all [--shard N/M] --out <dir> | check --dir <dir>');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::live-shard: ${error.message}`);
    process.exitCode = 1;
  }
}
