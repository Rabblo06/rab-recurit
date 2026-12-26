// node --test tools/licence-exceptions.test.mjs
// The licence gate's exact name@version exceptions (owner A8 / H56): the 4 reviewed libvips builds at 1.3.5 pass, and
// nothing else does (another version, another package with the same licence, a changed licence string).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_LICENCE_EXCEPTIONS, allowedByException } from './licence-exceptions.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'check-licences.mjs');
const LGPL = 'LGPL-3.0-or-later';
const REVIEWED = ['linux-x64', 'linux-arm64', 'linuxmusl-x64', 'linuxmusl-arm64'].map((p) => `@img/sharp-libvips-${p}`);

test('the list is exactly the 4 reviewed libvips builds at 1.3.5, LGPL-3.0-or-later, owner-dated', () => {
  assert.deepEqual([...PACKAGE_LICENCE_EXCEPTIONS.keys()].sort(), REVIEWED.map((n) => `${n}@1.3.5`).sort());
  for (const e of PACKAGE_LICENCE_EXCEPTIONS.values()) {
    assert.equal(e.licence, LGPL);
    assert.match(e.approved, /^owner 2026-12-26 \(A8 \/ H56\)$/);
  }
});

test('allowedByException: exact name, version and licence only', () => {
  for (const n of REVIEWED) assert.equal(allowedByException(n, '1.3.5', LGPL), true, n);
  for (const v of ['1.3.6', '1.3.4', '1.4.0', '2.0.0', '1.3.5-rc.1', '1.3.50', ' 1.3.5', '']) {
    assert.equal(allowedByException('@img/sharp-libvips-linuxmusl-x64', v, LGPL), false, `version ${JSON.stringify(v)}`);
  }
  for (const l of ['LGPL-3.0-only', 'GPL-3.0-or-later', 'LGPL-2.1-or-later', 'MIT', 'lgpl-3.0-or-later', '']) {
    assert.equal(allowedByException('@img/sharp-libvips-linux-x64', '1.3.5', l), false, `licence ${l}`);
  }
  for (const n of ['@img/sharp-libvips-darwin-arm64', '@img/sharp-libvips-linux-s390x', 'sharp-libvips-linux-x64', 'some-lgpl-lib']) {
    assert.equal(allowedByException(n, '1.3.5', LGPL), false, n);
  }
  assert.equal(allowedByException(undefined, '1.3.5', LGPL), false);
  assert.equal(allowedByException('@img/sharp-libvips-linux-x64', undefined, LGPL), false);
  assert.equal(allowedByException('@img/sharp-libvips-linux-x64', '1.3.5', undefined), false);
});

/** A workspace with one shipped package (rab-server) depending on the given third-party packages. */
function fixture(packages) {
  const root = mkdtempSync(join(tmpdir(), 'licence-gate-'));
  const ws = join(root, 'packages', 'rab-server');
  mkdirSync(ws, { recursive: true });
  const deps = Object.fromEntries(packages.map((p) => [p.name, p.version]));
  writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: '@rab/server', version: '0.0.0', private: true, dependencies: deps }));
  for (const p of packages) {
    const dir = join(root, 'node_modules', ...p.name.split('/'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: p.name, version: p.version, license: p.license }));
  }
  return root;
}

function runGate(packages) {
  const root = fixture(packages);
  try {
    const r = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('gate passes with the 4 reviewed builds at 1.3.5 and names each exception', () => {
  const r = runGate([...REVIEWED.map((name) => ({ name, version: '1.3.5', license: LGPL })), { name: 'left-pad', version: '1.3.0', license: 'MIT' }]);
  assert.equal(r.status, 0, r.out);
  for (const n of REVIEWED) assert.match(r.out, new RegExp(`allowed by exact exception: ${n.replace(/[/.]/g, '\\$&')}@1\\.3\\.5 ${LGPL}`));
  assert.match(r.out, /licence check passed/);
});

test('gate FAILS on any other version of a reviewed build', () => {
  for (const version of ['1.3.6', '1.3.4', '1.4.0']) {
    const r = runGate([{ name: '@img/sharp-libvips-linuxmusl-x64', version, license: LGPL }]);
    assert.equal(r.status, 1, `${version}: ${r.out}`);
    assert.match(r.out, new RegExp(`@img/sharp-libvips-linuxmusl-x64@${version.replace(/\./g, '\\.')}: ${LGPL}`));
  }
});

test('gate FAILS on another LGPL package and on a reviewed build declaring another licence', () => {
  const other = runGate([{ name: 'some-lgpl-lib', version: '1.3.5', license: LGPL }]);
  assert.equal(other.status, 1, other.out);
  assert.match(other.out, /some-lgpl-lib@1\.3\.5: LGPL-3\.0-or-later/);
  const changed = runGate([{ name: '@img/sharp-libvips-linux-x64', version: '1.3.5', license: 'GPL-3.0-or-later' }]);
  assert.equal(changed.status, 1, changed.out);
  assert.match(changed.out, /@img\/sharp-libvips-linux-x64@1\.3\.5: GPL-3\.0-or-later/);
});

test('one excepted package does not hide a real violation next to it', () => {
  const r = runGate([
    { name: '@img/sharp-libvips-linux-x64', version: '1.3.5', license: LGPL },
    { name: 'gpl-thing', version: '2.0.0', license: 'GPL-3.0-only' },
  ]);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /1 third-party package\(s\) outside the allowlist/);
  assert.match(r.out, /gpl-thing@2\.0\.0: GPL-3\.0-only/);
});

// The expression parser behind the global allowlist (security review of #492: the old one stripped parentheses and split
// on OR first, so "(MIT OR Apache-2.0) AND GPL-3.0-only" passed).
test('licence expressions: precedence and parentheses; anything unparseable is refused', async () => {
  const { licenceExpressionAllowed: ok } = await import('./licence-expression.mjs');
  const allow = ['MIT', 'Apache-2.0', 'ISC'];
  for (const e of ['MIT', 'MIT OR GPL-3.0-only', 'GPL-3.0-only OR MIT', 'MIT AND ISC', '(MIT OR Apache-2.0)', '(MIT AND ISC) OR GPL-3.0-only',
    'Apache-2.0 WITH LLVM-exception', 'MIT or GPL-2.0', 'MIT and ISC', '((MIT))']) {
    assert.equal(ok(e, allow), true, e);
  }
  for (const e of ['(MIT OR Apache-2.0) AND GPL-3.0-only', 'GPL-3.0-only AND (MIT OR ISC)', 'MIT AND GPL-3.0-only', 'GPL-3.0-only AND LGPL-2.1-only',
    'GPL-3.0-only OR LGPL-3.0-only', '(MIT', 'MIT)', 'MIT OR', 'AND MIT', 'MIT ISC', '', '   ', 'SEE LICENSE IN LICENSE', 'MIT WITH', 'WITH MIT', '()']) {
    assert.equal(ok(e, allow), false, JSON.stringify(e));
  }
  assert.equal(ok('MIT OR GPL-3.0-only AND LGPL-2.1-only', allow), true, 'AND binds tighter: MIT OR (GPL AND LGPL)');
  assert.equal(ok(undefined, allow), false);
});

test('gate FAILS on a mixed expression that only looks allowed', () => {
  const r = runGate([{ name: 'mixed-lib', version: '1.0.0', license: '(MIT OR Apache-2.0) AND GPL-3.0-only' }]);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /mixed-lib@1\.0\.0: \(MIT OR Apache-2\.0\) AND GPL-3\.0-only/);
});
