'use strict';
// Self-tests for compose-one-image.cjs: the denial cases first (owner decision 2026-11-11, "deploy exactly like Twenty").
//   node --test packages/rab-docker/scripts/compose-one-image.test.cjs
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { checkModel, checkRedisPrivate, render, DEPLOY_COMBOS, REDIS_ONLY_COMBOS } = require('./compose-one-image.cjs');
const { waitWrapperScript, WAIT_SECONDS_EXPR } = require('./db-setup-wait.cjs');

const IMG = '${CREWFLOW_IMAGE_REPOSITORY:-adhin007/adolphus}@${CREWFLOW_IMAGE_TAG:?CREWFLOW_IMAGE_TAG must be a digest}';
const TARGET = (ro) => ({ type: 'volume', source: 'crewflow-db-target', target: '/run/crewflow/db-target', ...(ro ? { read_only: true } : {}) });

// H250 (owner decision 2027-01-02, the Twenty Helm way): ONE start-up job. db-setup starts as exactly ./db-setup.sh (its own
// bounded wait, no depends_on), writes the credential-free hand-over to crewflow-db-target (read-write); rab-api and rab-worker
// wait for it (service_completed_successfully) and mount the hand-over read-only; the API never migrates; no db-harden.
function good() {
  return {
    name: 'fixture',
    services: {
      'rab-redis': { image: 'redis@sha256:x' },
      db: { image: `\${CREWFLOW_POSTGRES_IMAGE:-postgres@sha256:${'f9'.repeat(32)}}` },
      'rab-api': {
        image: IMG,
        entrypoint: ['./api-prestart.sh'],
        environment: { DISABLE_DB_MIGRATIONS: 'true' },
        depends_on: { 'rab-redis': { condition: 'service_healthy' }, 'db-setup': { condition: 'service_completed_successfully', restart: true } },
        stop_grace_period: '40s',
        volumes: [TARGET(true)],
      },
      'db-setup': {
        image: IMG,
        entrypoint: ['./db-setup.sh'],
        environment: { CREWFLOW_DB_WAIT_SECONDS: WAIT_SECONDS_EXPR },
        volumes: [TARGET(false)],
      },
      'rab-worker': {
        image: IMG,
        entrypoint: ['./worker-start.sh'],
        environment: { DISABLE_DB_MIGRATIONS: 'true', DISABLE_CRON_JOBS_REGISTRATION: 'true' },
        depends_on: {
          'rab-redis': { condition: 'service_healthy' },
          'rab-api': { condition: 'service_healthy', restart: true },
          'db-setup': { condition: 'service_completed_successfully', restart: true },
        },
        volumes: [TARGET(true)],
      },
    },
    volumes: { 'crewflow-db-target': {} },
  };
}
const refused = (model, re) => {
  const problems = checkModel(model, 'fixture');
  assert.ok(problems.some((p) => re.test(p)), `expected a problem matching ${re}, got: ${JSON.stringify(problems)}`);
};

test('the committed shape passes', () => {
  assert.deepEqual(checkModel(good(), 'fixture'), []);
});

test('DENIAL: separate image variables for the API and the Worker', () => {
  const m = good();
  m.services['rab-worker'].image = '${CREWFLOW_IMAGE_REPOSITORY:-adhin007/adolphus}@${CREWFLOW_WORKER_IMAGE_TAG}';
  refused(m, /rab-worker: image differs from rab-api/);
  refused(m, /CREWFLOW_WORKER_IMAGE_TAG/);
});

test('DENIAL: a separate API tag variable (an API-only deploy path)', () => {
  const m = good();
  m.services['rab-api'].image = 'adhin007/adolphus@${CREWFLOW_API_IMAGE_TAG}';
  refused(m, /rab-api: image must be/);
  refused(m, /image differs from rab-api/);
});

test('DENIAL: a plain tag instead of a digest', () => {
  const m = good();
  for (const n of ['rab-api', 'rab-worker']) m.services[n].image = 'adhin007/adolphus:${CREWFLOW_IMAGE_TAG}';
  refused(m, /rab-api: image must be/);
});

test('DENIAL: a hard-coded image (no variable) on one service', () => {
  const m = good();
  m.services['rab-worker'].image = `adhin007/adolphus@sha256:${'a'.repeat(64)}`;
  refused(m, /rab-worker: image must be/);
});

test('DENIAL: a rab-ops service is present (removed in rab-ops removal PR 2; it must not come back)', () => {
  // Even on the identical image and with no profile, the service itself is refused.
  const m = good();
  m.services['rab-ops'] = { image: IMG };
  refused(m, /rab-ops: service must not exist/);
  // ...and the old shape (the ops profile) is refused on both counts.
  m.services['rab-ops'] = { image: IMG, profiles: ['ops'] };
  refused(m, /rab-ops: service must not exist/);
  refused(m, /rab-ops: an "ops" profile service must not exist/);
});

test('DENIAL: any service under an "ops" profile, whatever its name', () => {
  const m = good();
  m.services['operations'] = { image: IMG, profiles: ['ops'] };
  refused(m, /operations: an "ops" profile service must not exist/);
});

test('DENIAL: a build section on a deploy service', () => {
  const m = good();
  m.services['rab-api'].build = { context: '../..', dockerfile: 'packages/rab-docker/rab/Dockerfile' };
  refused(m, /rab-api: has a build section/);
});

test('DENIAL: the Worker does not wait for a healthy API', () => {
  const m = good();
  m.services['rab-worker'].depends_on['rab-api'] = { condition: 'service_started', restart: true };
  refused(m, /depend on rab-api with condition service_healthy/);
  delete m.services['rab-worker'].depends_on['rab-api'];
  refused(m, /depend on rab-api with condition service_healthy/);
});

test('DENIAL: no restart: true (an old Worker could run beside a new API)', () => {
  const m = good();
  delete m.services['rab-worker'].depends_on['rab-api'].restart;
  refused(m, /restart: true/);
});

test('DENIAL: the Worker does not wait for a healthy Redis', () => {
  const m = good();
  delete m.services['rab-worker'].depends_on['rab-redis'];
  refused(m, /rab-redis/);
});

test('DENIAL: the API waits for the Worker (wrong order)', () => {
  const m = good();
  m.services['rab-api'].depends_on['rab-worker'] = { condition: 'service_started' };
  refused(m, /must not depend on rab-worker/);
});

test('DENIAL: the API does not migrate, or carries the Worker-only switches', () => {
  const m = good();
  m.services['rab-api'].environment = { CREWFLOW_MIGRATE_ON_START: 'false', DISABLE_CRON_JOBS_REGISTRATION: 'true' };
  refused(m, /CREWFLOW_MIGRATE_ON_START/);
  refused(m, /rab-api: DISABLE_CRON_JOBS_REGISTRATION must not be set/);
});

test('DENIAL: the Worker migrates or registers schedulers', () => {
  const m = good();
  m.services['rab-worker'].environment = { DISABLE_DB_MIGRATIONS: 'false' };
  refused(m, /rab-worker: DISABLE_DB_MIGRATIONS must be "true"/);
  refused(m, /rab-worker: DISABLE_CRON_JOBS_REGISTRATION must be "true"/);
});

test('DENIAL: the API stop window below 40 s', () => {
  const m = good();
  m.services['rab-api'].stop_grace_period = '35s';
  refused(m, /stop_grace_period below 40s/);
});

// X1.6 (owner decision 2026-11-12): Redis is protected by the private Compose network only, as in Twenty's
// packages/twenty-docker/docker-compose.yml (its `redis` service has no ports and no password). No deploy file may make it
// reachable from the host, in either port syntax, and a loopback bind is no exception.
const SHORT_PORTS = ['6379:6379', '127.0.0.1:6379:6379', '6379', '${CREWFLOW_REDIS_BIND:-127.0.0.1}:6379:6379', '0.0.0.0:16379:6379/tcp'];
const LONG_PORTS = [
  { mode: 'ingress', protocol: 'tcp', target: 6379, published: '6379' },
  { mode: 'ingress', protocol: 'tcp', target: 6379, published: '6379', host_ip: '127.0.0.1' },
  { mode: 'ingress', protocol: 'tcp', target: 6379 }, // no published port: Docker picks a random host port
];
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('X1.6: an empty ports list (e.g. `ports: !reset []`) on rab-redis passes', () => {
  const m = good();
  m.services['rab-redis'].ports = [];
  assert.deepEqual(checkModel(m, 'fixture'), []);
});

for (const entry of SHORT_PORTS) {
  test(`DENIAL (X1.6): rab-redis publishes a port, short syntax "${entry}"`, () => {
    const m = good();
    m.services['rab-redis'].ports = [entry];
    refused(m, new RegExp(`rab-redis: publishes a port \\(short syntax "${escapeRe(entry)}"\\)`));
  });
}

