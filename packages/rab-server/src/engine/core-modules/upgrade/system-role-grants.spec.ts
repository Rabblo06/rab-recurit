import { parseUpgradeArgs, UpgradeCommandUsageError } from '../../../command/upgrade.command';
import {
  declaredTableProblems,
  dryRunOrganisationSteps,
  ORG_BIND_SQL,
  ORG_DECLARED_TABLES_SQL,
  ORG_HELD_BACK_SQL,
  ORG_LIST_PAGE,
  ORG_LIST_SQL,
  ORG_ROLE_CHECK_SQL,
  ORG_SCOPE_BIND_SQL,
  ORG_SCOPE_CHECK_SQL,
  ORG_SET_ROLE_SQL,
  ORG_STATE_LATEST_SQL,
  ORG_STATE_RECORD_SQL,
  ORG_TRACK_COUNTS_SQL,
  ORG_TRIPWIRE_SQL,
  ORG_WHO_SQL,
  ORG_WRITES_SQL,
  organisationErrorClass,
  OrganisationPassError,
  runOrganisationStep,
  statementRows,
  undeclaredWrites,
  writesDuring,
} from './organisation-command-runner';
import { STAFF_DOCUMENT_PERMISSIONS_BACKFILL } from './upgrade-commands/0-8/staff-document-permissions-backfill';
import {
  isOrganisationCommand,
  organisationCommand,
  OrganisationCommandDefinitionError,
  OrganisationStepContext,
  OrganisationStepRefused,
} from './upgrade-commands/organisation-upgrade-command';
import { organisationCommandRegistrationProblems, UPGRADE_COMMANDS, WORKSPACE_UPGRADE_COMMANDS } from './upgrade-commands/registry';
import {
  declaredPairs,
  describeGrantOutcome,
  grantSystemRolePermissions,
  SYSTEM_ROLE_GRANT_BUMP_SQL,
  SYSTEM_ROLE_GRANT_CATALOGUE_SQL,
  SYSTEM_ROLE_GRANT_INSERT_SQL,
  SYSTEM_ROLE_GRANT_PLAN_SQL,
  systemRoleGrantCommand,
  SystemRoleGrantError,
} from './upgrade-commands/system-role-grants';
import { UPGRADE_SCOPE_SETTING } from './upgrade-migration.service';
import type { UpgradeSession } from './upgrade-migration.service';

/**
 * §75 / §78 (owner decisions 2026-12-09): organisation upgrade commands. Pure parts and statement sequences against fakes:
 * the declaration, the reusable system-role grant body, the organisation runner's hold-back / dry-run / write-check logic,
 * and `upgrade --dry-run` argument parsing. The real database, both layouts, and the start: the integration specs
 * system-role-grants.integration.spec.ts and organisation-commands.integration.spec.ts.
 */
const ORG = '11111111-1111-4111-8111-111111111111';
const GRANTS = { manager: ['staff_document.view', 'staff_document.manage'], staff: ['staff_document.own'] };

type Row = { role_id: string; role_key: string; permission_id: string; permission_key: string; present: boolean };
const row = (role: string, perm: string, present: boolean): Row => ({ role_id: `r-${role}`, role_key: role, permission_id: `p-${perm}`, permission_key: perm, present });

/** A fake query that answers the four grant statements from an in-memory grant set. */
function fakeGrantDb(opts: { catalogue?: string[]; roles?: string[]; present?: string[]; swallow?: string[] } = {}) {
  const catalogue = new Set(opts.catalogue ?? ['staff_document.view', 'staff_document.manage', 'staff_document.own']);
  const roles = new Set(opts.roles ?? ['manager', 'staff']);
  const present = new Set(opts.present ?? []);
  const calls: string[] = [];
  const query = async (sql: string, params?: unknown[]): Promise<unknown[]> => {
    if (sql === SYSTEM_ROLE_GRANT_CATALOGUE_SQL) {
      calls.push('catalogue');
      return (params![0] as string[]).filter((k) => catalogue.has(k)).map((key) => ({ key }));
    }
    if (sql === SYSTEM_ROLE_GRANT_PLAN_SQL) {
      calls.push('plan');
      expect(params![0]).toBe(ORG);
      const [rk, pk] = [params![1] as string[], params![2] as string[]];
      return rk.map((r, i) => [r, pk[i]!] as const).filter(([r]) => roles.has(r)).map(([r, p]) => row(r, p, present.has(`${r}:${p}`)));
    }
    if (sql === SYSTEM_ROLE_GRANT_INSERT_SQL) {
      calls.push('insert');
      const [rids, pids] = [params![1] as string[], params![2] as string[]];
      const out: Array<{ role_id: string; permission_id: string }> = [];
      rids.forEach((rid, i) => {
        const key = `${rid.slice(2)}:${pids[i]!.slice(2)}`;
        if (opts.swallow?.includes(key) || present.has(key)) return;
        present.add(key);
        out.push({ role_id: rid, permission_id: pids[i]! });
      });
      return out;
    }
    if (sql === SYSTEM_ROLE_GRANT_BUMP_SQL) {
      calls.push(`bump:${(params![1] as string[]).join(',')}`);
      return (params![1] as string[]).map((id) => ({ id }));
    }
    throw new Error(`unexpected statement: ${sql.slice(0, 40)}`);
  };
  return { query, calls, present };
}

