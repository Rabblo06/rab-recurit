#!/usr/bin/env node
'use strict';
/**
 * CI speed, Step 2 (owner 2026-12-28): the shard plan of ci-server and ci-worker, and the per-shard check that every
 * planned test file ran. The risk sharding adds is a test file that silently runs in NO shard; this tool makes that a
 * failure in two places:
 *
 *   plan    (once per run, in `prepare`, before any shard starts). Asks Jest itself (`--listTests`, the same config and
 *           the same selection the shards use) for the UNSHARDED file set, then for each shard's set (`--shard=i/N`, the
 *           repo's duration sequencer). Fails unless the shards are non-empty, pairwise disjoint, and their union is
 *           EXACTLY the unsharded set (plus the `--first` files, which shard 1 runs alone before its share). In affected
 *           mode the unsharded set must also equal the related-test list tools/ci-affected-tests.cjs computed.
 *
 *   verify  (in every shard, after Jest). Reads the shard's Jest `--json` result files and fails unless the files that
 *           ran are EXACTLY the files the plan gave this shard (none missing, none extra, none twice), no file failed or
 *           failed to run, no test failed, and at least one test passed. A missing or unreadable result file fails.
 *
 * Together: union(ran in shard i) = union(planned for shard i) = the unsharded --listTests set. A shard that never ran
 * fails its matrix leg, and so the gate (needs.test.result is 'failure' when any leg fails or is cancelled).
 *
 * Usage:
 *   node tools/ci-jest-shard-plan.cjs plan --config packages/rab-server/jest.config.ts --shards 4 --out plan.json
 *        [--affected server-affected.json] [--first <regex> --rest <regex>]
 *   node tools/ci-jest-shard-plan.cjs verify --plan plan.json --shard 2 --shard-count 4 --results a.json [b.json ...]
 *
 * `plan` also writes `shard_count` and `shards` (the JSON list 1..N) to $GITHUB_OUTPUT: the workflows build their shard
 * matrix and every `--shard=i/N` from those outputs, so the plan and the matrix cannot drift apart (review L-1). `verify`
 * refuses a --shard-count that differs from the plan's (a matrix that is not the plan's).
 *
 * Paths in the plan are workspace-relative with forward slashes. Fails closed: any doubt is an error, never a pass.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const WORKSPACE = path.resolve(__dirname, '..');

function rel(p) {
  return path.relative(WORKSPACE, path.resolve(WORKSPACE, String(p))).split(path.sep).join('/');
}

function parseArgs(argv) {
  const o = { results: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--results') {
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) o.results.push(argv[++i]);
      continue;
    }
    if (v === undefined) throw new Error(`${k} needs a value`);
    if (k === '--config') o.config = v;
    else if (k === '--shards') o.shards = Number(v);
    else if (k === '--out') o.out = v;
    else if (k === '--affected') o.affected = v;
    else if (k === '--first') o.first = v;
    else if (k === '--rest') o.rest = v;
    else if (k === '--plan') o.plan = v;
    else if (k === '--shard') o.shard = Number(v);
    else if (k === '--shard-count') o.shardCount = Number(v);
    else throw new Error(`unknown argument ${k}`);
    i += 1;
  }
  return o;
}

/** Jest's own answer: the files it would run for these arguments (workspace-relative, sorted). */
function listTests(config, extra) {
  const jestBin = require.resolve('jest/bin/jest', { paths: [WORKSPACE] });
  const out = execFileSync(process.execPath, [jestBin, '--config', config, '--listTests', '--json', ...extra], {
    cwd: WORKSPACE,
    encoding: 'utf8',
    maxBuffer: 64 << 20,
  });
  const line = out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('['))
    .pop();
  if (!line) throw new Error(`jest --listTests ${extra.join(' ')} printed no JSON list`);
  const list = JSON.parse(line);
  if (!Array.isArray(list)) throw new Error('jest --listTests did not print a list');
  return list.map(rel).sort();
}

function dupes(list) {
  const seen = new Set();
  const d = new Set();
  for (const x of list) (seen.has(x) ? d : seen).add(x);
  return [...d].sort();
}

/**
 * Pure: checks a candidate plan. `all` = the unsharded set (selection only); `first` = files shard 1 runs alone;
 * `rest` = the set the shards split (all minus first); `shards` = Jest's per-shard lists; `related` (affected mode) =
 * the selection tool's own list. Returns a list of problems (empty = a complete, disjoint partition).
 */
