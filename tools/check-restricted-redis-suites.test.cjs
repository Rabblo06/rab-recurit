'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { realRedisReason, readRegexes, check } = require('./check-restricted-redis-suites.cjs');

const STEP_NAME = 'Queue, QueueEvents, rate-limiter, scheduler and cache:flush suites as the restricted crewflow user';

function workflow({ worker = "worker='(queue-a|queue-b)\\.integration'", server = "server='((cache-a)\\.integration|flush-x)\\.spec'", step = STEP_NAME, job = 'restricted-redis-acl' } = {}) {
  return [
    'jobs:',
    '  test:',
    '    steps:',
    '      - name: Some other step',
    '        run: |',
    "          worker='(decoy)\\.integration'",
    `  ${job}:`,
    '    steps:',
    `      - name: ${step}`,
    '        run: |',
    '          set -euo pipefail',
    worker === null ? '' : `          ${worker}`,
    server === null ? '' : `          ${server}`,
    '      - name: Next step',
    "        run: echo \"server='(later)\\.spec'\"",
    '  another-job:',
    '    steps: []',
    '',
  ].join('\n');
}

test('the helper import counts, in either package, as import or require', () => {
  assert.equal(realRedisReason("import { scanKeys } from './helpers/test-redis';"), 'imports the test-Redis helper');
  assert.equal(realRedisReason("import { wipeTestRedis } from './helpers/test-redis-admin';"), 'imports the test-Redis helper');
  assert.equal(realRedisReason("const { scanKeys } = require('../integration/helpers/test-redis');"), 'imports the test-Redis helper');
});

test('a client on the job\'s Redis counts: env value, a REDIS_URL binding, EnvironmentService, the admin URL', () => {
  for (const line of [
    'redis = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: 1 });',
    'const c = new IORedis(process.env.TEST_REDIS_URL);',
    'redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: null });',
    'redis = new Redis(REDIS_URL as string, { lazyConnect: true });',
    "inspect = new Redis(env.get('REDIS_URL'), { maxRetriesPerRequest: 1 });",
    'const observer = new Redis(testRedisAdminUrl(), { maxRetriesPerRequest: 1 });',
    'queue = new Queue(NAME, { connection: new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null }) });',
    'const c = new Redis<Custom>( process.env.REDIS_URL! );',
  ]) {
    assert.equal(realRedisReason(`import Redis from 'ioredis';\n${line}`), 'opens a client on REDIS_URL', line);
  }
});

test('mocks, dead addresses, other Redis instances, other arguments and comments do not count', () => {
  for (const text of [
    "jest.mock('ioredis');\nconst redis = { scan: jest.fn() };",
    'client = new Redis({ lazyConnect: true });',
    "const dead = new Redis('redis://127.0.0.1:1', { lazyConnect: true });",
    "const dead = { client: new Redis({ port: 1, host: '127.0.0.1' }) };",
    'redis = new Redis(OOM_REDIS_URL!, { maxRetriesPerRequest: 1 });',
    'redis = new Redis(AUDIT_SHIP_OOM_REDIS_URL!, { maxRetriesPerRequest: 1 });',
    'const sub = new Redis(url); const pub = new Redis(url);',
    "const env = { REDIS_URL: 'redis://127.0.0.1:1' };\nif (!process.env.REDIS_URL) return;",
    '// new Redis(process.env.REDIS_URL!)\n * new Redis(REDIS_URL)\n/* new Redis(REDIS_URL) */',
    "import { scanKeys } from './helpers/test-redis-like';",
    'const x = new MyRedis(process.env.REDIS_URL);',
  ]) {
    assert.equal(realRedisReason(text), null, text);
  }
  // An inline block comment is removed, the code after it still counts.
  assert.equal(realRedisReason('/* note */ redis = new Redis(process.env.REDIS_URL!);'), 'opens a client on REDIS_URL');
});

