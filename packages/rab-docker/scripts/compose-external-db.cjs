'use strict';
/**
 * docker-compose.external-db.yml, the OpenShip file for your own database (e.g. Neon): owner decisions 2026-12-19, compose
 * split 3.3 / 3.4 and audit X14. It is a STANDALONE copy of docker-compose.production.yml (OpenShip parses compose files
 * itself, drops env_file and ignores `include:`), WITHOUT the bundled database:
 *   - no `include:` (so no `db` service and no crewflow-db-data volume);
 *   - no crewflow-db-ca volume and no mount of it (db-setup, rab-api, rab-worker), no internal crewflow-db network and no
 *     service on it (3.4: all three are used only when the database host is the bundled `db`);
 *   - CREWFLOW_BUNDLED_DB pinned to '0' on db-setup (H250: the one start-up job; db-harden is merged into it), and
 *     db-setup's admin URL REQUIRED (`${PG_DATABASE_URL:?...}`) instead of production's bundled-superuser default built from
 *     PG_DATABASE_PASSWORD (EXT_ADMIN_URL_LINE): there is no bundled db to switch on, so "1 or unset" is refused by
 *     construction, and db-setup refuses a PG_DATABASE_URL that still names the host `db` (exit 64). The retired
 *     CREWFLOW_BUNDLED_DB_ADMIN_URL stays refused.
 * Everything else is docker-compose.production.yml word for word (#430's Redis set-up, the unread-count cache's
 * NOTIFICATION_UNREAD_CACHE_ENABLED default true (owner 1 Jan 2027 12:30, replacing R6), every pinned value). This module derives the expected file from production.yml
 * with exactly those removals and compares:
 *   - externalTextParityProblems: every non-comment, non-blank line, in order (no YAML parser needed; the owner-login gate);
 *   - externalParseParityProblems: the parsed YAML documents (the credential-isolation gate, which has the parser), so a
 *     difference inside a block scalar or an anchor is caught too.
 * Comments are free (the file has its own header); they never change what runs.
 */
const fs = require('node:fs');
const path = require('node:path');
const { parseCompose, topLevelIncludeLines } = require('./compose-include.cjs');

const DOCKER_DIR = path.resolve(__dirname, '..');
const EXTERNAL_DB_FILE = 'docker-compose.external-db.yml';
const EXTERNAL_DB_PATH = path.join(DOCKER_DIR, EXTERNAL_DB_FILE);
const PRODUCTION_PATH = path.join(DOCKER_DIR, 'docker-compose.production.yml');

/** The bundled-db resources the external file must not have (3.4), and the CA mount every app service had. */
const DB_NETWORK = 'crewflow-db';
const DB_VOLUMES = Object.freeze(['crewflow-db-data', 'crewflow-db-ca']);
const DB_CA_MOUNT = 'crewflow-db-ca:/run/crewflow/db-ca:ro';
const BUNDLED_DB_KEY = 'CREWFLOW_BUNDLED_DB';
const BUNDLED_ADMIN_URL_KEY = 'CREWFLOW_BUNDLED_DB_ADMIN_URL';
/** The pinned value (3.2 / 3.3: the external file has no bundled db). */
const PINNED_BUNDLED_DB = "'0'";
/** The service that carries CREWFLOW_BUNDLED_DB and the admin URL (H250: db-setup only; db-harden is retired). */
const ADMIN_SERVICES = Object.freeze(['db-setup']);
/** The services of the external file, exactly (H250: db-harden merged into db-setup). */
const EXTERNAL_SERVICES = Object.freeze(['db-setup', 'rab-api', 'rab-redis', 'rab-worker']);
/**
 * H250: db-setup's admin URL. production.yml (and image.yml) default it to the bundled db's superuser URL built from
 * PG_DATABASE_PASSWORD; the external file has no bundled db, so it REQUIRES the operator's admin URL.
 */
