'use strict';
/**
 * RESTRICTED REDIS ACL — CI only (owner answers 2026-12-19, R1 / R2 / R7). Starts docker-compose.production.yml's OWN
 * rab-redis (its image, its ACL entrypoint and its redis-server command line, read from the compose file, never retyped) on
 * 127.0.0.1:6379, so the test suites can run as the restricted `crewflow` ACL user and the job fails on any ACL denial.
 *
 *   node packages/rab-docker/scripts/ci-restricted-redis.cjs start   # env: REDIS_CI_APP_PASSWORD, REDIS_CI_AUDIT_PASSWORD,
 *                                                                     #      REDIS_CI_TEST_ADMIN_PASSWORD, and the audit and
 *                                                                     #      test users' SHA-256 as <name>_SHA256 (computed by
 *                                                                     #      the workflow); the app user's hash is made by the
 *                                                                     #      production entrypoint from REDIS_URL (H52)
 *   node packages/rab-docker/scripts/ci-restricted-redis.cjs check   # env: REDIS_CI_AUDIT_PASSWORD; fails on any ACL LOG entry
 *   node packages/rab-docker/scripts/ci-restricted-redis.cjs stop    # removes the container by its exact name
 *
 * Two CI-only additions, neither of which changes `crewflow`, `default` or `healthcheck`:
 *   ciaudit  ACL LOG and INFO only (`-@all +acl|log +info`): production has no admin user that could read them.
 *   citest   the suites' OWN setup and observation commands the app user may not run, and nothing else: FLUSHDB (a test's
 *            reset), MONITOR (admin-health-indicators' observer) and CLIENT KILL (metadata-l1-cache.service.spec's
 *            server-side `CLIENT KILL TYPE pubsub`, owner decision 2026-12-22, H3 (b): CI-only, this user only), plus what an
 *            ioredis connection needs (PING, INFO, SELECT, QUIT, CLIENT SETNAME/GETNAME/ID/INFO). `~*` only so FLUSHDB may
 *            act on every key; with -@all it reads and writes no key by itself. tools/check-redis-acl-no-client-kill.cjs
 *            (ci-security) fails if a production or app ACL definition ever grants CLIENT KILL. The tests reach it as
 *            TEST_REDIS_ADMIN_URL
 *            (helpers/test-redis.ts); the application under test always uses REDIS_URL, the crewflow user.
 * Two detectors: ACL LOG (every NOPERM on a command, key or channel, and every failed login, with who and what) and the
 * INFO errorstats counters NOAUTH / NOPERM / WRONGPASS (a client that never authenticated gets NOAUTH, which ACL LOG does
 * not record). `start` snapshots the counters after its own probes; `check` fails if any grew.
 * `start` proves the detector before any suite runs: as `crewflow` it runs a few commands production must deny (CONFIG GET,
 * KEYS, DEBUG, CLIENT SETINFO, CLIENT KILL on a client id that does not exist; never a flush or SHUTDOWN), logs in as `default` with a wrong password and runs GET as
 * `healthcheck`; each must be refused AND appear in ACL LOG. Then the log is reset.
 * Passwords come from the environment only (generated per run in the workflow); nothing here prints one or a hash.
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { render, productionRedisAclProblems } = require('./compose-one-image.cjs');

const CONTAINER = 'crewtest-r-restricted-redis';
const PRODUCTION = 'docker-compose.production.yml';
/**
 * CI only (owner H192): the container's /data (where the production command line's AOF, `appendfsync everysec`, is
 * written) is a tmpfs, so an AOF write never waits on the runner disk the disposable PostgreSQL is writing to. Redis's
 * latency guide: AOF write(2)/fdatasync(2) can block while another process does I/O, and a Redis write slower than the
 * request-path client's 150 ms commandTimeout fails a request (the invitation limiter's fail-closed 503). The production
 * command line, image and entrypoint are unchanged (productionRedisRunSpec, pinned by compose-one-image.test.cjs);
 * production keeps its named volume. The container is thrown away after the job, so nothing durable is lost.
 */
