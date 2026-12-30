'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { check, runModeStep, requiresFull } = require('./check-ci-full-run-gates.cjs');

const REAL = path.join(__dirname, '..', '.github', 'workflows');
const FILES = ['changed-files.yaml', 'ci-e2e.yaml', 'ci-server.yaml', 'ci-worker.yaml', 'ci-pdf-equality.yaml', 'ci-security.yaml'];

/** A temp copy of the six real workflow files, with `edit(name, text)` applied to each. */
function copyWith(edit = (_name, text) => text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-full-wf-'));
  for (const f of FILES) {
    const text = fs.readFileSync(path.join(REAL, f), 'utf8');
    const out = edit(f, text);
    fs.writeFileSync(path.join(dir, f), out);
  }
  return dir;
}

function replaceOnce(text, from, to) {
  assert.equal(text.split(from).length - 1, 1, `fixture anchor must occur once: ${from.slice(0, 60)}`);
  return text.replace(from, to);
}

test('the committed workflows pass', () => {
  assert.deepEqual(check(REAL), []);
});

test('the mode step is light only for a draft pull_request without ci-full', () => {
  const script = 'if [ "$EVENT" = "pull_request" ] && [ "$DRAFT" = "true" ] && [ "$CI_FULL" != "true" ]; then full=false; else full=true; fi\necho "full=$full" >> "$GITHUB_OUTPUT"\n';
  assert.equal(runModeStep(script, { EVENT: 'pull_request', DRAFT: 'true', CI_FULL: 'false' }), 'false');
  assert.equal(runModeStep(script, { EVENT: 'pull_request', DRAFT: 'false', CI_FULL: 'false' }), 'true');
  assert.equal(runModeStep(script, { EVENT: 'pull_request', DRAFT: 'true', CI_FULL: 'true' }), 'true');
  assert.equal(runModeStep(script, { EVENT: 'push', DRAFT: '', CI_FULL: '' }), 'true');
});

test('a mode step that would make a ready PR light is refused', () => {
  const dir = copyWith((f, t) => (f === 'changed-files.yaml' ? replaceOnce(t, '[ "$DRAFT" = "true" ] && ', '') : t));
  assert.ok(check(dir).some((p) => p.includes('mode step gave full=false') && p.includes('"DRAFT":"false"')));
});

test('a mode step that defaults to light on a missing value is refused', () => {
  const dir = copyWith((f, t) => (f === 'changed-files.yaml' ? replaceOnce(t, '[ "$DRAFT" = "true" ]', '[ "$DRAFT" != "false" ]') : t));
  assert.ok(check(dir).some((p) => p.includes('mode step gave full=false') && p.includes('"DRAFT":""')));
});

test('a mode step behind an if: is refused', () => {
  const dir = copyWith((f, t) => (f === 'changed-files.yaml' ? replaceOnce(t, '        id: mode\n', "        id: mode\n        if: github.event_name == 'pull_request'\n") : t));
  assert.ok(check(dir).some((p) => p.includes('the mode step must always run')));
});

test('a gated workflow not triggered on ready_for_review is refused', () => {
  const dir = copyWith((f, t) => (f === 'ci-server.yaml' ? replaceOnce(t, 'reopened, ready_for_review, labeled]', 'reopened, labeled]') : t));
  assert.ok(check(dir).some((p) => p === 'ci-server.yaml: on.pull_request.types lacks ready_for_review'));
});

test('a gate that is not always() is refused', () => {
  const dir = copyWith((f, t) => (f === 'ci-pdf-equality.yaml' ? replaceOnce(t, '    needs: [changed, pdf-equality]\n', "    needs: [changed, pdf-equality]\n    if: needs.changed.outputs.full == 'true'\n").replace(/\n    if: always\(\)\n    runs-on/, '\n    runs-on') : t));
  assert.ok(check(dir).some((p) => p.startsWith('ci-pdf-equality.yaml: ci-pdf-equality-gate if is')));
});

test('a gate without its light-run refusal is refused (it would pass a light run)', () => {
  const dir = copyWith((f, t) => (f === 'ci-e2e.yaml' ? replaceOnce(t, "          if 'true' in flags.values() and full != 'true':\n", "          if False:\n") : t));
  const problems = check(dir);
  assert.ok(problems.some((p) => p.includes('ci-e2e-gate passed for "light run, suites somehow succeeded"')));
});

