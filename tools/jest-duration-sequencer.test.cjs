'use strict';
// node --test tools/jest-duration-sequencer.test.cjs tools/ci-affected-tests.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Sequencer = require('./jest-duration-sequencer.cjs');
const { partition } = Sequencer;
const { collect } = require('./jest-shard-timings.cjs');

const items = (spec) => Object.entries(spec).map(([key, seconds]) => ({ key, seconds }));

function assertPartition(shards, keys) {
  const all = shards.flat();
  assert.equal(all.length, keys.length, 'every file in exactly one shard (count)');
  assert.deepEqual([...all].sort(), [...keys].sort(), 'every file in exactly one shard (identity)');
}

test('a complete, disjoint partition for every shard count, timed and untimed files mixed', () => {
  const spec = { 'a.spec.ts': 100, 'b.spec.ts': 3, 'c.spec.ts': 50, 'd.spec.ts': undefined, 'e.spec.ts': 7, 'f.spec.ts': undefined };
  for (let n = 1; n <= 8; n += 1) assertPartition(partition(items(spec), n), Object.keys(spec));
});

test('balances by duration: the slow file gets a shard to itself', () => {
  const shards = partition(items({ slow: 90, a: 30, b: 30, c: 30 }), 2);
  const sums = shards.map((s) => s.reduce((t, k) => t + { slow: 90, a: 30, b: 30, c: 30 }[k], 0));
  assert.deepEqual(sums, [90, 90]);
  assert.deepEqual(shards[0], ['slow']);
});

test('deterministic: the same input in any order gives the same shards (every shard process computes the same split)', () => {
  const spec = { x: 5, y: 5, z: 5, w: undefined, v: undefined, u: 1 };
  const a = partition(items(spec), 3);
  const b = partition(items(spec).reverse(), 3);
  assert.deepEqual(a, b);
});

test('new files (no saved duration) fall back to path order and still land in exactly one shard', () => {
  const shards = partition(items({ 'b.new': undefined, 'a.new': undefined, 'c.new': undefined }), 2);
  assertPartition(shards, ['a.new', 'b.new', 'c.new']);
  assert.deepEqual(shards, [['a.new', 'c.new'], ['b.new']]);
});

test('no timings at all (missing file) is still a full partition', () => {
  const keys = Array.from({ length: 23 }, (_, i) => `f${String(i).padStart(2, '0')}.spec.ts`);
  const shards = partition(keys.map((key) => ({ key })), 3);
  assertPartition(shards, keys);
  assert.deepEqual(shards.map((s) => s.length), [8, 8, 7]);
});

test('refuses a nonsensical shard count', () => {
  assert.throws(() => partition(items({ a: 1 }), 0));
  assert.throws(() => partition(items({ a: 1 }), 1.5));
});

test('the Jest sequencer: shards of the real API objects reunite into the whole suite, and a missing timings file is tolerated', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seq-'));
  try {
    fs.writeFileSync(path.join(root, 'jest-shard-timings.json'), JSON.stringify({ files: { 'src/a.spec.ts': 60, 'src/b.spec.ts': 1 } }));
    const tests = ['a', 'b', 'c', 'd', 'e'].map((n) => ({ path: path.join(root, 'src', `${n}.spec.ts`), context: { config: { rootDir: root } } }));
    const seq = new Sequencer({ contexts: [], globalConfig: {} });
    const shards = [1, 2, 3].map((i) => seq.shard(tests, { shardIndex: i, shardCount: 3 }));
    assertPartition(shards.map((s) => s.map((t) => t.path)), tests.map((t) => t.path));
    assert.deepEqual(shards[0].map((t) => path.basename(t.path)), ['a.spec.ts'], 'the 60 s file alone');
    fs.rmSync(path.join(root, 'jest-shard-timings.json'));
    const fallback = [1, 2].map((i) => seq.shard(tests, { shardIndex: i, shardCount: 2 }));
    assertPartition(fallback.map((s) => s.map((t) => t.path)), tests.map((t) => t.path));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('RUN_FIRST files run before, RUN_LAST files after, every other file of their shard, each in list order; nothing else moves', () => {
  const { pinEnds, RUN_FIRST, RUN_LAST } = Sequencer;
  const id = (k) => k;
  assert.deepEqual(pinEnds(['x', 'last2', 'y', 'last1', 'z'], id, [], ['last1', 'last2']), ['x', 'y', 'z', 'last1', 'last2']);
  assert.deepEqual(pinEnds(['x', 'first2', 'y', 'first1'], id, ['first1', 'first2'], []), ['first1', 'first2', 'x', 'y']);
  assert.deepEqual(pinEnds(['last1', 'x', 'first1', 'y'], id, ['first1'], ['last1']), ['first1', 'x', 'y', 'last1']);
  assert.deepEqual(pinEnds(['x', 'y'], id, ['first1'], ['last1']), ['x', 'y'], 'no pinned file in this shard: unchanged');
  assert.ok(RUN_LAST.includes('src/__tests__/integration/containment-suspend-test-accounts.integration.spec.ts'));
  assert.ok(RUN_FIRST.includes('src/__tests__/upgrade-ledger/ledger-http.integration.spec.ts'));
  assert.deepEqual(RUN_FIRST.filter((k) => RUN_LAST.includes(k)), [], 'no file is pinned to both ends');
  for (const k of [...RUN_FIRST, ...RUN_LAST]) {
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'packages', 'rab-server', k)), `${k} exists (a renamed file would silently lose its pin)`);
  }
});