const PROD_ADMIN_URL_LINE = '      PG_DATABASE_URL: ${PG_DATABASE_URL:-postgresql://postgres:${PG_DATABASE_PASSWORD:-}@db:5432/crewflow?sslmode=verify-full}';
const EXT_ADMIN_URL_VALUE = '${PG_DATABASE_URL:?PG_DATABASE_URL must be your database admin URL (direct host, sslmode=verify-full)}';
const EXT_ADMIN_URL_LINE = `      PG_DATABASE_URL: ${EXT_ADMIN_URL_VALUE}`;
/**
 * The unread-count cache's line (the name R6_LINE is kept for the callers). R6 (owner answers 2026-12-19) kept it off; the
 * owner decision of 1 Jan 2027 12:30 ("caches on by default, like Twenty") turns it ON by default, still an `${...:-}`
 * default so the environment keeps its emergency off (false).
 */
const R6_LINE = '  NOTIFICATION_UNREAD_CACHE_ENABLED: ${NOTIFICATION_UNREAD_CACHE_ENABLED:-true}';

const isComment = (line) => /^\s*#/.test(line);
const indentOf = (line) => /^ */.exec(line)[0].length;

/** Removes, in place, the contiguous comment lines right above index `i` that have exactly `indent` spaces. Returns the new i. */
function dropCommentsAbove(lines, i, indent) {
  let start = i;
  while (start > 0 && isComment(lines[start - 1]) && indentOf(lines[start - 1]) === indent) start -= 1;
  lines.splice(start, i - start);
  return start;
}

/**
 * docker-compose.production.yml's text with the external file's removals applied (comments kept where they are not part
 * of a removed item). The external file is this, with its own header in place of production's.
 */
function transformProductionText(productionText) {
  const lines = productionText.split(/\r?\n/);
  // 1. The include block (and its comment, and the blank lines after it).
  const inc = lines.indexOf('include:');
  if (inc >= 0) {
    let end = inc + 1;
    while (end < lines.length && /^\s+\S/.test(lines[end])) end += 1;
    while (end < lines.length && lines[end].trim() === '') end += 1;
    lines.splice(inc, end - inc);
    dropCommentsAbove(lines, inc, 0);
  }
  // 2. Services: no crewflow-db network, no CA mount (with its comment), no empty volumes key left behind; the bundled
  //    switch pinned to 0 and the bundled superuser URL gone.
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line === `    networks: [default, ${DB_NETWORK}]`) lines.splice(i, 1);
    else if (line === `      - ${DB_CA_MOUNT}`) {
      lines.splice(i, 1);
      dropCommentsAbove(lines, i, 6);
    } else if (line === `      ${BUNDLED_DB_KEY}: \${${BUNDLED_DB_KEY}:-1}`) lines[i] = `      ${BUNDLED_DB_KEY}: ${PINNED_BUNDLED_DB}`;
    else if (line === PROD_ADMIN_URL_LINE) lines[i] = EXT_ADMIN_URL_LINE;
    else if (line.startsWith(`      ${BUNDLED_ADMIN_URL_KEY}:`)) lines.splice(i, 1);
  }
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i] === '    volumes:' && !/^ {6}\S/.test(lines[i + 1] ?? '')) lines.splice(i, 1);
  }
  // 3. Top level: the crewflow-db network entry (and an emptied networks: key), the two db volumes.
  const net = lines.indexOf('networks:');
  if (net >= 0) {
    const blockEnd = () => {
      let e = net + 1;
      while (e < lines.length && (lines[e].trim() === '' || /^\s/.test(lines[e]))) e += 1;
      return e;
    };
    let end = blockEnd();
    const at = lines.findIndex((l, i) => i > net && i < end && l === `  ${DB_NETWORK}:`);
    if (at >= 0) {
      let stop = at + 1;
      while (stop < end && lines[stop].trim() !== '' && indentOf(lines[stop]) > 2) stop += 1;
      lines.splice(at, stop - at);
      dropCommentsAbove(lines, at, 2);
      end = blockEnd();
    }
    if (lines.slice(net + 1, end).every((l) => l.trim() === '' || isComment(l))) {
      lines.splice(net, end - net);
      dropCommentsAbove(lines, net, 0);
    }
  }
  for (const vol of DB_VOLUMES) {
    const at = lines.indexOf(`  ${vol}:`);
    if (at >= 0) {
      lines.splice(at, 1);
      dropCommentsAbove(lines, at, 2);
    }
  }
  return lines.join('\n');
}

