'use strict';
/**
 * Owner decisions 2026-12-19, compose split 3.3 / 3.4 and audit X14: docker-compose.external-db.yml is a STANDALONE copy of
 * docker-compose.production.yml without the bundled database (compose-external-db.cjs). Every refusal has a case here.
 * The parser and render cases need the root devDependency `yaml` and `docker compose` (ci-security's deployment-config job
 * has both); without them they FAIL, never skip.
 *   node --test packages/rab-docker/scripts/compose-external-db.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ext = require('./compose-external-db.cjs');

const read = (f) => fs.readFileSync(f, 'utf8');
const EXT = read(ext.EXTERNAL_DB_PATH);
const PROD = read(ext.PRODUCTION_PATH);
const loadYaml = () => require('yaml');
const refused = (problems, re) => assert.ok(problems.some((p) => re.test(p)), `expected a problem matching ${re}; got ${JSON.stringify(problems)}`);
/** Replaces exactly one literal occurrence (never String.replace with `$` patterns). */
const swap = (text, from, to) => {
  const i = text.indexOf(from);
  assert.ok(i >= 0 && text.indexOf(from, i + 1) < 0, `exactly one ${JSON.stringify(from)}`);
  return text.slice(0, i) + to + text.slice(i + from.length);
};

/** Inserts `lines` as the first entries of rab-worker's environment (after its shared-list merge). */
const inWorkerEnv = (text, lines) => {
  const merge = '      <<: [*required-env, *optional-env]\n';
  const at = text.indexOf(merge, text.indexOf('\n  rab-worker:\n'));
  assert.ok(text.indexOf('\n  rab-worker:\n') > 0 && at > 0, 'rab-worker environment merge line');
  return text.slice(0, at + merge.length) + lines + text.slice(at + merge.length);
};

