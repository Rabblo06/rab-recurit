'use strict';
// node --test tools/check-image-size.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const s = require('./check-image-size.cjs');

const TOOL = path.join(__dirname, 'check-image-size.cjs');
const OCI_INDEX = 'application/vnd.oci.image.index.v1+json';
const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
const GZ = 'application/vnd.oci.image.layer.v1.tar+gzip';

function put(layout, buf) {
  const hex = crypto.createHash('sha256').update(buf).digest('hex');
  fs.mkdirSync(path.join(layout, 'blobs', 'sha256'), { recursive: true });
  fs.writeFileSync(path.join(layout, 'blobs', 'sha256', hex), buf);
  return { digest: `sha256:${hex}`, size: buf.length };
}

/** A BuildKit-shaped layout: index.json -> one image index -> amd64 + arm64 manifests + an attestation manifest. */
function makeLayout({ amd64Layers = [1000, 5000], arm64Layers = [2000], layerType = GZ, nested = true } = {}) {
  const layout = fs.mkdtempSync(path.join(os.tmpdir(), 'image-size-'));
  const image = (arch, sizes) => {
    const config = put(layout, Buffer.from(JSON.stringify({ os: 'linux', architecture: arch })));
    const layers = sizes.map((n, i) => {
      const raw = crypto.randomBytes(n); // incompressible: gzip output is a little larger than the input
      const blob = layerType === GZ ? zlib.gzipSync(raw) : raw;
      return { mediaType: layerType, ...put(layout, Buffer.concat([blob, Buffer.alloc(0)])), _raw: n, _i: i };
    });
    const manifest = { schemaVersion: 2, mediaType: OCI_MANIFEST, config: { mediaType: 'application/vnd.oci.image.config.v1+json', ...config }, layers: layers.map(({ _raw, _i, ...l }) => l) };
    return { desc: { mediaType: OCI_MANIFEST, ...put(layout, Buffer.from(JSON.stringify(manifest))) }, layers };
  };
  const a = image('amd64', amd64Layers);
  const r = image('arm64', arm64Layers);
  const att = put(layout, Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: OCI_MANIFEST, config: a.desc, layers: [] })));
  const entries = [
    { ...a.desc, platform: { os: 'linux', architecture: 'amd64' } },
    { ...r.desc, platform: { os: 'linux', architecture: 'arm64' } },
    { mediaType: OCI_MANIFEST, ...att, platform: { os: 'unknown', architecture: 'unknown' }, annotations: { 'vnd.docker.reference.type': 'attestation-manifest' } },
  ];
  let top = entries;
  if (nested) {
    const idx = put(layout, Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: OCI_INDEX, manifests: entries })));
    top = [{ mediaType: OCI_INDEX, ...idx }];
  }
  fs.writeFileSync(path.join(layout, 'index.json'), JSON.stringify({ schemaVersion: 2, manifests: top }));
  return { layout, amd64: a.layers, arm64: r.layers };
}

const sum = (xs, f) => xs.reduce((t, x) => t + f(x), 0);

test('measure: compressed = layer blob sizes, uncompressed = decompressed layer bytes, per platform', async () => {
  const { layout, amd64, arm64 } = makeLayout();
  const m = await s.measure(layout, 'linux/amd64');
  assert.equal(m.layers, 2);
  assert.equal(m.compressed_bytes, sum(amd64, (l) => l.size));
  assert.equal(m.uncompressed_bytes, 6000);
  const r = await s.measure(layout, 'linux/arm64');
  assert.equal(r.compressed_bytes, sum(arm64, (l) => l.size));
  assert.equal(r.uncompressed_bytes, 2000);
});

test('measure: a single-level index and plain tar layers', async () => {
  const { layout } = makeLayout({ nested: false, layerType: 'application/vnd.oci.image.layer.v1.tar', amd64Layers: [10, 20] });
  const m = await s.measure(layout, 'linux/amd64');
  assert.equal(m.compressed_bytes, 30);
  assert.equal(m.uncompressed_bytes, 30);
});

