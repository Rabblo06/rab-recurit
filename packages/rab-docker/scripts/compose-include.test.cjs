'use strict';
/**
 * Owner decisions 2026-12-19, compose split 3.1: the `include:` allow-list (compose-include.cjs). Every refusal has a case
 * here. The parser-level cases need the declared root devDependency `yaml` (ci-security's deployment-config job installs
 * it); without it they FAIL, never skip.
 *   node --test packages/rab-docker/scripts/compose-include.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const inc = require('./compose-include.cjs');

const D = inc.DOCKER_DIR;
const IMAGE = path.join(D, 'docker-compose.image.yml');
const PROD = path.join(D, 'docker-compose.production.yml');
const OTHER = path.join(D, 'docker-compose.qa.yml');
const EXTERNAL = path.join(D, 'docker-compose.external-db.yml');
const BLOCK = 'include:\n  - docker-compose.bundled-db.yml\n';
const SERVICES = 'services:\n  rab-api:\n    image: x\n';
const read = (f) => fs.readFileSync(f, 'utf8');
const loadYaml = () => require('yaml');

const refused = (problems, re) => assert.ok(problems.some((p) => re.test(p)), `expected a problem matching ${re}; got ${JSON.stringify(problems)}`);

test('the committed repository passes the include rules (text and parser)', () => {
  const files = inc.composeFilesInPackages();
  assert.ok(files.includes(IMAGE) && files.includes(PROD) && files.includes(inc.BUNDLED_DB_PATH) && files.includes(EXTERNAL));
  assert.deepEqual(inc.repoIncludeTextProblems(files), []);
  const YAML = loadYaml();
  for (const f of files) {
    if (f === inc.BUNDLED_DB_PATH) assert.deepEqual(inc.bundledDbParseProblems(YAML, read(f)), [], f);
    else assert.deepEqual(inc.includeParseProblems(YAML, f, read(f)), [], f);
  }
  // Both including files carry exactly the committed block; nothing else in the repository has a top-level include.
  for (const f of [IMAGE, PROD]) assert.ok(read(f).includes(BLOCK), f);
  for (const f of files.filter((x) => ![IMAGE, PROD].includes(x))) assert.deepEqual(inc.topLevelIncludeLines(read(f)), [], f);
});

test('DENIAL 3.1: an include in any other compose file (the external-db file, QA, a nested one) is refused', () => {
  for (const f of [EXTERNAL, OTHER, path.join(D, 'staging', 'docker-compose.staging.yml'), path.join(D, 'nested', 'docker-compose.x.yml')]) {
    refused(inc.includeTextProblems(f, `${BLOCK}${SERVICES}`), /has an include: \(owner decision 3\.1/);
    refused(inc.includeParseProblems(loadYaml(), f, `${BLOCK}${SERVICES}`), /has an include: \(owner decision 3\.1/);
  }
  // Every spelling of the key is seen: quoted, explicit `? include`, a space before the colon.
  for (const key of ['"include":', "'include':", '? include\n:', 'include :']) {
    refused(inc.includeTextProblems(OTHER, `${key}\n  - docker-compose.bundled-db.yml\n${SERVICES}`), /has an include:/);
  }
});

test('DENIAL 3.1: the including files must include exactly the local bundled-db file, short form, one entry', () => {
  for (const f of [IMAGE, PROD]) {
    refused(inc.includeTextProblems(f, SERVICES), /does not include docker-compose\.bundled-db\.yml/);
    refused(inc.includeParseProblems(loadYaml(), f, SERVICES), /does not include docker-compose\.bundled-db\.yml/);
    const bad = [
      'include:\n  - other.yml\n', // another file
      'include:\n  - ./docker-compose.bundled-db.yml\n', // another spelling of the path
      'include:\n  - ../docker-compose.bundled-db.yml\n', // outside the directory
      'include:\n  - /etc/docker-compose.bundled-db.yml\n', // absolute
      'include:\n  - https://example.invalid/docker-compose.bundled-db.yml\n', // remote
      'include:\n  - oci://example.invalid/bundled:1\n', // OCI artifact
      'include:\n  - docker-compose.bundled-db.yml\n  - other.yml\n', // a second entry
      'include:\n  - path: docker-compose.bundled-db.yml\n', // long form
      'include:\n  - path: docker-compose.bundled-db.yml\n    project_directory: ..\n',
      'include:\n  - path: docker-compose.bundled-db.yml\n    env_file: x.env\n',
      'include: [docker-compose.bundled-db.yml]\n', // flow form
      'include: docker-compose.bundled-db.yml\n', // scalar
    ];
    for (const block of bad) {
      refused(inc.includeTextProblems(f, `${block}${SERVICES}`), /include: is not exactly/);
    }
    // The parser sees the content (the flow form is the same list, so the text rule alone refuses it).
    for (const block of bad.filter((b) => !b.startsWith('include: ['))) {
      refused(inc.includeParseProblems(loadYaml(), f, `${block}${SERVICES}`), /include: is not exactly \[docker-compose\.bundled-db\.yml\]/);
    }
    // Two include keys (a YAML duplicate key, which the parser rejects).
    refused(inc.includeTextProblems(f, `${BLOCK}${SERVICES}${BLOCK}`), /has 2 include: keys/);
    refused(inc.includeParseProblems(loadYaml(), f, `${BLOCK}${SERVICES}${BLOCK}`), /does not parse as YAML/);
  }
});

test('DENIAL 3.1: a key the line check cannot see is caught by the parser (quoted key in a flow document, anchors)', () => {
  const YAML = loadYaml();
  // A flow-style document: the text rule refuses the form, the parser finds the include.
  const flow = '{"include": ["other.yml"], "services": {}}\n';
  refused(inc.includeTextProblems(OTHER, flow), /flow-style YAML document/);
  refused(inc.includeParseProblems(YAML, OTHER, flow), /has an include:/);
  refused(inc.includeParseProblems(YAML, PROD, flow), /include: is not exactly/);
  // An alias that smuggles another list into the allowed key.
  const alias = 'x-files: &f\n  - other.yml\ninclude: *f\nservices: {}\n';
  refused(inc.includeParseProblems(YAML, PROD, alias), /include: is not exactly/);
  refused(inc.includeTextProblems(PROD, alias), /include: is not exactly/);
  // Not a mapping, or not YAML at all: a failure, never a pass.
  refused(inc.includeParseProblems(YAML, PROD, '- a\n- b\n'), /is not a YAML mapping/);
  refused(inc.includeParseProblems(YAML, PROD, 'a: [\n'), /does not parse as YAML/);
});

test('DENIAL 3.1: the included file includes nothing and holds only x-logging, services.db and volumes.crewflow-db-data', () => {
  const YAML = loadYaml();
  const good = read(inc.BUNDLED_DB_PATH);
  assert.deepEqual(inc.bundledDbTextProblems(good), []);
  assert.deepEqual(inc.bundledDbParseProblems(YAML, good), []);
  refused(inc.bundledDbTextProblems(`include:\n  - other.yml\n${good}`), /has an include: \(the included file includes nothing\)/);
  refused(inc.includeParseProblems(YAML, inc.BUNDLED_DB_PATH, `include:\n  - other.yml\n${good}`), /the included file includes nothing/);
  for (const extra of ['networks:\n  x: {}\n', 'name: other\n', 'secrets:\n  s:\n    file: /etc/passwd\n', 'configs:\n  c:\n    file: x\n']) {
    refused(inc.bundledDbTextProblems(`${good}${extra}`), /top-level .* \(only x-logging, services, volumes\)/);
    refused(inc.bundledDbParseProblems(YAML, `${good}${extra}`), /top-level .* \(only x-logging, services, volumes\)/);
  }
  // A second service, or a missing db: the parser shape check.
  refused(inc.bundledDbParseProblems(YAML, good.replace(/^volumes:/m, '  evil:\n    image: x\nvolumes:')), /services are \[db, evil\] \(only db\)/);
  refused(inc.bundledDbParseProblems(YAML, 'services: {}\nvolumes:\n  crewflow-db-data:\n'), /services are \[\] \(only db\)/);
  // Another volume, or none.
  refused(inc.bundledDbParseProblems(YAML, `${good}  other-data:\n`), /volumes are \[crewflow-db-data, other-data\]/);
  refused(inc.bundledDbParseProblems(YAML, good.replace(/^volumes:[\s\S]*$/m, '')), /volumes are \[\]/);
});

test('DENIAL 3.1: a missing including file, a missing bundled file, or an unreadable file fails the repository rule', () => {
  const files = inc.composeFilesInPackages();
  refused(inc.repoIncludeTextProblems(files.filter((f) => f !== inc.BUNDLED_DB_PATH)), /docker-compose\.bundled-db\.yml: missing/);
  refused(inc.repoIncludeTextProblems(files.filter((f) => f !== PROD)), /docker-compose\.production\.yml: missing/);
  refused(inc.repoIncludeTextProblems(files.filter((f) => f !== IMAGE)), /docker-compose\.image\.yml: missing/);
  refused(inc.repoIncludeTextProblems(files, (f) => { if (f === OTHER) throw new Error('EACCES'); return read(f); }), /docker-compose\.qa\.yml: cannot be read/);
  // The repository rule runs the per-file rules: an include added to the external-db file is refused there.
  refused(inc.repoIncludeTextProblems(files, (f) => (f === EXTERNAL ? `${BLOCK}${read(f)}` : read(f))), /docker-compose\.external-db\.yml: has an include:/);
  refused(inc.repoIncludeTextProblems(files, (f) => (f === inc.BUNDLED_DB_PATH ? `include:\n  - x.yml\n${read(f)}` : read(f))), /the included file includes nothing/);
});

test('the walker finds compose files below packages/ and skips node_modules, dist and dot directories', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-include-walk-'));
  try {
    for (const d of ['a', 'node_modules/x', 'dist', '.hidden', 'b/c']) fs.mkdirSync(path.join(root, d), { recursive: true });
    for (const f of ['a/docker-compose.yml', 'b/c/compose.override.yaml', 'node_modules/x/docker-compose.yml', 'dist/docker-compose.yml', '.hidden/docker-compose.yml', 'a/readme.md']) fs.writeFileSync(path.join(root, f), '');
    assert.deepEqual(inc.composeFilesInPackages(root).map((f) => path.relative(root, f).split(path.sep).join('/')), ['a/docker-compose.yml', 'b/c/compose.override.yaml']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stageIncludedFiles copies exactly the committed file into a throw-away project directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-include-stage-'));
  try {
    const copy = inc.stageIncludedFiles(dir);
    assert.equal(copy, path.join(dir, 'docker-compose.bundled-db.yml'));
    assert.equal(read(copy), read(inc.BUNDLED_DB_PATH));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