describe('§78 organisation command: declaration', () => {
  const body = async () => ({ changed: 0, summary: 'nothing' });

  it('organisationCommand validates the name, timestamp and declared tables, and freezes the result', () => {
    const c = organisationCommand({ name: 'ProbeStep', timestamp: 1799999999999, writes: ['role'], runOnOrganisation: body });
    expect(c).toMatchObject({ kind: 'organisation', name: 'ProbeStep', timestamp: 1799999999999, writes: ['role'] });
    expect(Object.isFrozen(c)).toBe(true);
    expect(isOrganisationCommand(c)).toBe(true);
    const bad = (over: object) => () => organisationCommand({ name: 'ProbeStep', timestamp: 1799999999999, writes: ['role'], runOnOrganisation: body, ...over });
    expect(bad({ name: 'bad name' })).toThrow(OrganisationCommandDefinitionError);
    expect(bad({ timestamp: 17 })).toThrow(/13-digit/);
    expect(bad({ writes: [] })).toThrow(/declare the core tables/);
    expect(bad({ writes: ['core.role'] })).toThrow(/bad table name/);
    expect(bad({ writes: ['role', 'role'] })).toThrow(/declared twice/);
    for (const t of ['upgrade_migration', 'upgrade_organisation_step', 'organisation', 'migrations']) expect(bad({ writes: [t] })).toThrow(/can never be written/);
  });

  it('run() of an organisation command fails closed (only the organisation runner may drive it)', async () => {
    const c = organisationCommand({ name: 'ProbeStep', timestamp: 1799999999999, writes: ['role'], runOnOrganisation: body });
    await expect(c.run({ query: async () => [], log: () => undefined })).rejects.toThrow(/runs only through the organisation command runner/);
  });

  it('a system-role grant declaration is an organisation command writing core.role_permission and core.role only', () => {
    const c = systemRoleGrantCommand({ name: 'ProbeGrant', timestamp: 1799999999999, grants: GRANTS });
    expect(c).toMatchObject({ kind: 'organisation', name: 'ProbeGrant', writes: ['role_permission', 'role'] });
    expect(c.grants).toEqual(GRANTS);
    expect(Object.isFrozen(c)).toBe(true);
    expect(() => systemRoleGrantCommand({ name: 'bad name', timestamp: 1799999999999, grants: GRANTS })).toThrow(SystemRoleGrantError);
    expect(() => systemRoleGrantCommand({ name: 'X', timestamp: 17, grants: GRANTS })).toThrow(SystemRoleGrantError);
  });

  it('pairs are validated, de-duplicated and sorted; custom (workspace) roles, empty and malformed declarations are refused', () => {
    expect(declaredPairs({ staff: ['b.own'], manager: ['a.view', 'a.view'] })).toEqual([
      ['manager', 'a.view'],
      ['staff', 'b.own'],
    ]);
    expect(() => declaredPairs({})).toThrow(SystemRoleGrantError);
    expect(() => declaredPairs({ manager: [] })).toThrow(/no permission declared/);
    expect(() => declaredPairs({ custom_abc: ['a.view'] })).toThrow(/custom/);
    expect(() => declaredPairs({ Manager: ['a.view'] })).toThrow(/invalid system role key/);
    expect(() => declaredPairs({ manager: ["a.view'; DROP"] })).toThrow(/invalid permission key/);
  });

  it('0.8.0 registers StaffDocumentPermissionsBackfill as its organisation (instance) command with 0.7.0 StaffDocumentPermissions defaults; no workspace command of it', () => {
    expect(UPGRADE_COMMANDS['0-8']!.map((c) => c.name)).toEqual(['StaffDocumentPermissionsBackfill', 'FlagCeoRoleWideCategories']);
    expect(UPGRADE_COMMANDS['0-8']![0]).toBe(STAFF_DOCUMENT_PERMISSIONS_BACKFILL);
    expect(WORKSPACE_UPGRADE_COMMANDS['0-8']!.map((c) => c.name)).not.toContain('StaffDocumentPermissionsBackfill');
    expect(STAFF_DOCUMENT_PERMISSIONS_BACKFILL.grants).toEqual({
      manager: ['staff_document.view', 'staff_document.manage', 'staff_document.configure'],
      staff: ['staff_document.own'],
    });
  });

  it('the INSTANCE list is the only home of an organisation command; the registry refuses one in a workspace list, and any foreign kind', () => {
    expect(organisationCommandRegistrationProblems(UPGRADE_COMMANDS, WORKSPACE_UPGRADE_COMMANDS)).toEqual([]);
    for (const list of Object.values(WORKSPACE_UPGRADE_COMMANDS)) expect(list.filter((c) => (c as { kind?: unknown }).kind !== 'workspace')).toEqual([]);
    const misplaced = { '0-8': [STAFF_DOCUMENT_PERMISSIONS_BACKFILL as unknown as (typeof WORKSPACE_UPGRADE_COMMANDS)[string][number]] };
    expect(organisationCommandRegistrationProblems({}, misplaced)).toEqual(['0-8: StaffDocumentPermissionsBackfill is not a workspace command']);
    const foreign = { '0-8': [{ name: 'Odd', timestamp: 1786724299999, kind: 'workspace', run: async () => undefined }] };
    expect(organisationCommandRegistrationProblems(foreign as never, {})).toEqual(['0-8: Odd has kind workspace in the instance list']);
  });
});

