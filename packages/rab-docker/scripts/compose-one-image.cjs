'use strict';
/**
 * ONE IMAGE, API FIRST, WORKER AFTER — the CI check for "deploy exactly like Twenty" (owner decision 2026-11-11).
 *
 *   node packages/rab-docker/scripts/compose-one-image.cjs
 *
 * Production deploys like Twenty's packages/twenty-docker: `docker compose pull && docker compose up -d` updates rab-api and
 * rab-worker TOGETHER from ONE image variable. This check renders every DEPLOY compose combination WITHOUT interpolation
 * (`docker compose config --no-interpolate`), so it compares the variable references themselves, not values that could
 * happen to be equal, and fails when:
 *   - rab-api and rab-worker do not use the IDENTICAL image reference;
 *   - that reference is not <repository>@${CREWFLOW_IMAGE_TAG...} (one variable, a digest, never a tag), or names any other
 *     image variable (a separate API or Worker tag variable is exactly what this forbids). NO combination may carry a
 *     default any more. H250 (owner decision 2027-01-02): the digest pinned in docker-compose.production.yml /
 *     docker-compose.external-db.yml (owner decision 2026-11-12) named a pre-H250 image whose db-setup.sh refuses the admin
 *     PG_DATABASE_URL, so those two files now REQUIRE it: `${CREWFLOW_IMAGE_TAG:?<message>}` (a non-empty message without
 *     ": ", so the YAML line stays a plain scalar). The `@` form keeps it a full digest (Docker accepts only sha256:<64
 *     hex> after `@`; never a tag or `latest`); a `:-` default, the old pinned default included, is refused everywhere;
 *   - a deploy service has a `build:` section (a server never builds; local builds are docker-compose.local-build.yml);
 *   - rab-worker does not wait for a HEALTHY rab-api with `restart: true` (Compose then stops the old Worker before it
 *     replaces the API, so an old Worker never runs beside a new API), or for a healthy rab-redis;
 *   - H250: rab-api migrates (CREWFLOW_MIGRATE_ON_START present, or DISABLE_DB_MIGRATIONS not "true": db-setup is the one
 *     process that migrates), or does not register the schedulers (DISABLE_CRON_JOBS_REGISTRATION set); rab-worker without
 *     both switches "true";
 *   - rab-api's stop_grace_period is below 40 s;
 *   - DB-SETUP (owner decisions D1 a / D3): the bundled database `db` is missing, its image is not EXACTLY
 *     ${CREWFLOW_POSTGRES_IMAGE:-postgres@sha256:<64 hex>} (the one non-app image allowed a committed default: the official
 *     postgres repository by digest, never a tag), any service depends on it (owner instruction 2026-11-18, Twenty's Helm
 *     wait-for-db: with CREWFLOW_BUNDLED_DB=0 it has no container), db-setup does not start as exactly ["./db-setup.sh"]
 *     with its own bounded wait and no depends_on (H250: compose-owner-login.cjs dbSetupSelfWaitProblems; the pre-H250
 *     wait-for-db wrapper is refused), rab-api or rab-worker does not wait for db-setup (service_completed_successfully, the
 *     Compose initContainers), the retired db-harden service (merged into db-setup) or a dependency on it is present, or the
 *     PID 1 shape is not exact: rab-api's entrypoint ./api-prestart.sh and rab-worker's ./worker-start.sh, no command, no
 *     compose init (each script cleans the environment, then execs the image's tini; T-5);
 *   - H250: the crewflow-db-target hand-over volume (db-setup's credential-free host/port/database/TLS file) is not
 *     declared, not mounted read-write on db-setup and read-only on rab-api / rab-worker at /run/crewflow/db-target, or is
 *     mounted (or anything is mounted or a tmpfs placed at / under that directory) on any other service;
 *   - a `rab-ops` service, or any service under an `ops` profile, is present. The separated operations container was
 *     removed (rab-ops removal, PR 2); operations run as one-off owner-login commands of the API image
 *     (`docker compose run --rm --no-deps rab-api node packages/rab-server/dist/command/main.js <command>`), so the
 *     service must not come back unnoticed. The render enables every profile (`--profile '*'`) so a profile-gated
 *     service is never hidden from this check;
 *   - ANY service has a non-empty `profiles` (security review of PR #124, MEDIUM): a deploy file starts every service with
 *     `docker compose up`, so a profile-gated service is a hidden extra container. A re-added operations container under
 *     another name and profile (e.g. `rab-maint`, `profiles: ["maint"]`, reading .env.ops) is refused here whatever it is
 *     called. Profiles, not a service allowlist, so a new always-on service (the coming `db` service) needs no gate change.
 *   - a Redis service can be reached from the host. A Redis service is rab-redis; any service whose name or image names
 *     redis; any service whose command, entrypoint or healthcheck test runs redis-server / redis-cli; and the service named
 *     by the host of rab-api's / rab-worker's committed REDIS_URL. It is refused when it has `ports:` in either syntax
 *     (short "6379:6379" / "127.0.0.1:6379:6379" / "6379", or long `target:`/`published:`; a loopback bind is refused
 *     too), a `network_mode` (host would bind Redis on the host's interfaces; service:/container: would put it in another
 *     container's namespace), or joins a network that resolves to the host network (name `host`) or whose driver is host,
 *     macvlan or ipvlan (Redis would sit directly on the host or the LAN); any other service with network_mode
 *     service:<that Redis> is refused too (it shares the Redis namespace). `expose:` is also refused, as a review-hygiene
 *     rule: it publishes nothing, but a Redis service then carries no port declaration at all. X1.6 (owner decision
 *     2026-11-12) kept the production Redis on the private Compose network only, as Twenty's `redis` service; it now also
 *     has ACL users (below), and still must never be reachable from outside that network. Not covered (accepted, recorded
 *     in THREAT-MODEL): a forwarder in another service that proxies to rab-redis:6379 and publishes its own port, and
 *     anything outside the committed files.
 *   - compose split (owner decisions 2026-12-19, 3.1-3.4): docker-compose.external-db.yml (the standalone copy of production
 *     for your own database, OpenShip's file) is a deploy combination of its own, with production's required digest and Redis
 *     ACL rules; it must have NO bundled `db` (EXTERNAL_DB_COMBOS), every other deploy combination must have it.
 *   - docker-compose.production.yml and docker-compose.external-db.yml only (productionRedisAclProblems, owner answers 2026-12-19 R2 (a)): rab-redis's ACL users
 *     on the command line break the rules of digitalocean/env/redis-users.acl.example (verify-digitalocean.cjs lintRedisAcl),
 *     or its image, flags, entrypoint, environment, health check or the app's REDIS_URL user differ from the reviewed shape.
 * Scope (owner decision D): the DEPLOY files only. The test-only compose files (system e2e, H6 runtime test, cost harness,
 * BullMQ integration, the weakened rehearsal) and the dev stacks (docker-compose.yml, docker-compose.qa.yml,
 * docker-compose.local-build.yml) are deliberately not checked, except that docker-compose.local-build.yml (the former
 * production file, treated as production by compose-credential-isolation.cjs) gets the Redis rule (REDIS_ONLY_COMBOS).
 */
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const DOCKER_DIR = path.resolve(__dirname, '..');

