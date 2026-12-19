import * as fs from 'fs';
import * as path from 'path';

import { JIT_OFF_SET_CONFIG, JIT_OFF_STARTUP_OPTION } from '@rab/server/engine/worker-shared/jit-off.constants';

/**
 * The Worker's JIT-off setting is rab-server's ONE definition (engine/worker-shared/jit-off.constants.ts, owner 2026-12-17),
 * read directly through the Worker's reviewed import surface: no Worker copy, no runtime re-export. Pins the approved text
 * (SQL-REVIEW §64/§85) and that no Worker production file defines the setting again.
 */
const WORKER_SRC = path.resolve(__dirname, '../..');

function productionFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' ? [] : productionFiles(p);
    return /\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name) ? [p] : [];
  });
}

describe("the Worker's JIT-off setting (rab-server engine/worker-shared/jit-off.constants.ts)", () => {
  it('is the approved text, byte for byte (SQL-REVIEW §64/§85)', () => {
    expect(JIT_OFF_SET_CONFIG).toBe(`set_config('jit', 'off', true)`);
    expect(JIT_OFF_STARTUP_OPTION).toBe('-c jit=off');
  });

  it('no Worker production file defines it again; the account-invite cleanup reads the shared constant', () => {
    const files = productionFiles(WORKER_SRC);
    expect(files.length).toBeGreaterThan(20);
    const copies = files.filter((f) => /set_config\(\s*'jit'|jit=off/.test(fs.readFileSync(f, 'utf8')));
    expect(copies.map((f) => path.relative(WORKER_SRC, f))).toEqual([]);
    const cleanup = fs.readFileSync(path.join(WORKER_SRC, 'queues/rab-maintenance/account-invite-cleanup.job.ts'), 'utf8');
    expect(cleanup).toContain("import { JIT_OFF_SET_CONFIG } from '@rab/server/engine/worker-shared/jit-off.constants';");
    expect(cleanup).toContain('${JIT_OFF_SET_CONFIG}');
  });
});
