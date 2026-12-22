'use strict';
/**
 * Compose `include:` allow-list (owner decisions 2026-12-19, compose split 3.1). Compose `include:` can pull a file from
 * anywhere (another directory, an absolute path, a git repository, an OCI artifact), and an included file is invisible to
 * every check that reads a compose file's raw text. So the rule is narrow:
 *   - `include:` may name ONLY the local docker-compose.bundled-db.yml (the bundled PostgreSQL `db` and its data volume),
 *     in exactly the committed short form:
 *         include:
 *           - docker-compose.bundled-db.yml
 *     no long form (path / project_directory / env_file), no second entry, no other file, no `../`, no absolute path, no
 *     remote source;
 *   - ONLY from docker-compose.image.yml and docker-compose.production.yml (both MUST carry it: their `db` lives there);
 *   - every other compose file of the repository has no `include:` at all (docker-compose.external-db.yml in particular:
 *     standalone, because OpenShip parses compose files itself and ignores `include:`);
 *   - the included file itself includes nothing and holds only `x-logging`, `services.db` and `volumes.crewflow-db-data`;
 *   - every raw-text check a gate runs on the including files also runs on the included file (INCLUDED_TEXT_FILES).
 * The text checks here need no YAML parser (the owner-login CI job has none); includeParseProblems / bundledDbParseProblems
 * take the `yaml` parser from the caller (compose-credential-isolation.cjs, which requires it) and catch what text cannot
 * see (a quoted or complex key, an alias, a flow mapping).
 *
 * Compose resolves an include path against the PROJECT DIRECTORY, not the including file's directory. A gate that renders
 * with --project-directory <throw-away dir> therefore stages an identical copy of the committed included file there
 * (stageIncludedFiles), so the render is of exactly what is committed, and a missing copy fails the render (never a skip).
 */
const fs = require('node:fs');
const path = require('node:path');

const DOCKER_DIR = path.resolve(__dirname, '..');
/** The ONE file `include:` may name (relative to packages/rab-docker, the project directory). */
const BUNDLED_DB_FILE = 'docker-compose.bundled-db.yml';
const BUNDLED_DB_PATH = path.join(DOCKER_DIR, BUNDLED_DB_FILE);
/** The ONLY files that may include it (relative to packages/rab-docker); both must. */
const INCLUDING_FILES = Object.freeze(['docker-compose.image.yml', 'docker-compose.production.yml']);
/** The committed include block, line for line (the only accepted form). */
const INCLUDE_BLOCK = Object.freeze(['include:', `  - ${BUNDLED_DB_FILE}`]);
/** What the included file may define. */
const BUNDLED_TOP_LEVEL_KEYS = Object.freeze(['x-logging', 'services', 'volumes']);
const BUNDLED_SERVICES = Object.freeze(['db']);
const BUNDLED_VOLUMES = Object.freeze(['crewflow-db-data']);

const rel = (file) => path.relative(DOCKER_DIR, file).split(path.sep).join('/');

/**
 * Every top-level `include` key line of a compose text (column 0; plain, quoted or `? include` explicit key). Returns the
 * line indexes. Comments and indented lines are not top-level keys.
 */
function topLevelIncludeLines(text) {
  const out = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (/^(\?\s*)?["']?include["']?\s*(:|$)/.test(line)) out.push(i);
  });
  return out;
}

/**
 * Text-only check of one compose file's `include:` (no YAML parser). `file` is an absolute path; `text` its content.
 * Returns problem strings (file names and rule names only).
 */
