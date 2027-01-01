#!/usr/bin/env node
// ci-upgrade-with-data: compares the facts data-facts.sql printed BEFORE the upgrade (on the previous version's seeded
// database) with the facts it printed AFTER the new version's migrations ran on that same database.
//
//   node compare-facts.mjs <before.txt> <after.txt> [--allow <allowed-changes.txt>]
//
// Each fact is one `kind|key|value` line (see data-facts.sql). Rules:
//   rows|<table>|<org>     must exist after with the SAME value (count and md5 of the sorted ids): no tenant row lost,
//                          added or re-keyed in a table the previous version already had. A table new after the upgrade
//                          is allowed (reported).
//   count|<table>          must exist after and be >= before (a non-tenant table may grow, e.g. the migration ledger;
//                          it must not lose rows). A table new after the upgrade is allowed (reported).
//   fk|<child>.<name>      every FOREIGN KEY, old or new, has 0 orphan rows after.
//   schemas|workspace      equal before and after, and > 0.
// A deliberate change (a migration that drops a table or rewrites its ids) is listed in the allow file, one
// `kind|key` per line followed by `  # reason`; an allowed fact is reported, never silently skipped. An allow line that
// matches nothing is stale and FAILS the run (exit 1): once its PR merges, later PRs' bases already hold the change, and a
// line left behind would silently allow the same loss again. Remove it in the next PR.
// Exit 0 = all rules hold, 1 = a rule failed, 2 = bad input.
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const allowAt = args.indexOf('--allow');
const allowFile = allowAt >= 0 ? args[allowAt + 1] : undefined;
const files = allowAt >= 0 ? args.filter((_, i) => i !== allowAt && i !== allowAt + 1) : args;
if (files.length !== 2 || (allowAt >= 0 && !allowFile)) {
  process.stderr.write('usage: compare-facts.mjs <before.txt> <after.txt> [--allow <allowed-changes.txt>]\n');
  process.exit(2);
}

function readFacts(file) {
  const facts = new Map();
  for (const [i, raw] of readFileSync(file, 'utf8').split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line) continue;
    const first = line.indexOf('|');
    const last = line.lastIndexOf('|');
    if (first <= 0 || last <= first) {
      process.stderr.write(`${file}:${i + 1}: not a kind|key|value line\n`);
      process.exit(2);
    }
    const id = line.slice(0, last);
    if (facts.has(id)) {
      process.stderr.write(`${file}:${i + 1}: fact ${id} appears twice\n`);
      process.exit(2);
    }
    facts.set(id, line.slice(last + 1));
  }
  return facts;
}

function readAllow(file) {
  const allowed = new Map();
  if (!file) return allowed;
  for (const [i, raw] of readFileSync(file, 'utf8').split(/\r?\n/).entries()) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (!/^(rows|count|fk|schemas)\|\S+$/.test(line)) {
      process.stderr.write(`${file}:${i + 1}: an allow line is kind|key (kind rows, count, fk or schemas)\n`);
      process.exit(2);
    }
    allowed.set(line, false);
  }
  return allowed;
}

const before = readFacts(files[0]);
const after = readFacts(files[1]);
const allowed = readAllow(allowFile);
const failures = [];
const notes = [];
const kindOf = (id) => id.slice(0, id.indexOf('|'));

function fail(id, message) {
  if (allowed.has(id)) {
    allowed.set(id, true);
    notes.push(`ALLOWED ${id}: ${message}`);
  } else {
    failures.push(`${id}: ${message}`);
  }
}

if (![...before.keys()].some((id) => kindOf(id) === 'rows')) {
  failures.push('before: no rows| fact at all (the seed wrote no tenant row, so the comparison would be vacuous)');
}

for (const [id, was] of before) {
  const kind = kindOf(id);
  const now = after.get(id);
  if (kind === 'rows') {
    if (now === undefined) fail(id, `was ${was}, gone after the upgrade (table dropped or organisation_id removed)`);
    else if (now !== was) fail(id, `was ${was}, now ${now} (rows lost, added or re-keyed)`);
  } else if (kind === 'count') {
    if (now === undefined) fail(id, `had ${was} row(s), the table is gone after the upgrade`);
    else if (BigInt(now) < BigInt(was)) fail(id, `had ${was} row(s), now ${now}`);
  } else if (kind === 'schemas') {
    if (now !== was) fail(id, `was ${was}, now ${now ?? 'missing'}`);
  }
}
for (const [id, now] of after) {
  const kind = kindOf(id);
  if (kind === 'fk') {
    if (now !== '0') fail(id, `${now} orphan row(s) after the upgrade`);
  } else if (!before.has(id) && (kind === 'rows' || kind === 'count')) {
    notes.push(`new after the upgrade: ${id}|${now}`);
  }
}
if ((after.get('schemas|workspace') ?? '0') === '0') failures.push('schemas|workspace: no workspace schema after the upgrade');
for (const [id, used] of allowed) {
  if (!used) failures.push(`STALE allow line ${id}: matches no change (remove it once its PR has merged)`);
}

const count = (m, k) => [...m.keys()].filter((id) => kindOf(id) === k).length;
process.stdout.write(
  `[compare-facts] before: ${before.size} facts (${count(before, 'rows')} rows, ${count(before, 'count')} count, ${count(before, 'fk')} fk); ` +
    `after: ${after.size} facts (${count(after, 'rows')} rows, ${count(after, 'count')} count, ${count(after, 'fk')} fk)\n`,
);
for (const n of notes) process.stdout.write(`[compare-facts] ${n}\n`);
for (const f of failures) process.stdout.write(`[compare-facts] FAIL ${f}\n`);
process.stdout.write(failures.length ? `[compare-facts] FAILED: ${failures.length} rule(s) broken\n` : '[compare-facts] PASS: no tenant row lost, added or re-keyed; no orphan\n');
process.exit(failures.length ? 1 : 0);
