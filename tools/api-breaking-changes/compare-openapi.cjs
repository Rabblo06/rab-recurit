#!/usr/bin/env node
'use strict';
// node tools/api-breaking-changes/compare-openapi.cjs --base <base.json> --head <head.json> [--json <out.json>]
//                                                      [--summary <out.md>] [--accept-breaking]
//
// Compares two OpenAPI 3.0 documents (extract-openapi.cjs output: base = the pull request's base, head = the pull request)
// and lists what would break an API client that was built against the base, the Android and iPhone apps first.
// Exit 0: nothing breaking (or --accept-breaking, the PR title carries [breaking-change]). Exit 1: breaking changes.
// Exit 2: a document cannot be read. Node built-ins only.
//
// Levels. BREAKING fails the check, WARNING and INFO are only listed.
//   Endpoints   removed (a rename is a removal plus an addition)                                   BREAKING
//               a mobile app loses access (@MobileApplication target gone, @ManagerApplication added) BREAKING
//               authentication added to a public endpoint                                           BREAKING
//               success status changed (e.g. 201 -> 200)                                             WARNING
//               added                                                                                INFO
//   Requests    field or query parameter removed: the ValidationPipe runs with forbidNonWhitelisted, BREAKING
//               so a client that still sends it gets a 400
//               new required field / parameter, or optional -> required                             BREAKING
//               type or format changed, enum value removed, null no longer accepted                  BREAKING
//               new optional field, enum value added                                                 INFO
//   Responses   field removed, type or format changed, required -> optional, may now be null,       BREAKING
//               body gone
//               enum value added (a client that switches on the value must handle it)               WARNING
//               field added                                                                          INFO
// An unconstrained schema `{}` on either side (the extractor could not type it) is never reported.

const fs = require('node:fs');

const APP_LABELS = { staff_app: 'Staff app', venue_manager_app: 'Venue manager app' };
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

function parseArgs(argv) {
  const args = { acceptBreaking: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--accept-breaking') args.acceptBreaking = true;
    else if (['--base', '--head', '--json', '--summary'].includes(k) && argv[i + 1] !== undefined) args[k.slice(2)] = argv[++i];
    else throw new Error(`unknown argument ${k}`);
  }
  if (!args.base || !args.head) throw new Error('usage: --base <base.json> --head <head.json> [--json f] [--summary f] [--accept-breaking]');
  return args;
}

const readDoc = (file) => {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!doc || typeof doc !== 'object' || !/^3\./.test(String(doc.openapi)) || typeof doc.paths !== 'object') throw new Error(`${file} is not an OpenAPI 3 document`);
  return doc;
};

// `/shifts/{id}` and `/shifts/{shiftId}` are the same route to a client.
const routeKey = (method, p) => `${method.toUpperCase()} ${p.replace(/\{[^}]+\}/g, '{}')}`;

function operations(doc) {
  const out = new Map();
  for (const [p, item] of Object.entries(doc.paths || {})) {
    for (const m of METHODS) if (item && item[m]) out.set(routeKey(m, p), { method: m, path: p, op: item[m], label: `${m.toUpperCase()} ${p}` });
  }
  return out;
}

function appsOf(op) {
  const mobile = (op['x-mobile-application'] || []).map((t) => APP_LABELS[t] || t);
  if (mobile.length) return mobile;
  if (!op.security || !op.security.length) return ['public'];
  return ['web'];
}

const isEmpty = (s) => !s || (typeof s === 'object' && Object.keys(s).filter((k) => k !== 'description' && k !== 'nullable').length === 0);

function resolver(doc) {
  return (s) => {
    let cur = s;
    const seenRefs = [];
    while (cur && cur.$ref) {
      if (seenRefs.includes(cur.$ref)) return { schema: {}, ref: cur.$ref };
      seenRefs.push(cur.$ref);
      const m = /^#\/components\/schemas\/(.+)$/.exec(cur.$ref);
      cur = m ? doc.components?.schemas?.[m[1]] : undefined;
    }
    // { allOf: [x], nullable } is how a nullable $ref is written.
    if (cur && Array.isArray(cur.allOf) && cur.allOf.length === 1 && Object.keys(cur).every((k) => k === 'allOf' || k === 'nullable')) {
      const inner = resolver(doc)(cur.allOf[0]);
      return { schema: { ...inner.schema, nullable: cur.nullable || inner.schema.nullable }, ref: seenRefs.join('>') + '>' + inner.ref };
    }
    return { schema: cur || {}, ref: seenRefs.join('>') };
  };
}