/** The lines that count: neither blank nor a full-line comment, trailing spaces trimmed. */
const contentLines = (text) => text.split(/\r?\n/).map((l) => l.replace(/\s+$/, '')).filter((l) => l !== '' && !isComment(l));

/** Text parity (no parser): the external file's content lines are production's, with exactly the removals above. */
function externalTextParityProblems(externalText, productionText, name = EXTERNAL_DB_FILE) {
  const want = contentLines(transformProductionText(productionText));
  const got = contentLines(externalText);
  const n = Math.max(want.length, got.length);
  for (let i = 0; i < n; i += 1) {
    if (want[i] !== got[i]) {
      return [`${name}: content line ${i + 1} is not docker-compose.production.yml's (minus the bundled db: no include, no db volumes, no crewflow-db network, CREWFLOW_BUNDLED_DB '0'); ${got.length} content lines, ${want.length} expected. Regenerate it from production.yml`];
    }
  }
  return [];
}

const stable = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));

/** Production's parsed document with the external file's removals applied (the parser-level reference). */
function transformProductionDoc(doc) {
  const out = JSON.parse(JSON.stringify(doc));
  delete out.include;
  if (out.networks) {
    delete out.networks[DB_NETWORK];
    if (Object.keys(out.networks).length === 0) delete out.networks;
  }
  if (out.volumes) for (const v of DB_VOLUMES) delete out.volumes[v];
  if (out.services) delete out.services.db;
  for (const svc of Object.values(out.services ?? {})) {
    if (Array.isArray(svc.networks)) {
      svc.networks = svc.networks.filter((n) => n !== DB_NETWORK);
      if (stable(svc.networks) === stable(['default'])) delete svc.networks;
    } else if (svc.networks && typeof svc.networks === 'object') {
      delete svc.networks[DB_NETWORK];
      if (stable(Object.keys(svc.networks)) === stable(['default'])) delete svc.networks;
    }
    if (Array.isArray(svc.volumes)) {
      svc.volumes = svc.volumes.filter((v) => v !== DB_CA_MOUNT && !(v && typeof v === 'object' && DB_VOLUMES.includes(v.source)));
      if (svc.volumes.length === 0) delete svc.volumes;
    }
    if (svc.environment && typeof svc.environment === 'object' && !Array.isArray(svc.environment)) {
      if (BUNDLED_DB_KEY in svc.environment) svc.environment[BUNDLED_DB_KEY] = '0';
      if (svc.environment.PG_DATABASE_URL === PROD_ADMIN_URL_LINE.replace(/^ *PG_DATABASE_URL: /, '')) svc.environment.PG_DATABASE_URL = EXT_ADMIN_URL_VALUE;
      delete svc.environment[BUNDLED_ADMIN_URL_KEY];
    }
  }
  return out;
}

/** Parser parity: the parsed external file equals production's parsed document with exactly the removals. */
function externalParseParityProblems(YAML, externalText, productionText, name = EXTERNAL_DB_FILE) {
  let ext;
  let prod;
  try { ext = parseCompose(YAML, externalText); prod = parseCompose(YAML, productionText); } catch (e) { return [`${name}: does not parse (${String(e.message).split('\n')[0]})`]; }
  const want = transformProductionDoc(prod);
  if (stable(ext) === stable(want)) return [];
  const keys = [...new Set([...Object.keys(ext ?? {}), ...Object.keys(want ?? {})])].filter((k) => stable(ext?.[k]) !== stable(want?.[k]));
  const services = keys.includes('services') ? [...new Set([...Object.keys(ext?.services ?? {}), ...Object.keys(want?.services ?? {})])].filter((s) => stable(ext?.services?.[s]) !== stable(want?.services?.[s])) : [];
  return [`${name}: the parsed file is not docker-compose.production.yml's minus the bundled db (differs in ${keys.join(', ')}${services.length ? `; services ${services.join(', ')}` : ''})`];
}