function checkPlan({ all, first = [], rest, shards, related }) {
  const problems = [];
  const A = new Set(all);
  if (!all.length) problems.push('the unsharded test list is empty');
  if (!shards.length) problems.push('no shards');
  for (const [name, l] of [
    ['the unsharded list', all],
    ['first', first],
    ['rest', rest],
  ]) {
    const d = dupes(l);
    if (d.length) problems.push(`${name} lists files twice: ${d.slice(0, 5).join(', ')}`);
  }
  const R = new Set(rest);
  for (const f of first) if (R.has(f)) problems.push(`${f} is both a first file and in the split set`);
  const firstAndRest = new Set([...first, ...rest]);
  for (const f of all) if (!firstAndRest.has(f)) problems.push(`${f} is in neither the first files nor the split set`);
  for (const f of firstAndRest) if (!A.has(f)) problems.push(`${f} is not in the unsharded list`);
  const owner = new Map();
  shards.forEach((s, i) => {
    if (!s.length) problems.push(`shard ${i + 1}/${shards.length} is empty`);
    for (const f of s) {
      if (owner.has(f)) problems.push(`${f} is in shard ${owner.get(f)} and shard ${i + 1}`);
      else owner.set(f, i + 1);
      if (!R.has(f)) problems.push(`${f} (shard ${i + 1}) is not in the split set`);
    }
  });
  for (const f of rest) if (!owner.has(f)) problems.push(`${f} is in NO shard`);
  if (related) {
    const S = new Set(related);
    for (const f of related) if (!A.has(f)) problems.push(`${f} relates to the change but Jest does not list it`);
    for (const f of all) if (!S.has(f)) problems.push(`${f} is listed by Jest but not by the affected-test selection`);
  }
  return problems;
}

