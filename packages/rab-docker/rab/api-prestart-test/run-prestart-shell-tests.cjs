#!/usr/bin/env node
/*
 * Shell-level tests for the API start: packages/rab-docker/rab/api-prestart.sh (the image's API command since Phase B P7)
 * and packages/rab-docker/rab/start.sh (retired as a migrating entrypoint; now only delegates to api-prestart.sh), for
 * the Worker start, packages/rab-docker/rab/worker-start.sh, and for the one-shot packages/rab-docker/rab/db-setup.sh.
 * H250 (owner decision 2027-01-02 05:55, database setup the Twenty Helm way, ONE start-up job): db-setup alone receives the
 * ADMIN URL (its PG_DATABASE_URL) and APP_SECRET; it waits, runs the migrate child (crewflow_owner with the password derived
 * from APP_SECRET, the migrations, CREATEROLE removed, db:doctor) and writes ONE credential-free line, the database address,
 * to /run/crewflow/db-target/target (the crewflow-db-target volume). rab-api and rab-worker mount it read-only, build their
 * own crewflow_owner URL from it and APP_SECRET (owner-url-from-target.js), and refuse an admin URL.
 *
 * Runs the REAL scripts with the image's shell (BusyBox sh in node:24-alpine, same base as the production image) inside a
 * throwaway container per case. Every node entrypoint they could call is replaced by a stub mounted at its real path,
 * INCLUDING the migration entrypoints (setup-db.js, deploy-prepare.js, the retired prestart-migrate.js) and the
 * bootstrap-admin command, so the tests prove the API start never runs any of them. The two hand-over scripts are NOT
 * stubbed: owner-url-from-target.ts and write-db-target.ts are bundled from the repository with its esbuild and mounted at
 * their image paths (with the pure-JavaScript pg / pg-connection-string packages their URL policy resolves), so every
 * hand-over case runs the image's own validation. No database, no network, no secrets. Needs Docker and `yarn install`
 * (CI: ci-security.yaml deployment-config).
 *
 * Usage: node packages/rab-docker/rab/api-prestart-test/run-prestart-shell-tests.cjs
 */
'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const IMAGE = 'node:24-alpine';
const PRESTART = path.resolve(__dirname, '..', 'api-prestart.sh');
const START = path.resolve(__dirname, '..', 'start.sh');
const WORKER_START = path.resolve(__dirname, '..', 'worker-start.sh');
const DB_SETUP = path.resolve(__dirname, '..', 'db-setup.sh');
const SCRIPTS_DIR = '/app/packages/rab-server/dist/database/typeorm/scripts';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'crewflow-prestart-'));
const stubs = path.join(work, 'stubs');
fs.mkdirSync(stubs);

// H250: the REAL hand-over scripts, bundled (one CommonJS file each; db-target.ts, one-url.ts and the URL policy are pure).
// pg-url-policy.ts loads pg-connection-string through the installed pg (require.resolve at run time), so pg and
// pg-connection-string are mounted read-only at /app/node_modules. Fail closed without esbuild: never a silent stand-in.
const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const OWNER_URL_FROM_TARGET = `${SCRIPTS_DIR}/owner-login/owner-url-from-target.js`;
const WRITE_DB_TARGET = `${SCRIPTS_DIR}/owner-login/write-db-target.js`;
const DB_TARGET_DIR = '/run/crewflow/db-target';
const bundles = path.join(work, 'bundles');
fs.mkdirSync(bundles);
let esbuild;
try {
  esbuild = require(require.resolve('esbuild', { paths: [REPO] }));
} catch {
  console.log('FAIL | the repository esbuild is required to bundle the real hand-over scripts (run yarn install)');
  process.exit(1);
}
for (const name of ['owner-url-from-target', 'write-db-target']) {
  esbuild.buildSync({
    entryPoints: [path.join(REPO, 'packages/rab-server/src/database/typeorm/scripts/owner-login', `${name}.ts`)],
    bundle: true, platform: 'node', target: 'node20', format: 'cjs', logLevel: 'error', outfile: path.join(bundles, `${name}.js`),
  });
}
// The package directory of an installed package, from its main entry (pg-connection-string's "exports" hides package.json).
const packageDir = (name, from) => {
  let d = path.dirname(require.resolve(name, { paths: [from] }));
  while (path.basename(d) !== name && path.dirname(d) !== d) d = path.dirname(d);
  if (path.basename(d) !== name) throw new Error(`the package directory of ${name} was not found`);
  return d;
};
const PG_DIR = packageDir('pg', REPO);
const PG_CS_DIR = packageDir('pg-connection-string', PG_DIR);
// A stand-in for owner-url-from-target.js, ONLY for the shell's own shape check (cases 16f): prints /ctl/ownerurl-out and
// exits with /ctl/ownerurl (default 0).
fs.writeFileSync(path.join(stubs, 'ownerurlstub.js'), `
const fs = require('fs');
const read = (f, d) => { try { return fs.readFileSync(f, 'utf8'); } catch { return d; } };
console.error('STUB ownerurlstub argv=' + (process.argv.slice(2).join('|') || '-'));
process.stdout.write(read('/ctl/ownerurl-out', ''));
process.exit(Number(read('/ctl/ownerurl', '0').trim()));
`);
// Each stub reports the environment it actually received, from the kernel's view, then exits with the code in /ctl/<name>.
// DB-SETUP: also the CA path it got, whether the ADMIN sentinel is in its own kernel environment (admin=) and in PID 1's
// (admin1=; in this harness PID 1 is the script itself until it execs) — present|absent, the value is never printed — and
// short hashes of its PG_DATABASE_URL (url=) and PG_ADMIN_URL (aurl=). The bootstrap-child stub writes NO file: the real
// child writes none either.
const stub = (name) => `
const fs = require('fs');
const keys = (p) => fs.readFileSync(p, 'utf8').split('\\0').filter(Boolean).map((kv) => kv.split('=')[0]).sort();
const readCtl = (f, d) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return d; } };
// /ctl/<name>-seq (comma-separated exit codes, one per run; the counter needs a writable /tmp) wins over /ctl/<name>.
const seq = readCtl('/ctl/${name}-seq', null);
let code;
if (seq !== null) {
  const n = Number(readCtl('/tmp/${name}-attempts', '0')) + 1;
  try { fs.writeFileSync('/tmp/${name}-attempts', String(n)); } catch {}
  const list = seq.split(',');
  code = Number(list[Math.min(n, list.length) - 1]);
} else code = Number(readCtl('/ctl/${name}', '0'));
const raw = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
const admin = raw('/proc/self/environ').includes('ADMINSENTINEL') ? 'present' : 'absent';
const admin1 = raw('/proc/1/environ').includes('ADMINSENTINEL') ? 'present' : 'absent';
const url = require('crypto').createHash('sha256').update(process.env.PG_DATABASE_URL || '').digest('hex').slice(0, 12);
const aurl = require('crypto').createHash('sha256').update(process.env.PG_ADMIN_URL || '').digest('hex').slice(0, 12);
// The login of PG_DATABASE_URL (the user name only, never the password), so a case can prove which login a process holds.
const login = (() => { try { return decodeURIComponent(new URL(process.env.PG_DATABASE_URL || '').username) || '-'; } catch { return '-'; } })();
console.log('STUB ${name} tf=' + (process.env.CREWFLOW_DB_TARGET_FILE ? 'set' : '-') + ' pid=' + process.pid + ' ppid=' + process.ppid + ' t=' + process.hrtime.bigint() + ' upgrade=' + (process.env.CREWFLOW_UPGRADE_INCOMPLETE || '-') + ' ca=' + (process.env.PG_SSL_CA_CERT_PATH || '-') + ' admin=' + admin + ' admin1=' + admin1 + ' url=' + url + ' aurl=' + aurl + ' login=' + login + ' argv=' + (process.argv.slice(2).join('|') || '-') + ' self=' + keys('/proc/self/environ').join(',') + ' pid1=' + keys('/proc/1/environ').join(','));
process.exit(code);
`;
const STUBS = {
  check: `${SCRIPTS_DIR}/check-pending-migrations.js`,
  // H250: the entity-cache epoch bump, at every API start after the schema check and before serving.
  cacheepoch: `${SCRIPTS_DIR}/api-start-cache-epoch.js`,
  main: '/app/packages/rab-server/dist/main.js',
  // Must never run from the API start:
  migrate: `${SCRIPTS_DIR}/prestart-migrate.js`,
  setupdb: `${SCRIPTS_DIR}/setup-db.js`,
  deployprepare: `${SCRIPTS_DIR}/deploy-prepare.js`,
  command: '/app/packages/rab-server/dist/command/main.js',
  // O3 C2: the one-shot job scheduler registration (the image carries the Worker dist).
  register: '/app/packages/rab-worker/dist/register-schedulers.js',
  // DB-SETUP: the bootstrap child (the only admin connection) and the Worker's main (exec'd by worker-start.sh).
  bootstrap: `${SCRIPTS_DIR}/owner-login/bootstrap-owner-login.js`,
  workermain: '/app/packages/rab-worker/dist/main.js',
};
for (const name of Object.keys(STUBS)) fs.writeFileSync(path.join(stubs, `${name}.js`), stub(name));
// DB-SETUP PID 1: the image's tini (node:24-alpine has none). Like the real one it stays the process it was exec'd as (PID 1
// when the script was PID 1), runs its arguments as a CHILD, forwards TERM/INT and exits with the child's status; it
// reports whether the ADMIN sentinel is in its own kernel environment (the value is never printed).
const TINI = '/sbin/tini';
fs.writeFileSync(path.join(stubs, 'tini.sh'), [
  '#!/bin/sh',
  '[ "$1" = -s ] && shift',
  '[ "$1" = -- ] && shift',
  'adm=absent; tr "\\000" "\\n" < /proc/$$/environ | grep -q ADMINSENTINEL && adm=present',
  'pwv=absent; tr "\\000" "\\n" < /proc/$$/environ | grep -q "^PG_DATABASE_PASSWORD=" && pwv=present',
  'echo "STUB tini pid=$$ admin=$adm pgpw=$pwv argc=$#"',
  '"$@" &',
  'child=$!',
  'trap \'kill -TERM "$child" 2>/dev/null\' TERM INT',
  'wait "$child"',
  '',
].join('\n'), { mode: 0o755 });
fs.chmodSync(path.join(stubs, 'tini.sh'), 0o755);
// Owner-login architecture: the short-lived migrate child (Agent 1). It reports its environment like the other stubs, prints
// /ctl/migrate-result (the TWENTY_MIGRATE_RESULT line) when present, and exits with the next code of /ctl/migrate-seq
// (comma-separated; the attempt counter lives in the container's writable /tmp), so a 69-then-0 retry can be driven.
const MIGRATE_CHILD = `${SCRIPTS_DIR}/migrate/twenty/twenty-migrate.js`;
fs.writeFileSync(path.join(stubs, 'twentymigrate.js'), `
const fs = require('fs');
const keys = (p) => fs.readFileSync(p, 'utf8').split('\\0').filter(Boolean).map((kv) => kv.split('=')[0]).sort();
const read = (f, d) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return d; } };
const n = Number(read('/tmp/migrate-attempts', '0')) + 1;
// Best effort: a --read-only container (the shipped rab-api has no tmpfs) cannot keep the counter; single-code cases need none.
try { fs.writeFileSync('/tmp/migrate-attempts', String(n)); } catch {}
const seq = read('/ctl/migrate-seq', '0').split(',');
const code = Number(seq[Math.min(n, seq.length) - 1]);
const url = require('crypto').createHash('sha256').update(process.env.PG_DATABASE_URL || '').digest('hex').slice(0, 12);
const login = (() => { try { return decodeURIComponent(new URL(process.env.PG_DATABASE_URL || '').username) || '-'; } catch { return '-'; } })();
console.log('STUB twentymigrate attempt=' + n + ' approval=' + (process.env.CREWFLOW_MIGRATION_APPROVED || '') + ' url=' + url + ' login=' + login + ' ca=' + (process.env.PG_SSL_CA_CERT_PATH || '-') + ' argv=' + (process.argv.slice(2).join('|') || '-') + ' self=' + keys('/proc/self/environ').join(','));
const result = read('/ctl/migrate-result', '');
if (result) console.log('TWENTY_MIGRATE_RESULT ' + result);
process.exit(code);
`);

// RETIRED by H250 (the start scripts no longer swap an admin URL): still mounted at its old path so cases 16c / 16f2 can
// prove it never runs. Security review of #493, L1: the start scripts' one-URL swap helper. Like the real one (one-url-owner-url.ts) it reads the
// environment only and prints exactly `<sha256 of the admin URL>:<the crewflow_owner URL>` on stdout; here the password is
// a fixed stand-in (the real one is derived from APP_SECRET). /ctl/oneurlowner forces a refusal exit code; /ctl/oneurlowner-shape
// = bad prints a malformed digest. It reports on stderr whether the ADMIN sentinel is in its environment (it must be: it is
// the one short-lived process that reads the admin URL after the migrate child).
const ONE_URL_HELPER = `${SCRIPTS_DIR}/owner-login/one-url-owner-url.js`;
const ONE_URL_STUB_PW = 'DERIVEDstub0123456789abcdefABCDEF0123456789x';
const oneUrlOwner = (adminUrl) => { const u = new URL(adminUrl.trim()); u.username = 'crewflow_owner'; u.password = ONE_URL_STUB_PW; return u.toString(); };
fs.writeFileSync(path.join(stubs, 'oneurlowner.js'), `
const fs = require('fs');
const read = (f, d) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return d; } };
const code = Number(read('/ctl/oneurlowner', '0'));
const admin = fs.readFileSync('/proc/self/environ', 'utf8').includes('ADMINSENTINEL') ? 'present' : 'absent';
console.error('STUB oneurlowner admin=' + admin + ' argv=' + (process.argv.slice(2).join('|') || '-'));
if (code !== 0) { console.error('[one-url] REFUSED - stub refusal'); process.exit(code); }
const raw = (process.env.PG_DATABASE_URL || '').trim();
const u = new URL(raw);
u.username = 'crewflow_owner';
u.password = ${JSON.stringify(ONE_URL_STUB_PW)};
const digest = require('crypto').createHash('sha256').update(raw).digest('hex');
process.stdout.write((read('/ctl/oneurlowner-shape', '') === 'bad' ? 'zz' : digest) + ':' + u.toString() + '\\n');
`);

