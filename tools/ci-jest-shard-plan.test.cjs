'use strict';
// node --test tools/ci-jest-shard-plan.test.cjs: the shard-union check and the per-shard result check (no Jest needed).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { checkPlan, verifyShard, parseArgs } = require('./ci-jest-shard-plan.cjs');

const WS = path.resolve(__dirname, '..');
const abs = (f) => path.join(WS, f);
const files = ['p/a.spec.ts', 'p/b.spec.ts', 'p/c.spec.ts', 'p/d.spec.ts', 'p/e.spec.ts'];

test('a complete, disjoint partition passes', () => {
  assert.deepEqual(checkPlan({ all: files, rest: files, shards: [['p/a.spec.ts', 'p/d.spec.ts'], ['p/b.spec.ts', 'p/e.spec.ts'], ['p/c.spec.ts']] }), []);
});

test('a file in no shard fails (the silent-drop risk)', () => {
  const p = checkPlan({ all: files, rest: files, shards: [['p/a.spec.ts', 'p/d.spec.ts'], ['p/b.spec.ts', 'p/e.spec.ts']] });
  assert.ok(p.some((x) => x.includes('p/c.spec.ts is in NO shard')), p.join('\n'));
});

test('a file in two shards fails', () => {
  const p = checkPlan({ all: files, rest: files, shards: [['p/a.spec.ts', 'p/b.spec.ts', 'p/c.spec.ts'], ['p/c.spec.ts', 'p/d.spec.ts', 'p/e.spec.ts']] });
  assert.ok(p.some((x) => x.includes('p/c.spec.ts is in shard 1 and shard 2')), p.join('\n'));
});

test('a shard file outside the unsharded set fails, and an empty shard fails', () => {
  const p = checkPlan({ all: files, rest: files, shards: [[...files, 'p/x.spec.ts'], []] });
  assert.ok(p.some((x) => x.includes('p/x.spec.ts (shard 1) is not in the split set')));
  assert.ok(p.some((x) => x.includes('shard 2/2 is empty')));
});

test('an empty unsharded list fails', () => {
  assert.ok(checkPlan({ all: [], rest: [], shards: [[]] }).length > 0);
});

test('first files: first + shards must equal the unsharded set, and not overlap', () => {
  const rest = files.slice(1);
  assert.deepEqual(checkPlan({ all: files, first: ['p/a.spec.ts'], rest, shards: [['p/b.spec.ts', 'p/c.spec.ts'], ['p/d.spec.ts', 'p/e.spec.ts']] }), []);
  const lost = checkPlan({ all: files, first: [], rest, shards: [['p/b.spec.ts', 'p/c.spec.ts'], ['p/d.spec.ts', 'p/e.spec.ts']] });
  assert.ok(lost.some((x) => x.includes('p/a.spec.ts is in neither')), lost.join('\n'));
  const both = checkPlan({ all: files, first: ['p/a.spec.ts'], rest: files, shards: [files] });
  assert.ok(both.some((x) => x.includes('both a first file')));
});

test('affected mode: Jest and the selection tool must agree', () => {
  const p = checkPlan({ all: files, rest: files, shards: [files], related: files.slice(0, 4) });
  assert.ok(p.some((x) => x.includes('p/e.spec.ts is listed by Jest but not by the affected-test selection')));
  const q = checkPlan({ all: files.slice(0, 4), rest: files.slice(0, 4), shards: [files.slice(0, 4)], related: files });
  assert.ok(q.some((x) => x.includes('p/e.spec.ts relates to the change but Jest does not list it')));
});

const plan = { version: 1, mode: 'full', shardCount: 2, all: files, first: ['p/a.spec.ts'], shards: [['p/b.spec.ts', 'p/c.spec.ts'], ['p/d.spec.ts', 'p/e.spec.ts']] };
const ok = (f, status = 'passed', assertions = [{ status: 'passed' }]) => ({ name: abs(f), status, assertionResults: assertions });
const result = (testResults, extra = {}) => ({ numFailedTests: 0, numRuntimeErrorTestSuites: 0, testResults, ...extra });