const CI_DATA_TMPFS = '/data:rw,noexec,nosuid,size=1g';
/** The CI-only test user's whole command set (see the header). */
const CITEST_COMMANDS = Object.freeze(['-@all', '+flushdb', '+monitor', '+ping', '+info', '+select', '+quit', '+client|setname', '+client|getname', '+client|id', '+client|info', '+client|kill']);
/**
 * The three SHA-256 values come from the workflow's shell step (`printf %s "$pw" | sha256sum`), never from this script:
 * no JavaScript here hashes a password. The plain passwords are still read, but only to log in (redis-cli AUTH through
 * REDISCLI_AUTH). A hash that does not match its password shows up at once: that user's probe below gets WRONGPASS.
 */
function hashFromEnv(name) {
  const v = process.env[name] ?? '';
  if (!/^[0-9a-f]{64}$/.test(v)) throw new Error(`${name} must be the SHA-256 (64 lower-case hex characters) the workflow computed`);
  return v;
}

/** `${NAME:-default}` / `${NAME:?message}` / `${NAME}` against the environment (the subset the rab-redis service uses). */
function interpolate(text, env = process.env) {
  return String(text).replace(/\$\{([A-Z0-9_]+)(?::([-?])([^}]*))?\}/g, (_, name, op, arg) => {
    const v = env[name];
    if (v !== undefined && v !== '') return v;
    if (op === '-') return arg;
    throw new Error(`${name} is not set${op === '?' ? ` (${arg})` : ''}`);
  });
}

/** The production rab-redis service as `docker run` arguments (image, entrypoint, command), plus the CI-only audit user. */
function productionRedisRunSpec(model, { auditHash, testAdminHash }) {
  const problems = productionRedisAclProblems(model, PRODUCTION);
  if (problems.length) throw new Error(`the production rab-redis does not pass its own lint:\n${problems.join('\n')}`);
  const s = model.services['rab-redis'];
  const [shell, dashC, script, name] = s.entrypoint;
  return {
    image: interpolate(s.image),
    entrypoint: shell,
    // `config --no-interpolate` keeps compose's `$$` escapes; the shell must see one `$`.
    args: [dashC, script.split('$$').join('$'), name, ...s.command.map((t) => interpolate(t)),
      '--user', 'ciaudit', 'on', 'resetpass', `#${auditHash}`, 'resetkeys', 'resetchannels', '-@all', '+acl|log', '+info',
      '--user', 'citest', 'on', 'resetpass', `#${testAdminHash}`, 'resetkeys', '~*', 'resetchannels', ...CITEST_COMMANDS],
  };
}

function docker(args, opts = {}) {
  return spawnSync('docker', args, { encoding: 'utf8', ...opts });
}

