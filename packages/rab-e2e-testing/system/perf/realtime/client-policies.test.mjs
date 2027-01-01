// node --test packages/rab-e2e-testing/system/perf/realtime/client-policies.test.mjs
// The simulated reconnect arithmetic must match what the three clients' own tests pin (web realtime-client.spec.ts,
// Flutter realtime_connection_service_test.dart, iPhone RealtimeClientTests.swift), and the constants must come from
// their source.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { loadPolicies, readRetryAfter, ReconnectState } from './client-policies.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const P = loadPolicies(ROOT);
const fixed = (v) => () => v;

test('constants are read from the three clients', () => {
  for (const p of ['web', 'android', 'iphone']) {
    assert.equal(P[p].baseBackoffMs, 1000, p);
    assert.equal(P[p].maxBackoffMs, 30000, p);
    assert.equal(P[p].firstRetrySpreadMs, 10000, p);
    assert.equal(P[p].keepaliveMs, 25000, p);
    assert.equal(P[p].watchdogMs, 50000, p);
    assert.equal(P[p].retryAfterJitter, 0.2, p);
    assert.equal(P[p].maxRetryAfterMs, 300000, p);
  }
  assert.equal(P.web.stableMs, 30000);
  assert.equal(P.android.stableMs, 60000);
  assert.equal(P.iphone.stableMs, 60000);
  assert.equal(P.web.handover, null);
  assert.deepEqual(P.android.handover, { leadMinMs: 60000, leadMaxMs: 120000, minimumDelayMs: 30000 });
  assert.deepEqual(P.iphone.handover, P.android.handover);
});

test('a changed client formula makes the loader refuse (fail closed)', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'rt-pol-'));
  for (const rel of [
    'packages/rab-front/src/shared/lib/realtime-client.ts',
    'packages/rab-front/src/shared/lib/RealtimeProvider.tsx',
    'packages/rab-mobile/lib/core/realtime/realtime_connection_service.dart',
    'packages/rab-mobile/lib/core/api/api_client.dart',
    'packages/rab-iphone/Crewflow/Core/Realtime/RealtimeClient.swift',
  ]) {
    mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    let text = readFileSync(path.join(ROOT, rel), 'utf8');
    if (rel.endsWith('RealtimeClient.swift')) text = text.replace('var firstRetrySpread: TimeInterval = 10', 'var firstRetrySpread = 10.0');
    writeFileSync(path.join(tmp, rel), text);
  }
  assert.throws(() => loadPolicies(tmp), /firstRetrySpread/);
});

test('first retry after a server-side end is full jitter over 0-10 s; a network failure keeps 0.5-1 s', () => {
  for (const p of ['web', 'android', 'iphone']) {
    const s = new ReconnectState(P[p], fixed(0.999));
    assert.ok(s.afterDrop('server') > 9900, p);
    const n = new ReconnectState(P[p], fixed(0));
    assert.equal(n.afterDrop('network'), 500, p);
    for (const cause of ['reset', 'planned']) assert.equal(new ReconnectState(P[p], fixed(0.5)).afterDrop(cause), 5000, `${p} ${cause}`);
  }
});

test('later retries back off 1 s, 2 s, 4 s ... capped at 30 s, 50-100 % jitter', () => {
  const s = new ReconnectState(P.web, fixed(1));
  s.afterDrop('server'); // attempt 1: full jitter
  assert.equal(s.afterDrop('server'), 2000);
  assert.equal(s.afterDrop('server'), 4000);
  for (let i = 0; i < 10; i++) s.afterDrop('server');
  assert.equal(s.afterDrop('server'), 30000);
  const low = new ReconnectState(P.iphone, fixed(0));
  low.attempt = 4; // this drop is attempt 5: 16 s step
  assert.equal(low.afterDrop('network'), 16000 * 0.5);
});

test('a planned close starts the backoff over', () => {
  const s = new ReconnectState(P.android, fixed(0.5));
  s.attempt = 7;
  assert.equal(s.afterDrop('planned'), 5000);
  assert.equal(s.attempt, 1);
});

test('503 with Retry-After: waited +0-20 %, never below the backoff reached; without it: an ordinary 5xx', () => {
  const s = new ReconnectState(P.web, fixed(1));
  assert.equal(s.after503('5'), 6000);
  s.attempt = 6; // backoff step 32 s capped 30 s
  assert.equal(s.after503('5'), 30000);
  const t = new ReconnectState(P.iphone, fixed(0.5));
  assert.equal(t.after503(undefined), 5000); // full jitter first retry
});

test('429: Retry-After (default 30 s) + 0-20 %, clamped to [1 s, 5 min]', () => {
  const s = new ReconnectState(P.android, fixed(1));
  assert.equal(s.after429(undefined), 36000);
  assert.equal(s.after429('0'), 1200);
  assert.equal(s.after429('86400'), 360000);
  assert.equal(readRetryAfter(P.web, 'nonsense'), null);
});

test('stable reset: web on a timer while connected (30 s), mobile at the drop (60 s)', () => {
  const w = new ReconnectState(P.web, fixed(0));
  w.attempt = 4;
  w.noteDropAfter(120000);
  assert.equal(w.attempt, 4);
  w.noteStable();
  assert.equal(w.attempt, 0);
  const m = new ReconnectState(P.android, fixed(0));
  m.attempt = 4;
  m.noteDropAfter(59000);
  assert.equal(m.attempt, 4);
  m.noteDropAfter(60000);
  assert.equal(m.attempt, 0);
});

test('reconcile delay: web 750 ms + 0-2 s, mobile 0-2 s', () => {
  assert.equal(new ReconnectState(P.web, fixed(1)).reconcileDelay(), 2750);
  assert.equal(new ReconnectState(P.iphone, fixed(1)).reconcileDelay(), 2000);
});

test('mobile handover: 60-120 s before exp, never sooner than 30 s after open; web none', () => {
  const now = 1_000_000;
  const m = new ReconnectState(P.iphone, fixed(0));
  assert.equal(m.handoverDelay(now + 900_000, now, now), 840_000);
  assert.equal(m.handoverDelay(now + 50_000, now, now), 30_000);
  assert.equal(new ReconnectState(P.web, fixed(0)).handoverDelay(now + 900_000, now, now), null);
});
