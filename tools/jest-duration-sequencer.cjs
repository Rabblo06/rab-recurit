'use strict';
/**
 * Duration-balanced Jest shards (CI audit 2026-12-09, owner decision A).
 *
 * Jest's default `--shard` splits by a hash of each test path, so one shard can get most of the slow suites (measured on
 * main: 1,246 s vs 2,843 s for the same suite). This sequencer splits with the saved per-file durations instead:
 *
 *   1. Files that have a saved duration, slowest first (ties by path), each go to the shard whose running total is
 *      smallest (ties: the lowest shard index). This is the classic longest-processing-time greedy partition.
 *   2. Files with NO saved duration (a new suite, or a renamed one) go after them in path order, each costed at the median
 *      saved duration, with the same rule. A new file therefore always lands in exactly one shard, never zero.
 *
 * The timings file is `<rootDir>/jest-shard-timings.json` (written by tools/jest-shard-timings.cjs from the jest-results
 * artifacts CI uploads). A missing or unreadable timings file makes every file "new": the split is then path order,
 * still a complete and disjoint partition.
 *
 * Every shard computes the SAME partition from the same inputs (the full test list and the committed timings file), so
 * the union of the shards is the whole suite and no file runs twice. tools/jest-duration-sequencer.test.cjs checks this.
 * `shard()` changes the split. The order inside a shard (`sort()`) stays Jest's default, except that the files in RUN_FIRST
 * run before, and the files in RUN_LAST after, every other file of their shard (see both).
 */
const fs = require('node:fs');
const path = require('node:path');
const Sequencer = require('@jest/test-sequencer').default;

const TIMINGS_FILE = 'jest-shard-timings.json';

/** Repo-independent key: the test path relative to the project's rootDir, with forward slashes. */
function relKey(rootDir, testPath) {
  return path.relative(rootDir, testPath).split(path.sep).join('/');
}

function readTimings(rootDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(rootDir, TIMINGS_FILE), 'utf8'));
    const files = raw && typeof raw.files === 'object' && raw.files ? raw.files : {};
    const out = new Map();
    for (const [k, v] of Object.entries(files)) if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out.set(k, v);
    return out;
  } catch {
    return new Map();
  }
}