describe('§75 system-role grant body: one organisation', () => {
  it('adds only the missing grants, skips existing ones, bumps each changed role ONCE, and re-checks', async () => {
    const db = fakeGrantDb({ present: ['manager:staff_document.view'] });
    const out = await grantSystemRolePermissions(db.query, ORG, GRANTS);
    expect(out).toEqual({
      organisationId: ORG,
      dryRun: false,
      checked: 3,
      added: 2,
      skipped: 1,
      addedGrants: ['manager:staff_document.manage', 'staff:staff_document.own'],
      absentRoles: [],
    });
    expect(db.calls).toEqual(['catalogue', 'plan', 'insert', 'bump:r-manager,r-staff', 'plan']);
    expect(describeGrantOutcome(out)).toBe('checked 3, added 2, skipped 1 (manager:staff_document.manage, staff:staff_document.own)');
  });

  it('a second run adds nothing and writes nothing (no insert, no bump)', async () => {
    const db = fakeGrantDb({ present: ['manager:staff_document.view', 'manager:staff_document.manage', 'staff:staff_document.own'] });
    expect(await grantSystemRolePermissions(db.query, ORG, GRANTS)).toMatchObject({ checked: 3, added: 0, skipped: 3 });
    expect(db.calls).toEqual(['catalogue', 'plan']);
  });

  it('dry run: SELECTs only, reports what it would add, writes nothing', async () => {
    const db = fakeGrantDb({ present: ['staff:staff_document.own'] });
    const c = systemRoleGrantCommand({ name: 'ProbeGrant', timestamp: 1799999999999, grants: GRANTS });
    const out = await c.runOnOrganisation({ query: db.query, organisationId: ORG, dryRun: true, stepName: '0.9.0_ProbeGrant_1799999999999' });
    expect(out).toEqual({ changed: 2, summary: 'checked 3, would add 2, skipped 1 (manager:staff_document.manage, manager:staff_document.view)' });
    expect(db.calls).toEqual(['catalogue', 'plan']);
    expect(db.present).toEqual(new Set(['staff:staff_document.own']));
  });

  it('a permission missing from the catalogue refuses (class SYSTEM_ROLE_GRANT) before anything is planned or written', async () => {
    const db = fakeGrantDb({ catalogue: ['staff_document.view'] });
    const error = await grantSystemRolePermissions(db.query, ORG, GRANTS).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OrganisationStepRefused);
    expect(organisationErrorClass(error)).toBe('SYSTEM_ROLE_GRANT');
    expect((error as Error).message).toMatch(/not in the catalogue: staff_document.manage, staff_document.own/);
    expect(db.calls).toEqual(['catalogue']);
  });

  it('an organisation without one of the declared system roles: that role is reported absent, the others still granted', async () => {
    const out = await grantSystemRolePermissions(fakeGrantDb({ roles: ['manager'] }).query, ORG, GRANTS);
    expect(out).toMatchObject({ checked: 2, added: 2, skipped: 0, absentRoles: ['staff'] });
    expect(describeGrantOutcome(out)).toMatch(/; no system role staff/);
  });

  it('fails closed when a grant is still missing after the insert (the per-organisation post-check)', async () => {
    const db = fakeGrantDb({ swallow: ['staff:staff_document.own'] });
    await expect(grantSystemRolePermissions(db.query, ORG, GRANTS)).rejects.toThrow(/1 grant\(s\) still missing after the insert \(staff:staff_document.own\)/);
  });

  it('every statement binds its values (no interpolation) and only the insert / bump write, on org-level system roles only', () => {
    for (const sql of [SYSTEM_ROLE_GRANT_CATALOGUE_SQL, SYSTEM_ROLE_GRANT_PLAN_SQL, SYSTEM_ROLE_GRANT_INSERT_SQL, SYSTEM_ROLE_GRANT_BUMP_SQL]) expect(sql).not.toMatch(/\$\{/);
    expect(SYSTEM_ROLE_GRANT_PLAN_SQL).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/);
    expect(SYSTEM_ROLE_GRANT_INSERT_SQL).toMatch(/r\.workspace_id IS NULL AND r\.is_system/);
    expect(SYSTEM_ROLE_GRANT_BUMP_SQL).toMatch(/workspace_id IS NULL AND is_system/);
    expect(SYSTEM_ROLE_GRANT_INSERT_SQL).not.toMatch(/\bDELETE\b|ON CONFLICT .* UPDATE/);
  });
});