test('measure fails closed: unknown platform, missing or resized layer, unsupported layer type, not a layout', async () => {
  const { layout, amd64 } = makeLayout();
  await assert.rejects(s.measure(layout, 'linux/s390x'), /platform must be/);
  const blob = path.join(layout, 'blobs', 'sha256', amd64[0].digest.slice(7));
  fs.appendFileSync(blob, 'x');
  await assert.rejects(s.measure(layout, 'linux/amd64'), /size differs/);
  fs.rmSync(blob);
  await assert.rejects(s.measure(layout, 'linux/amd64'), /missing/);
  const z = makeLayout({ layerType: 'application/vnd.oci.image.layer.v1.tar+zstd' });
  await assert.rejects(s.measure(z.layout, 'linux/amd64'), /unsupported layer media type/);
  await assert.rejects(s.measure(fs.mkdtempSync(path.join(os.tmpdir(), 'none-')), 'linux/amd64'), /not an OCI layout/);
});

const baseline = (c = 100000, u = 400000) => ({ platforms: { 'linux/amd64': { compressed_bytes: c, uncompressed_bytes: u } } });
const meas = (c, u, platform = 'linux/amd64') => ({ platform, compressed_bytes: c, uncompressed_bytes: u });

test('check: at the limit passes, one byte over 10 % fails, on either metric', () => {
  assert.equal(s.BUDGET_PERCENT, 10);
  assert.deepEqual(s.checkBudget(meas(110000, 440000), baseline()).fails, []);
  assert.equal(s.checkBudget(meas(110001, 400000), baseline()).fails.length, 1);
  assert.equal(s.checkBudget(meas(100000, 440001), baseline()).fails.length, 1);
  assert.equal(s.checkBudget(meas(120000, 500000), baseline()).fails.length, 2);
});

test('check: a platform without a baseline fails closed; a big shrink only notes', () => {
  assert.match(s.checkBudget(meas(1, 1, 'linux/arm64'), baseline()).fails[0], /no entry for linux\/arm64/);
  const r = s.checkBudget(meas(50000, 200000), baseline());
  assert.deepEqual(r.fails, []);
  assert.ok(r.notes.some((n) => /may be lowered/.test(n)));
});

test('baseline and approvals validation', () => {
  assert.throws(() => s.validateBaseline({}, 'b'), /platforms/);
  assert.throws(() => s.validateBaseline({ platforms: { 'linux/386': { compressed_bytes: 1, uncompressed_bytes: 1 } } }, 'b'), /unknown platform/);
  assert.throws(() => s.validateBaseline({ platforms: { 'linux/amd64': { compressed_bytes: 1.5, uncompressed_bytes: 1 } } }, 'b'), /positive integer/);
  const ok = { platform: 'linux/amd64', metric: 'compressed_bytes', from: 1, to: 2, owner: 'owner', date: '2027-01-01', reason: 'r' };
  assert.doesNotThrow(() => s.validateApprovals({ approvals: [ok] }, 'a'));
  for (const bad of [{ to: 1 }, { owner: ' ' }, { date: '1 Jan' }, { reason: '' }, { metric: 'layers' }]) {
    assert.throws(() => s.validateApprovals({ approvals: [{ ...ok, ...bad }] }, 'a'), undefined, JSON.stringify(bad));
  }
});

const appr = (from, to, extra = {}) => ({ platform: 'linux/amd64', metric: 'compressed_bytes', from, to, owner: 'owner', date: '2027-01-01', reason: 'sharp', ...extra });
const base = (o) => s.checkBase({ baseApprovals: { approvals: [] }, headApprovals: { approvals: [] }, changedFiles: [], ...o });

test('base: the PR that introduces the budget has nothing to compare', () => {
  const r = base({ baseBaseline: null, headBaseline: baseline() });
  assert.deepEqual(r.fails, []);
  assert.match(r.notes[0], /introduces the budget/);
});