function median(values) {
  if (!values.length) return 1;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Pure partition: items are { key, seconds|undefined }. Returns an array of shardCount arrays of keys.
 * Exported for the unit test; the sequencer below is a thin wrapper.
 */
function partition(items, shardCount) {
  if (!Number.isInteger(shardCount) || shardCount < 1) throw new Error(`invalid shard count ${shardCount}`);
  const byKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const known = items.filter((i) => typeof i.seconds === 'number').sort((a, b) => b.seconds - a.seconds || byKey(a, b));
  const unknown = items.filter((i) => typeof i.seconds !== 'number').sort(byKey);
  const estimate = median(known.map((i) => i.seconds));
  const shards = Array.from({ length: shardCount }, () => ({ total: 0, keys: [] }));
  const place = (key, seconds) => {
    let best = 0;
    for (let s = 1; s < shardCount; s += 1) if (shards[s].total < shards[best].total) best = s;
    shards[best].keys.push(key);
    shards[best].total += seconds;
  };
  for (const i of known) place(i.key, i.seconds);
  for (const i of unknown) place(i.key, estimate);
  return shards.map((s) => s.keys);
}

/**
 * Files whose setup wipes state the whole in-band database shares, so no other file of the same run may come after them.
 * containment-suspend-test-accounts and ops-owner-login run `TRUNCATE core.organisation CASCADE` (each needs "nothing else
 * exists yet"); the cascade also empties core.manager_workspace and with it core.upgrade_migration, instance rows included, so a later file
 * that runs the real start (workspace-command-runner-start) found a logbook with workspace rows and no instance row and was
 * refused (refused-prior-upgrade-rows). Jest's hash split happened to keep the two apart; a duration split does not.
 * Project-relative paths (relKey). Order among RUN_LAST files: this list's order.
 */
const RUN_LAST = Object.freeze([
  'src/__tests__/integration/containment-suspend-test-accounts.integration.spec.ts',
  'src/__tests__/integration/ops-owner-login.integration.spec.ts',
]);

/**
 * Files that assert a pristine fleet: the state the CI prepare job built (owner-login test database, instance logbook rows,
 * no workspace yet), before any other file of the shard can have left a workspace or a logbook row behind. ledger-http
 * LH-1 asserts /readyz `upgradeFailed: false` on a fresh install at the code's version; one READY workspace without a
 * logbook row left by ANY earlier file of the shard turns that into `true` (runs 48536259317, 48551248899). The fleet
 * invariant in the integration test environment (helpers/fixture-schema-cleanup-environment.ts) fails the file that leaves
 * one; this keeps the assertion about a fresh install measured on one. Project-relative paths; order: this list's order.
 * The other upgrade-status specs (patch-release-upgrade, cross-upgrade-resume) tolerate foreign workspaces explicitly, and
 * fresh-install-replay creates its own databases, so they need no pin.
 */
const RUN_FIRST = Object.freeze(['src/__tests__/upgrade-ledger/ledger-http.integration.spec.ts']);

/*
 * Both pin lists are project-relative (relKey), and since CI speed Step 2 (2026-12-28) rab-worker's jest.config.ts uses this
 * sequencer too: a file at one of these paths in ANY project using it is pinned the same way. Today every entry is a
 * rab-server path and rab-worker has no file at any of them; a worker file that needs no pin must not be created at one of
 * these paths (or scope the lists by project first). Review I-4.
 */

/**
 * Pure: `ordered` keeps its order, with the RUN_FIRST keys moved to the front and the RUN_LAST keys to the end, each in its
 * list's order. Exported for the unit test.
 */
function pinEnds(ordered, keyOf, runFirst = RUN_FIRST, runLast = RUN_LAST) {
  const first = new Map(runFirst.map((k, i) => [k, i]));
  const last = new Map(runLast.map((k, i) => [k, i]));
  const byRank = (rank) => (a, b) => rank.get(keyOf(a)) - rank.get(keyOf(b));
  const head = ordered.filter((t) => first.has(keyOf(t))).sort(byRank(first));
  const middle = ordered.filter((t) => !first.has(keyOf(t)) && !last.has(keyOf(t)));
  const tail = ordered.filter((t) => last.has(keyOf(t))).sort(byRank(last));
  return [...head, ...middle, ...tail];
}

class DurationSequencer extends Sequencer {
  sort(tests) {
    const sorted = super.sort(tests);
    const keyOf = (t) => relKey(t.context.config.rootDir, t.path);
    return sorted && typeof sorted.then === 'function' ? sorted.then((s) => pinEnds(s, keyOf)) : pinEnds(sorted, keyOf);
  }

  shard(tests, { shardIndex, shardCount }) {
    if (!tests.length) return [];
    const rootDir = tests[0].context.config.rootDir;
    const timings = readTimings(rootDir);
    const byKey = new Map();
    for (const t of tests) byKey.set(relKey(t.context.config.rootDir, t.path), t);
    const items = [...byKey.keys()].map((key) => ({ key, seconds: timings.get(key) }));
    const shards = partition(items, shardCount);
    return shards[shardIndex - 1].map((k) => byKey.get(k));
  }
}

module.exports = DurationSequencer;
module.exports.default = DurationSequencer;
module.exports.partition = partition;
module.exports.pinEnds = pinEnds;
module.exports.RUN_FIRST = RUN_FIRST;
module.exports.RUN_LAST = RUN_LAST;
module.exports.relKey = relKey;
module.exports.readTimings = readTimings;
module.exports.TIMINGS_FILE = TIMINGS_FILE;
