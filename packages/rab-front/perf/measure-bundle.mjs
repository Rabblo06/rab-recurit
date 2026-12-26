#!/usr/bin/env node
// W1 (web speed, measure): what the web app downloads, from a production build made with ANALYZE=true.
//
//   ANALYZE=true vite build            (packages/rab-front; or: yarn workspace @rab/front analyze)
//   node perf/measure-bundle.mjs [--json <out.json>]
//
// Reads dist/perf/rab-front/bundle-graph.json (written by perf/bundle-graph-plugin.ts) and the built files, and prints
// Markdown: the first download (index.html's script, module preloads and stylesheets: what the sign-in page loads), what
// each measured route adds on top, and every chunk. Sizes are raw bytes, gzip (level 9) and brotli (quality 11), measured
// on the files themselves. Google Fonts (a separate origin) and images are not counted. Measurement only: nothing here
// runs in the app.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PERF_OUT_DIR = path.resolve(HERE, '../../../dist/perf/rab-front');

/** The pages the owner asked to measure, by the source module each one needs (the shell's Layout first, inside it). */
export const ROUTES = [
  { route: '/login', modules: ['src/features/auth/Login.tsx'] },
  { route: '/ (dashboard)', modules: ['src/shell/Layout.tsx', 'src/features/dashboard/Dashboard.tsx'] },
  { route: '/shifts', modules: ['src/shell/Layout.tsx', 'src/features/scheduling/Shifts.tsx'] },
  { route: '/offers', modules: ['src/shell/Layout.tsx', 'src/features/offers/Offers.tsx'] },
  { route: '/payroll', modules: ['src/shell/Layout.tsx', 'src/features/payroll/Payroll.tsx'] },
];

