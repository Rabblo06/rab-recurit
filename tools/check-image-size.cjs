#!/usr/bin/env node
/**
 * Image size budget (§6f.3, owner plan 2026-12-23): THE Crewflow image may not grow more than BUDGET_PERCENT (10 %) over
 * its recorded size without an owner-approved new baseline.
 *
 * Two sizes per platform, both read from the OCI layout the image gate built (or the candidate it verified), so they are
 * exactly the bytes a release publishes and need no Docker daemon:
 *   compressed_bytes    the sum of the image manifest's layer sizes (the layer blobs as pushed: what a pull downloads);
 *   uncompressed_bytes  the sum of those layers decompressed (the layer tars: what the image occupies once unpacked,
 *                       tar headers included, so slightly above the file bytes the gate's `fs` check reports).
 *
 *   node tools/check-image-size.cjs measure --layout <dir> --platform linux/<arch>
 *       print the two sizes as JSON (to record a baseline);
 *   node tools/check-image-size.cjs check --layout <dir> --platform linux/<arch> [--out <json>] [--summary <md file>]
 *       FAIL when either size is above baseline * (1 + BUDGET_PERCENT/100), or when tools/image-size.baseline.json has no
 *       entry for the platform (fail closed). A size far below the baseline only prints a hint (lowering the baseline is
 *       always allowed; it is not required);
 *   node tools/check-image-size.cjs base --base <origin/main | 40-hex commit> [--summary <md file>]
 *       the baseline ratchet (rules below). CI passes a commit id: in a pull request the merge commit's first parent (the
 *       base branch tip it was merged onto), on a push to main the push's `before` commit. A commit id is the comparison
 *       point itself; a branch ref is compared from its merge-base with HEAD.
 *
 * Approval rule (the same as the import-boundary baseline, tools/check-import-boundaries.cjs):
 *   - a baseline value may always go DOWN;
 *   - it may go UP (or a platform be added, from 0) only through an owner-dated entry in tools/image-size.approved.json
 *     { platform, metric, from, to, owner, date, reason } AS IT IS ON THE BASE BRANCH: `base` reads the approvals from the
 *     base ref (git show), never from the head being checked, so an approval takes effect only once it has merged in its
 *     own PR. The entry allows exactly that platform and metric to go from exactly `from` (the base value) to exactly `to`;
 *   - the approvals file may not change in the same PR as any tools/*.baseline.json, except to delete exactly the entries
 *     this PR uses (the using PR consumes its own approval);
 *   - an approval whose `from` no longer equals the base value is STALE and fails while the head still lists it;
 *   - a platform's baseline may not be removed (the `check` step would then fail closed on that platform anyway);
 *   - when the base branch has no baseline file at all, this is the PR that introduces the budget: nothing to compare, and
 *     its first values are approved by the owner's approval of that (gate-changing) PR. Once the base has this checker,
 *     a missing baseline fails closed;
 *   - the control (this file, its tests, image-security-gate.yaml) may not change in the same PR as its data (the
 *     baseline or the approvals), and BUDGET_PERCENT may not differ from the base's (security review B1).
 * BUDGET_PERCENT lives here, not in the baseline file, so a PR cannot widen the budget by editing data.
 *
 * Node built-ins only (it runs before any `yarn install`).
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const BASELINE_REL = 'tools/image-size.baseline.json';
const APPROVALS_REL = 'tools/image-size.approved.json';
const RATCHET_BASELINE = /^tools\/[^/]+\.baseline\.json$/;
const BUDGET_PERCENT = 10;
const TOOL_REL = 'tools/check-image-size.cjs';
/** The files that implement the control; they may not change in the same PR as its data. */
const CONTROL_FILES = Object.freeze([TOOL_REL, 'tools/check-image-size.test.cjs', '.github/workflows/image-security-gate.yaml']);
const METRICS = Object.freeze(['compressed_bytes', 'uncompressed_bytes']);
const PLATFORM_RE = /^linux\/(amd64|arm64)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const INDEX_TYPES = new Set([
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
]);
const MANIFEST_TYPES = new Set([
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
]);
const GZIP_LAYERS = new Set([
  'application/vnd.oci.image.layer.v1.tar+gzip',
  'application/vnd.docker.image.rootfs.diff.tar.gzip',
]);
const TAR_LAYERS = new Set(['application/vnd.oci.image.layer.v1.tar', 'application/vnd.docker.image.rootfs.diff.tar']);

