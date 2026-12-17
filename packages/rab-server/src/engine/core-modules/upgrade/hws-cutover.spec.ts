import { HWS_CUTOVER_EXPECTED_STATE, HWS_CUTOVER_FUNCTIONS, HWS_CUTOVER_TABLES, hwsCutoverStateProblems } from '../../../database/typeorm/workspace-schema/backfill/hws-cutover-sql';
import { CORE_WORKSPACE_COPY_TABLES, DROP_COPIES_LOCK_TIMEOUT_SQL, DROP_COPIES_NO_FORCE_SQL } from '../../../database/typeorm/core/drop-core-workspace-copies-sql';
import { WORKSPACE_TABLES, WORKSPACE_TEMPLATE_TABLES } from '../../../database/typeorm/workspace-schema/provision-workspace-schema';
import {
  createHwsCutoverCommand,
  HWS_CUTOVER_BLOCK_PREFIX,
  HWS_CUTOVER_CORE_COPIES_SQL,
  HWS_CUTOVER_CORE_COPIES_WITH_ROWS_SQL,
  HWS_CUTOVER_NAME,
  HWS_CUTOVER_PAYROLL_GUARD_SQL,
  hwsCutoverBlockMarker,
  payrollGuardGateProblems,
} from './upgrade-commands/0-7/hws-cutover';
import { workspacePayrollRunTransitionGuardSql } from './upgrade-commands/0-7/payroll-run-transition-guard';
import { UPGRADE_COMMANDS_0_7 } from './upgrade-commands/0-7';
import { UPGRADE_COMMANDS } from './upgrade-commands/registry';
import type { UpgradeCommandHost } from './upgrade-commands/upgrade-command';
import { commandStepName } from './upgrade-sequence';
import { isUpgradeBlocked, parseUpgradeBlock, upgradeBlockMarker } from './workspace-upgrade-block';
import { cutoverStateRefused } from './hws-cutover-routing';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** OWNER-DB-ULTIMATE Part C3 (option A′, pending owner choice): the pure parts of the HWS cutover command. */
describe('C3 HWS cutover: frozen lists stay equal to their sources', () => {
  it('the frozen SQL closed list (0.7.0 migration) and the C5 drop list name the 21 template tables (+ the two level-28 tables for C5)', () => {
    // Owner decision 44: the 0.7.0 cutover copied the 21 template tables; §84 C5 drops those 21 core copies and the two
    // level-28 tables that were never copied (attendance_break, attendance_sync_receipt).
    expect([...HWS_CUTOVER_TABLES]).toEqual([...WORKSPACE_TEMPLATE_TABLES]);
    expect([...CORE_WORKSPACE_COPY_TABLES].sort()).toEqual([...WORKSPACE_TABLES].sort());
    expect(new Set(CORE_WORKSPACE_COPY_TABLES).size).toBe(23);
  });

  it('the block marker has the Part D format, so the resolver refuses the workspace (503 "being upgraded")', () => {
    for (const cls of ['HWS_CUTOVER_PENDING', 'HWS_CUTOVER_MISMATCH', 'SQLSTATE_23505']) {
      expect(hwsCutoverBlockMarker(cls)).toBe(upgradeBlockMarker(HWS_CUTOVER_NAME, cls));
      expect(isUpgradeBlocked(hwsCutoverBlockMarker(cls))).toBe(true);
      expect(parseUpgradeBlock(hwsCutoverBlockMarker(cls))).toEqual({ step: HWS_CUTOVER_NAME, errorClass: cls });
      expect(hwsCutoverBlockMarker(cls).startsWith(HWS_CUTOVER_BLOCK_PREFIX)).toBe(true);
    }
    expect(hwsCutoverBlockMarker('bad class; DROP')).toBe(upgradeBlockMarker(HWS_CUTOVER_NAME, 'badclassDROP'));
  });

  it('is registered by release 0.7.0 (owner decision Q8: C3 switched on in its own release), as its only instance command', () => {
    expect(UPGRADE_COMMANDS_0_7.map((c) => c.name)).toEqual([HWS_CUTOVER_NAME]);
    expect(UPGRADE_COMMANDS['0-7']).toBe(UPGRADE_COMMANDS_0_7);
    expect(commandStepName('0.7.0', createHwsCutoverCommand())).toBe('0.7.0_HwsCutover_1786721540100');
  });

  it('the migration self-check accepts exactly the reviewed functions', () => {
    const rows = Object.entries(HWS_CUTOVER_EXPECTED_STATE).map(([fn, state]) => ({ fn, state }));
    expect(Object.keys(HWS_CUTOVER_EXPECTED_STATE).sort()).toEqual([...HWS_CUTOVER_FUNCTIONS].sort());
    expect(hwsCutoverStateProblems(rows, true)).toEqual([]);
    expect(hwsCutoverStateProblems(rows.map((r) => (r.fn.includes('copy_batch') ? { ...r, state: r.state + 'crewflow_app' } : r)), true)).toHaveLength(1);
    expect(hwsCutoverStateProblems(rows.slice(1), true)).toHaveLength(1);
    expect(hwsCutoverStateProblems([...rows, { fn: 'core.hws_cutover_extra()', state: 'x' }], true)).toHaveLength(1);
    expect(hwsCutoverStateProblems([], false)).toEqual([]);
    expect(hwsCutoverStateProblems(rows, false)).toHaveLength(rows.length);
  });
});