test("the Jest sequencer sort keeps Jest's order, runs a RUN_FIRST file first and a RUN_LAST file last", () => {
  const root = path.join(__dirname, '..', 'packages', 'rab-server');
  const mk = (rel, size) => ({ path: path.join(root, rel), context: { config: { rootDir: root }, hasteFS: { getSize: () => size } } });
  const last = mk(Sequencer.RUN_LAST[0], 10_000_000);
  const first = mk(Sequencer.RUN_FIRST[0], 1);
  const tests = [mk('src/a.spec.ts', 3), last, first, mk('src/b.spec.ts', 2)];
  const seq = new Sequencer({ contexts: [], globalConfig: {} });
  const sorted = seq.sort(tests);
  assert.equal(sorted[0], first, 'the smallest file, which Jest alone would run last, runs first');
  assert.equal(sorted[sorted.length - 1], last, 'the biggest file, which Jest alone would run first, runs last');
  assert.deepEqual(sorted.slice(1, 3).map((t) => path.basename(t.path)), ['a.spec.ts', 'b.spec.ts']);
});

test('the committed rab-server timings file parses and the sequencer splits its own list evenly', () => {
  const file = path.join(__dirname, '..', 'packages', 'rab-server', 'jest-shard-timings.json');
  const files = JSON.parse(fs.readFileSync(file, 'utf8')).files;
  const keys = Object.keys(files);
  assert.ok(keys.length > 100, 'a real timings file');
  for (const [k, v] of Object.entries(files)) {
    assert.ok(/^src\/.+\.spec\.ts$/.test(k), `key ${k} is a project-relative spec path`);
    assert.ok(typeof v === 'number' && v >= 0, `duration of ${k}`);
  }
  const shards = partition(items(files), 3);
  assertPartition(shards, keys);
  const sums = shards.map((s) => s.reduce((t, k) => t + files[k], 0));
  const max = Math.max(...sums);
  const longest = Math.max(...Object.values(files));
  assert.ok(max - Math.min(...sums) <= longest, `balanced within one file (${sums.map(Math.round).join(' / ')})`);
});

test('jest-shard-timings: runner paths become project-relative keys; the largest duplicate wins', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tim-'));
  try {
    const project = path.join(root, 'packages', 'rab-server');
    fs.mkdirSync(path.join(project, 'src'), { recursive: true });
    fs.writeFileSync(path.join(project, 'src', 'a.spec.ts'), '');
    const result = path.join(root, 'r.json');
    fs.writeFileSync(
      result,
      JSON.stringify({
        testResults: [
          { name: '/home/runner/work/r/r/packages/rab-server/src/a.spec.ts', startTime: 1000, endTime: 3500 },
          { name: '/home/runner/work/r/r/packages/rab-server/src/a.spec.ts', startTime: 0, endTime: 4000 },
          { name: '/home/runner/work/r/r/packages/rab-server/src/gone.spec.ts', startTime: 0, endTime: 1000 },
        ],
      }),
    );
    const { files } = collect(project, [result]);
    assert.deepEqual(files, { 'src/a.spec.ts': 4 });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