class SizeError extends Error {}

function blobPath(layout, digest) {
  const m = /^sha256:([0-9a-f]{64})$/.exec(String(digest || ''));
  if (!m) throw new SizeError(`invalid digest ${JSON.stringify(digest)}`);
  return path.join(layout, 'blobs', 'sha256', m[1]);
}

function readJsonBlob(layout, digest) {
  const p = blobPath(layout, digest);
  if (!fs.existsSync(p)) throw new SizeError(`blob ${digest} is missing from the layout`);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

/** The one image manifest of `platform` in the layout (index.json, nested indexes followed; attestations skipped). */
function findManifest(layout, platform) {
  const [os, arch] = platform.split('/');
  const indexFile = path.join(layout, 'index.json');
  if (!fs.existsSync(indexFile)) throw new SizeError(`${layout} is not an OCI layout (no index.json)`);
  const found = new Map();
  const walk = (descriptors, depth) => {
    if (depth > 4) throw new SizeError('index nesting deeper than 4');
    for (const d of descriptors || []) {
      if (INDEX_TYPES.has(d.mediaType)) {
        walk(readJsonBlob(layout, d.digest).manifests, depth + 1);
      } else if (MANIFEST_TYPES.has(d.mediaType)) {
        if ((d.annotations || {})['vnd.docker.reference.type'] === 'attestation-manifest') continue;
        const manifest = readJsonBlob(layout, d.digest);
        let plat = d.platform;
        if (!plat) {
          const config = readJsonBlob(layout, manifest.config && manifest.config.digest);
          plat = { os: config.os, architecture: config.architecture };
        }
        if (plat.os === os && plat.architecture === arch) found.set(d.digest, manifest);
      }
    }
  };
  walk(JSON.parse(fs.readFileSync(indexFile, 'utf8')).manifests, 0);
  if (found.size !== 1) throw new SizeError(`expected exactly one ${platform} image manifest, found ${found.size}`);
  const [[digest, manifest]] = [...found];
  return { digest, manifest };
}

/** Decompressed byte count of a gzip blob, streamed (bounded memory). */
function gunzipCount(file) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const g = zlib.createGunzip();
    g.on('data', (c) => (total += c.length));
    g.on('end', () => resolve(total));
    g.on('error', (e) => reject(new SizeError(`${path.basename(file)}: ${e.message}`)));
    fs.createReadStream(file).on('error', reject).pipe(g);
  });
}

async function measure(layout, platform) {
  if (!PLATFORM_RE.test(platform)) throw new SizeError(`platform must be linux/amd64 or linux/arm64, not ${platform}`);
  const { digest, manifest } = findManifest(layout, platform);
  const layers = manifest.layers || [];
  if (layers.length === 0) throw new SizeError('the image manifest lists no layers');
  let compressed = 0;
  let uncompressed = 0;
  for (const l of layers) {
    if (!Number.isSafeInteger(l.size) || l.size < 0) throw new SizeError(`layer ${l.digest} has no valid size`);
    const file = blobPath(layout, l.digest);
    if (!fs.existsSync(file)) throw new SizeError(`layer ${l.digest} is missing from the layout`);
    if (fs.statSync(file).size !== l.size) throw new SizeError(`layer ${l.digest}: the blob's size differs from the manifest`);
    compressed += l.size;
    if (TAR_LAYERS.has(l.mediaType)) uncompressed += l.size;
    else if (GZIP_LAYERS.has(l.mediaType)) uncompressed += await gunzipCount(file);
    else throw new SizeError(`unsupported layer media type ${l.mediaType} (fail closed)`);
  }
  return { platform, manifest: digest, layers: layers.length, compressed_bytes: compressed, uncompressed_bytes: uncompressed };
}