describe('C3 fail-closed routing gate (security review H-1b, re-check N-2)', () => {
  it('refuses started always; once active, everything that is not verified (missing state included)', () => {
    expect(cutoverStateRefused('started', false)).toBe(true);
    expect(cutoverStateRefused(null, false)).toBe(false);
    expect(cutoverStateRefused(undefined, undefined)).toBe(false);
    expect(cutoverStateRefused('verified', false)).toBe(false);
    expect(cutoverStateRefused('started', true)).toBe(true);
    expect(cutoverStateRefused(null, true)).toBe(true);
    expect(cutoverStateRefused(undefined, true)).toBe(true);
    expect(cutoverStateRefused('anything-else', true)).toBe(true);
    expect(cutoverStateRefused('verified', true)).toBe(false);
  });

  it('N-2: the gate is the one-way database sentinel, never the code registry (pruning 0-7 from registry.ts cannot turn it off)', () => {
    const files = [
      join(__dirname, 'hws-cutover-routing.ts'),
      join(__dirname, '..', 'tenant', 'schema-resolver.service.ts'),
      join(__dirname, '..', 'tenant', 'tenant-context.service.ts'),
    ];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      expect({ f, registry: /from\s+'[^']*upgrade-commands\/registry'|UPGRADE_COMMANDS/.test(src) }).toEqual({ f, registry: false });
    }
    expect(readFileSync(files[0]!, 'utf8')).toMatch(/EXISTS \(SELECT 1 FROM core\.hws_cutover_activation\) AS cutover_active/);
    // A registry with a later release but without 0-7 changes nothing: the rule only takes DB facts.
    expect(cutoverStateRefused(null, true)).toBe(true);
  });

  it('N-1: no application code calls a function that writes the cutover state', () => {
    for (const rel of ['../../../modules/manager-workspace/services/manager-workspace.service.ts', '../../../command/seed-ai-demo.command.ts']) {
      expect(readFileSync(join(__dirname, rel), 'utf8')).not.toMatch(/hws_cutover_mark_new_workspace|markNewWorkspaceCutoverVerified|hws_cutover_state/);
    }
  });
});

