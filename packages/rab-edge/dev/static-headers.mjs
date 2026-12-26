// The `_headers` rules of Cloudflare static assets, re-implemented for the local stand-in (dev/serve-local.mjs) and the
// unit tests (test/static-cache-headers.test.mjs). Production never runs this file (nothing in src/ imports it): Cloudflare applies
// packages/rab-front/public/_headers itself. Semantics follow Cloudflare's documented behaviour and its asset worker
// (workers-sdk, packages/workers-shared/asset-worker/src/utils/headers.ts and rules-engine.ts):
//   - a rule is a path line (`/x`, `/x/*`, `/x/:name`) followed by indented `Name: value` or `! Name` lines;
//   - it matches the REQUEST path (so an SPA route served as index.html matches its own rule), query string ignored;
//   - every matching rule applies, in file order: first its `! Name` removals, then its values; the first value for a
//     name replaces Cloudflare's default, a later one for the same name is appended (joined with a comma).

/** Parses a `_headers` file into `[{ path, set: [[name, value]], unset: [name] }]`, in file order. */
export function parseHeadersFile(text) {
  const rules = [];
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (line.startsWith('/') || line.startsWith('https://')) {
      current = { path: line, set: [], unset: [] };
      rules.push(current);
      continue;
    }
    if (!current) throw new Error(`_headers: a header line before any path: ${line}`);
    if (line.startsWith('!')) {
      current.unset.push(line.slice(1).trim().toLowerCase());
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) throw new Error(`_headers: not a "Name: value" line: ${line}`);
    current.set.push([line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()]);
  }
  return rules;
}

function ruleRegExp(path) {
  // Cloudflare: one `*` splat (greedy, any characters), `:name` placeholders (one path segment), the rest literal.
  const pattern = path
    .split(/(\*|:[A-Za-z]\w*)/)
    .map((part) => {
      if (part === '*') return '.*';
      if (/^:[A-Za-z]\w*$/.test(part)) return '[^/]+';
      return part.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  return new RegExp(`^${pattern}$`);
}

/** The rules whose path matches `pathname`, in file order. */
export function matchingRules(rules, pathname) {
  return rules.filter((rule) => !rule.path.startsWith('https://') && ruleRegExp(rule.path).test(pathname));
}

/** Applies the matching rules to `headers` (a Headers object holding the platform defaults) for `pathname`. */
export function applyHeaderRules(rules, pathname, headers) {
  const setByRules = new Set();
  for (const rule of matchingRules(rules, pathname)) {
    for (const name of rule.unset) headers.delete(name);
    for (const [name, value] of rule.set) {
      if (setByRules.has(name)) headers.append(name, value);
      else {
        headers.set(name, value);
        setByRules.add(name);
      }
    }
  }
  return headers;
}

/** Cloudflare's default for a static asset served without an Authorization header. */
export const CLOUDFLARE_DEFAULT_CACHE_CONTROL = 'public, max-age=0, must-revalidate';