function validateBaseline(b, where) {
  if (!b || typeof b !== 'object' || !b.platforms || typeof b.platforms !== 'object' || Array.isArray(b.platforms)) {
    throw new SizeError(`${where}: no "platforms" object`);
  }
  for (const [p, v] of Object.entries(b.platforms)) {
    if (!PLATFORM_RE.test(p)) throw new SizeError(`${where}: unknown platform ${p}`);
    for (const m of METRICS) {
      if (!Number.isSafeInteger(v && v[m]) || v[m] <= 0) throw new SizeError(`${where}: ${p}.${m} must be a positive integer`);
    }
  }
  return b;
}

function validateApprovals(a, where) {
  if (!a || !Array.isArray(a.approvals)) throw new SizeError(`${where}: no "approvals" array`);
  for (const [i, e] of a.approvals.entries()) {
    const at = `${where}: approvals[${i}]`;
    if (!e || !PLATFORM_RE.test(e.platform)) throw new SizeError(`${at}: bad platform`);
    if (!METRICS.includes(e.metric)) throw new SizeError(`${at}: metric must be one of ${METRICS.join(', ')}`);
    if (!Number.isSafeInteger(e.from) || e.from < 0 || !Number.isSafeInteger(e.to) || e.to <= e.from) {
      throw new SizeError(`${at}: needs integers 0 <= from < to`);
    }
    if (typeof e.owner !== 'string' || !e.owner.trim()) throw new SizeError(`${at}: needs the approving owner`);
    if (!DATE_RE.test(String(e.date))) throw new SizeError(`${at}: needs a YYYY-MM-DD date`);
    if (typeof e.reason !== 'string' || !e.reason.trim()) throw new SizeError(`${at}: needs a reason`);
  }
  return a;
}

function mb(n) {
  return `${(n / 1e6).toFixed(1)} MB`;
}

/** The `check` verdict for one measurement against the baseline. Returns { fails, notes }. */
function checkBudget(measured, baseline) {
  const fails = [];
  const notes = [];
  const entry = baseline.platforms[measured.platform];
  if (!entry) {
    fails.push(`${BASELINE_REL} has no entry for ${measured.platform} (fail closed: record one in an owner-approved PR)`);
    return { fails, notes };
  }
  for (const m of METRICS) {
    const limit = Math.floor((entry[m] * (100 + BUDGET_PERCENT)) / 100);
    const pct = ((measured[m] - entry[m]) / entry[m]) * 100;
    const line =
      `${measured.platform} ${m}: ${measured[m]} (${mb(measured[m])}), baseline ${entry[m]} (${mb(entry[m])}), ` +
      `${pct >= 0 ? '+' : ''}${pct.toFixed(1)} %, limit ${limit}`;
    if (measured[m] > limit) {
      fails.push(
        `${line}: more than ${BUDGET_PERCENT} % over the baseline. Shrink the image, or raise the baseline with an ` +
          `owner-dated entry in ${APPROVALS_REL} merged first`,
      );
    } else {
      notes.push(line);
      if (pct < -BUDGET_PERCENT) notes.push(`${measured.platform} ${m}: far below the baseline; it may be lowered in ${BASELINE_REL}`);
    }
  }
  return { fails, notes };
}

const key = (e) => JSON.stringify([e.platform, e.metric, e.from, e.to, e.owner, e.date, e.reason]);

/**
 * The `base` verdict (pure, for the tests). baseBaseline null = the base branch has no baseline file; baseApprovals null =
 * no approvals file there. changedFiles = paths changed since the comparison point. baseHasTool = the base already has
 * this checker; baseBudget = its BUDGET_PERCENT (null when it has none). Returns { fails, notes }.
 */
