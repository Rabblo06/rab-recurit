// node --test packages/rab-e2e-testing/system/perf/explain-replay-guard.test.mjs  (#590 review L1, applied to explain-replay)
// Runs the real script as a child process. It must refuse a redirecting PERF_ADMIN_URL before it loads pg or reads its
// input, so these cases need no database, no install and no log file.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const SCRIPT = fileURLToPath(new URL('./explain-replay.mjs', import.meta.url));
const run = (adminUrl) =>
  spawnSync(process.execPath, [SCRIPT, 'no-such.log', 'no-such.json'], { env: { PATH: process.env.PATH, PERF_ADMIN_URL: adminUrl }, encoding: 'utf8', timeout: 20_000 });

test('explain-replay refuses ?host= / ?hostaddr= and a non-loopback host before connecting', () => {
  for (const [url, why] of [
    ['postgres://admin:secret@127.0.0.1:5432/crewflow?host=db.example.com', /carries connection parameter\(s\) host/],
    ['postgres://admin:secret@127.0.0.1:5432/crewflow?hostaddr=192.0.2.1', /carries connection parameter\(s\) hostaddr/],
    ['postgres://admin:secret@db.example.com:5432/crewflow', /not a loopback host/],
  ]) {
    const r = run(url);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, why);
    assert.doesNotMatch(r.stderr, /secret|ECONNREFUSED|ENOTFOUND|no-such\.log/); // no password, no connection attempt, no input read
  }
});

test('a plain loopback URL passes the guard (the script then stops at its missing input file)', () => {
  const r = run('postgres://admin:x@127.0.0.1:1/crewflow?sslmode=disable');
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stderr, /refusing: PERF_ADMIN_URL/);
});