const typeLabel = (s) => (s.type ? `${s.type}${s.format ? ` (${s.format})` : ''}` : s.oneOf ? 'one of several types' : 'object');

function compareSchemas(ctx, base, head, where, direction) {
  const rb = ctx.resolveBase(base);
  const rh = ctx.resolveHead(head);
  if (!rb.ref && !rh.ref) return compareResolved(ctx, rb.schema, rh.schema, where, direction);
  // A pair of components is compared once per operation: that stops recursion (an entity that refers back to itself) and
  // the fan-out of a large entity graph; a change inside it is reported at the first place it is reached.
  const pair = `${direction}|${rb.ref}|${rh.ref}`;
  if (ctx.done.has(pair)) return undefined;
  ctx.done.add(pair);
  return compareResolved(ctx, rb.schema, rh.schema, where, direction);
}

// A union (oneOf): variants are paired by their component ($ref) or, for inline variants, by their type; each pair is
// compared like any schema. A variant the head no longer has, or a new one, is listed. Two inline variants of one type
// cannot be paired reliably: then only "the union changed" is listed, for a person to check.
function compareUnions(ctx, b, h, where, direction) {
  const variants = (s) => (s.oneOf ? s.oneOf : [{ ...s, nullable: undefined }]);
  const keyOf = (v) => v.$ref || (v.allOf && v.allOf.length === 1 && v.allOf[0].$ref) || v.type || (v.properties ? 'object' : 'any');
  const group = (list) => {
    const m = new Map();
    for (const v of list) m.set(keyOf(v), [...(m.get(keyOf(v)) || []), v]);
    return m;
  };
  const bg = group(variants(b));
  const hg = group(variants(h));
  if ([...bg.values(), ...hg.values()].some((l) => l.length > 1)) {
    const strip = (s) => JSON.stringify({ ...s, nullable: undefined });
    if (strip(b) !== strip(h)) ctx.add('warning', `${direction}-union-changed`, `${where}: one of its possible shapes changed; check by hand`);
    return;
  }
  const label = (k) => (k.startsWith('#/components/schemas/') ? k.slice('#/components/schemas/'.length) : k);
  for (const [k, [bv]] of bg) {
    const hv = hg.get(k);
    if (hv) compareSchemas(ctx, bv, hv[0], `${where}<${label(k)}>`, direction);
    else if (direction === 'request') ctx.add('breaking', 'request-variant-removed', `${where}: no longer accepts a ${label(k)}`);
    else ctx.add('info', 'response-variant-removed', `${where}: is never a ${label(k)} any more`);
  }
  for (const k of hg.keys()) {
    if (bg.has(k)) continue;
    if (direction === 'request') ctx.add('info', 'request-variant-added', `${where}: also accepts a ${label(k)}`);
    else ctx.add('warning', 'response-variant-added', `${where}: can now also be a ${label(k)}`);
  }
}