test('base: lowering is always allowed; growing without an approval on the base branch fails', () => {
  assert.deepEqual(base({ baseBaseline: baseline(), headBaseline: baseline(90000, 300000), changedFiles: ['tools/image-size.baseline.json'] }).fails, []);
  const r = base({ baseBaseline: baseline(), headBaseline: baseline(100001), changedFiles: ['tools/image-size.baseline.json'] });
  assert.equal(r.fails.length, 1);
  assert.match(r.fails[0], /grows 100000 -> 100001/);
});

test('base: an approval in the HEAD only (not yet merged) does not count', () => {
  const r = base({ baseBaseline: baseline(), headBaseline: baseline(120000), headApprovals: { approvals: [appr(100000, 120000)] } });
  assert.ok(r.fails.some((f) => /without an owner-dated entry/.test(f)));
});

test('base: an exact approval from the base branch allows exactly that growth', () => {
  const ok = base({ baseBaseline: baseline(), headBaseline: baseline(120000), baseApprovals: { approvals: [appr(100000, 120000)] }, headApprovals: { approvals: [appr(100000, 120000)] } });
  assert.deepEqual(ok.fails, []);
  const other = base({ baseBaseline: baseline(), headBaseline: baseline(125000), baseApprovals: { approvals: [appr(100000, 120000)] } });
  assert.ok(other.fails.length > 0);
  const metric = base({ baseBaseline: baseline(), headBaseline: baseline(100000, 450000), baseApprovals: { approvals: [appr(100000, 120000)] } });
  assert.ok(metric.fails.some((f) => /uncompressed_bytes/.test(f)));
});

test('base: a new platform needs an approval from 0; a platform may not be removed', () => {
  const head = { platforms: { ...baseline().platforms, 'linux/arm64': { compressed_bytes: 5, uncompressed_bytes: 9 } } };
  assert.equal(base({ baseBaseline: baseline(), headBaseline: head }).fails.length, 2);
  const ap = [appr(0, 5, { platform: 'linux/arm64' }), appr(0, 9, { platform: 'linux/arm64', metric: 'uncompressed_bytes' })];
  assert.deepEqual(base({ baseBaseline: baseline(), headBaseline: head, baseApprovals: { approvals: ap }, headApprovals: { approvals: ap } }).fails, []);
  assert.match(base({ baseBaseline: head, headBaseline: baseline() }).fails[0], /may not be removed/);
});

test('base: approvals changing with a baseline: only deleting exactly the used entries passes', () => {
  const used = appr(100000, 120000);
  const unrelated = appr(1, 2, { platform: 'linux/arm64' });
  const bb = { platforms: { ...baseline().platforms, 'linux/arm64': { compressed_bytes: 1, uncompressed_bytes: 1 } } };
  const hb = { platforms: { ...bb.platforms, 'linux/amd64': { compressed_bytes: 120000, uncompressed_bytes: 400000 } } };
  const changed = ['tools/image-size.baseline.json', 'tools/image-size.approved.json'];
  const consume = base({ baseBaseline: bb, headBaseline: hb, baseApprovals: { approvals: [used, unrelated] }, headApprovals: { approvals: [unrelated] }, changedFiles: changed });
  assert.deepEqual(consume.fails, []);
  const addsOne = base({ baseBaseline: bb, headBaseline: hb, baseApprovals: { approvals: [used] }, headApprovals: { approvals: [appr(5, 6)] }, changedFiles: changed });
  assert.ok(addsOne.fails.some((f) => /only deleting exactly/.test(f)));
  const otherBaseline = base({ baseBaseline: baseline(), headBaseline: baseline(), baseApprovals: { approvals: [] }, headApprovals: { approvals: [appr(100000, 130000)] }, changedFiles: ['tools/image-size.approved.json', 'tools/import-boundaries.baseline.json'] });
  assert.ok(otherBaseline.fails.some((f) => /only deleting exactly/.test(f)));
});

