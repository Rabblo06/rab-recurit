// Self-test for compare-facts.mjs: node --test packages/rab-e2e-testing/upgrade/compare-facts.test.mjs
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const SCRIPT = new URL('./compare-facts.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const BEFORE = ['count|migrations|300', 'count|shift|4', 'fk|shift.fk_shift_org|0', 'rows|shift|acme|3:abc', 'rows|shift|beta|1:def', 'schemas|workspace|2'];

function run(before, after, allow) {
  const dir = mkdtempSync(join(tmpdir(), 'compare-facts-'));
  writeFileSync(join(dir, 'b'), before.join('\n') + '\n');
  writeFileSync(join(dir, 'a'), after.join('\n') + '\n');
  const args = [SCRIPT, join(dir, 'b'), join(dir, 'a')];
  if (allow) {
    writeFileSync(join(dir, 'allow'), allow.join('\n') + '\n');
    args.push('--allow', join(dir, 'allow'));
  }
  const r = spawnSync(process.execPath, args, { encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
}
const swap = (from, to) => BEFORE.map((l) => (l === from ? to : l));

test('identical facts pass; the ledger may grow; a new table is reported', () => {
  const r = run(BEFORE, [...swap('count|migrations|300', 'count|migrations|305'), 'count|new_table|0', 'rows|new_table|acme|0:-']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /new after the upgrade: rows\|new_table\|acme/);
});

test('a lost, added or re-keyed tenant row fails', () => {
  for (const changed of ['rows|shift|acme|2:abd', 'rows|shift|acme|3:xyz', 'rows|shift|acme|4:abe']) {
    const r = run(BEFORE, swap('rows|shift|acme|3:abc', changed));
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /FAIL rows\|shift\|acme: was 3:abc, now/);
  }
});

test('a dropped tenant table, a shrunk table, an orphan and a lost workspace fail', () => {
  assert.equal(run(BEFORE, BEFORE.filter((l) => !l.startsWith('rows|shift|beta'))).code, 1);
  assert.equal(run(BEFORE, swap('count|shift|4', 'count|shift|3')).code, 1);
  assert.equal(run(BEFORE, swap('fk|shift.fk_shift_org|0', 'fk|shift.fk_shift_org|2')).code, 1);
  assert.equal(run(BEFORE, swap('schemas|workspace|2', 'schemas|workspace|1')).code, 1);
  assert.equal(run(BEFORE, [...BEFORE, 'fk|ws:new.fk_new|1']).code, 1);
});

test('a seed with no tenant row fails (vacuous comparison)', () => {
  const empty = BEFORE.filter((l) => !l.startsWith('rows|'));
  assert.equal(run(empty, empty).code, 1);
});

test('an allowed change passes and is reported; a stale allow line fails', () => {
  const after = BEFORE.filter((l) => !l.startsWith('rows|shift|beta'));
  assert.equal(run(BEFORE, after, ['nonsense line']).code, 2, 'an allow line that is not kind|key is bad input');
  const ok = run(BEFORE, after, ['rows|shift|beta   # PR #1 drops beta rows (test)']);
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /ALLOWED rows\|shift\|beta/);
  assert.doesNotMatch(ok.out, /STALE/);
  const stale = run(BEFORE, after, ['rows|shift|beta   # PR #1 drops beta rows (test)', 'fk|old.fk_old']);
  assert.equal(stale.code, 1, stale.out);
  assert.match(stale.out, /ALLOWED rows\|shift\|beta/);
  assert.match(stale.out, /FAIL STALE allow line fk\|old\.fk_old/);
  const onlyStale = run(BEFORE, BEFORE, ['rows|shift|acme   # merged long ago']);
  assert.equal(onlyStale.code, 1, onlyStale.out);
  assert.match(onlyStale.out, /FAIL STALE allow line rows\|shift\|acme/);
});

test('malformed input is refused (exit 2)', () => {
  assert.equal(run(['no-separator'], BEFORE).code, 2);
  assert.equal(run([...BEFORE, 'count|shift|9'], BEFORE).code, 2);
});
