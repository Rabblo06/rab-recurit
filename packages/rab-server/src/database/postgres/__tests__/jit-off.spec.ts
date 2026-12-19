import * as fs from 'fs';
import * as path from 'path';

import { bindGucsSql } from '../../../engine/core-modules/tenant/tenant-context.service';
import { stripComments } from '../../../__tests__/helpers/strip-comments';
import { JIT_OFF_SET_CONFIG, JIT_OFF_STARTUP_OPTION } from '../../../engine/worker-shared/jit-off.constants';
import { pgStartupOptions } from '../create-pg-pool';

/**
 * JIT off everywhere for the runtime connections (engine/worker-shared/jit-off.constants.ts; owner decision 2026-12-09). Pins both layers:
 *   1. the transaction-local binding item, in every variant of the tenant binding statement and in the transactions that
 *      bind their own GUCs (a tripwire: a listed file that stops naming the constant in code fails);
 *   2. the startup option, for every kind of connection the factory builds.
 * And that it is ONE definition: no other rab-server production file spells the setting in code (the Worker's own spec
 * checks the Worker's files the same way).
 */
const SERVER_SRC = path.resolve(__dirname, '../../..');
const WORKER_SRC = path.resolve(__dirname, '../../../../../rab-worker/src');

/** Runtime transactions that open with their OWN binding statement (not bindGucsSql): file -> [binding sites, what they are]. */
const OWN_BINDERS: Record<string, [number, string]> = {
  [path.join(SERVER_SRC, 'engine/core-modules/tenant/workspace-execution-context.ts')]: [1, 'WorkspaceExecutionContext.run: its four identity GUCs'],
  [path.join(SERVER_SRC, 'modules/manager/services/organisation-onboarding.service.ts')]: [
    2,
    'CEO invitation acceptance (pre-auth) and the platform-admin organisation list: rab.user_id',
  ],
  [path.join(WORKER_SRC, 'queues/rab-maintenance/account-invite-cleanup.job.ts')]: [1, "the cleanup transaction's advisory lock statement"],
};

/** rab-server production TypeScript (no specs, no __tests__, no declarations). */
function productionFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' || e.name === 'node_modules' ? [] : productionFiles(p);
    return /\.ts$/.test(e.name) && !/\.(spec|test|d)\.ts$/.test(e.name) ? [p] : [];
  });
}

describe('JIT off (engine/worker-shared/jit-off.constants.ts)', () => {
  it('the binding item is the transaction-local constant (is_local = true, no parameter)', () => {
    expect(JIT_OFF_SET_CONFIG).toBe(`set_config('jit', 'off', true)`);
    expect(JIT_OFF_STARTUP_OPTION).toBe('-c jit=off');
  });

  it('layer 1: every variant of the tenant binding statement carries it exactly once', () => {
    for (const extras of [{}, { readOnly: true }, { searchPath: 'core' }, { searchPath: 'core', readOnly: true }]) {
      const sql = bindGucsSql(extras);
      expect(sql.split(JIT_OFF_SET_CONFIG)).toHaveLength(2);
    }
  });

  it.each(Object.entries(OWN_BINDERS).map(([file, [sites, what]]) => [file, sites, what] as const))(
    'layer 1: %s binds it in code at exactly %i site(s) (%s)',
    (file, sites) => {
      const code = stripComments(fs.readFileSync(file, 'utf8'));
      expect(code.match(/\$\{JIT_OFF_SET_CONFIG\}/g) ?? []).toHaveLength(sites);
    },
  );

  it('one definition: no rab-server production file spells the setting in code except jit-off.constants.ts', () => {
    const files = productionFiles(SERVER_SRC);
    expect(files.length).toBeGreaterThan(100);
    const spelled = /set_config\(\s*'jit'|jit=off/;
    const copies = files.filter((f) => {
      const raw = fs.readFileSync(f, 'utf8');
      return spelled.test(raw) && spelled.test(stripComments(raw, f));
    });
    expect(copies.map((f) => path.relative(SERVER_SRC, f).split(path.sep).join('/'))).toEqual(['engine/worker-shared/jit-off.constants.ts']);
  });

  it('layer 2: every connection the factory builds starts with jit=off (primary, replica, read-only, lock, pinned)', () => {
    const endpoint = { target: {} } as never;
    for (const request of [
      { purpose: 'runtime' },
      { purpose: 'runtime', role: 'replica' as const },
      { purpose: 'probe', readOnly: true },
      { purpose: 'lock', statementTimeoutMs: 5000 },
      { purpose: 'boot-gates', pinnedSearchPath: true },
    ]) {
      expect(pgStartupOptions(endpoint, request).split(' -c ').map((p) => p.replace(/^-c /, ''))).toContain('jit=off');
    }
  });
});
