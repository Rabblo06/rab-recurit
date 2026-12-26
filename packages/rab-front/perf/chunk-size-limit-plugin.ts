/**
 * W3 (web speed): the build FAILS when a chunk is over its limit, so the first download cannot quietly grow back.
 * Sizes are the minified, uncompressed bytes of each emitted JavaScript chunk and CSS file.
 *
 * Limits come from the sizes measured (packages/rab-front/perf/BASELINE.md), with a small headroom of about 5 %: enough
 * for ordinary feature work over several PRs, too little to absorb a new heavy library in the first download (the
 * country-flag set that W2 moved out was 228 KiB). Do NOT raise a limit to make a build pass: find what can be loaded
 * lazily instead (`lazyWithPreload`, a dynamic `import()`). Raising one is an owner decision, recorded in BASELINE.md.
 *
 * Set in W3 from the W2 sizes (Vite 6), tightened in W5 to the Vite 8 sizes (Oxc minifier), each about 5 % above:
 *   entry    the main chunk index.html loads (Login, the shell)      measured 1,502,079 B  limit 1540 KiB (+5.0 %)
 *   catalog  src/shell/sidebar-icon-catalogue.ts (lazy, on demand)   measured 1,320,449 B  limit 1355 KiB (+5.1 %)
 *   other    every other chunk and CSS file                          largest    366,030 B  limit  376 KiB (+5.2 %)
 */
export const CHUNK_SIZE_LIMITS = {
  entry: 1540 * 1024,
  catalog: 1355 * 1024,
  other: 376 * 1024,
} as const;

/** The one lazily loaded data chunk allowed above `other`: every Tabler icon for the sidebar icon picker. */
export const ICON_CATALOGUE_MODULE = 'src/shell/sidebar-icon-catalogue.ts';

export type LimitKind = keyof typeof CHUNK_SIZE_LIMITS;

/** What the check needs from one emitted file (a Rollup/Rolldown output chunk or asset). */
export interface OutputFile {
  fileName: string;
  type: 'chunk' | 'asset';
  isEntry?: boolean;
  facadeModuleId?: string | null;
  code?: string;
  source?: string | Uint8Array;
}

export interface Oversized {
  fileName: string;
  kind: LimitKind;
  size: number;
  limit: number;
}

const byteLength = (file: OutputFile): number | null => {
  if (file.type === 'chunk') return file.code === undefined ? null : Buffer.byteLength(file.code, 'utf8');
  if (!file.fileName.endsWith('.css') || file.source === undefined) return null;
  return typeof file.source === 'string' ? Buffer.byteLength(file.source, 'utf8') : file.source.byteLength;
};

export function limitKindOf(file: OutputFile): LimitKind {
  if (file.type === 'chunk' && file.isEntry) return 'entry';
  const facade = file.facadeModuleId?.split('\\').join('/');
  if (file.type === 'chunk' && facade?.endsWith(`/${ICON_CATALOGUE_MODULE}`)) return 'catalog';
  return 'other';
}

/** Every JavaScript chunk and CSS file over its limit. Other assets (images, fonts, the manifest) are not checked. */
export function findOversized(files: Iterable<OutputFile>, limits: Record<LimitKind, number> = CHUNK_SIZE_LIMITS): Oversized[] {
  const out: Oversized[] = [];
  for (const file of files) {
    const size = byteLength(file);
    if (size === null) continue;
    const kind = limitKindOf(file);
    if (size > limits[kind]) out.push({ fileName: file.fileName, kind, size, limit: limits[kind] });
  }
  return out;
}

const kib = (n: number) => `${(n / 1024).toFixed(1)} KiB`;

export function formatOversized(oversized: Oversized[]): string {
  return [
    'Build failed: chunks over their size limit (packages/rab-front/perf/chunk-size-limit-plugin.ts):',
    ...oversized.map((o) => `  - ${o.fileName} (${o.kind}): ${kib(o.size)} > limit ${kib(o.limit)}`),
    'Load the new code lazily (lazyWithPreload / import()) instead of raising a limit; a limit change is an owner decision.',
  ].join('\n');
}

/**
 * Checks the files actually written (writeBundle: after Vite has dropped CSS-only JS chunks) and fails the build with
 * `this.error`, so `vite build` exits non-zero.
 */
/**
 * The plugin's own shape, structurally a Vite (Rollup/Rolldown) build plugin. Not `import type { Plugin } from 'vite'`:
 * Vite 8 publishes its types through `exports` only, which the rab-front jest tsconfig (`moduleResolution: node`) cannot
 * resolve, and this file is unit-tested there.
 */
export interface ChunkSizeLimitPlugin {
  name: string;
  apply: 'build';
  writeBundle(this: { error(message: string): never }, options: unknown, bundle: Record<string, unknown>): void;
}

export function chunkSizeLimitPlugin(limits: Record<LimitKind, number> = CHUNK_SIZE_LIMITS): ChunkSizeLimitPlugin {
  return {
    name: 'crewflow-chunk-size-limit',
    apply: 'build',
    writeBundle(_options, bundle) {
      const oversized = findOversized(Object.values(bundle) as OutputFile[], limits);
      if (oversized.length > 0) this.error(formatOversized(oversized));
    },
  };
}