/** redis-cli inside the container as `user`; the password travels as REDISCLI_AUTH in the environment, never in argv. */
function cli(user, password, args, { json = false } = {}) {
  const r = docker(['exec', '-e', 'REDISCLI_AUTH', CONTAINER, 'redis-cli', '--no-auth-warning', ...(json ? ['-3', '--json'] : []), '--user', user, ...args], {
    env: { ...process.env, REDISCLI_AUTH: password },
  });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

/** ACL LOG entries as objects (RESP3 maps in --json; RESP2 key/value arrays are paired too). */
function aclLog(auditPassword) {
  const r = cli('ciaudit', auditPassword, ['ACL', 'LOG', '1000'], { json: true });
  let parsed;
  try { parsed = JSON.parse(r.out || '[]'); } catch { throw new Error(`ACL LOG did not answer JSON: ${r.out.slice(0, 200)}`); }
  if (!Array.isArray(parsed)) throw new Error(`ACL LOG did not answer a list: ${r.out.slice(0, 200)}`);
  return parsed.map((e) => {
    if (!Array.isArray(e)) return e;
    const o = {};
    for (let i = 0; i + 1 < e.length; i += 2) o[e[i]] = e[i + 1];
    return o;
  });
}
/** The error-reply counters that mean an access problem (INFO errorstats; absent = 0). */
const WATCHED_ERRORS = Object.freeze(['NOAUTH', 'NOPERM', 'WRONGPASS']);
function errorStats(auditPassword) {
  const r = cli('ciaudit', auditPassword, ['INFO', 'errorstats']);
  if (!/# Errorstats/.test(r.out)) throw new Error(`INFO errorstats was not answered: ${r.out.slice(0, 200)}`);
  return Object.fromEntries(WATCHED_ERRORS.map((k) => [k, Number(new RegExp(`^errorstat_${k}:count=(\\d+)`, 'm').exec(r.out)?.[1] ?? 0)]));
}
const STATS_FILE = path.join(process.env.RUNNER_TEMP || os.tmpdir(), `${'crewtest-r-restricted-redis'}.errorstats.json`);
const describeEntry = (e) => `reason=${e.reason} context=${e.context} object=${e.object} username=${e.username} count=${e.count}`;

function waitHealthy(timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const r = cli('healthcheck', 'healthcheck', ['PING']);
    if (r.out === 'PONG') return;
    const state = docker(['inspect', '-f', '{{.State.Status}} {{.State.ExitCode}}', CONTAINER]).stdout.trim();
    if (state.startsWith('exited')) {
      // Security review of #506 (L1): Redis echoes a bad ACL line, which carries '#<sha256>'; the app hash is no longer
      // computed (or masked) by the workflow, so every 64-hex run is redacted before the log is shown.
      const logs = `${docker(['logs', CONTAINER]).stdout}${docker(['logs', CONTAINER]).stderr}`.replace(/[0-9a-fA-F]{64}/g, '<redacted-sha256>');
      throw new Error(`rab-redis exited (${state}):\n${logs}`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
  throw new Error('rab-redis did not answer PING within 60 s');
}

function start() {
  const app = process.env.REDIS_CI_APP_PASSWORD ?? '';
  const audit = process.env.REDIS_CI_AUDIT_PASSWORD ?? '';
  const testAdmin = process.env.REDIS_CI_TEST_ADMIN_PASSWORD ?? '';
  if ([app, audit, testAdmin].some((v) => v.length < 32) || new Set([app, audit, testAdmin]).size !== 3) throw new Error('REDIS_CI_APP_PASSWORD, REDIS_CI_AUDIT_PASSWORD and REDIS_CI_TEST_ADMIN_PASSWORD must be three different values of 32+ characters');
  if (!/^[0-9a-f]{32,}$/.test(app)) throw new Error('REDIS_CI_APP_PASSWORD must be 32+ lower-case hex characters (openssl rand -hex 32), as the production rab-redis requires');
  // H52: the app user's hash is made by the production entrypoint itself, from REDIS_URL (the path production runs).
  const auditHash = hashFromEnv('REDIS_CI_AUDIT_PASSWORD_SHA256');
  const testAdminHash = hashFromEnv('REDIS_CI_TEST_ADMIN_PASSWORD_SHA256');
  if (auditHash === testAdminHash) throw new Error('the two CI password hashes must differ');
  const spec = productionRedisRunSpec(render([PRODUCTION]), { auditHash, testAdminHash });
  docker(['rm', '-f', CONTAINER]);
  // The URL travels in the environment (`-e REDIS_URL` names it; the value is never on a command line).
  const run = docker(['run', '-d', '--name', CONTAINER, '-p', '127.0.0.1:6379:6379', '--tmpfs', CI_DATA_TMPFS, '-e', 'REDIS_URL', '--entrypoint', spec.entrypoint, spec.image, ...spec.args], {
    env: { ...process.env, REDIS_URL: `redis://crewflow:${app}@rab-redis:6379` },
  });
  if (run.status !== 0) throw new Error(`docker run failed: ${run.stderr}`);
  waitHealthy();
  console.log(`[restricted-redis] ${CONTAINER} runs ${spec.image} with docker-compose.production.yml's ACL users`);

  // The detector works: each of these must be refused and recorded.
  const denials = [];
  // `logged`: an ACL refusal, which ACL LOG records. DEBUG is refused earlier by Redis itself (enable-debug-command is off
  // by default), before the ACL check, so it is not an ACL LOG entry.
  const expectRefused = (label, user, password, args, re, { logged = true } = {}) => {
    const r = cli(user, password, args);
    if (!re.test(r.out)) throw new Error(`${label}: expected a refusal, got: ${r.out.slice(0, 200)}`);
    if (logged) denials.push(label);
    console.log(`[restricted-redis] refused as expected: ${label}`);
  };
  const ok = (label, user, password, args, want) => {
    const r = cli(user, password, args);
    if (r.out !== want) throw new Error(`${label}: expected ${want}, got: ${r.out.slice(0, 200)}`);
    console.log(`[restricted-redis] allowed as expected: ${label}`);
  };
  ok('crewflow PING', 'crewflow', app, ['PING'], 'PONG');
  ok('crewflow SET', 'crewflow', app, ['SET', 'ci:restricted:probe', '1', 'EX', '60'], 'OK');
  ok('crewflow DEL', 'crewflow', app, ['DEL', 'ci:restricted:probe'], '1');
  const info = cli('crewflow', app, ['INFO', 'memory']);
  if (!/^used_memory:\d+/m.test(info.out)) throw new Error(`crewflow INFO memory (BullMQ, the Health card) was not answered: ${info.out.slice(0, 200)}`);
  console.log('[restricted-redis] allowed as expected: crewflow INFO memory (BullMQ, the Health card)');
  ok('crewflow CLIENT SETNAME (BullMQ)', 'crewflow', app, ['CLIENT', 'SETNAME', 'ci-probe'], 'OK');
  expectRefused('crewflow CONFIG GET', 'crewflow', app, ['CONFIG', 'GET', 'maxmemory'], /NOPERM/);
  expectRefused('crewflow KEYS', 'crewflow', app, ['KEYS', 'ci:*'], /NOPERM/);
  expectRefused('crewflow DEBUG', 'crewflow', app, ['DEBUG', 'SLEEP', '0'], /NOPERM|DEBUG command not allowed/, { logged: false });
  expectRefused('crewflow CLIENT SETINFO (R7)', 'crewflow', app, ['CLIENT', 'SETINFO', 'LIB-NAME', 'ci'], /NOPERM/);
  expectRefused('crewflow ACL LOG', 'crewflow', app, ['ACL', 'LOG'], /NOPERM/);
  // H3 (b), owner 2026-12-22: only the CI-only citest user may run CLIENT KILL; the app user never. The id matches no client.
  expectRefused('crewflow CLIENT KILL (only the CI-only citest user may)', 'crewflow', app, ['CLIENT', 'KILL', 'ID', '999999999'], /NOPERM/);
  expectRefused('healthcheck GET', 'healthcheck', 'healthcheck', ['GET', 'x'], /NOPERM/);
  ok('citest PING', 'citest', testAdmin, ['PING'], 'PONG');
  ok('citest CLIENT KILL (the metadata L1 cache suite; this id matches no client)', 'citest', testAdmin, ['CLIENT', 'KILL', 'ID', '999999999'], '0');
  expectRefused('citest GET (the test user is limited to its own setup commands)', 'citest', testAdmin, ['GET', 'x'], /NOPERM/);
  expectRefused('citest CONFIG GET', 'citest', testAdmin, ['CONFIG', 'GET', 'maxmemory'], /NOPERM/);
  expectRefused('default with a guessed password', 'default', app, ['PING'], /WRONGPASS|invalid username-password/i);
  const log = aclLog(audit);
  if (log.length < denials.length) throw new Error(`ACL LOG recorded ${log.length} entries for ${denials.length} refusals: the detector does not work`);
  const reset = cli('ciaudit', audit, ['ACL', 'LOG', 'RESET']);
  if (reset.out !== 'OK') throw new Error(`ACL LOG RESET failed: ${reset.out.slice(0, 200)}`);
  if (aclLog(audit).length !== 0) throw new Error('ACL LOG is not empty after RESET');
  const stats = errorStats(audit);
  if (stats.NOPERM < 1 || stats.WRONGPASS < 1) throw new Error(`INFO errorstats did not count the probes' refusals (${JSON.stringify(stats)}): the detector does not work`);
  fs.writeFileSync(STATS_FILE, JSON.stringify(stats));
  console.log(`[restricted-redis] the detector works (${denials.length} refusals recorded, log reset); the suites may run`);
}

function check() {
  const audit = process.env.REDIS_CI_AUDIT_PASSWORD ?? '';
  const log = aclLog(audit);
  for (const e of log) console.log(`[restricted-redis] ACL LOG: ${describeEntry(e)}`);
  const before = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
  const after = errorStats(audit);
  const grew = WATCHED_ERRORS.filter((k) => after[k] > (before[k] ?? 0)).map((k) => `${k} +${after[k] - (before[k] ?? 0)}`);
  if (grew.length) console.log(`[restricted-redis] error replies during the suites: ${grew.join(', ')}`);
  if (log.length || grew.length) {
    console.error(`::error::access errors while the suites ran as the restricted crewflow user (ACL LOG entries: ${log.length}; ${grew.join(', ') || 'no counter growth'}). Fix the caller; never widen the ACL without an owner decision.`);
    process.exit(1);
  }
  console.log('[restricted-redis] OK: no ACL denial, no NOPERM / NOAUTH / WRONGPASS reply while the suites ran as crewflow');
}

/**
 * Diagnostic output only (owner H192), run after a failed suites step: it prints and never fails the job (exit 0 always),
 * so no pass/fail decision changes. INFO persistence (AOF status, aof_delayed_fsync), every INFO errorstats counter (an OOM
 * or a timeout-related error would show here, not only the three watched above), the /data mount, and the container's own
 * log, where Redis writes "Asynchronous AOF fsync is taking too long (disk is busy?)". Runs as ciaudit (+info only); the
 * log carries no password; any 64-hex run is redacted anyway (the ACL hashes are on the command line, never logged).
 */
function diagnose() {
  const audit = process.env.REDIS_CI_AUDIT_PASSWORD ?? '';
  const say = (line) => console.log(`[restricted-redis diagnostic] ${line}`);
  const redact = (s) => String(s).replace(/[0-9a-f]{64}/gi, '<64-hex redacted>');
  try {
    const persistence = cli('ciaudit', audit, ['INFO', 'persistence']).out.split(/\r?\n/).filter((l) => /^(aof_|rdb_last_bgsave_status|latest_fork_usec|loading:)/.test(l));
    for (const l of persistence) say(`INFO persistence ${l}`);
    const errors = cli('ciaudit', audit, ['INFO', 'errorstats']).out.split(/\r?\n/).filter((l) => /^errorstat_/.test(l));
    say(errors.length ? `INFO errorstats ${errors.join(' ')}` : 'INFO errorstats: no error replies counted');
    const stats = cli('ciaudit', audit, ['INFO', 'stats']).out.split(/\r?\n/).filter((l) => /^(total_error_replies|rejected_connections|total_commands_processed):/.test(l));
    for (const l of stats) say(`INFO stats ${l}`);
    say(`/data mount: ${docker(['inspect', '-f', '{{json .HostConfig.Tmpfs}}', CONTAINER]).stdout.trim() || 'not a tmpfs'}`);
    const logs = docker(['logs', '--tail', '200', CONTAINER]);
    for (const l of redact(`${logs.stdout ?? ''}${logs.stderr ?? ''}`).split(/\r?\n/).filter(Boolean)) say(`log ${l}`);
  } catch (e) {
    say(`could not collect everything: ${redact(e.message)}`);
  }
}

function stop() {
  docker(['rm', '-f', CONTAINER]);
}

module.exports = { interpolate, productionRedisRunSpec, CONTAINER, CITEST_COMMANDS };
if (require.main === module) {
  const cmd = process.argv[2];
  try {
    if (cmd === 'start') start();
    else if (cmd === 'check') check();
    else if (cmd === 'stop') stop();
    else if (cmd === 'diagnose') diagnose();
    else throw new Error('usage: ci-restricted-redis.cjs start|check|diagnose|stop');
  } catch (e) {
    console.error(`::error::[restricted-redis] ${e.message}`);
    process.exit(1);
  }
}