/** Every deploy combination, relative to packages/rab-docker. Overlays are rendered on top of their base. */
const DEPLOY_COMBOS = Object.freeze([
  ['docker-compose.production.yml'],
  ['docker-compose.image.yml'],
  ['docker-compose.image.yml', 'staging/docker-compose.staging.yml'],
  ['docker-compose.image.yml', 'staging/rehearsal/docker-compose.image-rehearsal.yml'],
  // Owner decisions 24 / 25 (2026-11-21): the DigitalOcean production shape.
  ['docker-compose.image.yml', 'digitalocean/docker-compose.digitalocean.yml'],
  // Owner decisions 2026-12-19 (compose split 3.4, X14): the standalone file for your own database (OpenShip imports it).
  ['docker-compose.external-db.yml'],
]);

/** The deploy combinations with NO bundled db (compose split 3.4): a db service there is refused. */
const EXTERNAL_DB_COMBOS = Object.freeze(['docker-compose.external-db.yml']);
const isExternalDb = (combo) => combo.length === 1 && EXTERNAL_DB_COMBOS.includes(combo[0]);

/**
 * X1.6: files that get ONLY the Redis rule (checkRedisPrivate). docker-compose.local-build.yml builds from source, so the
 * one-image rules do not apply to it, but it is the former production file and compose-credential-isolation.cjs treats it
 * as a production file; its Redis is just as unauthenticated, so it must not publish a port either.
 */
const REDIS_ONLY_COMBOS = Object.freeze([
  ['docker-compose.local-build.yml'],
]);

const IMAGE_VAR = 'CREWFLOW_IMAGE_TAG';
const MIN_API_STOP_GRACE_S = 40;
// <repository or ${CREWFLOW_IMAGE_REPOSITORY...}>@${CREWFLOW_IMAGE_TAG...}: the digest form; a `:` tag cannot appear.
const ONE_IMAGE_REF = /^(\$\{CREWFLOW_IMAGE_REPOSITORY(:-[a-z0-9./_-]+)?\}|[a-z0-9./_:-]+)@\$\{CREWFLOW_IMAGE_TAG(:\?[^}]*)?\}$/;
// The pre-H250 pinned default (owner decision 2026-11-12): `${CREWFLOW_IMAGE_TAG:-sha256:<64 hex>}`. H250 retires it: the
// pinned digest was a pre-H250 image whose db-setup.sh refuses the admin PG_DATABASE_URL. Refused in every combination.
const PINNED_DIGEST_IMAGE_REF = /^(\$\{CREWFLOW_IMAGE_REPOSITORY(:-[a-z0-9./_-]+)?\}|[a-z0-9./_:-]+)@\$\{CREWFLOW_IMAGE_TAG:-sha256:[0-9a-f]{64}\}$/;
// H250: the REQUIRED digest of the production files: `${CREWFLOW_IMAGE_TAG:?<message>}`, a non-empty message without ": ".
const REQUIRED_DIGEST_IMAGE_REF = /^(\$\{CREWFLOW_IMAGE_REPOSITORY(:-[a-z0-9./_-]+)?\}|[a-z0-9./_:-]+)@\$\{CREWFLOW_IMAGE_TAG:\?(?![^}]*: )[^}]+\}$/;
/**
 * The production deploy combinations (formerly the pinned-default ones): the image digest must be REQUIRED there
 * (REQUIRED_DIGEST_IMAGE_REF), and they get the Redis ACL rules (productionRedisAclProblems). The names are kept for the
 * importers; `allowsDefaultDigest` now means "a production combination", never that a default is allowed.
 */
const DEFAULT_DIGEST_COMBOS = Object.freeze(['docker-compose.production.yml', 'docker-compose.external-db.yml']);
const PRODUCTION_COMBOS = DEFAULT_DIGEST_COMBOS;
const isProductionCombo = (combo) => combo.length === 1 && PRODUCTION_COMBOS.includes(combo[0]);
const allowsDefaultDigest = isProductionCombo;
/** DB-SETUP: the bundled db's image expression (no-interpolate render): the official postgres repository, a full digest. */
const DB_IMAGE_REF = /^\$\{CREWFLOW_POSTGRES_IMAGE:-postgres@sha256:[0-9a-f]{64}\}$/;

function durationSeconds(v) {
  if (v === undefined || v === null) return NaN;
  if (typeof v === 'number') return v / 1e9; // compose renders durations as nanoseconds in JSON
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(String(v).trim());
  if (!m) return NaN;
  const n = Number(m[1]);
  return { ms: n / 1000, s: n, m: n * 60, h: n * 3600, undefined: n }[m[2]];
}

/**
 * Pure check of one rendered (non-interpolated) model. Returns a list of problems. `requireDigest` (the production files;
 * `allowDefaultDigest` is its former name, same meaning now): the image line must be `${CREWFLOW_IMAGE_TAG:?<message>}`.
 * No combination may carry a default.
 */