function checkBase({ baseBaseline, headBaseline, baseApprovals, headApprovals, changedFiles, baseHasTool = false, baseBudget = null }) {
  const fails = [];
  const notes = [];
  if (!baseBaseline) {
    if (baseHasTool) {
      fails.push(`the base already has ${TOOL_REL} but no ${BASELINE_REL}: fail closed`);
    } else {
      notes.push(`the base branch has no ${BASELINE_REL}: this PR introduces the budget, and the owner approves its first values`);
    }
    return { fails, notes };
  }
  // Security review B1: the control may not be weakened in the same change that uses it. The checker or its workflow may
  // not change together with the size data, and the budget constant may not change at all without an explicit code edit
  // that this rule then refuses next to a data change.
  const dataChanged = changedFiles.some((f) => f === BASELINE_REL || f === APPROVALS_REL);
  const controlChanged = changedFiles.filter((f) => CONTROL_FILES.includes(f));
  if (dataChanged && controlChanged.length) {
    fails.push(`${controlChanged.join(', ')} change together with ${BASELINE_REL} / ${APPROVALS_REL}: change the check and its data in separate PRs`);
  }
  if (baseBudget !== null && baseBudget !== BUDGET_PERCENT) {
    fails.push(`BUDGET_PERCENT changes ${baseBudget} -> ${BUDGET_PERCENT}: the budget is the owner's decision (gate change)`);
  }
  const baseList = baseApprovals ? baseApprovals.approvals : [];
  const headList = headApprovals ? headApprovals.approvals : [];
  const used = [];
  const platforms = new Set([...Object.keys(baseBaseline.platforms), ...Object.keys(headBaseline.platforms)]);
  for (const p of [...platforms].sort()) {
    const b = baseBaseline.platforms[p];
    const h = headBaseline.platforms[p];
    if (!h) {
      fails.push(`${p}: its baseline may not be removed`);
      continue;
    }
    for (const m of METRICS) {
      const from = b ? b[m] : 0;
      const to = h[m];
      if (to <= from) continue;
      const ok = baseList.find((e) => e.platform === p && e.metric === m && e.from === from && e.to === to);
      if (ok) {
        used.push(ok);
        notes.push(`${p} ${m}: ${from} -> ${to}, approved by ${ok.owner} on ${ok.date} (${ok.reason})`);
      } else {
        fails.push(
          `${p} ${m}: the baseline grows ${from} -> ${to} without an owner-dated entry in ${APPROVALS_REL} on the base ` +
            'branch (exactly this platform, metric, from and to)',
        );
      }
    }
  }
  const isUsed = (e) => used.some((u) => key(u) === key(e));
  for (const e of headList) {
    const b = baseBaseline.platforms[e.platform];
    const from = b ? b[e.metric] : 0;
    if (e.from !== from && !isUsed(e)) {
      fails.push(`stale approval ${e.platform} ${e.metric} ${e.from} -> ${e.to}: the base value is ${from}; delete it`);
    }
  }
  if (changedFiles.includes(APPROVALS_REL) && changedFiles.some((f) => RATCHET_BASELINE.test(f))) {
    const expected = baseList.filter((e) => !isUsed(e)).map(key).sort();
    const head = headList.map(key).sort();
    if (JSON.stringify(expected) !== JSON.stringify(head)) {
      fails.push(
        `${APPROVALS_REL} changes together with a tools/*.baseline.json: only deleting exactly the approvals this PR ` +
          'uses is allowed there; a new approval must merge in its own PR first',
      );
    }
  }
  return { fails, notes };
}

function readJsonFile(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}

function git(args) {
  const env = { ...process.env, LC_ALL: 'C' };
  delete env.LANGUAGE;
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
}

