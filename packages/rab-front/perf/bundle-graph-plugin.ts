import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { Plugin } from 'vite';

/**
 * W1 (web speed, measure): where an ANALYZE=true build writes its reports. Outside the deployed outDir
 * (dist/packages/rab-front), so a report can never be served with the app.
 */
export const PERF_OUT_DIR = path.resolve(__dirname, '../../../dist/perf/rab-front');

/** One output chunk as the report needs it: which files a page must download before it can run. */
export interface BundleGraphChunk {
  fileName: string;
  name: string;
  isEntry: boolean;
  isDynamicEntry: boolean;
  /** The source file this chunk is the entry for (a page, for a lazy route), relative to packages/rab-front. */
  facadeModule: string | null;
  /** Chunks loaded together with this one (static imports). */
  imports: string[];
  /** Chunks this one may load later (import()). */
  dynamicImports: string[];
  /** CSS files Vite loads with this chunk. */
  css: string[];
}

/**
 * Writes dist/perf/rab-front/bundle-graph.json: every chunk with its static and dynamic imports and its CSS. The measure
 * script (perf/measure-bundle.mjs) reads it to work out what the sign-in page and each route download. Measurement
 * only: the plugin is added when ANALYZE=true and changes nothing in the bundle.
 */
export function bundleGraphPlugin(): Plugin {
  const root = path.resolve(__dirname, '..');
  return {
    name: 'crewflow-bundle-graph',
    apply: 'build',
    // writeBundle, not generateBundle: Vite drops CSS-only JS chunks late in generateBundle, so only the bundle seen here
    // matches the files actually written.
    writeBundle(options, bundle) {
      const chunks: BundleGraphChunk[] = [];
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue;
        const meta = (output as { viteMetadata?: { importedCss?: Set<string> } }).viteMetadata;
        chunks.push({
          fileName: output.fileName,
          name: output.name,
          isEntry: output.isEntry,
          isDynamicEntry: output.isDynamicEntry,
          facadeModule: output.facadeModuleId ? path.relative(root, output.facadeModuleId).split(path.sep).join('/') : null,
          imports: [...output.imports],
          dynamicImports: [...output.dynamicImports],
          css: [...(meta?.importedCss ?? [])],
        });
      }
      mkdirSync(PERF_OUT_DIR, { recursive: true });
      const outDir = options.dir ? path.resolve(options.dir) : null;
      writeFileSync(path.join(PERF_OUT_DIR, 'bundle-graph.json'), `${JSON.stringify({ outDir, chunks }, null, 2)}\n`);
    },
  };
}