function compareResolved(ctx, b, h, where, direction) {
  if (isEmpty(b) || isEmpty(h)) return;
  const req = direction === 'request';
  // nullability
  if (req && b.nullable && !h.nullable) ctx.add('breaking', 'request-null-no-longer-accepted', `${where}: null is no longer accepted`);
  if (!req && !b.nullable && h.nullable) ctx.add('breaking', 'response-may-be-null', `${where}: may now be null`);
  if (b.oneOf || h.oneOf) return compareUnions(ctx, b, h, where, direction);
  const bt = b.type || (b.properties ? 'object' : undefined);
  const ht = h.type || (h.properties ? 'object' : undefined);
  if (bt !== ht) {
    const widening = req ? bt === 'integer' && ht === 'number' : bt === 'number' && ht === 'integer';
    if (!widening) ctx.add('breaking', `${direction}-type-changed`, `${where}: type changed from ${typeLabel(b)} to ${typeLabel(h)}`);
    return;
  }
  if ((b.format || '') !== (h.format || '') && !(req && !h.format)) {
    ctx.add('breaking', `${direction}-format-changed`, `${where}: format changed from ${b.format || 'none'} to ${h.format || 'none'}`);
  }
  if (b.enum || h.enum) {
    const be = new Set((b.enum || []).map(String));
    const he = new Set((h.enum || []).map(String));
    const removed = b.enum ? [...be].filter((v) => !h.enum || !he.has(v)) : [];
    const added = h.enum ? [...he].filter((v) => !b.enum || !be.has(v)) : [];
    if (req) {
      if (removed.length && h.enum) ctx.add('breaking', 'request-enum-value-removed', `${where}: no longer accepts ${removed.map((v) => `"${v}"`).join(', ')}`);
      if (!b.enum && h.enum) ctx.add('breaking', 'request-enum-narrowed', `${where}: now accepts only ${[...he].map((v) => `"${v}"`).join(', ')}`);
      if (added.length && b.enum) ctx.add('info', 'request-enum-value-added', `${where}: also accepts ${added.map((v) => `"${v}"`).join(', ')}`);
    } else {
      if (added.length && b.enum) ctx.add('warning', 'response-enum-value-added', `${where}: can now be ${added.map((v) => `"${v}"`).join(', ')}`);
      if (b.enum && !h.enum) ctx.add('warning', 'response-enum-widened', `${where}: is no longer limited to ${[...be].map((v) => `"${v}"`).join(', ')}`);
      if (removed.length && h.enum) ctx.add('info', 'response-enum-value-removed', `${where}: is never ${removed.map((v) => `"${v}"`).join(', ')} any more`);
    }
  }
  if (bt === 'array') {
    compareSchemas(ctx, b.items || {}, h.items || {}, `${where}[]`, direction);
    return;
  }
  if (bt === 'object') {
    const bp = b.properties || {};
    const hp = h.properties || {};
    const bReq = new Set(b.required || []);
    const hReq = new Set(h.required || []);
    for (const name of Object.keys(bp).sort()) {
      const at = `${where}.${name}`;
      if (!(name in hp)) {
        if (req) {
          if (h.additionalProperties === false) ctx.add('breaking', 'request-field-removed', `${at}: removed; a client that still sends it gets a 400 (forbidNonWhitelisted)`);
          else ctx.add('warning', 'request-field-removed', `${at}: removed`);
        } else ctx.add('breaking', 'response-field-removed', `${at}: removed`);
        continue;
      }
      if (req && !bReq.has(name) && hReq.has(name)) ctx.add('breaking', 'request-field-now-required', `${at}: optional -> required`);
      if (!req && bReq.has(name) && !hReq.has(name)) ctx.add('breaking', 'response-field-now-optional', `${at}: may now be missing`);
      compareSchemas(ctx, bp[name], hp[name], at, direction);
    }
    for (const name of Object.keys(hp).sort()) {
      if (name in bp) continue;
      const at = `${where}.${name}`;
      if (req && hReq.has(name)) ctx.add('breaking', 'request-field-added-required', `${at}: new required field`);
      else ctx.add('info', `${direction}-field-added`, `${at}: added${req ? ' (optional)' : ''}`);
    }
    if (typeof b.additionalProperties === 'object' && typeof h.additionalProperties === 'object') {
      compareSchemas(ctx, b.additionalProperties, h.additionalProperties, `${where}{*}`, direction);
    }
  }
}

const jsonContent = (content) => {
  if (!content) return undefined;
  const key = Object.keys(content).find((k) => /json/.test(k)) || Object.keys(content)[0];
  return key ? { type: key, schema: content[key].schema || {} } : undefined;
};

