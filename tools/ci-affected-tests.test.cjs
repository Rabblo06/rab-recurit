'use strict';
// node --test tools/ci-affected-tests.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseNameStatus, classify, decide, DYNAMIC_ACCESS, jestConfigFiles, dynamicAccessFiles, workspaceRelative } = require('./ci-affected-tests.cjs');

const P = 'packages/rab-server';
const ORIGINAL_CWD = process.cwd();
const changes = (lines) => parseNameStatus(lines.join('\n'));

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aff-'));
  fs.mkdirSync(path.join(root, P, 'src', '__tests__'), { recursive: true });
  fs.writeFileSync(path.join(root, P, 'jest.config.ts'), "export default { globalSetup: '<rootDir>/src/jest-global-setup.ts', testEnvironment: '<rootDir>/src/env.ts' };\n");
  fs.writeFileSync(path.join(root, P, 'src', '__tests__', 'scan.spec.ts'), "import { readFileSync } from 'node:fs';\nreadFileSync('../rab-front/x');\n");
  fs.writeFileSync(path.join(root, P, 'src', 'plain.spec.ts'), "/** import (first) is prose */\nconst m = /x/.exec('x');\n");
  process.chdir(root);
  t.after(() => {
    process.chdir(ORIGINAL_CWD);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function run(t, lines, event = 'pull_request', related = ['src/a.spec.ts']) {
  const root = project(t);
  const file = path.join(root, 'changes.txt');
  fs.writeFileSync(file, lines.join('\n'));
  let inputsSeen = null;
  const d = decide(
    { project: P, event, changes: file, out: path.join(root, 'out.json'), maxShards: 3, targetSeconds: 1200 },
    { listRelatedTests: (_p, inputs) => ((inputsSeen = inputs), related) },
  );
  return { d, inputsSeen };
}

test('anything that is not a pull request runs everything', (t) => {
  for (const event of ['push', 'schedule', 'workflow_dispatch', 'merge_group']) {
    const { d } = run(t, [`M\t${P}/src/a.ts`], event);
    assert.equal(d.mode, 'full', event);
    assert.equal(d.shards, 3);
  }
});

test('a PR changing only project .ts sources is affected, and always includes the run-time file readers', (t) => {
  const { d, inputsSeen } = run(t, [`M\t${P}/src/modules/x/x.service.ts`, `A\t${P}/src/modules/x/x.service.spec.ts`]);
  assert.equal(d.mode, 'affected');
  assert.ok(inputsSeen.includes(`${P}/src/modules/x/x.service.ts`));
  assert.ok(inputsSeen.includes(`${P}/src/__tests__/scan.spec.ts`), 'the file-reading spec always runs');
  assert.ok(!inputsSeen.includes(`${P}/src/plain.spec.ts`), 'RegExp#exec and comment prose are not dynamic access');
  assert.equal(d.shards, 1);
});

test('fail closed: each kind of non-selectable change runs everything', (t) => {
  const cases = [
    [`D\t${P}/src/a.ts`, 'deletion'],
    [`R100\t${P}/src/a.ts`, 'rename status'],
    [`M\t${P}/src/database/typeorm/core/migrations/1-X.ts`, 'migration'],
    [`M\t${P}/src/database/boot-checks/x.ts`, 'database dir'],
    [`M\t${P}/src/jest-global-setup.ts`, 'jest globalSetup'],
    [`M\t${P}/src/env.ts`, 'jest testEnvironment'],
    [`M\t${P}/src/x.json`, 'json'],
    [`M\t${P}/src/x.sql`, 'sql'],
    [`M\t${P}/src/types.d.ts`, 'declaration'],
    [`M\t${P}/package.json`, 'project manifest'],
    [`M\t${P}/jest.config.ts`, 'jest config'],
    ['M\tyarn.lock', 'lockfile'],
    ['M\tpackages/rab-shared/src/money.ts', 'shared lib'],
    ['M\tpackages/rab-emails/src/x.tsx', 'emails lib'],
    ['M\tpackages/rab-worker/src/x.ts', 'worker (server specs read it)'],
    ['M\tpackages/rab-docker/postgres-init/owner-login/01-crewflow-owner.sql', 'provider SQL'],
    ['M\ttools/check-rls-coverage.ts', 'tools'],
    ['M\t.github/workflows/ci-server.yaml', 'workflow'],
    ['M\tpackages/rab-front/src/App.tsx', 'client package a reader spec names'],
  ];
  for (const [line, why] of cases) {
    const { d } = run(t, [`M\t${P}/src/ok.ts`, line]);
    assert.equal(d.mode, 'full', why);
  }
});

test('client packages nobody reads are ignored; only them changed means nothing to run', (t) => {
  const { d } = run(t, [`M\t${P}/src/ok.ts`, 'M\tpackages/rab-mobile/lib/main.dart']);
  assert.equal(d.mode, 'affected');
  assert.deepEqual(d.ignored, ['packages/rab-mobile/lib/main.dart']);
  const none = run(t, ['M\tpackages/rab-website/app/page.tsx']).d;
  assert.equal(none.mode, 'none');
});

test('shard count follows the related tests, capped by the max and by the test count', (t) => {
  const many = Array.from({ length: 400 }, (_, i) => `src/t${i}.spec.ts`);
  assert.equal(run(t, [`M\t${P}/src/ok.ts`], 'pull_request', many).d.shards, 3);
  assert.equal(run(t, [`M\t${P}/src/ok.ts`], 'pull_request', ['src/one.spec.ts']).d.shards, 1);
  assert.equal(run(t, [`M\t${P}/src/ok.ts`], 'pull_request', []).d.mode, 'none');
});

test('the dynamic-access pattern', () => {
  for (const s of ["readFileSync(p)", "fs.readdirSync(d)", "spawn('node')", "execFileSync('git')", "exec('ls')", "require(name)", 'await import(file)', "import { x } from 'node:child_process'"]) {
    assert.ok(DYNAMIC_ACCESS.test(s), s);
  }
  for (const s of ["fs.promises.stat(p)", "await opendir(d)", "import { readFile } from 'fs/promises'", "ts.createProgram(files, {})", "import { Project } from 'ts-morph'"]) {
    assert.ok(DYNAMIC_ACCESS.test(s), s);
  }
  for (const s of ["/x/.exec(s)", "import('literal')", "require('literal')", 'const x = 1;']) assert.ok(!DYNAMIC_ACCESS.test(s), s);
});

test('a file reader only tests use is found by the import graph, whatever its name; a runtime reader is not', (t) => {
  const root = project(t);
  const src = path.join(root, P, 'src');
  fs.mkdirSync(path.join(src, 'foo'), { recursive: true });
  // Unnamed test support: no spec/helper/fixture in its name, imported only by a spec (through a re-export).
  fs.writeFileSync(path.join(src, 'foo', 'scan.contract.ts'), "import { readdirSync } from 'node:fs';\nexport const scan = () => readdirSync('src');\n");
  fs.writeFileSync(path.join(src, 'foo', 'relay.ts'), "export { scan } from './scan.contract';\n");
  fs.writeFileSync(path.join(src, 'foo', 'invariant.spec.ts'), "import { scan } from './relay';\nscan();\n");
  // A runtime reader: imported by a runtime module, so not test code.
  fs.writeFileSync(path.join(src, 'foo', 'disk.ts'), "import { readFileSync } from 'node:fs';\nexport const read = (p: string) => readFileSync(p);\n");
  fs.writeFileSync(path.join(src, 'foo', 'service.ts'), "import { read } from './disk';\nexport const s = read;\n");
  fs.writeFileSync(path.join(src, 'main.ts'), "import { s } from './foo/service';\ns('x');\n");
  const found = dynamicAccessFiles(P);
  assert.ok(found.includes(`${P}/src/foo/scan.contract.ts`), found.join(','));
  assert.ok(!found.includes(`${P}/src/foo/disk.ts`), found.join(','));
  assert.ok(!found.includes(`${P}/src/foo/relay.ts`), 'relay reads nothing');
});

test('jest.config file references are found', (t) => {
  project(t);
  assert.deepEqual([...jestConfigFiles(P)].sort(), [`${P}/src/env`, `${P}/src/jest-global-setup`]);
});

test('classify keeps added and modified sources only', () => {
  const r = classify(changes([`A\t${P}/src/n.ts`, `M\t${P}/src/m.ts`, `C\t${P}/src/c.ts`]), P, '');
  assert.deepEqual(r.selectable, [`${P}/src/n.ts`, `${P}/src/m.ts`]);
  assert.equal(r.fullReasons.length, 1);
});

test('emitted inputs are workspace-root-relative: nx runs Jest from the workspace root, which resolves them', () => {
  const root = path.resolve(os.tmpdir(), 'ws');
  const got = workspaceRelative([`${P}/src/a.ts`, path.join(root, P, 'src', 'b', 'c.ts'), path.join(P, 'src', 'd.ts')], root);
  assert.deepEqual(got, [`${P}/src/a.ts`, `${P}/src/b/c.ts`, `${P}/src/d.ts`]);
  for (const f of got) assert.ok(f.startsWith(`${P}/`), `${f} must not be project-relative (src/...)`);
});