/**
 * The external file's own rules, on its raw text (no parser): standalone, nothing of the bundled db, the bundled switch
 * pinned to 0 on exactly db-setup, db-setup's admin URL required (H250), no db-harden, R6 kept. Each is a refusal the tests
 * prove.
 */
function externalTextProblems(text, name = EXTERNAL_DB_FILE) {
  const problems = [];
  const lines = text.split(/\r?\n/);
  const content = lines.filter((l) => l.trim() !== '' && !isComment(l));
  if (topLevelIncludeLines(text).length) problems.push(`${name}: has an include: (standalone: OpenShip ignores include:, 3.3)`);
  if (content.some((l) => /^ {2}db:\s*$/.test(l))) problems.push(`${name}: has a db service (no bundled database here, 3.3)`);
  for (const res of [DB_NETWORK, ...DB_VOLUMES]) {
    if (content.some((l) => new RegExp(`(^|[\\s\\[,])${res}(:|[\\s\\],]|$)`).test(l))) problems.push(`${name}: names ${res} (3.4: no bundled-db volume or network, no mount of them)`);
  }
  if (content.some((l) => l.includes('PG_DATABASE_PASSWORD'))) problems.push(`${name}: interpolates PG_DATABASE_PASSWORD (the bundled db's superuser password; there is no bundled db here)`);
  if (content.some((l) => l.includes(BUNDLED_ADMIN_URL_KEY) && /^\s+[A-Z_]+:/.test(l))) problems.push(`${name}: sets ${BUNDLED_ADMIN_URL_KEY} (the bundled db's superuser URL; there is no bundled db here)`);
  // H250: db-setup's admin URL is required (no bundled-superuser default), exactly once; db-harden is retired.
  if (content.filter((l) => l === EXT_ADMIN_URL_LINE).length !== 1) problems.push(`${name}: db-setup must commit its admin URL exactly once as${EXT_ADMIN_URL_LINE.replace(/^ */, ' ')} (H250: required, no bundled default)`);
  if (content.some((l) => /^ {2}db-harden:\s*$/.test(l))) problems.push(`${name}: has a db-harden service (H250: merged into the one db-setup job)`);
  // CREWFLOW_BUNDLED_DB: exactly '0', exactly once on each admin service, nowhere else.
  const services = [];
  let current = null;
  let inServices = false;
  for (const l of lines) {
    if (/^\S/.test(l) && !isComment(l)) { inServices = /^services:\s*$/.test(l); current = null; continue; }
    if (inServices && /^ {2}[a-z][\w-]*:\s*$/.test(l)) { current = l.trim().slice(0, -1); continue; }
    const m = /^\s+-?\s*CREWFLOW_BUNDLED_DB\s*[:=]\s*(.*?)\s*$/.exec(l);
    if (m && !isComment(l)) services.push([current, m[1]]);
  }
  for (const svc of ADMIN_SERVICES) {
    const mine = services.filter(([s]) => s === svc);
    if (mine.length !== 1 || mine[0][1] !== PINNED_BUNDLED_DB) problems.push(`${name}: ${svc} must set ${BUNDLED_DB_KEY}: ${PINNED_BUNDLED_DB} exactly once (no bundled db; "1" or unset is refused, 3.2 / 3.3)`);
  }
  const elsewhere = services.filter(([s]) => !ADMIN_SERVICES.includes(s));
  if (elsewhere.length) problems.push(`${name}: sets ${BUNDLED_DB_KEY} outside db-setup (${[...new Set(elsewhere.map(([s]) => s ?? 'top level'))].join(', ')})`);
  if (!lines.includes(R6_LINE)) problems.push(`${name}: the shared optional list does not keep NOTIFICATION_UNREAD_CACHE_ENABLED on by default with an emergency off (owner 1 Jan 2027, replacing R6: "${R6_LINE.trim()}")`);
  return problems;
}