test('a gate that accepts a missing full output is refused', () => {
  const dir = copyWith((f, t) => (f === 'ci-server.yaml' ? replaceOnce(t, "          if full not in ('true', 'false'):\n", "          if False:\n") : t));
  assert.ok(check(dir).some((p) => p.includes('ci-server-gate passed for "nothing to run, full output missing"')));
});

test('a heavy job that runs on a light draft is refused', () => {
  const dir = copyWith((f, t) => (f === 'ci-pdf-equality.yaml' ? replaceOnce(t, "    if: needs.changed.outputs.worker == 'true' && needs.changed.outputs.full == 'true'\n", "    if: needs.changed.outputs.worker == 'true'\n") : t));
  assert.ok(check(dir).some((p) => p.startsWith('ci-pdf-equality.yaml: heavy job pdf-equality runs without')));
});

test('a step-level if: on a gate step is refused (review #589 L1: the gate would pass every light run)', () => {
  const anchor = '      - name: Every required ci-e2e job succeeded, or was skipped by the change filter\n';
  const dir = copyWith((f, t) => (f === 'ci-e2e.yaml' ? replaceOnce(t, anchor, `${anchor}        if: needs.changed.outputs.full == 'true'\n`) : t));
  assert.ok(check(dir).some((p) => p.startsWith('ci-e2e.yaml: step 1 of ci-e2e-gate has an if:')));
});

test('continue-on-error on a gate job is refused', () => {
  const dir = copyWith((f, t) => (f === 'ci-server.yaml' ? replaceOnce(t, '    name: ci-server gate\n', '    name: ci-server gate\n    continue-on-error: true\n') : t));
  assert.ok(check(dir).some((p) => p === 'ci-server.yaml: continue-on-error in ci-server-gate'));
});

test('a heavy job dropped from the gate needs is refused', () => {
  const dir = copyWith((f, t) => (f === 'ci-e2e.yaml' ? replaceOnce(t, 'needs: [changed, spec-coverage, web-mocked, web-isolated, web-live, web-live-shards]', 'needs: [changed, spec-coverage, web-mocked, web-isolated, web-live]') : t));
  assert.ok(check(dir).some((p) => p === 'ci-e2e.yaml: ci-e2e-gate does not depend on heavy job web-live-shards'));
});

test('a gated workflow not triggered on labeled is refused (ci-full could not start the full run)', () => {
  const dir = copyWith((f, t) => (f === 'ci-pdf-equality.yaml' ? replaceOnce(t, 'ready_for_review, labeled]', 'ready_for_review]') : t));
  assert.ok(check(dir).some((p) => p === 'ci-pdf-equality.yaml: on.pull_request.types lacks labeled'));
});

test('the mode step env rewired is refused (any label would make a draft full; the draft flag read from elsewhere)', () => {
  const anyLabel = copyWith((f, t) => (f === 'changed-files.yaml' ? replaceOnce(t, "contains(github.event.pull_request.labels.*.name, 'ci-full')", 'github.event.pull_request.labels[0] != null') : t));
  assert.ok(check(anyLabel).some((p) => p.startsWith('changed-files.yaml: mode step env CI_FULL is')));
  const draft = copyWith((f, t) => (f === 'changed-files.yaml' ? replaceOnce(t, 'DRAFT: ${{ github.event.pull_request.draft }}', "DRAFT: 'true'") : t));
  assert.ok(check(draft).some((p) => p.startsWith('changed-files.yaml: mode step env DRAFT is')));
});

test('the full output wiring (job output and workflow_call output) is refused when broken', () => {
  const job = copyWith((f, t) => (f === 'changed-files.yaml' ? replaceOnce(t, 'full: ${{ steps.mode.outputs.full }}', "full: 'true'") : t));
  assert.ok(check(job).some((p) => p.startsWith('changed-files.yaml: filter job output full is')));
  const call = copyWith((f, t) => (f === 'changed-files.yaml' ? replaceOnce(t, 'value: ${{ jobs.filter.outputs.full }}', "value: 'true'") : t));
  assert.ok(check(call).some((p) => p.startsWith('changed-files.yaml: workflow_call output full is')));
});

test('a heavy job whose full condition is not a top-level && conjunct is refused (review #589 I1)', () => {
  const dir = copyWith((f, t) =>
    f === 'ci-pdf-equality.yaml'
      ? replaceOnce(t, "    if: needs.changed.outputs.worker == 'true' && needs.changed.outputs.full == 'true'\n", "    if: needs.changed.outputs.worker == 'true' && needs.changed.outputs.full == 'true' || true\n")
      : t,
  );
  assert.ok(check(dir).some((p) => p.startsWith('ci-pdf-equality.yaml: heavy job pdf-equality runs without')));
});

