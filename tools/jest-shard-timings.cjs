#!/usr/bin/env node
'use strict';
/**
 * Writes <project>/jest-shard-timings.json (read by tools/jest-duration-sequencer.cjs) from Jest `--json` result files.
 *
 * Refresh from the latest green main run of ci-server (the `test` job uploads jest-results-server-<shard>):
 *
 *   run=$(gh run list --workflow ci-server.yaml --branch main --status success --limit 1 --json databaseId --jq '.[0].databaseId')
 *   gh run download "$run" -p 'jest-results-server-[0-9]*' -D /tmp/jest-results
 *   node tools/jest-shard-timings.cjs packages/rab-server /tmp/jest-results/*\/rab-server-*.json
 *
 * Per file: the wall time Jest measured for it (endTime - startTime), rounded to 0.1 s. A file present in several
 * results (shouldn't happen for one run) keeps its largest value. Files that are no longer in the project are dropped by
 * the sequencer anyway (it only looks up the tests Jest found); they are also dropped here when their path is gone.
 * Output is sorted by path so a refresh diff is readable. Nothing but paths and seconds is written.
 */
const fs = require('node:fs');
const path = require('node:path');

function collect(projectDir, resultFiles) {
  const root = path.resolve(projectDir);
  const marker = `/${path.basename(root)}/`;
  const files = new Map();
  let suites = 0;
  for (const f of resultFiles) {
    const r = JSON.parse(fs.readFileSync(f, 'utf8'));
    for (const t of r.testResults ?? []) {
      if (typeof t.startTime !== 'number' || typeof t.endTime !== 'number') continue;
      // The CI runner path (/home/runner/work/<repo>/<repo>/packages/rab-server/src/...) → src/...
      const name = String(t.name).split('\\').join('/');
      const at = name.lastIndexOf(marker);
      if (at < 0) continue;
      const key = name.slice(at + marker.length);
      const seconds = Math.round(Math.max(0, t.endTime - t.startTime) / 100) / 10;
      files.set(key, Math.max(files.get(key) ?? 0, seconds));
      suites += 1;
    }
  }
  const present = [...files.keys()].filter((k) => fs.existsSync(path.join(root, k))).sort();
  return { suites, files: Object.fromEntries(present.map((k) => [k, files.get(k)])) };
}

function main(argv) {
  const [projectDir, ...results] = argv;
  if (!projectDir || !results.length) {
    process.stderr.write('usage: jest-shard-timings.cjs <project dir> <jest --json result>...\n');
    return 2;
  }
  const { suites, files } = collect(projectDir, results);
  const n = Object.keys(files).length;
  if (!n) {
    process.stderr.write('refusing: no test file durations found in the given results\n');
    return 1;
  }
  const out = {
    $comment: 'Per-file Jest durations (seconds) for tools/jest-duration-sequencer.cjs. Regenerate with tools/jest-shard-timings.cjs; do not edit by hand.',
    generatedFrom: results.map((r) => path.basename(r)).sort(),
    files,
  };
  const target = path.join(projectDir, 'jest-shard-timings.json');
  fs.writeFileSync(target, `${JSON.stringify(out, null, 2)}\n`);
  const total = Object.values(files).reduce((a, b) => a + b, 0);
  process.stdout.write(`wrote ${target}: ${n} files (${suites} results), ${Math.round(total)} s in total\n`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { collect };
