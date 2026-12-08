import {
  EXPECTED_PAYROLL_ADJUSTMENT_FUNCTIONS,
  EXPECTED_PAYROLL_ADJUSTMENT_STATE,
  PAYROLL_ADJUSTMENT_GUARD_FUNCTION_SQL,
  PAYROLL_ADJUSTMENT_INSERT_GUARD_FUNCTION_SQL,
  PAYROLL_RUN_EVENT_INSERT_GUARD_FUNCTION_SQL,
  AUTHORITATIVE_COPIES_SQL,
  PAYROLL_ADJUSTMENT_MAX_PENCE,
  PAYROLL_ADJUSTMENT_OWNERSHIP_SQL,
  PAYROLL_ADJUSTMENT_PARITY_TRIGGERS,
  PAYROLL_ADJUSTMENT_SECURITY_SQL,
  PAYROLL_ADJUSTMENT_TABLE_SQL,
  PAYROLL_ADJUSTMENT_UPDATABLE_COLUMNS,
  payrollAdjustmentStateProblems,
} from './payroll-adjustment-sql';

/**
 * Static shape of PayrollAdjustmentSchema1786723100000 (DRAFT, owner SQL review). The database behaviour (RLS, grants,
 * CHECKs, the guard trigger, the parity guard) is proven in payroll-adjustments.integration.spec.ts; this pins the text.
 */
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
const table = flat(PAYROLL_ADJUSTMENT_TABLE_SQL);
const security = PAYROLL_ADJUSTMENT_SECURITY_SQL.map(flat);
const policy = (name: string) => security.find((s) => s.startsWith(`CREATE POLICY ${name} `))!;
const TENANT = '(organisation_id = core.current_org()) AND (workspace_id = core.current_workspace())';
const MANAGER = "(mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)";