test('readRegexes takes both lines from the restricted step only, case-insensitive like jest', () => {
  const r = readRegexes(workflow());
  assert.ok(r.worker.test('/packages/rab-worker/src/x/QUEUE-A.integration.spec.ts'));
  assert.ok(!r.worker.test('/packages/rab-worker/src/x/decoy.integration.spec.ts'));
  assert.ok(r.server.test('/packages/rab-server/src/flush-x.spec.ts'));
  assert.ok(!r.server.test('/packages/rab-server/src/later.spec.ts'));
});

test('readRegexes fails closed: no job, no step, a missing, doubled or broken regex', () => {
  assert.throws(() => readRegexes(workflow({ job: 'other-job' })), /job restricted-redis-acl not found/);
  assert.throws(() => readRegexes(workflow({ step: 'Renamed step' })), /step .* not found/);
  assert.throws(() => readRegexes(workflow({ worker: null })), /exactly one worker=/);
  assert.throws(() => readRegexes(workflow({ server: null })), /exactly one server=/);
  assert.throws(() => readRegexes(workflow({ server: "server='(a)\\.spec'\n          server='(b)\\.spec'" })), /exactly one server=.*found 2/);
  assert.throws(() => readRegexes(workflow({ worker: "worker='(unclosed'" })), /worker regex does not compile/);
});

test('the repository walk: per-package regexes, ignored paths skipped, a missing suite named', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restricted-redis-suites-'));
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  const real = "import Redis from 'ioredis';\nconst r = new Redis(process.env.REDIS_URL!);\n";
  write('.github/workflows/ci-worker.yaml', workflow());
  write('packages/rab-worker/src/__tests__/integration/queue-a.integration.spec.ts', real);
  write('packages/rab-worker/src/__tests__/integration/queue-c.integration.spec.ts', real); // not in worker=
  write('packages/rab-worker/src/__tests__/integration/cache-a.integration.spec.ts', real); // in server=, but a Worker file
  write('packages/rab-worker/src/__tests__/load/queue-load.load.spec.ts', real); // jest ignores load suites
  write('packages/rab-worker/src/__tests__/pdf-equality/pdf.load.spec.ts', real); // and the PDF harness
  write('packages/rab-worker/src/unit.spec.ts', "jest.mock('ioredis');\n");
  write('packages/rab-server/src/__tests__/integration/cache-a.integration.spec.ts', "import { scanKeys } from './helpers/test-redis';\n");
  write('packages/rab-server/src/migrate/flush-x.spec.ts', real);
  write('packages/rab-server/src/engine/limiter.spec.ts', real); // not in server=
  write('packages/rab-server/src/__tests__/load/server.load.spec.ts', real);
  write('packages/rab-server/src/__tests__/integration/helpers/test-redis.ts', real); // a helper, not a spec
  try {
    const { suites, missing } = check(root);
    assert.equal(suites.length, 6);
    assert.deepEqual(missing.sort(), [
      "packages/rab-server/src/engine/limiter.spec.ts (rab-server, opens a client on REDIS_URL): add it to server='...'",
      "packages/rab-worker/src/__tests__/integration/cache-a.integration.spec.ts (rab-worker, opens a client on REDIS_URL): add it to worker='...'",
      "packages/rab-worker/src/__tests__/integration/queue-c.integration.spec.ts (rab-worker, opens a client on REDIS_URL): add it to worker='...'",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the repository walk fails closed on a missing workflow, a missing package, or no real-Redis suite at all', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restricted-redis-suites-'));
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  try {
    assert.throws(() => check(root), /ci-worker\.yaml not found/);
    write('.github/workflows/ci-worker.yaml', workflow());
    assert.throws(() => check(root), /packages\/rab-worker\/src not found/);
    write('packages/rab-worker/src/unit.spec.ts', "jest.mock('ioredis');\n");
    write('packages/rab-server/src/unit.spec.ts', 'expect(1).toBe(1);\n');
    assert.throws(() => check(root), /no real-Redis suite found at all/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