describe('§78 organisation runner: pure checks', () => {
  it('the runner SQL carries its constants as literals (no interpolation), equal to the constants the code uses', () => {
    expect(UPGRADE_SCOPE_SETTING).toBe('rab.upgrade_scope');
    expect(ORG_LIST_PAGE).toBe(100);
    expect(ORG_LIST_SQL).toContain(`core.worker_list_organisations($1::uuid, ${ORG_LIST_PAGE}) l`);
    for (const sql of [ORG_SCOPE_BIND_SQL, ORG_SCOPE_CHECK_SQL, ORG_BIND_SQL]) expect(sql).toContain(`'${UPGRADE_SCOPE_SETTING}'`);
  });

  it('statementRows: a TypeORM UPDATE/DELETE result [rows, rowCount] becomes its rows; a SELECT result stays as it is', () => {
    expect(statementRows([[{ id: 'a' }, { id: 'b' }], 2])).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(statementRows([[], 0])).toEqual([]);
    expect(statementRows([{ id: 'a' }, { id: 'b' }])).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(statementRows([{ n: 1 }, 2])).toEqual([{ n: 1 }, 2]);
    expect(statementRows([])).toEqual([]);
  });

  it('§78a writesDuring: only tables whose pending counter grew inside the transaction (earlier unflushed writes are not this one)', () => {
    const before = [
      { t: 'core.role', n: '3' },
      { t: 'core.upgrade_organisation_step', n: '1' },
    ];
    expect(writesDuring(before, before)).toEqual([]);
    expect(writesDuring(before, [...before.slice(1), { t: 'core.role', n: '4' }, { t: 'core.role_permission', n: '2' }])).toEqual(['core.role', 'core.role_permission']);
    expect(writesDuring([], [{ t: 'core.upgrade_organisation_step', n: '1' }])).toEqual(['core.upgrade_organisation_step']);
  });

  it('undeclared writes: any written table outside core.<declared> (another schema, the state tables) is reported', () => {
    expect(undeclaredWrites(['core.role', 'core.role_permission'], ['role_permission', 'role'])).toEqual([]);
    expect(undeclaredWrites(['core.audit_log', 'core.role', 'workspace_ab.shift', 'core.upgrade_organisation_step'], ['role'])).toEqual([
      'core.audit_log',
      'workspace_ab.shift',
      'core.upgrade_organisation_step',
    ]);
  });

  it('declared tables must exist, carry organisation_id and RLS, and be FORCE when crewflow owns them', () => {
    const t = (name: string, over: object = {}) => ({ name, present: true, rls: true, forced: true, owner: 'crewflow', tenant: true, ...over });
    expect(declaredTableProblems([t('role'), t('user_permission_override', { forced: false, owner: 'rab_secure_owner' })])).toEqual([]);
    expect(declaredTableProblems([t('a', { present: false }), t('b', { tenant: false }), t('c', { rls: false }), t('d', { forced: false })])).toEqual([
      'core.a does not exist',
      'core.b has no organisation_id',
      'core.c has no row-level security',
      'core.d is owned by crewflow without FORCE ROW LEVEL SECURITY',
    ]);
  });

  it('error classes are safe identifiers: our refusal class, SQLSTATE_xxxxx, LOCK_TIMEOUT, the error name; never the message', () => {
    expect(organisationErrorClass(new OrganisationStepRefused('MISSING_GRANT', 'secret detail'))).toBe('MISSING_GRANT');
    expect(organisationErrorClass(Object.assign(new Error('x'), { code: '23514' }))).toBe('SQLSTATE_23514');
    expect(organisationErrorClass(Object.assign(new Error('x'), { code: '55P03' }))).toBe('LOCK_TIMEOUT');
    expect(organisationErrorClass(new TypeError('postgres://user:pw@host'))).toBe('TypeError');
    expect(organisationErrorClass(Object.assign(new Error('x'), { name: 'has spaces; DROP' }))).toBe('INTERNAL');
    expect(organisationErrorClass('a string')).toBe('INTERNAL');
  });

  it('`upgrade --dry-run` parses; combined with --force or with an unknown flag it refuses', () => {
    expect(parseUpgradeArgs([])).toEqual({ force: false, dryRun: false });
    expect(parseUpgradeArgs(['--dry-run'])).toEqual({ force: false, dryRun: true });
    expect(parseUpgradeArgs(['-f'])).toEqual({ force: true, dryRun: false });
    expect(() => parseUpgradeArgs(['--dry-run', '--force'])).toThrow(UpgradeCommandUsageError);
    expect(() => parseUpgradeArgs(['--dryrun'])).toThrow(/unknown argument/);
  });
});

