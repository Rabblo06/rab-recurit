import { readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * core.datasource.ts loads `core/migrations/*.{ts,js}` and TypeORM treats EVERY function it finds in a file's exports (also
 * inside exported arrays and objects) as a migration class, instantiates it and reads a 13-digit timestamp off the end of
 * its name. One exported helper function in a migration file therefore fails migrate-on-start for the whole deployment
 * ("<helper> migration name is wrong. Migration class name should have a JavaScript timestamp appended.", #340 ci-e2e).
 * This pins the rule TypeORM applies, on the real modules: each file yields exactly one class, named for its timestamp.
 * Helpers and SQL constants belong in a sibling module (for example core/report-export-sql.ts).
 */

/** The same walk as TypeORM's DirectoryExportedClassesLoader (loadFileClasses). */
function loadedAsMigrations(exported: unknown, seen = new Set<unknown>()): unknown[] {
  if (typeof exported === 'function') return [exported];
  if (exported === null || typeof exported !== 'object' || seen.has(exported)) return [];
  seen.add(exported);
  return (Array.isArray(exported) ? exported : Object.values(exported)).flatMap((v) => loadedAsMigrations(v, seen));
}

const dir = join(__dirname, 'migrations');
const files = readdirSync(dir).filter((f) => /\.ts$/.test(f) && !/\.spec\.ts$/.test(f)).sort();

describe('core/migrations: every file is exactly one TypeORM migration class', () => {
  it('finds the migration files', () => {
    expect(files.length).toBeGreaterThan(200);
    for (const f of files) expect(f).toMatch(/^\d{13}-[A-Za-z0-9]+\.ts$/);
  });

  it.each(files)('%s exports one class whose name (and instance name) ends with the file timestamp', (file) => {
    const timestamp = file.slice(0, 13);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const loaded = loadedAsMigrations(require(join(dir, file)));
    const names = loaded.map((f) => (f as { name?: string }).name);
    expect(names).toHaveLength(1);
    const cls = loaded[0] as new () => { name?: string };
    expect(Function.prototype.toString.call(cls).startsWith('class')).toBe(true);
    expect(cls.name.endsWith(timestamp)).toBe(true);
    const instanceName = new cls().name;
    if (instanceName !== undefined) expect(instanceName).toBe(cls.name);
  });
});