export function sizesOf(buffer) {
  return {
    raw: buffer.length,
    gzip: gzipSync(buffer, { level: 9 }).length,
    brotli: brotliCompressSync(buffer, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length,
  };
}

/** The script, module preloads and stylesheets index.html makes the browser fetch before the app can start. */
export function initialAssetsFromHtml(html) {
  const assets = new Set();
  for (const m of html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/g)) assets.add(m[1]);
  for (const m of html.matchAll(/<link\b[^>]*\brel="(?:modulepreload|stylesheet)"[^>]*\bhref="([^"]+)"[^>]*>/g)) assets.add(m[1]);
  for (const m of html.matchAll(/<link\b[^>]*\bhref="([^"]+)"[^>]*\brel="(?:modulepreload|stylesheet)"[^>]*>/g)) assets.add(m[1]);
  return [...assets].filter((a) => a.startsWith('/') && !a.startsWith('//')).map((a) => a.replace(/^\//, ''));
}

/** A chunk plus everything it imports statically, and their CSS: what loading it really costs. */
export function closure(chunksByFile, start) {
  const seen = new Set();
  const stack = [start];
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const chunk = chunksByFile.get(file);
    if (!chunk) continue;
    for (const css of chunk.css) seen.add(css);
    stack.push(...chunk.imports);
  }
  return seen;
}

const kb = (n) => (n / 1024).toFixed(1);

function main() {
  const args = process.argv.slice(2);
  const jsonOut = args.includes('--json') ? args[args.indexOf('--json') + 1] : path.join(PERF_OUT_DIR, 'bundle-report.json');
  const graph = JSON.parse(readFileSync(path.join(PERF_OUT_DIR, 'bundle-graph.json'), 'utf8'));
  const outDir = graph.outDir;
  const chunksByFile = new Map(graph.chunks.map((c) => [c.fileName, c]));
  const cache = new Map();
  const size = (file) => {
    if (!cache.has(file)) cache.set(file, sizesOf(readFileSync(path.join(outDir, file))));
    return cache.get(file);
  };
  const sum = (files) => [...files].reduce((t, f) => { const s = size(f); return { raw: t.raw + s.raw, gzip: t.gzip + s.gzip, brotli: t.brotli + s.brotli }; }, { raw: 0, gzip: 0, brotli: 0 });
  const split = (files) => ({ js: [...files].filter((f) => f.endsWith('.js')), css: [...files].filter((f) => f.endsWith('.css')) });

  const html = readFileSync(path.join(outDir, 'index.html'), 'utf8');
  const initial = new Set(initialAssetsFromHtml(html));
  const entry = graph.chunks.find((c) => c.isEntry);
  // index.html and the entry's static closure must agree; a difference means the report would be wrong, so stop.
  const entryClosure = closure(chunksByFile, entry.fileName);
  const missing = [...entryClosure].filter((f) => !initial.has(f));
  if (missing.length) throw new Error(`index.html does not preload part of the entry's static closure: ${missing.join(', ')}`);

  const initialSplit = split(initial);
  const report = {
    builtAt: new Date().toISOString(),
    entry: entry.fileName,
    initial: { files: [...initial], js: sum(initialSplit.js), css: sum(initialSplit.css), html: sizesOf(Buffer.from(html)), total: sum(initial) },
    routes: [],
    chunks: [],
  };

  for (const { route, modules } of ROUTES) {
    const files = new Set(initial);
    const lazy = [];
    for (const mod of modules) {
      const chunk = graph.chunks.find((c) => c.facadeModule === mod && !c.isEntry);
      if (!chunk) continue; // bundled into the first download
      lazy.push(mod);
      for (const f of closure(chunksByFile, chunk.fileName)) files.add(f);
    }
    const added = [...files].filter((f) => !initial.has(f));
    report.routes.push({ route, lazyModules: lazy, addedFiles: added, added: sum(added), total: sum(files) });
  }

  const assets = [...new Set([...graph.chunks.map((c) => c.fileName), ...graph.chunks.flatMap((c) => c.css)])];
  for (const file of assets) {
    const chunk = chunksByFile.get(file);
    report.chunks.push({
      file,
      kind: file.endsWith('.css') ? 'css' : chunk?.isEntry ? 'entry' : chunk?.isDynamicEntry ? 'lazy' : 'shared',
      initial: initial.has(file),
      ...size(file),
    });
  }
  report.chunks.sort((a, b) => b.raw - a.raw);
  writeFileSync(jsonOut, `${JSON.stringify(report, null, 2)}\n`);

  const out = [];
  const row = (cells) => out.push(`| ${cells.join(' | ')} |`);
  out.push('### First download (sign-in page, before any route chunk)', '');
  row(['part', 'files', 'raw KiB', 'gzip KiB', 'brotli KiB']);
  row(['---', '---:', '---:', '---:', '---:']);
  row(['JS', initialSplit.js.length, kb(report.initial.js.raw), kb(report.initial.js.gzip), kb(report.initial.js.brotli)]);
  row(['CSS', initialSplit.css.length, kb(report.initial.css.raw), kb(report.initial.css.gzip), kb(report.initial.css.brotli)]);
  row(['index.html', 1, kb(report.initial.html.raw), kb(report.initial.html.gzip), kb(report.initial.html.brotli)]);
  row(['**JS + CSS**', initial.size, `**${kb(report.initial.total.raw)}**`, `**${kb(report.initial.total.gzip)}**`, `**${kb(report.initial.total.brotli)}**`]);
  out.push('', '### Per route: what a cold load of the page downloads (first download + its lazy chunks)', '');
  row(['route', 'lazy modules', 'added raw KiB', 'added gzip KiB', 'total raw KiB', 'total gzip KiB']);
  row(['---', '---', '---:', '---:', '---:', '---:']);
  for (const r of report.routes) {
    row([r.route, r.lazyModules.length ? r.lazyModules.map((m) => path.basename(m, '.tsx')).join(', ') : '(all in the first download)', kb(r.added.raw), kb(r.added.gzip), kb(r.total.raw), kb(r.total.gzip)]);
  }
  out.push('', `### Every chunk (${report.chunks.length} files, largest first)`, '');
  row(['file', 'kind', 'first download', 'raw KiB', 'gzip KiB', 'brotli KiB']);
  row(['---', '---', '---', '---:', '---:', '---:']);
  for (const c of report.chunks) row([`\`${c.file}\``, c.kind, c.initial ? 'yes' : '', kb(c.raw), kb(c.gzip), kb(c.brotli)]);
  process.stdout.write(`${out.join('\n')}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