describe('review C-1: the HWS cutover refuses without the payroll_run guard (release gate)', () => {
  it('passes only when the provision body is confirmed; anything else (unreadable included) refuses', () => {
    // §84 C5: the core half (core.payroll_run's own trigger) went with core.payroll_run.
    expect(payrollGuardGateProblems({ provision_guard: true })).toEqual([]);
    expect(payrollGuardGateProblems({ provision_guard: false })).toHaveLength(1);
    expect(payrollGuardGateProblems({ provision_guard: null })).toHaveLength(1);
    expect(payrollGuardGateProblems(undefined)).toHaveLength(1);
  });

  it('the gate reads the catalog only, and its provision probe matches the level-27 statement the body embeds', () => {
    expect(HWS_CUTOVER_PAYROLL_GUARD_SQL).toMatch(/^SELECT /);
    // Outside the one quoted probe literal, nothing but SELECT text.
    expect(HWS_CUTOVER_PAYROLL_GUARD_SQL.replace(/'[^']*'/g, "''")).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|GRANT)\b/);
    const probe = /strpos\(p\.prosrc, '([^']+)'\)/.exec(HWS_CUTOVER_PAYROLL_GUARD_SQL)![1]!;
    expect(workspacePayrollRunTransitionGuardSql('workspace_0123456789abcdef0123456789abcdef')).toContain(probe);
  });
});

