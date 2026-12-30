// node --test packages/rab-e2e-testing/live/live-shard.test.mjs (Node built-ins only; no browser, no server)
import assert from 'node:assert/strict';
import test from 'node:test';

import { buildPlan, checkShards, expectedPairs, listedPairs, parseRan, parseShard } from './live-shard.mjs';

const liveSpecs = {
  console: ['smoke', 'cookie-race', 'session-race'],
  qa: ['devices-sessions-live'],
  single: ['one-address-session'],
  singleProjects: { chromium: ['single-chromium'], all: ['single-chromium', 'single-firefox'] },
};
const P = (project, spec) => `${project}\t${spec}`;
const ALL = expectedPairs(liveSpecs, 'chromium');
const report = (pairs) => ({
  suites: pairs.map((p) => {
    const [projectName, spec] = p.split('\t');
    return { file: `${spec}.spec.ts`, specs: [{ file: `${spec}.spec.ts`, tests: [{ projectName }] }] };
  }),
});
const shardsOf = (parts) =>
  parts.map((selected, i) => ({
    plan: { browsers: 'chromium', shard: `${i + 1}/${parts.length}`, expected: ALL, selected: [...selected].sort() },
    ran: selected.map((p) => ({ project: p.split('\t')[0], spec: p.split('\t')[1], result: 'pass' })),
  }));
const SPLIT = [[P('console', 'cookie-race'), P('console', 'session-race')], [P('console', 'smoke')], [P('qa', 'devices-sessions-live'), P('single-chromium', 'one-address-session')]];

test('parseShard accepts N/M and empty, refuses everything else', () => {
  assert.deepEqual(parseShard('2/3'), { current: 2, total: 3 });
  assert.equal(parseShard(''), null);
  for (const bad of ['0/3', '4/3', '3', '1/0', 'a/b', '1/3 ', '-1/3', '1/30']) assert.throws(() => parseShard(bad), bad);
});

test('expectedPairs follows live-specs.json and the browser mode', () => {
  assert.deepEqual(ALL, [P('console', 'cookie-race'), P('console', 'session-race'), P('console', 'smoke'), P('qa', 'devices-sessions-live'), P('single-chromium', 'one-address-session')]);
  assert.equal(expectedPairs(liveSpecs, 'all').length, 6);
  assert.throws(() => expectedPairs(liveSpecs, 'webkit'));
});

test('listedPairs reads nested suites and refuses load errors', () => {
  const r = { suites: [{ file: 'a.spec.ts', specs: [], suites: [{ specs: [{ file: 'a.spec.ts', tests: [{ projectName: 'console' }, { projectName: 'console' }] }] }] }] };
  assert.deepEqual(listedPairs(r), [P('console', 'a')]);
  assert.throws(() => listedPairs({ errors: [{ message: 'boom' }], suites: [] }), /load errors/);
});

test('buildPlan: the unsharded --list must equal live-specs.json', () => {
  assert.throws(() => buildPlan({ browsers: 'chromium', shard: '1/3', liveSpecs, unsharded: ALL.slice(1), sharded: ALL.slice(1, 2) }), /differs/);
  const plan = buildPlan({ browsers: 'chromium', shard: '1/3', liveSpecs, unsharded: listedPairs(report(ALL)), sharded: SPLIT[0] });
  assert.deepEqual(plan.specs, ['cookie-race', 'session-race']);
  assert.equal(plan.shard, '1/3');
});

test('buildPlan fails closed on an empty shard, an outside pair, an unknown mode and a sharded all-browser run', () => {
  assert.throws(() => buildPlan({ browsers: 'chromium', shard: '2/3', liveSpecs, unsharded: ALL, sharded: [] }), /no live spec/);
  assert.throws(() => buildPlan({ browsers: 'chromium', shard: '2/3', liveSpecs, unsharded: ALL, sharded: [P('console', 'nope')] }), /outside/);
  assert.throws(() => buildPlan({ browsers: 'firefox', shard: '', liveSpecs, unsharded: ALL, sharded: [] }), /browsers/);
  assert.throws(() => buildPlan({ browsers: 'all', shard: '1/2', liveSpecs, unsharded: expectedPairs(liveSpecs, 'all'), sharded: [] }), /only the Chromium/);
  const all = buildPlan({ browsers: 'all', shard: '', liveSpecs, unsharded: expectedPairs(liveSpecs, 'all'), sharded: [] });
  assert.deepEqual(all.specs, [], 'unsharded: run-live.sh gets no names and runs everything');
});

test('checkShards passes a complete, disjoint, fully passed split', () => {
  assert.deepEqual(checkShards(shardsOf(SPLIT)), []);
});

test('checkShards passes the unsharded (all-browser) run', () => {
  const shards = [{ plan: { browsers: 'all', shard: '', expected: ALL, selected: ALL }, ran: ALL.map((p) => ({ project: p.split('\t')[0], spec: p.split('\t')[1], result: 'pass' })) }];
  assert.deepEqual(checkShards(shards), []);
});

test('checkShards catches every way a split could lose or double a test', () => {
  const cases = {
    'no shard at all': [],
    'a missing shard': shardsOf(SPLIT).slice(0, 2),
    'a dropped pair': shardsOf([SPLIT[0], [], SPLIT[2]]),
    'a doubled pair': shardsOf([SPLIT[0], [...SPLIT[1], P('console', 'cookie-race')], SPLIT[2]]),
    'an unknown pair': shardsOf([SPLIT[0], [...SPLIT[1], P('console', 'ghost')], SPLIT[2]]),
  };
  for (const [label, shards] of Object.entries(cases)) assert.notDeepEqual(checkShards(shards), [], label);

  const failed = shardsOf(SPLIT);
  failed[1].ran[0].result = 'fail';
  assert.match(checkShards(failed).join('\n'), /fail/);

  const notRun = shardsOf(SPLIT);
  notRun[2].ran.pop();
  assert.match(checkShards(notRun).join('\n'), /ran 0 time/);

  const ranTwice = shardsOf(SPLIT);
  ranTwice[0].ran.push({ ...ranTwice[0].ran[0] });
  assert.match(checkShards(ranTwice).join('\n'), /ran 2 time/);

  const ranExtra = shardsOf(SPLIT);
  ranExtra[1].ran.push({ project: 'qa', spec: 'devices-sessions-live', result: 'pass' });
  assert.match(checkShards(ranExtra).join('\n'), /did not plan/);

  const otherExpected = shardsOf(SPLIT);
  otherExpected[2].plan.expected = ALL.slice(1);
  assert.match(checkShards(otherExpected).join('\n'), /different unsharded set/);

  const mixedTotals = shardsOf(SPLIT);
  mixedTotals[2].plan.shard = '3/4';
  assert.match(checkShards(mixedTotals).join('\n'), /shard count/);

  const duplicateShard = shardsOf(SPLIT);
  duplicateShard[2].plan.shard = '2/3';
  assert.notDeepEqual(checkShards(duplicateShard), []);
});

test('parseRan reads the runner record', () => {
  assert.deepEqual(parseRan('console\tsmoke\tpass\n\nqa\tdevices-sessions-live\tfail\n'), [
    { project: 'console', spec: 'smoke', result: 'pass' },
    { project: 'qa', spec: 'devices-sessions-live', result: 'fail' },
  ]);
});
