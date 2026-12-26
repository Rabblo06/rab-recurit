import { CHUNK_SIZE_LIMITS, chunkSizeLimitPlugin, findOversized, formatOversized, limitKindOf, type OutputFile } from './chunk-size-limit-plugin';

const KiB = 1024;
const chunk = (fileName: string, bytes: number, extra: Partial<OutputFile> = {}): OutputFile => ({ fileName, type: 'chunk', code: 'x'.repeat(bytes), ...extra });
const css = (fileName: string, bytes: number): OutputFile => ({ fileName, type: 'asset', source: 'a'.repeat(bytes) });

describe('W3 chunk-size limit (the build fails when a chunk is over its limit)', () => {
  it('uses the entry limit for the entry chunk, the catalogue limit for the icon catalogue, and the other limit for the rest', () => {
    expect(limitKindOf(chunk('assets/index-a.js', 1, { isEntry: true }))).toBe('entry');
    expect(limitKindOf(chunk('assets/sidebar-icon-catalogue-a.js', 1, { facadeModuleId: '/repo/packages/rab-front/src/shell/sidebar-icon-catalogue.ts' }))).toBe('catalog');
    expect(limitKindOf(chunk('assets/sidebar-icon-catalogue-a.js', 1, { facadeModuleId: 'C:\\repo\\packages\\rab-front\\src\\shell\\sidebar-icon-catalogue.ts' }))).toBe('catalog');
    // Only the real module gets the catalogue limit: a chunk merely NAMED like it does not.
    expect(limitKindOf(chunk('assets/sidebar-icon-catalogue-a.js', 1, { facadeModuleId: '/repo/src/features/x/sidebar-icon-catalogue.tsx' }))).toBe('other');
    expect(limitKindOf(chunk('assets/Payroll-a.js', 1, { isEntry: false }))).toBe('other');
    expect(limitKindOf(css('assets/index-a.css', 1))).toBe('other');
  });

  it('passes the sizes measured after W5 (Vite 8) and fails one byte over each limit', () => {
    const measured = [
      chunk('assets/index-a.js', 1_502_079, { isEntry: true }),
      chunk('assets/sidebar-icon-catalogue-a.js', 1_320_449, { facadeModuleId: '/r/src/shell/sidebar-icon-catalogue.ts' }),
      chunk('assets/QueueMetricsChart-a.js', 366_030),
      css('assets/index-a.css', 280_657),
    ];
    expect(findOversized(measured)).toEqual([]);
    const over = [
      chunk('assets/index-b.js', CHUNK_SIZE_LIMITS.entry + 1, { isEntry: true }),
      chunk('assets/sidebar-icon-catalogue-b.js', CHUNK_SIZE_LIMITS.catalog + 1, { facadeModuleId: '/r/src/shell/sidebar-icon-catalogue.ts' }),
      chunk('assets/Big-b.js', CHUNK_SIZE_LIMITS.other + 1),
      css('assets/big-b.css', CHUNK_SIZE_LIMITS.other + 1),
      chunk('assets/AtLimit-b.js', CHUNK_SIZE_LIMITS.other),
    ];
    expect(findOversized(over).map((o) => [o.fileName, o.kind])).toEqual([
      ['assets/index-b.js', 'entry'],
      ['assets/sidebar-icon-catalogue-b.js', 'catalog'],
      ['assets/Big-b.js', 'other'],
      ['assets/big-b.css', 'other'],
    ]);
  });

  it('a large lazy page is not let through by the catalogue limit, and a large entry is not let through by being lazy-named', () => {
    expect(findOversized([chunk('assets/Huge-a.js', 500 * KiB)])).toHaveLength(1);
    expect(findOversized([chunk('assets/Huge-a.js', 1700 * KiB, { isEntry: true })])).toHaveLength(1);
  });

  it('counts bytes, not characters (multi-byte text), and skips images, fonts and other assets', () => {
    expect(findOversized([chunk('assets/u.js', 0, { code: '\u00e9'.repeat(150 * KiB) })], { entry: 1, catalog: 1, other: 299 * KiB })).toHaveLength(1);
    expect(findOversized([{ fileName: 'images/huge.png', type: 'asset', source: new Uint8Array(5000 * KiB) }])).toEqual([]);
    expect(findOversized([{ fileName: 'assets/big.css', type: 'asset', source: new Uint8Array(377 * KiB) }])).toHaveLength(1);
  });

  it('the plugin fails the build (this.error) with every oversized file named, and stays quiet when all fit', () => {
    const plugin = chunkSizeLimitPlugin({ entry: 10, catalog: 10, other: 10 });
    expect(plugin.apply).toBe('build');
    const writeBundle = plugin.writeBundle as (this: { error: (m: string) => never }, o: unknown, b: Record<string, OutputFile>) => void;
    const error = jest.fn((message: string) => { throw new Error(message); });
    expect(() => writeBundle.call({ error }, {}, { a: chunk('assets/index-a.js', 11, { isEntry: true }), b: chunk('assets/b.js', 5) })).toThrow(/index-a\.js \(entry\)/);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockClear();
    writeBundle.call({ error }, {}, { b: chunk('assets/b.js', 10) });
    expect(error).not.toHaveBeenCalled();
    expect(formatOversized([{ fileName: 'f.js', kind: 'other', size: 2048, limit: 1024 }])).toMatch(/f\.js \(other\): 2\.0 KiB > limit 1\.0 KiB/);
  });
});
