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
 * Only `shard()` changes. The order inside a shard (`sort()`) stays Jest's default.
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

class DurationSequencer extends Sequencer {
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
module.exports.relKey = relKey;
module.exports.readTimings = readTimings;
module.exports.TIMINGS_FILE = TIMINGS_FILE;