/**
 * A scripted session answering the organisation runner's statements: organisations, state rows, the transaction (read only or
 * not, bound organisation, role), and which tables the body "wrote".
 */
function fakeRunnerSession(opts: { orgs: string[]; rows?: Array<{ name: string; org: string; status: string; attempt: number }>; trackCounts?: string }) {
  const rows = [...(opts.rows ?? [])];
  const tx = { open: false, readOnly: false, org: '', role: 'crewflow_owner', written: [] as string[] };
  // §78a: the backend's pending write counters keep earlier transactions' writes (committed or not) until the statistics
  // system flushes them, which never happens within this scripted session, as on a busy real one.
  const pending = new Map<string, number>();
  const counters = () => {
    const m = new Map(pending);
    for (const t of tx.written) m.set(t, (m.get(t) ?? 0) + 1);
    return [...m.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([t, n]) => ({ t, n: String(n) }));
  };
  const log: string[] = [];
  const query = async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
    if (/^SELECT pg_catalog\.txid_current_if_assigned\(\) IS NULL AS free/.test(sql)) return [{ free: !tx.open, fresh: !tx.open }];
    if (sql === 'SELECT pg_catalog.pg_backend_pid() AS pid') return [{ pid: 7 }];
    if (/^BEGIN/.test(sql)) {
      Object.assign(tx, { open: true, readOnly: /READ ONLY/.test(sql), org: '', role: 'crewflow_owner', written: [] });
      return [];
    }
    if (sql === 'COMMIT' || sql === 'ROLLBACK') {
      for (const t of tx.written) pending.set(t, (pending.get(t) ?? 0) + 1);
      tx.written = [];
      tx.open = false;
      return [];
    }
    if (sql === ORG_TRACK_COUNTS_SQL) return [{ track_counts: opts.trackCounts ?? 'on' }];
    if (sql === ORG_DECLARED_TABLES_SQL) return (params[0] as string[]).map((name) => ({ name, present: true, rls: true, forced: true, owner: 'crewflow', tenant: true }));
    if (sql === ORG_LIST_SQL) return opts.orgs.filter((o) => params[0] === null || o > (params[0] as string)).map((id) => ({ id }));
    const latest = (name: string) => {
      const m = new Map<string, { status: string; attempt: number }>();
      for (const r of rows.filter((x) => x.name === name)) if (!m.has(r.org) || m.get(r.org)!.attempt < r.attempt) m.set(r.org, r);
      return m;
    };
    if (sql === ORG_STATE_LATEST_SQL) {
      const m = latest(params[0] as string);
      return (params[1] as string[]).filter((o) => m.has(o)).map((o) => ({ organisation_id: o, ...m.get(o)! }));
    }
    if (sql === ORG_HELD_BACK_SQL) {
      const m = latest(params[0] as string);
      return [...m.entries()].filter(([, v]) => v.status === 'failed').map(([o, v]) => ({ organisation_id: o, attempt: v.attempt })).sort((a, b) => a.organisation_id.localeCompare(b.organisation_id));
    }
    if (sql === ORG_SCOPE_BIND_SQL) {
      tx.org = params[1] as string;
      return [{}];
    }
    if (sql === ORG_SCOPE_CHECK_SQL) return [{ pid: 7, scope: tx.readOnly ? 'status' : 'upgrade' }];
    if (sql === ORG_STATE_RECORD_SQL) {
      expect(tx.readOnly).toBe(false);
      expect(tx.org).toBe(params[1]);
      const [name, org, status, , errorClass] = params as [string, string, string, string, string | null];
      const attempt = rows.filter((r) => r.name === name && r.org === org).length + 1;
      rows.push({ name, org, status, attempt });
      tx.written.push('core.upgrade_organisation_step');
      if (status === 'failed') expect(errorClass).toMatch(/^[A-Za-z][A-Za-z0-9_]*$/);
      return [{ attempt }];
    }
    if (sql === ORG_ROLE_CHECK_SQL) return [{ can_set: true }];
    if (sql === ORG_SET_ROLE_SQL) {
      tx.role = 'crewflow';
      return [{}];
    }
    if (sql === ORG_WHO_SQL) return [{ who: tx.role, su: false, bypass: false }];
    if (sql === ORG_BIND_SQL) {
      tx.org = params[0] as string;
      return [{}];
    }
    if (sql === ORG_TRIPWIRE_SQL) return [{ who: tx.role, org: tx.org, ws: '', uid: '' }];
    if (sql === ORG_WRITES_SQL) return counters();
    if (sql.startsWith('BODY:')) {
      if (tx.readOnly) throw Object.assign(new Error('read-only transaction'), { code: '25006' });
      tx.written.push(sql.slice(5));
      return [];
    }
    throw new Error(`unexpected statement: ${sql.slice(0, 60)}`);
  };
  const session: UpgradeSession = { upgradeSession: true, query };
  return { session, rows, log, tx };
}

