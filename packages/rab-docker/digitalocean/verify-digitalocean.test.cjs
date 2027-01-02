'use strict';
/**
 * Tests for verify-digitalocean.cjs (the DigitalOcean deployment shape; owner decisions 24, 25, 26, 53).
 *
 *   node --test packages/rab-docker/digitalocean/verify-digitalocean.test.cjs
 *
 * The lint and ACL cases need nothing. The rendered cases need `docker compose` (CLI only: `config` renders, nothing runs)
 * and skip without it locally; CI (ci-security.yaml, deployment-config) requires it. Every negative case changes ONE thing
 * and proves the gate refuses that specific weakening.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const v = require('./verify-digitalocean.cjs');

const skip = v.composeAvailable() ? false : 'docker compose is not available';
const assertRefused = (problems, pattern) => {
  assert.ok(problems.some((p) => pattern.test(p)), `expected a problem matching ${pattern}; got: ${problems.join(' | ') || '(none)'}`);
};
const read = (f) => fs.readFileSync(f, 'utf8');
const composeTemplate = () => v.materialise(read(v.TEMPLATES.compose));
const databaseTemplate = () => v.materialise(read(v.TEMPLATES.database));
const aclTemplate = () => v.materialise(read(v.TEMPLATES.acl));
/** Applies `fn` to the admin URL line only, PG_DATABASE_URL since H250 (the comments mention sslmode too). */
const adminLine = (text, fn) => text.split('\n').map((l) => (l.startsWith('PG_DATABASE_URL=') ? fn(l) : l)).join('\n');
/** A literal string as a regular expression (every metacharacter escaped). */
const reEscape = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Sets (or, with null, removes) KEY in env text. */
const withKey = (text, key, value) => {
  const lines = text.split('\n').filter((l) => !new RegExp(`^${reEscape(key)}=`).test(l));
  if (value !== null) lines.push(`${key}=${value}`);
  return `${lines.join('\n')}\n`;
};

let model;
const fresh = () => {
  model ??= v.render();
  return structuredClone(model);
};
const problemsAfter = (mutate) => {
  const m = fresh();
  mutate(m);
  return v.checkModel(m);
};

// ---------------------------------------------------------------------------------------------------------- templates

test('the committed DigitalOcean templates pass the DigitalOcean rules and the generic env-file lint', () => {
  assert.deepEqual(v.templateProblems(), []);
});

