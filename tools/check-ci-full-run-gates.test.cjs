'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { check, runModeStep, requiresFull } = require('./check-ci-full-run-gates.cjs');

const REAL = path.join(__dirname, '..', '.github', 'workflows');
const FILES = ['changed-files.yaml', 'ci-e2e.yaml', 'ci-server.yaml', 'ci-pdf-equality.yaml'];

/** A temp copy of the four real workflow files, with `edit(name, text)` applied to each. */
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
  const dir = copyWith((f, t) => (f === 'ci-pdf-equality.yaml' ? replaceOnce(t, "    needs: [changed, pdf-equality]\n    if: always()\n", "    needs: [changed, pdf-equality]\n    if: needs.changed.outputs.full == 'true'\n") : t));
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
  const dir = copyWith((f, t) => (f === 'ci-e2e.yaml' ? replaceOnce(t, 'needs: [changed, spec-coverage, web-mocked, web-isolated, web-live]', 'needs: [changed, spec-coverage, web-mocked, web-isolated]') : t));
  assert.ok(check(dir).some((p) => p === 'ci-e2e.yaml: ci-e2e-gate does not depend on heavy job web-live'));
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
