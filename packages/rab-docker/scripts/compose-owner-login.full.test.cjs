'use strict';
/**
 * FULL-mode tests for compose-owner-login.cjs: the owner-login contract of docker-compose.image.yml (its bundled `db`, an
 * external admin PG_DATABASE_URL, the staging and the DigitalOcean overrides). H250 (owner decision 2027-01-02, the Twenty
 * Helm way): ONE db-setup job receives the admin URL + APP_SECRET, waits, creates crewflow_owner, migrates, removes
 * CREATEROLE and writes a credential-free hand-over; rab-api / rab-worker wait for it, pin both URLs to "" and never migrate.
 *
 *   node --test packages/rab-docker/scripts/compose-owner-login.full.test.cjs
 *
 * Renders every combination once with `docker compose` (reported as skipped without it; CI requires it); every negative
 * case mutates a COPY of a rendered model, so each one proves the gate refuses one specific weakening.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const gate = require('./compose-owner-login.cjs');
const { COMBOS, checkModel, renderModels } = gate;
const { waitWrapperScript } = require('./db-setup-wait.cjs');

const assertRefused = (problems, pattern) => {
  assert.ok(problems.some((p) => pattern.test(p)), `expected a problem matching ${pattern}; got: ${problems.join(' | ') || '(none)'}`);
};
let composeAvailable = true;
try {
  execFileSync('docker', ['compose', 'version'], { stdio: 'ignore' });
} catch {
  composeAvailable = false;
}
const skip = composeAvailable ? false : 'docker compose is not available';
let models;
const combo = (name) => COMBOS.find((c) => c.name === name);
const fresh = (name) => {
  models ??= renderModels();
  return structuredClone(models[name]);
};
const problemsAfter = (name, mutate) => {
  const m = fresh(name);
  mutate(m.services, m);
  return checkModel(m, combo(name));
};
const DEF = 'default';
// DB-SETUP (D3): the bundled db is part of the default combination (docker-compose.local-db.yml is retired).
const REL = 'default';
const EXT = 'external';
const APP = ['rab-api', 'rab-worker'];

test('every committed combination passes every check', { skip }, () => {
  for (const c of COMBOS) assert.deepEqual(checkModel(fresh(c.name), c), [], c.name);
});

const SETUP = gate.DB_SETUP_SERVICE;
const HARDEN = gate.DB_HARDEN_SERVICE;
const NO_DB = ['external-no-db', 'digitalocean'];
// H250 (owner decision 2027-01-02, the Twenty Helm way): db-setup alone receives the admin URL (compose.env's
// PG_DATABASE_URL, or the bundled db's superuser URL by default); rab-api / rab-worker pin PG_DATABASE_URL and PG_ADMIN_URL
// to "" and build their own crewflow_owner URL from db-setup's credential-free hand-over + APP_SECRET.
const adminUrlOf = (c) => gate.expectedAdminUrl(combo(c));
const pinned = (svc) => { svc.environment.PG_DATABASE_URL = ''; svc.environment.PG_ADMIN_URL = ''; };

test('H250: rab-api / rab-worker render PG_DATABASE_URL and PG_ADMIN_URL as "" in every combination; db-setup alone carries the admin URL', { skip }, () => {
  for (const c of COMBOS) {
    const m = fresh(c.name);
    for (const svc of APP) {
      assert.equal(m.services[svc].environment.PG_DATABASE_URL, '', `${c.name} ${svc} PG_DATABASE_URL`);
      assert.equal(m.services[svc].environment.PG_ADMIN_URL, '', `${c.name} ${svc} PG_ADMIN_URL`);
      const text = JSON.stringify(m.services[svc]);
      assert.ok(!/postgres(ql)?:\/\//i.test(text), `${c.name} ${svc}: a postgres URL reached it`);
      for (const secret of gate.DB_CREDENTIAL_SENTINELS) assert.ok(!text.includes(secret), `${c.name} ${svc}: a database credential reached it`);
    }
    assert.equal(m.services[SETUP].environment.PG_DATABASE_URL, adminUrlOf(c.name), `${c.name} db-setup`);
    for (const key of ['PG_ADMIN_URL', 'PG_ADMIN_DIRECT_URL', 'CREWFLOW_BUNDLED_DB_ADMIN_URL', 'PG_DATABASE_APP_PASSWORD', 'PG_DATABASE_HOST', 'PG_DATABASE_PORT', 'PG_DATABASE_NAME']) {
      assert.ok(!(key in m.services[SETUP].environment), `${c.name}: db-setup has the retired ${key}`);
    }
  }
  assert.equal(adminUrlOf(DEF), gate.BUNDLED_URL);
  assert.equal(adminUrlOf(EXT), gate.SENTINEL_ADMIN_URL);
  assert.equal(adminUrlOf('digitalocean'), gate.SENTINEL_ADMIN_URL);
});

test('DENIAL H250: rab-api / rab-worker with any PG_DATABASE_URL / PG_ADMIN_URL value, no pin, or a retired database input are refused', { skip }, () => {
  for (const c of [REL, EXT, 'staging', ...NO_DB]) {
    for (const svc of APP) {
      for (const key of ['PG_DATABASE_URL', 'PG_ADMIN_URL']) {
        // The admin URL, the bundled superuser URL, a crewflow_owner URL (it builds its own), garbage, a blank.
        for (const url of [gate.SENTINEL_ADMIN_URL, gate.BUNDLED_URL, gate.SENTINEL_URL, 'x', ' ']) {
          assertRefused(problemsAfter(c, (s) => { s[svc].environment[key] = url; }), new RegExp(`${svc}: has ${key} with a value`));
        }
        assertRefused(problemsAfter(c, (s) => { delete s[svc].environment[key]; }), new RegExp(`${svc}: ${key} is not pinned to ""`));
      }
      assertRefused(problemsAfter(c, (s) => { s[svc].environment.PG_ADMIN_DIRECT_URL = gate.SENTINEL_ADMIN_URL; }), new RegExp(`${svc}: has PG_ADMIN_DIRECT_URL with a value`));
      for (const key of ['PG_DATABASE_APP_PASSWORD', 'PG_DATABASE_PASSWORD', 'PG_DATABASE_HOST', 'CREWFLOW_BUNDLED_DB', 'CREWFLOW_BUNDLED_DB_ADMIN_URL', 'PG_DATABASE_ADMIN_URL']) {
        assertRefused(problemsAfter(c, (s) => { s[svc].environment[key] = 'x'; }), new RegExp(`${svc}: (has|environment has) ${key}`));
      }
    }
    // Any other service with PG_DATABASE_URL.
    assertRefused(problemsAfter(c, (s) => { s['rab-redis'].environment = { PG_DATABASE_URL: adminUrlOf(c) }; }), /rab-redis: has PG_DATABASE_URL \(db-setup only/);
  }
});

test('DENIAL H250: a database credential or a postgres:// value anywhere in rab-api / rab-worker (environment, health check, command, labels) is refused', { skip }, () => {
  for (const c of [REL, EXT, 'staging', 'digitalocean']) {
    for (const svc of APP) {
      for (const secret of gate.DB_CREDENTIAL_SENTINELS) {
        assertRefused(problemsAfter(c, (s) => { s[svc].healthcheck.test = ['CMD', 'env', `X=${secret}`, 'true']; }), new RegExp(`${svc}: carries a database credential`));
        assertRefused(problemsAfter(c, (s) => { s[svc].labels = { note: secret }; }), new RegExp(`${svc}: carries a database credential`));
        assertRefused(problemsAfter(c, (s) => { s[svc].command = ['node', secret]; }), new RegExp(`${svc}: carries a database credential`));
      }
      assertRefused(problemsAfter(c, (s) => { s[svc].healthcheck.test = ['CMD', 'psql', 'postgresql://h/db']; }), new RegExp(`${svc}: holds a postgres:// value`));
      // A URL under ANOTHER key is a second database identity.
      for (const url of [gate.SENTINEL_URL, gate.SENTINEL_ADMIN_URL]) {
        assertRefused(problemsAfter(c, (s) => { s[svc].environment.OTHER = url; }), new RegExp(`${svc}: environment OTHER holds a PostgreSQL URL`));
      }
    }
  }
});

test('H250: the admin URL reaches db-setup alone, as compose.env\'s PG_DATABASE_URL or the bundled superuser URL', { skip }, () => {
  const env = (c) => fresh(c).services[SETUP].environment;
  for (const c of [REL, 'staging']) {
    assert.equal(env(c).PG_DATABASE_URL, gate.BUNDLED_URL, c);
    assert.equal(env(c).CREWFLOW_BUNDLED_DB, '1', c);
  }
  for (const c of [EXT, ...NO_DB]) assert.equal(env(c).PG_DATABASE_URL, gate.SENTINEL_ADMIN_URL, c);
  for (const c of NO_DB) assert.equal(env(c).CREWFLOW_BUNDLED_DB, '0', c);
  // The bundled default with TLS below verify-full, another host, or a crewflow_owner login: each refused.
  for (const url of [gate.BUNDLED_URL.replace('verify-full', 'disable'), gate.BUNDLED_URL.replace('@db:', '@db.evil.example:'), gate.BUNDLED_URL.replace('postgres:', 'crewflow_owner:')]) {
    assertRefused(problemsAfter(REL, (s) => { s[SETUP].environment.PG_DATABASE_URL = url; }), /db-setup: PG_DATABASE_URL is not the committed value/);
  }
  assertRefused(problemsAfter(EXT, (s) => { s[SETUP].environment.PG_DATABASE_URL = gate.SENTINEL_URL; }), /db-setup: PG_DATABASE_URL logs in as crewflow_owner/);
  assertRefused(problemsAfter(EXT, (s) => { s[SETUP].environment.PG_DATABASE_URL = gate.BUNDLED_URL; }), /db-setup: PG_DATABASE_URL is not the committed value/);
  for (const key of gate.DB_SETUP_DB_KEYS) assertRefused(problemsAfter(REL, (s) => { delete s[SETUP].environment[key]; }), new RegExp(`db-setup: ${key} is missing`));
  // The retired second URL inputs, on db-setup too.
  for (const key of ['PG_ADMIN_URL', 'PG_ADMIN_DIRECT_URL', 'CREWFLOW_BUNDLED_DB_ADMIN_URL', 'PG_DATABASE_ADMIN_URL', 'PG_DATABASE_APP_PASSWORD', 'PG_DATABASE_HOST', 'PG_DATABASE_PORT', 'PG_DATABASE_NAME']) {
    assertRefused(problemsAfter(EXT, (s) => { s[SETUP].environment[key] = ''; }), new RegExp(`db-setup: (has|environment has) ${key} \\((retired|renamed, then retired)`));
  }
  // Another service with a database URL, or the admin / crewflow_owner password under another key: refused.
  assertRefused(problemsAfter(REL, (s) => { s['rab-redis'].environment = { PG_DATABASE_URL: gate.BUNDLED_URL }; }), /rab-redis: has PG_DATABASE_URL/);
  assertRefused(problemsAfter(EXT, (s) => { s[SETUP].environment.OTHER = gate.SENTINEL_ADMIN_PW; }), /db-setup: received the database admin credential \(OTHER\)/);
  assertRefused(problemsAfter(EXT, (s) => { s[SETUP].environment.OTHER = gate.SENTINEL_OWNER_PW; }), /db-setup: received a crewflow_owner password \(OTHER/);
  assertRefused(problemsAfter(REL, (s) => { s[SETUP].environment.OTHER = gate.SENTINEL_DB_PW; }), /db-setup: OTHER carries the bundled db's password/);
  // The admin password reaches nothing but db-setup's PG_DATABASE_URL (and, bundled, db's POSTGRES_PASSWORD).
  for (const c of COMBOS) {
    const m = fresh(c.name);
    for (const [name, svc] of Object.entries(m.services)) {
      for (const [key, value] of Object.entries(svc.environment ?? {})) {
        const v = String(value);
        if (gate.ADMIN_PASSWORD_SENTINELS.some((x) => v.includes(x))) assert.ok((name === SETUP && key === 'PG_DATABASE_URL') || (name === 'db' && key === 'POSTGRES_PASSWORD'), `${c.name}: ${name} ${key}`);
        assert.ok(!v.includes(gate.SENTINEL_OWNER_PW), `${c.name}: ${name} ${key} carries a crewflow_owner password`);
      }
    }
  }
});

test('H250: APP_SECRET reaches exactly db-setup, rab-api and rab-worker, the same compose.env value on all three; runtime.env\'s never wins', { skip }, () => {
  for (const c of COMBOS) {
    const m = fresh(c.name);
    for (const svc of [SETUP, ...APP]) assert.equal(m.services[svc].environment.APP_SECRET, gate.SENTINEL_APP_SECRET, `${c.name} ${svc}`);
    assert.ok(!JSON.stringify(m).includes(gate.SENTINEL_STALE_APP_SECRET), `${c.name}: runtime.env's stale APP_SECRET won`);
    for (const name of ['db', 'rab-redis']) assert.ok(!JSON.stringify(m.services[name]).includes(gate.SENTINEL_APP_SECRET), `${c.name}: ${name} has APP_SECRET`);
  }
  for (const c of [REL, EXT, 'staging', 'digitalocean']) {
    assertRefused(problemsAfter(c, (s) => { delete s[SETUP].environment.APP_SECRET; }), /db-setup: APP_SECRET is missing/);
    assertRefused(problemsAfter(c, (s) => { s[SETUP].environment.APP_SECRET = 'x'.repeat(64); }), /db-setup: APP_SECRET is not compose.env's value/);
    for (const svc of APP) {
      const problems = problemsAfter(c, (s) => { s[svc].environment.APP_SECRET = 'y'.repeat(64); });
      assertRefused(problems, new RegExp(`${svc}: APP_SECRET differs from db-setup's`));
      assertRefused(problems, new RegExp(`${svc}: APP_SECRET is not compose.env's value`));
    }
    for (const svc of [SETUP, ...APP]) assertRefused(problemsAfter(c, (s) => { s[svc].environment.APP_SECRET = gate.SENTINEL_STALE_APP_SECRET; }), new RegExp(`${svc}: received runtime.env's APP_SECRET`));
    assertRefused(problemsAfter(c, (s) => { s['rab-redis'].environment = { X: gate.SENTINEL_APP_SECRET }; }), /rab-redis: received APP_SECRET/);
    // db-setup never reads runtime.env and never receives a runtime secret.
    assertRefused(problemsAfter(c, (s) => { s[SETUP].env_file = [...(s[SETUP].env_file ?? []), { path: '/srv/secrets/runtime.env', required: true }]; }), /db-setup: reads runtime.env/);
    assertRefused(problemsAfter(c, (s) => { s[SETUP].environment.OTHER = gate.SENTINEL_REDIS_PW; }), /db-setup: received a runtime secret/);
    // A variable that would carry the crewflow_owner password: refused on every service (it is derived, never an input).
    for (const svc of [SETUP, ...APP]) assertRefused(problemsAfter(c, (s) => { s[svc].environment.CREWFLOW_OWNER_PASSWORD = 'x'; }), new RegExp(`${svc}: environment has CREWFLOW_OWNER_PASSWORD`));
    // compose.env is the interpolation file only, never an env_file (it holds the admin URL).
    for (const svc of [SETUP, ...APP, 'rab-redis']) {
      for (const f of ['/srv/crewflow/compose.env', 'compose.env', 'C:\\crewflow\\compose.staging.env']) {
        assertRefused(problemsAfter(c, (s) => { s[svc].env_file = [...(s[svc].env_file ?? []), { path: f, required: true }]; }), new RegExp(`${svc}: reads a compose.env as an env_file`));
      }
    }
  }
});

test('DENIAL H250: db-setup keeps exactly its one-shot shape (its own bounded wait, no wrapper, no depends_on; rab-api and rab-worker wait for it)', { skip }, () => {
  const wrapper = ['/bin/sh', '-c', waitWrapperScript().split('$').join('$$'), 'db-setup'];
  for (const c of [REL, EXT, 'staging', ...NO_DB]) {
    assert.deepEqual(fresh(c).services[SETUP].entrypoint, ['./db-setup.sh'], c);
    assert.equal(fresh(c).services[SETUP].depends_on, undefined, c);
    assert.equal(fresh(c).services[SETUP].environment.CREWFLOW_DB_WAIT_SECONDS, '170', c);
    for (const svc of APP) assert.equal(fresh(c).services[svc].depends_on[SETUP].condition, 'service_completed_successfully', `${c} ${svc}`);
    const cases = [
      [(s) => { delete s[SETUP]; }, /services are .*expected/],
      [(s) => { s[SETUP].restart = 'unless-stopped'; }, /db-setup: restart is "unless-stopped", expected "no"/],
      [(s) => { s[SETUP].profiles = ['setup']; }, /db-setup: has profiles/],
      [(s) => { s[SETUP].ports = [{ target: 5432, published: '5432', host_ip: '127.0.0.1' }]; }, /db-setup: publishes a port/],
      [(s) => { s[SETUP].entrypoint = ['./api-prestart.sh']; }, /db-setup: entrypoint is not exactly \["\.\/db-setup\.sh"\]/],
      [(s) => { s[SETUP].entrypoint = ['./db-setup.sh', 'harden']; }, /db-setup: (entrypoint is not exactly|runs \.\/db-setup\.sh harden)/],
      // H250: the pre-H250 wait-for-db wrapper is retired (db-setup.sh waits itself).
      [(s) => { s[SETUP].entrypoint = wrapper; }, /db-setup: starts through the retired wait-for-db wrapper/],
      [(s) => { delete s[SETUP].environment.CREWFLOW_DB_WAIT_SECONDS; }, /db-setup: CREWFLOW_DB_WAIT_SECONDS is missing/],
      [(s) => { s[SETUP].environment.CREWFLOW_DB_WAIT_SECONDS = '0'; }, /db-setup: CREWFLOW_DB_WAIT_SECONDS is not the committed/],
      [(s) => { s[SETUP].command = ['sh']; }, /db-setup: has a command/],
      [(s) => { s[SETUP].init = true; }, /db-setup: init: true/],
      [(s) => { s[SETUP].image = s[SETUP].image.replace(/sha256:0/, 'sha256:1'); }, /db-setup: image differs from rab-api/],
      [(s) => { s[SETUP].user = '0:0'; }, /db-setup: user "0:0" is root/],
      [(s) => { delete s[SETUP].read_only; }, /db-setup: read_only root filesystem is not set/],
      [(s) => { s[SETUP].cap_drop = []; }, /db-setup: cap_drop ALL is missing/],
      [(s) => { s[SETUP].security_opt = []; }, /db-setup: security_opt no-new-privileges:true is missing/],
      [(s) => { delete s[SETUP].pids_limit; }, /db-setup: pids_limit is missing/],
      [(s) => { delete s[SETUP].mem_limit; }, /db-setup: mem_limit is missing/],
      // No depends_on: with CREWFLOW_BUNDLED_DB=0 there is no db container (a 0-replica dependency skips the dependant).
      [(s) => { s[SETUP].depends_on = { db: { condition: 'service_healthy', required: true } }; }, /db-setup: has depends_on \(db\)/],
      [(s) => { s[SETUP].depends_on = { db: { condition: 'service_started', required: true } }; }, /db-setup: has depends_on \(db\)/],
      [(s) => { s[SETUP].depends_on = { 'rab-redis': { condition: 'service_healthy', required: true } }; }, /db-setup: has depends_on \(rab-redis\)/],
      ...APP.flatMap((svc) => [
        [(s) => { delete s[svc].depends_on[SETUP]; }, new RegExp(`${svc}: does not wait for db-setup`)],
        [(s) => { s[svc].depends_on[SETUP].condition = 'service_started'; }, new RegExp(`${svc}: does not wait for db-setup`)],
        [(s) => { s[svc].depends_on[SETUP].condition = 'service_healthy'; }, new RegExp(`${svc}: does not wait for db-setup`)],
        [(s) => { s[svc].depends_on.db = { condition: 'service_healthy', required: true }; }, new RegExp(`${svc}: depends on db`)],
      ]),
      [(s) => { s[SETUP].volumes = s[SETUP].volumes.filter((v) => v.source !== 'crewflow-db-ca'); }, /db-setup: does not mount the bundled db's CA read-only/],
      [(s) => { s[SETUP].environment.CREWFLOW_MIGRATION_APPROVAL_MODE = 'maybe'; }, /db-setup: CREWFLOW_MIGRATION_APPROVAL_MODE must render as none or token/],
      [(s) => { s[SETUP].environment.NODE_ENV = 'development'; }, /db-setup: NODE_ENV is not production/],
      [(s) => { s[SETUP].environment.RAB_RUNTIME_ENV = 'staging'; }, /db-setup: RAB_RUNTIME_ENV is not production/],
      [(s) => { s[SETUP].deploy = { replicas: 2 }; }, /db-setup: 2 replicas/],
      [(s) => { s[SETUP].networks = { default: null }; }, /db-setup: is not on the crewflow-db network/],
    ];
    for (const [mutate, pattern] of cases) assertRefused(problemsAfter(c, mutate), pattern);
  }
});

// H250: db-harden is merged into db-setup (which removes CREATEROLE itself); the service, its entrypoint, its timeout and any
// dependency on it are refused wherever they reappear.
test('H250: db-harden is retired: no combination renders it; the service, a harden entrypoint, its timeout, or a dependency on it are refused', { skip }, () => {
  for (const c of COMBOS) {
    const m = fresh(c.name);
    assert.ok(!(HARDEN in m.services), `${c.name}: db-harden rendered`);
    assert.ok(!JSON.stringify(m).includes(gate.HARDEN_TIMEOUT_KEY), `${c.name}: ${gate.HARDEN_TIMEOUT_KEY} rendered`);
  }
  for (const c of [REL, EXT, 'staging', 'digitalocean']) {
    const revived = (s) => { s[HARDEN] = structuredClone(s[SETUP]); s[HARDEN].entrypoint = [...gate.HARDEN_ENTRYPOINT]; s[HARDEN].environment[gate.HARDEN_TIMEOUT_KEY] = '1200'; };
    const problems = problemsAfter(c, revived);
    assertRefused(problems, /services are .*expected/);
    assertRefused(problems, /db-harden: present \(retired \(H250/);
    assertRefused(problems, /db-harden: runs \.\/db-setup\.sh harden/);
    assertRefused(problemsAfter(c, (s) => { revived(s); s['rab-api'].depends_on[HARDEN] = { condition: 'service_completed_successfully', required: true }; }), /rab-api: depends on db-harden/);
    assertRefused(problemsAfter(c, (s) => { revived(s); s['rab-worker'].depends_on[HARDEN] = { condition: 'service_started', required: true }; }), /rab-worker: depends on db-harden/);
    assertRefused(problemsAfter(c, (s) => { s[SETUP].command = ['./db-setup.sh', 'harden']; }), /db-setup: runs \.\/db-setup\.sh harden/);
    for (const svc of [SETUP, ...APP]) assertRefused(problemsAfter(c, (s) => { s[svc].environment[gate.HARDEN_TIMEOUT_KEY] = '1200'; }), new RegExp(`${svc}: (has|environment has) ${gate.HARDEN_TIMEOUT_KEY}`));
  }
  // compose.env's retired timeout reaches no service.
  const custom = renderModels([combo(DEF)], [`${gate.HARDEN_TIMEOUT_KEY}=600`]);
  assert.ok(!JSON.stringify(custom[DEF]).includes(gate.HARDEN_TIMEOUT_KEY));
});

test('DENIAL DB-SETUP: the bundled db password reaches no container except db (POSTGRES_PASSWORD) and db-setup\'s bundled superuser URL', { skip }, () => {
  for (const c of [REL, EXT, 'staging']) {
    assertRefused(problemsAfter(c, (s) => { s['rab-redis'].environment = { X: gate.SENTINEL_DB_PW }; }), /rab-redis: X carries the bundled db's password/);
    for (const svc of APP) {
      assertRefused(problemsAfter(c, (s) => { s[svc].environment.PG_DATABASE_PASSWORD = gate.SENTINEL_DB_PW; }), new RegExp(`${svc}: environment has PG_DATABASE_PASSWORD`));
      assertRefused(problemsAfter(c, (s) => { s[svc].environment.OTHER = gate.SENTINEL_DB_PW; }), new RegExp(`${svc}: OTHER carries the bundled db's password`));
      // Never inside PG_DATABASE_URL either: the app login is always crewflow_owner (the superuser URL is db-setup's alone).
      assertRefused(problemsAfter(c, (s) => { s[svc].environment.PG_DATABASE_URL = gate.BUNDLED_URL; }), new RegExp(`${svc}: PG_DATABASE_URL carries the bundled db's password`));
    }
    assertRefused(problemsAfter(c, (s) => { s.db.environment.OTHER = gate.SENTINEL_DB_PW; }), /db: OTHER carries the bundled db's password/);
    // The crewflow_owner password: only inside the three PG_DATABASE_URL values.
    assertRefused(problemsAfter(c, (s) => { s.db.environment.OTHER = gate.SENTINEL_URL; }), /db: (environment has OTHER|has OTHER|environment OTHER holds a PostgreSQL URL|received the database credential)/);
  }
});

// H250: db-setup writes a CREDENTIAL-FREE hand-over (host, port, database, TLS settings; never a password) to the
// crewflow-db-target volume; rab-api / rab-worker mount it read-only and derive the crewflow_owner URL from it + APP_SECRET.
test('H250: the crewflow-db-target hand-over volume: read-write on db-setup, read-only on rab-api / rab-worker, on no other service', { skip }, () => {
  for (const c of COMBOS) {
    const m = fresh(c.name);
    const at = (svc) => (m.services[svc].volumes ?? []).filter((v) => v.source === gate.DB_TARGET_VOLUME || String(v.target ?? '').startsWith(gate.DB_TARGET_DIR));
    assert.ok(gate.DB_TARGET_VOLUME in (m.volumes ?? {}), `${c.name}: the volume is not declared`);
    assert.deepEqual(at(SETUP).map((v) => [v.type, v.target, v.read_only === true]), [['volume', gate.DB_TARGET_DIR, false]], `${c.name} db-setup`);
    for (const svc of APP) assert.deepEqual(at(svc).map((v) => [v.type, v.target, v.read_only === true]), [['volume', gate.DB_TARGET_DIR, true]], `${c.name} ${svc}`);
    for (const svc of ['db', 'rab-redis']) assert.deepEqual(at(svc), [], `${c.name} ${svc}`);
  }
  for (const c of [REL, EXT, 'staging', 'digitalocean']) {
    const vol = (ro) => ({ type: 'volume', source: gate.DB_TARGET_VOLUME, target: gate.DB_TARGET_DIR, read_only: ro });
    const setRo = (svc, ro) => (s) => { s[svc].volumes = s[svc].volumes.map((v) => (v.source === gate.DB_TARGET_VOLUME ? { ...v, read_only: ro } : v)); };
    const drop = (svc) => (s) => { s[svc].volumes = s[svc].volumes.filter((v) => v.source !== gate.DB_TARGET_VOLUME); };
    const cases = [
      [setRo(SETUP, true), /db-setup: mounts crewflow-db-target read-only/],
      [drop(SETUP), /db-setup: does not mount crewflow-db-target read-write/],
      ...APP.flatMap((svc) => [
        [setRo(svc, false), new RegExp(`${svc}: mounts crewflow-db-target read-write`)],
        [drop(svc), new RegExp(`${svc}: mounts crewflow-db-target 0 times`)],
        [(s) => { s[svc].volumes.push(vol(true)); }, new RegExp(`${svc}: mounts crewflow-db-target 2 times`)],
        [(s) => { s[svc].volumes = s[svc].volumes.map((v) => (v.source === gate.DB_TARGET_VOLUME ? { ...v, target: `${gate.DB_TARGET_DIR}/x` } : v)); }, new RegExp(`${svc}: mounts crewflow-db-target at /run/crewflow/db-target/x, expected exactly`)],
      ]),
      ...['rab-redis', 'db'].map((svc) => [(s) => { (s[svc].volumes ??= []).push(vol(true)); }, new RegExp(`${svc}: mounts crewflow-db-target`)]),
      // Something other than the volume at / under the hand-over directory, on any service.
      ...[SETUP, ...APP, 'rab-redis'].map((svc) => [(s) => { (s[svc].volumes ??= []).push({ type: 'bind', source: '/srv/stolen', target: `${gate.DB_TARGET_DIR}/target.json`, read_only: true }); }, new RegExp(`${svc}: mounts something other than the crewflow-db-target volume at /run/crewflow/db-target/target.json`)]),
      [(s, model) => { delete model.volumes[gate.DB_TARGET_VOLUME]; }, /volume crewflow-db-target: not declared/],
      [(s, model) => { model.volumes[gate.DB_TARGET_VOLUME] = { external: true }; }, /volume crewflow-db-target: is external/],
      [(s, model) => { model.volumes[gate.DB_TARGET_VOLUME] = { name: 'other-project_crewflow-db-target' }; }, /volume crewflow-db-target: has a name override/],
      [(s, model) => { model.volumes[gate.DB_TARGET_VOLUME] = { ...model.volumes[gate.DB_TARGET_VOLUME], driver_opts: { type: 'none', o: 'bind', device: '/srv' } }; }, /volume crewflow-db-target: has a non-local driver or driver options/],
      [(s, model) => { model.volumes.other = { name: `${model.name}_${gate.DB_TARGET_VOLUME}` }; }, /volume other: is named like the crewflow-db-target hand-over/],
    ];
    for (const [mutate, pattern] of cases) assertRefused(problemsAfter(c, mutate), pattern);
  }
});

test('DENIAL DB-SETUP T-5 / PID 1: rab-worker\'s entrypoint is exactly ./worker-start.sh, no command, no compose init', { skip }, () => {
  for (const c of [REL, EXT, 'staging']) {
    for (const ep of [undefined, ['node', 'packages/rab-worker/dist/main.js'], ['/sbin/tini', '-s', '--', './worker-start.sh'], ['sh', '-c', './worker-start.sh'], ['./worker-start.sh', 'x'], ['./api-prestart.sh']]) {
      assertRefused(problemsAfter(c, (s) => { s['rab-worker'].entrypoint = ep; }), /rab-worker: entrypoint is not exactly \.\/worker-start\.sh/);
    }
    // The pre-PID-1 shape (the script as the command under the image's tini) keeps the admin URL in tini's environment.
    assertRefused(problemsAfter(c, (s) => { delete s['rab-worker'].entrypoint; s['rab-worker'].command = ['./worker-start.sh']; }), /rab-worker: entrypoint is not exactly/);
    assertRefused(problemsAfter(c, (s) => { s['rab-worker'].command = ['node', 'packages/rab-worker/dist/main.js']; }), /rab-worker: has a command/);
    assertRefused(problemsAfter(c, (s) => { s['rab-worker'].init = true; }), /rab-worker: init: true \(docker-init would be PID 1 with the admin URL/);
  }
});

test('DENIAL DB-SETUP PID 1: rab-api\'s entrypoint is exactly ./api-prestart.sh, no command, no compose init', { skip }, () => {
  for (const c of [REL, EXT, 'staging']) {
    for (const ep of [undefined, ['/sbin/tini', '-s', '--'], ['/sbin/tini', '-s', '--', './api-prestart.sh'], ['node', 'packages/rab-server/dist/main.js'], ['./worker-start.sh']]) {
      assertRefused(problemsAfter(c, (s) => { s['rab-api'].entrypoint = ep; }), /rab-api: entrypoint is not exactly \.\/api-prestart\.sh/);
    }
    assertRefused(problemsAfter(c, (s) => { delete s['rab-api'].entrypoint; s['rab-api'].command = ['./api-prestart.sh']; }), /rab-api: entrypoint is not exactly/);
    assertRefused(problemsAfter(c, (s) => { s['rab-api'].command = ['node', 'packages/rab-server/dist/command/main.js', 'x']; }), /rab-api: has a command/);
    assertRefused(problemsAfter(c, (s) => { s['rab-api'].init = true; }), /rab-api: init: true/);
  }
});

test('no second identity, no mode switch, no role password, no token on any service', { skip }, () => {
  const url = 'postgresql://crewflow_migrator:x@db:5432/crewflow';
  for (const [key, value, re] of [
    ['CREWFLOW_PROVISIONER_DATABASE_URL', url, /CREWFLOW_PROVISIONER_DATABASE_URL/],
    ['PG_WORKER_DATABASE_URL', url, /PG_WORKER_DATABASE_URL/],
    ['CREWFLOW_MIGRATION_DATABASE_URL', url, /CREWFLOW_MIGRATION_DATABASE_URL/],
    ['PG_OPS_APP_DATABASE_URL', url, /PG_OPS_APP_DATABASE_URL/],
    ['PG_DATABASE_REPLICA_URL', url, /PG_DATABASE_REPLICA_URL/],
    ['SENTRY_DSN', url, /SENTRY_DSN holds a PostgreSQL URL/],
    ['CREWFLOW_DB_MODE', 'twenty', /CREWFLOW_DB_MODE .*no mode switch/],
    ['CREWFLOW_WORKER_BOOTSTRAP_PASSWORD', 'x', /role password/],
    ['CREWFLOW_MIGRATION_APPROVED', 'pending-1-x', /CREWFLOW_MIGRATION_APPROVED/],
    ['DB_TARGET', 'production', /DB_TARGET/],
    ['ALLOW_PRODUCTION_DB_COMMANDS', 'true', /ALLOW_PRODUCTION_DB_COMMANDS/],
  ]) {
    for (const svc of APP) assertRefused(problemsAfter(REL, (s) => { s[svc].environment[key] = value; }), re);
  }
});

test('separated-mode env files never reach a service; runtime secrets reach only rab-api and rab-worker', { skip }, () => {
  for (const svc of APP) assertRefused(problemsAfter(REL, (s) => { s[svc].environment.X = gate.SENTINEL_LEGACY_PW; }), /separated-mode env file/);
  assertRefused(problemsAfter(REL, (s) => { s['rab-redis'].environment = { X: gate.SENTINEL_REDIS_PW }; }), /rab-redis: received a runtime secret/);
  assertRefused(problemsAfter(REL, (s) => { s['rab-redis'].environment = { X: gate.SENTINEL_APP_SECRET }; }), /rab-redis: received APP_SECRET/);
  assertRefused(problemsAfter(REL, (s) => { s['rab-redis'].environment = { X: gate.SENTINEL_OWNER_PW }; }), /rab-redis: received a crewflow_owner password/);
  for (const svc of APP) assertRefused(problemsAfter(REL, (s) => { delete s[svc].environment.REDIS_URL; }), new RegExp(`${svc}: does not read runtime.env`));
});

test('hardening: each H1-H6 key is required on every service', { skip }, () => {
  for (const svc of ['rab-api', 'rab-worker', 'rab-redis', 'db']) {
    for (const [mutate, re] of [
      [(s) => { s[svc].read_only = false; }, 'read_only'],
      [(s) => { s[svc].cap_drop = []; }, 'cap_drop ALL'],
      [(s) => { s[svc].cap_add = ['SETUID']; }, 'adds capabilities'],
      [(s) => { s[svc].security_opt = []; }, 'security_opt'],
      [(s) => { s[svc].user = '0:0'; }, 'user "0:0" is root'],
      [(s) => { delete s[svc].user; }, 'no explicit user'],
      [(s) => { delete s[svc].pids_limit; }, 'pids_limit'],
      [(s) => { delete s[svc].mem_limit; }, 'mem_limit'],
      [(s) => { delete s[svc].cpus; }, 'cpus'],
      [(s) => { delete s[svc].logging; }, 'logging'],
      [(s) => { delete s[svc].stop_grace_period; }, 'stop_grace_period'],
      [(s) => { s[svc].build = { context: '.' }; }, 'has a build section'],
      [(s) => { s[svc].image = 'adhin007/adolphus:latest'; }, 'image is not pinned by digest'],
      [(s) => { s[svc].privileged = true; }, 'privileged'],
      [(s) => { s[svc].network_mode = 'host'; }, 'network_mode is host'],
      [(s) => { (s[svc].volumes ??= []).push({ type: 'bind', source: '/var/run/docker.sock', target: '/var/run/docker.sock', read_only: true }); }, 'mounts the Docker socket'],
      [(s) => { (s[svc].volumes ??= []).push({ type: 'bind', source: '/srv', target: '/srv' }); }, 'bind mount to /srv is writable'],
    ]) assertRefused(problemsAfter(REL, mutate), new RegExp(`${svc}: ${re}`));
  }
  for (const svc of ['rab-api', 'rab-worker', 'rab-redis']) {
    assertRefused(problemsAfter(REL, (s) => { delete s[svc].healthcheck; }), new RegExp(`${svc}: no health check`));
    assertRefused(problemsAfter(REL, (s) => { s[svc].restart = 'no'; }), new RegExp(`${svc}: restart`));
  }
});

// H250 (owner decision 2027-01-02): db-setup is the ONE process that migrates (approval mode none or token on db-setup); the
// API never migrates (DISABLE_DB_MIGRATIONS=true, its read-only pending-migration check) and keeps the fresh-install start_period.
test('H250 lifecycle: db-setup migrates, the API never does; the approval mode is db-setup\'s; nothing waits for a rab-migrate', { skip }, () => {
  for (const c of COMBOS) {
    const api = fresh(c.name).services['rab-api'].environment;
    assert.equal(api.DISABLE_DB_MIGRATIONS, 'true', c.name);
    assert.ok(!('CREWFLOW_MIGRATE_ON_START' in api), `${c.name}: rab-api has CREWFLOW_MIGRATE_ON_START`);
    assert.ok(!('CREWFLOW_MIGRATION_APPROVAL_MODE' in api), `${c.name}: rab-api has CREWFLOW_MIGRATION_APPROVAL_MODE`);
  }
  for (const v of ['true', 'false']) assertRefused(problemsAfter(DEF, (s) => { s['rab-api'].environment.CREWFLOW_MIGRATE_ON_START = v; }), /rab-api: has CREWFLOW_MIGRATE_ON_START \(H250/);
  for (const v of ['false', '']) assertRefused(problemsAfter(DEF, (s) => { s['rab-api'].environment.DISABLE_DB_MIGRATIONS = v; }), /rab-api: DISABLE_DB_MIGRATIONS must be "true"/);
  assertRefused(problemsAfter(DEF, (s) => { delete s['rab-api'].environment.DISABLE_DB_MIGRATIONS; }), /rab-api: DISABLE_DB_MIGRATIONS must be "true"/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-api'].environment.CREWFLOW_MIGRATION_APPROVAL_MODE = 'none'; }), /rab-api: has CREWFLOW_MIGRATION_APPROVAL_MODE/);
  assertRefused(problemsAfter(DEF, (s) => { s[SETUP].environment.CREWFLOW_MIGRATION_APPROVAL_MODE = 'maybe'; }), /db-setup: CREWFLOW_MIGRATION_APPROVAL_MODE must render as none or token/);
  assertRefused(problemsAfter(DEF, (s) => { delete s[SETUP].environment.CREWFLOW_MIGRATION_APPROVAL_MODE; }), /db-setup: CREWFLOW_MIGRATION_APPROVAL_MODE must render as none or token/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-api'].environment.DISABLE_CRON_JOBS_REGISTRATION = 'true'; }), /rab-api: DISABLE_CRON_JOBS_REGISTRATION=true/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-api'].healthcheck.start_period = '30s'; }), /start_period below 600s/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-worker'].depends_on['rab-migrate'] = { condition: 'service_completed_successfully' }; }), /rab-worker: depends on rab-migrate/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-migrate'] = structuredClone(s['rab-api']); }), /services are/);
  for (const svc of ['rab-api', 'rab-worker']) {
    assertRefused(problemsAfter(DEF, (s) => { s[svc].environment.CREWFLOW_UPGRADE_FAILURE_POLICY = 'refuse'; }), new RegExp(`${svc}: environment has CREWFLOW_UPGRADE_FAILURE_POLICY .*removed \\(OWNER-DB-ULTIMATE Part B3\\)`));
    assertRefused(problemsAfter(DEF, (s) => { s[svc].environment.CREWFLOW_UPGRADE_FAILURE = 'continue'; }), new RegExp(`${svc}: environment has CREWFLOW_UPGRADE_FAILURE .*removed \\(OWNER-DB-ULTIMATE Part B3\\)`));
    assertRefused(problemsAfter(DEF, (s) => { s[svc].environment.CREWFLOW_UPGRADE_INCOMPLETE = 'x'; }), new RegExp(`${svc}: environment has CREWFLOW_UPGRADE_INCOMPLETE`));
    assertRefused(problemsAfter(DEF, (s) => { s[svc].environment.WORKER_SCHEDULER = 'interval'; }), new RegExp(`${svc}: commits WORKER_SCHEDULER`));
    assertRefused(problemsAfter(DEF, (s) => { s[svc].environment.CREWFLOW_RUNTIME_ISOLATION = 'warn'; }), new RegExp(`${svc}: CREWFLOW_RUNTIME_ISOLATION`));
  }
});

test('approval mode (BC-11/C4, H250 on db-setup): unset in compose.env renders none; token renders token; a bogus value is refused', { skip }, () => {
  // unset -> none: the committed sentinel compose.env does not set it.
  for (const c of COMBOS) assert.equal(fresh(c.name).services[SETUP].environment.CREWFLOW_MIGRATION_APPROVAL_MODE, 'none', c.name);
  // token -> token: rendered for real with the opt-in in compose.env, and the model passes every check.
  const tokenModels = renderModels(COMBOS, ['CREWFLOW_MIGRATION_APPROVAL_MODE=token']);
  for (const c of COMBOS) {
    assert.equal(tokenModels[c.name].services[SETUP].environment.CREWFLOW_MIGRATION_APPROVAL_MODE, 'token', c.name);
    assert.ok(!('CREWFLOW_MIGRATION_APPROVAL_MODE' in tokenModels[c.name].services['rab-api'].environment), c.name);
    assert.deepEqual(checkModel(tokenModels[c.name], c), [], c.name);
  }
  // A bogus value in compose.env renders and is refused by the gate (and by the compose.env lint).
  const bogus = renderModels([combo(DEF)], ['CREWFLOW_MIGRATION_APPROVAL_MODE=off'])[DEF];
  assertRefused(checkModel(bogus, combo(DEF)), /db-setup: CREWFLOW_MIGRATION_APPROVAL_MODE must render as none or token/);
  assertRefused(gate.lintEnvText('compose', 'CREWFLOW_MIGRATION_APPROVAL_MODE=off'), /must be exactly none or token/);
  // In runtime.env it would be overridden by db-setup's committed expression: refused, naming compose.env.
  assertRefused(gate.lintEnvText('runtime', 'CREWFLOW_MIGRATION_APPROVAL_MODE=token'), /set it in compose\.env/);
});

test('AI switch (owner decision 2026-11-20): unset in compose.env renders false on both; true renders true on both; a literal pin is refused', { skip }, () => {
  // unset -> false: the sentinel compose.env does not set it (and the child environment drops any AI_ENABLED of this machine).
  for (const c of COMBOS) {
    for (const svc of APP) assert.equal(fresh(c.name).services[svc].environment.AI_ENABLED, 'false', `${c.name} ${svc}`);
    assert.deepEqual(gate.aiDefaultOffProblems(fresh(c.name)), [], c.name);
  }
  // true -> true on rab-api AND rab-worker (one variable), and the model passes every check.
  const on = renderModels(COMBOS, ['AI_ENABLED=true']);
  for (const c of COMBOS) {
    for (const svc of APP) assert.equal(on[c.name].services[svc].environment.AI_ENABLED, 'true', `${c.name} ${svc}`);
    assert.deepEqual(checkModel(on[c.name], c), [], c.name);
  }
  // A blank compose.env value still renders the default, false (`:-`), never the code default.
  const blank = renderModels([combo(DEF)], ['AI_ENABLED='])[DEF];
  for (const svc of APP) assert.equal(blank.services[svc].environment.AI_ENABLED, 'false', svc);
  // A committed 'true' (or no AI_ENABLED at all) renders something other than the default with no compose.env value.
  for (const svc of APP) {
    const pinned = fresh(DEF);
    pinned.services[svc].environment.AI_ENABLED = 'true';
    assertRefused(gate.aiDefaultOffProblems(pinned), new RegExp(`${svc}: AI_ENABLED is "true" with no AI_ENABLED in compose\\.env, expected "false"`));
    // ... and only one service switched on is a drift checkModel refuses in any render.
    assertRefused(checkModel(pinned, combo(DEF)), /AI_ENABLED differs between rab-api and rab-worker/);
    assertRefused(problemsAfter(DEF, (s) => { delete s[svc].environment.AI_ENABLED; }), new RegExp(`${svc}: AI_ENABLED is "", expected exactly true or false`));
    assertRefused(problemsAfter(DEF, (s) => { s[svc].environment.AI_ENABLED = 'yes'; }), new RegExp(`${svc}: AI_ENABLED is "yes", expected exactly true or false`));
  }
});

test('BC-07: the audit sink reaches rab-api and rab-worker from runtime.env as stdout; missing or invalid is refused', { skip }, () => {
  for (const svc of APP) {
    assert.equal(fresh(DEF).services[svc].environment.CREWFLOW_AUDIT_SINK, 'stdout', svc);
    assertRefused(problemsAfter(DEF, (s) => { delete s[svc].environment.CREWFLOW_AUDIT_SINK; }), new RegExp(`${svc}: CREWFLOW_AUDIT_SINK is "", expected stdout`));
    assertRefused(problemsAfter(DEF, (s) => { s[svc].environment.CREWFLOW_AUDIT_SINK = 'none'; }), new RegExp(`${svc}: CREWFLOW_AUDIT_SINK is "none", expected stdout`));
  }
});

test('notification delivery (owner decision 2026-11-06): fast publish on and the 300 s email safety sweep (idle-quiet B1), identical on both services', { skip }, () => {
  for (const c of COMBOS) {
    for (const svc of APP) {
      const env = fresh(c.name).services[svc].environment;
      assert.equal(env.WORKER_FAST_PUBLISH_NOTIFY, 'true', `${c.name} ${svc}`);
      assert.equal(env.WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS, '300', `${c.name} ${svc}`);
      // Push and realtime keep the 300 s code default (idle-quiet B1 safety sweep): not committed (owner decision 3).
      assert.equal(env.WORKER_PUSH_DISPATCH_INTERVAL_SECONDS, undefined, `${c.name} ${svc}`);
      assert.equal(env.WORKER_REALTIME_OUTBOX_PUBLISH_INTERVAL_SECONDS, undefined, `${c.name} ${svc}`);
    }
  }
  for (const svc of APP) {
    assertRefused(problemsAfter(DEF, (s) => { delete s[svc].environment.WORKER_FAST_PUBLISH_NOTIFY; }), new RegExp(`${svc}: WORKER_FAST_PUBLISH_NOTIFY is "", expected "true"`));
    assertRefused(problemsAfter(DEF, (s) => { s[svc].environment.WORKER_FAST_PUBLISH_NOTIFY = 'false'; }), new RegExp(`${svc}: WORKER_FAST_PUBLISH_NOTIFY is "false", expected "true"`));
    assertRefused(problemsAfter(DEF, (s) => { delete s[svc].environment.WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS; }), new RegExp(`${svc}: WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS is "", expected "300"`));
    // A Worker value that differs from the API's would never be noticed at runtime (the Worker's verify checks presence only).
    assertRefused(problemsAfter(DEF, (s) => { s[svc].environment.WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS = '2'; }), new RegExp(`${svc}: WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS is "2", expected "300"`));
  }
});

test('pay-statement sweep (owner decision 2026-11-11, J1a; idle-quiet B1): 300 s, identical on both services', { skip }, () => {
  for (const c of COMBOS) {
    for (const svc of APP) {
      assert.equal(fresh(c.name).services[svc].environment.WORKER_SHIFT_STATEMENT_DISPATCH_INTERVAL_SECONDS, '300', `${c.name} ${svc}`);
    }
  }
  const KEY = 'WORKER_SHIFT_STATEMENT_DISPATCH_INTERVAL_SECONDS';
  for (const svc of APP) {
    // Missing = not committed on that service.
    assertRefused(problemsAfter(DEF, (s) => { delete s[svc].environment[KEY]; }), new RegExp(`${svc}: ${KEY} is "", expected "300"`));
    for (const other of ['5', '30', '60']) {
      assertRefused(problemsAfter(DEF, (s) => { s[svc].environment[KEY] = other; }), new RegExp(`${svc}: ${KEY} is "${other}", expected "300"`));
    }
  }
  // A Worker value that differs from the API's would never be noticed at runtime (the Worker's verify checks presence only).
  assertRefused(problemsAfter(DEF, (s) => { s['rab-worker'].environment[KEY] = '60'; }), new RegExp(`${KEY} differs between rab-api and rab-worker`));
  assertRefused(problemsAfter(DEF, (s) => { delete s['rab-api'].environment[KEY]; }), new RegExp(`${KEY} differs between rab-api and rab-worker`));
});

test('Phase D switches (owner decision 2026-11-06): triggers on for all four kinds and the safety sweeps, identical on both services', { skip }, () => {
  for (const c of COMBOS) {
    for (const svc of APP) {
      const env = fresh(c.name).services[svc].environment;
      assert.equal(env.WORKER_TIMER_TRIGGERS, 'on', `${c.name} ${svc}`);
      assert.equal(env.WORKER_TIMER_TRIGGER_KINDS, 'offer-expiry,manager-confirmation,no-show,late-clock-in', `${c.name} ${svc}`);
      assert.equal(env.WORKER_OFFER_EXPIRY_INTERVAL_SECONDS, '300', `${c.name} ${svc}`);
      assert.equal(env.WORKER_MANAGER_CONFIRMATION_TIMEOUT_INTERVAL_SECONDS, '120', `${c.name} ${svc}`);
      assert.equal(env.WORKER_LATE_CLOCK_IN_INTERVAL_SECONDS, '300', `${c.name} ${svc}`);
      // Unchanged by the owner: the shift monitor keeps its 300 s default and the combined scan stays off (not committed).
      assert.equal(env.WORKER_SHIFT_MONITOR_INTERVAL_SECONDS, undefined, `${c.name} ${svc}`);
      assert.equal(env.WORKER_SHIFT_SCAN_MODE, undefined, `${c.name} ${svc}`);
    }
  }
  for (const svc of APP) {
    assertRefused(problemsAfter(DEF, (s) => { delete s[svc].environment.WORKER_TIMER_TRIGGERS; }), new RegExp(`${svc}: WORKER_TIMER_TRIGGERS is "", expected "on"`));
    for (const mode of ['off', 'shadow']) {
      assertRefused(problemsAfter(DEF, (s) => { s[svc].environment.WORKER_TIMER_TRIGGERS = mode; }), new RegExp(`${svc}: WORKER_TIMER_TRIGGERS is "${mode}", expected "on"`));
    }
    // An unset kind list means "every kind the code knows", including any added later: the list stays explicit.
    assertRefused(problemsAfter(DEF, (s) => { delete s[svc].environment.WORKER_TIMER_TRIGGER_KINDS; }), new RegExp(`${svc}: WORKER_TIMER_TRIGGER_KINDS is "", expected`));
    assertRefused(problemsAfter(DEF, (s) => { s[svc].environment.WORKER_TIMER_TRIGGER_KINDS = 'offer-expiry'; }), new RegExp(`${svc}: WORKER_TIMER_TRIGGER_KINDS is "offer-expiry", expected`));
    for (const [key, other] of [['WORKER_OFFER_EXPIRY_INTERVAL_SECONDS', '60'], ['WORKER_MANAGER_CONFIRMATION_TIMEOUT_INTERVAL_SECONDS', '300'], ['WORKER_LATE_CLOCK_IN_INTERVAL_SECONDS', '120']]) {
      assertRefused(problemsAfter(DEF, (s) => { delete s[svc].environment[key]; }), new RegExp(`${svc}: ${key} is "", expected`));
      // A Worker value that differs from the API's would never be noticed at runtime (the Worker's verify checks ids only).
      assertRefused(problemsAfter(DEF, (s) => { s[svc].environment[key] = other; }), new RegExp(`${svc}: ${key} is "${other}", expected`));
    }
    assertRefused(problemsAfter(DEF, (s) => { s[svc].environment.WORKER_SHIFT_SCAN_MODE = 'combined'; }), new RegExp(`${svc}: WORKER_SHIFT_SCAN_MODE is "combined"; the owner decision 2026-11-06 keeps it at separate`));
    assertRefused(problemsAfter(DEF, (s) => { s[svc].environment.WORKER_SHIFT_MONITOR_INTERVAL_SECONDS = '600'; }), new RegExp(`${svc}: WORKER_SHIFT_MONITOR_INTERVAL_SECONDS is "600"; the owner decision 2026-11-06 keeps it at 300`));
  }
  // The code defaults written out explicitly change nothing and are accepted.
  assert.deepEqual(problemsAfter(DEF, (s) => { for (const svc of APP) Object.assign(s[svc].environment, { WORKER_SHIFT_SCAN_MODE: 'separate', WORKER_SHIFT_MONITOR_INTERVAL_SECONDS: '300' }); }), []);
});

test('O3 C5: exactly one API, stop-then-start', { skip }, () => {
  assertRefused(problemsAfter(DEF, (s) => { s['rab-api'].deploy = { replicas: 2 }; }), /rab-api: 2 replicas/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-api'].scale = 3; }), /rab-api: 3 replicas/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-api'].deploy = { update_config: { order: 'start-first' } }; }), /start-first update/);
  assert.deepEqual(problemsAfter(DEF, (s) => { s['rab-api'].deploy = { replicas: 1 }; }), []);
});

test('the Worker: never migrates, consume-only, no schema wait, waits for a healthy API and Redis, one process as 1000:1000', { skip }, () => {
  assertRefused(problemsAfter(DEF, (s) => { delete s['rab-worker'].environment.DISABLE_DB_MIGRATIONS; }), /rab-worker: DISABLE_DB_MIGRATIONS must be "true"/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-worker'].environment.DISABLE_CRON_JOBS_REGISTRATION = 'false'; }), /rab-worker: DISABLE_CRON_JOBS_REGISTRATION must be "true"/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-worker'].environment.CREWFLOW_WORKER_SCHEMA_WAIT_SECONDS = '900'; }), /CREWFLOW_WORKER_SCHEMA_WAIT_SECONDS must be "0"/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-worker'].environment.CREWFLOW_MIGRATE_ON_START = 'true'; }), /the Worker never migrates/);
  assertRefused(problemsAfter(DEF, (s) => { delete s['rab-worker'].depends_on['rab-redis']; }), /rab-worker: does not wait for a healthy rab-redis/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-worker'].image = `x/y@sha256:${'9'.repeat(64)}`; }), /rab-worker: image differs from rab-api/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-worker'].user = '10001:10001'; }), /rab-worker: user is "10001:10001"/);
  // ASSERTION CHANGE (DB-SETUP PID 1, lead decision 2026-11-12): compose's init is now REFUSED; worker-start.sh execs the
  // image's tini as PID 1 (the watchdog SIGKILL still needs a real init, and gets one, with a clean environment).
  for (const c of ['default', 'external', 'staging']) assertRefused(problemsAfter(c, (s) => { s['rab-worker'].init = true; }), /rab-worker: init: true \(docker-init/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-worker'].entrypoint = ['node', '/opt/crewflow-bundle/start-worker-bundle.cjs']; }), /entrypoint is not exactly \.\/worker-start\.sh/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-worker'].tmpfs = []; }), /tmpfs \/tmp\/crewflow-jobs is missing/);
  // H250 clean-up: the provisioner is gone, so the health check is exactly the heartbeat check (no PROVISIONER prefix).
  for (const c of COMBOS) assert.deepEqual(fresh(c.name).services['rab-worker'].healthcheck.test, ['CMD', 'node', '/opt/crewflow-bundle/worker-bundle-health.cjs'], c.name);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-worker'].healthcheck.test = ['CMD', 'env', 'CREWFLOW_PROVISIONER_ENABLED=false', 'node', '/opt/crewflow-bundle/worker-bundle-health.cjs']; }), /rab-worker: health check carries the retired CREWFLOW_PROVISIONER_ENABLED prefix/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-worker'].healthcheck.test = ['CMD', 'node', '/opt/crewflow-bundle/worker-bundle-health.cjs', '--any']; }), /rab-worker: health check is not exactly/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-worker'].healthcheck.test = ['CMD', 'true']; }), /rab-worker: health check is not the per-instance heartbeat check/);
  // C6 (H250): rab-worker depends on exactly rab-redis, rab-api and db-setup (completed).
  for (const c of COMBOS) assert.deepEqual(Object.keys(fresh(c.name).services['rab-worker'].depends_on).sort(), [SETUP, 'rab-api', 'rab-redis'], c.name);
  assertRefused(problemsAfter(DEF, (s) => { delete s['rab-worker'].depends_on[SETUP]; }), /rab-worker: depends_on is \[rab-api, rab-redis\], expected exactly \[db-setup, rab-api, rab-redis\]/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-worker'].depends_on.other = { condition: 'service_started' }; }), /rab-worker: depends_on is \[db-setup, other, rab-api, rab-redis\]/);
  assertRefused(problemsAfter(DEF, (s) => { delete s['rab-worker'].depends_on['rab-api']; }), /does not wait for a healthy rab-api/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-worker'].stop_grace_period = '30s'; }), /stop_grace_period below 45s/);
  // Owner decision 2026-11-11 (deploy exactly like Twenty): the old Worker stops before the API is replaced; the API drains 40 s.
  for (const c of ['default', 'external', 'staging']) assertRefused(problemsAfter(c, (s) => { delete s['rab-worker'].depends_on['rab-api'].restart; }), /depends_on rab-api needs restart: true/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-api'].stop_grace_period = '35s'; }), /rab-api: stop_grace_period below 40s/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-worker'].environment.HOME = '/tmp/crewflow-jobs'; }), /HOME must be \/nonexistent/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-worker'].environment.NODE_OPTIONS = '--inspect'; }), /NODE_OPTIONS/);
});

test('rab-api ports: loopback only; Redis never published', { skip }, () => {
  assertRefused(problemsAfter(DEF, (s) => { s['rab-api'].ports[0].host_ip = '0.0.0.0'; }), /published on every interface/);
  assertRefused(problemsAfter(DEF, (s) => { delete s['rab-api'].ports[0].host_ip; }), /published on every interface/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-redis'].ports = [{ target: 6379, host_ip: '127.0.0.1', published: '6379' }]; }), /rab-redis: publishes a port/);
});

test('Redis: AOF, noeviction, ACL', { skip }, () => {
  const set = (flag, value) => (s) => { const c = s['rab-redis'].command; c[c.indexOf(flag) + 1] = value; };
  assertRefused(problemsAfter(DEF, set('--appendonly', 'no')), /--appendonly yes/);
  assertRefused(problemsAfter(DEF, set('--maxmemory-policy', 'allkeys-lru')), /noeviction/);
  assertRefused(problemsAfter(DEF, (s) => { s['rab-redis'].command = s['rab-redis'].command.filter((t) => t !== '--aclfile'); }), /--aclfile/);
});

test('staging: own project name and storage prefix', { skip }, () => {
  assertRefused(problemsAfter('staging', (s, m) => { m.name = 'rab-production'; }), /expected crewflow-staging/);
  assertRefused(problemsAfter('staging', (s) => { s['rab-api'].environment.STORAGE_KEY_PREFIX = 'production'; }), /STORAGE_KEY_PREFIX is not staging/);
});

test('bundled database under the full contract: every combination has db; nothing depends on it', { skip }, () => {
  for (const c of [REL, EXT, 'staging']) {
    assertRefused(problemsAfter(c, (s) => { delete s.db; }), /services are .*expected/);
    assertRefused(problemsAfter(c, (s) => { s['rab-api'].depends_on.db = { condition: 'service_healthy', required: true }; }), /rab-api: depends on db/);
    assertRefused(problemsAfter(c, (s) => { s['rab-postgres'] = structuredClone(s.db); }), /services are .*expected/);
  }
});

test('bundled db switch: one replica by default; 0 only with CREWFLOW_BUNDLED_DB=0 and the admin PG_DATABASE_URL; no edge to db', { skip }, () => {
  for (const c of [DEF, EXT, 'staging']) assert.equal(fresh(c).services.db.deploy.replicas, 1, c);
  for (const c of NO_DB) {
    const m = fresh(c);
    assert.equal(m.services.db.deploy.replicas, 0, c);
    assert.equal(m.services[SETUP].depends_on, undefined, c);
    assert.deepEqual(Object.keys(m.services['rab-api'].depends_on).sort(), [SETUP, 'rab-redis'], c);
    assert.equal(m.services['rab-api'].depends_on[SETUP].condition, 'service_completed_successfully', c);
    assert.equal(m.services[SETUP].environment.PG_DATABASE_URL, gate.SENTINEL_ADMIN_URL, c);
    assert.equal(m.services[SETUP].environment.CREWFLOW_BUNDLED_DB, '0', c);
  }
});

test('no dummy password: the own-database combinations render without PG_DATABASE_PASSWORD; the bundled db then carries no password', { skip }, () => {
  for (const c of NO_DB) {
    const m = fresh(c);
    assert.equal(m.services.db.environment.POSTGRES_PASSWORD, '', c);
    assert.equal(m.services[SETUP].environment.PG_DATABASE_URL, gate.SENTINEL_ADMIN_URL, c);
    assert.ok(!JSON.stringify(m).includes(gate.SENTINEL_DB_PW), `${c}: the bundled db's password is nowhere`);
  }
  // The bundled combos still require it exactly (POSTGRES_PASSWORD = the value), and the db entrypoint's refusal is required.
  assertRefused(problemsAfter(DEF, (s) => { s.db.environment.POSTGRES_PASSWORD = ''; }), /db: POSTGRES_PASSWORD must be exactly/);
  assertRefused(problemsAfter(DEF, (s) => { s.db.entrypoint = s.db.entrypoint.map((x) => String(x).replace(/if \[ -z "\$\$?\{POSTGRES_PASSWORD:-\}" \][^]*?fi\n/, '')); }), /db: the entrypoint does not refuse an empty POSTGRES_PASSWORD/);
});

test('DENIAL PG_ADMIN_URL (retired by H250): rab-api / rab-worker render it pinned ""; any value, no pin, or any other service (db-setup included) is refused', { skip }, () => {
  for (const c of COMBOS) {
    const m = fresh(c.name);
    for (const svc of APP) assert.equal(m.services[svc].environment.PG_ADMIN_URL, '', `${c.name} ${svc}`);
    for (const svc of APP) {
      for (const value of [gate.SENTINEL_ADMIN_URL, gate.BUNDLED_URL, 'x', ' ']) {
        assertRefused(problemsAfter(c.name, (s) => { s[svc].environment.PG_ADMIN_URL = value; }), new RegExp(`${svc}: has PG_ADMIN_URL with a value`));
      }
      assertRefused(problemsAfter(c.name, (s) => { delete s[svc].environment.PG_ADMIN_URL; }), new RegExp(`${svc}: PG_ADMIN_URL is not pinned to ""`));
      for (const key of ['PG_DATABASE_ADMIN_URL', 'CREWFLOW_BUNDLED_DB_ADMIN_URL']) {
        assertRefused(problemsAfter(c.name, (s) => { s[svc].environment[key] = 'x'; }), new RegExp(`${svc}: (has|environment has) ${key}`));
      }
    }
    for (const svc of ['rab-redis', SETUP]) {
      assertRefused(problemsAfter(c.name, (s) => { s[svc].environment = { ...(s[svc].environment ?? {}), PG_ADMIN_URL: '' }; }), new RegExp(`${svc}: (has|environment has) PG_ADMIN_URL`));
    }
  }
});

// Owner decision L-2 + H250, regression: an admin URL planted in database.env (read by rab-api, rab-worker and db-setup through
// env_file) or runtime.env never reaches rab-api / rab-worker: the committed "" pins win over the env file, and db-setup's
// committed PG_DATABASE_URL wins over an env-file value.
test('L-2 / H250 regression: image.yml rendered with PG_ADMIN_URL / PG_DATABASE_URL planted in database.env / runtime.env: rab-api and rab-worker keep ""', { skip }, () => {
  const planted = [`PG_ADMIN_URL=${gate.SENTINEL_ADMIN_URL}`, `PG_DATABASE_URL=${gate.SENTINEL_ADMIN_URL.replace('db-direct', 'planted')}`];
  for (const [label, models] of [
    ['database.env', renderModels(COMBOS, [], [], planted)],
    ['runtime.env', renderModels(COMBOS, [], planted)],
  ]) {
    for (const c of COMBOS) {
      const m = models[c.name];
      for (const svc of APP) {
        assert.equal(m.services[svc].environment.PG_ADMIN_URL, '', `${label} ${c.name} ${svc}`);
        assert.equal(m.services[svc].environment.PG_DATABASE_URL, '', `${label} ${c.name} ${svc}`);
        assert.ok(!JSON.stringify(m.services[svc]).includes(gate.SENTINEL_ADMIN_PW), `${label} ${c.name} ${svc}: the admin password reached it`);
      }
      assert.equal(m.services[SETUP].environment.PG_DATABASE_URL, gate.expectedAdminUrl(c), `${label} ${c.name} db-setup`);
      const problems = checkModel(m, c);
      assert.deepEqual(problems.filter((x) => /(rab-api|rab-worker): .*PG_(ADMIN|DATABASE)_URL/.test(x)), [], `${label} ${c.name}`);
      // database.env reaches db-setup through env_file: the planted retired PG_ADMIN_URL is refused there (and by the lint).
      if (label === 'database.env') assertRefused(problems, /db-setup: (has|environment has) PG_ADMIN_URL/);
      else assert.deepEqual(problems, [], `${label} ${c.name}`);
    }
  }
});

test('DENIAL bundled db switch: 0 replicas with the bundled URL, 2 replicas, scale, a non-empty deploy section, 1 replica where 0 was set', { skip }, () => {
  for (const c of [DEF, EXT, 'staging']) {
    assertRefused(problemsAfter(c, (s) => { s.db.deploy.replicas = 0; }), /db: deploy\.replicas is 0, expected 1/);
    assertRefused(problemsAfter(c, (s) => { s.db.deploy.replicas = 2; }), /db: deploy\.replicas is 2, expected 1/);
    assertRefused(problemsAfter(c, (s) => { delete s.db.deploy; }), /db: deploy\.replicas is unset, expected 1/);
    assertRefused(problemsAfter(c, (s) => { s.db.scale = 1; }), /db: has scale/);
    assertRefused(problemsAfter(c, (s) => { s.db.deploy.resources = { limits: { memory: '64g' } }; }), /db: deploy\.resources is set/);
  }
  for (const c of NO_DB) {
    assertRefused(problemsAfter(c, (s) => { s.db.deploy.replicas = 1; }), /db: deploy\.replicas is 1, expected 0/);
    // Everything else of db is still checked with 0 replicas (it starts again the day the switch goes back to 1).
    assertRefused(problemsAfter(c, (s) => { s.db.read_only = false; }), /db: read_only root filesystem is not set/);
    assertRefused(problemsAfter(c, (s) => { s[SETUP].restart = 'always'; }), /db-setup: restart is "always", expected "no"/);
  }
});

// Phase X J2 (S0-J SJ-03): the committed compose files rendered with push / realtime switched ON in runtime.env.
test('J2: push switched on in runtime.env against the committed compose is refused until 300 s is committed on both services', { skip }, () => {
  const on = renderModels(COMBOS, [], ['PUSH_ENABLED=true']);
  for (const c of COMBOS) {
    const problems = checkModel(on[c.name], c);
    assertRefused(problems, new RegExp(`${c.name}: rab-api: PUSH_ENABLED=true needs WORKER_PUSH_DISPATCH_INTERVAL_SECONDS="300" committed`));
    assertRefused(problems, new RegExp(`${c.name}: rab-worker: PUSH_ENABLED=true needs WORKER_PUSH_DISPATCH_INTERVAL_SECONDS="300" committed`));
    // With the owner value committed on both services the rule holds.
    const fixed = structuredClone(on[c.name]);
    for (const svc of APP) fixed.services[svc].environment.WORKER_PUSH_DISPATCH_INTERVAL_SECONDS = '300';
    assert.ok(!checkModel(fixed, c).some((p) => /PUSH_/.test(p)), c.name);
    // 300 on the API only: the Worker's uncommitted value would never be compared at runtime.
    const half = structuredClone(on[c.name]);
    half.services['rab-api'].environment.WORKER_PUSH_DISPATCH_INTERVAL_SECONDS = '300';
    assertRefused(checkModel(half, c), /rab-worker: PUSH_ENABLED=true needs/);
  }
  // A compose override switching push on for one service only.
  assertRefused(problemsAfter(DEF, (s) => { s['rab-worker'].environment.PUSH_ENABLED = 'true'; }), /PUSH_ENABLED differs between rab-api and rab-worker/);
});

test('J2: realtime switched on in runtime.env renders the same (2 s default on both) and passes; a one-sided interval is refused', { skip }, () => {
  const on = renderModels([combo(DEF)], [], ['REALTIME_ENABLED=true']);
  assert.ok(!checkModel(on[DEF], combo(DEF)).some((p) => /REALTIME/.test(p)));
  const skew = structuredClone(on[DEF]);
  skew.services['rab-api'].environment.WORKER_REALTIME_OUTBOX_PUBLISH_INTERVAL_SECONDS = '10';
  assertRefused(checkModel(skew, combo(DEF)), /REALTIME_ENABLED=true: WORKER_REALTIME_OUTBOX_PUBLISH_INTERVAL_SECONDS differs between rab-api and rab-worker/);
});

test('J2: `--lint-env-file runtime` refuses PUSH_ENABLED=true while the committed compose files lack the 300 s sweep', { skip }, () => {
  const fsx = require('node:fs');
  const os = require('node:os');
  const pathx = require('node:path');
  const dir = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'owner-login-j2-'));
  const file = pathx.join(dir, 'runtime.env');
  const logs = [];
  const original = console.log;
  try {
    console.log = (m) => logs.push(String(m));
    fsx.writeFileSync(file, 'CREWFLOW_AUDIT_SINK=stdout\nPUSH_ENABLED=true\n');
    assert.equal(gate.main(['--lint-env-file', 'runtime', file]), 1);
    assert.ok(logs.some((l) => /FAIL runtime env file: default: rab-api: PUSH_ENABLED=true needs WORKER_PUSH_DISPATCH_INTERVAL_SECONDS="300"/.test(l)), logs.join('\n'));
    logs.length = 0;
    fsx.writeFileSync(file, 'CREWFLOW_AUDIT_SINK=stdout\nPUSH_ENABLED=false\n');
    assert.equal(gate.main(['--lint-env-file', 'runtime', file]), 0);
  } finally {
    console.log = original;
    fsx.rmSync(dir, { recursive: true, force: true });
  }
});

// Review of #97, finding J2-1 (reproduced by the reviewer): `PUSH_ENABLED=true # on` reaches the app as "true", so the
// lint must treat it as ON; quoted values likewise; garbage is refused (fail closed), never read as off.
test('J2-1: `--lint-env-file runtime` reads switches as Compose does: commented / quoted true = ON, garbage refused', { skip }, () => {
  const fsx = require('node:fs');
  const os = require('node:os');
  const pathx = require('node:path');
  const dir = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'owner-login-j2-1-'));
  const file = pathx.join(dir, 'runtime.env');
  const original = console.log;
  const lint = (line) => {
    const logs = [];
    console.log = (m) => logs.push(String(m));
    try {
      fsx.writeFileSync(file, `CREWFLOW_AUDIT_SINK=stdout\n${line}\n`);
      return { code: gate.main(['--lint-env-file', 'runtime', file]), out: logs.join('\n') };
    } finally {
      console.log = original;
    }
  };
  try {
    for (const line of ['PUSH_ENABLED=true # on', 'PUSH_ENABLED="true"', "PUSH_ENABLED='true' # on", 'export PUSH_ENABLED=true']) {
      const r = lint(line);
      assert.equal(r.code, 1, line);
      assert.match(r.out, /default: rab-api: PUSH_ENABLED=true needs WORKER_PUSH_DISPATCH_INTERVAL_SECONDS="300"/, line);
    }
    for (const line of ['PUSH_ENABLED=yes', 'PUSH_ENABLED=TRUE', 'PUSH_ENABLED="true', 'REALTIME_ENABLED=1']) {
      const r = lint(line);
      assert.equal(r.code, 1, line);
      assert.match(r.out, /_ENABLED: must be exactly true or false/, line);
    }
    assert.equal(lint('PUSH_ENABLED=false # off').code, 0);
    assert.equal(lint('REALTIME_ENABLED="false"').code, 0);
  } finally {
    console.log = original;
    fsx.rmSync(dir, { recursive: true, force: true });
  }
});

test('J2-1: the committed compose rendered with a commented runtime.env switch: Compose gives "true", the gate refuses', { skip }, () => {
  const on = renderModels([combo(DEF)], [], ['PUSH_ENABLED=true # on']);
  assert.equal(on[DEF].services['rab-api'].environment.PUSH_ENABLED, 'true'); // what the app really receives
  assertRefused(checkModel(on[DEF], combo(DEF)), /rab-api: PUSH_ENABLED=true needs WORKER_PUSH_DISPATCH_INTERVAL_SECONDS="300"/);
  // A compose value outside true/false is refused too (it would be read as off).
  assertRefused(problemsAfter(DEF, (s) => { for (const svc of APP) s[svc].environment.PUSH_ENABLED = 'yes'; }), /rab-api: PUSH_ENABLED must be exactly true or false/);
});

// Security review of PR #124 (MEDIUM): a re-added operations container under ANOTHER name and profile (`rab-maint`,
// `profiles: ["maint"]`, reading .env.ops) passed every gate. The FULL render now enables every profile, so the exact service
// list, the "has profiles" check and the separated-mode env-file sentinel all see it. This gate renders
// docker-compose.image.yml (+ its overrides) only; docker-compose.production.yml is covered by compose-one-image.cjs,
// compose-credential-isolation.cjs and staging/verify-image-compose.cjs, each with its own rendered "maint" test.
test('DENIAL (rendered): docker-compose.image.yml with a "maint"-profile service reading .env.ops fails', { skip }, () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const src = fs.readFileSync(gate.FILES.image, 'utf8');
  const weakened = src.replace(/\nnetworks:\n/, [
    '',
    '  rab-maint:',
    '    image: ${CREWFLOW_IMAGE_REPOSITORY:-adhin007/adolphus}@${CREWFLOW_IMAGE_TAG:?digest}',
    '    profiles: ["maint"]',
    '    env_file:',
    '      - .env.ops',
    '',
    'networks:',
    '',
  ].join('\n'));
  assert.notEqual(weakened, src, 'the fixture edit did not apply');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-login-maint-'));
  try {
    const copy = path.join(dir, 'docker-compose.image.yml');
    fs.writeFileSync(copy, weakened);
    const c = { name: 'maint', files: [copy], localDb: false, staging: false };
    const problems = checkModel(renderModels([c])[c.name], c);
    assertRefused(problems, /services are \[.*rab-maint.*\], expected \[db, db-setup, rab-api, rab-redis, rab-worker\]/);
    assertRefused(problems, /rab-maint: has profiles/);
    assertRefused(problems, /rab-maint: received a value from a separated-mode env file/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Security review L3: the password volume can be reached or shadowed other than through `volumes:`. Each fixture must fail.
const L3_FIXTURES = [
  ['volumes_from on rab-redis', (s) => { s['rab-redis'].volumes_from = ['db-setup']; }, /rab-redis: has volumes_from/],
  ['volumes_from on rab-api (even read-only)', (s) => { s['rab-api'].volumes_from = ['db-setup:ro']; }, /rab-api: has volumes_from/],
  ['a secret targeting the password file', (s) => { s['rab-api'].secrets = [{ source: 'x', target: '/run/crewflow/db-target/owner-password' }]; }, /rab-api: a secrets entry targets \/run\/crewflow/],
  ['a relative secret target climbing into /run/crewflow', (s) => { s['rab-worker'].secrets = [{ source: 'x', target: '../crewflow/db-ca/ca.crt' }]; }, /rab-worker: a secrets entry targets \/run\/crewflow/],
  ['a config under /run/crewflow', (s) => { s['db-setup'].configs = [{ source: 'x', target: '/run/crewflow/db-target/target.json' }]; }, /db-setup: a configs entry targets \/run\/crewflow/],
  ['a bind into Docker\'s volume store', (s) => { s['rab-redis'].volumes.push({ type: 'bind', source: '/var/lib/docker/volumes/crewflow_crewflow-db-target/_data', target: '/x', read_only: true }); }, /rab-redis: binds a path inside Docker's volume store/],
  ['a bind into the rootless volume store', (s) => { s['rab-redis'].volumes.push({ type: 'bind', source: '/home/u/.local/share/docker/volumes/v/_data', target: '/x', read_only: true }); }, /rab-redis: binds a path inside Docker's volume store/],
  ['a tmpfs over the password directory', (s) => { s['rab-api'].tmpfs = [...(s['rab-api'].tmpfs ?? []), '/run/crewflow/db-target:size=1m']; }, /rab-api: a tmpfs at \/run\/crewflow\/db-target/],
  ['a tmpfs on a non-normalised path', (s) => { s['rab-worker'].tmpfs = ['/run/crewflow//db-target/../db-target/x']; }, /rab-worker: a tmpfs at \/run\/crewflow\/db-target\/x/],
  ['a mount under the password directory via ..', (s) => { s['rab-redis'].volumes.push({ type: 'volume', source: 'rab-redis-data', target: '/run/crewflow/x/../db-target' }); }, /rab-redis: mounts something other than the crewflow-db-target volume at \/run\/crewflow\/db-target/],
  ['rab-redis as uid 1000', (s) => { s['rab-redis'].user = '1000:1000'; }, /rab-redis: user is "1000:1000", expected 999:<gid>/],
  ['rab-redis without a user', (s) => { delete s['rab-redis'].user; }, /rab-redis: user is "", expected 999:<gid>/],
];
test('DENIAL security review L3: volumes_from, secrets/configs under /run/crewflow, Docker-volume-store binds, tmpfs, rab-redis uid', { skip }, () => {
  for (const c of COMBOS) {
    for (const [label, mutate, pattern] of L3_FIXTURES) {
      assertRefused(problemsAfter(c.name, mutate), pattern);
      assert.ok(label);
    }
  }
});

// H250: the one-deploy rotation opt-in is retired (db-setup resets the derived crewflow_owner password itself when it does not
// log in); it renders nowhere, and is refused on every service.
test('H250: CREWFLOW_ROTATE_APP_PASSWORD is retired: it renders on no service (even set in compose.env) and is refused on every service', { skip }, () => {
  for (const c of COMBOS) {
    const m = fresh(c.name);
    assert.ok(!JSON.stringify(m).includes('CREWFLOW_ROTATE_APP_PASSWORD'), `${c.name}: rendered`);
    for (const svc of [SETUP, ...APP]) {
      for (const v of ['', '1']) assertRefused(problemsAfter(c.name, (s) => { s[svc].environment.CREWFLOW_ROTATE_APP_PASSWORD = v; }), new RegExp(`${svc}: (has|environment has) CREWFLOW_ROTATE_APP_PASSWORD \\(retired \\(H250`));
    }
  }
  const set = renderModels([combo(DEF)], ['CREWFLOW_ROTATE_APP_PASSWORD=1'])[DEF];
  assert.ok(!JSON.stringify(set).includes('CREWFLOW_ROTATE_APP_PASSWORD'));
  assertRefused(gate.lintEnvText('compose', 'CREWFLOW_ROTATE_APP_PASSWORD=1'), /^CREWFLOW_ROTATE_APP_PASSWORD: retired \(H250/);
});