test('base: a stale approval (from != the base value) fails while the head lists it', () => {
  const r = base({ baseBaseline: baseline(110000), headBaseline: baseline(110000), headApprovals: { approvals: [appr(100000, 120000)] } });
  assert.match(r.fails[0], /stale approval/);
});

test('CLI: measure prints the sizes; a bad option and a bad --base ref are refused', () => {
  const { layout } = makeLayout({ amd64Layers: [300] });
  const out = JSON.parse(execFileSync(process.execPath, [TOOL, 'measure', '--layout', layout, '--platform', 'linux/amd64'], { encoding: 'utf8' }));
  assert.equal(out.uncompressed_bytes, 300);
  const run = (args) => {
    try {
      execFileSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', stdio: 'pipe' });
      return 0;
    } catch (e) {
      return e.status;
    }
  };
  assert.equal(run(['measure', '--layout', layout, '--platfrom', 'linux/amd64']), 1);
  assert.equal(run(['base', '--base', 'origin/main..HEAD']), 1);
  assert.equal(run(['base', '--base', '--upload-pack=x']), 1);
});

test('the committed baseline and approvals files are valid', () => {
  const root = path.resolve(__dirname, '..');
  s.validateBaseline(JSON.parse(fs.readFileSync(path.join(root, 'tools/image-size.baseline.json'), 'utf8')), 'baseline');
  s.validateApprovals(JSON.parse(fs.readFileSync(path.join(root, 'tools/image-size.approved.json'), 'utf8')), 'approvals');
});

test('base (review B1): the checker or its workflow may not change together with the size data; the budget is fixed', () => {
  for (const f of ['tools/check-image-size.cjs', 'tools/check-image-size.test.cjs', '.github/workflows/image-security-gate.yaml']) {
    const r = base({ baseBaseline: baseline(), headBaseline: baseline(90000), changedFiles: [f, 'tools/image-size.baseline.json'] });
    assert.ok(r.fails.some((x) => /separate PRs/.test(x)), f);
  }
  assert.deepEqual(base({ baseBaseline: baseline(), headBaseline: baseline(), changedFiles: ['tools/check-image-size.cjs'], baseBudget: 10 }).fails, []);
  assert.match(base({ baseBaseline: baseline(), headBaseline: baseline(), changedFiles: ['tools/check-image-size.cjs'], baseBudget: 50 }).fails[0], /BUDGET_PERCENT changes 50 -> 10/);
  assert.equal(base({ baseBaseline: baseline(), headBaseline: baseline(), baseBudget: -1 }).fails.length, 1);
});

test('base (review B4): once the base has the checker, a base without a baseline fails closed', () => {
  assert.match(base({ baseBaseline: null, headBaseline: baseline(), baseHasTool: true }).fails[0], /fail closed/);
});

test('CLI base: compares against a commit id (no merge-base needed) and reads the base budget from that commit', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'image-size-git-'));
  const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  g('init', '-q');
  g('config', 'user.email', 't@example.invalid');
  g('config', 'user.name', 't');
  fs.mkdirSync(path.join(repo, 'tools'));
  for (const f of ['check-image-size.cjs', 'image-size.approved.json']) fs.copyFileSync(path.join(__dirname, f), path.join(repo, 'tools', f));
  const write = (c) => fs.writeFileSync(path.join(repo, 'tools/image-size.baseline.json'), JSON.stringify(baseline(c)));
  write(100000);
  g('add', '-A');
  g('commit', '-qm', 'base');
  const sha = g('rev-parse', 'HEAD');
  const run = () => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [path.join(repo, 'tools/check-image-size.cjs'), 'base', '--base', sha], { encoding: 'utf8', stdio: 'pipe' }) };
    } catch (e) {
      return { code: e.status, out: String(e.stdout) };
    }
  };
  write(90000);
  g('commit', '-qam', 'lower');
  assert.equal(run().code, 0);
  write(130000);
  g('commit', '-qam', 'grow');
  const r = run();
  assert.equal(r.code, 1);
  assert.match(r.out, /grows 100000 -> 130000/);
});