/** The external file's rendered model (docker compose config): exactly its four services, no bundled-db resource. */
function externalModelProblems(model, name = EXTERNAL_DB_FILE) {
  const problems = [];
  const services = model?.services ?? {};
  const names = Object.keys(services).sort();
  if (stable(names) !== stable([...EXTERNAL_SERVICES])) problems.push(`${name}: renders services [${names.join(', ')}] (exactly ${EXTERNAL_SERVICES.join(', ')})`);
  const nets = Object.keys(model?.networks ?? {}).filter((n) => n !== 'default');
  if (nets.length) problems.push(`${name}: renders networks ${nets.join(', ')} (only the default network)`);
  // The H250 hand-over volume (crewflow-db-target) is not a bundled-db resource: only the data and CA volumes are.
  const vols = Object.keys(model?.volumes ?? {}).filter((v) => DB_VOLUMES.includes(v) || /(^|_)crewflow-db-(data|ca)$/.test(String(model.volumes[v]?.name ?? '')));
  if (vols.length) problems.push(`${name}: renders the bundled-db volumes ${vols.join(', ')}`);
  for (const [svc, def] of Object.entries(services)) {
    if (Object.keys(def?.networks ?? {}).some((n) => n !== 'default')) problems.push(`${name}: ${svc} is on a network other than default`);
    if ((def?.volumes ?? []).some((v) => v && typeof v === 'object' && (DB_VOLUMES.includes(v.source) || String(v.target ?? '').startsWith('/run/crewflow/db-ca')))) problems.push(`${name}: ${svc} mounts a bundled-db volume`);
    const env = def?.environment ?? {};
    if (ADMIN_SERVICES.includes(svc) && String(env[BUNDLED_DB_KEY]) !== '0') problems.push(`${name}: ${svc} renders ${BUNDLED_DB_KEY} other than 0`);
    if (BUNDLED_ADMIN_URL_KEY in env) problems.push(`${name}: ${svc} has ${BUNDLED_ADMIN_URL_KEY}`);
    if (/^rab-(api|worker)$/.test(svc) && String(env.NOTIFICATION_UNREAD_CACHE_ENABLED) !== 'true') problems.push(`${name}: ${svc} renders NOTIFICATION_UNREAD_CACHE_ENABLED other than true by default (owner 1 Jan 2027, replacing R6)`);
  }
  return problems;
}

/** Reads both committed files and runs the text checks (owner-login gate; no parser). */
function committedExternalTextProblems(readFile = (f) => fs.readFileSync(f, 'utf8')) {
  let ext;
  let prod;
  try { ext = readFile(EXTERNAL_DB_PATH); } catch { return [`${EXTERNAL_DB_FILE}: missing (owner decision 3.3: the standalone OpenShip file for your own database)`]; }
  try { prod = readFile(PRODUCTION_PATH); } catch { return ['docker-compose.production.yml: missing']; }
  return [...externalTextProblems(ext), ...externalTextParityProblems(ext, prod)];
}

module.exports = {
  EXTERNAL_DB_FILE,
  EXTERNAL_DB_PATH,
  PRODUCTION_PATH,
  EXTERNAL_SERVICES,
  ADMIN_SERVICES,
  PINNED_BUNDLED_DB,
  PROD_ADMIN_URL_LINE,
  EXT_ADMIN_URL_LINE,
  EXT_ADMIN_URL_VALUE,
  R6_LINE,
  transformProductionText,
  transformProductionDoc,
  contentLines,
  externalTextParityProblems,
  externalParseParityProblems,
  externalTextProblems,
  externalModelProblems,
  committedExternalTextProblems,
};