// `cmd` runs a shell line instead of a script. H250, the hand-over (/run/crewflow/db-target):
//   target: { dir, mode: 'ro' | 'rw' } binds a host directory there (as shipped: rw on db-setup, ro on rab-api / rab-worker);
//   handover: a tmpfs there owned by 1000, prepared before the script runs (it is then exec'd, so it stays PID 1):
//     { content }       the file holds exactly `content`;
//     { content, unreadable: true }  ... with mode 000 (run the case as 1000:1000: root would still read it);
//     { dir: true }     a DIRECTORY at the file's path;
//     {}                an empty tmpfs (no file: db-setup never ran, or failed);
//   neither: nothing is mounted there (the directory is missing too).
//   ownerUrlStub: the stand-in above instead of the real owner-url-from-target.js.
function run(name, env, { ctl = {}, entry = 'api-prestart.sh', withPrestart = true, dockerArgs = [], cmd = null, execSetup = false, target = null, handover = null, ownerUrlStub = false } = {}) {
  // db-setup.sh waits for the database before the child (section 15); the harness has no database (--network none), so
  // every other db-setup case runs with CREWFLOW_DB_WAIT_SECONDS=0 (do not wait) unless it sets the variable itself.
  if ((entry.startsWith('db-setup.sh') || (cmd && cmd.includes('db-setup'))) && !Object.prototype.hasOwnProperty.call(env, 'CREWFLOW_DB_WAIT_SECONDS')) {
    env = { ...env, CREWFLOW_DB_WAIT_SECONDS: '0' };
  }
  const ctlDir = path.join(work, `ctl-${name}`);
  fs.mkdirSync(ctlDir);
  for (const [k, v] of Object.entries(ctl)) fs.writeFileSync(path.join(ctlDir, k), String(v));
  // execSetup: db-setup.sh mounted with its image mode (0555 in rab/Dockerfile), so the compose wrapper's `exec ./db-setup.sh`
  // runs it exactly as in the image (the repository file is 0644).
  let setupFile = DB_SETUP;
  if (execSetup) {
    setupFile = path.join(work, `db-setup-${name}.sh`);
    fs.copyFileSync(DB_SETUP, setupFile);
    fs.chmodSync(setupFile, 0o555);
  }
  const args = ['run', '--rm', '--network', 'none', ...dockerArgs, '-w', '/app', '-v', `${START}:/app/start.sh:ro`, '-v', `${WORKER_START}:/app/worker-start.sh:ro`, '-v', `${setupFile}:/app/db-setup.sh:ro`];
  if (withPrestart) args.push('-v', `${PRESTART}:/app/api-prestart.sh:ro`);
  for (const [stubName, target] of Object.entries(STUBS)) args.push('-v', `${path.join(stubs, `${stubName}.js`)}:${target}:ro`);
  args.push('-v', `${path.join(stubs, 'twentymigrate.js')}:${MIGRATE_CHILD}:ro`);
  args.push('-v', `${path.join(stubs, 'oneurlowner.js')}:${ONE_URL_HELPER}:ro`);
  args.push('-v', `${path.join(stubs, 'tini.sh')}:${TINI}:ro`);
  args.push('-v', `${ownerUrlStub ? path.join(stubs, 'ownerurlstub.js') : path.join(bundles, 'owner-url-from-target.js')}:${OWNER_URL_FROM_TARGET}:ro`);
  args.push('-v', `${path.join(bundles, 'write-db-target.js')}:${WRITE_DB_TARGET}:ro`);
  args.push('-v', `${PG_DIR}:/app/node_modules/pg:ro`);
  if (!PG_CS_DIR.startsWith(`${PG_DIR}${path.sep}`)) args.push('-v', `${PG_CS_DIR}:/app/node_modules/pg-connection-string:ro`);
  if (target) args.push('-v', `${target.dir}:${DB_TARGET_DIR}${target.mode === 'ro' ? ':ro' : ''}`);
  let prepare = '';
  if (handover) {
    args.push('--tmpfs', `${DB_TARGET_DIR}:uid=1000,gid=1000,mode=0755`);
    if (handover.dir) prepare = `mkdir ${DB_TARGET_DIR}/target && `;
    else if (handover.content !== undefined) {
      fs.writeFileSync(path.join(ctlDir, 'handover-content'), handover.content);
      prepare = `cat /ctl/handover-content > ${DB_TARGET_DIR}/target && ${handover.unreadable ? `chmod 000 ${DB_TARGET_DIR}/target && ` : ''}`;
    }
    // extra: { name: content } more files in the hand-over directory (a reused pre-2026-11-18 volume: owner-password, ...).
    for (const [i, [extraName, extraContent]] of Object.entries(handover.extra ?? {}).entries()) {
      fs.writeFileSync(path.join(ctlDir, `handover-extra-${i}`), extraContent);
      prepare += `cat /ctl/handover-extra-${i} > ${DB_TARGET_DIR}/${extraName} && `;
    }
  }
  args.push('-v', `${ctlDir}:/ctl:ro`);
  for (const [k, v] of Object.entries(env)) args.push('-e', `${k}=${v}`);
  const [script, ...scriptArgs] = entry.split(' ');
  const quote = (a) => `'${String(a).split("'").join("'\\''")}'`;
  if (cmd) args.push(IMAGE, 'sh', '-c', `${prepare}${cmd}`);
  else if (prepare) args.push(IMAGE, 'sh', '-c', `${prepare}exec sh /app/${script}${scriptArgs.map((a) => ` ${quote(a)}`).join('')}`);
  else args.push(IMAGE, 'sh', `/app/${script}`, ...scriptArgs);
  const r = spawnSync('docker', args, { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

// Owner-login architecture: CREWFLOW_MIGRATE_ON_START is required on the API; the failure delay is 0 except where a case
// measures it.
// Owner decision 2026-11-18 (Twenty's way): PG_DATABASE_URL is the crewflow_owner URL, from the environment. OWNER_PW is a
// valid bundled password (32+ of A-Z a-z 0-9 _ -), so the same URL serves db-setup's mode (a) cases too.
const OWNER_PW = `ownerpw${'0123456789abcdef'.repeat(4)}`;
const RUNTIME_URL = `postgres://crewflow_owner:${OWNER_PW}@db:5432/crewflow?sslmode=verify-full`;
const BASE = {
  NODE_ENV: 'production',
  PG_DATABASE_URL: RUNTIME_URL,
  APP_SECRET: 'x'.repeat(40),
  CREWFLOW_MIGRATE_ON_START: 'false',
  CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS: '0',
};
let failures = 0;
const check = (label, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} | ${label}${cond ? '' : `\n${detail}`}`);
  if (!cond) failures++;
};
const line = (out, who) => (out.split('\n').find((l) => l.startsWith(`STUB ${who} `)) || '');
const keysOf = (l, which) => ((l.match(new RegExp(`${which}=([^ ]*)`)) || [])[1] || '').split(',').filter(Boolean);
const NEVER = ['migrate', 'setupdb', 'deployprepare', 'command'];
const noMigration = (out) => NEVER.every((n) => !line(out, n));

// 1. Default start: read-only check, then main.js as PID 1 with its environment intact. No migration entrypoint ran.
let r = run('default', BASE);
const main = line(r.out, 'main');
check('1a default start: check ran, main started (exit 0)', r.code === 0 && line(r.out, 'check') && main, r.out);
check('1b no migration / bootstrap entrypoint ran', noMigration(r.out), r.out);
// DB-SETUP PID 1: the script execs tini (PID 1 from then on), which runs main.js as its child.
const underTini = (out, who) => /STUB tini pid=1 /.test(out) && / ppid=1 /.test(line(out, who)) && !/ pid=1 /.test(line(out, who));
check('1c tini is PID 1 after exec, main.js its child, with the runtime environment', underTini(r.out, 'main') && keysOf(main, 'self').includes('APP_SECRET') && keysOf(main, 'self').includes('PG_DATABASE_URL'), r.out);
// 1d. The five RETIRED first-admin inputs (owner H66/H90 (a); H43: a retired key warns, never refuses) are not refused here and
//     reach main.js unchanged (the API itself logs the one warning; nothing reads them).
const BOOTSTRAP_INPUTS = { BOOTSTRAP_ADMIN_EMAIL: 'admin@example.test', BOOTSTRAP_ADMIN_FIRST_NAME: 'First', BOOTSTRAP_ADMIN_LAST_NAME: 'Admin', BOOTSTRAP_ADMIN_ORG_SLUG: 'platform', BOOTSTRAP_ADMIN_ORG_NAME: 'Platform' };
r = run('bootstrap-inputs', { ...BASE, ...BOOTSTRAP_INPUTS });
check('1d the retired BOOTSTRAP_ADMIN_EMAIL and name / organisation inputs are not refused (H43) and reach main.js', r.code === 0 && Object.keys(BOOTSTRAP_INPUTS).every((k) => keysOf(line(r.out, 'main'), 'self').includes(k)), r.out);
r = run('bootstrap-inputs-password', { ...BASE, ...BOOTSTRAP_INPUTS, BOOTSTRAP_ADMIN_PASSWORD: 'x' });
check('1e ...but never with BOOTSTRAP_ADMIN_PASSWORD -> refused (64), nothing ran', r.code === 64 && !line(r.out, 'main') && /BOOTSTRAP_ADMIN_PASSWORD must never be set/.test(r.out) && !/STUB tini/.test(r.out), r.out);

// 2. Pending migrations (the restricted check fails) -> refused, main never starts, still nothing migrates.
r = run('pending', BASE, { ctl: { check: 1 } });
check('2 schema behind the code -> exit 65, main never starts, nothing migrates', r.code === 65 && !line(r.out, 'main') && noMigration(r.out), r.out);

// 3. Any migration/bootstrap credential or approval on the api service -> refused before anything runs.
const FORBIDDEN = [
  'DATABASE_URL_UNPOOLED', 'CREWFLOW_MIGRATION_DATABASE_URL', 'CREWFLOW_PRESTART_MIGRATION_DATABASE_URL', 'CREWFLOW_PROVISIONER_DATABASE_URL',
  'CREWFLOW_BOOTSTRAP_PASSWORD', 'CREWFLOW_APP_BOOTSTRAP_PASSWORD', 'CREWFLOW_MIGRATOR_PASSWORD', 'CREWFLOW_MIGRATION_PHASE',
  'CREWFLOW_MIGRATION_APPROVED', 'ALLOW_PRODUCTION_DB_COMMANDS',
  // Security review L-4: command authority and the production identity bootstrap flag.
  'DB_TARGET', 'CREWFLOW_DEPLOYMENT_IDENTITY_BOOTSTRAP',
  // Retired separated-mode operations variables (the removed rab-ops container): refused if present.
  'CREWFLOW_OPS_RUN', 'PG_OPS_APP_DATABASE_URL', 'CREWFLOW_OPS_ACTOR_SOURCE', 'CREWFLOW_OPS_ACTOR_ID', 'CREWFLOW_OPS_CHANGE_REF',
  // Owner-login architecture: one PG_DATABASE_URL, no role password, no mode switch. (One-URL plan §3.4: the retired
  // provisioner switches left this list; they are accepted and ignored, case 3r below. Its credential stays above.)
  'DATABASE_URL', 'DATABASE_DIRECT_URL', 'PG_DATABASE_REPLICA_URL', 'PG_WORKER_DATABASE_URL', 'CREWFLOW_WORKER_BOOTSTRAP_PASSWORD',
  'CREWFLOW_OWNER_PASSWORD', 'CREWFLOW_OWNER_BOOTSTRAP_PASSWORD', 'PG_DATABASE_PASSWORD', 'PG_DATABASE_APP_PASSWORD', 'CREWFLOW_DB_MODE',
  // ASSERTION CHANGE (owner decision C1, 2026-11-05): DISABLE_DB_MIGRATIONS left this list — it is accepted (case 9).
  // CREWFLOW_UPGRADE_INCOMPLETE is retired (OWNER-DB-ULTIMATE Part B3): an inherited value is refused.
  'CREWFLOW_UPGRADE_INCOMPLETE',
  // First platform administrator: there is no bootstrap password; one is refused.
  'BOOTSTRAP_ADMIN_PASSWORD',
];
// Final review F5: the approval is now a token naming the exact pending set (pending-<count>-<sha256>); a well-formed token
// is refused on the API exactly like any other value (by name), and so is the retired constant.
const APPROVAL_TOKEN = `pending-1-${'0'.repeat(64)}`;
for (const name of FORBIDDEN) {
  r = run(`forbidden-${name}`, { ...BASE, [name]: name === 'CREWFLOW_MIGRATION_APPROVED' ? APPROVAL_TOKEN : 'x' });
  check(`3 ${name} on the api service -> refused (64), nothing ran`, r.code === 64 && !line(r.out, 'check') && !line(r.out, 'main') && !line(r.out, 'bootstrap') && noMigration(r.out), r.out);
}
// 3r. One-URL plan §3.4 (Stream 2): the retired provisioner switches and the retired sweep interval are no longer refused
// (main.js ignores them and logs one warning); the provisioner CREDENTIAL is still refused (the FORBIDDEN list above).
r = run('retired-provisioner-switches', { ...BASE, CREWFLOW_PROVISIONER_ENABLED: 'true', CREWFLOW_PROVISIONER_ANYTHING: 'x', WORKSPACE_PROVISIONER_INTERVAL_SECONDS: '300' });
check('3r retired provisioner switches / interval on the api service -> not refused: check ran, main started, nothing migrated', r.code === 0 && line(r.out, 'check') && line(r.out, 'main') && noMigration(r.out), r.out);
// 3s. DENIAL (security review of PR #484, LOW): a retired-prefix name shaped like a credential is still refused, value never shown.
for (const name of ['CREWFLOW_PROVISIONER_PASSWORD', 'CREWFLOW_PROVISIONER_DIRECT_URL', 'CREWFLOW_PROVISIONER_api_token', 'CREWFLOW_PROVISIONER_SECRET_KEY']) {
  r = run(`retired-credential-${name}`, { ...BASE, [name]: 'S3cret-do-not-print' });
  check(`3s ${name} on the api service -> refused (64), named, value not shown, nothing ran`, r.code === 64 && r.out.includes(name) && !r.out.includes('S3cret-do-not-print') && !line(r.out, 'check') && !line(r.out, 'main') && noMigration(r.out), r.out);
}
r = run('forbidden-legacy-approval', { ...BASE, CREWFLOW_MIGRATION_APPROVED: 'apply-pending-migrations' });
check('3 CREWFLOW_MIGRATION_APPROVED=apply-pending-migrations (retired) on the api service -> refused (64), nothing ran', r.code === 64 && !line(r.out, 'check') && !line(r.out, 'main') && noMigration(r.out), r.out);

// 4. The retired opt-in prestart migration (approval + one-time credential) is refused, not run.
r = run('old-optin', { ...BASE, CREWFLOW_MIGRATION_APPROVED: 'apply-pending-migrations', CREWFLOW_PRESTART_MIGRATION_DATABASE_URL: 'postgres://bootstrap@db/rab', DB_TARGET: 'production' });
check('4 retired opt-in prestart migration -> refused (64), no migration step', r.code === 64 && noMigration(r.out) && !line(r.out, 'main'), r.out);

// 5. start.sh (old default CMD) never migrates: it delegates to api-prestart.sh, or refuses when that is missing.
r = run('start-sh', BASE, { entry: 'start.sh' });
check('5a start.sh -> api-prestart path: check ran, main started, nothing migrated', r.code === 0 && line(r.out, 'check') && line(r.out, 'main') && noMigration(r.out), r.out);
r = run('start-sh-forbidden', { ...BASE, DATABASE_URL_UNPOOLED: 'postgres://crewflow@db/rab' }, { entry: 'start.sh' });
check('5b start.sh with a migration credential -> refused (64), nothing ran', r.code === 64 && !line(r.out, 'main') && noMigration(r.out), r.out);
r = run('start-sh-missing', BASE, { entry: 'start.sh', withPrestart: false });
check('5c start.sh without api-prestart.sh in the image -> refused (64), never falls back to migrating', r.code === 64 && !line(r.out, 'main') && noMigration(r.out), r.out);

// 6. Docker hardening H6: the isolation report. Never a refusal — it names each control the platform did not apply.
// The PID gap is host-dependent: with no --pids-limit the container's pids.max is "max" on Docker Desktop but a systemd
// TasksMax value (e.g. 17436) on GitHub runners, so the report correctly names "no PID limit" only on the former.
r = run('isolation-default', BASE, { dockerArgs: ['--pids-limit', '-1'] });
check('6a Docker defaults (root, 14 capabilities, writable root, no memory limit) -> WARNING naming each gap, still starts', r.code === 0 && line(r.out, 'main') &&
  r.out.includes('api-prestart: WARNING runtime isolation weaker than docker-compose.production.yml declares (running as root; capabilities in the bounding set (CapBnd=') &&
  /\(CapBnd=[0-9a-f]{16}\); no-new-privileges is off; root filesystem is writable(; no PID limit)?; no memory limit\): uid=0 .* pids\.max=(max|\d+) memory\.max=max /.test(r.out), r.out);
r = run('isolation-declared', BASE, { dockerArgs: ['--user', '1000:1000', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--pids-limit', '256', '--memory', '768m'] });
check('6b the production rab-api settings -> "runtime isolation as declared", no warning, starts', r.code === 0 && line(r.out, 'main') &&
  r.out.includes('api-prestart: runtime isolation as declared: uid=1000 CapBnd=0000000000000000 NoNewPrivs=1 root=read-only pids.max=256 memory.max=805306368') && !/WARNING/.test(r.out), r.out);
check('6c the report prints no environment value', !r.out.includes(BASE.APP_SECRET) && !r.out.includes(OWNER_PW), r.out);

// 7. Owner decision "never drop a security setting silently": CREWFLOW_RUNTIME_ISOLATION=enforce refuses (64) when any
// declared control is missing, before the schema check or main.js. Each case removes exactly one control.
const PROD = ['--user', '1000:1000', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--pids-limit', '256', '--memory', '768m'];
const without = (...drop) => {
  const out = [];
  for (let i = 0; i < PROD.length; i += 1) {
    if (drop.includes(PROD[i])) { if (PROD[i] !== '--read-only') i += 1; continue; }
    out.push(PROD[i]);
  }
  return out;
};
const ENFORCE = { ...BASE, CREWFLOW_RUNTIME_ISOLATION: 'enforce' };
const refusedBy = (out, re) => /api-prestart: REFUSED - runtime isolation weaker than declared and CREWFLOW_RUNTIME_ISOLATION=enforce \(/.test(out) && re.test(out);
r = run('enforce-full', ENFORCE, { dockerArgs: PROD });
check('7a enforce + every declared control -> starts, "as declared ... mode=enforce"', r.code === 0 && line(r.out, 'check') && line(r.out, 'main') &&
  r.out.includes('api-prestart: runtime isolation as declared: uid=1000 CapBnd=0000000000000000 NoNewPrivs=1 root=read-only pids.max=256 memory.max=805306368 mode=enforce'), r.out);
for (const [label, args, re] of [
  ['root user', ['--user', '0:0', ...without('--user')], /running as root/],
  ['another uid', ['--user', '1234:1234', ...without('--user')], /uid 1234, expected 1000/],
  ['capabilities kept (no cap_drop)', without('--cap-drop'), /capabilities in the bounding set \(CapBnd=[0-9a-f]{16}\)/],
  ['no-new-privileges off', without('--security-opt'), /no-new-privileges is off/],
  ['writable root (no read_only)', without('--read-only'), /root filesystem is writable/],
  ['no memory limit', without('--memory'), /no memory limit/],
]) {
  r = run(`enforce-${label.replace(/[^a-z]+/g, '-')}`, ENFORCE, { dockerArgs: args });
  check(`7b enforce + ${label} -> refused (64) naming the control; neither the schema check nor main ran`, r.code === 64 && refusedBy(r.out, re) && !line(r.out, 'check') && !line(r.out, 'main'), r.out);
}
// PID limit: Docker Desktop leaves pids.max "max" with --pids-limit -1; hosts whose systemd caps every container (GitHub
// runners: TasksMax) DO limit PIDs, so there the control is genuinely present and enforce must start.
r = run('enforce-no-pids', ENFORCE, { dockerArgs: [...without('--pids-limit'), '--pids-limit', '-1'] });
if (/pids\.max=max /.test(r.out)) {
  check('7c enforce + no PID limit -> refused (64) naming it', r.code === 64 && refusedBy(r.out, /no PID limit/) && !line(r.out, 'main'), r.out);
} else {
  check('7c enforce + no compose PID limit on a host that caps PIDs itself -> the host limit is reported and the API starts', r.code === 0 && /pids\.max=\d+ /.test(r.out) && line(r.out, 'main'), r.out);
}
for (const [n, value] of ['ENFORCE', 'Enforce', 'yes', 'true', 'strict'].entries()) {
  r = run(`isolation-invalid-${n}`, { ...BASE, CREWFLOW_RUNTIME_ISOLATION: value }, { dockerArgs: PROD });
  check(`7d CREWFLOW_RUNTIME_ISOLATION=${value} -> refused (64), nothing ran`, r.code === 64 && /api-prestart: REFUSED - CREWFLOW_RUNTIME_ISOLATION must be "warn" or "enforce"/.test(r.out) && !line(r.out, 'check') && !line(r.out, 'main'), r.out);
}
r = run('isolation-warn-explicit', { ...BASE, CREWFLOW_RUNTIME_ISOLATION: 'warn' }, { dockerArgs: without('--read-only') });
check('7e warn (explicit) + a missing control -> starts and warns, naming it', r.code === 0 && line(r.out, 'main') && /api-prestart: WARNING runtime isolation weaker than docker-compose\.production\.yml declares \(root filesystem is writable\): .* mode=warn /.test(r.out), r.out);

// 8. Owner-login architecture: the database start-up settings and the migrate-on-start child (M0 §7 exit codes).
const MIGRATE_ON = { ...BASE, CREWFLOW_MIGRATE_ON_START: 'true', CREWFLOW_MIGRATION_APPROVAL_MODE: 'none' };
const migrated = (out) => line(out, 'twentymigrate');
const RESULT = (o) => JSON.stringify({ state: 'CHAIN-PARTIAL', applied: [], pending: ['1786730000000-Broken'], ...o });
// OWNER-DB-ULTIMATE Part B3: exit 70 = every migration applied, only an upgrade COMMAND failed (serve with upgradeFailed:true).
const DEGRADED = JSON.stringify({ state: 'CURRENT', applied: [], pending: [], failedMigration: null, outcome: 'degradedContinue', serve: true, reason: 'upgrade command 0.6.0_FixThing_1786799990000 failed (CommandFailure); schema current', checks: [], upgrade: { codeVersion: '0.6.0', forced: false, decision: 'continue', adoptedFrom: null, recorded: [{ name: '0.6.0_FixThing_1786799990000', status: 'failed', attempt: 1 }], commandFailure: { name: '0.6.0_FixThing_1786799990000', errorName: 'CommandFailure' } }, exitCode: 70 });
const upgradeOf = (out) => ((line(out, 'main').match(/ upgrade=([^ ]*) /) || [])[1] || '');
const before = (out, a, b) => out.indexOf(a) >= 0 && out.indexOf(b) > out.indexOf(a);
r = run('cfg-missing', { ...BASE, CREWFLOW_MIGRATE_ON_START: '' });
check('8a CREWFLOW_MIGRATE_ON_START unset on the API -> refused (64) naming it, nothing ran', r.code === 64 && /CREWFLOW_MIGRATE_ON_START is required on the API service/.test(r.out) && !line(r.out, 'check') && !migrated(r.out) && !line(r.out, 'main'), r.out);
for (const [name, value] of [
  ['CREWFLOW_MIGRATE_ON_START', 'yes'], ['CREWFLOW_MIGRATION_APPROVAL_MODE', 'allowlist'], ['CREWFLOW_UPGRADE_FAILURE_POLICY', 'continue'],
  ['CREWFLOW_UPGRADE_FAILURE', 'continue'], ['CREWFLOW_UPGRADE_FAILURE', 'refuse'], ['CREWFLOW_UPGRADE_FAILURE_POLICY', 'continue-if-compatible'], ['DISABLE_DB_MIGRATIONS', 'yes'],
  ['DISABLE_CRON_JOBS_REGISTRATION', 'yes'], ['WORKER_SCHEDULER', 'cron'],
  ['CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS', '301'], ['CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS', '5s'],
]) {
  r = run(`cfg-bad-${name}-${value}`, { ...BASE, [name]: value });
  const echoed = r.out.includes(`=${value}`);
  check(`8b ${name}=${value} -> refused (64), value not echoed, nothing ran`, r.code === 64 && r.out.includes(name) && !echoed && !line(r.out, 'main') && !migrated(r.out), r.out);
}
// Owner decision BC-11 (2026-11-05): the approval token is optional and off by default, production included.
r = run('cfg-prod-approval-default', { ...BASE, CREWFLOW_MIGRATE_ON_START: 'true' }, { ctl: { 'migrate-seq': '0' } });
check('8c production + migrate-on-start with NO approval mode -> accepted (none): the child runs, main starts', r.code === 0 && /approval=none/.test(r.out) && migrated(r.out) && line(r.out, 'main'), r.out);
r = run('cfg-prod-approval-token-missing', { ...BASE, CREWFLOW_MIGRATE_ON_START: 'true', CREWFLOW_MIGRATION_APPROVAL_MODE: 'token' }, { ctl: { 'migrate-seq': '0' } });
check('8c2 production + token mode: the mode reaches the child, which enforces the token (no approval value is handed over without one)', migrated(r.out) && /approval=token/.test(r.out) && /STUB twentymigrate attempt=1 approval= /.test(r.out), r.out);
r = run('cfg-prod-approval-invalid', { ...BASE, CREWFLOW_MIGRATE_ON_START: 'true', CREWFLOW_MIGRATION_APPROVAL_MODE: 'allowlist' });
check('8c3 an invalid approval mode -> refused (64), the child never ran', r.code === 64 && /CREWFLOW_MIGRATION_APPROVAL_MODE must be exactly one of: none, token/.test(r.out) && !migrated(r.out), r.out);

r = run('migrate-ok', MIGRATE_ON, { ctl: { 'migrate-seq': '0', 'migrate-result': RESULT({ exitCode: 0, serve: true }) } });
check('8d migrate-on-start, child exit 0 -> main starts under tini (PID 1); the read-only check is not needed; no retired migration entrypoint ran', r.code === 0 && migrated(r.out) && underTini(r.out, 'main') && !line(r.out, 'check') && noMigration(r.out), r.out);
r = run('migrate-70', MIGRATE_ON, { ctl: { 'migrate-seq': '70', 'migrate-result': DEGRADED } });
check('8e exit 70 + a verified upgrade-COMMAND failure (Part B3) -> main starts WITHOUT CREWFLOW_UPGRADE_INCOMPLETE, with a loud WARNING naming the command', r.code === 0 && line(r.out, 'main') &&
  upgradeOf(r.out) === '-' &&
  /WARNING - an upgrade COMMAND FAILED \(0\.6\.0_FixThing_1786799990000\); every migration applied, so the API serves with upgradeFailed:true/.test(r.out) &&
  /WARNING - an upgrade command failed; every migration is applied, so the API serves/.test(r.out), r.out);
r = run('migrate-70-failedmigration', MIGRATE_ON, { ctl: { 'migrate-seq': '70', 'migrate-result': DEGRADED.replace('"failedMigration":null', '"failedMigration":"Broken1786730000000"') } });
check('8f a 70 result naming a failed MIGRATION is vetoed -> 66: a failed migration never serves (Part B3)', r.code === 66 && /not a verified upgrade-command failure/.test(r.out) && !line(r.out, 'main'), r.out);
r = run('migrate-70-nocommand', MIGRATE_ON, { ctl: { 'migrate-seq': '70', 'migrate-result': DEGRADED.replace(/"commandFailure":\{[^}]*\}/, '"commandFailure":null') } });
check('8f2 a 70 result naming no failed command is vetoed -> 66', r.code === 66 && /not a verified upgrade-command failure/.test(r.out) && !line(r.out, 'main'), r.out);
r = run('migrate-70-fresh', MIGRATE_ON, { ctl: { 'migrate-seq': '70', 'migrate-result': DEGRADED.replace('"state":"CURRENT"', '"state":"EMPTY"') } });
check('8g a 70 result naming a FRESH install (EMPTY) is vetoed -> 66: a fresh install never serves', r.code === 66 && /not a verified upgrade-command failure/.test(r.out) && !line(r.out, 'main'), r.out);
r = run('migrate-70-partial', MIGRATE_ON, { ctl: { 'migrate-seq': '70', 'migrate-result': DEGRADED.replace('"state":"CURRENT"', '"state":"BOOTSTRAP-PARTIAL"') } });
check('8g2 a 70 result naming BOOTSTRAP-PARTIAL is vetoed -> 66', r.code === 66 && !line(r.out, 'main'), r.out);
r = run('migrate-70-noserve', MIGRATE_ON, { ctl: { 'migrate-seq': '70', 'migrate-result': DEGRADED.replace('"serve":true', '"serve":false') } });
check('8h a 70 result without serve:true is vetoed -> 66', r.code === 66 && !line(r.out, 'main'), r.out);
r = run('migrate-70-noresult', MIGRATE_ON, { ctl: { 'migrate-seq': '70' } });
check('8h0 H250 DENIAL: exit 70 with NO result line at all is not verified -> refused (66), main never starts', r.code === 66 && !line(r.out, 'main') &&
  /api-prestart: REFUSED - the migrate child reported exit 70 that is not a verified upgrade-command failure \(no verified result line\)/.test(r.out), r.out);
r = run('migrate-70-readonly', MIGRATE_ON, { ctl: { 'migrate-seq': '70', 'migrate-result': DEGRADED }, dockerArgs: ['--read-only', '--user', '1000:1000'] });
check('8h6 read-only root, no tmpfs (as shipped): a verified 70 still starts main.js', r.code === 0 && line(r.out, 'main') && !/Read-only file system/.test(r.out), r.out);
for (const [label, env] of [['CREWFLOW_UPGRADE_FAILURE=continue', { CREWFLOW_UPGRADE_FAILURE: 'continue' }], ['CREWFLOW_UPGRADE_FAILURE_POLICY=continue-if-compatible', { CREWFLOW_UPGRADE_FAILURE_POLICY: 'continue-if-compatible' }]]) {
  r = run(`migrate-removed-${label.length}`, { ...MIGRATE_ON, ...env }, { ctl: { 'migrate-seq': '0' } });
  check(`8h10 ${label} (removed, Part B3) -> refused (64) before the child ran`, r.code === 64 && /was removed \(OWNER-DB-ULTIMATE Part B3\)/.test(r.out) && !migrated(r.out) && !line(r.out, 'main'), r.out);
}
const prestartSource = fs.readFileSync(PRESTART, 'utf8');
check('8h8 api-prestart.sh writes no file: no mktemp, no /tmp path, no output redirection to a file path', !/mktemp/.test(prestartSource) && !/\/tmp\//.test(prestartSource) && !/>>?\s*"?\$?\{?[A-Za-z_]*(NOTE|FILE)/.test(prestartSource), 'api-prestart.sh still references a temporary file');
r = run('migrate-70-stream', MIGRATE_ON, { ctl: { 'migrate-seq': '70', 'migrate-result': DEGRADED } });
check('8h9 the child output still streams to the log (its own lines and the TWENTY_MIGRATE_RESULT line appear) and the machine lines never do', r.code === 0 && /STUB twentymigrate attempt=1 /.test(r.out) && /TWENTY_MIGRATE_RESULT \{/.test(r.out) && !/relay-status=/.test(r.out), r.out);
r = run('migrate-0-no-upgrade-flag', MIGRATE_ON, { ctl: { 'migrate-seq': '0', 'migrate-result': RESULT({ exitCode: 0, serve: true }) } });
check('8h4 exit 0 -> main.js never receives CREWFLOW_UPGRADE_INCOMPLETE', r.code === 0 && upgradeOf(r.out) === '-' && !keysOf(line(r.out, 'main'), 'self').includes('CREWFLOW_UPGRADE_INCOMPLETE'), r.out);
r = run('inherited-upgrade-incomplete', { ...BASE, CREWFLOW_UPGRADE_INCOMPLETE: 'Broken1786730000000' });
check('8h5 an inherited CREWFLOW_UPGRADE_INCOMPLETE (retired) -> refused (64) before anything ran', r.code === 64 && /CREWFLOW_UPGRADE_INCOMPLETE was retired \(OWNER-DB-ULTIMATE Part B3\)/.test(r.out) && !line(r.out, 'check') && !line(r.out, 'main') && !line(r.out, 'register'), r.out);
r = run('migrate-66-fresh', MIGRATE_ON, { ctl: { 'migrate-seq': '66', 'migrate-result': JSON.stringify({ state: 'EMPTY', exitCode: 66, serve: false }) } });
check('8i fresh-install failure (child 66) -> no start, exit 66, main never runs', r.code === 66 && /a migration failed/.test(r.out) && !line(r.out, 'main'), r.out);
r = run('migrate-66-upgrade', MIGRATE_ON, { ctl: { 'migrate-seq': '66', 'migrate-result': RESULT({ exitCode: 66, serve: false, failedMigration: 'Broken1786730000000' }) } });
check('8i2 an UPGRADE migration failure (child 66) -> no start, exit 66 (Part B3: never served), main never runs', r.code === 66 && /a migration failed: the API does not start/.test(r.out) && !line(r.out, 'main'), r.out);
for (const code of [64, 65, 67, 68, 1]) {
  r = run(`migrate-${code}`, MIGRATE_ON, { ctl: { 'migrate-seq': String(code) } });
  check(`8j child exit ${code} -> no start, the same exit code`, r.code === code && !line(r.out, 'main'), r.out);
}
r = run('migrate-69-retry', MIGRATE_ON, { ctl: { 'migrate-seq': '69,0' } });
check('8k exit 69 (lock timeout) is retried with backoff; the second attempt succeeds -> main starts', r.code === 0 && /attempt=2/.test(r.out) && /retrying in 10s/.test(r.out) && line(r.out, 'main'), r.out);
r = run('migrate-delay', { ...MIGRATE_ON, CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS: '2' }, { ctl: { 'migrate-seq': '66' } });
check('8l a failure waits CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS before exiting (bounded backoff)', r.code === 66 && /waiting 2s before exiting/.test(r.out), r.out);
// Perf step 7: with the growing back-off helper in the image (boot-refusal-wait.js, stubbed: it reports its argv/env and
// exits with /ctl/backoff), the helper does the wait and the fixed sleep is skipped; a failing helper falls back to it.
// With FAILURE_DELAY=0 the helper never runs. The exit code is the child's in every case.
const BACKOFF_HELPER = `${SCRIPTS_DIR}/boot-refusal-wait.js`;
fs.writeFileSync(path.join(stubs, 'backoff.js'), stub('backoff'));
const withHelper = ['-v', `${path.join(stubs, 'backoff.js')}:${BACKOFF_HELPER}:ro`];
r = run('migrate-backoff-helper', { ...MIGRATE_ON, CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS: '2' }, { ctl: { 'migrate-seq': '67' }, dockerArgs: withHelper });
check('8l2 perf step 7: the growing back-off helper waits instead of the fixed sleep; same exit code; main never runs', r.code === 67 && Boolean(line(r.out, 'backoff')) && !/waiting 2s before exiting/.test(r.out) && !line(r.out, 'main'), r.out);
r = run('migrate-backoff-helper-fails', { ...MIGRATE_ON, CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS: '2' }, { ctl: { 'migrate-seq': '67', backoff: '1' }, dockerArgs: withHelper });
check('8l3 perf step 7: a failing helper falls back to the fixed wait; same exit code', r.code === 67 && Boolean(line(r.out, 'backoff')) && /waiting 2s before exiting/.test(r.out), r.out);
r = run('migrate-backoff-zero', { ...MIGRATE_ON, CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS: '0' }, { ctl: { 'migrate-seq': '67' }, dockerArgs: withHelper });
check('8l4 perf step 7: CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS=0 -> no helper, no wait', r.code === 67 && !line(r.out, 'backoff') && !/waiting/.test(r.out), r.out);

const TOKEN = `pending-1-${'a'.repeat(64)}`;
r = run('migrate-token', { ...MIGRATE_ON, CREWFLOW_MIGRATION_APPROVAL_MODE: 'token', CREWFLOW_MIGRATION_APPROVED: TOKEN }, { ctl: { 'migrate-seq': '0' } });
check('8m token mode: the approval reaches ONLY the migrate child; neither the scheduler registration nor main.js holds it', r.code === 0 && migrated(r.out).includes(`approval=${TOKEN}`) &&
  line(r.out, 'register') && !keysOf(line(r.out, 'register'), 'self').includes('CREWFLOW_MIGRATION_APPROVED') &&
  !keysOf(line(r.out, 'main'), 'self').includes('CREWFLOW_MIGRATION_APPROVED') && !keysOf(line(r.out, 'main'), 'pid1').includes('CREWFLOW_MIGRATION_APPROVED'), r.out);
r = run('token-none', { ...MIGRATE_ON, CREWFLOW_MIGRATION_APPROVED: TOKEN }, { ctl: { 'migrate-seq': '0' } });
check('8n an approval with CREWFLOW_MIGRATION_APPROVAL_MODE=none -> refused (64), the child never ran', r.code === 64 && !migrated(r.out), r.out);
r = run('token-no-migrate', { ...BASE, CREWFLOW_MIGRATION_APPROVAL_MODE: 'token', CREWFLOW_MIGRATION_APPROVED: TOKEN });
check('8o an approval with CREWFLOW_MIGRATE_ON_START=false -> refused (64)', r.code === 64 && !line(r.out, 'main'), r.out);
r = run('pending-no-migrate', { ...BASE }, { ctl: { check: 1 } });
check('8p CREWFLOW_MIGRATE_ON_START=false and the schema behind -> 65, the child never ran', r.code === 65 && line(r.out, 'check') && !migrated(r.out), r.out);
for (const seam of ['CREWFLOW_MIGRATION_TEST_STOP_BEFORE', 'CREWFLOW_MIGRATION_TEST_FAIL_AT', 'CREWFLOW_TEST_UPGRADE_COMMANDS', 'CREWFLOW_TEST_UPGRADE_FAIL_COMMAND', 'CREWFLOW_TEST_DEFER_SERVER_PROVISIONING', 'CREWFLOW_TEST_SEARCH_PATH_TRAP']) {
  r = run(`seam-prod-${seam}`, { ...MIGRATE_ON, [seam]: '1786700000000' }, { ctl: { 'migrate-seq': '0' } });
  check(`8q ${seam} outside NODE_ENV=test -> refused (64), the migrate child never ran`, r.code === 64 && r.out.includes(`${seam} is a test seam`) && !migrated(r.out) && !line(r.out, 'main'), r.out);
}
// Security review I3: a runtime CREWFLOW_APP_VERSION must equal the image's /app/package.json version.
{
  const pkgDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'b1-pkg-'));
  const pkg = path.join(pkgDir, 'package.json');
  fs.writeFileSync(pkg, JSON.stringify({ name: 'rab', version: '0.6.0', workspaces: {} }));
  const mount = ['-v', `${pkg}:/app/package.json:ro`];
  r = run('app-version-mismatch', { ...MIGRATE_ON, CREWFLOW_APP_VERSION: '9.9.9' }, { ctl: { 'migrate-seq': '0' }, dockerArgs: mount });
  check('8s CREWFLOW_APP_VERSION differing from /app/package.json -> refused (64) before anything ran', r.code === 64 && /CREWFLOW_APP_VERSION differs from this image's release version/.test(r.out) && !migrated(r.out) && !line(r.out, 'main'), r.out);
  r = run('app-version-match', { ...MIGRATE_ON, CREWFLOW_APP_VERSION: '0.6.0' }, { ctl: { 'migrate-seq': '0', 'migrate-result': RESULT({ exitCode: 0, serve: true }) }, dockerArgs: mount });
  check('8s2 CREWFLOW_APP_VERSION equal to /app/package.json -> starts', r.code === 0 && migrated(r.out) && line(r.out, 'main'), r.out);
  fs.rmSync(pkgDir, { recursive: true, force: true });
  // Review R3: set, but no /app/package.json to verify it against -> refused (fail closed).
  r = run('app-version-no-package', { ...MIGRATE_ON, CREWFLOW_APP_VERSION: '0.6.0' }, { ctl: { 'migrate-seq': '0' } });
  check('8s3 CREWFLOW_APP_VERSION set without /app/package.json -> refused (64) before anything ran', r.code === 64 && /CREWFLOW_APP_VERSION is set but this image has no \/app\/package\.json/.test(r.out) && !migrated(r.out) && !line(r.out, 'main'), r.out);
}
r = run('seam-test', { ...MIGRATE_ON, NODE_ENV: 'test', CREWFLOW_MIGRATION_TEST_FAIL_AT: '1786700000000' }, { ctl: { 'migrate-seq': '0' } });
check('8r a test seam under NODE_ENV=test reaches the migrate child (it applies its own three-condition check)', r.code === 0 && migrated(r.out).includes('CREWFLOW_MIGRATION_TEST_FAIL_AT'), r.out);

// 9. O3 C1 (owner decision 2026-11-05): DISABLE_DB_MIGRATIONS=true = this process never migrates. It overrides
// CREWFLOW_MIGRATE_ON_START (which is then not required): the read-only check runs, the migrate child never does.
r = run('c1-disable-overrides', { ...MIGRATE_ON, DISABLE_DB_MIGRATIONS: 'true' }, { ctl: { 'migrate-seq': '0' } });
check('9a DISABLE_DB_MIGRATIONS=true + CREWFLOW_MIGRATE_ON_START=true -> the child never runs; the read-only check does; main starts', r.code === 0 && !migrated(r.out) && line(r.out, 'check') && line(r.out, 'main') &&
  /DISABLE_DB_MIGRATIONS=true - this process never migrates/.test(r.out), r.out);
r = run('c1-disable-no-migrate-setting', { ...BASE, CREWFLOW_MIGRATE_ON_START: '', DISABLE_DB_MIGRATIONS: 'true' });
check('9b DISABLE_DB_MIGRATIONS=true with CREWFLOW_MIGRATE_ON_START unset -> accepted (not required), check + main', r.code === 0 && line(r.out, 'check') && line(r.out, 'main') && !migrated(r.out), r.out);
r = run('c1-disable-behind', { ...BASE, DISABLE_DB_MIGRATIONS: 'true' }, { ctl: { check: 1 } });
check('9c DISABLE_DB_MIGRATIONS=true and the schema behind -> 65, nothing migrates, main never starts', r.code === 65 && !migrated(r.out) && !line(r.out, 'main'), r.out);
r = run('c1-disable-false', { ...MIGRATE_ON, DISABLE_DB_MIGRATIONS: 'false' }, { ctl: { 'migrate-seq': '0' } });
check('9d DISABLE_DB_MIGRATIONS=false + CREWFLOW_MIGRATE_ON_START=true -> the child runs as before', r.code === 0 && migrated(r.out) && line(r.out, 'main'), r.out);
r = run('c1-disable-false-unset', { ...BASE, CREWFLOW_MIGRATE_ON_START: '', DISABLE_DB_MIGRATIONS: 'false' });
check('9e DISABLE_DB_MIGRATIONS=false with CREWFLOW_MIGRATE_ON_START unset -> still required (64)', r.code === 64 && /CREWFLOW_MIGRATE_ON_START is required/.test(r.out) && !line(r.out, 'main'), r.out);

// 10. O3 C2 (owner decision 2026-11-05, like Twenty's entrypoint): the API registers every job scheduler at start-up, after
// the migrate step and before main.js, unless DISABLE_CRON_JOBS_REGISTRATION=true. A failure is a WARNING; the API starts.
r = run('c2-register-default', BASE);
check('10a production default (WORKER_SCHEDULER unset = bullmq): check, then the registration, then main.js', r.code === 0 && line(r.out, 'register') &&
  before(r.out, 'STUB check ', 'STUB register ') && before(r.out, 'STUB register ', 'STUB main ') && underTini(r.out, 'main'), r.out);
r = run('c2-register-after-migrate', MIGRATE_ON, { ctl: { 'migrate-seq': '0' } });
check('10b migrate-on-start: the migrate child, then the registration, then main.js', r.code === 0 && before(r.out, 'STUB twentymigrate ', 'STUB register ') && before(r.out, 'STUB register ', 'STUB main '), r.out);
r = run('c2-disabled', { ...BASE, DISABLE_CRON_JOBS_REGISTRATION: 'true' });
check('10c DISABLE_CRON_JOBS_REGISTRATION=true -> no registration, main starts', r.code === 0 && !line(r.out, 'register') && line(r.out, 'main') && /DISABLE_CRON_JOBS_REGISTRATION=true - job schedulers are not registered/.test(r.out), r.out);
r = run('c2-disabled-false', { ...BASE, DISABLE_CRON_JOBS_REGISTRATION: 'false' });
check('10d DISABLE_CRON_JOBS_REGISTRATION=false -> registers', r.code === 0 && line(r.out, 'register') && line(r.out, 'main'), r.out);
r = run('c2-register-fails', BASE, { ctl: { register: 1 } });
check('10e a registration failure -> a loud WARNING and the API starts anyway (exit 0)', r.code === 0 && line(r.out, 'main') && /WARNING job scheduler registration FAILED \(exit 1\) - starting the API anyway/.test(r.out), r.out);
r = run('c2-dev-interval', { ...BASE, NODE_ENV: 'development' });
check('10f development with WORKER_SCHEDULER unset (interval) -> nothing to register, main starts', r.code === 0 && !line(r.out, 'register') && line(r.out, 'main') && /WORKER_SCHEDULER=interval - each Worker runs its own timers/.test(r.out), r.out);
r = run('c2-dev-bullmq', { ...BASE, NODE_ENV: 'development', WORKER_SCHEDULER: 'bullmq' });
check('10g development with WORKER_SCHEDULER=bullmq -> registers', r.code === 0 && line(r.out, 'register') && line(r.out, 'main'), r.out);
r = run('c2-degraded-register-fails', MIGRATE_ON, { ctl: { 'migrate-seq': '70', 'migrate-result': DEGRADED, register: 1 } });
check('10h a failed upgrade command (70) and a failed registration -> main still starts', r.code === 0 && line(r.out, 'main') && /registration FAILED/.test(r.out), r.out);
r = run('c2-behind-no-register', BASE, { ctl: { check: 1 } });
check('10i the schema behind (65) -> no registration either (the start is refused first)', r.code === 65 && !line(r.out, 'register'), r.out);

// 10j-10m. H250: rab-api bumps the entity-cache epoch at every start, after the schema check and before the registration
// and main.js; a failed bump refuses the start (68, fail closed) so no request is served from a cache older than the schema.
r = run('h250-epoch-order', BASE);
check('10j the epoch bump runs at every start: check, then the bump, then the registration, then main.js', r.code === 0 &&
  before(r.out, 'STUB check ', 'STUB cacheepoch ') && before(r.out, 'STUB cacheepoch ', 'STUB register ') && before(r.out, 'STUB cacheepoch ', 'STUB main '), r.out);
r = run('h250-epoch-fails', BASE, { ctl: { cacheepoch: 68 } });
check('10k DENIAL: a failed epoch bump -> refused (68), no registration, main never starts', r.code === 68 && !line(r.out, 'register') && !line(r.out, 'main') &&
  /REFUSED - the entity-cache epoch could not be bumped before serving/.test(r.out), r.out);
r = run('h250-epoch-behind', BASE, { ctl: { check: 1 } });
check('10l the schema behind (65) -> refused before the bump (it never runs)', r.code === 65 && !line(r.out, 'cacheepoch') && !line(r.out, 'main'), r.out);
r = run('h250-epoch-migrate-on', MIGRATE_ON, { ctl: { 'migrate-seq': '0' } });
check('10m migrate-on-start (dev/test harnesses): the migrate child, then the bump, then main.js', r.code === 0 &&
  before(r.out, 'STUB twentymigrate ', 'STUB cacheepoch ') && before(r.out, 'STUB cacheepoch ', 'STUB main '), r.out);

// 11. rab-api's database URL. H250: compose pins PG_DATABASE_URL "" and api-prestart.sh builds the crewflow_owner URL from
// db-setup's hand-over and APP_SECRET (cases 11k); a crewflow_owner URL given directly (dev, the test harnesses) is used
// unchanged (its host shape and the role's attributes are judged by the processes: checkRuntimeLogin and the boot gates).
// Any other login, the admin login above all, is refused (cases 16a). There is no password file and no derive step in the
// shell; it never runs the bootstrap child.
const ADMIN_URL = 'postgres://postgres:ADMINSENTINEL1@db:5432/crewflow?sslmode=verify-full';
const hash = (v) => require('node:crypto').createHash('sha256').update(v).digest('hex').slice(0, 12);
const field = (l, k) => ((l.match(new RegExp(` ${k}=([^ ]*)`)) || [])[1] || '');
// Order by the stubs' monotonic clock (stdout and stderr are captured separately, so text position proves nothing).
const tOf = (out, who) => BigInt(field(line(out, who), 't') || '0');
const inOrder = (out, ...who) => who.every((w) => tOf(out, w) > 0n) && who.slice(1).every((w, i) => tOf(out, who[i]) < tOf(out, w));
const NO_FILES = (l) => !['CREWFLOW_DB_TARGET_FILE', 'PG_DATABASE_PASSWORD', 'PG_DATABASE_APP_PASSWORD', 'RUNTIME_URL', 'CREWFLOW_DB_SETUP_LOCK_TOKEN', 'CREWFLOW_DB_SETUP_FLOCK_FD'].some((k) => keysOf(l, 'self').includes(k));
r = run('url-order', MIGRATE_ON, { ctl: { 'migrate-seq': '0' } });
check('11a the migrate child, the registration and main.js (under tini) run in that order; the bootstrap child never ran', r.code === 0 &&
  before(r.out, 'STUB twentymigrate ', 'STUB register ') && inOrder(r.out, 'register', 'main') && underTini(r.out, 'main') && !line(r.out, 'bootstrap'), r.out);
check('11b every process (the registration, main.js, tini) holds exactly the given crewflow_owner URL; no admin credential anywhere', /STUB tini pid=1 admin=absent pgpw=absent /.test(r.out) &&
  ['register', 'main'].every((w) => field(line(r.out, w), 'admin') === 'absent' && field(line(r.out, w), 'url') === hash(RUNTIME_URL)), r.out);
check('11c main.js gets PG_DATABASE_URL and no target-file, lock or password variable; the password is never printed', keysOf(line(r.out, 'main'), 'self').includes('PG_DATABASE_URL') &&
  NO_FILES(line(r.out, 'main')) && !r.out.includes(OWNER_PW), r.out);
r = run('url-readonly', MIGRATE_ON, { ctl: { 'migrate-seq': '0' }, dockerArgs: ['--read-only', '--user', '1000:1000'] });
check('11d read-only root, uid 1000, no volume but the CA (as shipped): main.js gets the URL', r.code === 0 && field(line(r.out, 'main'), 'url') === hash(RUNTIME_URL) && field(line(r.out, 'main'), 'admin') === 'absent', r.out);
r = run('url-check-path', BASE);
check('11e CREWFLOW_MIGRATE_ON_START=false: the read-only schema check runs on the same URL', r.code === 0 && field(line(r.out, 'check'), 'url') === hash(RUNTIME_URL) && field(line(r.out, 'check'), 'admin') === 'absent', r.out);
// ASSERTION CHANGE (H250): an empty / unset PG_DATABASE_URL is the compose pin, no longer a refusal by itself: the URL is
// built from the hand-over. WITHOUT a hand-over (db-setup never ran, or failed) it is refused (64) before anything ran.
const HANDOVER_MISSING = /\[db-target\] REFUSED - the db-setup hand-over \(\/run\/crewflow\/db-target\/target\) is missing or unreadable/;
const NOT_BUILT = (who) => new RegExp(`${who}: REFUSED - the crewflow_owner URL could not be built from the db-setup hand-over`);
for (const [label, env] of [['empty', { ...MIGRATE_ON, PG_DATABASE_URL: '' }], ['unset', Object.fromEntries(Object.entries(MIGRATE_ON).filter(([k]) => k !== 'PG_DATABASE_URL'))]]) {
  r = run(`url-${label}`, env, { ctl: { 'migrate-seq': '0' } });
  check(`11f DENIAL: PG_DATABASE_URL ${label} on rab-api and NO hand-over -> refused (64) with the fixed lines before anything ran (no migrate child, check, registration, API or bootstrap child)`, r.code === 64 &&
    HANDOVER_MISSING.test(r.out) && NOT_BUILT('api-prestart').test(r.out) && !migrated(r.out) && !line(r.out, 'check') && !line(r.out, 'main') && !line(r.out, 'bootstrap') && !/STUB tini/.test(r.out), r.out);
}
for (const url of ['postgresql://crewflow_owner:@db:5432/crewflow?sslmode=verify-full', 'postgres://crewflow_owner:@db-direct.example:25060/d?sslmode=verify-full']) {
  r = run(`url-empty-password-${hash(url)}`, { ...MIGRATE_ON, PG_DATABASE_URL: url }, { ctl: { 'migrate-seq': '0' } });
  check('11g DENIAL: a given crewflow_owner URL with an EMPTY password -> refused (64), nothing ran', r.code === 64 &&
    /PG_DATABASE_URL has an empty crewflow_owner password/.test(r.out) && !migrated(r.out) && !line(r.out, 'main') && !/STUB tini/.test(r.out), r.out);
}
// The shell does not judge the login: every non-empty URL with a password reaches the processes unchanged, which refuse a
// non-crewflow_owner login, a pooler host or a privileged role (runtime-db-config.ts checkRuntimeLogin, the boot gates).
for (const url of ['postgresql://crewflow_owner:pw-external-0123@db-direct.example:25060/defaultdb?sslmode=verify-full', `postgres://crewflow_owner:${OWNER_PW}@db:5432/crewflow`]) {
  r = run(`url-passed-${hash(url)}`, { ...MIGRATE_ON, PG_DATABASE_URL: url }, { ctl: { 'migrate-seq': '0' } });
  check('11h a crewflow_owner URL reaches the migrate child and main.js byte for byte (no rewrite, no derive step)', r.code === 0 &&
    field(line(r.out, 'main'), 'url') === hash(url) && keysOf(migrated(r.out), 'self').includes('PG_DATABASE_URL'), r.out);
}
// Owner decision 2026-11-17: PG_ADMIN_URL never reaches rab-api (never-in-runtime-env.ts; this is the image enforcer).
for (const [label, url] of [['the bundled admin URL', ADMIN_URL], ['an external admin URL', 'postgresql://doadmin:ADMINSENTINEL2@db-direct.example:25060/d?sslmode=verify-full'], ['any non-empty value', 'ADMINSENTINEL6']]) {
  for (const entry of [undefined, 'api-prestart.sh node /app/packages/rab-server/dist/command/main.js some:command']) {
    r = run(`admin-url-${entry ? 'oneoff-' : ''}${label.replace(/[^a-z]+/g, '-')}`, { ...MIGRATE_ON, PG_ADMIN_URL: url }, { ...(entry ? { entry } : {}), ctl: { 'migrate-seq': '0' } });
    check(`11i DENIAL PG_ADMIN_URL: ${label} in rab-api's environment${entry ? ' (a one-off)' : ''} -> refused (64) before anything runs; the value is never printed`, r.code === 64 &&
      /PG_ADMIN_URL must never be set on the api service/.test(r.out) && !migrated(r.out) && !line(r.out, 'bootstrap') && !line(r.out, 'main') && !line(r.out, 'command') && !/STUB tini/.test(r.out) && !r.out.includes('ADMINSENTINEL'), r.out);
  }
}
// D1 a: the bundled db's CA, only when the URL's host is exactly `db` and PG_SSL_CA_CERT_PATH is unset or blank.
const DB_CA = '/run/crewflow/db-ca/ca.crt';
const CA_CASES = [
  ['host db, CA unset -> the bundled CA', RUNTIME_URL, {}, DB_CA],
  ['host db with a port and userinfo, CA blank -> the bundled CA', 'postgresql://crewflow_owner:p@db:5432/crewflow?sslmode=verify-full', { PG_SSL_CA_CERT_PATH: '' }, DB_CA],
  // docker-compose.production.yml's ${PG_SSL_CA_CERT_PATH:-} / ${PG_SSL_CA_CERT:-}: both present and EMPTY = both unset.
  ['host db, both CA settings blank (the production compose default) -> the bundled CA', RUNTIME_URL, { PG_SSL_CA_CERT_PATH: '', PG_SSL_CA_CERT: '' }, DB_CA],
  ['host db, CA set -> kept', RUNTIME_URL, { PG_SSL_CA_CERT_PATH: '/run/crewflow/pg-ca.crt' }, '/run/crewflow/pg-ca.crt'],
  // The inline CA (PEM text, one line with \n escapes) is the operator's choice: no path is added beside it (both set refuses).
  ['host db, inline PG_SSL_CA_CERT set -> path not set', RUNTIME_URL, { PG_SSL_CA_CERT: '-----BEGIN CERTIFICATE-----\\nMIIB\\n-----END CERTIFICATE-----' }, '-'],
  ['external host -> not set', 'postgresql://crewflow_owner:p@db-direct.example:25060/defaultdb?sslmode=verify-full', {}, '-'],
  ['host db.example.com -> not set', 'postgresql://crewflow_owner:p@db.example.com:5432/d?sslmode=verify-full', {}, '-'],
  ['host dbx -> not set', 'postgresql://crewflow_owner:p@dbx:5432/d?sslmode=verify-full', {}, '-'],
  ['a query naming host=db does not count', 'postgresql://crewflow_owner:p@other.example:5432/d?host=db&sslmode=verify-full', {}, '-'],
];
for (const [label, url, extra, want] of CA_CASES) {
  r = run(`ca-${label.replace(/[^a-z]+/g, '-')}`, { ...MIGRATE_ON, PG_DATABASE_URL: url, ...extra }, { ctl: { 'migrate-seq': '0' } });
  check(`11j ${label} (main.js gets it)`, r.code === 0 && field(line(r.out, 'main'), 'ca') === want, r.out);
}

// 11k. H250: the hand-over. PG_DATABASE_URL pinned "" (as compose does): the entrypoint builds the crewflow_owner URL from
// db-setup's line and APP_SECRET with the REAL owner-url-from-target.js (command substitution: never argv, never the log),
// then runs exactly as with a given crewflow_owner URL. The derived password and the admin URL are never printed.
// Made-up test values, built at run time so no secret-shaped literal sits in the source (gitleaks generic-api-key).
const STRONG_SECRET = ['appSecret', '0123456789', 'abcdef', 'ABCDEF', '-h250-test'].join('');
const SHORT_SECRET = ['a1b2c3d4e5', 'f6g7h8i9j0'].join(''); // 20 characters: below the 32-character floor
const HANDOVER_LINE = 'postgres://db:5432/crewflow?sslmode=verify-full';
const EXT_LINE = 'postgresql://db-direct.example:25060/d?sslmode=verify-full';
/** The crewflow_owner URL the real builder derives for a line (run on the host, as the test's oracle; never printed). */
const expectedOwnerUrl = (handoverLine, secret = STRONG_SECRET) => {
  // Its own directory holding only `target`, as db-setup leaves it: the builder refuses a directory with any other entry.
  const dir = path.join(work, `expect-${hash(handoverLine + secret)}`);
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'target');
  fs.writeFileSync(f, `${handoverLine}\n`);
  const x = spawnSync(process.execPath, [path.join(bundles, 'owner-url-from-target.js'), f], { encoding: 'utf8', env: { PATH: process.env.PATH, APP_SECRET: secret, NODE_PATH: path.join(REPO, 'node_modules') } });
  return x.status === 0 ? x.stdout.trim() : null;
};
const OWNER_FROM_LINE = expectedOwnerUrl(HANDOVER_LINE);
const OWNER_FROM_EXT = expectedOwnerUrl(EXT_LINE);
const secretsOf = (u) => { try { const x = new URL(u); return [x.password, decodeURIComponent(x.password)].filter(Boolean); } catch { return []; } };
const DERIVED = [...secretsOf(OWNER_FROM_LINE ?? ''), ...secretsOf(OWNER_FROM_EXT ?? '')];
const noDerived = (out) => DERIVED.every((v) => !out.includes(v)) && !out.includes('ADMINSENTINEL');
check('11k0 the real owner-url-from-target.js (bundled from the repository) builds the crewflow_owner URL of a fixture line',
  typeof OWNER_FROM_LINE === 'string' && /^postgres:\/\/crewflow_owner:[^@]+@db:5432\/crewflow\?sslmode=verify-full$/.test(OWNER_FROM_LINE) && DERIVED.length >= 2, 'the bundled builder failed on the host');
const H_API = { ...BASE, PG_DATABASE_URL: '', PG_ADMIN_URL: '', APP_SECRET: STRONG_SECRET };
const H_WORKER = { NODE_ENV: 'production', PG_DATABASE_URL: '', PG_ADMIN_URL: '', APP_SECRET: STRONG_SECRET, DISABLE_DB_MIGRATIONS: 'true' };
const GOOD = { content: `${HANDOVER_LINE}\n` };
const SHIPPED = ['--read-only', '--user', '1000:1000'];
const builtLine = (who) => new RegExp(`${who}: PG_DATABASE_URL built from the db-setup hand-over: crewflow_owner, password derived from APP_SECRET \\(values not shown\\)`);
const ownerBuilt = (l, want = OWNER_FROM_LINE) => field(l, 'login') === 'crewflow_owner' && field(l, 'url') === hash(want ?? '') && field(l, 'admin') === 'absent';
r = run('handover-api', H_API, { handover: GOOD, dockerArgs: SHIPPED });
check('11k1 rab-api, PG_DATABASE_URL "" + the hand-over (read-only root, uid 1000): main.js (under tini) gets the derived crewflow_owner URL and the bundled CA; the read-only check ran, nothing migrated; one value-free line',
  r.code === 0 && ownerBuilt(line(r.out, 'main')) && ownerBuilt(line(r.out, 'check')) && underTini(r.out, 'main') && field(line(r.out, 'main'), 'ca') === DB_CA &&
  !migrated(r.out) && builtLine('api-prestart').test(r.out) && !/STUB oneurlowner/.test(r.out) && noDerived(r.out), r.out);
{
  const shipped = path.join(work, 'handover-shipped');
  fs.mkdirSync(shipped);
  fs.writeFileSync(path.join(shipped, 'target'), `${HANDOVER_LINE}\n`, { mode: 0o644 });
  fs.chmodSync(shipped, 0o755);
  r = run('handover-api-ro-volume', H_API, { target: { dir: shipped, mode: 'ro' }, dockerArgs: SHIPPED });
  check('11k2 as shipped: the hand-over on a READ-ONLY volume, read-only root, uid 1000 -> main.js gets the derived crewflow_owner URL', r.code === 0 && ownerBuilt(line(r.out, 'main')) && noDerived(r.out), r.out);
  r = run('handover-worker-ro-volume', H_WORKER, { entry: 'worker-start.sh', target: { dir: shipped, mode: 'ro' }, dockerArgs: SHIPPED });
  check('11k3 rab-worker, as shipped: tini (PID 1, clean) runs the Worker with the derived crewflow_owner URL and the bundled CA; one value-free line',
    r.code === 0 && ownerBuilt(line(r.out, 'workermain')) && field(line(r.out, 'workermain'), 'admin1') === 'absent' && underTini(r.out, 'workermain') &&
    field(line(r.out, 'workermain'), 'ca') === DB_CA && builtLine('worker-start').test(r.out) && !line(r.out, 'twentymigrate') && noDerived(r.out), r.out);
}
r = run('handover-oneoff', H_API, { handover: GOOD, entry: 'api-prestart.sh node /app/packages/rab-server/dist/command/main.js some:command' });
check('11k4 the owner CLI one-off on the hand-over: the command (under tini) gets the derived crewflow_owner URL; no migration, registration or API', r.code === 0 &&
  ownerBuilt(line(r.out, 'command')) && !line(r.out, 'main') && !line(r.out, 'register') && !migrated(r.out) && noDerived(r.out), r.out);
r = run('handover-external', H_API, { handover: { content: `${EXT_LINE}\n` } });
check('11k5 an external database address: the derived crewflow_owner URL of that address, no bundled CA', r.code === 0 && ownerBuilt(line(r.out, 'main'), OWNER_FROM_EXT) && field(line(r.out, 'main'), 'ca') === '-', r.out);
// 11k6. DENIALS: a missing, empty, unreadable or malformed hand-over -> 64, the builder's ONE fixed [db-target] line and the
// entrypoint's fixed line; nothing after it starts; no value printed.
const HANDOVER_DENIALS = [
  ['no volume at all (nothing mounted at /run/crewflow/db-target)', null, [], HANDOVER_MISSING],
  ['an empty volume (db-setup never completed)', {}, [], HANDOVER_MISSING],
  ['an empty file', { content: '' }, [], /the db-setup hand-over \(\/run\/crewflow\/db-target\/target\) is empty/],
  ['a blank line', { content: '\n' }, [], /the db-setup hand-over \(\/run\/crewflow\/db-target\/target\) is empty/],
  ['a directory at the path', { dir: true }, [], HANDOVER_MISSING],
  ['an unreadable file (mode 000, uid 1000)', { content: GOOD.content, unreadable: true }, ['--user', '1000:1000'], HANDOVER_MISSING],
  ['a login in it', { content: 'postgres://crewflow_owner@db:5432/crewflow?sslmode=verify-full\n' }, [], /carries a login or a password/],
  ['a login and a password in it', { content: 'postgres://doadmin:ADMINSENTINEL4@db:5432/crewflow?sslmode=verify-full\n' }, [], /carries a login or a password/],
  ['a role option', { content: 'postgres://db:5432/crewflow?sslmode=verify-full&options=-c%20role%3Dcrewflow\n' }, [], /is not a database address the URL policy accepts|sets a session role in its options/],
  ['a transaction-pooler host', { content: 'postgresql://ep-x-pooler.eu-central-1.aws.neon.tech:5432/d?sslmode=verify-full\n' }, [], /names a transaction pooler/],
  ['another scheme', { content: 'mysql://db:3306/crewflow\n' }, [], /is not one line of the form postgresql:\/\/host:port\/database\?options/],
  ['two lines', { content: `${HANDOVER_LINE}\n${EXT_LINE}\n` }, [], /is not one line of the form/],
  ['a CR line ending', { content: `${HANDOVER_LINE}\r\n` }, [], /is not one line of the form/],
  ['a fragment', { content: `${HANDOVER_LINE}#x\n` }, [], /is not one line of the form/],
  ['an over-long line', { content: `postgres://db:5432/${'a'.repeat(3000)}\n` }, [], /is longer than 2048 bytes/],
];
for (const [label, handover, dockerArgs, reason] of HANDOVER_DENIALS) {
  for (const [who, entry, env, started] of [['api-prestart', 'api-prestart.sh', H_API, ['check', 'main', 'register']], ['worker-start', 'worker-start.sh', H_WORKER, ['workermain']]]) {
    r = run(`handover-deny-${who}-${label.replace(/[^a-z0-9]+/gi, '-')}`, env, { entry, handover, dockerArgs });
    check(`11k6 DENIAL ${who}: ${label} -> refused (64) with the fixed [db-target] line; nothing after it starts (no tini); no value printed`, r.code === 64 &&
      reason.test(r.out) && /\[db-target\] REFUSED - /.test(r.out) && NOT_BUILT(who).test(r.out) && started.every((n) => !line(r.out, n)) && !migrated(r.out) &&
      !/STUB tini/.test(r.out) && !r.out.includes('ADMINSENTINEL') && !r.out.includes('aaaaaaaaaa'), r.out);
  }
}
r = run('handover-deny-oneoff-missing', H_API, { handover: {}, entry: 'api-prestart.sh node /app/packages/rab-server/dist/command/main.js bootstrap-admin' });
check('11k6 DENIAL the owner CLI one-off without a hand-over -> refused (64); the command never runs', r.code === 64 && HANDOVER_MISSING.test(r.out) && !line(r.out, 'command') && !/STUB tini/.test(r.out), r.out);
// 11k7. APP_SECRET is the other input: missing, short, weak or padded -> refused by the builder (64), never trimmed.
for (const [label, secret, reason] of [
  ['unset', undefined, /APP_SECRET, which is empty or shorter than 32 characters/],
  ['shorter than 32', SHORT_SECRET, /APP_SECRET, which is empty or shorter than 32 characters/],
  ['weak (one repeated character)', 'x'.repeat(40), /APP_SECRET, which is too weak/],
  ['a trailing CR', `${STRONG_SECRET}\r`, /APP_SECRET, which starts or ends with whitespace/],
  ['a leading space', ` ${STRONG_SECRET}`, /APP_SECRET, which starts or ends with whitespace/],
]) {
  for (const [who, entry, env, started] of [['api-prestart', 'api-prestart.sh', H_API, ['check', 'main']], ['worker-start', 'worker-start.sh', H_WORKER, ['workermain']]]) {
    const e = { ...env };
    if (secret === undefined) delete e.APP_SECRET; else e.APP_SECRET = secret;
    r = run(`handover-secret-${who}-${label.replace(/[^a-z0-9]+/gi, '-')}`, e, { entry, handover: GOOD });
    check(`11k7 DENIAL ${who}: APP_SECRET ${label} with a valid hand-over -> refused (64); nothing after it starts; no value printed`, r.code === 64 && reason.test(r.out) &&
      NOT_BUILT(who).test(r.out) && started.every((n) => !line(r.out, n)) && !/STUB tini/.test(r.out) && !r.out.includes(STRONG_SECRET), r.out);
  }
}
// 11k8. The builder is called with exactly the fixed path and its stdout becomes PG_DATABASE_URL (the stand-in prints a
// known crewflow_owner URL).
r = run('handover-argv', H_API, { handover: GOOD, ownerUrlStub: true, ctl: { 'ownerurl-out': `${RUNTIME_URL}\n` } });
check('11k8 the builder gets exactly one argument, /run/crewflow/db-target/target, and its output is the URL main.js gets', r.code === 0 &&
  /STUB ownerurlstub argv=\/run\/crewflow\/db-target\/target\n/.test(`${r.out}\n`) && field(line(r.out, 'main'), 'url') === hash(RUNTIME_URL), r.out);

// 12. worker-start.sh: the same rule. It never runs the bootstrap child; it reads PG_DATABASE_URL, refuses an empty one or an
// empty password, every admin / second URL and the compose-only passwords; then tini runs the Worker as its child.
const W = { NODE_ENV: 'production', APP_SECRET: 'x'.repeat(40), PG_DATABASE_URL: RUNTIME_URL, DISABLE_DB_MIGRATIONS: 'true' };
r = run('worker-ok', W, { entry: 'worker-start.sh' });
const wm = line(r.out, 'workermain');
check('12a worker-start.sh: tini (PID 1, clean environment) runs the Worker with exactly the given URL and the bundled CA; no bootstrap child, no API', r.code === 0 &&
  underTini(r.out, 'workermain') && /STUB tini pid=1 admin=absent pgpw=absent /.test(r.out) &&
  !line(r.out, 'bootstrap') && !line(r.out, 'main') && field(wm, 'admin') === 'absent' && field(wm, 'admin1') === 'absent' && field(wm, 'url') === hash(RUNTIME_URL) && field(wm, 'ca') === DB_CA, r.out);
check('12b the Worker keeps PG_DATABASE_URL and gets no target-file, lock or password variable; nothing secret is printed', keysOf(wm, 'self').includes('PG_DATABASE_URL') && NO_FILES(wm) && !r.out.includes(OWNER_PW), r.out);
// docker-compose.production.yml's ${PG_SSL_CA_CERT_PATH:-} / ${PG_SSL_CA_CERT:-}: both present and EMPTY = both unset.
r = run('worker-ca-blank', { ...W, PG_SSL_CA_CERT_PATH: '', PG_SSL_CA_CERT: '' }, { entry: 'worker-start.sh' });
check('12a2 worker-start.sh: both CA settings present and blank (the production compose default) -> the bundled CA', r.code === 0 && field(line(r.out, 'workermain'), 'ca') === DB_CA, r.out);
r = run('worker-readonly', W, { entry: 'worker-start.sh', dockerArgs: ['--read-only', '--user', '1000:1000'] });
check('12c read-only root, uid 1000 (as shipped): the same URL', r.code === 0 && field(line(r.out, 'workermain'), 'url') === hash(RUNTIME_URL) && field(line(r.out, 'workermain'), 'admin') === 'absent', r.out);
for (const [name, pattern] of [['PG_DATABASE_PASSWORD', /PG_DATABASE_PASSWORD must never be set on the worker service/], ['PG_DATABASE_APP_PASSWORD', /PG_DATABASE_APP_PASSWORD must never be set on the worker service/]]) {
  r = run(`worker-${name}`, { ...W, [name]: 'x'.repeat(64) }, { entry: 'worker-start.sh' });
  check(`12d ${name} on the worker service -> refused (64), nothing ran, the value is not echoed`, r.code === 64 && pattern.test(r.out) && !line(r.out, 'workermain') && !/STUB tini/.test(r.out) && !r.out.includes('x'.repeat(64)), r.out);
}
// ASSERTION CHANGE (H250): empty / unset = build from the hand-over; without one -> refused (64), the Worker never starts.
for (const [label, env] of [['empty', { ...W, PG_DATABASE_URL: '' }], ['unset', Object.fromEntries(Object.entries(W).filter(([k]) => k !== 'PG_DATABASE_URL'))]]) {
  r = run(`worker-url-${label}`, env, { entry: 'worker-start.sh' });
  check(`12e DENIAL: PG_DATABASE_URL ${label} on rab-worker and NO hand-over -> refused (64) with the fixed lines; the Worker never starts`, r.code === 64 && HANDOVER_MISSING.test(r.out) &&
    NOT_BUILT('worker-start').test(r.out) && !line(r.out, 'workermain') && !/STUB tini/.test(r.out), r.out);
}
r = run('worker-empty-password', { ...W, PG_DATABASE_URL: 'postgresql://crewflow_owner:@db:5432/crewflow?sslmode=verify-full' }, { entry: 'worker-start.sh' });
check('12f DENIAL: an empty crewflow_owner password -> refused (64); the Worker never starts', r.code === 64 && /PG_DATABASE_URL has an empty crewflow_owner password/.test(r.out) && !line(r.out, 'workermain'), r.out);
r = run('worker-external', { ...W, PG_DATABASE_URL: 'postgresql://crewflow_owner:pw-external-0123@db-direct.example:25060/d?sslmode=verify-full' }, { entry: 'worker-start.sh' });
check('12g an external crewflow_owner URL reaches the Worker unchanged, without the bundled CA', r.code === 0 &&
  field(line(r.out, 'workermain'), 'url') === hash('postgresql://crewflow_owner:pw-external-0123@db-direct.example:25060/d?sslmode=verify-full') && field(line(r.out, 'workermain'), 'ca') === '-', r.out);
r = run('worker-trap-prod', { ...W, CREWFLOW_TEST_SEARCH_PATH_TRAP: 'true' }, { entry: 'worker-start.sh' });
check('12h Part C2: the search_path trap seam outside NODE_ENV=test -> refused (64), nothing ran', r.code === 64 && /CREWFLOW_TEST_SEARCH_PATH_TRAP is a test seam/.test(r.out) && !line(r.out, 'workermain') && !/STUB tini/.test(r.out), r.out);
for (const [label, url] of [['the bundled admin URL', ADMIN_URL], ['an external admin URL', 'postgresql://doadmin:ADMINSENTINEL2@db-direct.example:25060/d?sslmode=verify-full']]) {
  r = run(`worker-admin-url-${label.replace(/[^a-z]+/g, '-')}`, { ...W, PG_ADMIN_URL: url }, { entry: 'worker-start.sh' });
  check(`12i DENIAL PG_ADMIN_URL: ${label} on rab-worker -> refused (64); the Worker never starts; the value is never printed`, r.code === 64 && /PG_ADMIN_URL must never be set on the worker service/.test(r.out) && !line(r.out, 'workermain') && !/STUB tini/.test(r.out) && !r.out.includes('ADMINSENTINEL'), r.out);
}
// Security review of PR #230, L-1: the admin URL under another name (the retired PG_DATABASE_ADMIN_URL, db-setup's
// CREWFLOW_BUNDLED_DB_ADMIN_URL) or ANY variable holding a postgres:// URL, on the API, the one-off and the Worker: refused
// (64) before anything runs; the value never appears in the output. PG_ADMIN_URL="" (the compose pin, L-2) is accepted.
{
  const L1_URL = 'postgresql://postgres:ADMINSENTINEL8@db:5432/crewflow?sslmode=verify-full';
  const ONE_OFF = 'api-prestart.sh node /app/packages/rab-server/dist/command/main.js bootstrap-admin';
  for (const [name, value, pattern] of [
    ['PG_DATABASE_ADMIN_URL', L1_URL, /PG_DATABASE_ADMIN_URL must never be set on the (api|worker) service/],
    ['CREWFLOW_BUNDLED_DB_ADMIN_URL', L1_URL, /CREWFLOW_BUNDLED_DB_ADMIN_URL must never be set on the (api|worker) service/],
    ['X', L1_URL, /X holds a PostgreSQL URL/],
    ['SOME_OTHER_DSN', 'POSTGRES://doadmin:ADMINSENTINEL9@db-direct.example:5432/d', /SOME_OTHER_DSN holds a PostgreSQL URL/],
    // Follow-up hardening: leading blanks / quotes, a driver prefix or suffix, a libpq keyword DSN with a password.
    ['QUOTED_DSN', ' "postgresql://postgres:ADMINSENTINEL10@db:5432/crewflow"', /QUOTED_DSN holds a PostgreSQL URL/],
    ['JDBC_DSN', 'jdbc:postgresql://db:5432/crewflow?user=postgres&password=ADMINSENTINEL11', /JDBC_DSN holds a PostgreSQL URL/],
    ['DRIVER_DSN', 'postgresql+psycopg://postgres:ADMINSENTINEL12@db:5432/crewflow', /DRIVER_DSN holds a PostgreSQL URL/],
    ['KEYWORD_DSN', 'host=db port=5432 dbname=crewflow user=postgres password=ADMINSENTINEL13 sslmode=verify-full', /KEYWORD_DSN holds a PostgreSQL URL or a libpq password DSN/],
  ]) {
    for (const [where, env, opts] of [
      ['the API', { ...MIGRATE_ON, [name]: value }, { ctl: { 'migrate-seq': '0' } }],
      ['the one-off (bootstrap-admin)', { ...MIGRATE_ON, [name]: value }, { entry: ONE_OFF }],
      ['the Worker', { ...W, [name]: value }, { entry: 'worker-start.sh' }],
    ]) {
      r = run(`l1-${name}-${where.replace(/[^a-z]+/gi, '-')}`, env, opts);
      check(`12j DENIAL L-1: ${name}=<a postgres URL> on ${where} -> refused (64) before anything runs; the value is never printed`, r.code === 64 && pattern.test(r.out) &&
        !migrated(r.out) && !line(r.out, 'main') && !line(r.out, 'workermain') && !line(r.out, 'command') && !/STUB tini/.test(r.out) && !r.out.includes('ADMINSENTINEL'), r.out);
    }
  }
  // Not a database credential: an https URL, a variable NAMED like a password, a password= with no host/dbname/user.
  r = run('l1-not-a-dsn-api', { ...BASE, SENTRY_DSN: 'https://k@o1.ingest.example/1', EMAIL_SMTP_PASSWORD: 'x'.repeat(20), NOTE_VALUE: 'password=1' });
  check('12k L-1: an https DSN, a *_PASSWORD variable and a bare password= are not refused; the API starts', r.code === 0 && Boolean(line(r.out, 'main')), r.out);
  // The refusal block is literally the same code in both entrypoints.
  const dsnBlock = (file) => { const t = fs.readFileSync(file, 'utf8'); const a1 = t.indexOf('# BEGIN crewflow database-URL refusal'); const b1 = t.indexOf('# END crewflow database-URL refusal'); return a1 >= 0 && b1 > a1 ? t.slice(a1, b1) : null; };
  check('12l the database-URL refusal block is identical in api-prestart.sh and worker-start.sh', dsnBlock(PRESTART) !== null && dsnBlock(PRESTART) === dsnBlock(WORKER_START), 'the BEGIN/END crewflow database-URL refusal blocks differ');
  r = run('l2-admin-url-pinned-empty-api', { ...BASE, PG_ADMIN_URL: '' });
  check('12m L-2: PG_ADMIN_URL="" (the compose pin) on the API is accepted; main.js starts', r.code === 0 && Boolean(line(r.out, 'main')), r.out);
  r = run('l2-admin-url-pinned-empty-worker', { ...W, PG_ADMIN_URL: '' }, { entry: 'worker-start.sh' });
  check('12m2 L-2: PG_ADMIN_URL="" (the compose pin) on the Worker is accepted; the Worker starts', r.code === 0 && Boolean(line(r.out, 'workermain')), r.out);
}
r = run('worker-args', W, { entry: 'worker-start.sh node x.js' });
check('12n worker-start.sh with arguments -> refused (64), nothing ran', r.code === 64 && /takes no arguments/.test(r.out) && !line(r.out, 'workermain') && !/STUB tini/.test(r.out), r.out);

// 13. The owner CLI one-off (`docker compose run --rm --no-deps rab-api node .../command/main.js <cmd>`): api-prestart.sh keeps
// every refusal, keeps the same PG_DATABASE_URL (from the environment: an OpenShip terminal or `run -e` works the same),
// then execs tini with the arguments.
const ONEOFF = 'api-prestart.sh node /app/packages/rab-server/dist/command/main.js some:command';
r = run('oneoff', BASE, { entry: ONEOFF });
const cmdLine = line(r.out, 'command');
check('13a one-off: tini (PID 1, clean) runs the command with exactly the given URL; no bootstrap, migration, registration or API', r.code === 0 &&
  /STUB tini pid=1 admin=absent pgpw=absent argc=3/.test(r.out) && / ppid=1 /.test(cmdLine) && field(cmdLine, 'admin') === 'absent' && field(cmdLine, 'admin1') === 'absent' &&
  field(cmdLine, 'url') === hash(RUNTIME_URL) && !line(r.out, 'bootstrap') && !line(r.out, 'twentymigrate') && !line(r.out, 'check') && !line(r.out, 'register') && !line(r.out, 'main') &&
  /one-off command: running it as crewflow_owner/.test(r.out), r.out);
for (const [name, value] of [['CREWFLOW_MIGRATION_DATABASE_URL', 'postgres://x@db/rab'], ['PG_DATABASE_PASSWORD', 'x'.repeat(40)], ['PG_DATABASE_APP_PASSWORD', 'x'.repeat(40)], ['CREWFLOW_OPS_RUN', 'one-off'], ['CREWFLOW_MIGRATION_APPROVED', `pending-1-${'0'.repeat(64)}`], ['BOOTSTRAP_ADMIN_PASSWORD', 'x']]) {
  r = run(`oneoff-forbidden-${name}`, { ...BASE, [name]: value }, { entry: ONEOFF });
  check(`13b one-off: every other refusal still applies (${name} refused, 64), nothing ran`, r.code === 64 && !line(r.out, 'command') && !/STUB tini/.test(r.out), r.out);
}
// H250 (lead, #660): the one-off allow-list. Each allow-listed entry point passes (with and without the /app/ prefix, the
// working directory); every other command is refused (64) with one fixed line before anything runs, the command not shown.
const ONEOFF_REFUSED = /a one-off of rab-api runs only an allow-listed entry point/;
for (const entry of [
  'api-prestart.sh node packages/rab-server/dist/command/main.js some:command',
  'api-prestart.sh node packages/rab-server/dist/command upgrade --force',
  'api-prestart.sh node /app/packages/rab-server/dist/database/typeorm/scripts/check-pending-migrations.js',
  'api-prestart.sh node packages/rab-worker/dist/tools/check-bullmq-legacy-schedules.js',
]) {
  r = run(`oneoff-allowed-${hash(entry)}`, BASE, { entry });
  check(`13e the allow-listed one-off (${entry.split(' ').slice(1, 3).join(' ')}) passes the allow-list and runs as crewflow_owner`, !ONEOFF_REFUSED.test(r.out) && /one-off command: running it as crewflow_owner/.test(r.out), r.out);
}
for (const entry of [
  'api-prestart.sh sh -c id',
  'api-prestart.sh node',
  'api-prestart.sh node -e 1',
  'api-prestart.sh node --inspect packages/rab-server/dist/command/main.js x',
  'api-prestart.sh node packages/rab-server/dist/main.js',
  'api-prestart.sh node packages/rab-server/dist/database/typeorm/scripts/migrate/twenty/twenty-migrate.js',
  'api-prestart.sh node ../packages/rab-server/dist/command/main.js x',
  'api-prestart.sh /usr/local/bin/node packages/rab-server/dist/command/main.js x',
  'api-prestart.sh env',
]) {
  r = run(`oneoff-denied-${hash(entry)}`, BASE, { entry });
  check(`13f DENIAL the one-off "${entry.split(' ').slice(1).join(' ')}" is not allow-listed -> refused (64), one fixed line, the command not shown, nothing ran`, r.code === 64 && ONEOFF_REFUSED.test(r.out) && !/STUB tini/.test(r.out) && !line(r.out, 'command') && !line(r.out, 'check'), r.out);
}
// The #660 read-only tool runs with --no-deps (db-setup does not run): without an existing hand-over it is refused (64).
r = run('oneoff-bullmq-no-handover', { ...BASE, PG_DATABASE_URL: '' }, { handover: {}, entry: 'api-prestart.sh node packages/rab-worker/dist/tools/check-bullmq-legacy-schedules.js' });
check('13g DENIAL the BullMQ legacy-schedule one-off without a hand-over -> refused (64); the tool never runs', r.code === 64 && HANDOVER_MISSING.test(r.out) && !/STUB tini/.test(r.out), r.out);
r = run('oneoff-pending-handover', { ...BASE, PG_DATABASE_URL: '', APP_SECRET: STRONG_SECRET }, { handover: GOOD, entry: 'api-prestart.sh node packages/rab-server/dist/database/typeorm/scripts/check-pending-migrations.js' });
check('13h the pending-migration one-off on the existing hand-over builds the crewflow_owner URL and runs', r.code === 0 && /PG_DATABASE_URL built from the db-setup hand-over/.test(r.out) && /one-off command: running it as crewflow_owner/.test(r.out), r.out);
// Security review of #656, INFO-1: NODE_OPTIONS on a one-off could load other code before the allowed entry point: refused.
r = run('oneoff-node-options', { ...BASE, NODE_OPTIONS: '--require=/tmp/x.js' }, { entry: ONEOFF });
check('13i DENIAL NODE_OPTIONS on an allow-listed one-off -> refused (64), value not shown, nothing ran', r.code === 64 && /NODE_OPTIONS must not be set on a one-off/.test(r.out) && !r.out.includes('/tmp/x.js') && !/STUB tini/.test(r.out) && !line(r.out, 'command'), r.out);
// Security review of #656, LOW-2: a reused pre-2026-11-18 volume still holding owner-password / target.json: the readers refuse.
for (const [label, entry, env] of [['rab-api', 'api-prestart.sh', H_API], ['rab-worker', 'worker-start.sh', H_WORKER]]) {
  r = run(`handover-legacy-${label}`, env, { entry, handover: { ...GOOD, extra: { 'owner-password': 'LEGACYSENTINELPW', 'target.json': '{}' } } });
  check(`13j DENIAL ${label}: the hand-over directory also holds a legacy owner-password / target.json -> refused (64), names and values not shown, nothing started`, r.code === 64 &&
    /holds files other than the hand-over/.test(r.out) && !r.out.includes('LEGACYSENTINELPW') && !/STUB tini/.test(r.out), r.out);
}
r = run('oneoff-no-url', { ...BASE, PG_DATABASE_URL: '' }, { entry: ONEOFF });
check('13c one-off without PG_DATABASE_URL and without a hand-over -> refused (64); the command never runs', r.code === 64 && HANDOVER_MISSING.test(r.out) && NOT_BUILT('api-prestart').test(r.out) && !line(r.out, 'command') && !/STUB tini/.test(r.out), r.out);
// The owner CLI's per-invocation authority (DB_TARGET / ALLOW_PRODUCTION_DB_COMMANDS on `docker compose run -e`): handed to
// the one-off command only; the API start keeps refusing both (case 3).
r = run('oneoff-authority', { ...BASE, DB_TARGET: 'production', ALLOW_PRODUCTION_DB_COMMANDS: 'true' }, { entry: 'api-prestart.sh node /app/packages/rab-server/dist/command/main.js bootstrap-admin' });
check('13d one-off: DB_TARGET and ALLOW_PRODUCTION_DB_COMMANDS reach the command (and only through this path); the URL is unchanged', r.code === 0 &&
  ['DB_TARGET', 'ALLOW_PRODUCTION_DB_COMMANDS'].every((k) => keysOf(line(r.out, 'command'), 'self').includes(k)) && field(line(r.out, 'command'), 'url') === hash(RUNTIME_URL) &&
  field(line(r.out, 'command'), 'admin') === 'absent' && !line(r.out, 'bootstrap'), r.out);
r = run('api-authority', { ...BASE, DB_TARGET: 'production', ALLOW_PRODUCTION_DB_COMMANDS: 'true' });
check('13e the API start (no arguments) with DB_TARGET / ALLOW_PRODUCTION_DB_COMMANDS -> refused (64), nothing ran', r.code === 64 && !line(r.out, 'main') && !/STUB tini/.test(r.out), r.out);

// 14. db-setup.sh (H250, ONE job, the Twenty Helm way): the one-shot service's entrypoint and the ONLY holder of the admin
// login. PG_DATABASE_URL is the ADMIN URL and, with APP_SECRET, all db-setup is given. It refuses the retired two-job
// settings, waits (section 15), runs the migrate child in one-URL mode (crewflow_owner with the APP_SECRET-derived password,
// the migrations, CREATEROLE removed, db:doctor), then hands the credential-free address over with the REAL
// write-db-target.js. It starts nothing else.
// ASSERTION CHANGE (H250): the old modes a/b/c (CREWFLOW_BUNDLED_DB_ADMIN_URL, PG_ADMIN_URL, a crewflow_owner
// PG_DATABASE_URL), the bootstrap child and "APP_SECRET never reaches db-setup / db-setup writes no file" are retired. Each
// old case is rewritten below, as a refusal (14h) or as the one job's case; none is dropped.
const EXT_ADMIN = 'postgresql://doadmin:ADMINSENTINEL7@db-direct.example:25060/d?sslmode=verify-full';
const EXT_OWNER = 'postgresql://crewflow_owner:pw-external-0123@db-direct.example:25060/d?sslmode=verify-full';
const BUNDLED_ADMIN_EMPTY = 'postgresql://postgres:@db:5432/crewflow?sslmode=verify-full';
const SETUP_BUNDLED = { NODE_ENV: 'production', CREWFLOW_BUNDLED_DB: '1', PG_DATABASE_URL: ADMIN_URL, APP_SECRET: STRONG_SECRET };
const SETUP_EXT = { NODE_ENV: 'production', CREWFLOW_BUNDLED_DB: '0', PG_DATABASE_URL: EXT_ADMIN, APP_SECRET: STRONG_SECRET };
const SETUP_RO = ['--read-only', '--user', '1000:1000'];
const child = (out) => line(out, 'twentymigrate');
const DONE = /db-setup: done \(crewflow_owner ready, no CREATEROLE, schema current; rab-api and rab-worker may start\)/;
const SETUP_NEVER = ['main', 'workermain', 'check', 'cacheepoch', 'register', 'command', 'bootstrap', 'migrate', 'setupdb', 'deployprepare'];
const startsNothingElse = (out) => SETUP_NEVER.every((n) => !line(out, n)) && !/STUB (tini|oneurlowner|ownerurlstub)/.test(out);
const setupClean = (out) => !out.includes('ADMINSENTINEL') && !out.includes(STRONG_SECRET) && noDerived(out) && !out.includes('db-direct') && !out.includes('crewflow_owner:') && !out.includes(OWNER_PW);
let targetSeq = 0;
// A host directory for the hand-over volume (0777: the container runs as uid 1000, the CI runner is another uid).
const targetDir = () => { const d = path.join(work, `target-${++targetSeq}`); fs.mkdirSync(d); fs.chmodSync(d, 0o777); return d; };
const readTarget = (d) => { try { return fs.readFileSync(path.join(d, 'target'), 'utf8'); } catch { return null; } };
const handedOver = (d, want) => { const t = readTarget(d); return t !== null && t.trim() === want && !/[@\s]/.test(t.trim()) && !t.includes('ADMINSENTINEL'); };
const bundledDir = targetDir();
r = run('setup-bundled', SETUP_BUNDLED, { entry: 'db-setup.sh', dockerArgs: SETUP_RO, target: { dir: bundledDir, mode: 'rw' } });
const c14 = child(r.out);
check('14a the bundled db: ONE migrate child run (no argument) holds the admin URL and APP_SECRET, with the bundled CA; exit 0 with the one done line',
  r.code === 0 && DONE.test(r.out) && field(c14, 'url') === hash(ADMIN_URL) && field(c14, 'login') === 'postgres' && field(c14, 'ca') === DB_CA && field(c14, 'argv') === '-' &&
  keysOf(c14, 'self').includes('APP_SECRET') && (r.out.match(/STUB twentymigrate /g) || []).length === 1 && /db-setup: setting up the database with the admin login/.test(r.out), r.out);
check('14b ... as shipped (read-only root, uid 1000, the hand-over volume read-write): exactly the credential-free address is handed over; no retired file, lock or password variable reaches the child; nothing secret printed',
  handedOver(bundledDir, HANDOVER_LINE) && NO_FILES(c14) && !keysOf(c14, 'self').some((k) => ['PG_ADMIN_URL', 'CREWFLOW_BUNDLED_DB_ADMIN_URL', 'PG_DATABASE_PASSWORD'].includes(k)) &&
  setupClean(r.out), `${readTarget(bundledDir)}\n${r.out}`);
check('14c db-setup.sh starts nothing else (no API, Worker, schema check, registration, bootstrap child, tini, swap helper)', startsNothingElse(r.out), r.out);
// 14c2. End to end: rab-api and rab-worker read what db-setup wrote (read-only) and derive the SAME crewflow_owner URL.
r = run('e2e-api-after-setup', H_API, { target: { dir: bundledDir, mode: 'ro' }, dockerArgs: SHIPPED });
check("14c2 end to end: rab-api on db-setup's hand-over (read-only volume) starts main.js with the crewflow_owner URL derived from the same APP_SECRET, the bundled CA", r.code === 0 &&
  ownerBuilt(line(r.out, 'main')) && field(line(r.out, 'main'), 'ca') === DB_CA && noDerived(r.out), r.out);
r = run('e2e-worker-after-setup', H_WORKER, { entry: 'worker-start.sh', target: { dir: bundledDir, mode: 'ro' }, dockerArgs: SHIPPED });
check('14c3 ... and rab-worker', r.code === 0 && ownerBuilt(line(r.out, 'workermain')) && noDerived(r.out), r.out);
// 14d. Idempotent: a second run on the same volume changes nothing (the same line, no temporary file left behind).
r = run('setup-bundled-again', SETUP_BUNDLED, { entry: 'db-setup.sh', dockerArgs: SETUP_RO, target: { dir: bundledDir, mode: 'rw' } });
check('14d a second db-setup run (every deploy, every upgrade): exit 0, the same hand-over line, no temporary file left', r.code === 0 && DONE.test(r.out) &&
  handedOver(bundledDir, HANDOVER_LINE) && JSON.stringify(fs.readdirSync(bundledDir)) === JSON.stringify(['target']), `${fs.readdirSync(bundledDir)}\n${r.out}`);
// 14d2. Security review of #656, LOW-2: a reused pre-2026-11-18 volume (owner-password 0400 + target.json, uid 1000): db-setup
// removes both before it writes, so the readers see only the hand-over; a recent in-flight temp file of another run stays.
const legacyDir = targetDir();
fs.writeFileSync(path.join(legacyDir, 'owner-password'), 'LEGACYSENTINELPW', { mode: 0o400 });
fs.writeFileSync(path.join(legacyDir, 'target.json'), '{}');
fs.writeFileSync(path.join(legacyDir, '.target.0123456789abcdef.tmp'), 'x');
r = run('setup-legacy-volume', SETUP_BUNDLED, { entry: 'db-setup.sh', dockerArgs: SETUP_RO, target: { dir: legacyDir, mode: 'rw' } });
check('14d2 db-setup on a reused pre-2026-11-18 volume: owner-password and target.json removed, a recent temp file of another run kept, the hand-over written; nothing secret printed',
  r.code === 0 && DONE.test(r.out) && handedOver(legacyDir, HANDOVER_LINE) && JSON.stringify(fs.readdirSync(legacyDir).sort()) === JSON.stringify(['.target.0123456789abcdef.tmp', 'target']) &&
  !r.out.includes('LEGACYSENTINELPW'), `${fs.readdirSync(legacyDir)}\n${r.out}`);
// 14e. Your own database (e.g. DigitalOcean doadmin): no bundled CA; its address handed over; the end-to-end URL follows it.
const extDir = targetDir();
r = run('setup-external', SETUP_EXT, { entry: 'db-setup.sh', dockerArgs: SETUP_RO, target: { dir: extDir, mode: 'rw' } });
check('14e your own database: the child holds your admin URL (no bundled CA); its credential-free address is handed over; exit 0', r.code === 0 && DONE.test(r.out) &&
  field(child(r.out), 'url') === hash(EXT_ADMIN) && field(child(r.out), 'login') === 'doadmin' && field(child(r.out), 'ca') === '-' && handedOver(extDir, EXT_LINE) && setupClean(r.out), r.out);
r = run('e2e-api-after-external', H_API, { target: { dir: extDir, mode: 'ro' } });
check('14e2 ... and rab-api derives the crewflow_owner URL of that address', r.code === 0 && ownerBuilt(line(r.out, 'main'), OWNER_FROM_EXT) && field(line(r.out, 'main'), 'ca') === '-', r.out);
// Converted from the old built-URL cases (#259, F6): a stale PG_DATABASE_HOST / PORT / NAME is ignored (the address comes from
// the admin URL only), and sslmode=require on the admin URL is handed over as it is.
{
  const d = targetDir();
  r = run('setup-stale-host', { ...SETUP_EXT, PG_DATABASE_HOST: 'evil.example', PG_DATABASE_PORT: '1', PG_DATABASE_NAME: 'other' }, { entry: 'db-setup.sh', target: { dir: d, mode: 'rw' } });
  check('14e3 a stale PG_DATABASE_HOST / PORT / NAME is ignored: the hand-over is the admin URL\'s own address', r.code === 0 && handedOver(d, EXT_LINE) && !r.out.includes('evil.example'), r.out);
  const d2 = targetDir();
  r = run('setup-require', { ...SETUP_EXT, PG_DATABASE_URL: EXT_ADMIN.replace('verify-full', 'require') }, { entry: 'db-setup.sh', target: { dir: d2, mode: 'rw' } });
  check('14e4 an admin URL with sslmode=require (OpenShip, #257): accepted; the hand-over keeps sslmode=require', r.code === 0 && handedOver(d2, EXT_LINE.replace('verify-full', 'require')), r.out);
}
// 14f. The migrate child's exit codes: each is db-setup's exit code with a fixed line; nothing is handed over, so rab-api and
// rab-worker (depends_on service_completed_successfully, and their own fail-closed read) never start on it.
for (const [code, pattern] of [
  [64, /the database setup refused its configuration/], [65, /the schema is not the one this image expects/], [66, /a migration failed/],
  [67, /crewflow_owner could not be set up, or the deployment identity check failed/], [68, /a post-setup check failed: CREATEROLE removal or db:doctor/], [1, /the database setup failed \(exit 1;/],
]) {
  const d = targetDir();
  r = run(`setup-child-${code}`, SETUP_BUNDLED, { entry: 'db-setup.sh', ctl: { 'migrate-seq': String(code) }, target: { dir: d, mode: 'rw' } });
  check(`14f the migrate child exits ${code} -> db-setup exits ${code} with a fixed line; nothing handed over; not done`, r.code === code && pattern.test(r.out) &&
    /db-setup: REFUSED - /.test(r.out) && !DONE.test(r.out) && readTarget(d) === null && setupClean(r.out), r.out);
  if (code === 66) {
    r = run('setup-child-66-then-api', H_API, { target: { dir: d, mode: 'ro' } });
    check('14f2 FAIL CLOSED: after a failed db-setup, rab-api on the same (empty) volume refuses (64) and main.js never starts', r.code === 64 && HANDOVER_MISSING.test(r.out) && !line(r.out, 'main'), r.out);
  }
}
{
  const d = targetDir();
  r = run('setup-child-70-degraded', SETUP_BUNDLED, { entry: 'db-setup.sh', ctl: { 'migrate-seq': '70', 'migrate-result': DEGRADED }, dockerArgs: SETUP_RO, target: { dir: d, mode: 'rw' } });
  check('14g exit 70 with a verified upgrade-command failure: the relay WARNING (db-setup prefix) and db-setup\'s WARNING, the hand-over written, exit 0', r.code === 0 && DONE.test(r.out) &&
    /db-setup: WARNING - an upgrade COMMAND FAILED \(0\.6\.0_FixThing_1786799990000\)/.test(r.out) && /db-setup: WARNING - an upgrade COMMAND failed; every migration is applied and CREATEROLE is removed/.test(r.out) &&
    !/api-prestart:/.test(r.out) && handedOver(d, HANDOVER_LINE), r.out);
  const d2 = targetDir();
  r = run('setup-child-70-unverified', SETUP_BUNDLED, { entry: 'db-setup.sh', ctl: { 'migrate-seq': '70' }, target: { dir: d2, mode: 'rw' } });
  check('14g2 DENIAL exit 70 WITHOUT a verified result line -> the relay vetoes it (66); nothing handed over', r.code === 66 &&
    /db-setup: REFUSED - the migrate child reported exit 70 that is not a verified upgrade-command failure/.test(r.out) && !DONE.test(r.out) && readTarget(d2) === null, r.out);
  const d3 = targetDir();
  r = run('setup-child-70-fresh', SETUP_BUNDLED, { entry: 'db-setup.sh', ctl: { 'migrate-seq': '70', 'migrate-result': DEGRADED.replace('"state":"CURRENT"', '"state":"EMPTY"') }, target: { dir: d3, mode: 'rw' } });
  check('14g3 DENIAL exit 70 on a fresh install (state EMPTY) -> vetoed (66); nothing handed over', r.code === 66 && readTarget(d3) === null, r.out);
  // The migration lock (69): retried with a bounded backoff (10 s, then 20 s), then refused. Needs a writable /tmp (counter).
  const d4 = targetDir();
  r = run('setup-lock-retry', SETUP_BUNDLED, { entry: 'db-setup.sh', ctl: { 'migrate-seq': '69,0' }, target: { dir: d4, mode: 'rw' } });
  check('14g4 the migration lock held once (69, then 0): one retry after 10 s, then done', r.code === 0 && /the migration lock is held by another run \(exit 69\); retrying in 10s/.test(r.out) &&
    (r.out.match(/STUB twentymigrate /g) || []).length === 2 && DONE.test(r.out) && handedOver(d4, HANDOVER_LINE), r.out);
  r = run('setup-lock-exhausted', SETUP_BUNDLED, { entry: 'db-setup.sh', ctl: { 'migrate-seq': '69,69,69' }, handover: {} });
  check('14g5 the migration lock never acquired: 3 attempts, then exit 69 with a fixed line; not done', r.code === 69 && (r.out.match(/STUB twentymigrate /g) || []).length === 3 &&
    /the migration lock was not acquired after 3 attempts/.test(r.out) && !DONE.test(r.out), r.out);
}
// 14h. DENIALS before anything runs (64, fixed text, no child, the value never printed).
const RETIRED = /is retired \(H250, one db-setup job\)/;
const NOT_ADMIN_SETUP = /PG_DATABASE_URL must be your database admin URL: its login is empty, has no password/;
for (const [label, env, entry, pattern] of [
  ['an argument (the retired db-harden call)', SETUP_BUNDLED, 'db-setup.sh harden', /db-setup\.sh takes no argument \(db-harden is retired/],
  ['two arguments', SETUP_BUNDLED, 'db-setup.sh harden now', /db-setup\.sh takes no argument/],
  ['an unknown argument', SETUP_EXT, 'db-setup.sh sh', /db-setup\.sh takes no argument/],
  ['PG_DATABASE_PASSWORD', { ...SETUP_EXT, PG_DATABASE_PASSWORD: 'y'.repeat(64) }, 'db-setup.sh', /PG_DATABASE_PASSWORD must never reach a container but the bundled db/],
  ['PG_DATABASE_APP_PASSWORD (retired)', { ...SETUP_BUNDLED, PG_DATABASE_APP_PASSWORD: 'y'.repeat(64) }, 'db-setup.sh', /PG_DATABASE_APP_PASSWORD is retired \(H250\)/],
  ['PG_ADMIN_URL (retired: the admin URL is PG_DATABASE_URL)', { ...SETUP_EXT, PG_ADMIN_URL: EXT_ADMIN }, 'db-setup.sh', /PG_ADMIN_URL is retired \(H250/],
  ['PG_ADMIN_DIRECT_URL (retired)', { ...SETUP_EXT, PG_ADMIN_DIRECT_URL: EXT_ADMIN }, 'db-setup.sh', /PG_ADMIN_DIRECT_URL is retired/],
  ['PG_DATABASE_SESSION_URL (retired)', { ...SETUP_EXT, PG_DATABASE_SESSION_URL: EXT_OWNER }, 'db-setup.sh', /PG_DATABASE_SESSION_URL is retired/],
  ['CREWFLOW_ROTATE_APP_PASSWORD (retired: H42 resets a password that no longer logs in)', { ...SETUP_EXT, CREWFLOW_ROTATE_APP_PASSWORD: '1' }, 'db-setup.sh', /CREWFLOW_ROTATE_APP_PASSWORD is retired/],
  ['CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS (retired with db-harden)', { ...SETUP_EXT, CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS: '300' }, 'db-setup.sh', /CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS is retired/],
  ['CREWFLOW_BUNDLED_DB_ADMIN_URL (retired: the bundled superuser URL is PG_DATABASE_URL)', { ...SETUP_BUNDLED, CREWFLOW_BUNDLED_DB_ADMIN_URL: ADMIN_URL }, 'db-setup.sh', /CREWFLOW_BUNDLED_DB_ADMIN_URL is retired/],
  ['a CREWFLOW_BUNDLED_DB other than 0 or 1', { ...SETUP_EXT, CREWFLOW_BUNDLED_DB: 'yes' }, 'db-setup.sh', /CREWFLOW_BUNDLED_DB must be exactly 0/],
  ['an empty PG_DATABASE_URL', { ...SETUP_EXT, PG_DATABASE_URL: '' }, 'db-setup.sh', /PG_DATABASE_URL is empty: it is the ADMIN URL/],
  ['an unset PG_DATABASE_URL', Object.fromEntries(Object.entries(SETUP_EXT).filter(([k]) => k !== 'PG_DATABASE_URL')), 'db-setup.sh', /PG_DATABASE_URL is empty: it is the ADMIN URL/],
  ['the bundled db without PG_DATABASE_PASSWORD (fail closed, no compose :?)', { ...SETUP_BUNDLED, PG_DATABASE_URL: BUNDLED_ADMIN_EMPTY }, 'db-setup.sh', /PG_DATABASE_PASSWORD is required for the bundled database/],
  ['an admin URL with an empty password', { ...SETUP_EXT, PG_DATABASE_URL: 'postgresql://doadmin:@db-direct.example:25060/d?sslmode=verify-full' }, 'db-setup.sh', /the password in PG_DATABASE_URL \(the admin URL\) is empty/],
  // Converted from the old mode c / "an empty crewflow_owner password" cases: crewflow_owner is never db-setup's login now.
  ['a crewflow_owner login (the old mode c; an old compose.env)', { ...SETUP_EXT, PG_DATABASE_URL: EXT_OWNER }, 'db-setup.sh', /PG_DATABASE_URL logs in as crewflow_owner, but db-setup needs the ADMIN URL/],
  ['a crewflow_owner login on the bundled db', { ...SETUP_BUNDLED, PG_DATABASE_URL: RUNTIME_URL }, 'db-setup.sh', /PG_DATABASE_URL logs in as crewflow_owner, but db-setup needs the ADMIN URL/],
  ['the percent-encoded crewflow%5Fowner login', { ...SETUP_EXT, PG_DATABASE_URL: EXT_OWNER.replace('crewflow_owner:', 'crewflow%5Fowner:') }, 'db-setup.sh', /PG_DATABASE_URL logs in as crewflow_owner/],
  ['an empty crewflow_owner password', { ...SETUP_BUNDLED, PG_DATABASE_URL: 'postgresql://crewflow_owner:@db:5432/crewflow?sslmode=verify-full' }, 'db-setup.sh', /the password in PG_DATABASE_URL \(the admin URL\) is empty/],
  ['a schema-role login (crewflow_app)', { ...SETUP_EXT, PG_DATABASE_URL: EXT_ADMIN.replace('doadmin:', 'crewflow_app:') }, 'db-setup.sh', NOT_ADMIN_SETUP],
  ['a schema-role login in another letter case (Rab_Secure_Owner)', { ...SETUP_EXT, PG_DATABASE_URL: EXT_ADMIN.replace('doadmin:', 'Rab_Secure_Owner:') }, 'db-setup.sh', NOT_ADMIN_SETUP],
  ['the migrations role (crewflow)', { ...SETUP_EXT, PG_DATABASE_URL: EXT_ADMIN.replace('doadmin:', 'crewflow:') }, 'db-setup.sh', NOT_ADMIN_SETUP],
  ['a percent-escaped login (crewflow%5Fapp)', { ...SETUP_EXT, PG_DATABASE_URL: EXT_ADMIN.replace('doadmin:', 'crewflow%5Fapp:') }, 'db-setup.sh', NOT_ADMIN_SETUP],
  ['an admin login without a password', { ...SETUP_EXT, PG_DATABASE_URL: 'postgresql://doadmin@db-direct.example:25060/d?sslmode=verify-full' }, 'db-setup.sh', NOT_ADMIN_SETUP],
  ['a URL without userinfo', { ...SETUP_EXT, PG_DATABASE_URL: 'postgresql://db-direct.example:25060/d?sslmode=verify-full' }, 'db-setup.sh', NOT_ADMIN_SETUP],
  ['an unset APP_SECRET', Object.fromEntries(Object.entries(SETUP_EXT).filter(([k]) => k !== 'APP_SECRET')), 'db-setup.sh', /APP_SECRET is empty or shorter than 32 characters/],
  ['an APP_SECRET shorter than 32', { ...SETUP_EXT, APP_SECRET: SHORT_SECRET }, 'db-setup.sh', /APP_SECRET is empty or shorter than 32 characters/],
  ['an APP_SECRET with a trailing CR', { ...SETUP_EXT, APP_SECRET: `${STRONG_SECRET}\r` }, 'db-setup.sh', /APP_SECRET starts or ends with whitespace/],
  ['an APP_SECRET with a leading space', { ...SETUP_EXT, APP_SECRET: ` ${STRONG_SECRET}` }, 'db-setup.sh', /APP_SECRET starts or ends with whitespace/],
  ['an APP_SECRET with a trailing tab', { ...SETUP_EXT, APP_SECRET: `${STRONG_SECRET}\t` }, 'db-setup.sh', /APP_SECRET starts or ends with whitespace/],
  ['CREWFLOW_BUNDLED_DB=0 with the admin URL still on host db', { ...SETUP_EXT, PG_DATABASE_URL: ADMIN_URL }, 'db-setup.sh', /CREWFLOW_BUNDLED_DB=0 \(your own database\) but PG_DATABASE_URL still names the bundled host db/],
]) {
  r = run(`setup-refuse-${label.replace(/[^a-z0-9]+/gi, '-')}`, env, { entry, handover: {} });
  check(`14h DENIAL db-setup.sh: ${label} -> refused (64) before the child runs; nothing handed over; no value printed`, r.code === 64 && pattern.test(r.out) && !child(r.out) &&
    !DONE.test(r.out) && startsNothingElse(r.out) && !r.out.includes('y'.repeat(64)) && setupClean(r.out), r.out);
}
// 14i. The hand-over writer (the REAL write-db-target.js) fails closed after a successful child: no volume, a read-only
// volume, a weak APP_SECRET (the node rule: 8+ different characters), a transaction-pooler admin URL.
for (const [label, env, opts, reason] of [
  ['no hand-over volume mounted (read-only root)', SETUP_BUNDLED, { dockerArgs: SETUP_RO }, /\[db-target\] REFUSED - /],
  ['a read-only hand-over volume', SETUP_BUNDLED, { target: { dir: null, mode: 'ro' } }, /\[db-target\] REFUSED - /],
  ['a weak APP_SECRET (one repeated character)', { ...SETUP_BUNDLED, APP_SECRET: 'x'.repeat(40) }, { handover: {} }, /too weak/],
  ['a transaction-pooler admin URL', { ...SETUP_EXT, PG_DATABASE_URL: 'postgresql://doadmin:ADMINSENTINEL5@ep-x-pooler.eu-central-1.aws.neon.tech:5432/d?sslmode=verify-full' }, { handover: {} }, /pooler/],
]) {
  const o = { ...opts };
  if (o.target && o.target.dir === null) o.target = { dir: targetDir(), mode: 'ro' };
  r = run(`setup-handover-fail-${label.replace(/[^a-z0-9]+/gi, '-')}`, env, { entry: 'db-setup.sh', ...o });
  check(`14i DENIAL the hand-over: ${label} -> refused (64) with the fixed line; not done; no value printed`, r.code === 64 && reason.test(r.out) &&
    /db-setup: REFUSED - the database address could not be handed over to rab-api and rab-worker/.test(r.out) && !DONE.test(r.out) && !r.out.includes('ADMINSENTINEL'), r.out);
}
// 14j. The CA: db-setup connects with the admin URL, so the bundled CA follows ITS host (compose gives both CA settings EMPTY).
for (const [label, env, want] of [
  ['the bundled db, both CA settings blank -> the bundled CA', { ...SETUP_BUNDLED, PG_SSL_CA_CERT_PATH: '', PG_SSL_CA_CERT: '' }, DB_CA],
  ['the bundled db, a CA path set -> kept', { ...SETUP_BUNDLED, PG_SSL_CA_CERT_PATH: '/run/crewflow/pg-ca.crt' }, '/run/crewflow/pg-ca.crt'],
  ['your own database -> not set', SETUP_EXT, '-'],
]) {
  r = run(`setup-ca-${label.replace(/[^a-z]+/g, '-')}`, env, { entry: 'db-setup.sh', handover: {} });
  check(`14j db-setup.sh CA: ${label} (the migrate child gets it)`, r.code === 0 && field(child(r.out), 'ca') === want, r.out);
}

// 16. Security review of PR #246, L2, as changed by H250 (the Twenty Helm way): rab-api, the owner CLI one-off and rab-worker
// connect ONLY as crewflow_owner. One-URL mode on them (an admin PG_DATABASE_URL swapped for crewflow_owner in the start
// script, security review of #493) is RETIRED: the admin URL belongs to the one-shot db-setup job only.
// ASSERTION CHANGE (H250): every old "one-URL mode accepted" case below is kept and now asserts the REFUSAL (64) before any
// node process runs; the old swap-helper denials assert the same of the hand-over builder.
{
  const L2_ADMIN = 'postgresql://doadmin:ADMINSENTINEL9@db-direct.example:25060/d?sslmode=verify-full';
  const NODE_STUBS = ['check', 'cacheepoch', 'main', 'register', 'command', 'workermain', 'bootstrap', 'twentymigrate'];
  const noNode = (out) => NODE_STUBS.every((n) => !line(out, n)) && !/STUB tini/.test(out) && !/STUB (oneurlowner|ownerurlstub)/.test(out);
  const NOT_OWNER = /PG_DATABASE_URL does not log in as crewflow_owner\. Leave it unset on rab-(api|worker)/;
  const IS_ADMIN = /PG_DATABASE_URL is a database admin login\. The admin URL belongs ONLY to the one-shot db-setup job \(H250\)/;
  const ONEOFF_CLI = 'api-prestart.sh node /app/packages/rab-server/dist/command/main.js bootstrap-admin';
  const withoutSecret = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => k !== 'APP_SECRET'));
  for (const [label, entry, env, pattern] of [
    ['rab-api: a schema-role login (crewflow_app)', 'api-prestart.sh', { ...BASE, PG_DATABASE_URL: L2_ADMIN.replace('doadmin:', 'crewflow_app:') }, NOT_OWNER],
    ['rab-api: a schema-role login in another letter case (Rab_Secure_Owner)', 'api-prestart.sh', { ...BASE, PG_DATABASE_URL: L2_ADMIN.replace('doadmin:', 'Rab_Secure_Owner:') }, NOT_OWNER],
    ['rab-api: a percent-escaped login (crewflow%5Fapp)', 'api-prestart.sh', { ...BASE, PG_DATABASE_URL: L2_ADMIN.replace('doadmin:', 'crewflow%5Fapp:') }, NOT_OWNER],
    // Was 16a2 (a look-alike accepted as one-URL mode): a look-alike is never crewflow_owner, and as a plain login it is an admin login.
    ['rab-api: a look-alike of crewflow_owner (crewflow_owner2)', 'api-prestart.sh', { ...MIGRATE_ON, PG_DATABASE_URL: RUNTIME_URL.replace('crewflow_owner:', 'crewflow_owner2:').replace(OWNER_PW, 'ADMINSENTINEL3') }, IS_ADMIN],
    ['rab-api: an admin login with an empty password', 'api-prestart.sh', { ...BASE, PG_DATABASE_URL: 'postgresql://doadmin:@db-direct.example:25060/d?sslmode=verify-full' }, NOT_OWNER],
    ['rab-api: an admin login (with APP_SECRET)', 'api-prestart.sh', { ...MIGRATE_ON, PG_DATABASE_URL: L2_ADMIN }, IS_ADMIN],
    ['rab-api: an admin login without APP_SECRET', 'api-prestart.sh', withoutSecret({ ...BASE, PG_DATABASE_URL: L2_ADMIN }), IS_ADMIN],
    ['rab-api: an admin login with a short APP_SECRET', 'api-prestart.sh', { ...BASE, APP_SECRET: 'x'.repeat(31), PG_DATABASE_URL: L2_ADMIN }, IS_ADMIN],
    ['rab-api: the bundled superuser URL', 'api-prestart.sh', { ...MIGRATE_ON, PG_DATABASE_URL: ADMIN_URL }, IS_ADMIN],
    ['the owner CLI one-off: a schema-role login', ONEOFF_CLI, { ...BASE, PG_DATABASE_URL: L2_ADMIN.replace('doadmin:', 'crewflow_worker:') }, NOT_OWNER],
    ['the owner CLI one-off: an admin login', ONEOFF_CLI, { ...BASE, PG_DATABASE_URL: L2_ADMIN }, IS_ADMIN],
    ['the owner CLI one-off: an admin login without APP_SECRET', ONEOFF_CLI, withoutSecret({ ...BASE, PG_DATABASE_URL: L2_ADMIN }), IS_ADMIN],
    ['rab-worker: a schema-role login', 'worker-start.sh', { ...W, PG_DATABASE_URL: L2_ADMIN.replace('doadmin:', 'crewflow:') }, NOT_OWNER],
    ['rab-worker (no userinfo)', 'worker-start.sh', { ...W, PG_DATABASE_URL: 'postgresql://db-direct.example:25060/d?sslmode=verify-full' }, NOT_OWNER],
    ['rab-worker: an admin login', 'worker-start.sh', { ...W, PG_DATABASE_URL: L2_ADMIN }, IS_ADMIN],
    ['rab-worker: an admin login without APP_SECRET', 'worker-start.sh', withoutSecret({ ...W, PG_DATABASE_URL: L2_ADMIN }), IS_ADMIN],
    ['rab-worker: the bundled superuser URL', 'worker-start.sh', { ...W, PG_DATABASE_URL: ADMIN_URL }, IS_ADMIN],
  ]) {
    r = run(`l2-${label.replace(/[^a-z0-9]+/gi, '-')}`, env, { entry, ctl: { 'migrate-seq': '0' } });
    check(`16a DENIAL L2 / H250: ${label} -> refused (64) before any node process ran; the value is never printed`,
      r.code === 64 && pattern.test(r.out) && noNode(r.out) && !r.out.includes('ADMINSENTINEL'), r.out);
  }
  // Was 16c / 16c2 / 16c3 (one-URL mode accepted on rab-api, rab-worker, the one-off): now refused; the admin URL reaches no
  // process of these services, not even a short-lived one.
  for (const [label, entry, env] of [
    ['rab-api (CREWFLOW_MIGRATE_ON_START=true)', 'api-prestart.sh', { ...MIGRATE_ON, PG_DATABASE_URL: L2_ADMIN }],
    ['rab-worker', 'worker-start.sh', { ...W, PG_DATABASE_URL: L2_ADMIN }],
    ['the owner CLI one-off', ONEOFF_CLI, { ...BASE, PG_DATABASE_URL: L2_ADMIN }],
  ]) {
    r = run(`h250-admin-refused-${label.replace(/[^a-z0-9]+/gi, '-')}`, env, { entry, ctl: { 'migrate-seq': '0' } });
    check(`16c DENIAL H250: an admin PG_DATABASE_URL on ${label} -> refused (64): no migrate child, no swap helper, no builder, no tini; never printed`, r.code === 64 && IS_ADMIN.test(r.out) &&
      noNode(r.out) && !migrated(r.out) && !/one-URL mode/.test(r.out) && !r.out.includes('ADMINSENTINEL') && !r.out.includes(ONE_URL_STUB_PW), r.out);
  }
  // Was 16f (the swap helper refuses / a malformed digest): the hand-over builder refuses, or prints an unexpected shape
  // (an admin URL, an empty password, another login) -> refused (64); nothing after it starts; no value printed.
  for (const [label, entry, env, ctl, started] of [
    ['rab-api, the builder refuses', 'api-prestart.sh', H_API, { ownerurl: '64' }, ['check', 'register', 'main']],
    ['rab-api, the builder prints an admin URL', 'api-prestart.sh', H_API, { 'ownerurl-out': `${ADMIN_URL}\n` }, ['check', 'register', 'main']],
    ['rab-api, the builder prints an empty crewflow_owner password', 'api-prestart.sh', H_API, { 'ownerurl-out': 'postgres://crewflow_owner:@db:5432/crewflow\n' }, ['check', 'main']],
    ['rab-api, the builder prints nothing', 'api-prestart.sh', H_API, { 'ownerurl-out': '' }, ['check', 'main']],
    ['rab-worker, the builder refuses', 'worker-start.sh', H_WORKER, { ownerurl: '64' }, ['workermain']],
    ['rab-worker, the builder prints an admin URL', 'worker-start.sh', H_WORKER, { 'ownerurl-out': `${ADMIN_URL}\n` }, ['workermain']],
    ['the owner CLI one-off, the builder refuses', ONEOFF_CLI, H_API, { ownerurl: '64' }, ['command']],
    ['the owner CLI one-off, the builder prints an admin URL', ONEOFF_CLI, H_API, { 'ownerurl-out': `${ADMIN_URL}\n` }, ['command']],
  ]) {
    r = run(`builder-deny-${label.replace(/[^a-z0-9]+/gi, '-')}`, env, { entry, ctl, handover: GOOD, ownerUrlStub: true });
    check(`16f DENIAL the hand-over builder: ${label} -> refused (64); nothing after it starts (no tini); no value printed`, r.code === 64 &&
      /the crewflow_owner URL (could not be built from the db-setup hand-over|built from the db-setup hand-over has an unexpected shape)/.test(r.out) && started.every((n) => !line(r.out, n)) &&
      !/STUB tini/.test(r.out) && !r.out.includes('ADMINSENTINEL'), r.out);
  }
  // With a crewflow_owner URL given directly the builder never runs (and neither does the retired swap helper).
  r = run('owner-url-no-builder', MIGRATE_ON, { ctl: { 'migrate-seq': '0' }, ownerUrlStub: true, handover: GOOD });
  check('16f2 a crewflow_owner URL given directly: the hand-over builder never runs and main.js gets the URL unchanged', r.code === 0 && !/STUB (oneurlowner|ownerurlstub)/.test(r.out) &&
    field(line(r.out, 'main'), 'url') === hash(RUNTIME_URL), r.out);
  // Was 16g (I2, APP_SECRET whitespace in one-URL mode): the admin login is refused first, whatever APP_SECRET holds (the
  // whitespace rule itself is enforced by the builder, cases 11k7, and by db-setup.sh, cases 14h).
  for (const [label, entry, env] of [
    ['rab-api, a trailing CR', 'api-prestart.sh', { ...MIGRATE_ON, APP_SECRET: `${'x'.repeat(40)}\r`, PG_DATABASE_URL: L2_ADMIN }],
    ['rab-api, a leading space', 'api-prestart.sh', { ...MIGRATE_ON, APP_SECRET: ` ${'x'.repeat(40)}`, PG_DATABASE_URL: L2_ADMIN }],
    ['rab-worker, a trailing tab', 'worker-start.sh', { ...W, APP_SECRET: `${'x'.repeat(40)}\t`, PG_DATABASE_URL: L2_ADMIN }],
  ]) {
    r = run(`admin-secret-ws-${label.replace(/[^a-z0-9]+/gi, '-')}`, env, { entry, ctl: { 'migrate-seq': '0' } });
    check(`16g DENIAL: an admin login with ${label} on APP_SECRET -> refused (64) as an admin login before any node process ran; no value printed`, r.code === 64 &&
      IS_ADMIN.test(r.out) && noNode(r.out) && !r.out.includes('ADMINSENTINEL'), r.out);
  }
  // Was 16c4 (any other one-off refused in one-URL mode): any one-off with an admin login is refused. H250: a one-off that is
  // not allow-listed is refused even before the URL is looked at (ONEOFF_REFUSED), so either refusal counts; nothing runs.
  for (const entry of ['api-prestart.sh node /app/x.js', 'api-prestart.sh sh -c true', 'api-prestart.sh node /app/packages/rab-server/dist/main.js']) {
    r = run(`admin-oneoff-other-${hash(entry)}`, { ...BASE, PG_DATABASE_URL: L2_ADMIN }, { entry });
    check(`16c4 DENIAL: an admin login on any one-off (${entry.split(' ').slice(1).join(' ')}) -> refused (64), nothing ran`, r.code === 64 && (IS_ADMIN.test(r.out) || ONEOFF_REFUSED.test(r.out)) && noNode(r.out) && !r.out.includes('ADMINSENTINEL'), r.out);
  }
  // Was 16c5 ("with a crewflow_owner URL any one-off still runs as before"). H250 (lead, #660): ASSERTION CHANGE, only the
  // allow-listed entry points run; anything else is refused (64) with one fixed line, the command not shown, nothing ran.
  r = run('one-off-other-owner-url', BASE, { entry: 'api-prestart.sh node /app/x.js' });
  check('16c5 DENIAL (H250) with a crewflow_owner URL a one-off that is not allow-listed (node /app/x.js) -> refused (64), nothing ran', r.code === 64 && ONEOFF_REFUSED.test(r.out) && noNode(r.out) && !/STUB tini/.test(r.out), r.out);
  // Was 16e (F2 of #493, one-URL mode never without the migrate child): an admin login is refused whatever the migrate setting.
  for (const [label, env] of [['CREWFLOW_MIGRATE_ON_START=false', { ...BASE, PG_DATABASE_URL: L2_ADMIN }], ['DISABLE_DB_MIGRATIONS=true', { ...BASE, DISABLE_DB_MIGRATIONS: 'true', PG_DATABASE_URL: L2_ADMIN }]]) {
    r = run(`admin-no-migrate-${label.replace(/[^a-z0-9]+/gi, '-')}`, env);
    check(`16e DENIAL an admin login with ${label} -> refused (64): no schema check, no registration, no API`, r.code === 64 && IS_ADMIN.test(r.out) &&
      !line(r.out, 'check') && !line(r.out, 'register') && !line(r.out, 'main') && !r.out.includes('ADMINSENTINEL'), r.out);
  }
  r = run('owner-url-no-migrate', BASE);
  check('16e2 a crewflow_owner URL with CREWFLOW_MIGRATE_ON_START=false still starts as before (the read-only check path)', r.code === 0 && Boolean(line(r.out, 'check')) && Boolean(line(r.out, 'main')), r.out);
  const blockOf = (name) => (file) => { const t = fs.readFileSync(file, 'utf8'); const a = t.indexOf(`# BEGIN crewflow ${name}`); const b = t.indexOf(`# END crewflow ${name}`); return a >= 0 && b > a ? t.slice(a, b) : null; };
  const oneUrlBlock = blockOf('one-URL login check');
  check('16d the one-URL login check block (now: "is this an admin login?") is identical in api-prestart.sh, worker-start.sh and db-setup.sh',
    oneUrlBlock(PRESTART) !== null && oneUrlBlock(PRESTART) === oneUrlBlock(WORKER_START) && oneUrlBlock(PRESTART) === oneUrlBlock(DB_SETUP), 'the BEGIN/END crewflow one-URL login check blocks differ');
  // Was 16d2 (the one-URL swap block identical, its helper output only in a command substitution): the swap is gone; the
  // db-target URL block replaces it, under the same rules.
  const swapBlock = blockOf('one-URL swap');
  const dtBlock = blockOf('db-target URL');
  check('16d2 the one-URL swap is retired: no swap block and no one-url-owner-url.js in api-prestart.sh, worker-start.sh or db-setup.sh',
    [PRESTART, WORKER_START, DB_SETUP].every((f) => swapBlock(f) === null && !fs.readFileSync(f, 'utf8').includes('one-url-owner-url')), 'a script still carries the one-URL swap');
  check('16d3 the db-target URL block is identical in api-prestart.sh and worker-start.sh, absent from db-setup.sh; the builder gets the fixed path, its output only feeds a command substitution and is never echoed',
    dtBlock(PRESTART) !== null && dtBlock(PRESTART) === dtBlock(WORKER_START) && dtBlock(DB_SETUP) === null &&
    /dt_url=\$\(node packages\/rab-server\/dist\/database\/typeorm\/scripts\/owner-login\/owner-url-from-target\.js \/run\/crewflow\/db-target\/target\) \|\| dt_status=\$\?/.test(dtBlock(PRESTART)) &&
    !/(echo|printf)[^\n]*\$\{?dt_url/.test(dtBlock(PRESTART)) && (dtBlock(PRESTART).match(/owner-url-from-target/g) || []).length >= 1, 'the BEGIN/END crewflow db-target URL blocks differ, or the builder output is echoed');
  const ENCODED = RUNTIME_URL.replace('crewflow_owner:', 'crewflow%5Fowner:');
  r = run('l2-encoded-api', { ...BASE, PG_DATABASE_URL: ENCODED });
  check('16b the percent-encoded crewflow%5Fowner login is crewflow_owner: rab-api starts with it unchanged', r.code === 0 && field(line(r.out, 'main'), 'url') === hash(ENCODED), r.out);
  const ENCODED_LOWER = RUNTIME_URL.replace('crewflow_owner:', 'crewflow%5fowner:');
  r = run('l2-encoded-worker', { ...W, PG_DATABASE_URL: ENCODED_LOWER }, { entry: 'worker-start.sh' });
  check('16b ... and rab-worker (lower-case %5f)', r.code === 0 && field(line(r.out, 'workermain'), 'url') === hash(ENCODED_LOWER), r.out);
  // ASSERTION CHANGE (H250): db-setup needs the ADMIN URL, so the encoded crewflow_owner login is refused there (was: accepted).
  r = run('l2-encoded-setup', { ...SETUP_EXT, PG_DATABASE_URL: EXT_OWNER.replace('crewflow_owner:', 'crewflow%5Fowner:') }, { entry: 'db-setup.sh', handover: {} });
  check('16b ... and db-setup REFUSES it (64): the encoded form is crewflow_owner too, never an admin login', r.code === 64 && /PG_DATABASE_URL logs in as crewflow_owner/.test(r.out) && !child(r.out), r.out);
}

// 17. db-harden (`db-setup.sh harden`, owner decision M1) is RETIRED (H250): db-setup removes CREATEROLE itself, in the same
// run, through the migrate child. ASSERTION CHANGE: each old db-harden case is kept as the matching refusal or as the one
// job's behaviour.
{
  r = run('harden-bundled', SETUP_BUNDLED, { entry: 'db-setup.sh harden', dockerArgs: SETUP_RO });
  check('17a DENIAL the retired db-harden call (bundled) -> refused (64), no child, nothing printed of the value', r.code === 64 && /db-harden is retired/.test(r.out) && !child(r.out) && !r.out.includes('ADMINSENTINEL'), r.out);
  r = run('harden-external', { ...SETUP_EXT, CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS: '300' }, { entry: 'db-setup.sh harden' });
  check('17b DENIAL the retired db-harden call with its timeout (your own database) -> refused (64), no child', r.code === 64 && !child(r.out), r.out);
  r = run('harden-owner', { ...SETUP_EXT, PG_DATABASE_URL: EXT_OWNER }, { entry: 'db-setup.sh harden' });
  check('17c DENIAL the retired db-harden call with a crewflow_owner URL (the old mode c "nothing to harden") -> refused (64), no child', r.code === 64 && !child(r.out), r.out);
  r = run('setup-no-harden-argv', SETUP_EXT, { entry: 'db-setup.sh', handover: {} });
  check('17d db-setup runs the migrate child ONCE, with no argument (the child removes CREATEROLE itself; no --harden call)', r.code === 0 && field(child(r.out), 'argv') === '-' &&
    (r.out.match(/STUB twentymigrate /g) || []).length === 1 && /CREATEROLE removed/.test(r.out), r.out);
  r = run('harden-child-68', SETUP_EXT, { entry: 'db-setup.sh', ctl: { 'migrate-seq': '68' }, handover: {} });
  check('17e the CREATEROLE removal (or db:doctor) fails in the child (68) -> db-setup exits 68 with a fixed line; not done', r.code === 68 && /CREATEROLE removal or db:doctor/.test(r.out) && !DONE.test(r.out), r.out);
  r = run('harden-test-timeout', { ...SETUP_EXT, NODE_ENV: 'test', CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS: '5' }, { entry: 'db-setup.sh', handover: {} });
  check('17f DENIAL CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS is retired under NODE_ENV=test too -> refused (64)', r.code === 64 && /CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS is retired/.test(r.out) && !child(r.out), r.out);
  const composeDir = path.resolve(__dirname, '..', '..');
  const composeFiles = fs.readdirSync(composeDir).filter((f) => /^docker-compose\..*\.ya?ml$/.test(f));
  check('17g no committed compose file under packages/rab-docker defines a db-harden service or calls db-setup.sh with an argument',
    composeFiles.length > 0 && composeFiles.every((f) => { const t = fs.readFileSync(path.join(composeDir, f), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'); return !/^ {2}db-harden:/m.test(t) && !/db-setup\.sh"?,?\s*"?harden/.test(t); }), composeFiles.join(','));
}

// 15. db-setup waits for the database itself (owner instruction 2026-11-18, Twenty's Helm wait-for-db), on the host of
// PG_DATABASE_URL, the admin URL (your database, or the bundled db `db`). H250: the compose files run ./db-setup.sh directly
// (entrypoint ["./db-setup.sh"]); the compose wrapper is retired, so its cases (old 15g-15k) now run db-setup.sh directly.
// A fake PostgreSQL in the same container (127.0.0.1, --network none) answers the startup message: 57P03 while "starting
// up", then an authentication request ('R'), or the hba error 28000 (both mean "accepts connections").
{
  const FAKE_PG = `
const net = require('net');
const [mode, slowSeconds, port] = [process.argv[2], Number(process.argv[3] || 0), Number(process.argv[4] || 5432)];
const t0 = Date.now();
const err = (s, code) => { const b = Buffer.from('SFATAL\\0C' + code + '\\0Mfake\\0\\0', 'latin1'); const h = Buffer.alloc(5); h.write('E'); h.writeInt32BE(4 + b.length, 1); s.end(Buffer.concat([h, b])); };
net.createServer((s) => {
  s.on('error', () => {});
  s.once('data', (d) => {
    // The probe sends exactly a protocol-3.0 startup message with the fixed placeholder login, no password.
    const ok = d.readInt32BE(4) === 196608 && d.toString('latin1').includes('user\\0crewflow_wait_for_db\\0');
    if (!ok) return s.destroy();
    if (Date.now() - t0 < slowSeconds * 1000) return err(s, '57P03');
    if (mode === 'hba') return err(s, '28000');
    const r = Buffer.alloc(9); r.write('R'); r.writeInt32BE(8, 1); r.writeInt32BE(10, 5); s.end(r);
  });
}).listen(port, '127.0.0.1');
`;
  // Was 15a (the wait block identical in db-setup.sh and the compose wrapper): the wrapper is retired, so the wait exists in
  // exactly one place, db-setup.sh, and both compose files run it directly.
  const composeText = (rel) => fs.readFileSync(path.resolve(__dirname, '..', '..', rel), 'utf8');
  const setupService = (t) => { const m = /\n {2}db-setup:\n([\s\S]*?)(?=\n {2}[a-z][a-z0-9-]*:\n|\n[a-z]|$)/.exec(t); return m ? m[1].split('\n').filter((l) => !/^\s*#/.test(l)).join('\n') : ''; };
  const setupSrc = fs.readFileSync(DB_SETUP, 'utf8');
  check('15a the wait lives in exactly one place: db-setup.sh has one wait-for-db block and calls it once; docker-compose.production.yml and docker-compose.image.yml run ./db-setup.sh directly (no wrapper, no depends_on: db)',
    (setupSrc.match(/# BEGIN crewflow wait-for-db/g) || []).length === 1 && (setupSrc.match(/^crewflow_wait_for_db$/gm) || []).length === 1 &&
    ['docker-compose.production.yml', 'docker-compose.image.yml'].every((f) => { const s = setupService(composeText(f)); return /entrypoint: \["\.\/db-setup\.sh"\]/.test(s) && !/exec \.\/db-setup\.sh|BEGIN crewflow wait-for-db/.test(s) && !/depends_on:[\s\S]*\n {6}db:/.test(s); }),
    'the wait block is duplicated, or a compose file still wraps db-setup.sh');
  const ADMIN_LOCAL = 'postgres://doadmin:ADMINSENTINEL1@127.0.0.1:55432/crewflow?sslmode=verify-full';
  const LOCAL = { ...SETUP_EXT, PG_DATABASE_URL: ADMIN_LOCAL };
  const ctlFor = (extra = {}) => ({ 'fakepg.cjs': FAKE_PG, ...extra });
  const noSecret = (out) => !out.includes('ADMINSENTINEL') && !out.includes(STRONG_SECRET) && !out.includes('127.0.0.1') && !out.includes('55432') && !out.includes('db-direct') &&
    !out.includes('postgres://') && !out.includes('postgresql://');
  const before = (out, a, b) => out.indexOf(a) >= 0 && out.indexOf(b) > out.indexOf(a);
  const tookOf = (out) => Number((/took=(\d+)/.exec(out) || [])[1]);
  // A slow database (57P03 for 3 s) -> progress lines, then "accepts", THEN the child; exit 0.
  r = run('wait-slow', { ...LOCAL, CREWFLOW_DB_WAIT_SECONDS: '30' }, { ctl: ctlFor(), handover: {}, cmd: 'node /ctl/fakepg.cjs ok 3 55432 & sleep 0.5; sh /app/db-setup.sh; echo "exit=$?"' });
  check("15b db-setup.sh: the admin URL's host still starting up (57P03) is waited for with progress lines, then the child runs; exit 0; nothing of the URL is printed",
    /exit=0/.test(r.out) && /db-setup: waiting for your database to accept connections \(\d+s of 30s\): the server is starting up or shutting down \(57P03\)/.test(r.out) &&
    before(r.out, 'your database accepts connections', 'STUB twentymigrate') && field(child(r.out), 'url') === hash(ADMIN_LOCAL) && noSecret(r.out), r.out);
  r = run('wait-timeout', { ...LOCAL, CREWFLOW_DB_WAIT_SECONDS: '4' }, { handover: {}, cmd: 'start=$(date +%s); sh /app/db-setup.sh; echo "exit=$? took=$(( $(date +%s) - start ))"' });
  const took = tookOf(r.out);
  check('15c db-setup.sh: an unreachable database -> after the bound (4 s) ONE fixed line and exit 70; the child never runs; nothing handed over; nothing of the URL printed',
    /exit=70/.test(r.out) && took >= 4 && took <= 9 && (r.out.match(/db-setup: REFUSED - the database did not accept connections within 4s \(CREWFLOW_DB_WAIT_SECONDS\)/g) || []).length === 1 &&
    /connection refused/.test(r.out) && !child(r.out) && !DONE.test(r.out) && noSecret(r.out), `${took}\n${r.out}`);
  r = run('wait-hba', { ...LOCAL, CREWFLOW_DB_WAIT_SECONDS: '20' }, { ctl: ctlFor(), handover: {}, cmd: 'node /ctl/fakepg.cjs hba 0 55432 & sleep 0.5; sh /app/db-setup.sh; echo "exit=$?"' });
  check('15d db-setup.sh: an error answer other than 57P03 (28000, the TLS-only pg_hba.conf) counts as "accepts connections"; the child runs', /exit=0/.test(r.out) && before(r.out, 'accepts connections', 'STUB twentymigrate'), r.out);
  for (const v of ['abc', '901', '1000', '-1', '30s', '0300']) {
    r = run(`wait-bad-${v.replace(/[^a-z0-9]/gi, 'x')}`, { ...LOCAL, CREWFLOW_DB_WAIT_SECONDS: v }, { entry: 'db-setup.sh', handover: {} });
    check(`15e CREWFLOW_DB_WAIT_SECONDS=${v} -> refused (64) before anything connects; the value is not printed`, r.code === 64 && /CREWFLOW_DB_WAIT_SECONDS must be a whole number of seconds from 0 to 900/.test(r.out) && !child(r.out) && !r.out.includes(`=${v}`), r.out);
  }
  r = run('wait-zero', { ...LOCAL, CREWFLOW_DB_WAIT_SECONDS: '0' }, { entry: 'db-setup.sh', handover: {} });
  check('15f CREWFLOW_DB_WAIT_SECONDS=0 -> no wait (no probe line); the child runs at once', r.code === 0 && !/waiting for|accepts connections/.test(r.out) && Boolean(child(r.out)), r.out);
  // Was 15f2 (mode c waits on its own host) / 15f3 (db-harden waits): the one job waits on the admin URL's host, once.
  r = run('wait-once', { ...LOCAL, CREWFLOW_DB_WAIT_SECONDS: '30' }, { ctl: ctlFor(), handover: {}, cmd: 'node /ctl/fakepg.cjs ok 2 55432 & sleep 0.5; sh /app/db-setup.sh; echo "exit=$?"' });
  check('15f2 the one job waits ONCE (one "accepts" line), then runs the child once; exit 0', /exit=0/.test(r.out) && (r.out.match(/your database accepts connections/g) || []).length === 1 &&
    (r.out.match(/STUB twentymigrate /g) || []).length === 1 && noSecret(r.out), r.out);
  // Was 15g (the wrapper, then ./db-setup.sh waiting again at once: safe to run twice): two runs back to back on an up database.
  r = run('wait-twice', { ...LOCAL, CREWFLOW_DB_WAIT_SECONDS: '30' }, { ctl: ctlFor(), handover: {}, cmd: 'node /ctl/fakepg.cjs ok 0 55432 & sleep 0.5; sh /app/db-setup.sh; a=$?; sh /app/db-setup.sh; echo "exit=$a,$?"' });
  check('15g two db-setup runs back to back (every deploy): each waits at once and finishes; exit 0 both times', /exit=0,0/.test(r.out) && (r.out.match(/your database accepts connections/g) || []).length === 2 &&
    (r.out.match(/db-setup: done/g) || []).length === 2 && noSecret(r.out), r.out);
  // Was 15h (wrapper timeout, db-setup.sh never ran): the timeout comes before the setup banner and the child.
  r = run('wait-timeout-order', { ...LOCAL, CREWFLOW_DB_WAIT_SECONDS: '3' }, { handover: {}, cmd: 'sh /app/db-setup.sh; echo "exit=$?"' });
  check('15h an unreachable database: the fixed line, exit 70; the setup never starts (no banner, no child)', /exit=70/.test(r.out) && /did not accept connections within 3s/.test(r.out) &&
    !/db-setup: setting up the database/.test(r.out) && !child(r.out) && noSecret(r.out), r.out);
  // Was 15i (the wrapper, mode a): the bundled db's host `db` (here 127.0.0.1 via --add-host), from PG_DATABASE_URL.
  r = run('wait-bundled', { ...SETUP_BUNDLED, CREWFLOW_DB_WAIT_SECONDS: '30' },
    { ctl: ctlFor(), handover: {}, dockerArgs: ['--add-host', 'db:127.0.0.1'], cmd: 'node /ctl/fakepg.cjs ok 2 5432 & sleep 0.5; sh /app/db-setup.sh; echo "exit=$?"' });
  check('15i the bundled db: waits for host db, then the child runs with the bundled superuser URL; exit 0', /exit=0/.test(r.out) && /the bundled database \(db\) accepts connections/.test(r.out) &&
    field(child(r.out), 'url') === hash(ADMIN_URL) && !r.out.includes('ADMINSENTINEL') && !r.out.includes(STRONG_SECRET), r.out);
  // Was 15j: settings db-setup.sh refuses are never waited for (default bound, nothing listening): the refusal comes at once.
  for (const [label, env, pattern] of [
    ['the bundled db without PG_DATABASE_PASSWORD', { ...SETUP_BUNDLED, PG_DATABASE_URL: BUNDLED_ADMIN_EMPTY, CREWFLOW_DB_WAIT_SECONDS: '' }, /PG_DATABASE_PASSWORD is required for the bundled database/],
    ['an empty PG_DATABASE_URL', { ...LOCAL, PG_DATABASE_URL: '', CREWFLOW_DB_WAIT_SECONDS: '' }, /PG_DATABASE_URL is empty: it is the ADMIN URL/],
    ['a crewflow_owner login', { ...LOCAL, PG_DATABASE_URL: `postgresql://crewflow_owner:${OWNER_PW}@127.0.0.1:55432/crewflow?sslmode=verify-full`, CREWFLOW_DB_WAIT_SECONDS: '' }, /PG_DATABASE_URL logs in as crewflow_owner/],
    ['a retired setting (PG_ADMIN_URL)', { ...LOCAL, PG_ADMIN_URL: ADMIN_LOCAL, CREWFLOW_DB_WAIT_SECONDS: '' }, /PG_ADMIN_URL is retired/],
    ['a short APP_SECRET', { ...LOCAL, APP_SECRET: 'short', CREWFLOW_DB_WAIT_SECONDS: '' }, /APP_SECRET is empty or shorter than 32 characters/],
    ['a CREWFLOW_BUNDLED_DB other than 0 or 1', { ...LOCAL, CREWFLOW_BUNDLED_DB: 'yes', CREWFLOW_DB_WAIT_SECONDS: '' }, /CREWFLOW_BUNDLED_DB must be exactly 0/],
  ]) {
    r = run(`wait-refuse-${label.replace(/[^a-z0-9]+/gi, '-')}`, env, { handover: {}, cmd: 'start=$(date +%s); sh /app/db-setup.sh; echo "exit=$? took=$(( $(date +%s) - start ))"' });
    check(`15j ${label} is not waited for; db-setup.sh refuses it at once (64)`, /exit=64/.test(r.out) && tookOf(r.out) <= 3 && pattern.test(r.out) && !/waiting for/.test(r.out) && !child(r.out), r.out);
  }
  // Was 15k: a stop during the wait ends it at once (TERM forwarded to the probe; exit 143), never the grace period.
  r = run('wait-term', { ...LOCAL, CREWFLOW_DB_WAIT_SECONDS: '60' }, { handover: {}, cmd: 'start=$(date +%s); sh /app/db-setup.sh & pid=$!; sleep 3; kill -TERM $pid; wait $pid; echo "exit=$? took=$(( $(date +%s) - start ))"' });
  check('15k TERM during the wait stops db-setup at once (exit 143); the child never runs; nothing handed over', /exit=143/.test(r.out) && tookOf(r.out) <= 6 && !child(r.out) && !DONE.test(r.out), r.out);
}

// The bundled-db CA block is literally the same code in all three scripts.
const block = (file) => {
  const t = fs.readFileSync(file, 'utf8');
  const a = t.indexOf('# BEGIN crewflow bundled-db CA');
  const b = t.indexOf('# END crewflow bundled-db CA');
  return a >= 0 && b > a ? t.slice(a, b) : null;
};
const ownerBlock = (file) => {
  const t = fs.readFileSync(file, 'utf8');
  const a = t.indexOf('# BEGIN crewflow owner-login check');
  const b = t.indexOf('# END crewflow owner-login check');
  return a >= 0 && b > a ? t.slice(a, b) : null;
};
check('15a2 the owner-login check block (security review of PR #246, L2) is identical in api-prestart.sh, worker-start.sh and db-setup.sh',
  ownerBlock(PRESTART) !== null && ownerBlock(PRESTART) === ownerBlock(WORKER_START) && ownerBlock(PRESTART) === ownerBlock(DB_SETUP), 'the BEGIN/END crewflow owner-login check blocks differ');
check('15a the bundled-db CA block is identical in api-prestart.sh, worker-start.sh and db-setup.sh', block(PRESTART) !== null && block(PRESTART) === block(WORKER_START) && block(PRESTART) === block(DB_SETUP), 'the BEGIN/END crewflow bundled-db CA blocks differ');
const workerSource = fs.readFileSync(WORKER_START, 'utf8');
const setupSource = fs.readFileSync(DB_SETUP, 'utf8');
check('15b worker-start.sh writes no file, never traces (set -x) and never runs the bootstrap child', !/mktemp|\/tmp\//.test(workerSource) && !/set -[a-z]*x/.test(workerSource) && !/bootstrap-owner-login/.test(workerSource), 'worker-start.sh writes a file, traces, or runs the bootstrap child');
check('15c api-prestart.sh never runs the bootstrap child and never traces (set -x)', !/bootstrap-owner-login/.test(prestartSource) && !/set -[a-z]*x/.test(prestartSource), 'api-prestart.sh runs the bootstrap child or enables tracing');
// Owner decision 2026-11-18: no derive step, no target.json or password file, no file lock, anywhere.
// ASSERTION CHANGE (H250): /run/crewflow/db-target is the hand-over again (ONE credential-free line, written by db-setup
// through write-db-target.js, read by the builder on rab-api / rab-worker), so it leaves the retired list (case 15d2 pins it
// instead); everything else stays retired.
const RETIRED_FILE_CONTRACT = /derive-runtime-url|CREWFLOW_DB_TARGET_FILE|owner-password(?!-wait)|target\.json|\.db-setup\.(flock|lock)|\bflock\b|CREWFLOW_DB_SETUP_LOCK_TOKEN|CREWFLOW_TEST_DB_SETUP_WAIT_SECONDS/;
check('15d none of the three scripts names the retired file contract (derive step, target.json / password file, run lock, wait seam, CREWFLOW_DB_TARGET_FILE)',
  [prestartSource, workerSource, setupSource].every((t) => !RETIRED_FILE_CONTRACT.test(t)), 'a script still names the retired target/password-file contract');
check('15d2 the hand-over is ONE fixed path, /run/crewflow/db-target/target, in all three scripts; only db-setup.sh writes it (through write-db-target.js); api-prestart.sh and worker-start.sh only read it (through the builder)',
  [prestartSource, workerSource, setupSource].every((t) => t.includes('/run/crewflow/db-target/target')) && /^DB_TARGET_FILE=\/run\/crewflow\/db-target\/target$/m.test(setupSource) &&
  /node "\$SCRIPTS\/owner-login\/write-db-target\.js" "\$DB_TARGET_FILE"/.test(setupSource) && ![prestartSource, workerSource].some((t) => /write-db-target/.test(t)) && !/owner-url-from-target/.test(setupSource),
  'the hand-over path or its single writer changed');
// Was 15e (db-setup.sh runs the bootstrap child in the background and forwards TERM/INT). ASSERTION CHANGE (H250): the wait
// probe and the lock backoff run in the background under a TERM/INT trap (exit 143); the migrate child runs in the relay's
// command substitution exactly as in api-prestart.sh (its own bounded steps; a stop during it ends with the container's
// stop grace period), so the check pins the two backgrounded steps and the trap.
check('15e db-setup.sh forwards TERM/INT while it waits and while it backs off the migration lock (backgrounded, a trap, exit 143)',
  /' &\n {2}crewflow_wait_pid=\$!\n {2}trap 'kill -TERM "\$crewflow_wait_pid" 2>\/dev\/null; exit 143' TERM INT\n {2}wait "\$crewflow_wait_pid"/.test(setupSource) &&
  /sleep "\$backoff" &\n {4}CHILD=\$!\n {4}wait "\$CHILD"/.test(setupSource) && /trap 'if \[ -n "\$CHILD" \]; then kill -TERM "\$CHILD" 2>\/dev\/null; fi; exit 143' TERM INT/.test(setupSource),
  'db-setup.sh does not forward signals during the wait or the backoff');
// Was 15f (db-setup.sh writes no file). ASSERTION CHANGE (H250): it writes exactly one, the hand-over, and only through
// write-db-target.js (atomic rename there); the shell itself still redirects to no path and removes nothing. The relay's awk
// program (which writes only to /dev/stderr) is left out of the scan.
const setupShellOnly = setupSource.replace(/\nRELAY_AWK='[\s\S]*?\n'\n/, '\n').replace(/\/dev\/(null|stderr|stdout)/g, '');
check('15f db-setup.sh writes the hand-over only through write-db-target.js: no shell redirection to a path, no rm / mkdir / mv / cp / touch / tee / mktemp',
  setupShellOnly !== setupSource && !/^\s*(rm|mkdir|mv|cp|touch|tee|mktemp)\b/m.test(setupShellOnly) && !/>>?\s*"?\$?[A-Za-z_{}]*\//.test(setupShellOnly), 'db-setup.sh touches a file from the shell');
// Was 15g (starts no runtime process, no migration). ASSERTION CHANGE (H250): the migrate child IS the one job's ensure step;
// db-setup.sh still starts no runtime process.
check('15g db-setup.sh never traces (set -x) and starts no runtime process: only the wait probe, the migrate child and write-db-target.js (no main.js, Worker, tini, registration, bootstrap child, swap helper or builder)',
  !/set -[a-z]*x/.test(setupSource) && !/dist\/main\.js|rab-worker\/dist|\/sbin\/tini|register-schedulers|bootstrap-owner-login|one-url-owner-url|owner-url-from-target/.test(setupSource) &&
  /node "\$SCRIPTS\/migrate\/twenty\/twenty-migrate\.js"/.test(setupSource), 'db-setup.sh traces or starts a runtime process');
check('15h the relay in db-setup.sh labels its lines db-setup (never api-prestart)', !/api-prestart: (WARNING|REFUSED)/.test(setupSource) && /db-setup: WARNING - an upgrade COMMAND FAILED/.test(setupSource),
  'db-setup.sh prints api-prestart-labelled relay lines');

fs.rmSync(work, { recursive: true, force: true });
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