test('verify: exactly the planned files, all passing, passes (shard 1 includes the first files)', () => {
  assert.deepEqual(verifyShard(plan, 1, [{ file: 'first.json', json: result([ok('p/a.spec.ts')]) }, { file: 'rest.json', json: result([ok('p/b.spec.ts'), ok('p/c.spec.ts')]) }]), []);
  assert.deepEqual(verifyShard(plan, 2, [{ file: 'r.json', json: result([ok('p/d.spec.ts'), ok('p/e.spec.ts', 'skipped', [{ status: 'pending' }])]) }]), []);
});

test('verify: a planned file that did not run fails', () => {
  const p = verifyShard(plan, 2, [{ file: 'r.json', json: result([ok('p/d.spec.ts')]) }]);
  assert.ok(p.some((x) => x.includes('p/e.spec.ts was planned for shard 2 but did not run')));
});

test('verify: shard 1 without its first files fails', () => {
  const p = verifyShard(plan, 1, [{ file: 'rest.json', json: result([ok('p/b.spec.ts'), ok('p/c.spec.ts')]) }]);
  assert.ok(p.some((x) => x.includes('p/a.spec.ts was planned for shard 1')));
});

test('verify: an unplanned or doubled file fails', () => {
  const p = verifyShard(plan, 2, [{ file: 'r.json', json: result([ok('p/d.spec.ts'), ok('p/e.spec.ts'), ok('p/b.spec.ts'), ok('p/d.spec.ts')]) }]);
  assert.ok(p.some((x) => x.includes('p/b.spec.ts ran in shard 2 but was not planned')));
  assert.ok(p.some((x) => x.includes('p/d.spec.ts ran twice')));
});

test('verify: a failed file, a failed test, or a file that failed to run fails', () => {
  assert.ok(verifyShard(plan, 2, [{ file: 'r.json', json: result([ok('p/d.spec.ts'), ok('p/e.spec.ts', 'failed', [{ status: 'failed' }])], { numFailedTests: 1 }) }]).length);
  assert.ok(verifyShard(plan, 2, [{ file: 'r.json', json: result([ok('p/d.spec.ts'), ok('p/e.spec.ts', 'failed', [])], { numRuntimeErrorTestSuites: 1 }) }]).length);
  assert.ok(verifyShard(plan, 2, [{ file: 'r.json', json: result([ok('p/d.spec.ts'), ok('p/e.spec.ts', 'weird')]) }]).length);
});

test('verify: a missing or unreadable result file fails; no passing test fails', () => {
  assert.ok(verifyShard(plan, 2, [{ file: 'missing.json', json: undefined }]).some((x) => x.includes('no Jest result')));
  assert.ok(verifyShard(plan, 2, [{ file: 'bad.json', json: null }]).some((x) => x.includes('not a Jest --json result')));
  assert.ok(verifyShard(plan, 2, []).some((x) => x.includes('no Jest result file was given')));
  const skippedOnly = result([ok('p/d.spec.ts', 'skipped', [{ status: 'pending' }]), ok('p/e.spec.ts', 'skipped', [{ status: 'pending' }])]);
  assert.ok(verifyShard(plan, 2, [{ file: 'r.json', json: skippedOnly }]).some((x) => x.includes('no test passed')));
});

test('verify: a shard outside the plan, or a malformed plan, fails', () => {
  assert.ok(verifyShard(plan, 3, []).length);
  assert.ok(verifyShard(plan, 0, []).length);
  assert.ok(verifyShard({ version: 2 }, 1, []).length);
  assert.ok(verifyShard(undefined, 1, []).length);
});

test("verify: selection 'none' passes only when nothing ran", () => {
  const none = { version: 1, mode: 'none', shardCount: 1, all: [], first: [], shards: [[]] };
  assert.deepEqual(verifyShard(none, 1, [{ file: 'r.json', json: undefined }]), []);
  assert.ok(verifyShard(none, 1, [{ file: 'r.json', json: result([ok('p/a.spec.ts')]) }]).some((x) => x.includes('not planned')));
});

test('parseArgs: --results takes every following path; a flag without a value fails', () => {
  assert.deepEqual(parseArgs(['--plan', 'p.json', '--shard', '2', '--results', 'a.json', 'b.json']).results, ['a.json', 'b.json']);
  assert.throws(() => parseArgs(['--plan']));
  assert.throws(() => parseArgs(['--nope', 'x']));
});