function compareOperation(ctx, b, h) {
  const bo = b.op;
  const ho = h.op;
  // who can call it
  const bApps = new Set(bo['x-mobile-application'] || []);
  const hApps = new Set(ho['x-mobile-application'] || []);
  for (const a of bApps) if (!hApps.has(a)) ctx.add('breaking', 'mobile-access-removed', `the ${APP_LABELS[a] || a} can no longer call it (403 APPLICATION_ROUTE_DENIED)`);
  if (bApps.size && !bo['x-manager-application'] && ho['x-manager-application']) ctx.add('breaking', 'manager-only-added', 'now @ManagerApplication: mobile tokens get 403');
  for (const a of hApps) if (!bApps.has(a)) ctx.add('info', 'mobile-access-added', `the ${APP_LABELS[a] || a} can now call it`);
  if ((!bo.security || !bo.security.length) && ho.security && ho.security.length) ctx.add('breaking', 'authentication-added', 'now requires a signed-in caller (401 without a token)');
  if (b.path !== h.path) ctx.add('info', 'path-parameter-renamed', `path parameters renamed: ${b.path} -> ${h.path}`);

  // parameters
  const params = (op) => new Map((op.parameters || []).filter((p) => p.in !== 'path').map((p) => [`${p.in}:${p.name}`, p]));
  const bp = params(bo);
  const hp = params(ho);
  for (const [k, p] of bp) {
    const q = hp.get(k);
    const where = `${p.in} parameter ${p.name}`;
    if (!q) {
      if (p.in === 'query') ctx.add('breaking', 'request-parameter-removed', `${where}: removed; a client that still sends it gets a 400 (forbidNonWhitelisted)`);
      else ctx.add('warning', 'request-parameter-removed', `${where}: removed`);
      continue;
    }
    if (!p.required && q.required) ctx.add('breaking', 'request-parameter-now-required', `${where}: optional -> required`);
    compareSchemas(ctx, p.schema || {}, q.schema || {}, where, 'request');
  }
  for (const [k, q] of hp) if (!bp.has(k)) ctx.add(q.required ? 'breaking' : 'info', q.required ? 'request-parameter-added-required' : 'request-parameter-added', `${q.in} parameter ${q.name}: ${q.required ? 'new required parameter' : 'added (optional)'}`);
  const pathParams = (op, p) => {
    const names = [...p.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
    const byName = new Map((op.parameters || []).filter((x) => x.in === 'path').map((x) => [x.name, x]));
    return names.map((n) => byName.get(n));
  };
  const bpp = pathParams(bo, b.path);
  const hpp = pathParams(ho, h.path);
  bpp.forEach((p, i) => {
    if (p && hpp[i]) compareSchemas(ctx, p.schema || {}, hpp[i].schema || {}, `path parameter ${hpp[i].name}`, 'request');
  });

  // request body
  const bb = jsonContent(bo.requestBody?.content);
  const hb = jsonContent(ho.requestBody?.content);
  if (bb && hb) {
    if (bb.type !== hb.type) ctx.add('breaking', 'request-content-type-changed', `request body: ${bb.type} -> ${hb.type}`);
    compareSchemas(ctx, bb.schema, hb.schema, 'body', 'request');
  } else if (bb && !hb) {
    const props = Object.keys(ctx.resolveBase(bb.schema).schema.properties || {});
    if (props.length) ctx.add('breaking', 'request-body-removed', `request body removed; a client that still sends ${props.join(', ')} gets a 400`);
  } else if (!bb && hb) {
    const r = ctx.resolveHead(hb.schema).schema;
    const required = r.required || [];
    if (required.length) ctx.add('breaking', 'request-field-added-required', `new request body with required ${required.map((x) => `body.${x}`).join(', ')}`);
    else ctx.add('info', 'request-body-added', 'accepts a request body now (nothing required)');
  }

  // success response
  const success = (op) => Object.keys(op.responses || {}).filter((s) => /^2/.test(s)).sort();
  const bs = success(bo);
  const hs = success(ho);
  if (bs.join() !== hs.join()) ctx.add('warning', 'success-status-changed', `success status ${bs.join('/') || 'none'} -> ${hs.join('/') || 'none'}`);
  const br = jsonContent(bo.responses?.[bs[0]]?.content);
  const hr = jsonContent(ho.responses?.[hs[0]]?.content);
  if (br && !hr) {
    if (!isEmpty(ctx.resolveBase(br.schema).schema)) ctx.add('breaking', 'response-body-removed', 'the response has no body any more');
  } else if (br && hr) {
    if (hr.type === '*/*' && br.type !== '*/*') {
      // @Res() without passthrough: the handler writes the body itself, so its shape can no longer be read.
      ctx.add('warning', 'response-no-longer-checked', 'the handler now writes its own response (@Res()); check the body by hand');
      return;
    }
    if (br.type !== hr.type && br.type !== '*/*') ctx.add('breaking', 'response-content-type-changed', `response: ${br.type} -> ${hr.type}`);
    compareSchemas(ctx, br.schema, hr.schema, 'response', 'response');
  }
}

function compare(baseDoc, headDoc) {
  const findings = [];
  const baseOps = operations(baseDoc);
  const headOps = operations(headDoc);
  const ctx = { resolveBase: resolver(baseDoc), resolveHead: resolver(headDoc), done: new Set() };
  for (const [key, b] of baseOps) {
    const apps = appsOf(b.op);
    ctx.add = (level, code, message) => findings.push({ level, code, operation: b.label, apps, message });
    ctx.done = new Set();
    const h = headOps.get(key);
    if (!h) {
      ctx.add('breaking', 'endpoint-removed', `endpoint removed (${b.op.operationId || 'handler'}); a rename shows up as this plus an added endpoint`);
      continue;
    }
    compareOperation(ctx, b, h);
  }
  for (const [key, h] of headOps) {
    if (!baseOps.has(key)) findings.push({ level: 'info', code: 'endpoint-added', operation: h.label, apps: appsOf(h.op), message: 'endpoint added' });
  }
  // One line per distinct change (a shared response schema can be reached on one operation through several paths).
  const uniq = new Map(findings.map((f) => [`${f.level}|${f.operation}|${f.message}`, f]));
  const order = { breaking: 0, warning: 1, info: 2 };
  return [...uniq.values()].sort((a, b) => order[a.level] - order[b.level] || (a.operation < b.operation ? -1 : a.operation > b.operation ? 1 : 0) || (a.message < b.message ? -1 : 1));
}

const mdEscape = (s) => String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/[\r\n]/g, ' ');