test('requiresFull accepts only full as a top-level conjunct', () => {
  const F = "needs.changed.outputs.full == 'true'";
  assert.equal(requiresFull(F), true);
  assert.equal(requiresFull(`${F} && (a == 'true' || b == 'true')`), true);
  assert.equal(requiresFull(`a == 'true' && ${F} && c != 'x'`), true);
  assert.equal(requiresFull(`\${{ a == 'true' && ${F} }}`), true);
  assert.equal(requiresFull(`${F} || true`), false);
  assert.equal(requiresFull(`a == 'true' && ${F} || always()`), false);
  assert.equal(requiresFull(`(${F} || true) && a == 'true'`), false);
  assert.equal(requiresFull(`!(${F}) && a == 'true'`), false);
  assert.equal(requiresFull(`a == 'x && ${F}'`), false);
  assert.equal(requiresFull(undefined), false);
});

test('a missing workflow file fails closed', () => {
  const dir = copyWith();
  fs.rmSync(path.join(dir, 'ci-e2e.yaml'));
  assert.throws(() => check(dir), /ci-e2e\.yaml: missing/);
});

// ---- CI speed Step 2 (owner 2026-12-28) ----

test('a paths filter on a required gate workflow is refused (a required check that never starts blocks the merge)', () => {
  const dir = copyWith((f, t) => (f === 'ci-e2e.yaml' ? replaceOnce(t, '    types: [opened, synchronize, reopened, ready_for_review, labeled]\n', "    types: [opened, synchronize, reopened, ready_for_review, labeled]\n    paths: ['packages/**']\n") : t));
  assert.ok(check(dir).some((p) => p.startsWith('ci-e2e.yaml: on.pull_request has a paths filter')));
  const sec = copyWith((f, t) => (f === 'ci-security.yaml' ? replaceOnce(t, '    types: [opened, synchronize, reopened, edited]\n', "    types: [opened, synchronize, reopened, edited]\n    paths-ignore: ['docs/**']\n") : t));
  assert.ok(check(sec).some((p) => p.startsWith('ci-security.yaml: on.pull_request has a paths filter')));
});

test('cancel-in-progress on main, or main pushes grouped by ref, is refused', () => {
  const always = copyWith((f, t) => (f === 'ci-pdf-equality.yaml' ? replaceOnce(t, "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}\n", '  cancel-in-progress: true\n') : t));
  assert.ok(check(always).some((p) => p.startsWith('ci-pdf-equality.yaml: cancel-in-progress is true')));
  const byRef = copyWith((f, t) => (f === 'ci-security.yaml' ? replaceOnce(t, "  group: ci-security-${{ github.event_name }}-${{ github.event_name == 'push' && github.sha || github.ref }}\n", '  group: ci-security-${{ github.ref }}\n') : t));
  assert.ok(check(byRef).some((p) => p.startsWith('ci-security.yaml: concurrency group')));
});

test('the web-live shard check dropped from the ci-e2e gate is refused', () => {
  const dir = copyWith((f, t) => (f === 'ci-e2e.yaml' ? replaceOnce(t, 'web-isolated, web-live, web-live-shards]', 'web-isolated, web-live]') : t));
  assert.ok(check(dir).some((p) => p === 'ci-e2e.yaml: ci-e2e-gate does not depend on heavy job web-live-shards'));
});

test('ci-security: a heavy job that skips on push, or with any other condition, is refused', () => {
  const push = copyWith((f, t) => (f === 'ci-security.yaml' ? replaceOnce(t, "(github.event_name != 'pull_request' || needs.changes.result != 'success' || needs.changes.outputs.code != 'false')", "(needs.changes.outputs.code != 'false')") : t));
  assert.ok(check(push).some((p) => p.startsWith('ci-security.yaml: codeql if is')));
  const failedFilter = copyWith((f, t) => (f === 'ci-security.yaml' ? replaceOnce(t, "(github.event_name != 'pull_request' || needs.changes.result != 'success' || needs.changes.outputs.rls != 'false')", "(github.event_name != 'pull_request' || needs.changes.outputs.rls != 'false')") : t));
  assert.ok(check(failedFilter).some((p) => p.startsWith('ci-security.yaml: rls-coverage if is')));
});

test('ci-security: a light job given an if: is refused', () => {
  const dir = copyWith((f, t) => (f === 'ci-security.yaml' ? replaceOnce(t, '  gitleaks:\n    runs-on: ubuntu-latest\n', "  gitleaks:\n    if: github.event_name == 'push'\n    runs-on: ubuntu-latest\n") : t));
  assert.ok(check(dir).some((p) => p.startsWith('ci-security.yaml: gitleaks has an if:')));
});