/** Renders a compose text standalone in an empty project directory (no bundled-db copy beside it), names only. */
function renderStandalone(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-external-db-'));
  try {
    const file = path.join(dir, 'docker-compose.external-db.yml');
    fs.writeFileSync(file, text);
    const out = execFileSync('docker', ['compose', '--project-directory', dir, '-f', file, 'config', '--no-interpolate', '--no-env-resolution', '--format', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
    return JSON.parse(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Renders with interpolation and the minimum own-database values (dummy, non-secret placeholders). */
function renderInterpolated(text, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-external-db-'));
  try {
    const file = path.join(dir, 'docker-compose.external-db.yml');
    fs.writeFileSync(file, text);
    const required = [...new Set([...text.matchAll(/\$\{([A-Z0-9_]+):\?/g)].map((m) => m[1]))];
    const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CREWFLOW_|PG_|COMPOSE_|NOTIFICATION_|AI_ENABLED$)/.test(k)));
    const env = { ...base, ...Object.fromEntries(required.map((k) => [k, 'placeholder'])), ...extraEnv };
    const out = execFileSync('docker', ['compose', '--project-directory', dir, '-f', file, 'config', '--no-env-resolution', '--format', 'json'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
    return JSON.parse(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the committed external-db file passes every text, parser and render rule, and works on its own', () => {
  assert.deepEqual(ext.committedExternalTextProblems(), []);
  assert.deepEqual(ext.externalTextProblems(EXT), []);
  assert.deepEqual(ext.externalTextParityProblems(EXT, PROD), []);
  assert.deepEqual(ext.externalParseParityProblems(loadYaml(), EXT, PROD), []);
  // X14: it renders by itself in an empty project directory (no include, no bundled-db copy), with exactly five services.
  const model = renderInterpolated(EXT);
  assert.deepEqual(ext.externalModelProblems(model), []);
  assert.deepEqual(Object.keys(model.services).sort(), [...ext.EXTERNAL_SERVICES]);
  // #430: the Redis service is production's, unchanged.
  const prodDoc = require('./compose-include.cjs').parseCompose(loadYaml(), PROD);
  const extDoc = require('./compose-include.cjs').parseCompose(loadYaml(), EXT);
  assert.deepEqual(extDoc.services['rab-redis'], prodDoc.services['rab-redis']);
});

test('the committed file is exactly production.yml transformed (regenerating it changes no content line)', () => {
  assert.deepEqual(ext.contentLines(EXT), ext.contentLines(ext.transformProductionText(PROD)));
  // The transformation removed what 3.4 lists, and only that.
  const t = ext.transformProductionText(PROD);
  for (const gone of ['include:', '  - docker-compose.bundled-db.yml', '    networks: [default, crewflow-db]', '      - crewflow-db-ca:/run/crewflow/db-ca:ro', '  crewflow-db-ca:', '  crewflow-db:']) {
    assert.ok(PROD.split('\n').includes(gone), `production has ${gone}`);
    assert.ok(!t.split('\n').includes(gone), `the external file has no ${gone}`);
  }
});

test('DENIAL 3.3: an include, a db service, or any bundled-db volume / network / mount in the external file is refused', () => {
  refused(ext.externalTextProblems(`include:\n  - docker-compose.bundled-db.yml\n${EXT}`), /has an include: \(standalone/);
  refused(ext.externalTextProblems(swap(EXT, '\nservices:\n', '\nservices:\n  db:\n    image: postgres\n')), /has a db service/);
  for (const name of ['crewflow-db-data', 'crewflow-db-ca', 'crewflow-db']) {
    refused(ext.externalTextProblems(`${EXT}\n# trailing\nx-extra:\n  ${name}: {}\n`), new RegExp(`names ${name} \\(3\\.4`));
  }
  refused(ext.externalTextProblems(swap(EXT, '    entrypoint: ["./worker-start.sh"]\n', '    entrypoint: ["./worker-start.sh"]\n    networks: [default, crewflow-db]\n')), /names crewflow-db \(3\.4/);
  // A comment naming them is fine (comments never change what runs).
  assert.deepEqual(ext.externalTextProblems(`${EXT}\n# crewflow-db-ca and crewflow-db-data are not here\n`), []);
});

test('DENIAL 3.2 / 3.3 (H250): CREWFLOW_BUNDLED_DB must be pinned to \'0\' exactly once on db-setup, nowhere else; db-harden is retired', () => {
  const pinned = "      CREWFLOW_BUNDLED_DB: '0'\n";
  const at = EXT.indexOf(pinned);
  assert.ok(at >= 0 && EXT.indexOf(pinned, at + 1) < 0, 'exactly one pin (db-setup)');
  assert.deepEqual([...ext.ADMIN_SERVICES], ['db-setup']);
  const first = (text, to) => text.slice(0, at) + to + text.slice(at + pinned.length);
  assert.deepEqual(ext.externalTextProblems(EXT), []);
  for (const value of ["${CREWFLOW_BUNDLED_DB:-1}", "'1'", '1', '0', '${CREWFLOW_BUNDLED_DB:-0}', '"0"']) {
    refused(ext.externalTextProblems(first(EXT, `      CREWFLOW_BUNDLED_DB: ${value}\n`)), /db-setup must set CREWFLOW_BUNDLED_DB: '0' exactly once/);
  }
  refused(ext.externalTextProblems(first(EXT, '')), /db-setup must set CREWFLOW_BUNDLED_DB: '0' exactly once/);
  refused(ext.externalTextProblems(first(EXT, pinned + pinned)), /db-setup must set CREWFLOW_BUNDLED_DB: '0' exactly once/);
  refused(ext.externalTextProblems(inWorkerEnv(EXT, pinned)), /sets CREWFLOW_BUNDLED_DB outside db-setup \(rab-worker\)/);
  // H250: a revived db-harden (the former second pin holder) is refused, and its pin is "outside db-setup".
  const harden = EXT.replace('\n  rab-api:\n', `\n  db-harden:\n    image: x\n    environment:\n${pinned}\n  rab-api:\n`);
  assert.notEqual(harden, EXT, 'the fixture edit applied');
  refused(ext.externalTextProblems(harden), /has a db-harden service \(H250: merged into the one db-setup job\)/);
  refused(ext.externalTextProblems(harden), /sets CREWFLOW_BUNDLED_DB outside db-setup \(db-harden\)/);
});

test('DENIAL (H250): db-setup commits the REQUIRED admin URL exactly once (no bundled-superuser default, no second copy)', () => {
  assert.equal((EXT.match(new RegExp(`^${ext.EXT_ADMIN_URL_LINE.replace(/[.?*+^$()[\]{}|\\]/g, '\\$&')}$`, 'gm')) ?? []).length, 1);
  assert.match(ext.EXT_ADMIN_URL_VALUE, /^\$\{PG_DATABASE_URL:\?[^}]+\}$/);
  assert.equal((PROD.match(new RegExp(`^${ext.PROD_ADMIN_URL_LINE.replace(/[.?*+^$()[\]{}|\\]/g, '\\$&')}$`, 'gm')) ?? []).length, 1, 'production keeps the bundled default');
  refused(ext.externalTextProblems(swap(EXT, ext.EXT_ADMIN_URL_LINE, ext.PROD_ADMIN_URL_LINE)), /db-setup must commit its admin URL exactly once/);
  refused(ext.externalTextProblems(swap(EXT, ext.EXT_ADMIN_URL_LINE, '      PG_DATABASE_URL: ${PG_DATABASE_URL:-}')), /db-setup must commit its admin URL exactly once/);
  refused(ext.externalTextProblems(inWorkerEnv(EXT, `${ext.EXT_ADMIN_URL_LINE}\n`)), /db-setup must commit its admin URL exactly once/);
  // The transform turns production's line into the external one.
  assert.ok(ext.transformProductionText(PROD).split('\n').includes(ext.EXT_ADMIN_URL_LINE));
});

test('DENIAL 3.4: the bundled superuser URL and its password never appear in the external file', () => {
  // Added after the first pin (db-setup), with the bundled db's host and password, as production has it.
  const pin = "      CREWFLOW_BUNDLED_DB: '0'\n";
  const pinAt = EXT.indexOf(pin) + pin.length;
  const withAdmin = `${EXT.slice(0, pinAt)}      CREWFLOW_BUNDLED_DB_ADMIN_URL: postgresql://postgres:\${PG_DATABASE_PASSWORD:-}@db:5432/crewflow\n${EXT.slice(pinAt)}`;
  refused(ext.externalTextProblems(withAdmin), /sets CREWFLOW_BUNDLED_DB_ADMIN_URL/);
  refused(ext.externalTextProblems(withAdmin), /interpolates PG_DATABASE_PASSWORD/);
  refused(ext.externalTextProblems(`${EXT}x-pw: \${PG_DATABASE_PASSWORD:-}\n`), /interpolates PG_DATABASE_PASSWORD/);
});

test('DENIAL unread-count cache (owner 1 Jan 2027, replacing R6): on by default in the external file, never off or pinned', () => {
  refused(ext.externalTextProblems(swap(EXT, ext.R6_LINE, '  NOTIFICATION_UNREAD_CACHE_ENABLED: ${NOTIFICATION_UNREAD_CACHE_ENABLED:-false}')), /NOTIFICATION_UNREAD_CACHE_ENABLED on by default/);
  // A literal value would take away the environment's emergency off.
  refused(ext.externalTextProblems(swap(EXT, ext.R6_LINE, "  NOTIFICATION_UNREAD_CACHE_ENABLED: 'true'")), /NOTIFICATION_UNREAD_CACHE_ENABLED on by default/);
  refused(ext.externalTextProblems(swap(EXT, `${ext.R6_LINE}\n`, '')), /R6/);
});

test('DENIAL parity: any content difference from production.yml (other than the 3.4 removals) is refused, by text and by parser', () => {
  const YAML = loadYaml();
  // A changed value, an added key, a removed line, and a change inside a block scalar.
  const mutations = [
    swap(EXT, '    stop_grace_period: 45s\n', '    stop_grace_period: 46s\n'),
    inWorkerEnv(EXT, '      EXTRA: x\n'),
    swap(EXT, '    stop_grace_period: 45s\n', ''),
  ];
  for (const m of mutations) {
    refused(ext.externalTextParityProblems(m, PROD), /is not docker-compose\.production\.yml's/);
    refused(ext.externalParseParityProblems(YAML, m, PROD), /the parsed file is not docker-compose\.production\.yml's minus the bundled db/);
  }
  // Production changes and the external file is not regenerated: refused.
  const prod2 = inWorkerEnv(PROD, '      NEW_PROD_KEY: x\n');
  refused(ext.externalTextParityProblems(EXT, prod2), /Regenerate it from production\.yml/);
  refused(ext.externalParseParityProblems(YAML, EXT, prod2), /differs in services; services rab-worker/);
  // Only comments differ: accepted (the file has its own header).
  assert.deepEqual(ext.externalTextParityProblems(`# another header\n${EXT}`, PROD), []);
  assert.deepEqual(ext.externalParseParityProblems(YAML, `# another header\n${EXT}`, PROD), []);
  // Unparseable: a failure.
  refused(ext.externalParseParityProblems(YAML, 'a: [\n', PROD), /does not parse/);
});

test('DENIAL (rendered model): a db, another network, a bundled-db volume or mount, switch 1, the admin URL, R6 on', () => {
  const base = renderStandalone(EXT);
  // The no-interpolate render keeps the expressions; the R6 / switch checks run on the interpolated render above.
  const clone = () => JSON.parse(JSON.stringify(renderInterpolated(EXT)));
  assert.ok(base.services['db-setup']);
  let m = clone();
  m.services.db = { image: 'postgres' };
  refused(ext.externalModelProblems(m), /renders services \[db, db-setup, rab-api, rab-redis, rab-worker\] \(exactly db-setup, rab-api, rab-redis, rab-worker\)/);
  m = clone();
  m.services['db-harden'] = { image: 'x', environment: { CREWFLOW_BUNDLED_DB: '0' } };
  refused(ext.externalModelProblems(m), /renders services \[db-harden, db-setup, rab-api, rab-redis, rab-worker\]/);
  m = clone();
  m.networks = { ...(m.networks ?? {}), 'crewflow-db': { internal: true } };
  refused(ext.externalModelProblems(m), /renders networks crewflow-db/);
  m = clone();
  m.services['rab-api'].networks = { default: null, 'crewflow-db': null };
  refused(ext.externalModelProblems(m), /rab-api is on a network other than default/);
  m = clone();
  m.volumes = { ...(m.volumes ?? {}), 'crewflow-db-ca': { name: 'rab-production_crewflow-db-ca' } };
  refused(ext.externalModelProblems(m), /renders the bundled-db volumes crewflow-db-ca/);
  for (const svc of ['db-setup', 'rab-api', 'rab-worker']) {
    m = clone();
    m.services[svc].volumes = [...(m.services[svc].volumes ?? []), { type: 'volume', source: 'crewflow-db-ca', target: '/run/crewflow/db-ca', read_only: true }];
    refused(ext.externalModelProblems(m), new RegExp(`${svc} mounts a bundled-db volume`));
    m = clone();
    m.services[svc].volumes = [...(m.services[svc].volumes ?? []), { type: 'bind', source: '/srv/ca', target: '/run/crewflow/db-ca' }];
    refused(ext.externalModelProblems(m), new RegExp(`${svc} mounts a bundled-db volume`));
  }
  for (const svc of ['db-setup']) {
    m = clone();
    m.services[svc].environment.CREWFLOW_BUNDLED_DB = '1';
    refused(ext.externalModelProblems(m), new RegExp(`${svc} renders CREWFLOW_BUNDLED_DB other than 0`));
    m = clone();
    delete m.services[svc].environment.CREWFLOW_BUNDLED_DB;
    refused(ext.externalModelProblems(m), new RegExp(`${svc} renders CREWFLOW_BUNDLED_DB other than 0`));
    m = clone();
    m.services[svc].environment.CREWFLOW_BUNDLED_DB_ADMIN_URL = 'x';
    refused(ext.externalModelProblems(m), new RegExp(`${svc} has CREWFLOW_BUNDLED_DB_ADMIN_URL`));
  }
  for (const svc of ['rab-api', 'rab-worker']) {
    m = clone();
    m.services[svc].environment.NOTIFICATION_UNREAD_CACHE_ENABLED = 'false';
    refused(ext.externalModelProblems(m), new RegExp(`${svc} renders NOTIFICATION_UNREAD_CACHE_ENABLED other than true`));
  }
  m = clone();
  delete m.services['rab-redis'];
  refused(ext.externalModelProblems(m), /renders services \[db-setup, rab-api, rab-worker\]/);
  // The operator cannot switch the bundled db back on from the environment: the pin is a literal.
  const on = renderInterpolated(EXT, { CREWFLOW_BUNDLED_DB: '1' });
  assert.equal(on.services['db-setup'].environment.CREWFLOW_BUNDLED_DB, '0');
  assert.ok(!on.services['db-harden'], 'db-harden is retired (H250)');
});

test('committedExternalTextProblems fails when a file is missing', () => {
  refused(ext.committedExternalTextProblems((f) => { if (f === ext.EXTERNAL_DB_PATH) throw new Error('ENOENT'); return read(f); }), /docker-compose\.external-db\.yml: missing/);
  refused(ext.committedExternalTextProblems((f) => { if (f === ext.PRODUCTION_PATH) throw new Error('ENOENT'); return read(f); }), /docker-compose\.production\.yml: missing/);
});