function summarize(findings, { accepted = false, baseOps = 0, headOps = 0 } = {}) {
  const count = (l) => findings.filter((f) => f.level === l).length;
  const breaking = count('breaking');
  const mobileBreaking = findings.filter((f) => f.level === 'breaking' && f.apps.some((a) => a !== 'web')).length;
  const lines = ['## API breaking changes', ''];
  lines.push(`Base: ${baseOps} operations. Head: ${headOps} operations.`);
  lines.push('');
  if (!breaking) lines.push('No breaking API change found.');
  else {
    lines.push(`**${breaking} breaking change${breaking === 1 ? '' : 's'}**, ${mobileBreaking} on endpoints the Android/iPhone apps or signed-out clients can call.`);
    lines.push(
      accepted
        ? 'Accepted: the pull request title carries [breaking-change].'
        : 'If this is intended, ship the new shape next to the old one until every installed app has moved, or add [breaking-change] to the pull request title to accept it.',
    );
  }
  lines.push('');
  for (const [level, title, max] of [['breaking', 'Breaking', 200], ['warning', 'Check by hand', 100], ['info', 'Compatible changes', 60]]) {
    const rows = findings.filter((f) => f.level === level);
    if (!rows.length) continue;
    lines.push(`### ${title} (${rows.length})`, '', '| Endpoint | Callers | Change |', '|---|---|---|');
    for (const f of rows.slice(0, max)) lines.push(`| \`${mdEscape(f.operation)}\` | ${mdEscape(f.apps.join(', '))} | ${mdEscape(f.message)} |`);
    if (rows.length > max) lines.push(`| ... | | ${rows.length - max} more in the artifact (findings.json) |`);
    lines.push('');
  }
  lines.push('Callers: *Staff app* / *Venue manager app* = the route carries @MobileApplication for that app; *public* = no sign-in; *web* = the web console only.');
  lines.push('The documents are read statically from the source (tools/api-breaking-changes/extract-openapi.cjs); a type the extractor cannot see is never reported.');
  return lines.join('\n') + '\n';
}

// GitHub workflow commands: the data after `::` must escape `%`, CR and LF (`%25`, `%0D`, `%0A`), or a path, field name or
// message the pull request author chose could end the line and start a command of its own (`::add-mask::`, a forged
// `::error::`, ...). `%` first, so the escapes themselves are not escaped again.
const escapeWorkflowData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/** The annotation lines for the first `max` breaking findings: one line each, every author-controlled part escaped. */
function annotations(findings, { accepted = false, max = 10 } = {}) {
  return findings
    .filter((f) => f.level === 'breaking')
    .slice(0, max)
    .map((f) => `::${accepted ? 'warning' : 'error'} title=API breaking change::${escapeWorkflowData(`${f.operation}: ${f.message}`)}\n`);
}

function main() {
  let args;
  let base;
  let head;
  try {
    args = parseArgs(process.argv.slice(2));
    base = readDoc(args.base);
    head = readDoc(args.head);
  } catch (e) {
    process.stderr.write(`compare-openapi: ${e.message}\n`);
    process.exit(2);
  }
  const findings = compare(base, head);
  const summary = summarize(findings, { accepted: args.acceptBreaking, baseOps: operations(base).size, headOps: operations(head).size });
  if (args.json) fs.writeFileSync(args.json, JSON.stringify(findings, null, 2) + '\n');
  if (args.summary) fs.writeFileSync(args.summary, summary);
  process.stdout.write(summary);
  const breaking = findings.filter((f) => f.level === 'breaking');
  for (const line of annotations(findings, { accepted: args.acceptBreaking })) process.stdout.write(line);
  process.exit(breaking.length && !args.acceptBreaking ? 1 : 0);
}

if (require.main === module) main();

module.exports = { compare, summarize, operations, annotations, escapeWorkflowData };