function showAtRef(ref, rel) {
  try {
    return git(['show', `${ref}:${rel}`]);
  } catch (e) {
    const msg = String(e.stderr || e.message || '');
    if (/does not exist in|exists on disk, but not in/.test(msg)) return null;
    throw new SizeError(`git show ${ref}:${rel} failed: ${msg.trim().split('\n')[0]}`);
  }
}

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i += 2) {
    const k = rest[i];
    if (!/^--(layout|platform|out|summary|base)$/.test(k) || rest[i + 1] === undefined) {
      throw new SizeError(`unknown or incomplete option ${k}`);
    }
    opts[k.slice(2)] = rest[i + 1];
  }
  return { cmd, opts };
}

function report(title, { fails, notes }, summaryFile) {
  for (const n of notes) console.log(`[image-size] ${n}`);
  for (const f of fails) console.log(`::error::[image-size] ${f}`);
  if (summaryFile) {
    const lines = [`### ${title}: ${fails.length ? 'FAIL' : 'PASS'}`, ...fails.map((f) => `- FAIL: ${f}`), ...notes.map((n) => `- ${n}`)];
    fs.appendFileSync(summaryFile, lines.join('\n') + '\n\n');
  }
  return fails.length ? 1 : 0;
}

async function main(argv) {
  const { cmd, opts } = parseArgs(argv);
  if (cmd === 'measure' || cmd === 'check') {
    if (!opts.layout || !opts.platform) throw new SizeError(`${cmd} needs --layout and --platform`);
    const measured = await measure(opts.layout, opts.platform);
    if (opts.out) fs.writeFileSync(opts.out, JSON.stringify(measured, null, 2) + '\n');
    if (cmd === 'measure') {
      console.log(JSON.stringify(measured, null, 2));
      return 0;
    }
    const baseline = validateBaseline(readJsonFile(BASELINE_REL), BASELINE_REL);
    return report(`Image size budget (${opts.platform}, +${BUDGET_PERCENT} %)`, checkBudget(measured, baseline), opts.summary);
  }
  if (cmd === 'base') {
    const ref = opts.base;
    if (!ref || !/^[A-Za-z0-9._/-]+$/.test(ref) || ref.startsWith('-') || ref.includes('..')) {
      throw new SizeError('base needs --base <plain ref>, e.g. origin/main');
    }
    const headBaseline = validateBaseline(readJsonFile(BASELINE_REL), BASELINE_REL);
    const headApprovals = validateApprovals(readJsonFile(APPROVALS_REL), APPROVALS_REL);
    const bb = showAtRef(ref, BASELINE_REL);
    const ba = showAtRef(ref, APPROVALS_REL);
    const baseBaseline = bb === null ? null : validateBaseline(JSON.parse(bb), `${ref}:${BASELINE_REL}`);
    const baseApprovals = ba === null ? null : validateApprovals(JSON.parse(ba), `${ref}:${APPROVALS_REL}`);
    // A full commit id is the comparison point itself (CI: the PR merge commit's first parent, or the push's `before`),
    // which needs no history beyond that commit; a branch ref is compared from its merge-base with HEAD.
    const from = /^[0-9a-f]{40}$/.test(ref) ? ref : git(['merge-base', ref, 'HEAD']).trim();
    const changedFiles = git(['diff', '--name-only', from, 'HEAD']).split('\n').filter(Boolean);
    const baseTool = showAtRef(ref, TOOL_REL);
    const budget = baseTool === null ? null : /^const BUDGET_PERCENT = (\d+);$/m.exec(baseTool);
    const baseBudget = baseTool === null ? null : budget ? Number(budget[1]) : -1;
    const verdict = checkBase({ baseBaseline, headBaseline, baseApprovals, headApprovals, changedFiles, baseHasTool: baseTool !== null, baseBudget });
    return report('Image size baseline ratchet', verdict, opts.summary);
  }
  throw new SizeError('usage: check-image-size.cjs measure|check --layout <dir> --platform linux/<arch> | base --base <ref>');
}

module.exports = { measure, findManifest, checkBudget, checkBase, validateBaseline, validateApprovals, BUDGET_PERCENT, SizeError };

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`::error::[image-size] ${e instanceof SizeError ? e.message : (e && e.stack) || e}`);
      process.exit(1);
    },
  );
}