describe('core.payroll_adjustment SQL (owner decision 3)', () => {
  it('tenant columns NOT NULL, money bigint pence, exactly three kinds and three statuses', () => {
    for (const col of [
      'organisation_id uuid NOT NULL',
      'workspace_id uuid NOT NULL',
      'staff_profile_id uuid NOT NULL',
      'staff_user_id uuid NOT NULL',
      'kind text NOT NULL',
      'amount_pence bigint NOT NULL',
      'reason text NOT NULL',
      'created_by uuid NOT NULL',
    ]) {
      expect(table).toContain(col);
    }
    expect(table).toContain("CHECK (kind IN ('correction', 'bonus', 'expense'))");
    expect(table).toContain("CHECK (status IN ('pending_approval', 'approved', 'rejected'))");
    // No deduction kind exists at all (Employment Rights Act 1996 s.13).
    expect(table).not.toMatch(/deduction/);
  });

  it('only a correction may be negative, nothing is zero, and a correction always names its original record', () => {
    expect(table).toContain(
      `CHECK (amount_pence <> 0 AND amount_pence >= -${PAYROLL_ADJUSTMENT_MAX_PENCE} AND amount_pence <= ${PAYROLL_ADJUSTMENT_MAX_PENCE} AND (kind = 'correction' OR amount_pence > 0))`,
    );
    expect(table).toContain("CHECK ((kind = 'correction') = (corrects_payroll_record_id IS NOT NULL))");
  });

  it('segregation of duties is a database CHECK: creator != paid person; decider != creator and != paid person', () => {
    expect(table).toContain(
      'CHECK ((created_by <> staff_user_id) AND (decided_by IS NULL OR (decided_by <> created_by AND decided_by <> staff_user_id)))',
    );
  });

  it('decision and run columns are consistent; only an approved line joins a run; a lock needs a run', () => {
    expect(table).toContain("CHECK (((status = 'pending_approval') = (decided_by IS NULL)) AND ((decided_by IS NULL) = (decided_at IS NULL)))");
    expect(table).toContain("CHECK (((run_id IS NULL) = (included_at IS NULL)) AND (run_id IS NULL OR status = 'approved') AND (locked_at IS NULL OR run_id IS NOT NULL))");
  });

  it('core shape: no foreign key into a workspace table; organisation, workspace and user keys only', () => {
    expect(table).not.toMatch(/REFERENCES core\.(staff_profile|payroll_record|payroll_run)\b/);
    expect(table).toContain('FOREIGN KEY (workspace_id, organisation_id) REFERENCES core.manager_workspace(id, organisation_id)');
    expect(table).toContain('FOREIGN KEY (organisation_id) REFERENCES core.organisation(id) ON DELETE CASCADE');
    for (const c of ['staff_user_id', 'created_by', 'decided_by']) expect(table).toContain(`FOREIGN KEY (${c}) REFERENCES core."user"(id)`);
  });

  it('ENABLE + FORCE RLS and no PUBLIC access, in the same migration', () => {
    expect(security.slice(0, 3)).toEqual([
      'ALTER TABLE core.payroll_adjustment ENABLE ROW LEVEL SECURITY',
      'ALTER TABLE core.payroll_adjustment FORCE ROW LEVEL SECURITY',
      'REVOKE ALL ON TABLE core.payroll_adjustment FROM PUBLIC',
    ]);
  });

  it('every policy binds the tenant AND a non-venue, non-archived workspace manager; staff read only their own APPROVED lines', () => {
    for (const [name, cmd] of [
      ['payroll_adjustment_select', 'SELECT'],
      ['payroll_adjustment_insert', 'INSERT'],
      ['payroll_adjustment_update', 'UPDATE'],
    ] as const) {
      const p = policy(name);
      expect(p).toContain(`AS PERMISSIVE FOR ${cmd} TO PUBLIC`);
      expect(p).toContain(TENANT);
      expect(p).toContain(MANAGER);
    }
    expect(policy('payroll_adjustment_select')).toContain("((staff_user_id = core.current_uid()) AND (status = 'approved'::text))");
    expect(policy('payroll_adjustment_insert')).toContain('(created_by = core.current_uid())');
    expect(policy('payroll_adjustment_insert')).toContain("(status = 'pending_approval'::text) AND (decided_by IS NULL)");
    expect(policy('payroll_adjustment_insert')).toContain('(run_id IS NULL) AND (included_at IS NULL) AND (locked_at IS NULL)');
    expect(security.some((s) => /FOR DELETE/.test(s))).toBe(false);
  });

  it('grants: SELECT + INSERT, UPDATE on the decision and run columns only, never DELETE', () => {
    expect(security).toContain('GRANT SELECT, INSERT ON TABLE core.payroll_adjustment TO crewflow_app');
    expect(security).toContain(`GRANT UPDATE (${PAYROLL_ADJUSTMENT_UPDATABLE_COLUMNS.join(', ')}) ON TABLE core.payroll_adjustment TO crewflow_app`);
    for (const frozen of ['amount_pence', 'kind', 'reason', 'staff_user_id', 'staff_profile_id', 'created_by', 'corrects_payroll_record_id', 'organisation_id', 'workspace_id']) {
      expect(PAYROLL_ADJUSTMENT_UPDATABLE_COLUMNS).not.toContain(frozen);
    }
    expect(security.some((s) => /GRANT .*DELETE/.test(s))).toBe(false);
  });

  it('the guard: lock first, immutable figures, pending -> approved | rejected only, the decision names the session, run stays', () => {
    const g = flat(PAYROLL_ADJUSTMENT_GUARD_FUNCTION_SQL);
    expect(g).toContain('SET search_path = pg_catalog, core');
    expect(g).not.toMatch(/SECURITY DEFINER/);
    expect(g.indexOf('OLD.locked_at IS NOT NULL')).toBeLessThan(g.indexOf('NEW.status IS DISTINCT FROM OLD.status'));
    for (const c of ['amount_pence', 'kind', 'reason', 'staff_user_id', 'created_by', 'corrects_payroll_record_id']) {
      expect(g).toContain(`NEW.${c} IS DISTINCT FROM OLD.${c}`);
    }
    expect(g).toContain("IF NOT (OLD.status = 'pending_approval' AND NEW.status IN ('approved', 'rejected')) THEN");
    expect(g).toContain('IF NEW.decided_by IS DISTINCT FROM core.current_uid() THEN');
    expect(g).toContain('IF OLD.run_id IS NOT NULL AND (NEW.run_id IS DISTINCT FROM OLD.run_id');
    expect(security).toContain('CREATE TRIGGER payroll_adjustment_guard BEFORE UPDATE ON core.payroll_adjustment FOR EACH ROW EXECUTE FUNCTION core.payroll_adjustment_guard()');
  });

  it('third review: ONE authoritative copy from database state (cutover routing), no core fallback once cut over', () => {
    const a = flat(AUTHORITATIVE_COPIES_SQL);
    expect(a).toContain('SELECT s.state INTO cut_state FROM core.hws_cutover_state s WHERE s.workspace_id = NEW.workspace_id;');
    expect(a).toContain("IF cut_state = 'started' OR (cut_state IS DISTINCT FROM 'verified' AND EXISTS (SELECT 1 FROM core.hws_cutover_activation)) THEN");
    expect(a).toContain("copies := CASE WHEN cut_state = 'verified' THEN ARRAY[ws_schema] ELSE ARRAY[ws_schema, 'core'] END;");
    // Every business-copy read in the three guards goes through it.
    for (const fn of [PAYROLL_ADJUSTMENT_GUARD_FUNCTION_SQL, PAYROLL_ADJUSTMENT_INSERT_GUARD_FUNCTION_SQL, PAYROLL_RUN_EVENT_INSERT_GUARD_FUNCTION_SQL]) {
      expect(flat(fn)).toContain(a);
      expect(flat(fn)).not.toContain("ARRAY[ws_schema, 'core'] LOOP");
    }
  });

  it('third review: joining needs the run LIVE prepared in the authoritative copy; locked_at only with a finalised fact', () => {
    const g = flat(PAYROLL_ADJUSTMENT_GUARD_FUNCTION_SQL);
    expect(g).toContain("pg_catalog.format('SELECT r.id, r.status FROM %I.payroll_run r WHERE r.id = $1 AND r.organisation_id = $2 AND r.workspace_id = $3 FOR SHARE OF r', sch)");
    expect(g).toContain("IF run_found IS NULL OR run_status IS DISTINCT FROM 'prepared' THEN");
    expect(g).toContain("IF NEW.locked_at IS NOT NULL AND OLD.locked_at IS NULL AND NOT EXISTS (SELECT 1 FROM core.payroll_run_event e WHERE e.run_id = NEW.run_id AND e.organisation_id = NEW.organisation_id AND e.workspace_id = NEW.workspace_id AND e.event = 'finalised') THEN");
  });

  it('review fix: the guard refuses a run without an `opened` fact of the SAME organisation and workspace, and a finalised run', () => {
    const g = flat(PAYROLL_ADJUSTMENT_GUARD_FUNCTION_SQL);
    expect(g).toContain('IF NEW.run_id IS NOT NULL AND OLD.run_id IS NULL THEN');
    expect(g).toContain("IF NOT EXISTS (SELECT 1 FROM core.payroll_run_event e WHERE e.run_id = NEW.run_id AND e.organisation_id = NEW.organisation_id AND e.workspace_id = NEW.workspace_id AND e.event = 'opened') THEN");
    expect(g).toContain("IF EXISTS (SELECT 1 FROM core.payroll_run_event e WHERE e.run_id = NEW.run_id AND e.organisation_id = NEW.organisation_id AND e.workspace_id = NEW.workspace_id AND e.event = 'finalised') THEN");
  });

  it('review fix: run facts are insert-only, tenant + workspace manager, unique per (organisation, workspace, run, event); records only on finalised', () => {
    expect(table).toContain('CONSTRAINT payroll_run_event_key UNIQUE (organisation_id, workspace_id, run_id, event)');
    expect(table).toContain("CHECK (event IN ('opened', 'finalised'))");
    expect(table).toContain("CHECK (event = 'finalised' OR cardinality(payroll_record_ids) = 0)");
    expect(security).toContain('ALTER TABLE core.payroll_run_event FORCE ROW LEVEL SECURITY');
    expect(policy('payroll_run_event_insert')).toContain('(created_by = core.current_uid())');
    expect(policy('payroll_run_event_select')).toContain(MANAGER);
    expect(security).toContain('GRANT SELECT, INSERT ON TABLE core.payroll_run_event TO crewflow_app');
    expect(security.some((s) => /payroll_run_event AS PERMISSIVE FOR (UPDATE|DELETE)/.test(s) || /GRANT UPDATE .* core\.payroll_run_event/.test(s))).toBe(false);
  });

  it('review fix: the insert guard binds staff_user_id to staff_profile_id in the bound workspace (authoritative copies), fail closed', () => {
    const g = flat(PAYROLL_ADJUSTMENT_INSERT_GUARD_FUNCTION_SQL);
    expect(g).toContain('SET search_path = pg_catalog, core');
    expect(g).not.toMatch(/SECURITY DEFINER/);
    expect(g).toContain("ws_schema text := 'workspace_' || pg_catalog.replace(NEW.workspace_id::text, '-', '')");
    // Before the cutover both copies (workspace schema, core), after it only the workspace schema; never a bare core.staff_profile.
    expect(g).toContain(flat(AUTHORITATIVE_COPIES_SQL));
    expect(g).not.toMatch(/core\.staff_profile/);
    expect(g).toContain("CONTINUE WHEN pg_catalog.to_regclass(pg_catalog.format('%I.staff_profile', sch)) IS NULL;");
    expect(g).toContain("pg_catalog.format('SELECT sp.user_id FROM %I.staff_profile sp WHERE sp.id = $1 AND sp.workspace_id = $2 AND sp.organisation_id = $3', sch)");
    expect(g).toContain('IF prof_user IS DISTINCT FROM NEW.staff_user_id THEN');
    expect(g).toContain('IF NOT prof_found THEN');
    expect(g).toContain('NEW.created_at := pg_catalog.now();');
    expect(security).toContain('CREATE TRIGGER payroll_adjustment_insert_guard BEFORE INSERT ON core.payroll_adjustment FOR EACH ROW EXECUTE FUNCTION core.payroll_adjustment_insert_guard()');
    // Re-review item 4: a correction is bound to an approved record of the SAME staff member in this workspace.
    expect(g).toContain("pg_catalog.format('SELECT pr.id, pr.staff_profile_id, pr.status FROM %I.payroll_record pr WHERE pr.id = $1 AND pr.organisation_id = $2 AND pr.workspace_id = $3', sch)");
    expect(g).toContain("IF rec_id IS NULL OR rec_staff IS DISTINCT FROM NEW.staff_profile_id OR rec_status NOT IN ('approved', 'processing', 'paid') THEN");
  });

  it('re-review item 1: a run fact must match the payroll run (opened = prepared; finalised = finalised with EXACTLY its line set)', () => {
    const g = flat(PAYROLL_RUN_EVENT_INSERT_GUARD_FUNCTION_SQL);
    expect(g).toContain('SET search_path = pg_catalog, core');
    expect(g).not.toMatch(/SECURITY DEFINER/);
    expect(g).toContain('FOREACH sch IN ARRAY copies LOOP');
    expect(g).toContain(flat(AUTHORITATIVE_COPIES_SQL));
    expect(g).toContain('ARRAY(SELECT l.payroll_record_id FROM %I.payroll_run_line l WHERE l.run_id = r.id ORDER BY l.payroll_record_id) FROM %I.payroll_run r WHERE r.id = $1 AND r.organisation_id = $2 AND r.workspace_id = $3 FOR SHARE OF r');
    expect(g).toContain("OR (NEW.event = 'opened' AND run_status IS DISTINCT FROM 'prepared')");
    expect(g).toContain("OR (NEW.event = 'finalised' AND (run_status IS DISTINCT FROM 'finalised' OR run_records IS DISTINCT FROM ARRAY(SELECT x FROM pg_catalog.unnest(NEW.payroll_record_ids) AS x ORDER BY x)))");
    expect(g).toContain("USING ERRCODE = '42501'");
    expect(security).toContain('CREATE TRIGGER payroll_run_event_insert_guard BEFORE INSERT ON core.payroll_run_event FOR EACH ROW EXECUTE FUNCTION core.payroll_run_event_insert_guard()');
  });

  it('grant parity with the reviewed function: UPDATE allow-list = the runtime columns, DELETE and TRUNCATE refused', () => {
    const triggers = security.filter((s) => /^CREATE TRIGGER _payroll_(adjustment|run_event)_grant_parity_/.test(s));
    expect(triggers.map((s) => /CREATE TRIGGER (\S+)/.exec(s)![1]).sort()).toEqual([...PAYROLL_ADJUSTMENT_PARITY_TRIGGERS].sort());
    expect(triggers.find((s) => s.includes('_payroll_adjustment_grant_parity_update'))).toContain(
      `core.owner_login_grant_parity_guard(${PAYROLL_ADJUSTMENT_UPDATABLE_COLUMNS.map((c) => `'${c}'`).join(', ')})`,
    );
    // The parity UPDATE guard sorts before the state guard (PostgreSQL fires same-kind triggers in name order).
    expect('_payroll_adjustment_grant_parity_update' < 'payroll_adjustment_guard').toBe(true);
  });

  it('ownership goes to crewflow (tables and guard functions)', () => {
    expect(PAYROLL_ADJUSTMENT_OWNERSHIP_SQL).toEqual([
      'ALTER TABLE core.payroll_adjustment OWNER TO crewflow',
      'ALTER TABLE core.payroll_run_event OWNER TO crewflow',
      'ALTER FUNCTION core.payroll_adjustment_guard() OWNER TO crewflow',
      'ALTER FUNCTION core.payroll_adjustment_insert_guard() OWNER TO crewflow',
      'ALTER FUNCTION core.payroll_run_event_insert_guard() OWNER TO crewflow',
    ]);
  });

  it('the post-condition reports every difference and accepts the reviewed state', () => {
    const tables = Object.entries(EXPECTED_PAYROLL_ADJUSTMENT_STATE).map(([table_name, st]) => ({ table_name, ...st }));
    const functions = Object.entries(EXPECTED_PAYROLL_ADJUSTMENT_FUNCTIONS).map(([name, state]) => ({ name, state }));
    expect(payrollAdjustmentStateProblems(tables, functions)).toEqual([]);
    expect(payrollAdjustmentStateProblems(tables.slice(1), functions)).toEqual(['core.payroll_adjustment: missing']);
    expect(payrollAdjustmentStateProblems(tables.map((t) => ({ ...t, force: false })), functions)).toHaveLength(2);
    expect(payrollAdjustmentStateProblems(tables, functions.slice(1))).toEqual(['core.payroll_adjustment_guard(): missing']);
  });
});
