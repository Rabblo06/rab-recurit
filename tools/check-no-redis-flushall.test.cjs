'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { scanText, check } = require('./check-no-redis-flushall.cjs');

test('JS/TS: a method call or the bare command string fails, in any case', () => {
  assert.deepEqual(scanText('await redis.flushall();'), ['line 1']);
  assert.deepEqual(scanText('x\nawait client.FlushDB( )'), ['line 2']);
  assert.deepEqual(scanText("await redis.call('FLUSHALL');"), ['line 1']);
  assert.deepEqual(scanText('await redis.sendCommand(new Command("flushdb"));'), ['line 1']);
  assert.deepEqual(scanText('const c = `flushall`;'), ['line 1']);
  assert.deepEqual(scanText("redis['flushdb']();"), ['line 1']);
  // Security review L4: optional chaining, the call split over two lines, and an inline block comment before the call.
  assert.deepEqual(scanText('await redis?.flushall?.();'), ['line 1']);
  assert.deepEqual(scanText('await redis.flushall\n  ();'), ['line 1']);
  assert.deepEqual(scanText('/* clean up */ await redis.flushdb();'), ['line 1']);
});

test('JS/TS: comments and a sentence that names the denied commands pass', () => {
  assert.deepEqual(scanText('// never FLUSHALL here\n * or FLUSHDB\n/* flushall */'), []);
  assert.deepEqual(scanText("problems.push('only the reviewed set: minus @admin, flushall, flushdb, keys');"), []);
  assert.deepEqual(scanText("const ACL = ['-flushall', '-flushdb'];"), []);
});

test('shell / YAML / config: the word on a non-comment line fails; an ACL denial or a comment passes', () => {
  assert.deepEqual(scanText('redis-cli FLUSHALL', 'other'), ['line 1']);
  assert.deepEqual(scanText("command: ['redis-cli', 'flushdb']", 'other'), ['line 1']);
  assert.deepEqual(scanText('user app on +@all -flushall -flushdb', 'other'), []);
  assert.deepEqual(scanText('# never run FLUSHALL', 'other'), []);
});

test('the repository walk skips tests and build output, and reports file + line only', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flushall-guard-'));
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  write('packages/a/src/bad.ts', 'export const x = 1;\nawait redis.flushdb();\n');
  write('packages/a/src/ok.ts', '// FLUSHALL is never used\n');
  write('packages/a/src/x.spec.ts', 'await redis.flushall();\n');
  write('packages/a/src/__tests__/helper.ts', 'await redis.flushall();\n');
  write('packages/a/test/integration/run.cjs', 'await redis.flushall();\n');
  write('packages/a/node_modules/ioredis/index.js', 'flushall() {}\n');
  write('packages/a/dist/main.js', 'redis.flushall()\n');
  write('packages/docker/compose.yml', "services:\n  r:\n    command: ['redis-cli', 'FLUSHALL']\n");
  write('tools/redis-users.acl', 'user crewflow on -flushall -flushdb\n');
  write('packages/b/package.json', '{"scripts": {"reset": "redis-cli FLUSHALL"}}\n');
  write('packages/b/Dockerfile', 'RUN redis-cli flushdb\n');
  try {
    const { problems } = check(root);
    assert.deepEqual(problems.sort(), ['packages/a/src/bad.ts: line 2', 'packages/b/Dockerfile: line 1', 'packages/b/package.json: line 1', 'packages/docker/compose.yml: line 3']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the real repository is clean', () => {
  const { problems, files } = check(path.join(__dirname, '..'));
  assert.ok(files > 100);
  assert.deepEqual(problems, []);
});