/** The matrix inputs, from the plan's own count: shard_count=N and shards=[1..N]. */
function writeOutputs(shardCount) {
  const lines = [`shard_count=${shardCount}`, `shards=${JSON.stringify(Array.from({ length: shardCount }, (_, i) => i + 1))}`];
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

function plan(o) {
  if (!o.config || !o.out) throw new Error('plan needs --config and --out');
  if (!!o.first !== !!o.rest) throw new Error('--first and --rest go together');
  let selection = [];
  const shardCount = o.shards;
  let mode = 'full';
  let related;
  if (o.affected) {
    const a = JSON.parse(fs.readFileSync(o.affected, 'utf8'));
    mode = a.mode;
    if (!['full', 'affected', 'none'].includes(mode)) throw new Error(`unknown selection mode ${mode}`);
    if (shardCount !== a.shards) throw new Error(`--shards ${o.shards} but the selection says ${a.shards}`);
    if (mode === 'affected') {
      if (o.first) throw new Error('--first cannot be combined with an affected selection');
      if (!Array.isArray(a.inputs) || !a.inputs.length) throw new Error('affected selection without inputs');
      // Workspace-relative, the form the shards pass through nx (see ci-affected-tests.cjs workspaceRelative).
      selection = ['--findRelatedTests', ...a.inputs];
      const projectDir = path.dirname(path.resolve(WORKSPACE, o.config));
      related = (a.tests || []).map((t) => rel(path.join(projectDir, t))).sort();
    }
  }
  if (!Number.isInteger(shardCount) || shardCount < 1) throw new Error(`invalid --shards ${o.shards}`);
  const config = rel(o.config);
  if (mode === 'none') {
    const p = { version: 1, config, mode, shardCount, all: [], first: [], shards: Array.from({ length: shardCount }, () => []) };
    fs.writeFileSync(o.out, `${JSON.stringify(p, null, 2)}\n`);
    writeOutputs(shardCount);
    process.stdout.write(`${config}: selection 'none', no test file runs; every shard must report no result\n`);
    return 0;
  }
  const all = listTests(config, selection);
  const first = o.first ? listTests(config, [o.first]) : [];
  if (o.first && !first.length) throw new Error(`--first ${o.first} matches no test file (a rename must fail, never skip)`);
  const restArgs = o.rest ? [...selection, o.rest] : selection;
  const rest = o.rest ? listTests(config, restArgs) : all;
  const shards = [];
  for (let i = 1; i <= shardCount; i += 1) shards.push(listTests(config, [...restArgs, `--shard=${i}/${shardCount}`]));
  const problems = checkPlan({ all, first, rest, shards, related });
  if (problems.length) {
    for (const x of problems.slice(0, 50)) process.stderr.write(`::error::shard plan: ${x}\n`);
    process.stderr.write(`${problems.length} problem(s) in the shard plan of ${config}\n`);
    return 1;
  }
  const p = { version: 1, config, mode, shardCount, all, first, shards };
  fs.writeFileSync(o.out, `${JSON.stringify(p, null, 2)}\n`);
  writeOutputs(shardCount);
  process.stdout.write(
    `${config}: ${all.length} test files (${mode}) = ${first.length} first + ${shards.map((s) => s.length).join(' + ')} in ${shardCount} shard(s); every file in exactly one shard\n`,
  );
  return 0;
}

/** Pure: checks one shard's Jest results against the plan. `results` = [{ file, json }] (json undefined = missing). */
function verifyShard(p, shard, results, shardCount) {
  const problems = [];
  if (!p || p.version !== 1 || !Array.isArray(p.shards) || !Array.isArray(p.first)) return ['the plan is missing or malformed'];
  if (shardCount !== p.shards.length) return [`the matrix runs ${shardCount} shard(s) but the plan has ${p.shards.length}: refusing`];
  if (!Number.isInteger(shard) || shard < 1 || shard > p.shards.length) return [`shard ${shard} is not in the plan (1..${p.shards.length})`];
  const expected = new Set([...p.shards[shard - 1], ...(shard === 1 ? p.first : [])]);
  const ran = [];
  let passed = 0;
  if (!results.length && p.mode !== 'none') problems.push('no Jest result file was given');
  for (const { file, json } of results) {
    if (json === undefined) {
      if (p.mode !== 'none') problems.push(`no Jest result: ${file}`);
      continue;
    }
    if (!json || !Array.isArray(json.testResults)) {
      problems.push(`${file} is not a Jest --json result`);
      continue;
    }
    if (json.numFailedTests > 0) problems.push(`${file}: ${json.numFailedTests} failed test(s)`);
    if (json.numRuntimeErrorTestSuites > 0) problems.push(`${file}: ${json.numRuntimeErrorTestSuites} file(s) failed to run`);
    for (const t of json.testResults) {
      const name = rel(t.name);
      ran.push(name);
      const a = Array.isArray(t.assertionResults) ? t.assertionResults : [];
      const failed = a.filter((x) => x.status === 'failed').length;
      passed += a.filter((x) => x.status === 'passed').length;
      if (t.status === 'failed' || failed) problems.push(`FAILED-FILE ${name} (${failed} failed${a.length ? '' : ', the file failed to run'})`);
      else if (!['passed', 'focused', 'skipped'].includes(t.status)) problems.push(`${name}: unexpected status ${t.status}`);
    }
  }
  for (const d of dupes(ran)) problems.push(`${d} ran twice in shard ${shard}`);
  const R = new Set(ran);
  for (const f of expected) if (!R.has(f)) problems.push(`${f} was planned for shard ${shard} but did not run`);
  for (const f of R) if (!expected.has(f)) problems.push(`${f} ran in shard ${shard} but was not planned for it`);
  if (expected.size && passed === 0) problems.push(`shard ${shard}: no test passed`);
  return problems;
}

function verify(o) {
  if (!o.plan) throw new Error('verify needs --plan');
  const p = JSON.parse(fs.readFileSync(o.plan, 'utf8'));
  const results = o.results.map((file) => {
    if (!fs.existsSync(file)) return { file, json: undefined };
    try {
      return { file, json: JSON.parse(fs.readFileSync(file, 'utf8')) };
    } catch {
      return { file, json: null };
    }
  });
  const problems = verifyShard(p, o.shard, results, o.shardCount);
  if (problems.length) {
    for (const x of problems.slice(0, 100)) process.stderr.write(`::error::${x}\n`);
    process.stderr.write(`shard ${o.shard}: ${problems.length} problem(s)\n`);
    return 1;
  }
  const n = p.shards[o.shard - 1].length + (o.shard === 1 ? p.first.length : 0);
  process.stdout.write(`shard ${o.shard}/${p.shards.length}: exactly the ${n} planned file(s) ran, none failed\n`);
  return 0;
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const o = parseArgs(rest);
  if (cmd === 'plan') return plan(o);
  if (cmd === 'verify') return verify(o);
  process.stderr.write('usage: ci-jest-shard-plan.cjs plan|verify ...\n');
  return 2;
}

if (require.main === module) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    process.stderr.write(`::error::ci-jest-shard-plan: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}

module.exports = { checkPlan, verifyShard, parseArgs, rel };