function checkModel(model, label, { requireDigest, allowDefaultDigest = false, externalDb = false } = {}) {
  const required = requireDigest ?? allowDefaultDigest;
  const problems = [];
  const p = (msg) => problems.push(`${label}: ${msg}`);
  const services = model?.services ?? {};
  const api = services['rab-api'];
  const worker = services['rab-worker'];
  if (!api) p('rab-api is missing');
  if (!worker) p('rab-worker is missing');
  if (!api || !worker) return problems;

  // rab-ops removal (PR 2): the separated operations container is gone and must not come back, under any profile.
  if (services['rab-ops']) p('rab-ops: service must not exist (removed; operations run as one-off owner-login commands of rab-api)');
  for (const [name, s] of Object.entries(services)) {
    if (Array.isArray(s?.profiles) && s.profiles.includes('ops')) p(`${name}: an "ops" profile service must not exist (the rab-ops container was removed)`);
    // Review of PR #124 (MEDIUM): no profile-gated service at all in a deploy file (a hidden extra container).
    if (Array.isArray(s?.profiles) && s.profiles.length) p(`${name}: has profiles ${JSON.stringify(s.profiles)} (a deploy file has no profile-gated service; every service starts with the stack)`);
  }

  // PR #125 option A: the one-shot db-setup runs the SAME image (the bootstrap child ships in it). H250: it is the ONE
  // start-up job (the former db-harden is merged into it: it removes CREATEROLE itself).
  const oneShots = ['db-setup'];
  const appServices = ['rab-api', 'rab-worker', ...oneShots].filter((n) => !oneShots.includes(n) || services[n]);
  if (!services['db-setup']) p('db-setup is missing (H250: the one start-up database job, the only service with the admin URL)');
  if (services['db-harden']) p('db-harden: must not exist (H250: merged into db-setup, which removes CREATEROLE itself)');
  for (const name of appServices) {
    const s = services[name];
    if (s.build !== undefined) p(`${name}: has a build section (a server never builds; use the gated image)`);
    const image = String(s.image ?? '');
    if (PINNED_DIGEST_IMAGE_REF.test(image) || /\$\{CREWFLOW_IMAGE_TAG:?-/.test(image)) {
      p(`${name}: image carries a default for ${IMAGE_VAR} (H250: never; the pre-H250 pinned digest cannot run db-setup with the admin URL), got ${JSON.stringify(image)}`);
    } else if (required ? !REQUIRED_DIGEST_IMAGE_REF.test(image) : !ONE_IMAGE_REF.test(image)) {
      p(required
        ? `${name}: image must be <repository>@\${${IMAGE_VAR}:?<message>} (H250: required, a digest, no default, a message without ": "), got ${JSON.stringify(image)}`
        : `${name}: image must be <repository>@\${${IMAGE_VAR}} (one variable, a digest, no default), got ${JSON.stringify(image)}`);
    }
    const vars = [...image.matchAll(/\$\{([A-Z0-9_]+)/g)].map((m) => m[1]);
    for (const v of vars) {
      if (v !== IMAGE_VAR && v !== 'CREWFLOW_IMAGE_REPOSITORY') p(`${name}: image names ${v} (only ${IMAGE_VAR} and CREWFLOW_IMAGE_REPOSITORY)`);
    }
  }
  for (const name of appServices) {
    if (name !== 'rab-api' && String(services[name].image) !== String(api.image)) {
      p(`${name}: image differs from rab-api (${JSON.stringify(services[name].image)} vs ${JSON.stringify(api.image)}): one image variable for both`);
    }
  }

  const dep = worker.depends_on ?? {};
  const onApi = dep['rab-api'];
  if (!onApi || onApi.condition !== 'service_healthy') p('rab-worker: must depend on rab-api with condition service_healthy (API first, Worker after)');
  else if (onApi.restart !== true) p('rab-worker: depends_on rab-api needs restart: true (Compose stops the old Worker before replacing the API)');
  if (!dep['rab-redis'] || dep['rab-redis'].condition !== 'service_healthy') p('rab-worker: must depend on rab-redis with condition service_healthy');
  // C6 (H250): rab-worker ALSO waits for db-setup (completed), checked with rab-api below. The exact set [db-setup, rab-api,
  // rab-redis] is compose-owner-login.cjs's (this gate also renders the test-only rehearsal overlay, which adds its fixtures).
  if (api.depends_on?.['rab-worker']) p('rab-api: must not depend on rab-worker (the API starts first)');

  const envOf = (s) => (Array.isArray(s.environment)
    ? Object.fromEntries(s.environment.map((e) => [e.split('=')[0], e.split('=').slice(1).join('=')]))
    : s.environment ?? {});
  const apiEnv = envOf(api);
  const workerEnv = envOf(worker);
  // H250: db-setup is the one process that migrates; the API only checks (read-only) that the schema is current.
  if ('CREWFLOW_MIGRATE_ON_START' in apiEnv) p('rab-api: must not have CREWFLOW_MIGRATE_ON_START (H250: db-setup migrates; the API never does)');
  if (String(apiEnv.DISABLE_DB_MIGRATIONS) !== 'true') p('rab-api: DISABLE_DB_MIGRATIONS must be "true" (H250: db-setup is the one process that migrates)');
  if ('DISABLE_CRON_JOBS_REGISTRATION' in apiEnv) p('rab-api: DISABLE_CRON_JOBS_REGISTRATION must not be set (the API registers the job schedulers)');
  for (const k of ['DISABLE_DB_MIGRATIONS', 'DISABLE_CRON_JOBS_REGISTRATION']) {
    if (String(workerEnv[k]) !== 'true') p(`rab-worker: ${k} must be "true" (the Worker never migrates or registers schedulers)`);
  }
  if (!(durationSeconds(api.stop_grace_period) >= MIN_API_STOP_GRACE_S)) p(`rab-api: stop_grace_period below ${MIN_API_STOP_GRACE_S}s`);

  // DB-SETUP: the bundled database and the Worker wrapper.
  const db = services.db;
  if (externalDb) {
    if (db) p('db: the external-database file must have no bundled db service (owner decisions 2026-12-19, compose split 3.4)');
  } else if (!db) p('db: the bundled database service is missing (DB-SETUP D3: it replaces docker-compose.local-db.yml)');
  else {
    if (db.build !== undefined) p('db: has a build section');
    if (!DB_IMAGE_REF.test(String(db.image ?? ''))) p(`db: image must be \${CREWFLOW_POSTGRES_IMAGE:-postgres@sha256:<64 hex>} (the official postgres repository by digest), got ${JSON.stringify(db.image)}`);
  }
  // Owner instruction 2026-11-18 (Twenty's Helm wait-for-db): nothing depends on db; db-setup waits for the database itself.
  const depNames = (s) => (Array.isArray(s?.depends_on) ? s.depends_on : Object.keys(s?.depends_on ?? {}));
  for (const [name, svc] of Object.entries(services)) {
    if (depNames(svc).includes('db')) p(`${name}: must not depend on db (with CREWFLOW_BUNDLED_DB=0 it has no container; db-setup waits for the database itself)`);
  }
  // H250 (the Compose equivalent of Kubernetes initContainers): rab-api AND rab-worker start only after db-setup succeeded.
  for (const name of ['rab-api', 'rab-worker']) {
    if (services[name].depends_on?.['db-setup']?.condition !== 'service_completed_successfully') p(`${name}: must depend on db-setup with condition service_completed_successfully (H250: crewflow_owner exists, the schema is current, CREATEROLE is gone)`);
    if (services[name].depends_on?.['db-setup']?.restart !== true) p(`${name}: its depends_on db-setup must set restart: true (C5 stop-then-start, H250: Compose stops the old ${name} before db-setup migrates)`);
  }
  // H250: db-setup starts as exactly ["./db-setup.sh"], waits for the database itself (its committed bounded wait), has no
  // depends_on and no command (the same rule as compose-owner-login.cjs, on the raw expressions of this render).
  const { dbSetupSelfWaitProblems } = require('./compose-owner-login.cjs');
  for (const msg of dbSetupSelfWaitProblems(services)) p(msg);
  // The retired db-harden: nothing depends on it, nothing runs its entrypoint.
  for (const [name, s] of Object.entries(services)) {
    if (depNames(s).includes('db-harden')) p(`${name}: must not depend on db-harden (H250: retired, merged into db-setup)`);
    if (JSON.stringify(s?.entrypoint ?? null) === JSON.stringify(['./db-setup.sh', 'harden']) || asText(s?.command).includes('db-setup.sh harden')) p(`${name}: runs ./db-setup.sh harden (H250: retired; db-setup removes CREATEROLE itself)`);
  }
  // DB-SETUP PID 1 (lead decision 2026-11-12): the cleaning scripts are the ENTRYPOINT (PID 1) and exec the image's tini only
  // once the environment is clean; no command, no compose init (docker-init would keep the admin URL at PID 1).
  for (const [name, entrypoint] of [['rab-api', ['./api-prestart.sh']], ['rab-worker', ['./worker-start.sh']], ['db-setup', ['./db-setup.sh']]]) {
    const s = services[name];
    if (!s) continue;
    const script = entrypoint[0];
    if (JSON.stringify(s.entrypoint ?? null) !== JSON.stringify(entrypoint)) p(`${name}: entrypoint must be exactly ${JSON.stringify(entrypoint)} (DB-SETUP: PID 1 cleans the environment before the init starts)`);
    if (Array.isArray(s.command) ? s.command.length > 0 : (s.command !== undefined && s.command !== null)) p(`${name}: must have no command (${script}, the entrypoint, takes none)`);
    if (s.init === true) p(`${name}: init: true is refused (docker-init would be PID 1 with the admin URL)`);
  }
  return problems.concat(dbTargetVolumeProblems(model, label), checkRedisPrivate(model, label));
}

/**
 * H250 (owner decision 2027-01-02), the INVERSE of the retired-volume rule of 2026-11-18: db-setup writes a CREDENTIAL-FREE
 * hand-over (host, port, database, TLS settings; never a password) to the crewflow-db-target volume at /run/crewflow/db-target;
 * rab-api / rab-worker read it and derive the crewflow_owner URL from it + APP_SECRET. In every combination this gate renders
 * (an overlay included): the volume is declared (a plain local volume: not external, no name override, no driver options) and
 * no other volume is named like it; db-setup mounts it exactly once read-WRITE and rab-api / rab-worker exactly once
 * read-only, each at exactly the directory; no other service mounts it; nothing else (a bind, another volume) is mounted and
 * no tmpfs is placed at / under the directory. The credential contract (the admin URL on db-setup only, "" pins on rab-api /
 * rab-worker) is compose-credential-isolation.cjs / compose-owner-login.cjs's. Pure.
 */
const DB_TARGET_VOLUME = 'crewflow-db-target';
const DB_TARGET_DIR = '/run/crewflow/db-target';
const DB_TARGET_WRITER = 'db-setup';
const DB_TARGET_READERS = Object.freeze(['rab-api', 'rab-worker']);
// Former names (the retired-volume rule), kept for importers.
const RETIRED_TARGET_VOLUME = DB_TARGET_VOLUME;
const RETIRED_TARGET_DIR = DB_TARGET_DIR;
function dbTargetVolumeProblems(model, label) {
  const problems = [];
  const p = (msg) => problems.push(`${label}: ${msg}`);
  const norm = (t) => String(t ?? '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  const under = (t) => { const n = norm(t); return n === DB_TARGET_DIR || n.startsWith(`${DB_TARGET_DIR}/`); };
  const volumes = model?.volumes ?? {};
  const project = model?.name;
  if (!(DB_TARGET_VOLUME in volumes)) p(`volume ${DB_TARGET_VOLUME}: not declared (H250: db-setup's credential-free hand-over, read by rab-api / rab-worker)`);
  for (const [key, v] of Object.entries(volumes)) {
    if (key === DB_TARGET_VOLUME) {
      if (v?.external) p(`volume ${key}: is external (the hand-over is this project's own volume)`);
      if (v?.name !== undefined && v?.name !== null && !(project && String(v.name) === `${project}_${key}`)) p(`volume ${key}: has a name override (it could alias another project's volume)`);
      if ((v?.driver !== undefined && v?.driver !== null && v.driver !== 'local') || (v?.driver_opts && Object.keys(v.driver_opts).length)) p(`volume ${key}: has a non-local driver or driver options (a plain local volume only)`);
    } else if (String(v?.name ?? '').endsWith(DB_TARGET_VOLUME)) p(`volume ${key}: is named like the ${DB_TARGET_VOLUME} hand-over (an alias of it; never)`);
  }
  for (const [name, s] of Object.entries(model?.services ?? {})) {
    let mounts = 0;
    for (const v of Array.isArray(s?.volumes) ? s.volumes : []) {
      const parts = typeof v === 'string' ? v.split(':') : null;
      const type = parts ? (parts[0].startsWith('/') || parts[0].startsWith('.') ? 'bind' : 'volume') : v?.type;
      const source = parts ? parts[0] : v?.source;
      const target = parts ? parts[1] : v?.target;
      const ro = parts ? parts.slice(2).join(':').split(',').includes('ro') : v?.read_only === true;
      const isVolume = type === 'volume' && source === DB_TARGET_VOLUME;
      if (!isVolume && !under(target)) continue;
      if (!isVolume) { p(`${name}: mounts something other than the ${DB_TARGET_VOLUME} volume at ${norm(target)} (only db-setup's hand-over lives there)`); continue; }
      mounts += 1;
      if (norm(target) !== DB_TARGET_DIR) p(`${name}: mounts ${DB_TARGET_VOLUME} at ${norm(target)}, expected exactly ${DB_TARGET_DIR}`);
      if (name === DB_TARGET_WRITER) { if (ro) p(`${name}: mounts ${DB_TARGET_VOLUME} read-only (db-setup writes the hand-over: read-write)`); }
      else if (DB_TARGET_READERS.includes(name)) { if (!ro) p(`${name}: mounts ${DB_TARGET_VOLUME} read-write (only db-setup writes the hand-over; ${name} reads it: :ro)`); }
      else p(`${name}: mounts ${DB_TARGET_VOLUME} (H250: read-write on db-setup, read-only on rab-api / rab-worker, on no other service)`);
    }
    if ((name === DB_TARGET_WRITER || DB_TARGET_READERS.includes(name)) && mounts !== 1) p(`${name}: mounts ${DB_TARGET_VOLUME} ${mounts} times, expected exactly once at ${DB_TARGET_DIR} (${name === DB_TARGET_WRITER ? 'read-write' : 'read-only'})`);
    const tmpfs = s?.tmpfs === undefined || s?.tmpfs === null ? [] : Array.isArray(s.tmpfs) ? s.tmpfs : [s.tmpfs];
    for (const t of tmpfs) if (under(String(t).split(':')[0])) p(`${name}: a tmpfs at ${norm(String(t).split(':')[0])} (it would hide db-setup's hand-over)`);
  }
  return problems;
}
/** Former name (the retired-volume rule, inverted by H250). */
const retiredTargetVolumeProblems = dbTargetVolumeProblems;

/** X1.6: Redis is never reachable from the host (private Compose network only, as in Twenty). */
function checkRedisPrivate(model, label) {
  const services = model?.services ?? {};
  const problems = [];
  if (!services['rab-redis']) problems.push(`${label}: rab-redis is missing`);
  const redisNames = redisServiceNames(services);
  for (const name of redisNames) {
    for (const problem of redisHostExposureProblems(services[name], model?.networks)) problems.push(`${label}: ${name}: ${problem}`);
  }
  // A service sharing a Redis's network namespace (network_mode service:<redis>) reaches 6379 as its own localhost.
  for (const [name, s] of Object.entries(services)) {
    const mode = String(s?.network_mode ?? '');
    const target = /^service:(.+)$/.exec(mode)?.[1];
    if (target && redisNames.includes(target) && !redisNames.includes(name)) {
      problems.push(`${label}: ${name}: sets network_mode "${mode}" (it would share the Redis network namespace); Redis stays on the private Compose network only (X1.6)`);
    }
  }
  return problems;
}

const REDIS_BINARY = /redis-(server|cli)/i;
const asText = (v) => (Array.isArray(v) ? v.map(String).join(' ') : v === undefined || v === null ? '' : String(v));
const envOfService = (s) => (Array.isArray(s?.environment)
  ? Object.fromEntries(s.environment.map((e) => [String(e).split('=')[0], String(e).split('=').slice(1).join('=')]))
  : s?.environment ?? {});

/** The service name in a committed redis:// or rediss:// URL (null for an env-file value, a variable or garbage). */
function redisUrlHost(value) {
  try {
    const url = new URL(String(value ?? ''));
    return url.protocol === 'redis:' || url.protocol === 'rediss:' ? url.hostname || null : null;
  } catch {
    return null;
  }
}

/**
 * Every service that is a Redis (a renamed, second or privately-built Redis gets the same rule): by name or image, by a
 * command / entrypoint / health check that runs redis-server or redis-cli, or as the host of the app's committed REDIS_URL.
 */
function redisServiceNames(services) {
  const urlHosts = new Set(['rab-api', 'rab-worker'].map((n) => redisUrlHost(envOfService(services[n]).REDIS_URL)).filter(Boolean));
  return Object.keys(services).filter((name) => {
    const s = services[name] ?? {};
    return /redis/i.test(name)
      || /redis/i.test(String(s.image ?? ''))
      || REDIS_BINARY.test(asText(s.command))
      || REDIS_BINARY.test(asText(s.entrypoint))
      || REDIS_BINARY.test(asText(s.healthcheck?.test))
      || urlHosts.has(name);
  });
}

/** Network drivers that put a container directly on the host or the LAN, outside the private Compose network. */
const HOST_REACHABLE_DRIVERS = ['host', 'macvlan', 'ipvlan'];

/** One rendered (non-interpolated) port entry, short string or long mapping, for the message. Ports are not secrets. */
function describePort(entry) {
  if (typeof entry === 'string' || typeof entry === 'number') return `short syntax "${entry}"`;
  const e = entry ?? {};
  const host = e.published === undefined || e.published === '' ? 'a random host port' : `host ${e.host_ip ? `${e.host_ip}:` : ''}${e.published}`;
  return `long syntax target ${e.target} -> ${host}`;
}

/**
 * Problems that make a Redis service reachable from outside the private Compose network. `networks` is the model's
 * top-level networks map: each network the service joins is resolved there (its `name`, else its key) and refused when it
 * is the host network or uses a host / macvlan / ipvlan driver.
 */
function redisHostExposureProblems(service, networks = {}) {
  const problems = [];
  const s = service ?? {};
  const joined = Array.isArray(s.networks) ? s.networks : Object.keys(s.networks ?? {});
  for (const key of joined) {
    const net = (networks ?? {})[key] ?? {};
    const resolved = String(net.name ?? key);
    const driver = String(net.driver ?? '');
    if (resolved === 'host' || key === 'host') problems.push(`joins network "${key}", which is the host network; Redis stays on the private Compose network only (X1.6)`);
    else if (HOST_REACHABLE_DRIVERS.includes(driver)) problems.push(`joins network "${key}" with driver ${driver}, which is reachable from the host or the LAN; Redis stays on the private Compose network only (X1.6)`);
  }
  for (const entry of Array.isArray(s.ports) ? s.ports : s.ports ? [s.ports] : []) {
    problems.push(`publishes a port (${describePort(entry)}); Redis is never published (X1.6: private Compose network only, as in Twenty)`);
  }
  const expose = Array.isArray(s.expose) ? s.expose : s.expose ? [s.expose] : [];
  if (expose.length) problems.push(`declares expose (${expose.join(', ')}); a Redis service carries no port declaration (X1.6)`);
  if (s.network_mode !== undefined && s.network_mode !== null && String(s.network_mode) !== '') {
    problems.push(`sets network_mode "${s.network_mode}"; Redis stays on the private Compose network only (X1.6)`);
  }
  return problems;
}

/**
 * docker-compose.production.yml's rab-redis (owner answers 2026-12-19, R2 (a); decision 25.3): the ACL users are config
 * directives on the redis-server command line, with the SAME rules as digitalocean/env/redis-users.acl.example. This renders
 * the `--user` groups as ACL-file lines (the two '#@...@' placeholders replaced by distinct dummy hashes) and runs
 * verify-digitalocean.cjs's lintRedisAcl on them, so both files are held to one rule set. It also refuses: a command without
 * redis-server, protected-mode yes, AOF everysec, noeviction and a maxmemory; --requirepass or --aclfile; a committed hash;
 * an image that is not pinned by digest; an entrypoint that does not fill the placeholders, refuse (exit 64) a missing or
 * malformed REDIS_URL (owner answer H52: the crewflow hash is made inside the container from the password in REDIS_URL) and
 * exec the image's entrypoint; any rab-redis environment beyond REDIS_URL and REDISCLI_AUTH, and the retired
 * CREWFLOW_REDIS_PASSWORD / _SHA256 anywhere; a health check that is not the PING-only user through REDISCLI_AUTH; and a
 * REDIS_URL on rab-api / rab-worker that is not the same required ${REDIS_URL:?...} rab-redis reads. Pure (the model is `docker compose config --no-interpolate` output).
 */
const REDIS_IMAGE_REF = /^\$\{CREWFLOW_REDIS_IMAGE:-redis(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}\}$/;
const REDIS_REQUIRED_FLAGS = Object.freeze([['--protected-mode', 'yes'], ['--appendonly', 'yes'], ['--appendfsync', 'everysec'], ['--maxmemory-policy', 'noeviction']]);
const REDIS_REFUSED_FLAGS = Object.freeze(['--requirepass', '--aclfile', '--masterauth', '--enable-debug-command', '--rename-command']);
const REDIS_PLACEHOLDERS = Object.freeze({ default: '#@default-hash@', crewflow: '#@app-hash@' });
const REDIS_ENTRYPOINT_LINES = Object.freeze([
  'set -eu',
  'app_url="$${REDIS_URL:-}"',
  'unset REDIS_URL',
  'redis://crewflow:*@rab-redis:6379) app_pw="$${app_url#redis://crewflow:}"; app_pw="$${app_pw%@rab-redis:6379}" ;;',
  "*) app_pw='' ;;",
  "''|*[!0-9a-f]*) pw_ok=0 ;;",
  'if [ "$$pw_ok" != 1 ] || [ "$${#app_pw}" -lt 32 ]; then',
  'exit 64',
  `app_hash="$$(printf '%s' "$$app_pw" | sha256sum | cut -c1-64)"`,
  'unset app_pw pw_ok',
  // The SHA-256 of an empty value is refused for both hashes (an unset password variable; a failed random read).
  `''|*[!0-9a-f]*|e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855) app_ok=0 ;;`,
  `''|*[!0-9a-f]*|e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855) default_ok=0 ;;`,
  'default_hash="$$(head -c 32 /dev/urandom | sha256sum | cut -c1-64)"',
  `'#@default-hash@') arg="#$$default_hash" ;;`,
  `'#@app-hash@') arg="#$$app_hash" ;;`,
  'exec docker-entrypoint.sh "$$@"',
]);
/**
 * The WHOLE rab-redis entrypoint script, exactly (security review of #506, M1): trimmed lines, blank lines and `#` comment
 * lines dropped, compared line for line, so a later edit cannot add `set -x`, an echo of the URL or password, a forced
 * pw_ok, a re-export or a shadowed exit while the required lines above are still present. Any change to the script is a
 * change of this constant, i.e. a reviewed gate change.
 */
const REDIS_ENTRYPOINT_SCRIPT = Object.freeze([
  "set -eu",
  "app_url=\"$${REDIS_URL:-}\"",
  "unset REDIS_URL",
  "case \"$$app_url\" in",
  "redis://crewflow:*@rab-redis:6379) app_pw=\"$${app_url#redis://crewflow:}\"; app_pw=\"$${app_pw%@rab-redis:6379}\" ;;",
  "*) app_pw='' ;;",
  "esac",
  "unset app_url",
  "case \"$$app_pw\" in",
  "''|*[!0-9a-f]*) pw_ok=0 ;;",
  "*) pw_ok=1 ;;",
  "esac",
  "if [ \"$$pw_ok\" != 1 ] || [ \"$${#app_pw}\" -lt 32 ]; then",
  "echo 'rab-redis: REFUSED - REDIS_URL must be exactly redis://crewflow:<password>@rab-redis:6379 with a password of 32+ lower-case hex characters (openssl rand -hex 32). Value not shown. Nothing was started.' >&2",
  "exit 64",
  "fi",
  "app_hash=\"$$(printf '%s' \"$$app_pw\" | sha256sum | cut -c1-64)\"",
  "unset app_pw pw_ok",
  "case \"$$app_hash\" in",
  "''|*[!0-9a-f]*|e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855) app_ok=0 ;;",
  "*) app_ok=1 ;;",
  "esac",
  "if [ \"$$app_ok\" != 1 ] || [ \"$${#app_hash}\" -ne 64 ]; then",
  "echo 'rab-redis: REFUSED - could not hash the REDIS_URL password. Nothing was started.' >&2",
  "exit 70",
  "fi",
  "default_hash=\"$$(head -c 32 /dev/urandom | sha256sum | cut -c1-64)\"",
  "case \"$$default_hash\" in",
  "''|*[!0-9a-f]*|e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855) default_ok=0 ;;",
  "*) default_ok=1 ;;",
  "esac",
  "if [ \"$$default_ok\" != 1 ] || [ \"$${#default_hash}\" -ne 64 ] || [ \"$$default_hash\" = \"$$app_hash\" ]; then",
  "echo 'rab-redis: REFUSED - could not make the default user hash. Nothing was started.' >&2",
  "exit 70",
  "fi",
  "for arg do",
  "shift",
  "case \"$$arg\" in",
  "'#@default-hash@') arg=\"#$$default_hash\" ;;",
  "'#@app-hash@') arg=\"#$$app_hash\" ;;",
  "esac",
  "set -- \"$$@\" \"$$arg\"",
  "done",
  "unset app_hash default_hash app_ok default_ok",
  "exec docker-entrypoint.sh \"$$@\"",
]);
const redisScriptLines = (script) => String(script ?? '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
const PRODUCTION_REDIS_URL = /^\$\{REDIS_URL:\?[^}]+\}$/;
const BUNDLED_REDIS_MARKER = 'CREWFLOW_BUNDLED_REDIS';
const RETIRED_REDIS_KEYS = /\$\{CREWFLOW_REDIS_PASSWORD(_SHA256)?[:}?-]/;
function productionRedisAclProblems(model, label) {
  const problems = [];
  const p = (msg) => problems.push(`${label}: rab-redis: ${msg}`);
  const services = model?.services ?? {};
  const s = services['rab-redis'];
  if (!s) return [`${label}: rab-redis is missing`];
  if (!REDIS_IMAGE_REF.test(String(s.image ?? ''))) p('image must be ${CREWFLOW_REDIS_IMAGE:-redis[:tag]@sha256:<64 hex>} (pinned by digest, never a tag)');
  const cmd = Array.isArray(s.command) ? s.command.map(String) : [];
  if (cmd[0] !== 'redis-server') p('command must start with redis-server (a list, one argument per item)');
  for (const [flag, value] of REDIS_REQUIRED_FLAGS) {
    const at = cmd.indexOf(flag);
    if (at < 0 || cmd[at + 1] !== value || cmd.lastIndexOf(flag) !== at) p(`command must carry ${flag} ${value} exactly once`);
  }
  if (cmd.filter((t) => t === '--maxmemory').length !== 1) p('command must carry --maxmemory exactly once');
  for (const flag of REDIS_REFUSED_FLAGS) if (cmd.includes(flag)) p(`command must not carry ${flag} (the ACL users below are the only authentication)`);
  // The --user groups, as ACL-file lines.
  const lines = [];
  const seen = { default: 0, crewflow: 0 };
  for (let i = 0; i < cmd.length; i += 1) {
    if (cmd[i] !== '--user') continue;
    const group = [];
    for (let j = i + 1; j < cmd.length && !cmd[j].startsWith('--'); j += 1) group.push(cmd[j]);
    const name = group[0];
    const filled = group.map((t) => {
      if (t === REDIS_PLACEHOLDERS[name]) { seen[name] += 1; return `#${(name === 'default' ? 'd' : 'a').repeat(64)}`; }
      if (t.startsWith('#')) p(`user ${name}: a committed password hash (only the placeholder ${REDIS_PLACEHOLDERS[name] ?? '(none for this user)'} is allowed; the entrypoint fills it)`);
      return t;
    });
    lines.push(['user', ...filled].join(' '));
  }
  if (seen.default !== 1) p(`user default: must carry the placeholder ${REDIS_PLACEHOLDERS.default} exactly once (the per-start random hash)`);
  if (seen.crewflow !== 1) p(`user crewflow: must carry the placeholder ${REDIS_PLACEHOLDERS.crewflow} exactly once (made from the password in REDIS_URL)`);
  if (!lines.some((l) => /^user healthcheck\s/.test(l))) p('user healthcheck: missing (the PING-only health check user)');
  // Lazy: verify-digitalocean.cjs is only needed for this production check.
  const { lintRedisAcl } = require('../digitalocean/verify-digitalocean.cjs');
  for (const problem of lintRedisAcl(lines.join('\n'))) p(`ACL (the same rules as digitalocean/env/redis-users.acl.example): ${problem}`);
  // The entrypoint: fills the placeholders, fails closed on the hash, execs the image's entrypoint.
  const ep = Array.isArray(s.entrypoint) ? s.entrypoint.map(String) : [];
  const scriptLines = String(ep[2] ?? '').split(/\r?\n/).map((l) => l.trim());
  if (ep.length !== 4 || ep[0] !== '/bin/sh' || ep[1] !== '-c' || ep[3] !== 'rab-redis') p('entrypoint must be ["/bin/sh", "-c", <the ACL script>, "rab-redis"]');
  for (const line of REDIS_ENTRYPOINT_LINES) if (!scriptLines.includes(line)) p(`entrypoint script is missing the line: ${line}`);
  const actual = redisScriptLines(ep[2]);
  if (JSON.stringify(actual) !== JSON.stringify(REDIS_ENTRYPOINT_SCRIPT)) {
    const at = actual.findIndex((l, i) => l !== REDIS_ENTRYPOINT_SCRIPT[i]);
    p(`entrypoint script differs from the reviewed script (first difference at line ${at < 0 ? REDIS_ENTRYPOINT_SCRIPT.length + 1 : at + 1} of ${REDIS_ENTRYPOINT_SCRIPT.length}; no line may be added, removed or reordered)`);
  }
  // Environment (H52): REDIS_URL (required, the app's own expression) and the health check's non-secret REDISCLI_AUTH, nothing else.
  const env = envOfService(s);
  const redisUrl = String(env.REDIS_URL ?? '');
  if (!PRODUCTION_REDIS_URL.test(redisUrl)) p('environment REDIS_URL must be ${REDIS_URL:?<message>} (required; the crewflow ACL hash is made from its password)');
  if (env.REDISCLI_AUTH !== 'healthcheck') p('environment REDISCLI_AUTH must be "healthcheck" (the PING-only user; never the app password)');
  for (const k of Object.keys(env)) if (k !== 'REDIS_URL' && k !== 'REDISCLI_AUTH') p(`environment ${k}: rab-redis receives only REDIS_URL and REDISCLI_AUTH`);
  if (!/--user healthcheck\b/.test(asText(s.healthcheck?.test))) p('healthcheck must run redis-cli --user healthcheck (PING-only, through REDISCLI_AUTH)');
  for (const name of ['rab-api', 'rab-worker']) {
    const appEnv = envOfService(services[name]);
    const url = String(appEnv.REDIS_URL ?? '');
    if (!PRODUCTION_REDIS_URL.test(url) || url !== redisUrl) problems.push(`${label}: ${name}: REDIS_URL must be the same required \${REDIS_URL:?...} rab-redis builds the crewflow ACL user from`);
    // #506 security review L1: the app refuses on boot any REDIS_URL rab-redis would refuse (user crewflow, host rab-redis,
    // port 6379, 32+ lower-case hex: bundledRedisUrlProblem, redis-connection-profiles.ts), without relying on depends_on.
    // It does so only while this literal, non-secret marker is pinned; an interpolated or missing value fails here.
    if (appEnv[BUNDLED_REDIS_MARKER] !== 'true') problems.push(`${label}: ${name}: environment ${BUNDLED_REDIS_MARKER} must be pinned to exactly "true" (the app then refuses any REDIS_URL that is not the bundled rab-redis's)`);
  }
  // The retired keys (H52) never come back, on any service.
  for (const [name, svc] of Object.entries(services)) {
    for (const [k, v] of Object.entries(envOfService(svc))) if (/^CREWFLOW_REDIS_PASSWORD(_SHA256)?$/.test(k) || RETIRED_REDIS_KEYS.test(String(v))) problems.push(`${label}: ${name}: environment ${k} uses the retired CREWFLOW_REDIS_PASSWORD / _SHA256 (owner answer H52: REDIS_URL only)`);
  }
  return problems;
}

function render(files) {
  const args = ['compose', '--project-directory', DOCKER_DIR];
  for (const f of files) args.push('-f', path.resolve(DOCKER_DIR, f)); // relative to packages/rab-docker, or absolute
  // Every profile is enabled so a profile-gated service (a re-added ops container) is rendered and refused, never hidden.
  args.push('--profile', '*', 'config', '--no-interpolate', '--no-env-resolution', '--format', 'json');
  return JSON.parse(execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}

function main() {
  let problems = [];
  for (const combo of DEPLOY_COMBOS) {
    const label = combo.join(' + ');
    let model;
    try {
      model = render(combo);
    } catch (e) {
      problems.push(`${label}: docker compose config failed: ${String(e.stderr || e.message).trim().slice(0, 400)}`);
      continue;
    }
    const found = checkModel(model, label, { requireDigest: isProductionCombo(combo), externalDb: isExternalDb(combo) })
      .concat(isProductionCombo(combo) ? productionRedisAclProblems(model, label) : []);
    console.log(`[compose-one-image] ${found.length ? 'FAIL' : 'PASS'} ${label}`);
    problems = problems.concat(found);
  }
  for (const combo of REDIS_ONLY_COMBOS) {
    const label = `${combo.join(' + ')} (Redis rule only)`;
    let model;
    try {
      model = render(combo);
    } catch (e) {
      problems.push(`${label}: docker compose config failed: ${String(e.stderr || e.message).trim().slice(0, 400)}`);
      continue;
    }
    const found = checkRedisPrivate(model, label);
    console.log(`[compose-one-image] ${found.length ? 'FAIL' : 'PASS'} ${label}`);
    problems = problems.concat(found);
  }
  for (const msg of problems) console.error(`[compose-one-image] ${msg}`);
  if (problems.length) process.exit(1);
  console.log(`[compose-one-image] OK: ${DEPLOY_COMBOS.length} deploy combinations use one image variable (${IMAGE_VAR}, required, no default), db-setup first (H250), API next, Worker after; no Redis port is reachable from the host in any of the ${DEPLOY_COMBOS.length + REDIS_ONLY_COMBOS.length} combinations`);
}

module.exports = { checkModel, checkRedisPrivate, productionRedisAclProblems, REDIS_IMAGE_REF, dbTargetVolumeProblems, retiredTargetVolumeProblems, DB_TARGET_VOLUME, DB_TARGET_DIR, RETIRED_TARGET_VOLUME, RETIRED_TARGET_DIR, redisHostExposureProblems, render, DEPLOY_COMBOS, REDIS_ONLY_COMBOS, ONE_IMAGE_REF, PINNED_DIGEST_IMAGE_REF, REQUIRED_DIGEST_IMAGE_REF, DB_IMAGE_REF, DEFAULT_DIGEST_COMBOS, PRODUCTION_COMBOS, isProductionCombo, allowsDefaultDigest, EXTERNAL_DB_COMBOS, isExternalDb };
if (require.main === module) main();