function includeTextProblems(file, text) {
  const name = rel(file);
  const lines = text.split(/\r?\n/);
  const at = topLevelIncludeLines(text);
  const allowedHere = INCLUDING_FILES.includes(name);
  const problems = [];
  // A flow-style top-level document ({...}) could hide a key from a line check; the committed files are block style.
  const firstContent = lines.find((l) => l.trim() !== '' && !/^\s*#/.test(l) && !/^---\s*$/.test(l));
  if (firstContent !== undefined && /^\s*[{[]/.test(firstContent)) problems.push(`${name}: is a flow-style YAML document (a compose file must be block style, so its keys can be checked)`);
  if (!allowedHere) {
    if (at.length) problems.push(`${name}: has an include: (owner decision 3.1: only ${INCLUDING_FILES.join(' and ')} may include, and only ${BUNDLED_DB_FILE})`);
    return problems;
  }
  if (at.length === 0) {
    problems.push(`${name}: does not include ${BUNDLED_DB_FILE} (its bundled db lives there; exactly "${INCLUDE_BLOCK.join('\\n')}")`);
    return problems;
  }
  if (at.length > 1) problems.push(`${name}: has ${at.length} include: keys (exactly one)`);
  const start = at[0];
  // The block: from the key to the next column-0 line, comments and blank lines left out.
  const block = [lines[start]];
  for (let i = start + 1; i < lines.length && !/^\S/.test(lines[i]); i += 1) {
    if (lines[i].trim() === '' || /^\s*#/.test(lines[i])) continue;
    block.push(lines[i]);
  }
  if (JSON.stringify(block) !== JSON.stringify(INCLUDE_BLOCK)) {
    problems.push(`${name}: include: is not exactly "${INCLUDE_BLOCK.join('\\n')}" (owner decision 3.1: the local ${BUNDLED_DB_FILE} only, short form, nothing else)`);
  }
  return problems;
}

/** Text-only check of the included file: it includes nothing (a nested include would escape the allow-list). */
function bundledDbTextProblems(text, name = BUNDLED_DB_FILE) {
  const problems = [];
  if (topLevelIncludeLines(text).length) problems.push(`${name}: has an include: (the included file includes nothing)`);
  const topKeys = text.split(/\r?\n/).filter((l) => /^[^\s#-]/.test(l)).map((l) => l.replace(/:.*$/, '').replace(/^["']|["']$/g, ''));
  const extra = topKeys.filter((k) => !BUNDLED_TOP_LEVEL_KEYS.includes(k));
  if (extra.length) problems.push(`${name}: top-level ${extra.join(', ')} (only ${BUNDLED_TOP_LEVEL_KEYS.join(', ')})`);
  return problems;
}

/**
 * The repository-wide text rule: every compose file (`files`: absolute paths, e.g. compose-owner-login's composeFilesInRepo())
 * and the committed included file. `readFile` is a seam for tests.
 */
function repoIncludeTextProblems(files, readFile = (f) => fs.readFileSync(f, 'utf8')) {
  const problems = [];
  const seen = new Set(files.map((f) => rel(f)));
  for (const name of [...INCLUDING_FILES, BUNDLED_DB_FILE]) if (!seen.has(name)) problems.push(`${name}: missing (the bundled db is split into ${BUNDLED_DB_FILE}, included by ${INCLUDING_FILES.join(' and ')})`);
  for (const file of files) {
    let text;
    try { text = readFile(file); } catch { problems.push(`${rel(file)}: cannot be read, so its include: cannot be checked`); continue; }
    if (rel(file) === BUNDLED_DB_FILE) problems.push(...bundledDbTextProblems(text));
    else problems.push(...includeTextProblems(file, text));
  }
  return problems;
}

/** Parses a compose text: compose's own tags (!reset, !override) are kept as plain values, never warned about. */
function parseCompose(YAML, text) {
  const tags = ['!reset', '!override'].flatMap((tag) => [
    { tag, resolve: (v) => v },
    { tag, collection: 'map', resolve: (v) => v },
    { tag, collection: 'seq', resolve: (v) => v },
  ]);
  return YAML.parse(text, { merge: true, customTags: tags, logLevel: 'error' });
}

/**
 * Parser-level check of one compose file's `include:` (the text check cannot see a quoted / complex key, an alias or a flow
 * mapping). `YAML` is the `yaml` package.
 */
function includeParseProblems(YAML, file, text) {
  const name = rel(file);
  let doc;
  try { doc = parseCompose(YAML, text); } catch (e) { return [`${name}: does not parse as YAML, so its include: cannot be checked (${String(e.message).split('\n')[0]})`]; }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return [`${name}: is not a YAML mapping`];
  const has = Object.prototype.hasOwnProperty.call(doc, 'include');
  if (name === BUNDLED_DB_FILE) return has ? [`${name}: has an include: (the included file includes nothing)`] : [];
  if (!INCLUDING_FILES.includes(name)) return has ? [`${name}: has an include: (owner decision 3.1: only ${INCLUDING_FILES.join(' and ')} may include)`] : [];
  if (!has) return [`${name}: does not include ${BUNDLED_DB_FILE}`];
  const inc = doc.include;
  if (!Array.isArray(inc) || inc.length !== 1 || inc[0] !== BUNDLED_DB_FILE) {
    return [`${name}: include: is not exactly [${BUNDLED_DB_FILE}] (the local file, short form, one entry)`];
  }
  return [];
}

/** Parser-level shape of the included file: x-logging, services.db and volumes.crewflow-db-data, nothing else. */
function bundledDbParseProblems(YAML, text, name = BUNDLED_DB_FILE) {
  let doc;
  try { doc = parseCompose(YAML, text); } catch (e) { return [`${name}: does not parse as YAML (${String(e.message).split('\n')[0]})`]; }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return [`${name}: is not a YAML mapping`];
  const problems = [];
  const extra = Object.keys(doc).filter((k) => !BUNDLED_TOP_LEVEL_KEYS.includes(k));
  if (extra.length) problems.push(`${name}: top-level ${extra.join(', ')} (only ${BUNDLED_TOP_LEVEL_KEYS.join(', ')})`);
  const services = Object.keys(doc.services ?? {}).sort();
  if (JSON.stringify(services) !== JSON.stringify([...BUNDLED_SERVICES])) problems.push(`${name}: services are [${services.join(', ')}] (only ${BUNDLED_SERVICES.join(', ')})`);
  const volumes = Object.keys(doc.volumes ?? {}).sort();
  if (JSON.stringify(volumes) !== JSON.stringify([...BUNDLED_VOLUMES])) problems.push(`${name}: volumes are [${volumes.join(', ')}] (only ${BUNDLED_VOLUMES.join(', ')})`);
  return problems;
}

/**
 * Copies the committed included file into a throw-away project directory, so `docker compose --project-directory <dir>`
 * renders exactly what is committed. Returns the copy's path.
 */
function stageIncludedFiles(projectDirectory, source = BUNDLED_DB_PATH) {
  const target = path.join(projectDirectory, BUNDLED_DB_FILE);
  fs.copyFileSync(source, target);
  return target;
}

/**
 * Every compose file (`*compose*.yml|yaml`) below packages/ (node_modules, dist and dot directories skipped): the same walk
 * as compose-owner-login.cjs composeFilesInRepo, for the gates that do not load that module.
 */
function composeFilesInPackages(root = path.resolve(DOCKER_DIR, '..')) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/compose.*\.ya?ml$/i.test(entry.name)) out.push(full);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out.sort();
}

/** The included file and the files that include it: every raw-text check of an including file runs on these. */
const INCLUDED_TEXT_FILES = Object.freeze([BUNDLED_DB_PATH]);

module.exports = {
  DOCKER_DIR,
  BUNDLED_DB_FILE,
  BUNDLED_DB_PATH,
  INCLUDING_FILES,
  INCLUDE_BLOCK,
  BUNDLED_TOP_LEVEL_KEYS,
  BUNDLED_SERVICES,
  BUNDLED_VOLUMES,
  INCLUDED_TEXT_FILES,
  topLevelIncludeLines,
  includeTextProblems,
  bundledDbTextProblems,
  repoIncludeTextProblems,
  parseCompose,
  includeParseProblems,
  bundledDbParseProblems,
  stageIncludedFiles,
  composeFilesInPackages,
};