test('the templates hold no secret: every credential is a <placeholder>', () => {
  for (const f of [v.TEMPLATES.compose, v.TEMPLATES.database, v.TEMPLATES.runtime, v.TEMPLATES.acl]) {
    const text = read(f);
    assert.doesNotMatch(text, /#[0-9a-f]{64}\b/, `${path.basename(f)}: a real password hash`);
    for (const line of text.split('\n').filter((l) => /^[A-Z_]+=/.test(l))) {
      const [key, ...rest] = line.split('=');
      const value = rest.join('=');
      if (/PASSWORD|SECRET(?!S_DIR)|_KEY$|KEY_ID$/.test(key)) assert.match(value, /^<[a-z0-9-]+>$/, `${path.basename(f)}: ${key} is not a placeholder`);
      if (/:\/\/[^/@\s]+@/.test(value)) assert.match(value, /:\/\/[^:]+:<[a-z0-9-]+>@/, `${path.basename(f)}: ${key} carries a credential`);
    }
  }
});

test('the connection-budget constants match connection-budget.ts (the lint computes the same total as the API)', () => {
  const ts = read(path.resolve(__dirname, '../../rab-server/src/database/runtime/connection-budget.ts'));
  const num = (name) => Number(new RegExp(`export const ${name} = (\\d+);`).exec(ts)?.[1]);
  assert.equal(v.BUDGET.workerDirect, num('WORKER_DIRECT_POOL_MAX_BUDGET'));
  assert.equal(v.BUDGET.workerLocks, num('WORKER_SCAN_LOCK_CONNECTIONS') + num('WORKER_STORAGE_LOCK_CONNECTIONS'));
  assert.equal(v.BUDGET.workerDailyChecks, num('WORKER_DAILY_CHECK_CONNECTIONS'));
  assert.equal(v.BUDGET.apiHealthProbe, num('API_HEALTH_LOGIN_PROBE_CONNECTIONS'));
  assert.equal(v.BUDGET.bootProbes, num('BOOT_PROBE_ALLOWANCE'));
  assert.equal(v.BUDGET.apiPoolDefault, num('DEFAULT_API_POOL_MAX'));
  assert.equal(v.BUDGET.workerPoolDefault, num('DEFAULT_WORKER_POOL_MAX'));
  assert.equal(v.BUDGET.migrateDefault, num('DEFAULT_MIGRATE_CONNECTIONS'));
});

test('the DigitalOcean runtime template fits the 2 GiB plan: 40 of 47 connections', () => {
  const b = v.connectionBudget(v.digitalOceanRuntimeText());
  assert.equal(b.total, 40);
  assert.ok(b.total <= v.DO_PLAN_CONNECTIONS);
});

// --------------------------------------------------------------------------------------------------------- compose.env

test('compose.env: the pool port 25061 is refused in the admin URL (H250: PG_DATABASE_URL)', () => {
  const t = composeTemplate();
  assertRefused(v.lintComposeEnv(adminLine(t, (l) => l.replace(':25060/', ':25061/'))), /PG_DATABASE_URL: port 25061 is the connection POOL/);
  assertRefused(v.lintComposeEnv(adminLine(t, (l) => l.replace(':25060/', ':5432/'))), /PG_DATABASE_URL: must use the direct port 25060/);
});

test('compose.env: sslmode other than verify-full is refused (the generic gate would accept require / verify-ca)', () => {
  for (const mode of ['require', 'verify-ca', 'prefer', 'disable']) {
    assertRefused(v.lintComposeEnv(adminLine(composeTemplate(), (l) => l.replace('sslmode=verify-full', `sslmode=${mode}`))), /PG_DATABASE_URL: sslmode must be verify-full/);
  }
  assertRefused(v.lintComposeEnv(adminLine(composeTemplate(), (l) => l.replace('?sslmode=verify-full', ''))), /sslmode must be verify-full/);
});

test('compose.env: a host that is not DigitalOcean Managed PostgreSQL is refused', () => {
  assertRefused(v.lintComposeEnv(adminLine(composeTemplate(), (l) => l.replace(/@[^:]+:25060/, '@db.neon.example:25060'))), /PG_DATABASE_URL: the host is not a DigitalOcean/);
});

test('compose.env: the bundled db, a bundled password, defaultdb, a missing admin URL and a missing CA are refused', () => {
  assertRefused(v.lintComposeEnv(withKey(composeTemplate(), 'CREWFLOW_BUNDLED_DB', '1')), /CREWFLOW_BUNDLED_DB: must be 0/);
  assertRefused(v.lintComposeEnv(withKey(composeTemplate(), 'CREWFLOW_BUNDLED_DB', null)), /CREWFLOW_BUNDLED_DB: must be 0/);
  assertRefused(v.lintComposeEnv(withKey(composeTemplate(), 'PG_DATABASE_PASSWORD', 'x'.repeat(64))), /PG_DATABASE_PASSWORD: must not be set/);
  assertRefused(v.lintComposeEnv(adminLine(composeTemplate(), (l) => l.replace('25060/crewflow?', '25060/defaultdb?'))), /PG_DATABASE_URL: names defaultdb/);
  // A13: the CA path is committed by the override; the old operator key is refused, not silently ignored.
  assertRefused(v.lintComposeEnv(withKey(composeTemplate(), 'CREWFLOW_PG_CA_FILE', '/etc/crewflow/do-pg-ca.crt')), /CREWFLOW_PG_CA_FILE: not used on DigitalOcean/);
  // H250: the admin URL is REQUIRED (it is what db-setup sets the database up with).
  assertRefused(v.lintComposeEnv(withKey(composeTemplate(), 'PG_DATABASE_URL', null)), /PG_DATABASE_URL: missing/);
});

test('compose.env (H250): PG_DATABASE_URL is the cluster\'s admin URL, never crewflow_owner; the template\'s doadmin URL passes', () => {
  const t = composeTemplate();
  assert.deepEqual(v.lintComposeEnv(t), []);
  assert.match(t, /^PG_DATABASE_URL=postgresql:\/\/doadmin:/m, 'the template names the doadmin URL as PG_DATABASE_URL');
  assertRefused(v.lintComposeEnv(adminLine(t, (l) => l.replace('postgresql://doadmin:', 'postgresql://crewflow_owner:'))), /PG_DATABASE_URL: must be the cluster's admin login \(doadmin\), never crewflow_owner/);
  assertRefused(v.lintComposeEnv(adminLine(t, (l) => l.replace(/:[^:@/]+@/, ':@'))), /PG_DATABASE_URL: has no password/);
});

test('compose.env (H250): every retired database name is refused, whatever its value', () => {
  const t = composeTemplate();
  const admin = `postgresql://doadmin:${v.SENTINEL_ADMIN_PW}@${v.SENTINEL_HOST}:25060/crewflow?sslmode=verify-full`;
  for (const [key, value] of [
    ['PG_ADMIN_URL', admin], ['PG_ADMIN_DIRECT_URL', admin], ['PG_DATABASE_APP_PASSWORD', 'a'.repeat(64)],
    ['PG_DATABASE_HOST', v.SENTINEL_HOST], ['PG_DATABASE_PORT', '25060'], ['PG_DATABASE_NAME', 'crewflow'],
    ['CREWFLOW_ROTATE_APP_PASSWORD', '1'], ['CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS', '1200'], ['PG_DATABASE_ADMIN_URL', admin],
  ]) {
    assertRefused(v.lintComposeEnv(withKey(t, key, value)), new RegExp(`^${reEscape(key)}: must not be set`));
    assert.ok(!v.lintComposeEnv(withKey(t, key, value)).some((m) => m.includes(value)), `${key}: the message must not echo the value`);
  }
});

test('compose.env (H250): APP_SECRET is required here, 32+ characters without whitespace', () => {
  const t = composeTemplate();
  assertRefused(v.lintComposeEnv(withKey(t, 'APP_SECRET', null)), /APP_SECRET: missing/);
  assertRefused(v.lintComposeEnv(withKey(t, 'APP_SECRET', 'short-secret')), /APP_SECRET: must be at least 32 characters with no whitespace/);
  assertRefused(v.lintComposeEnv(withKey(t, 'APP_SECRET', `${'a'.repeat(20)} ${'b'.repeat(20)}`)), /APP_SECRET: must be at least 32 characters with no whitespace/);
  assert.deepEqual(v.lintComposeEnv(withKey(t, 'APP_SECRET', 'c'.repeat(32))), []);
});

test('database.env and runtime.env (H250): no APP_SECRET and no database URL or password', () => {
  const admin = `postgresql://doadmin:${v.SENTINEL_ADMIN_PW}@${v.SENTINEL_HOST}:25060/crewflow?sslmode=verify-full`;
  for (const [kind, lint, base] of [['database', v.lintDatabaseEnv, databaseTemplate()], ['runtime', v.lintRuntimeEnv, v.digitalOceanRuntimeText()]]) {
    assert.ok(!/^APP_SECRET=/m.test(base), `${kind}: the template text must not carry APP_SECRET`);
    assertRefused(lint(withKey(base, 'APP_SECRET', 'd'.repeat(64))), /APP_SECRET: move it to compose\.env/);
    assertRefused(lint(withKey(base, 'PG_DATABASE_URL', admin)), /PG_DATABASE_URL: never in/);
    assertRefused(lint(withKey(base, 'PG_ADMIN_URL', admin)), /PG_ADMIN_URL: never in/);
    assertRefused(lint(withKey(base, 'PG_DATABASE_APP_PASSWORD', 'a'.repeat(64))), /PG_DATABASE_APP_PASSWORD: never in/);
    assertRefused(lint(withKey(base, 'SOME_OTHER_URL', admin)), /SOME_OTHER_URL: holds a PostgreSQL URL/);
  }
});

test('compose.env: AI on and an open API bind are refused', () => {
  assertRefused(v.lintComposeEnv(withKey(composeTemplate(), 'AI_ENABLED', 'true')), /AI_ENABLED: AI stays off/);
  assertRefused(v.lintComposeEnv(withKey(composeTemplate(), 'CREWFLOW_API_BIND', '0.0.0.0')), /CREWFLOW_API_BIND: must be 127\.0\.0\.1/);
});

test('the CLI prints names and reasons, never a value', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'do-lint-'));
  try {
    const f = path.join(dir, 'compose.env');
    fs.writeFileSync(f, adminLine(composeTemplate(), (l) => l.replace('sslmode=verify-full', 'sslmode=require').replace(':25060/', ':25061/')));
    let out = '';
    try {
      execFileSync(process.execPath, [path.join(__dirname, 'verify-digitalocean.cjs'), '--lint-env-file', 'compose', f], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      assert.fail('the lint accepted a pool port and sslmode=require');
    } catch (e) {
      out = `${e.stdout ?? ''}${e.stderr ?? ''}`;
      assert.equal(e.status, 1);
    }
    assert.match(out, /FAIL/);
    assert.ok(!out.includes(v.SENTINEL_ADMIN_PW), 'the admin password was printed');
    assert.ok(!out.includes(v.SENTINEL_HOST), 'the database host was printed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------------------------ database / runtime

test('database.env: the CA path is committed (A13); another path, inline PEM, self-signed and defaultdb are refused', () => {
  assert.deepEqual(v.lintDatabaseEnv(databaseTemplate()), []);
  assert.ok(!/^PG_SSL_CA_CERT_PATH=/m.test(databaseTemplate()), 'the template must not set the committed CA path');
  assert.deepEqual(v.lintDatabaseEnv(withKey(databaseTemplate(), 'PG_SSL_CA_CERT_PATH', '/run/secrets/do-pg-ca.crt')), []);
  for (const stale of ['/run/crewflow/pg-ca.crt', '/etc/ssl/certs/ca-certificates.crt', '']) {
    assertRefused(v.lintDatabaseEnv(withKey(databaseTemplate(), 'PG_SSL_CA_CERT_PATH', stale)), /PG_SSL_CA_CERT_PATH: the DigitalOcean override commits \/run\/secrets\/do-pg-ca\.crt/);
  }
  assertRefused(v.lintDatabaseEnv(withKey(databaseTemplate(), 'PG_SSL_CA_CERT', '-----BEGIN CERTIFICATE-----')), /PG_SSL_CA_CERT: use the mounted file/);
  assertRefused(v.lintDatabaseEnv(withKey(databaseTemplate(), 'PG_SSL_ALLOW_SELF_SIGNED', 'true')), /never in production/);
  assertRefused(v.lintDatabaseEnv(withKey(databaseTemplate(), 'PG_EXPECTED_DATABASE_NAME', 'defaultdb')), /defaultdb/);
});

test('runtime.env: TRUSTED_PROXY_CIDRS is committed (H45): absent or exactly the fixed gateway', () => {
  const r = v.digitalOceanRuntimeText();
  assert.deepEqual(v.lintRuntimeEnv(r), []);
  assert.ok(!/^TRUSTED_PROXY_CIDRS=/m.test(r), 'the DigitalOcean runtime text must drop the generic TRUSTED_PROXY_CIDRS line');
  assert.deepEqual(v.lintRuntimeEnv(withKey(r, 'TRUSTED_PROXY_CIDRS', '172.16.30.1/32')), []);
  assertRefused(v.lintRuntimeEnv(withKey(r, 'TRUSTED_PROXY_CIDRS', '<edge-proxy-cidr>')), /TRUSTED_PROXY_CIDRS: must be exactly 172\.16\.30\.1\/32/);
  for (const bad of ['127.0.0.1/32', '172.16.30.0/24', '0.0.0.0/0', '172.16.30.1/32,10.0.0.1/32']) {
    assertRefused(v.lintRuntimeEnv(withKey(r, 'TRUSTED_PROXY_CIDRS', bad)), /TRUSTED_PROXY_CIDRS: must be exactly 172\.16\.30\.1\/32/);
  }
});

test('runtime.env: Redis without a password, as the default user, or not the compose service is refused', () => {
  const r = v.digitalOceanRuntimeText();
  assertRefused(v.lintRuntimeEnv(withKey(r, 'REDIS_URL', 'redis://rab-redis:6379')), /REDIS_URL: has no password/);
  assertRefused(v.lintRuntimeEnv(withKey(r, 'REDIS_URL', 'redis://:pw@rab-redis:6379')), /REDIS_URL: must log in as the ACL app user/);
  assertRefused(v.lintRuntimeEnv(withKey(r, 'REDIS_URL', 'redis://default:pw@rab-redis:6379')), /REDIS_URL: must log in as the ACL app user/);
  assertRefused(v.lintRuntimeEnv(withKey(r, 'REDIS_URL', 'redis://crewflow:pw@redis.example.com:6379')), /REDIS_URL: must name the compose service rab-redis/);
});

test('runtime.env: a budget above the 2 GiB plan, a second API or Worker, or a pool above its budget is refused', () => {
  const r = v.digitalOceanRuntimeText();
  assertRefused(v.lintRuntimeEnv(withKey(withKey(r, 'PG_EXPECTED_API_POOL_MAX', '20'), 'PG_POOL_MAX_CONNECTIONS', '20')), /connection budget: up to 51 connections, more than the 2 GiB plan's 47/);
  assertRefused(v.lintRuntimeEnv(withKey(r, 'PG_EXPECTED_API_INSTANCES', '2')), /PG_EXPECTED_API_INSTANCES: must be 1/);
  assertRefused(v.lintRuntimeEnv(withKey(r, 'PG_EXPECTED_WORKER_INSTANCES', '2')), /PG_EXPECTED_WORKER_INSTANCES: must be 1/);
  assertRefused(v.lintRuntimeEnv(withKey(r, 'PG_POOL_MAX_CONNECTIONS', '10')), /PG_POOL_MAX_CONNECTIONS: larger than PG_EXPECTED_API_POOL_MAX/);
  assertRefused(v.lintRuntimeEnv(withKey(r, 'PG_EXPECTED_WORKER_POOL_MAX', '8')), /must be 12/);
  assertRefused(v.lintRuntimeEnv(withKey(r, 'APP_URL', 'http://console.example.com')), /APP_URL: must be an https/);
});

// ---------------------------------------------------------------------------------------------------------- Redis ACL

test('runtime.env: an SMTP port DigitalOcean blocks (25, 465, 587), an unset port with SMTP, or EMAIL_SMTP_NO_TLS=true is refused', () => {
  const r = v.digitalOceanRuntimeText();
  assert.match(r, /^EMAIL_SMTP_PORT=2525$/m, 'the DigitalOcean template sets the non-blocked port');
  assert.deepEqual(v.lintRuntimeEnv(r), []);
  for (const port of ['25', '465', '587']) {
    assertRefused(v.lintRuntimeEnv(withKey(r, 'EMAIL_SMTP_PORT', port)), new RegExp(`EMAIL_SMTP_PORT: ${port} is blocked outbound on DigitalOcean droplets`));
  }
  assertRefused(v.lintRuntimeEnv(withKey(r, 'EMAIL_SMTP_PORT', null)), /EMAIL_SMTP_PORT: must be set with EMAIL_DRIVER=SMTP/);
  assertRefused(v.lintRuntimeEnv(withKey(r, 'EMAIL_SMTP_PORT', '')), /EMAIL_SMTP_PORT: must be set with EMAIL_DRIVER=SMTP/);
  assertRefused(v.lintRuntimeEnv(withKey(r, 'EMAIL_SMTP_PORT', '2525x')), /EMAIL_SMTP_PORT: must be a port number/);
  assertRefused(v.lintRuntimeEnv(withKey(r, 'EMAIL_SMTP_NO_TLS', 'true')), /EMAIL_SMTP_NO_TLS: must be unset or false/);
  assertRefused(v.lintRuntimeEnv(withKey(r, 'EMAIL_SMTP_NO_TLS', 'TRUE')), /EMAIL_SMTP_NO_TLS: must be unset or false/);
  assert.deepEqual(v.lintRuntimeEnv(withKey(r, 'EMAIL_SMTP_NO_TLS', 'false')), []);
  assert.deepEqual(v.lintRuntimeEnv(withKey(r, 'EMAIL_SMTP_PORT', '2587')), []);
  // RESEND sends over HTTPS: a leftover blocked port is not a problem, but EMAIL_SMTP_NO_TLS=true still is.
  const resend = withKey(withKey(r, 'EMAIL_DRIVER', 'RESEND'), 'EMAIL_SMTP_PORT', '587');
  assert.deepEqual(v.lintRuntimeEnv(resend), []);
  assertRefused(v.lintRuntimeEnv(withKey(resend, 'EMAIL_SMTP_NO_TLS', 'true')), /EMAIL_SMTP_NO_TLS: must be unset or false/);
});

test('ACL: the template passes; the default user must be ON with its own SHA-256 password', () => {
  assert.deepEqual(v.lintRedisAcl(aclTemplate()), []);
  const acl = aclTemplate();
  const def = (fn) => acl.split('\n').map((l) => (l.startsWith('user default ') ? fn(l) : l)).join('\n');
  assertRefused(v.lintRedisAcl(def((l) => l.replace(' on ', ' off '))), /user default: must be ON with a password/);
  assertRefused(v.lintRedisAcl(def((l) => l.replace(/#b{64}/, 'nopass'))), /user default: enabled without a password/);
  assertRefused(v.lintRedisAcl(def((l) => l.replace(/#b{64}/, '>plaintext'))), /a clear-text password/);
  assertRefused(v.lintRedisAcl(def((l) => l.replace(/#b{64}/, `#${'a'.repeat(64)}`))), /must not share the crewflow user's password/);
  assertRefused(v.lintRedisAcl(def((l) => l.replace(' -@dangerous', ''))), /exactly the crewflow user's command and key permissions/);
  assertRefused(v.lintRedisAcl(def((l) => l.replace(/ \+@all.*$/, ' -@all'))), /exactly the crewflow user's command and key permissions/);
  assertRefused(v.lintRedisAcl(acl.split('\n').filter((l) => !l.startsWith('user default ')).join('\n')), /user default: missing/);
  assertRefused(v.lintRedisAcl(def((l) => l.replace(/#b{64}/, '#BADHASH'))), /not 64 lower-case hex/);
});

test('ACL (owner decision 2026-12-19, R7 option a): both users must deny CLIENT SETINFO, after +@all; it is never granted', () => {
  const acl = aclTemplate();
  assert.ok(/-client\|setinfo$/m.test(acl), 'the template denies client|setinfo');
  const both = (fn) => acl.split('\n').map((l) => (/^user (default|crewflow) /.test(l) ? fn(l) : l)).join('\n');
  assertRefused(v.lintRedisAcl(both((l) => l.replace(' -client|setinfo', ''))), /user crewflow: -client\|setinfo is missing/);
  assertRefused(v.lintRedisAcl(both((l) => l.replace(' +@all', ' -client|setinfo +@all').replace(/ -client\|setinfo$/, ''))), /user crewflow: -client\|setinfo must come after \+@all/);
  assertRefused(v.lintRedisAcl(both((l) => l.replace(' -client|setinfo', ' +client|setinfo'))), /permission \+client\|setinfo is not allowed/);
});

test('ACL: the app user needs its password; only the PING-only health-check user may have none', () => {
  const acl = aclTemplate();
  assertRefused(v.lintRedisAcl(acl.replace(/user crewflow on #a{64}/, 'user crewflow on nopass')), /user crewflow: enabled without a password/);
  assertRefused(v.lintRedisAcl(acl.replace('user healthcheck on nopass resetkeys resetchannels -@all +ping', 'user healthcheck on nopass resetkeys resetchannels +@all')), /user healthcheck: must be PING-only/);
  assertRefused(v.lintRedisAcl(`${acl}\nuser extra on nopass ~* +@all\n`), /user extra: enabled without a password/);
  assertRefused(v.lintRedisAcl(`${acl}\nnot an acl line\n`), /not a "user <name> <rules>" line/);
});

// ------------------------------------------------------------------------------------------------- the rendered shape

test('the committed shape (image.yml + the DigitalOcean override) passes every check', { skip }, () => {
  assert.deepEqual(v.checkModel(fresh()), []);
});

test('the rendered shape: the bundled db off, isolation enforce, the fixed edge subnet, loopback-only API', { skip }, () => {
  const m = fresh();
  assert.equal(m.services.db.deploy.replicas, 0);
  for (const s of ['rab-api', 'rab-worker']) assert.equal(m.services[s].environment.CREWFLOW_RUNTIME_ISOLATION, 'enforce');
  assert.deepEqual(m.networks.default.ipam.config, [{ subnet: v.EDGE_SUBNET, gateway: v.EDGE_GATEWAY }]);
  assert.equal(m.services['rab-api'].ports[0].host_ip, '127.0.0.1');
  assert.equal(m.services['db-setup'].environment.CREWFLOW_BUNDLED_DB, '0');
});

test('H250: the admin URL is on db-setup only; rab-api / rab-worker pin "" and mount the hand-over read-only', { skip }, () => {
  const m = fresh();
  assert.match(m.services['db-setup'].environment.PG_DATABASE_URL, /^postgresql:\/\/doadmin:/);
  for (const s of ['rab-api', 'rab-worker']) {
    assert.equal(m.services[s].environment.PG_DATABASE_URL, '', s);
    assert.equal(m.services[s].environment.PG_ADMIN_URL, '', s);
    assert.ok(!/postgres(ql)?:\/\//.test(JSON.stringify(m.services[s])), `${s}: a postgres:// value`);
    assert.equal(m.services[s].environment.APP_SECRET, m.services['db-setup'].environment.APP_SECRET, s);
    assert.equal(m.services[s].depends_on['db-setup'].condition, 'service_completed_successfully', s);
  }
  assert.ok(!m.services['db-harden'], 'db-harden is merged into db-setup');
});

const WEAKENINGS = [
  ['the bundled db back on', (m) => { m.services.db.deploy.replicas = 1; }, /db: the bundled database must have 0 replicas/],
  ['isolation warn on rab-api', (m) => { m.services['rab-api'].environment.CREWFLOW_RUNTIME_ISOLATION = 'warn'; }, /rab-api: CREWFLOW_RUNTIME_ISOLATION must be enforce/],
  ['isolation removed on rab-worker', (m) => { delete m.services['rab-worker'].environment.CREWFLOW_RUNTIME_ISOLATION; }, /rab-worker: CREWFLOW_RUNTIME_ISOLATION must be enforce/],
  ['read_only dropped (OpenShip)', (m) => { delete m.services['rab-worker'].read_only; }, /rab-worker: read_only must be true/],
  ['user dropped (OpenShip)', (m) => { delete m.services['rab-api'].user; }, /rab-api: user must be a non-root numeric uid/],
  ['root user', (m) => { m.services['db-setup'].user = '0:0'; }, /db-setup: user must be a non-root numeric uid/],
  ['cap_drop dropped (OpenShip)', (m) => { delete m.services['rab-redis'].cap_drop; }, /rab-redis: cap_drop must include ALL/],
  ['cap_add', (m) => { m.services['rab-api'].cap_add = ['NET_RAW']; }, /rab-api: cap_add must be empty/],
  ['no-new-privileges dropped (OpenShip)', (m) => { delete m.services['db-setup'].security_opt; }, /db-setup: security_opt no-new-privileges is missing/],
  ['pids_limit dropped (OpenShip)', (m) => { delete m.services['rab-worker'].pids_limit; }, /rab-worker: pids_limit is missing/],
  ['mem_limit dropped', (m) => { delete m.services['rab-api'].mem_limit; }, /rab-api: mem_limit is missing/],
  ['worker tmpfs dropped (OpenShip)', (m) => { delete m.services['rab-worker'].tmpfs; }, /rab-worker: tmpfs \/tmp\/crewflow-jobs is missing/],
  ['env_file dropped (OpenShip)', (m) => { delete m.services['rab-api'].env_file; }, /rab-api: env_file database\.env is missing/],
  ['runtime.env reaches db-setup', (m) => { m.services['db-setup'].env_file.push({ path: '/etc/crewflow/secrets/runtime.env' }); }, /db-setup: env_file must be database\.env only/],
  ['depends_on condition dropped (OpenShip)', (m) => { m.services['rab-api'].depends_on['db-setup'] = {}; }, /rab-api: must wait for db-setup/],
  ['Worker beside a new API', (m) => { m.services['rab-worker'].depends_on['rab-api'].restart = false; }, /rab-worker: must wait for a healthy rab-api with restart: true/],
  ['privileged', (m) => { m.services['rab-api'].privileged = true; }, /rab-api: privileged/],
  ['host network', (m) => { m.services['rab-worker'].network_mode = 'host'; }, /rab-worker: network_mode host/],
  ['Docker socket', (m) => { m.services['rab-worker'].volumes.push({ type: 'bind', source: '/var/run/docker.sock', target: '/var/run/docker.sock', read_only: true }); }, /rab-worker: mounts the Docker socket/],
  ['unbounded logs', (m) => { m.services['rab-api'].logging = { driver: 'json-file' }; }, /rab-api: logs are not bounded/],
  ['API on every interface', (m) => { m.services['rab-api'].ports[0].host_ip = '0.0.0.0'; }, /rab-api: must publish exactly one port, on 127\.0\.0\.1/],
  ['Redis published', (m) => { m.services['rab-redis'].ports = [{ host_ip: '127.0.0.1', target: 6379, published: '6379' }]; }, /rab-redis: publishes a port/],
  ['OpenShip import guard removed', (m) => { m.services['rab-api'].volumes = m.services['rab-api'].volumes.filter((x) => x.type !== 'tmpfs'); }, /the OpenShip import guard\) is missing/],
  ['Redis without its ACL', (m) => { const c = m.services['rab-redis'].command; c.splice(c.indexOf('--aclfile'), 2); }, /rab-redis: --aclfile/],
  ['Redis ACL writable', (m) => { m.services['rab-redis'].volumes.find((x) => /acl/.test(x.target)).read_only = false; }, /rab-redis: the ACL file is not mounted read-only/],
  ['edge subnet removed', (m) => { delete m.networks.default.ipam; }, /network default: must have exactly subnet 172\.16\.30\.0\/24/],
  ['edge subnet changed', (m) => { m.networks.default.ipam.config[0].gateway = '172.16.30.254'; }, /network default: must have exactly subnet/],
  ['db network not internal', (m) => { m.networks['crewflow-db'].internal = false; }, /network crewflow-db is not internal/],
  ['admin URL on rab-api', (m) => { m.services['rab-api'].environment.PG_ADMIN_URL = 'postgresql://doadmin:x@h:25060/crewflow'; }, /rab-api: receives the database admin URL/],
  // H250 (owner condition b): no admin URL value reaches rab-api / rab-worker, by any name or route.
  ['admin URL as rab-worker\'s PG_DATABASE_URL', (m) => { m.services['rab-worker'].environment.PG_DATABASE_URL = m.services['db-setup'].environment.PG_DATABASE_URL; }, /rab-worker: PG_DATABASE_URL must be pinned ""/],
  ['admin URL under another name on rab-api', (m) => { m.services['rab-api'].environment.SOME_URL = m.services['db-setup'].environment.PG_DATABASE_URL; }, /rab-api: receives the database admin URL \(a postgres:\/\/ value/],
  ['PG_DATABASE_URL no longer pinned on rab-api', (m) => { delete m.services['rab-api'].environment.PG_DATABASE_URL; }, /rab-api: PG_DATABASE_URL must be pinned ""/],
  ['PG_ADMIN_URL no longer pinned on rab-worker', (m) => { delete m.services['rab-worker'].environment.PG_ADMIN_URL; }, /rab-worker: PG_ADMIN_URL must be pinned ""/],
  ['compose.env as an env_file of rab-api', (m) => { m.services['rab-api'].env_file.push({ path: '/etc/crewflow/compose.env' }); }, /rab-api: (names compose\.env as an env_file|env_file must be exactly database\.env and runtime\.env)/],
  ['compose.env as an env_file of db-setup', (m) => { m.services['db-setup'].env_file.push({ path: '/etc/crewflow/compose.env' }); }, /db-setup: names compose\.env as an env_file/],
  ['admin URL is crewflow_owner', (m) => { m.services['db-setup'].environment.PG_DATABASE_URL = m.services['db-setup'].environment.PG_DATABASE_URL.replace('//doadmin:', '//crewflow_owner:'); }, /db-setup PG_DATABASE_URL \(rendered\): must be the cluster's admin login/],
  ['admin URL missing on db-setup', (m) => { delete m.services['db-setup'].environment.PG_DATABASE_URL; }, /db-setup PG_DATABASE_URL \(rendered\): missing/],
  ['retired PG_ADMIN_URL with a value on db-setup', (m) => { m.services['db-setup'].environment.PG_ADMIN_URL = m.services['db-setup'].environment.PG_DATABASE_URL; }, /db-setup: has the retired PG_ADMIN_URL with a value/],
  ['retired PG_DATABASE_APP_PASSWORD on rab-api', (m) => { m.services['rab-api'].environment.PG_DATABASE_APP_PASSWORD = 'a'.repeat(64); }, /rab-api: has the retired PG_DATABASE_APP_PASSWORD with a value/],
  ['APP_SECRET missing on db-setup', (m) => { delete m.services['db-setup'].environment.APP_SECRET; }, /APP_SECRET: must be committed from compose\.env on db-setup, rab-api and rab-worker/],
  ['APP_SECRET differs on rab-worker', (m) => { m.services['rab-worker'].environment.APP_SECRET += 'x'; }, /APP_SECRET differs between db-setup, rab-api and rab-worker/],
  ['hand-over volume writable on rab-api', (m) => { m.services['rab-api'].volumes.find((x) => x.target === '/run/crewflow/db-target').read_only = false; }, /rab-api: must mount the crewflow-db-target volume READ-ONLY/],
  ['hand-over volume removed from rab-worker', (m) => { m.services['rab-worker'].volumes = m.services['rab-worker'].volumes.filter((x) => x.target !== '/run/crewflow/db-target'); }, /rab-worker: must mount the crewflow-db-target volume READ-ONLY/],
  ['hand-over volume read-only on db-setup', (m) => { m.services['db-setup'].volumes.find((x) => x.target === '/run/crewflow/db-target').read_only = true; }, /db-setup: must mount the crewflow-db-target volume read-write/],
  ['hand-over volume on rab-redis', (m) => { m.services['rab-redis'].volumes.push({ type: 'volume', source: 'crewflow-db-target', target: '/run/crewflow/db-target', read_only: true }); }, /rab-redis: mounts crewflow-db-target/],
  ['hand-over volume undeclared', (m) => { delete m.volumes['crewflow-db-target']; }, /volume crewflow-db-target: must be declared/],
  ['hand-over volume external', (m) => { m.volumes['crewflow-db-target'].external = true; }, /volume crewflow-db-target: must be project-scoped/],
  ['hand-over volume renamed onto another volume', (m) => { m.volumes['crewflow-db-target'].name = 'somebody-elses-volume'; }, /volume crewflow-db-target: has a name override/],
  ['hand-over volume on another driver', (m) => { m.volumes['crewflow-db-target'].driver = 'rexray/ebs'; }, /volume crewflow-db-target: has a non-local driver or driver options/],
  ['hand-over volume with driver options', (m) => { m.volumes['crewflow-db-target'].driver_opts = { type: 'none', o: 'bind', device: '/srv/x' }; }, /volume crewflow-db-target: has a non-local driver or driver options/],
  ['another volume aliasing the hand-over', (m) => { m.volumes.bk = { name: 'other-project_crewflow-db-target' }; }, /volume bk: is named like the crewflow-db-target hand-over/],
  ['Worker without the db-setup dependency', (m) => { delete m.services['rab-worker'].depends_on['db-setup']; }, /rab-worker: must wait for db-setup/],
  ['db-setup waits on db (no db container on DigitalOcean)', (m) => { m.services['db-setup'].depends_on = { db: { condition: 'service_healthy' } }; }, /db-setup: has depends_on/],
  ['db-setup restarts', (m) => { m.services['db-setup'].restart = 'unless-stopped'; }, /db-setup: restart must be "no"/],
  ['the API migrates again', (m) => { m.services['rab-api'].environment.DISABLE_DB_MIGRATIONS = 'false'; }, /rab-api: DISABLE_DB_MIGRATIONS must be "true"/],
  ['the API migrates on start', (m) => { m.services['rab-api'].environment.CREWFLOW_MIGRATE_ON_START = 'true'; }, /rab-api: CREWFLOW_MIGRATE_ON_START must not be "true"/],
  ['the provisioner-off health prefix comes back', (m) => { m.services['rab-worker'].healthcheck.test = ['CMD', 'env', 'CREWFLOW_PROVISIONER_ENABLED=false', 'node', '/opt/crewflow-bundle/worker-bundle-health.cjs']; }, /rab-worker: the health check still carries the retired CREWFLOW_PROVISIONER_ENABLED/],
  ['db-harden comes back', (m) => { m.services['db-harden'] = structuredClone(m.services['db-setup']); }, /services are \[/],
  ['cluster CA not mounted', (m) => { m.services['rab-worker'].volumes.find((x) => x.target === '/run/secrets/do-pg-ca.crt').source = '/dev/null'; }, /rab-worker: the cluster CA is not mounted/],
  ['cluster CA mount removed', (m) => { m.services['db-setup'].volumes = m.services['db-setup'].volumes.filter((x) => x.target !== '/run/secrets/do-pg-ca.crt'); }, /db-setup: the cluster CA is not mounted/],
  ['cluster CA writable', (m) => { m.services['rab-api'].volumes.find((x) => x.target === '/run/secrets/do-pg-ca.crt').read_only = false; }, /rab-api: the cluster CA is not mounted read-only/],
  ['cluster CA from outside the secret directory', (m) => { m.services['db-setup'].volumes.find((x) => x.target === '/run/secrets/do-pg-ca.crt').source = '/tmp/do-pg-ca.crt'; }, /db-setup: the cluster CA is not mounted/],
  ['CA path not the committed one', (m) => { m.services['rab-worker'].environment.PG_SSL_CA_CERT_PATH = '/run/crewflow/pg-ca.crt'; }, /rab-worker: PG_SSL_CA_CERT_PATH must be the committed/],
  ['CA path dropped', (m) => { delete m.services['db-setup'].environment.PG_SSL_CA_CERT_PATH; }, /db-setup: PG_SSL_CA_CERT_PATH must be the committed/],
  ['inline CA beside the file', (m) => { m.services['rab-api'].environment.PG_SSL_CA_CERT = '-----BEGIN CERTIFICATE-----'; }, /rab-api: PG_SSL_CA_CERT \(inline PEM\) must not be set/],
  ['a second CA at the generic path', (m) => { m.services['rab-api'].volumes.find((x) => x.target === '/run/crewflow/pg-ca.crt').source = '/etc/crewflow/other-ca.crt'; }, /rab-api: a second CA is mounted/],
  ['proxy trust widened on rab-api', (m) => { m.services['rab-api'].environment.TRUSTED_PROXY_CIDRS = '172.16.30.0/24'; }, /rab-api: TRUSTED_PROXY_CIDRS must be the committed 172\.16\.30\.1\/32/],
  ['proxy trust dropped on rab-worker', (m) => { delete m.services['rab-worker'].environment.TRUSTED_PROXY_CIDRS; }, /rab-worker: TRUSTED_PROXY_CIDRS must be the committed/],
  ['admin URL on the pool port', (m) => { m.services['db-setup'].environment.PG_DATABASE_URL = m.services['db-setup'].environment.PG_DATABASE_URL.replace(':25060/', ':25061/'); }, /port 25061 is the connection POOL/],
  ['admin URL with sslmode=require', (m) => { m.services['db-setup'].environment.PG_DATABASE_URL = m.services['db-setup'].environment.PG_DATABASE_URL.replace('verify-full', 'require'); }, /db-setup PG_DATABASE_URL \(rendered\): sslmode must be verify-full/],
  ['AI on', (m) => { m.services['rab-api'].environment.AI_ENABLED = 'true'; }, /rab-api: AI_ENABLED must stay false/],
  ['an extra service', (m) => { m.services.edge = structuredClone(m.services['rab-redis']); }, /services are \[/],
];

for (const [name, mutate, pattern] of WEAKENINGS) {
  test(`the rendered shape refuses: ${name}`, { skip }, () => assertRefused(problemsAfter(mutate), pattern));
}

/** Renders image.yml + the committed override + one more override file (a weakening a later edit could introduce). */
function renderWith(extraYaml, composeEnvText) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'do-weak-'));
  try {
    const f = path.join(dir, 'docker-compose.weak.yml');
    fs.writeFileSync(f, extraYaml);
    return v.render({ files: [v.IMAGE_FILE, v.DO_FILE, f], composeEnvText });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a later override that weakens isolation through Compose merging is refused', { skip }, () => {
  assertRefused(v.checkModel(renderWith('services:\n  rab-api:\n    environment:\n      CREWFLOW_RUNTIME_ISOLATION: warn\n')), /rab-api: CREWFLOW_RUNTIME_ISOLATION must be enforce/);
  assertRefused(v.checkModel(renderWith('services:\n  rab-worker:\n    read_only: false\n    cap_add: [SYS_ADMIN]\n')), /rab-worker: (read_only must be true|cap_add must be empty)/);
  assertRefused(v.checkModel(renderWith('services:\n  db:\n    deploy:\n      replicas: 1\n')), /db: the bundled database must have 0 replicas/);
});

test('a compose.env that forgets CREWFLOW_BUNDLED_DB=0 is refused by the rendered check too', { skip }, () => {
  const text = withKey(composeTemplate(), 'CREWFLOW_BUNDLED_DB', null);
  assertRefused(v.checkModel(v.render({ composeEnvText: text })), /db-setup: CREWFLOW_BUNDLED_DB must render 0/);
});

// ------------------------------------------------------------------------------- security review of #332 (fix round 1)

test('ACL (review LOW): both users at +@all, or anything re-added beyond info and the five client subcommands, is refused', () => {
  const acl = aclTemplate();
  const both = (fn) => acl.split('\n').map((l) => (/^user (default|crewflow) /.test(l) ? fn(l) : l)).join('\n');
  const allOnly = both((l) => l.replace(/ \+@all .*$/, ' +@all'));
  assertRefused(v.lintRedisAcl(allOnly), /user default: -@admin is missing/);
  assertRefused(v.lintRedisAcl(allOnly), /user crewflow: -@dangerous is missing/);
  assertRefused(v.lintRedisAcl(allOnly), /user crewflow: -flushall is missing/);
  assertRefused(v.lintRedisAcl(both((l) => `${l} +flushall`)), /permission \+flushall is not allowed/);
  assertRefused(v.lintRedisAcl(both((l) => `${l} +@admin`)), /permission \+@admin is not allowed/);
  assertRefused(v.lintRedisAcl(both((l) => `${l} +config|get`)), /permission \+config\|get is not allowed/);
  assertRefused(v.lintRedisAcl(both((l) => `${l} allcommands`)), /permission allcommands is not allowed/);
  assertRefused(v.lintRedisAcl(both((l) => `${l} %RW~*`)), /permission %RW~\* is not allowed/);
  // A denial placed before +@all is undone by it (rules apply left to right).
  assertRefused(v.lintRedisAcl(both((l) => l.replace(' -keys', '').replace(' +@all', ' -keys +@all'))), /-keys must come after \+@all/);
});

test('URLs (review LOW): a query key given twice is refused (sslmode=verify-full&sslmode=disable)', () => {
  const t = composeTemplate();
  assertRefused(v.lintComposeEnv(adminLine(t, (l) => `${l}&sslmode=disable`)), /PG_DATABASE_URL: the sslmode parameter appears more than once/);
});

test('the rendered shape refuses a duplicated sslmode in the admin URL', { skip }, () => {
  const dup = (m) => {
    m.services['db-setup'].environment.PG_DATABASE_URL += '&sslmode=disable';
  };
  assertRefused(problemsAfter(dup), /the sslmode parameter appears more than once/);
});

const caddyTemplate = () => read(v.TEMPLATES.caddyfile).replace(/<api-host>/g, 'api.example.com');

test('Caddyfile (review MEDIUM): the template passes; per-hostname AOP, require_and_verify and strict_sni_host are required', () => {
  assert.deepEqual(v.lintCaddyfile(caddyTemplate()), []);
  const c = caddyTemplate();
  // Directive lines only (the header comments mention the same words; comments are ignored by the lint).
  const pool = 'trust_pool file /etc/caddy/tls/crewflow-aop-ca.pem';
  assertRefused(v.lintCaddyfile(c.replace('\t\tstrict_sni_host on\n', '')), /strict_sni_host on is missing/);
  assertRefused(v.lintCaddyfile(c.replace('\t\tstrict_sni_host on', '\t\tstrict_sni_host insecure_off')), /strict_sni_host/);
  for (const mode of ['request', 'require', 'verify_if_given']) assertRefused(v.lintCaddyfile(c.replace('\t\t\tmode require_and_verify', `\t\t\tmode ${mode}`)), /mode must be exactly require_and_verify/);
  assertRefused(v.lintCaddyfile(c.replace(/\t\tclient_auth \{[\s\S]*?\n\t\t\}\n/, '')), /no client_auth/);
  assertRefused(v.lintCaddyfile(c.replace(pool, 'trust_pool file /etc/caddy/tls/cloudflare-origin-pull-ca.pem')), /named like Cloudflare's SHARED origin-pull CA/);
  assertRefused(v.lintCaddyfile(c.replace(pool, 'trust_pool file /etc/caddy/tls/origin_pull_ca.pem')), /SHARED origin-pull CA/);
  assertRefused(v.lintCaddyfile(c.replace(/trust_pool file \S+/, 'trust_pool inline {\n\t\t\t\ttrust_der x\n\t\t\t}')), /exactly one "trust_pool file <our CA>"/);
  assertRefused(v.lintCaddyfile(c.replace('reverse_proxy 127.0.0.1:3000', 'reverse_proxy 10.0.0.5:3000')), /reverse_proxy must target rab-api on loopback only/);
  assertRefused(v.lintCaddyfile(c.replace('redir https://{host}{uri} permanent', 'reverse_proxy 127.0.0.1:3000')), /proxies over plain HTTP/);
  assertRefused(v.lintCaddyfile(`${c}\n}`), /braces do not balance/);
});

test('Caddyfile (re-review LOW): only one https://<host> and one http://<host> site; reverse_proxy only in the mTLS block', () => {
  const c = caddyTemplate();
  const port80 = `${c}\n:80 {\n\treverse_proxy 127.0.0.1:3000\n}\n`;
  const bareHost = `${c}\nother.example.com {\n\treverse_proxy 127.0.0.1:3000\n}\n`;
  for (const text of [port80, bareHost]) {
    assertRefused(v.lintCaddyfile(text), /not exactly one https:\/\/<host> or http:\/\/<host>/);
    assertRefused(v.lintCaddyfile(text), /reverse_proxy outside the mTLS https:\/\/ site block/);
  }
  assertRefused(v.lintCaddyfile(c.replace('https://api.example.com {', 'https://api.example.com, https://other.example.com {')), /not exactly one https:\/\/<host>/);
  assertRefused(v.lintCaddyfile(`${c}\nhttps://second.example.com {\n\trespond 200\n}\n`), /more than one https:\/\/ or http:\/\/ site block/);
  assertRefused(v.lintCaddyfile(c.replace('\tabort @not_cloudflare\n', '\tabort @not_cloudflare\n\treverse_proxy 127.0.0.1:3000\n')), /reverse_proxy outside the mTLS https:\/\/ site block/);
});

test('ACL (re-review LOW): an extra enabled user, or ops switched on with more than -@all +ping +info, is refused', () => {
  const acl = aclTemplate();
  assertRefused(v.lintRedisAcl(`${acl}\nuser extra on #${'c'.repeat(64)} ~* +@all\n`), /user extra: an enabled user that is not one of default, crewflow, healthcheck, ops/);
  assertRefused(v.lintRedisAcl(acl.replace(/^user ops .*$/m, `user ops on #${'d'.repeat(64)} resetkeys ~* resetchannels +@all`)), /user ops: must be limited to -@all \+ping \+info/);
  assert.deepEqual(v.lintRedisAcl(acl.replace(/^user ops off resetpass/m, `user ops on #${'d'.repeat(64)}`)), []);
  assert.deepEqual(v.lintRedisAcl(`${acl}\nuser retired off resetpass resetkeys -@all\n`), []);
});

let opensslAvailable = true;
try {
  execFileSync('openssl', ['version'], { stdio: 'ignore' });
} catch {
  opensslAvailable = false;
}

test('Caddyfile trust pool: our CA passes; a Cloudflare-issued CA or a non-CA certificate is refused', { skip: opensslAvailable ? false : 'openssl is not available' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'do-aop-'));
  const cert = (name, subj, ca) => {
    const key = path.join(dir, `${name}.key`);
    const crt = path.join(dir, `${name}.crt`);
    const args = ['req', '-x509', '-new', '-nodes', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-keyout', key, '-out', crt, '-days', '2', '-subj', subj,
      '-addext', `basicConstraints=critical,CA:${ca ? 'TRUE' : 'FALSE'}`];
    execFileSync('openssl', args, { stdio: 'ignore', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
    return fs.readFileSync(crt, 'utf8');
  };
  const unreadable = () => {
    throw new Error('ENOENT');
  };
  try {
    assert.deepEqual(v.trustPoolPemProblems(cert('ours', '/CN=Crewflow AOP CA', true), 'site'), []);
    assertRefused(v.trustPoolPemProblems(cert('cf', '/O=Cloudflare, Inc./OU=Origin Pull/CN=origin-pull.cloudflare.net', true), 'site'), /Cloudflare-issued certificate/);
    assertRefused(v.trustPoolPemProblems(cert('leaf', '/CN=Crewflow AOP client', false), 'site'), /not a CA certificate/);
    assertRefused(v.trustPoolPemProblems('no certificate here', 'site'), /holds no certificate/);
    // Through the Caddyfile lint with a reader (what --lint-caddyfile does on the server).
    const ours = cert('ours2', '/CN=Crewflow AOP CA', true);
    assert.deepEqual(v.lintCaddyfile(caddyTemplate(), { readFile: () => ours }), []);
    assertRefused(v.lintCaddyfile(caddyTemplate(), { readFile: unreadable }), /trust pool file cannot be read/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Public test fixtures only (self-signed, keys discarded at generation, trusted nowhere): a CA and a leaf certificate.
const SENTINEL_CA = "-----BEGIN CERTIFICATE-----\nMIIB0jCCAXegAwIBAgIUAiIv1/1SPPuszdIeW4TYcXHzXA4wCgYIKoZIzj0EAwIw\nPTE7MDkGA1UEAwwyQ3Jld2Zsb3cgdGVzdCBmaXh0dXJlIERPIENBIChub3QgdHJ1\nc3RlZCBhbnl3aGVyZSkwIBcNMjYxMjI2MDkyMTExWhgPMjEyNjEyMDIwOTIxMTFa\nMD0xOzA5BgNVBAMMMkNyZXdmbG93IHRlc3QgZml4dHVyZSBETyBDQSAobm90IHRy\ndXN0ZWQgYW55d2hlcmUpMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEQgvKvJZj\n9fImyxJ/UDakYA038CJXXeKFG7xolF6kPRmnBsa1AZLpNx2cNertXBVqXfhaIoDE\nQrSbcIzJ3R7D3KNTMFEwHQYDVR0OBBYEFDF3nYCRPeoynjr780ZJIYxVhuJ1MB8G\nA1UdIwQYMBaAFDF3nYCRPeoynjr780ZJIYxVhuJ1MA8GA1UdEwEB/wQFMAMBAf8w\nCgYIKoZIzj0EAwIDSQAwRgIhALodAW8spTY0Vm8njCao65OiIJq4X8LXhN8UUO/5\nNysvAiEA1haHJIYHNAfvY6UdXcM7TLXisRcXimlk8JJWIMXnGMQ=\n-----END CERTIFICATE-----\n";
const LEAF_CERT = "-----BEGIN CERTIFICATE-----\nMIIBnjCCAUSgAwIBAgIUXfc5b+iObOwxQHsP5sMX7AoKNTMwCgYIKoZIzj0EAwIw\nJTEjMCEGA1UEAwwaQ3Jld2Zsb3cgdGVzdCBmaXh0dXJlIGxlYWYwIBcNMjYxMjI2\nMDkyMTExWhgPMjEyNjEyMDIwOTIxMTFaMCUxIzAhBgNVBAMMGkNyZXdmbG93IHRl\nc3QgZml4dHVyZSBsZWFmMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEMyosSQAw\nDkyjxRRFiDEbZn55uokWWLTZVzeRMFMjjBw0WPQITt/MtX5CgDgqbIWwTA/ba7Uv\nWMCT9Yyq7M1EQKNQME4wHQYDVR0OBBYEFBPuNSnCMfuIrfLZJJjwVKKwScUSMB8G\nA1UdIwQYMBaAFBPuNSnCMfuIrfLZJJjwVKKwScUSMAwGA1UdEwEB/wQCMAAwCgYI\nKoZIzj0EAwIDSAAwRQIhALtOiXNPp91QKOO5eqDgX4QqhJb7OHAdJM5uC1OWlfnn\nAiBask98jeWE36hc9PQBlW42T9usYgOawwm5ux6shYwF9A==\n-----END CERTIFICATE-----\n";

/** A server-shaped /etc/crewflow in a temp dir: compose.env + secrets, from the templates; `runtimeEdit` changes runtime.env. */
function serverDir(runtimeEdit = (r) => r) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'do-env-'));
  const secrets = path.join(dir, 'secrets');
  fs.mkdirSync(secrets);
  fs.writeFileSync(path.join(secrets, 'database.env'), databaseTemplate());
  fs.writeFileSync(path.join(secrets, 'runtime.env'), runtimeEdit(v.digitalOceanRuntimeText()));
  fs.writeFileSync(path.join(secrets, 'redis-users.acl'), aclTemplate());
  fs.writeFileSync(path.join(secrets, 'do-pg-ca.crt'), SENTINEL_CA);
  const compose = withKey(composeTemplate(), 'CREWFLOW_SECRETS_DIR', secrets.split(path.sep).join('/'));
  fs.writeFileSync(path.join(dir, 'compose.env'), compose);
  return { dir, compose, composeFile: path.join(dir, 'compose.env') };
}

test('--environment (review LOW) lints database.env, runtime.env and the ACL under CREWFLOW_SECRETS_DIR', () => {
  const good = serverDir();
  const bad = serverDir((r) => withKey(r, 'TRUSTED_PROXY_CIDRS', '0.0.0.0/0'));
  try {
    for (const [, problems] of v.environmentFileProblems(good.compose)) assert.deepEqual(problems, []);
    assertRefused(v.environmentFileProblems(bad.compose).flatMap(([, p]) => p), /TRUSTED_PROXY_CIDRS: must be exactly 172\.16\.30\.1\/32/);
    fs.rmSync(path.join(good.dir, 'secrets', 'redis-users.acl'));
    assertRefused(v.environmentFileProblems(good.compose).flatMap(([, p]) => p), /redis-users\.acl: cannot read it/);
    assertRefused(v.environmentFileProblems(withKey(good.compose, 'CREWFLOW_SECRETS_DIR', 'relative/dir')).flatMap(([, p]) => p), /CREWFLOW_SECRETS_DIR: missing or not an absolute path/);
  } finally {
    fs.rmSync(good.dir, { recursive: true, force: true });
    fs.rmSync(bad.dir, { recursive: true, force: true });
  }
});

test('--environment fails (exit 1) on a bad TRUSTED_PROXY_CIDRS and passes on the templates', { skip }, () => {
  const run = (composeFile) => {
    try {
      execFileSync(process.execPath, [path.join(__dirname, 'verify-digitalocean.cjs'), '--environment', '--env-file', composeFile], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { status: 0, out: '' };
    } catch (e) {
      return { status: e.status, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
    }
  };
  const good = serverDir();
  const bad = serverDir((r) => withKey(r, 'TRUSTED_PROXY_CIDRS', '172.16.30.0/24'));
  try {
    assert.equal(run(good.composeFile).status, 0);
    const r = run(bad.composeFile);
    assert.equal(r.status, 1);
    assert.match(r.out, /FAIL runtime\.env .*TRUSTED_PROXY_CIDRS/);
    assert.ok(!r.out.includes(v.SENTINEL_ADMIN_PW), 'a value was printed');
  } finally {
    fs.rmSync(good.dir, { recursive: true, force: true });
    fs.rmSync(bad.dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------- A13 / H45 (owner answers 2026-12-26)

test('A13: the committed overlay mounts the cluster CA read-only at /run/secrets/do-pg-ca.crt on the three services', { skip }, () => {
  const m = fresh();
  for (const name of ['db-setup', 'rab-api', 'rab-worker']) {
    const s = m.services[name];
    assert.equal(s.environment.PG_SSL_CA_CERT_PATH, v.PG_CA_TARGET, name);
    const ca = s.volumes.find((x) => x.target === v.PG_CA_TARGET);
    assert.ok(ca && ca.read_only === true && /\/do-pg-ca\.crt$/.test(String(ca.source).replace(/\\/g, '/')), name);
  }
});

test('H45: the committed overlay trusts only the Docker gateway on rab-api and rab-worker, whatever runtime.env says', { skip }, () => {
  const m = fresh();
  for (const name of ['rab-api', 'rab-worker']) assert.equal(m.services[name].environment.TRUSTED_PROXY_CIDRS, v.TRUSTED_PROXY, name);
});

test('A13: --environment requires the CA file in the secret directory, a certificate and never a key', () => {
  assert.deepEqual(v.caFileProblems(SENTINEL_CA), []);
  assertRefused(v.caFileProblems(null), /do-pg-ca\.crt: cannot read it/);
  assertRefused(v.caFileProblems('not a cert'), /do-pg-ca\.crt: not a PEM certificate/);
  assertRefused(v.caFileProblems('-----BEGIN CERTIFICATE-----\nU0VOVElORUw=\n-----END CERTIFICATE-----\n'), /a certificate does not parse/);
  assertRefused(v.caFileProblems(LEAF_CERT), /is not a CA certificate/);
  assertRefused(v.caFileProblems(`${SENTINEL_CA}${LEAF_CERT}`), /is not a CA certificate/);
  assertRefused(v.caFileProblems(`${SENTINEL_CA}-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\n`), /holds a private key/);
  const d = serverDir();
  try {
    for (const [, problems] of v.environmentFileProblems(d.compose)) assert.deepEqual(problems, []);
    fs.rmSync(path.join(d.dir, 'secrets', 'do-pg-ca.crt'));
    assertRefused(v.environmentFileProblems(d.compose).flatMap(([, p]) => p), /do-pg-ca\.crt: cannot read it/);
  } finally {
    fs.rmSync(d.dir, { recursive: true, force: true });
  }
});