const A = '0a000000-0000-4000-8000-000000000000';
const B = '0b000000-0000-4000-8000-000000000000';
const C = '0c000000-0000-4000-8000-000000000000';
const STEP = '0.9.0_ProbeStep_1799999999999';

/** A probe body: writes core.role (or `table`) unless dry run; organisation `fail` throws a refusal. */
const probe = (opts: { fail?: string[]; table?: string } = {}) =>
  organisationCommand({
    name: 'ProbeStep',
    timestamp: 1799999999999,
    writes: ['role'],
    runOnOrganisation: async (ctx: OrganisationStepContext) => {
      if (opts.fail?.includes(ctx.organisationId)) throw new OrganisationStepRefused('PROBE_FAIL', 'probe refusal');
      if (!ctx.dryRun) await ctx.query(`BODY:core.${opts.table ?? 'role'}`);
      return { changed: 1, summary: `changed 1 in ${ctx.organisationId.slice(0, 2)}` };
    },
  });

describe('§78 organisation runner: one pass (scripted session)', () => {
  const pass = (mode: 'full' | 'held-back', dryRun = false) => ({ codeVersion: '0.9.0', stepName: STEP, mode, dryRun, forced: false });

  it('a failed organisation is rolled back, recorded failed with its class and held back; the others complete; the pass never throws for it', async () => {
    const f = fakeRunnerSession({ orgs: [A, B, C] });
    const lines: string[] = [];
    const report = await runOrganisationStep(f.session, probe({ fail: [B] }), { ...pass('full'), log: (l) => lines.push(l) });
    expect(report).toEqual({ step: STEP, mode: 'full', dryRun: false, visited: 3, completed: 2, changed: 2, failed: [{ organisationId: B, errorClass: 'PROBE_FAIL', attempt: 1 }] });
    expect(f.rows.map((r) => [r.org, r.status, r.attempt])).toEqual([
      [A, 'completed', 1],
      [B, 'failed', 1],
      [C, 'completed', 1],
    ]);
    expect(lines.some((l) => l.includes(`ERROR: organisation ${B} PROBE_FAIL (attempt 1): rolled back, held back; the next start retries only this organisation`))).toBe(true);
    expect(lines.join('\n')).not.toMatch(/probe refusal/);
  });

  it('the next full pass skips completed organisations; a held-back pass retries ONLY the failed one (attempt 2)', async () => {
    const f = fakeRunnerSession({ orgs: [A, B, C], rows: [{ name: STEP, org: A, status: 'completed', attempt: 1 }, { name: STEP, org: B, status: 'failed', attempt: 1 }] });
    const full = await runOrganisationStep(f.session, probe(), { ...pass('full'), log: () => undefined });
    expect(full).toMatchObject({ visited: 2, completed: 2 }); // B (retry) and C (never done); A skipped
    const g = fakeRunnerSession({ orgs: [A, B, C], rows: [{ name: STEP, org: A, status: 'completed', attempt: 1 }, { name: STEP, org: B, status: 'failed', attempt: 1 }] });
    const held = await runOrganisationStep(g.session, probe(), { ...pass('held-back'), log: () => undefined });
    expect(held).toMatchObject({ mode: 'held-back', visited: 1, completed: 1, failed: [] });
    expect(g.rows[g.rows.length - 1]).toEqual({ name: STEP, org: B, status: 'completed', attempt: 2 });
  });

  it('an undeclared write is refused for that organisation (UNDECLARED_WRITE), rolled back and held back', async () => {
    const f = fakeRunnerSession({ orgs: [A] });
    const report = await runOrganisationStep(f.session, probe({ table: 'audit_log' }), { ...pass('full'), log: () => undefined });
    expect(report.failed).toEqual([{ organisationId: A, errorClass: 'UNDECLARED_WRITE', attempt: 1 }]);
  });

  it('dry run: READ ONLY transactions, nothing recorded, per-organisation lines tagged [dry run]', async () => {
    const f = fakeRunnerSession({ orgs: [A, B] });
    const lines: string[] = [];
    const report = await runOrganisationStep(f.session, probe({ fail: [B] }), { ...pass('full', true), log: (l) => lines.push(l) });
    expect(report).toMatchObject({ dryRun: true, visited: 2, completed: 1, changed: 1, failed: [{ organisationId: B, errorClass: 'PROBE_FAIL', attempt: null }] });
    expect(f.rows).toEqual([]);
    expect(lines.every((l) => l.includes('[dry run, nothing written]'))).toBe(true);
  });

  it('dryRunOrganisationSteps: a pending step runs in full, a completed step only for held-back organisations, writes nothing', async () => {
    const f = fakeRunnerSession({ orgs: [A, B], rows: [{ name: STEP, org: A, status: 'failed', attempt: 1 }] });
    // isLastAttemptCompleted reads the logbook; answer "not completed" for the probe step.
    const base = f.session.query;
    const session: UpgradeSession = { upgradeSession: true, query: async (sql, p) => (/FROM core\.upgrade_migration/.test(sql) ? [] : base(sql, p)) };
    const lines: string[] = [];
    const reports = await dryRunOrganisationSteps(session, { codeVersion: '0.9.0', versions: ['0.9.0'], registry: { '0-9': [probe()] }, log: (l) => lines.push(l) });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ mode: 'full', dryRun: true, visited: 2 });
    expect(f.rows).toEqual([{ name: STEP, org: A, status: 'failed', attempt: 1 }]);
  });

  it('structural refusals end the pass: track_counts off', async () => {
    const f = fakeRunnerSession({ orgs: [A], trackCounts: 'off' });
    await expect(runOrganisationStep(f.session, probe(), { ...pass('full'), log: () => undefined })).rejects.toBeInstanceOf(OrganisationPassError);
  });
});