test('ci-security: a gate that accepts a skip on push, schedule or dispatch, with a missing output, or for any job, is refused', () => {
  const anyEvent = copyWith((f, t) => (f === 'ci-security.yaml' ? replaceOnce(t, " and event == 'pull_request' and filter_ok and ", ' and filter_ok and ') : t));
  assert.ok(check(anyEvent).some((p) => p.includes('passed for "heavy jobs skipped on push"')));
  // (filter_ok is defence in depth: `changes` is itself a needed job that must succeed, so a failed filter fails anyway.)
  const anySkip = copyWith((f, t) => (f === 'ci-security.yaml' ? replaceOnce(t, "              if r == 'skipped' and out and event == 'pull_request' and filter_ok and outputs.get(out) == 'false':", "              if r == 'skipped':") : t));
  assert.ok(check(anySkip).some((p) => p.includes('passed for "a light job skipped"')));
  const missing = copyWith((f, t) => (f === 'ci-security.yaml' ? replaceOnce(t, " and outputs.get(out) == 'false':", " and outputs.get(out) != 'true':") : t));
  assert.ok(check(missing).some((p) => p.includes('passed for "heavy jobs skipped, outputs missing"')));
});

test('ci-security: the SKIPPABLE list widened is refused', () => {
  const dir = copyWith((f, t) => (f === 'ci-security.yaml' ? replaceOnce(t, 'SKIPPABLE: codeql=code rls-coverage=rls image-gate=image_paths', 'SKIPPABLE: codeql=code rls-coverage=rls image-gate=image_paths gitleaks=code') : t));
  assert.ok(check(dir).some((p) => p.startsWith('ci-security.yaml: ci-security-gate SKIPPABLE is')));
});

test('a required gate with !cancelled() is refused (a skipped required check counts as passing)', () => {
  for (const [file, anchor] of [['ci-e2e.yaml', '    needs: [changed, spec-coverage, web-mocked, web-isolated, web-live, web-live-shards]\n'], ['ci-security.yaml', '    needs: [audit, constraints-and-licenses']]) {
    const dir = copyWith((f, t) => (f === file ? t.replace(/(\n    if: )always\(\)(\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n)/, '$1always() && !cancelled()$2') : t));
    assert.ok(fs.readFileSync(path.join(dir, file), 'utf8').includes(anchor) && fs.readFileSync(path.join(dir, file), 'utf8').includes('always() && !cancelled()'), `fixture applied to ${file}`);
    assert.ok(check(dir).some((p) => p.startsWith(`${file}: `) && p.includes('must be exactly always()')), file);
  }
});

test('every workflow: a push paths filter, or a non-required PR workflow that cancels main, is refused (review L-1 / I-5)', () => {
  const extra = (name, text) => {
    const dir = copyWith();
    fs.writeFileSync(path.join(dir, name), text);
    return check(dir);
  };
  const base = "on:\n  pull_request:\n    paths: ['x/**']\n  push:\n    branches: [main]\n";
  const good = "concurrency:\n  group: x-${{ github.event_name }}-${{ github.event_name == 'push' && github.sha || github.ref }}\n  cancel-in-progress: ${{ github.event_name == 'pull_request' }}\njobs: {}\n";
  assert.deepEqual(extra('ci-extra.yaml', `name: x\n${base}${good}`), []);
  assert.ok(extra('ci-extra.yaml', `name: x\n${base}concurrency:\n  group: x-\${{ github.ref }}\n  cancel-in-progress: true\njobs: {}\n`).some((p) => p.startsWith('ci-extra.yaml: cancel-in-progress is true')));
  assert.ok(extra('ci-extra.yaml', `name: x\n${base}concurrency:\n  group: x-\${{ github.ref }}\n  cancel-in-progress: \${{ github.event_name == 'pull_request' }}\njobs: {}\n`).some((p) => p.startsWith('ci-extra.yaml: concurrency group')));
  assert.ok(extra('ci-extra.yaml', `name: x\n${base}jobs: {}\n`).some((p) => p.startsWith('ci-extra.yaml: a pull_request workflow without a concurrency block')));
  assert.ok(extra('ci-extra.yaml', `name: x\non:\n  push:\n    branches: [main]\n    paths: ['x/**']\njobs: {}\n`).some((p) => p.startsWith('ci-extra.yaml: on.push has a paths filter')));
});