describe('§84 C5 + owner condition 3: the reduced cutover never verifies a workspace while an old core copy holds a row', () => {
  it('step 1 reads the catalog only, for every one of the 23 dropped tables', () => {
    expect(HWS_CUTOVER_CORE_COPIES_SQL).toMatch(/^SELECT /);
    expect(HWS_CUTOVER_CORE_COPIES_SQL).toMatch(/to_regclass\('core\.' \|\| pg_catalog\.quote_ident\(t\)\) IS NOT NULL/);
    expect(HWS_CUTOVER_CORE_COPIES_SQL).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|GRANT)\b/);
  });

  it('step 2 is one static, read-only statement: no SQL built in TypeScript, the table name quoted by format(%I) under core.', () => {
    expect(HWS_CUTOVER_CORE_COPIES_WITH_ROWS_SQL).toMatch(/^SELECT /);
    expect(HWS_CUTOVER_CORE_COPIES_WITH_ROWS_SQL).not.toContain('${');
    expect(HWS_CUTOVER_CORE_COPIES_WITH_ROWS_SQL).toContain("pg_catalog.format('SELECT EXISTS (SELECT 1 FROM core.%I) AS has_rows', t)");
    expect(HWS_CUTOVER_CORE_COPIES_WITH_ROWS_SQL.replace(/'[^']*'/g, "''")).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|GRANT|TRUNCATE)\b/);
  });

  /** A scripted session: step 1 answers `present`, step 2 answers `withRows` (or throws `fail` at the named statement). */
  const session = (present: string[], withRows: string[] | Error, guard = false) => {
    const seen: string[] = [];
    const query = async (sql: string, params?: unknown[]) => {
      seen.push(sql);
      if (sql.includes('worker_list_workspaces')) return [];
      if (sql === HWS_CUTOVER_CORE_COPIES_SQL) return present.map((tbl) => ({ tbl }));
      if (sql === 'BEGIN' || sql === 'ROLLBACK' || sql === DROP_COPIES_LOCK_TIMEOUT_SQL || DROP_COPIES_NO_FORCE_SQL.includes(sql)) return [];
      if (/AS allowed/.test(sql)) return [{ allowed: false, can_set: true }];
      if (/set_config\('(role|search_path)'/.test(sql)) return [];
      if (sql === HWS_CUTOVER_CORE_COPIES_WITH_ROWS_SQL) {
        expect(params).toEqual([present]);
        if (withRows instanceof Error) throw withRows;
        return withRows.map((tbl) => ({ tbl }));
      }
      if (sql === HWS_CUTOVER_PAYROLL_GUARD_SQL) return [{ provision_guard: guard }];
      throw new Error(`unexpected query: ${sql.slice(0, 80)}`);
    };
    const run = () => createHwsCutoverCommand().run({ query, log: () => undefined, host: {} as UpgradeCommandHost } as never);
    const wrote = () => seen.some((q) => /hws_cutover_activation|hws_cutover_state|audit_log/.test(q));
    return { seen, run, wrote };
  };

  it('a copy WITH rows refuses CORE_COPIES_PRESENT naming it, before anything is written; FORCE is lifted only inside a rolled-back transaction', async () => {
    const s = session(['payroll_record', 'venue'], ['payroll_record']);
    await expect(s.run()).rejects.toMatchObject({ name: 'HwsCutoverRefused', errorClass: 'CORE_COPIES_PRESENT', message: expect.stringContaining('core.payroll_record') });
    expect(s.wrote()).toBe(false);
    const noForce = s.seen.filter((q) => DROP_COPIES_NO_FORCE_SQL.includes(q));
    expect(noForce).toEqual([DROP_COPIES_NO_FORCE_SQL[CORE_WORKSPACE_COPY_TABLES.indexOf('payroll_record')], DROP_COPIES_NO_FORCE_SQL[CORE_WORKSPACE_COPY_TABLES.indexOf('venue')]]);
    const at = (q: string) => s.seen.indexOf(q);
    expect(at('BEGIN')).toBeLessThan(at("SELECT pg_catalog.set_config('role', 'crewflow', true)"));
    expect(at(noForce[1]!)).toBeLessThan(at(HWS_CUTOVER_CORE_COPIES_WITH_ROWS_SQL));
    expect(at(HWS_CUTOVER_CORE_COPIES_WITH_ROWS_SQL)).toBeLessThan(at('ROLLBACK'));
    expect(s.seen).not.toContain('COMMIT');
  });

  it('existing but EMPTY copies pass the check (the next gate runs); no copy at all skips step 2', async () => {
    const empty = session(['payroll_record', 'venue'], []);
    await expect(empty.run()).rejects.toMatchObject({ errorClass: 'PAYROLL_RUN_GUARD_MISSING' });
    expect(empty.seen).toContain('ROLLBACK');
    const absent = session([], new Error('step 2 must not run'));
    await expect(absent.run()).rejects.toMatchObject({ errorClass: 'PAYROLL_RUN_GUARD_MISSING' });
    expect(absent.seen).not.toContain(HWS_CUTOVER_CORE_COPIES_WITH_ROWS_SQL);
    expect(absent.seen).not.toContain('BEGIN');
  });

  it('fail closed: a query error refuses CORE_COPIES_UNCHECKED (rolled back, nothing written); an unreadable answer too', async () => {
    const s = session(['venue'], Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }));
    await expect(s.run()).rejects.toMatchObject({ name: 'HwsCutoverRefused', errorClass: 'CORE_COPIES_UNCHECKED', message: expect.stringContaining('55P03') });
    expect(s.seen).toContain('ROLLBACK');
    expect(s.wrote()).toBe(false);
    const odd = session(['venue'], [undefined as unknown as string]);
    await expect(odd.run()).rejects.toMatchObject({ errorClass: 'CORE_COPIES_UNCHECKED' });
  });

  it('keeps no copy, probe, backup or verification code (owner Q4: delete the dead 0.7.0 code)', () => {
    const src = readFileSync(join(__dirname, 'upgrade-commands/0-7/hws-cutover.ts'), 'utf8');
    expect(src).not.toMatch(/hws_cutover_(copy_batch|probe|verify_range|purge_core_statement_pointers|drop_new_statement_pointers)|hws-cutover-backup|hws-cutover-tables/);
  });
});

/** #356 review A-2: HwsCutover takes its per-workspace lock with the ONE shared statement and key derivation. */
describe('C3 HWS cutover: the per-workspace lock key cannot drift (review A-2)', () => {
  it('hws-cutover.ts builds no schema name and no advisory lock of its own: both come from tenant/workspace-schema-name.ts', () => {
    const src = readFileSync(join(__dirname, 'upgrade-commands/0-7/hws-cutover.ts'), 'utf8');
    expect(src).toContain("import { HWS_CUTOVER_WORKSPACE_LOCK_SQL, workspaceSchemaName } from '../../../tenant/workspace-schema-name';");
    expect(src).toContain('await q(HWS_CUTOVER_WORKSPACE_LOCK_SQL, [workspaceSchemaName(workspaceId)]);');
    expect(src).not.toMatch(/pg_advisory/);
    expect(src).not.toMatch(/`workspace_\$\{|'workspace_' \+|derivedSchema/);
  });
});