for (const entry of LONG_PORTS) {
  test(`DENIAL (X1.6): rab-redis publishes a port, long syntax ${JSON.stringify(entry)}`, () => {
    const m = good();
    m.services['rab-redis'].ports = [entry];
    refused(m, /rab-redis: publishes a port \(long syntax target 6379 -> /);
  });
}

test('DENIAL (X1.6): every published Redis port is reported, not only the first', () => {
  const m = good();
  m.services['rab-redis'].ports = ['6379:6379', LONG_PORTS[0]];
  const problems = checkModel(m, 'fixture').filter((p) => /rab-redis: publishes a port/.test(p));
  assert.equal(problems.length, 2, JSON.stringify(problems));
});

test('DENIAL (X1.6): rab-redis declares expose', () => {
  const m = good();
  m.services['rab-redis'].expose = ['6379'];
  refused(m, /rab-redis: declares expose \(6379\)/);
});

test('DENIAL (X1.6): rab-redis on the host network, or in another container\'s namespace', () => {
  for (const mode of ['host', 'service:rab-api', 'container:other']) {
    const m = good();
    m.services['rab-redis'].network_mode = mode;
    refused(m, new RegExp(`rab-redis: sets network_mode "${escapeRe(mode)}"`));
  }
});

test('DENIAL (X1.6): a renamed or second Redis gets the same rule (matched by name or image)', () => {
  const byImage = good();
  byImage.services.cache = { image: 'redis:7-alpine', ports: ['6380:6379'] };
  refused(byImage, /cache: publishes a port/);
  const byVariable = good();
  byVariable.services.cache = { image: '${CREWFLOW_REDIS_IMAGE:?pinned}', ports: [{ target: 6379, published: '6380' }] };
  refused(byVariable, /cache: publishes a port/);
  const byName = good();
  byName.services['redis-sessions'] = { image: 'valkey/valkey:8', expose: ['6379'] };
  refused(byName, /redis-sessions: declares expose/);
});

test('X1.6: the rule leaves rab-api\'s loopback port alone (only Redis is in scope)', () => {
  const m = good();
  m.services['rab-api'].ports = ['127.0.0.1:3000:3000'];
  assert.deepEqual(checkModel(m, 'fixture'), []);
});

test('DENIAL (X1.6): rab-redis missing (the rule must have something to check)', () => {
  const m = good();
  delete m.services['rab-redis'];
  refused(m, /rab-redis is missing/);
  assert.ok(checkRedisPrivate({ services: {} }, 'local-build').some((p) => /rab-redis is missing/.test(p)));
});

test('X1.6: checkRedisPrivate (the Redis-only rule for docker-compose.local-build.yml) refuses ports and ignores build sections', () => {
  const model = { services: { 'rab-redis': { image: 'redis:7-alpine', ports: ['6379:6379'] }, 'rab-api': { build: { context: '.' } } } };
  const problems = checkRedisPrivate(model, 'local-build');
  assert.equal(problems.length, 1, JSON.stringify(problems));
  assert.match(problems[0], /^local-build: rab-redis: publishes a port \(short syntax "6379:6379"\)/);
});

test('DENIAL (X1.6): host networking through `networks:` (list or map form), resolved in the top-level networks', () => {
  const byName = good();
  byName.services['rab-redis'].networks = ['hostnet'];
  byName.networks = { hostnet: { external: true, name: 'host' } };
  refused(byName, /rab-redis: joins network "hostnet", which is the host network/);
  const bareHost = good();
  bareHost.services['rab-redis'].networks = { host: null };
  refused(bareHost, /rab-redis: joins network "host", which is the host network/);
  for (const driver of ['host', 'macvlan', 'ipvlan']) {
    const m = good();
    m.services['rab-redis'].networks = { default: null, lan: null };
    m.networks = { default: { name: 'p_default' }, lan: { driver, name: 'p_lan' } };
    refused(m, new RegExp(`rab-redis: joins network "lan" with driver ${driver}`));
  }
});

test('X1.6: a private bridge network (the default, or a named bridge / overlay) passes', () => {
  const m = good();
  m.services['rab-redis'].networks = { default: null, backend: null, swarm: null };
  m.networks = { default: { name: 'p_default' }, backend: { driver: 'bridge', name: 'p_backend', internal: true }, swarm: { driver: 'overlay' } };
  assert.deepEqual(checkModel(m, 'fixture'), []);
});

test('DENIAL (X1.6): a Redis without "redis" in its name or image is found by command, entrypoint, health check or REDIS_URL', () => {
  const byCommand = good();
  byCommand.services['kv-cache'] = { image: `registry.example.com/team/kv@sha256:${'0'.repeat(64)}`, command: ['redis-server', '--port', '6379'], ports: ['6380:6379'] };
  refused(byCommand, /kv-cache: publishes a port/);
  const byEntrypoint = good();
  byEntrypoint.services.kv = { image: '${CACHE_IMAGE:?}', entrypoint: 'redis-server /etc/kv.conf', expose: ['6379'] };
  refused(byEntrypoint, /kv: declares expose/);
  const byHealthcheck = good();
  byHealthcheck.services.kv = { image: '${CACHE_IMAGE:?}', healthcheck: { test: ['CMD', 'redis-cli', 'ping'] }, network_mode: 'host' };
  refused(byHealthcheck, /kv: sets network_mode "host"/);
  for (const url of ['redis://cache:6379', 'rediss://cache:6380/0']) {
    const byUrl = good();
    byUrl.services['rab-worker'].environment = { ...byUrl.services['rab-worker'].environment, REDIS_URL: url };
    byUrl.services.cache = { image: '${CACHE_IMAGE:?}', ports: [{ target: 6379, published: '6380' }] };
    refused(byUrl, /cache: publishes a port/);
  }
  // Array-form environment is read too.
  const byArrayEnv = good();
  byArrayEnv.services['rab-api'].environment = ['CREWFLOW_MIGRATE_ON_START=true', 'REDIS_URL=redis://cache:6379'];
  byArrayEnv.services.cache = { image: '${CACHE_IMAGE:?}', ports: ['6380:6379'] };
  refused(byArrayEnv, /cache: publishes a port/);
});

test('X1.6: an uncommitted or unparsable REDIS_URL names no service (no false positive on the app itself)', () => {
  const m = good();
  m.services['rab-api'].environment = { ...m.services['rab-api'].environment, REDIS_URL: '${REDIS_URL:?}' };
  m.services['rab-api'].ports = ['127.0.0.1:3000:3000'];
  assert.deepEqual(checkModel(m, 'fixture'), []);
});

test('DENIAL (X1.6): another service in a Redis network namespace (network_mode service:<redis>)', () => {
  const m = good();
  m.services.sidecar = { image: 'alpine', network_mode: 'service:rab-redis', ports: ['6379:6379'] };
  refused(m, /sidecar: sets network_mode "service:rab-redis"/);
  const other = good();
  other.services.sidecar = { image: 'alpine', network_mode: 'service:rab-api' };
  assert.deepEqual(checkModel(other, 'fixture'), []);
});

function dockerCompose() {
  try {
    execFileSync('docker', ['compose', 'version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('DENIAL (rendered): a real compose file with two image variables fails the CLI', { skip: !dockerCompose() && 'docker compose not available' }, () => {
  // The CLI renders the committed files; prove the rendered path catches a real file by checking one directly.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-image-'));
  try {
    const file = path.join(dir, 'c.yml');
    fs.writeFileSync(file, [
      'services:',
      '  rab-redis: { image: redis }',
      '  rab-api: { image: "r@${CREWFLOW_API_IMAGE_TAG}", stop_grace_period: 40s, environment: { CREWFLOW_MIGRATE_ON_START: "true" } }',
      '  rab-worker:',
      '    image: "r@${CREWFLOW_WORKER_IMAGE_TAG}"',
      '    environment: { DISABLE_DB_MIGRATIONS: "true", DISABLE_CRON_JOBS_REGISTRATION: "true" }',
      '    depends_on: { rab-api: { condition: service_healthy, restart: true }, rab-redis: { condition: service_healthy } }',
      '',
    ].join('\n'));
    const out = execFileSync('docker', ['compose', '--project-directory', dir, '-f', file, 'config', '--no-interpolate', '--format', 'json'], { encoding: 'utf8' });
    refused(JSON.parse(out), /rab-worker: image differs from rab-api/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// X1.6, rendered: an overlay on the REAL committed files, in both port syntaxes, through the same `docker compose config
// --no-interpolate` the CLI runs. Proves the gate refuses a real edit that publishes Redis, for
// docker-compose.production.yml (whose Redis has no password) and docker-compose.image.yml. A single file keeps a short
// entry as a string; merging files (Compose v5) normalises it to the long mapping, so the short overlay may render either way.
const OVERLAYS = {
  short: { lines: ['services:', '  rab-redis:', '    ports:', '      - "127.0.0.1:6379:6379"'], want: /rab-redis: publishes a port \((short syntax "127\.0\.0\.1:6379:6379"|long syntax target 6379 -> host 127\.0\.0\.1:6379)\)/, what: 'a short-syntax port' },
  long: { lines: ['services:', '  rab-redis:', '    ports:', '      - target: 6379', '        published: "6379"', '        host_ip: 127.0.0.1'], want: /rab-redis: publishes a port \(long syntax target 6379 -> host 127\.0\.0\.1:6379\)/, what: 'a long-syntax port' },
  expose: { lines: ['services:', '  rab-redis:', '    expose:', '      - "6379"'], want: /rab-redis: declares expose/, what: 'expose' },
  host: { lines: ['services:', '  rab-redis:', '    network_mode: host'], want: /rab-redis: sets network_mode "host"/, what: 'network_mode: host' },
  // Host networking through `networks:` (review finding on #111): an external network named `host`, or a macvlan / ipvlan
  // network, puts Redis on the host or the LAN without any `ports:` or `network_mode`.
  hostnet: { lines: ['services:', '  rab-redis:', '    networks: [hostnet]', 'networks:', '  hostnet:', '    external: true', '    name: host'], want: /rab-redis: joins network "hostnet", which is the host network/, what: 'an external network named host' },
  macvlan: { lines: ['services:', '  rab-redis:', '    networks: [default, lan]', 'networks:', '  lan:', '    driver: macvlan', '    driver_opts: { parent: eth0 }'], want: /rab-redis: joins network "lan" with driver macvlan/, what: 'a macvlan network' },
  ipvlan: { lines: ['services:', '  rab-redis:', '    networks: [default, lan]', 'networks:', '  lan:', '    driver: ipvlan', '    driver_opts: { parent: eth0 }'], want: /rab-redis: joins network "lan" with driver ipvlan/, what: 'an ipvlan network' },
  // A Redis that does not say "redis" in its name or image: found by its command, or as the app's REDIS_URL host.
  private: { lines: ['services:', '  kv-cache:', `    image: registry.example.com/team/kv@sha256:${'0'.repeat(64)}`, '    command: ["redis-server"]', '    ports: ["6380:6379"]'], want: /kv-cache: publishes a port/, what: 'a private-registry Redis (found by its command) with a port', service: 'kv-cache' },
  urlhost: { lines: ['services:', '  rab-api:', '    environment: { REDIS_URL: "redis://cache:6379" }', '  rab-worker:', '    environment: { REDIS_URL: "redis://cache:6379" }', '  cache:', '    image: ${CACHE_IMAGE:?}', '    ports: ["6380:6379"]'], want: /cache: publishes a port/, what: 'a ${CACHE_IMAGE} service named by REDIS_URL with a port', service: 'cache' },
  sidecar: { lines: ['services:', '  sidecar:', '    image: alpine', '    network_mode: "service:rab-redis"', '    ports: ["6379:6379"]'], want: /sidecar: sets network_mode "service:rab-redis"/, what: 'a sidecar in its network namespace' },
};
function withOverlay(kind, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-image-redis-'));
  try {
    const overlay = path.join(dir, `redis-${kind}.yml`);
    fs.writeFileSync(overlay, `${OVERLAYS[kind].lines.join('\n')}\n`);
    return fn(overlay);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const noCompose = !dockerCompose() && 'docker compose not available';

for (const base of ['docker-compose.production.yml', 'docker-compose.image.yml']) {
  test(`X1.6 (rendered): the committed ${base} passes the Redis rule`, { skip: noCompose }, () => {
    assert.deepEqual(checkRedisPrivate(render([base]), base), []);
  });
  for (const kind of Object.keys(OVERLAYS)) {
    test(`DENIAL (X1.6, rendered): ${base} + an overlay giving rab-redis ${OVERLAYS[kind].what}`, { skip: noCompose }, () => {
      withOverlay(kind, (overlay) => refused(render([base, overlay]), OVERLAYS[kind].want));
    });
  }
}

test('X1.6 (rendered): every committed deploy combination and local-build.yml still pass the Redis rule, with no network finding', { skip: noCompose }, () => {
  for (const combo of [...DEPLOY_COMBOS, ...REDIS_ONLY_COMBOS]) {
    const model = render(combo);
    assert.deepEqual(checkRedisPrivate(model, combo.join(' + ')), [], combo.join(' + '));
    assert.ok(model.services['rab-redis'], `${combo.join(' + ')}: rab-redis rendered`);
  }
});

test('DENIAL (X1.6, rendered): a single compose file keeps short-syntax Redis ports as strings, and each is refused', { skip: noCompose }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-image-redis-'));
  try {
    const file = path.join(dir, 'c.yml');
    fs.writeFileSync(file, ['services:', '  rab-redis:', '    image: redis:7-alpine', '    ports:', '      - "6379:6379"', '      - "${CREWFLOW_REDIS_BIND:-127.0.0.1}:6380:6379"', '      - "6379"', '      - target: 6379', '        published: "6381"', ''].join('\n'));
    const model = JSON.parse(execFileSync('docker', ['compose', '--project-directory', dir, '-f', file, 'config', '--no-interpolate', '--no-env-resolution', '--format', 'json'], { encoding: 'utf8' }));
    const problems = checkRedisPrivate(model, 'single');
    for (const re of [/short syntax "6379:6379"/, /short syntax "\$\{CREWFLOW_REDIS_BIND:-127\.0\.0\.1\}:6380:6379"/, /short syntax "6379"\)/, /long syntax target 6379 -> host 6381/]) {
      assert.ok(problems.some((p) => re.test(p)), `${re} not in ${JSON.stringify(problems)}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('DENIAL (rendered): a profile-gated rab-ops is rendered by the CLI (--profile *) and refused', { skip: !dockerCompose() && 'docker compose not available' }, () => {
  const { render } = require('./compose-one-image.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-image-ops-'));
  try {
    const file = path.join(dir, 'c.yml');
    const img = 'r@${CREWFLOW_IMAGE_TAG:?digest}';
    fs.writeFileSync(file, [
      'services:',
      '  rab-redis: { image: redis }',
      `  rab-api: { image: "${img}", stop_grace_period: 40s, environment: { CREWFLOW_MIGRATE_ON_START: "true" } }`,
      '  rab-worker:',
      `    image: "${img}"`,
      '    environment: { DISABLE_DB_MIGRATIONS: "true", DISABLE_CRON_JOBS_REGISTRATION: "true" }',
      '    depends_on: { rab-api: { condition: service_healthy, restart: true }, rab-redis: { condition: service_healthy } }',
      '  rab-ops:',
      `    image: "${img}"`,
      '    profiles: ["ops"]',
      '',
    ].join('\n'));
    // render() joins each file onto packages/rab-docker, so it is given the temp file's path relative to that directory.
    const rel = path.relative(path.resolve(__dirname, '..'), file);
    refused(render([rel]), /rab-ops: service must not exist/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('DENIAL (X1.6, rendered): docker-compose.local-build.yml + a published Redis port fails the Redis-only rule', { skip: noCompose }, () => {
  assert.deepEqual(checkRedisPrivate(render(['docker-compose.local-build.yml']), 'local-build'), []);
  withOverlay('short', (overlay) => {
    const problems = checkRedisPrivate(render(['docker-compose.local-build.yml', overlay]), 'local-build');
    assert.ok(problems.some((p) => OVERLAYS.short.want.test(p)), JSON.stringify(problems));
  });
});

// ---- H250 (owner decision 2027-01-02): the pre-H250 pinned default (owner decision 2026-11-12) named an image whose
// db-setup.sh refuses the admin PG_DATABASE_URL, so NO deploy file carries a default any more: docker-compose.production.yml
// and docker-compose.external-db.yml REQUIRE the digest (`${CREWFLOW_IMAGE_TAG:?<message>}`), every other file has no default.
// The `@` form keeps it a full digest (never a tag or latest).
const { allowsDefaultDigest, isProductionCombo, PINNED_DIGEST_IMAGE_REF, REQUIRED_DIGEST_IMAGE_REF } = require('./compose-one-image.cjs'); // DEPLOY_COMBOS: imported at the top
const DIGEST = `sha256:${'d7'.repeat(32)}`;
const withDefault = (value) => `\${CREWFLOW_IMAGE_REPOSITORY:-adhin007/adolphus}@\${CREWFLOW_IMAGE_TAG:-${value}}`;
const withExpr = (expr) => `\${CREWFLOW_IMAGE_REPOSITORY:-adhin007/adolphus}@\${CREWFLOW_IMAGE_TAG${expr}}`;
const allImages = (m, image) => {
  for (const n of ['rab-api', 'rab-worker', 'db-setup']) m.services[n].image = image;
  return m;
};
const PROD = { requireDigest: true };

test('production.yml (H250): the required ${CREWFLOW_IMAGE_TAG:?<message>} passes; the former name allowDefaultDigest means the same', () => {
  assert.deepEqual(checkModel(good(), 'fixture', PROD), []);
  assert.deepEqual(checkModel(good(), 'fixture', { allowDefaultDigest: true }), []);
  assert.ok(REQUIRED_DIGEST_IMAGE_REF.test(IMG));
});

test('DENIAL H250: the pre-H250 pinned full-digest default, in production.yml or any other file', () => {
  for (const opts of [PROD, {}]) {
    const problems = checkModel(allImages(good(), withDefault(DIGEST)), 'fixture', opts);
    for (const n of ['rab-api', 'rab-worker', 'db-setup']) assert.ok(problems.some((p) => new RegExp(`${n}: image carries a default for CREWFLOW_IMAGE_TAG`).test(p)), `${n} ${JSON.stringify(opts)}: ${JSON.stringify(problems)}`);
  }
  assert.ok(PINNED_DIGEST_IMAGE_REF.test(withDefault(DIGEST)), 'PINNED_DIGEST_IMAGE_REF still names the refused form');
});

test('DENIAL H250: production.yml without the required form (no :?, an empty message, a message with ": ")', () => {
  for (const expr of ['', ':?', ':?CREWFLOW_IMAGE_TAG: set it']) {
    const problems = checkModel(allImages(good(), withExpr(expr)), 'fixture', PROD);
    assert.ok(problems.some((p) => /rab-api: image must be .*:\?<message>.*required/.test(p)), `${JSON.stringify(expr)}: ${JSON.stringify(problems)}`);
  }
  // Every other deploy file: the plain ${CREWFLOW_IMAGE_TAG} (a digest, no default) is still accepted.
  assert.deepEqual(checkModel(allImages(good(), withExpr('')), 'fixture'), []);
});

for (const [label, value] of [
  ['latest', 'latest'],
  ['a tag', 'v1.2.3'],
  ['a short digest', `sha256:${'d7'.repeat(16)}`],
  ['63 hex characters', `sha256:${'a'.repeat(63)}`],
  ['65 hex characters', `sha256:${'a'.repeat(65)}`],
  ['upper-case hex', `sha256:${'D7'.repeat(32)}`],
  ['another algorithm', `sha512:${'a'.repeat(128)}`],
  ['a bare hex string', 'a'.repeat(64)],
  ['an empty default', ''],
  ['a nested variable', '${OTHER_TAG}'],
]) {
  test(`DENIAL: a default that is ${label} (production.yml and every other file)`, () => {
    for (const opts of [PROD, {}]) {
      const problems = checkModel(allImages(good(), withDefault(value)), 'fixture', opts);
      assert.ok(problems.some((p) => /rab-api: image (carries a default|must be)/.test(p)), `${JSON.stringify(opts)}: ${JSON.stringify(problems)}`);
    }
  });
}

test('DENIAL: a default without the colon (`-`), or with `:+` / `?`', () => {
  for (const op of ['-', ':+', '?']) {
    for (const opts of [PROD, {}]) {
      const problems = checkModel(allImages(good(), withExpr(`${op}${DIGEST}`)), 'fixture', opts);
      assert.ok(problems.some((p) => /rab-api: image (carries a default|must be)/.test(p)), `${op} ${JSON.stringify(opts)}: ${JSON.stringify(problems)}`);
    }
  }
});

test('DENIAL: rab-api and rab-worker with different required expressions (one expression for all three)', () => {
  const m = good();
  m.services['rab-worker'].image = withExpr(':?another message');
  const problems = checkModel(m, 'fixture', PROD);
  assert.ok(problems.some((p) => /rab-worker: image differs from rab-api/.test(p)), JSON.stringify(problems));
  const m2 = good();
  m2.services['db-setup'].image = withExpr(':?another message');
  assert.ok(checkModel(m2, 'fixture', PROD).some((p) => /db-setup: image differs from rab-api/.test(p)));
});

test('DENIAL: one service with a default, another without (one expression for all)', () => {
  const m = good();
  m.services['rab-api'].image = withDefault(DIGEST);
  const problems = checkModel(m, 'fixture', PROD);
  assert.ok(problems.some((p) => /rab-worker: image differs from rab-api/.test(p)), JSON.stringify(problems));
  assert.ok(problems.some((p) => /rab-api: image carries a default/.test(p)), JSON.stringify(problems));
});

test('only the production.yml combination (and its standalone external-db copy, compose split 3.4) must require the digest', () => {
  const required = DEPLOY_COMBOS.filter(isProductionCombo).map((c) => c.join(' + '));
  assert.deepEqual(required, ['docker-compose.production.yml', 'docker-compose.external-db.yml']);
  assert.deepEqual(DEPLOY_COMBOS.filter(allowsDefaultDigest).map((c) => c.join(' + ')), required, 'the former name, the same set');
  assert.equal(isProductionCombo(['docker-compose.production.yml', 'staging/docker-compose.staging.yml']), false);
  assert.equal(isProductionCombo(['docker-compose.external-db.yml', 'staging/docker-compose.staging.yml']), false);
  assert.equal(isProductionCombo(['docker-compose.image.yml']), false);
});

test('committed files (H250): production.yml and external-db.yml require ONE digest expression on db-setup, rab-api and rab-worker; no file has a default', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const imageLines = (text) => [...text.matchAll(/^\s+image:\s*(\S+@\$\{CREWFLOW_IMAGE_TAG[^}]*\})\s*$/gm)].map((m) => m[1]);
  const prod = imageLines(read('docker-compose.production.yml'));
  assert.equal(prod.length, 3, 'db-setup, rab-api and rab-worker (db-harden merged into db-setup by H250)');
  assert.equal(new Set(prod).size, 1, 'the same expression on every app service');
  assert.ok(REQUIRED_DIGEST_IMAGE_REF.test(prod[0]), prod[0]);
  assert.ok(!PINNED_DIGEST_IMAGE_REF.test(prod[0]), prod[0]);
  // Compose split 3.4: the standalone external-db copy requires the very same expression on the same three services.
  assert.deepEqual(imageLines(read('docker-compose.external-db.yml')), prod);
  for (const f of ['docker-compose.production.yml', 'docker-compose.external-db.yml', 'docker-compose.image.yml']) {
    const lines = imageLines(read(f));
    assert.ok(lines.length >= 3, `${f}: the app services`);
    for (const line of lines) {
      assert.ok(!/CREWFLOW_IMAGE_TAG:?-/.test(line), `${f} must keep no default: ${line}`);
      assert.ok(/CREWFLOW_IMAGE_TAG:\?/.test(line), `${f} must require the digest: ${line}`);
    }
    // No line anywhere in the file (a comment aside) carries a CREWFLOW_IMAGE_TAG default.
    assert.ok(!/\$\{CREWFLOW_IMAGE_TAG:?-/.test(read(f).replace(/^\s*#.*$/gm, '')), `${f}: a CREWFLOW_IMAGE_TAG default`);
  }
  // The RELEASE IS PINNED header says the digest must be set explicitly since H250 (no stale "pinned default" promise).
  for (const f of ['docker-compose.production.yml', 'docker-compose.external-db.yml']) assert.match(read(f), /CREWFLOW_IMAGE_TAG/);
  assert.match(read('docker-compose.production.yml'), /SINCE H250 THE DIGEST MUST BE SET EXPLICITLY/);
});

// DB-SETUP (owner decisions D1 a / D3, T-5): the bundled db and the Worker wrapper.
test('DENIAL compose split 3.4: the external-db combination must have NO bundled db; every other deploy combination must', () => {
  const { EXTERNAL_DB_COMBOS, isExternalDb } = require('./compose-one-image.cjs');
  assert.deepEqual([...EXTERNAL_DB_COMBOS], ['docker-compose.external-db.yml']);
  assert.ok(DEPLOY_COMBOS.some(isExternalDb), 'the external-db file is a checked deploy combination');
  assert.equal(isExternalDb(['docker-compose.external-db.yml', 'staging/docker-compose.staging.yml']), false);
  const m = good();
  assert.ok(checkModel(m, 'fixture', { externalDb: true }).some((p) => /db: the external-database file must have no bundled db service/.test(p)));
  delete m.services.db;
  assert.ok(!checkModel(m, 'fixture', { externalDb: true }).some((p) => /^fixture: db:/.test(p)), 'no db: accepted there');
  refused(m, /db: the bundled database service is missing/);
});

test('DENIAL DB-SETUP: no bundled db, a db image by tag / from another repository / without the digest default', () => {
  let m = good();
  delete m.services.db;
  refused(m, /db: the bundled database service is missing/);
  for (const image of ['postgres:16', 'postgres:16@sha256:' + 'f9'.repeat(32), '${CREWFLOW_POSTGRES_IMAGE:-postgres:16}', '${CREWFLOW_POSTGRES_IMAGE:?x}',
    `\${CREWFLOW_POSTGRES_IMAGE:-evil/postgres@sha256:${'f9'.repeat(32)}}`, `\${OTHER_IMAGE:-postgres@sha256:${'f9'.repeat(32)}}`, `\${CREWFLOW_POSTGRES_IMAGE:-postgres@sha256:${'f9'.repeat(31)}}`]) {
    m = good();
    m.services.db.image = image;
    refused(m, /db: image must be/);
  }
  m = good();
  m.services.db.build = { context: '.' };
  refused(m, /db: has a build section/);
});

test('DENIAL DB-SETUP: a service depending on db; the Worker started without worker-start.sh', () => {
  let m = good();
  for (const svc of ['rab-api', 'rab-worker', 'db-setup']) {
    m = good();
    m.services[svc].depends_on = { ...(m.services[svc].depends_on ?? {}), db: { condition: 'service_healthy' } };
    refused(m, new RegExp(`${svc}: must not depend on db`));
  }
  // DB-SETUP PID 1: the cleaning scripts are the entrypoint; no command; no compose init.
  for (const [svc, script] of [['rab-api', './api-prestart.sh'], ['rab-worker', './worker-start.sh']]) {
    for (const ep of [undefined, ['/sbin/tini', '-s', '--'], ['/sbin/tini', '-s', '--', script], ['sh', '-c', script], ['node', 'x.js']]) {
      m = good();
      m.services[svc].entrypoint = ep;
      refused(m, new RegExp(`${svc}: entrypoint must be exactly`));
    }
    m = good();
    m.services[svc].command = [script];
    refused(m, new RegExp(`${svc}: must have no command`));
    m = good();
    m.services[svc].init = true;
    refused(m, new RegExp(`${svc}: init: true is refused`));
  }
});

test('committed files: production.yml and image.yml pin the SAME bundled db image (one digest)', () => {
  const { DB_IMAGE_REF } = require('./compose-one-image.cjs');
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const dbImage = (text) => [...text.matchAll(/^\s+image:\s*(\$\{CREWFLOW_POSTGRES_IMAGE[^}]*\})\s*$/gm)].map((x) => x[1]);
  // Compose split (owner decisions 2026-12-19, 3.1): ONE db definition, in docker-compose.bundled-db.yml, included by both,
  // so the two cannot pin different images; neither they nor the external-db file carries a db image of its own.
  const prod = dbImage(read('docker-compose.bundled-db.yml'));
  for (const f of ['docker-compose.production.yml', 'docker-compose.image.yml', 'docker-compose.external-db.yml']) assert.deepEqual(dbImage(read(f)), [], f);
  for (const f of ['docker-compose.production.yml', 'docker-compose.image.yml']) assert.match(read(f), /^include:\n {2}- docker-compose\.bundled-db\.yml$/m, f);
  for (const combo of [['docker-compose.production.yml'], ['docker-compose.image.yml']]) {
    const rendered = render(combo).services.db?.image;
    assert.deepEqual([rendered], prod, `${combo}: renders the included db image`);
  }
  assert.equal(prod.length, 1);
  assert.ok(DB_IMAGE_REF.test(prod[0]), prod[0]);
  assert.ok(!fs.existsSync(path.join(__dirname, '..', 'docker-compose.local-db.yml')), 'docker-compose.local-db.yml is retired (DB-SETUP D3)');
});

// ---- Security review of PR #124 (MEDIUM): a re-added operations container under ANOTHER name and profile (`rab-maint`,
// `profiles: ["maint"]`, reading .env.ops) passed every gate. Any profile-gated service in a deploy file is now refused.
test('DENIAL: a service with any non-empty profiles, whatever its name or profile', () => {
  for (const profiles of [['maint'], ['db'], ['ops', 'maint']]) {
    const m = good();
    m.services['rab-maint'] = { image: 'redis@sha256:x', profiles };
    refused(m, /rab-maint: has profiles/);
  }
  const m = good();
  m.services['rab-db'] = { image: 'postgres@sha256:x' }; // an always-on service is not refused by the profile rule
  assert.ok(!checkModel(m, 'fixture').some((p) => /has profiles/.test(p)));
});

/** A copy of a committed deploy file with `rab-maint` (profile "maint", reading .env.ops) added before the top-level `networks:` (DB-SETUP added it before `volumes:`). */
function withMaintService(file) {
  const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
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
  assert.notEqual(weakened, src, `${file}: the fixture edit did not apply`);
  return weakened;
}

for (const file of ['docker-compose.production.yml', 'docker-compose.image.yml']) {
  test(`DENIAL (rendered): ${file} with a "maint"-profile service reading .env.ops fails the CLI render`, { skip: !dockerCompose() && 'docker compose not available' }, () => {
    const { render } = require('./compose-one-image.cjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-image-maint-'));
    try {
      const copy = path.join(dir, file);
      fs.writeFileSync(copy, withMaintService(file));
      const problems = checkModel(render([path.relative(path.resolve(__dirname, '..'), copy)]), file, { allowDefaultDigest: file === 'docker-compose.production.yml' });
      assert.ok(problems.some((p) => /rab-maint: has profiles \["maint"\]/.test(p)), JSON.stringify(problems));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

// DB-SETUP + PR #124: the bundled db is an always-on service (no profile), so the any-profile rule accepts it; a profiled db
// is refused like every other profile-gated service.
test('DB-SETUP + PR #124: the bundled db has no profile and passes the any-profile rule; a profiled db is refused', () => {
  assert.ok(!checkModel(good(), 'fixture').some((p) => /has profiles/.test(p)));
  const m = good();
  m.services.db.profiles = ['db'];
  refused(m, /db: has profiles/);
  for (const f of ['docker-compose.bundled-db.yml']) {
    const text = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    const dbBlock = text.slice(text.indexOf('\n  db:\n'), text.indexOf('\n  rab-', text.indexOf('\n  db:\n')));
    assert.ok(dbBlock.length > 100 && !/^\s+profiles\s*:/m.test(dbBlock), `${f}: the committed db has no profiles key`);
  }
});

// PR #125 option A: the one-shot db-setup runs the same image and rab-api waits for it.
test('DENIAL H250: db-setup missing, on another image, with another entrypoint or the retired wrapper, with depends_on, or not waited for', () => {
  let m = good();
  assert.deepEqual(checkModel(m, 'fixture'), []);
  delete m.services['db-setup'];
  refused(m, /db-setup is missing/);
  m = good();
  m.services['db-setup'].image = IMG.replace('CREWFLOW_IMAGE_TAG', 'CREWFLOW_SETUP_TAG');
  refused(m, /db-setup: image/);
  m = good();
  m.services['db-setup'].entrypoint = ['./api-prestart.sh'];
  refused(m, /db-setup: entrypoint must be exactly \["\.\/db-setup\.sh"\]/);
  refused(m, /db-setup: entrypoint is not exactly \["\.\/db-setup\.sh"\]/);
  // H250: the pre-H250 wait-for-db wrapper is retired (db-setup.sh has its own bounded wait).
  m = good();
  m.services['db-setup'].entrypoint = ['/bin/sh', '-c', waitWrapperScript().split('$').join('$$'), 'db-setup'];
  refused(m, /db-setup: starts through the retired wait-for-db wrapper/);
  m = good();
  m.services['db-setup'].entrypoint = ['/bin/sh', '-c', waitWrapperScript(), 'db-setup'];
  refused(m, /db-setup: entrypoint is not exactly/); // security review L3: a single `$` would be interpolated by Compose
  m = good();
  m.services['db-setup'].entrypoint = ['./db-setup.sh', 'harden'];
  refused(m, /db-setup: runs \.\/db-setup\.sh harden/);
  m = good();
  m.services['db-setup'].command = ['harden'];
  refused(m, /db-setup: must have no command/);
  m = good();
  m.services['db-setup'].environment.CREWFLOW_DB_WAIT_SECONDS = '${CREWFLOW_DB_WAIT_SECONDS:-5}';
  refused(m, /db-setup: CREWFLOW_DB_WAIT_SECONDS is not the committed/);
  // The KEY=value list form Compose renders once an override adds keys to db-setup (the DigitalOcean A13 CA path): the same
  // rule, read from the list: the committed expression passes; missing, another value, or a bare key is refused.
  m = good();
  m.services['db-setup'].environment = [`CREWFLOW_DB_WAIT_SECONDS=${WAIT_SECONDS_EXPR}`, 'PG_SSL_CA_CERT_PATH=/run/secrets/do-pg-ca.crt'];
  assert.deepEqual(checkModel(m, 'list'), []);
  m.services['db-setup'].environment = ['PG_SSL_CA_CERT_PATH=/run/secrets/do-pg-ca.crt'];
  refused(m, /db-setup: CREWFLOW_DB_WAIT_SECONDS is missing/);
  m.services['db-setup'].environment = ['CREWFLOW_DB_WAIT_SECONDS=${CREWFLOW_DB_WAIT_SECONDS:-5}'];
  refused(m, /db-setup: CREWFLOW_DB_WAIT_SECONDS is not the committed/);
  m.services['db-setup'].environment = ['CREWFLOW_DB_WAIT_SECONDS'];
  refused(m, /db-setup: CREWFLOW_DB_WAIT_SECONDS is missing/);
  // The deployed-model mode (renderedWait null: any value db-setup.sh accepts) refuses a bare key too, in both forms.
  {
    const { dbSetupSelfWaitProblems } = require('./compose-owner-login.cjs');
    for (const environment of [['CREWFLOW_DB_WAIT_SECONDS'], { CREWFLOW_DB_WAIT_SECONDS: null }]) {
      const svc = good().services;
      svc['db-setup'].environment = environment;
      assert.ok(dbSetupSelfWaitProblems(svc, { renderedWait: null }).some((x) => /CREWFLOW_DB_WAIT_SECONDS is missing/.test(x)), JSON.stringify(environment));
    }
    const svc = good().services;
    svc['db-setup'].environment = ['CREWFLOW_DB_WAIT_SECONDS=120'];
    assert.deepEqual(dbSetupSelfWaitProblems(svc, { renderedWait: null }), []);
    svc['db-setup'].environment = ['CREWFLOW_DB_WAIT_SECONDS=901'];
    assert.ok(dbSetupSelfWaitProblems(svc, { renderedWait: null }).some((x) => /CREWFLOW_DB_WAIT_SECONDS is not the committed .*0-900/.test(x)));
  }
  m = good();
  m.services['db-setup'].init = true;
  refused(m, /db-setup: init: true is refused/);
  for (const name of ['rab-api', 'rab-worker']) {
    m = good();
    delete m.services[name].depends_on['db-setup'];
    refused(m, new RegExp(`${name}: must depend on db-setup with condition service_completed_successfully`));
    for (const condition of ['service_started', 'service_healthy']) {
      m = good();
      m.services[name].depends_on['db-setup'].condition = condition;
      refused(m, new RegExp(`${name}: must depend on db-setup`));
    }
    // C5 stop-then-start (H250): without restart: true an old API / Worker would serve while db-setup migrates.
    for (const restart of [undefined, false]) {
      m = good();
      if (restart === undefined) delete m.services[name].depends_on['db-setup'].restart;
      else m.services[name].depends_on['db-setup'].restart = restart;
      refused(m, new RegExp(`${name}: its depends_on db-setup must set restart: true`));
    }
  }
  // No depends_on at all on db-setup (with CREWFLOW_BUNDLED_DB=0 there is no db container to wait for).
  for (const depends_on of [{ 'rab-redis': { condition: 'service_healthy' } }, { db: { condition: 'service_healthy' } }, ['db']]) {
    m = good();
    m.services['db-setup'].depends_on = depends_on;
    refused(m, /db-setup: has depends_on/);
  }
});

test('DENIAL H250: the API migrates (CREWFLOW_MIGRATE_ON_START, DISABLE_DB_MIGRATIONS not "true") or does not register the schedulers', () => {
  let m = good();
  for (const v of ['true', 'false']) {
    m = good();
    m.services['rab-api'].environment.CREWFLOW_MIGRATE_ON_START = v;
    refused(m, /rab-api: must not have CREWFLOW_MIGRATE_ON_START/);
  }
  for (const v of [undefined, 'false', '']) {
    m = good();
    if (v === undefined) delete m.services['rab-api'].environment.DISABLE_DB_MIGRATIONS;
    else m.services['rab-api'].environment.DISABLE_DB_MIGRATIONS = v;
    refused(m, /rab-api: DISABLE_DB_MIGRATIONS must be "true"/);
  }
  m = good();
  m.services['rab-api'].environment.DISABLE_CRON_JOBS_REGISTRATION = 'true';
  refused(m, /rab-api: DISABLE_CRON_JOBS_REGISTRATION must not be set/);
});

// H250: db-harden is merged into db-setup (it removes CREATEROLE itself); the service, its entrypoint and any dependency on
// it are refused wherever they reappear.
test('DENIAL H250: the retired db-harden service, its harden entrypoint, or anything depending on it', () => {
  let m = good();
  m.services['db-harden'] = { image: IMG, entrypoint: ['./db-setup.sh', 'harden'] };
  refused(m, /db-harden: must not exist \(H250/);
  refused(m, /db-harden: runs \.\/db-setup\.sh harden/);
  m = good();
  m.services['rab-api'].depends_on['db-harden'] = { condition: 'service_completed_successfully' };
  refused(m, /rab-api: must not depend on db-harden/);
  m = good();
  m.services['rab-worker'].depends_on['db-harden'] = { condition: 'service_started' };
  refused(m, /rab-worker: must not depend on db-harden/);
  m = good();
  m.services['rab-redis'].depends_on = ['db-harden'];
  refused(m, /rab-redis: must not depend on db-harden/);
  m = good();
  m.services['rab-redis'].command = ['./db-setup.sh', 'harden'];
  refused(m, /rab-redis: runs \.\/db-setup\.sh harden/);
});

// H250 (the INVERSE of the retired-volume rule of 2026-11-18): db-setup's credential-free hand-over volume.
test('DENIAL H250: the crewflow-db-target hand-over: undeclared, aliased, read-only on db-setup, writable on rab-api / rab-worker, or on another service', () => {
  const { dbTargetVolumeProblems, retiredTargetVolumeProblems } = require('./compose-one-image.cjs');
  assert.equal(retiredTargetVolumeProblems, dbTargetVolumeProblems, 'the former name is the same function');
  assert.deepEqual(dbTargetVolumeProblems(good(), 'fixture'), []);
  // The short syntax (as a raw file would carry it) passes too.
  const short = good();
  short.services['db-setup'].volumes = ['crewflow-db-target:/run/crewflow/db-target'];
  short.services['rab-api'].volumes = ['crewflow-db-target:/run/crewflow/db-target:ro'];
  assert.deepEqual(dbTargetVolumeProblems(short, 'fixture'), []);
  for (const [edit, re] of [
    [(m) => { delete m.volumes['crewflow-db-target']; }, /volume crewflow-db-target: not declared/],
    [(m) => { m.volumes['crewflow-db-target'] = { external: true }; }, /volume crewflow-db-target: is external/],
    [(m) => { m.volumes['crewflow-db-target'] = { name: 'other_crewflow-db-target' }; }, /volume crewflow-db-target: has a name override/],
    [(m) => { m.volumes['crewflow-db-target'] = { driver_opts: { type: 'none', o: 'bind', device: '/srv' } }; }, /volume crewflow-db-target: has a non-local driver or driver options/],
    [(m) => { m.volumes.bk = { name: 'rab-production_crewflow-db-target', external: true }; }, /volume bk: is named like the crewflow-db-target hand-over/],
    [(m) => { m.services['db-setup'].volumes = [TARGET(true)]; }, /db-setup: mounts crewflow-db-target read-only/],
    [(m) => { m.services['db-setup'].volumes = ['crewflow-db-target:/run/crewflow/db-target:ro']; }, /db-setup: mounts crewflow-db-target read-only/],
    [(m) => { m.services['db-setup'].volumes = []; }, /db-setup: mounts crewflow-db-target 0 times/],
    [(m) => { m.services['rab-api'].volumes = [TARGET(false)]; }, /rab-api: mounts crewflow-db-target read-write/],
    [(m) => { m.services['rab-worker'].volumes = ['crewflow-db-target:/run/crewflow/db-target']; }, /rab-worker: mounts crewflow-db-target read-write/],
    [(m) => { m.services['rab-worker'].volumes = []; }, /rab-worker: mounts crewflow-db-target 0 times/],
    [(m) => { m.services['rab-api'].volumes.push(TARGET(true)); }, /rab-api: mounts crewflow-db-target 2 times/],
    [(m) => { m.services['rab-api'].volumes = [{ ...TARGET(true), target: '/run/crewflow/db-target/x' }]; }, /rab-api: mounts crewflow-db-target at \/run\/crewflow\/db-target\/x, expected exactly/],
    [(m) => { m.services['rab-redis'].volumes = [TARGET(true)]; }, /rab-redis: mounts crewflow-db-target \(H250/],
    [(m) => { m.services.db.volumes = ['crewflow-db-target:/x:ro']; }, /db: mounts crewflow-db-target \(H250/],
    [(m) => { m.services['rab-redis'].volumes = [{ type: 'bind', source: '/srv/x', target: '/run/crewflow/db-target/target.json' }]; }, /rab-redis: mounts something other than the crewflow-db-target volume at \/run\/crewflow\/db-target\/target.json/],
    [(m) => { m.services['rab-api'].volumes.push({ type: 'volume', source: 'other', target: '/run/crewflow//db-target' }); }, /rab-api: mounts something other than the crewflow-db-target volume at \/run\/crewflow\/db-target/],
    [(m) => { m.services['rab-worker'].tmpfs = ['/run/crewflow/db-target:size=1m']; }, /rab-worker: a tmpfs at \/run\/crewflow\/db-target/],
  ]) {
    const m = good();
    edit(m);
    refused(m, re);
  }
});

test('H250 (static): production, external-db, image, dev and qa declare crewflow-db-target once, mount it read-write once (db-setup) and read-only twice', () => {
  for (const f of ['docker-compose.production.yml', 'docker-compose.external-db.yml', 'docker-compose.image.yml', 'docker-compose.yml', 'docker-compose.qa.yml']) {
    const text = fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/^\s*#.*$/gm, '');
    const count = (re) => (text.match(re) ?? []).length;
    assert.equal(count(/^ {2}crewflow-db-target:\s*$/gm), 1, `${f}: one top-level declaration`);
    assert.equal(count(/^ {6}- crewflow-db-target:\/run\/crewflow\/db-target\s*$/gm), 1, `${f}: one read-write mount (db-setup)`);
    assert.equal(count(/^ {6}- crewflow-db-target:\/run\/crewflow\/db-target:ro\s*$/gm), 2, `${f}: two read-only mounts (the API and the Worker)`);
    // Any other mention of the volume or the directory is a shape the rendered rule has not seen: refused.
    assert.equal(count(/^.*(crewflow-db-target|\/run\/crewflow\/db-target).*$/gm), 4, `${f}: another line naming the hand-over`);
  }
});

// ---- Owner answers 2026-12-19 (R2 (a), decision 25.3): docker-compose.production.yml's rab-redis defines its ACL users on the
// redis-server command line, held to the rules of digitalocean/env/redis-users.acl.example (lintRedisAcl). Denials first.
test('DENIAL R2 (a): production rab-redis ACL users, image pin, flags, entrypoint, environment and REDIS_URL user', { skip: noCompose }, () => {
  const { productionRedisAclProblems } = require('./compose-one-image.cjs');
  const fresh = () => render(['docker-compose.production.yml']);
  assert.deepEqual(productionRedisAclProblems(fresh(), 'prod'), []);
  const cmdOf = (m) => m.services['rab-redis'].command;
  const userGroup = (m, name) => {
    const c = cmdOf(m);
    const at = c.findIndex((t, i) => t === '--user' && c[i + 1] === name);
    let end = at + 1;
    while (end < c.length && !c[end].startsWith('--')) end += 1;
    return [at, end];
  };
  const swap = (m, from, to) => { const c = cmdOf(m); c[c.indexOf(from)] = to; };
  for (const [edit, re] of [
    // The default user (25.3): ON, never off, never nopass, its own per-start hash.
    [(m) => swap(m, '#@default-hash@', 'nopass'), /user default: must carry the placeholder #@default-hash@ exactly once/],
    [(m) => { const [a] = userGroup(m, 'default'); cmdOf(m)[a + 2] = 'off'; }, /user default: must be ON with a password/],
    [(m) => swap(m, '#@default-hash@', '#@app-hash@'), /user default: a committed password hash|user crewflow: must carry the placeholder/],
    // The app user: by the placeholder only; a committed hash or a clear-text password is refused.
    [(m) => swap(m, '#@app-hash@', `#${'c'.repeat(64)}`), /user crewflow: a committed password hash/],
    [(m) => swap(m, '#@app-hash@', '>clear-text'), /clear-text password|user crewflow: must carry the placeholder/],
    // Command set: +@all must be followed by the denials; nothing outside the reviewed set (no +client|setinfo, R7).
    [(m) => { const [a, e] = userGroup(m, 'crewflow'); cmdOf(m).splice(e, 0, '+client|setinfo'); void a; }, /user crewflow: permission \+client\|setinfo is not allowed/],
    [(m) => { const c = cmdOf(m); const [a, e] = userGroup(m, 'crewflow'); const i = c.indexOf('-flushall', a); if (i < e) c.splice(i, 1); }, /user crewflow: -flushall is missing/],
    [(m) => { const c = cmdOf(m); const [a, e] = userGroup(m, 'crewflow'); const i = c.indexOf('-@dangerous', a); if (i < e) c.splice(i, 1); }, /user crewflow: -@dangerous is missing/],
    [(m) => { const c = cmdOf(m); const [a, e] = userGroup(m, 'default'); const i = c.indexOf('-keys', a); if (i < e) c.splice(i, 1); }, /user default: -keys is missing/],
    // Owner decision 2026-12-19 (R7, option a): the app user never gets CLIENT SETINFO.
    [(m) => { const c = cmdOf(m); const [a, e] = userGroup(m, 'crewflow'); const i = c.indexOf('-client|setinfo', a); if (i < e) c.splice(i, 1); }, /user crewflow: -client\|setinfo is missing/],
    // healthcheck: PING only.
    [(m) => { const c = cmdOf(m); const [a] = userGroup(m, 'healthcheck'); c.splice(c.indexOf('+ping', a), 0, '+info'); }, /user healthcheck: must be PING-only/],
    [(m) => { const c = cmdOf(m); const [a, e] = userGroup(m, 'healthcheck'); c.splice(a, e - a); }, /user healthcheck: missing/],
    // An extra enabled user.
    [(m) => cmdOf(m).push('--user', 'backdoor', 'on', 'nopass', '+@all'), /user backdoor: an enabled user that is not one of/],
    // Flags.
    [(m) => cmdOf(m).push('--requirepass', 'x'), /must not carry --requirepass/],
    [(m) => cmdOf(m).push('--aclfile', '/x'), /must not carry --aclfile/],
    [(m) => { const c = cmdOf(m); c[c.indexOf('--protected-mode') + 1] = 'no'; }, /--protected-mode yes exactly once/],
    [(m) => { const c = cmdOf(m); c[c.indexOf('--maxmemory-policy') + 1] = 'allkeys-lru'; }, /--maxmemory-policy noeviction exactly once/],
    [(m) => { const c = cmdOf(m); c[c.indexOf('--appendonly') + 1] = 'no'; }, /--appendonly yes exactly once/],
    // Image: by digest only.
    [(m) => { m.services['rab-redis'].image = 'redis:7-alpine'; }, /image must be .*pinned by digest/],
    [(m) => { m.services['rab-redis'].image = '${CREWFLOW_REDIS_IMAGE:-redis:7-alpine}'; }, /image must be .*pinned by digest/],
    // Entrypoint: fail closed on the hash, fill the placeholders, exec the image entrypoint.
    [(m) => { m.services['rab-redis'].entrypoint[2] = m.services['rab-redis'].entrypoint[2].replace('exit 64', 'true'); }, /entrypoint script is missing the line: exit 64/],
    [(m) => { m.services['rab-redis'].entrypoint = undefined; }, /entrypoint must be/],
    [(m) => { m.services['rab-redis'].entrypoint[2] = m.services['rab-redis'].entrypoint[2].split('|e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855)').join(')'); }, /entrypoint script is missing the line: ''\|\*\[!0-9a-f\]\*\|e3b0/],
    // Environment (H52): REDIS_URL is required and the only secret; REDISCLI_AUTH is the healthcheck user; nothing else.
    [(m) => { m.services['rab-redis'].environment.REDIS_URL = '${REDIS_URL:-}'; }, /environment REDIS_URL must be .*required/],
    [(m) => { delete m.services['rab-redis'].environment.REDIS_URL; }, /environment REDIS_URL must be .*required/],
    [(m) => { m.services['rab-redis'].environment.REDISCLI_AUTH = '${REDIS_URL:?x}'; }, /REDISCLI_AUTH must be "healthcheck"/],
    [(m) => { m.services['rab-redis'].environment.X = 'y'; }, /environment X: rab-redis receives only REDIS_URL and REDISCLI_AUTH/],
    [(m) => { m.services['rab-redis'].environment.CREWFLOW_REDIS_PASSWORD_SHA256 = '${CREWFLOW_REDIS_PASSWORD_SHA256:?x}'; }, /retired CREWFLOW_REDIS_PASSWORD/],
    [(m) => { m.services['rab-worker'].environment.REDIS_PASSWORD = '${CREWFLOW_REDIS_PASSWORD:?x}'; }, /rab-worker: environment REDIS_PASSWORD uses the retired/],
    // The entrypoint's REDIS_URL parsing and its length rule cannot be dropped.
    [(m) => { m.services['rab-redis'].entrypoint[2] = m.services['rab-redis'].entrypoint[2].replace(' -lt 32 ]', ' -lt 1 ]'); }, /entrypoint script is missing the line: if \[ "\$\$pw_ok"/],
    [(m) => { m.services['rab-redis'].entrypoint[2] = m.services['rab-redis'].entrypoint[2].replace('unset REDIS_URL', 'true'); }, /entrypoint script is missing the line: unset REDIS_URL/],
    // Security review of #506 (M1): the whole script is exact; the required lines alone are not enough.
    // set -x traces the password
    [(m) => { m.services['rab-redis'].entrypoint[2] = m.services['rab-redis'].entrypoint[2].replace("set -eu", "set -eu\nset -x"); }, /entrypoint script differs from the reviewed script/],
    // the URL echoed before the unset
    [(m) => { m.services['rab-redis'].entrypoint[2] = m.services['rab-redis'].entrypoint[2].replace("unset REDIS_URL", "echo \"$$app_url\"\nunset REDIS_URL"); }, /entrypoint script differs from the reviewed script/],
    // the password echoed after the parse
    [(m) => { m.services['rab-redis'].entrypoint[2] = m.services['rab-redis'].entrypoint[2].replace("unset app_url", "unset app_url\necho \"$$app_pw\" >&2"); }, /entrypoint script differs from the reviewed script/],
    // the refusal forced open
    [(m) => { m.services['rab-redis'].entrypoint[2] = m.services['rab-redis'].entrypoint[2].replace("if [ \"$$pw_ok\" != 1 ]", "pw_ok=1\nif [ \"$$pw_ok\" != 1 ]"); }, /entrypoint script differs from the reviewed script/],
    // a fixed password
    [(m) => { m.services['rab-redis'].entrypoint[2] = m.services['rab-redis'].entrypoint[2].replace("unset app_pw pw_ok", "app_pw=0000000000000000000000000000000000000000\nunset app_pw pw_ok"); }, /entrypoint script differs from the reviewed script/],
    // REDIS_URL re-exported before exec
    [(m) => { m.services['rab-redis'].entrypoint[2] = m.services['rab-redis'].entrypoint[2].replace("exec docker-entrypoint.sh", "export REDIS_URL=x\nexec docker-entrypoint.sh"); }, /entrypoint script differs from the reviewed script/],
    // exit shadowed
    [(m) => { m.services['rab-redis'].entrypoint[2] = m.services['rab-redis'].entrypoint[2].replace("set -eu", "set -eu\nexit() { :; }"); }, /entrypoint script differs from the reviewed script/],
    // the password written to a file
    [(m) => { m.services['rab-redis'].entrypoint[2] = m.services['rab-redis'].entrypoint[2].replace("unset app_url", "unset app_url\nprintf %s \"$$app_pw\" > /data/pw"); }, /entrypoint script differs from the reviewed script/],
    // a command appended to a required line
    [(m) => { m.services['rab-redis'].entrypoint[2] = m.services['rab-redis'].entrypoint[2].replace("unset REDIS_URL", "unset REDIS_URL; env > /data/env"); }, /entrypoint script differs from the reviewed script/],
    [(m) => { m.services['rab-redis'].healthcheck.test = ['CMD-SHELL', 'redis-cli ping']; }, /healthcheck must run redis-cli --user healthcheck/],
    // The app logs in as crewflow.
    [(m) => { m.services['rab-api'].environment.REDIS_URL = 'redis://crewflow:${X:?x}@rab-redis:6379'; }, /rab-api: REDIS_URL must be the same required/],
    [(m) => { m.services['rab-worker'].environment.REDIS_URL = '${REDIS_URL:?another message}'; }, /rab-worker: REDIS_URL must be the same required/],
    // #506 security review L1: the bundled-Redis marker is pinned, literally "true", on both apps (the app-side boot check).
    [(m) => { delete m.services['rab-api'].environment.CREWFLOW_BUNDLED_REDIS; }, /rab-api: environment CREWFLOW_BUNDLED_REDIS must be pinned to exactly "true"/],
    [(m) => { delete m.services['rab-worker'].environment.CREWFLOW_BUNDLED_REDIS; }, /rab-worker: environment CREWFLOW_BUNDLED_REDIS must be pinned to exactly "true"/],
    [(m) => { m.services['rab-api'].environment.CREWFLOW_BUNDLED_REDIS = '${CREWFLOW_BUNDLED_REDIS:-true}'; }, /rab-api: environment CREWFLOW_BUNDLED_REDIS must be pinned/],
    [(m) => { m.services['rab-worker'].environment.CREWFLOW_BUNDLED_REDIS = 'false'; }, /rab-worker: environment CREWFLOW_BUNDLED_REDIS must be pinned/],
    [(m) => { m.services['rab-api'].environment.CREWFLOW_BUNDLED_REDIS = ''; }, /rab-api: environment CREWFLOW_BUNDLED_REDIS must be pinned/],
  ]) {
    const m = fresh();
    edit(m);
    const problems = productionRedisAclProblems(m, 'prod');
    assert.ok(problems.some((p) => re.test(p)), `${re}: ${JSON.stringify(problems)}`);
  }
});

const posixSh = (() => { try { execFileSync('sh', ['-c', 'true'], { stdio: 'ignore' }); return true; } catch { return false; } })();
test('R2 (a) + H52 (rendered): the production rab-redis entrypoint refuses a missing or malformed REDIS_URL and fills the placeholders with its password\'s hash', { skip: noCompose || (!posixSh && 'no POSIX sh') }, () => {
  for (const file of ['docker-compose.production.yml', 'docker-compose.external-db.yml']) {
  const m = render([file]);
  // REDIS_URL must be gone from the environment Redis runs with: print it (empty) before the arguments.
  const script = m.services['rab-redis'].entrypoint[2].split('$$').join('$').replace('exec docker-entrypoint.sh "$@"', 'printf "env=%s\\n" "${REDIS_URL-unset}"; printf "%s\\n" "$@"');
  const run = (url) => require('node:child_process').spawnSync('sh', ['-c', script, 'rab-redis', ...m.services['rab-redis'].command], {
    encoding: 'utf8', env: { PATH: process.env.PATH, ...(url === undefined ? {} : { REDIS_URL: url }) },
  });
  const pw = 'ab'.repeat(16) + 'cd'.repeat(16); // 64 lower-case hex (a synthetic test value, not a credential)
  for (const bad of [undefined, '', 'redis://rab-redis:6379', `redis://:${pw}@rab-redis:6379`, `redis://default:${pw}@rab-redis:6379`,
    `redis://crewflow:${pw}@redis.example.com:6379`, `redis://crewflow:${pw}@rab-redis:6380`, `redis://crewflow:${pw}@rab-redis:6379/0`,
    `rediss://crewflow:${pw}@rab-redis:6379`, 'redis://crewflow:@rab-redis:6379', `redis://crewflow:${'a'.repeat(31)}@rab-redis:6379`,
    `redis://crewflow:${pw.toUpperCase()}@rab-redis:6379`, `redis://crewflow:${pw}%40x@rab-redis:6379`, `redis://crewflow:${pw}@x@rab-redis:6379`,
    `redis://crewflow:${pw} @rab-redis:6379`]) {
    const r = run(bad);
    assert.equal(r.status, 64, `${file} url ${JSON.stringify(bad)}: ${r.stderr}`);
    assert.match(r.stderr, /REFUSED - REDIS_URL must be exactly redis:\/\/crewflow:<password>@rab-redis:6379/);
    assert.ok(!r.stderr.includes(pw) && !r.stderr.includes('a'.repeat(31)), 'the password was printed');
    assert.equal(r.stdout, '');
  }
  const hash = require('node:crypto').createHash('sha256').update(pw).digest('hex');
  const r = run(`redis://crewflow:${pw}@rab-redis:6379`);
  assert.ok(!r.stdout.includes(pw) && !r.stderr.includes(pw), 'the password reached the Redis arguments or the log');
  assert.match(r.stdout, /^env=unset\n/, 'REDIS_URL was not removed before Redis starts');
  r.stdout = r.stdout.replace(/^env=unset\n/, '');
  assert.equal(r.status, 0, r.stderr);
  const args = r.stdout.trim().split('\n');
  assert.ok(!args.some((a) => a.includes('@default-hash@') || a.includes('@app-hash@')), 'a placeholder survived');
  assert.equal(args[args.indexOf('crewflow') + 3], `#${hash}`);
  const def = args[args.indexOf('default') + 3];
  assert.match(def, /^#[0-9a-f]{64}$/);
  assert.notEqual(def, `#${hash}`);
  // A new random default hash on every start.
  assert.notEqual(run(`redis://crewflow:${pw}@rab-redis:6379`).stdout.trim().split('\n')[args.indexOf('default') + 4], def);
  }
});

test('R2 (a) CI: ci-restricted-redis.cjs starts the production rab-redis exactly, plus only the CI-only audit and test users', { skip: noCompose }, () => {
  const { productionRedisRunSpec, interpolate, CITEST_COMMANDS } = require('./ci-restricted-redis.cjs');
  const m = render(['docker-compose.production.yml']);
  const spec = productionRedisRunSpec(m, { auditHash: 'f'.repeat(64), testAdminHash: 'e'.repeat(64) });
  assert.match(spec.image, /^redis:7-alpine@sha256:[0-9a-f]{64}$/);
  assert.equal(spec.entrypoint, '/bin/sh');
  assert.equal(spec.args[0], '-c');
  assert.ok(!spec.args[1].includes('$$') && spec.args[1].includes('exec docker-entrypoint.sh "$@"'));
  assert.equal(spec.args[2], 'rab-redis');
  const cmd = m.services['rab-redis'].command.map((t) => interpolate(t, {}));
  assert.deepEqual(spec.args.slice(3, 3 + cmd.length), cmd);
  assert.deepEqual(spec.args.slice(3 + cmd.length), ['--user', 'ciaudit', 'on', 'resetpass', `#${'f'.repeat(64)}`, 'resetkeys', 'resetchannels', '-@all', '+acl|log', '+info',
    '--user', 'citest', 'on', 'resetpass', `#${'e'.repeat(64)}`, 'resetkeys', '~*', 'resetchannels', ...CITEST_COMMANDS]);
  // The CI-only test user can never reach application data or administration (no key access, no command beyond its set).
  // CLIENT KILL: owner decision 2026-12-22 (H3 (b)), for metadata-l1-cache.service.spec's server-side pubsub kill; CI-only.
  assert.deepEqual([...CITEST_COMMANDS], ['-@all', '+flushdb', '+monitor', '+ping', '+info', '+select', '+quit', '+client|setname', '+client|getname', '+client|id', '+client|info', '+client|kill']);
  // A production file that fails its own lint is never started.
  m.services['rab-redis'].command.push('--requirepass', 'x');
  assert.throws(() => productionRedisRunSpec(m, { auditHash: 'f'.repeat(64), testAdminHash: 'e'.repeat(64) }), /does not pass its own lint/);
  assert.throws(() => interpolate('${CI_UNSET_REQUIRED:?needed}', {}), /CI_UNSET_REQUIRED is not set \(needed\)/);
  assert.equal(interpolate('${CI_UNSET_DEFAULT:-512mb}', {}), '512mb');
});
