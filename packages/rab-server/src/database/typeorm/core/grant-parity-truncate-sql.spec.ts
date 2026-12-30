import { GrantParityFacts } from './grant-parity-guard-sql';
import {
  BUG023_CHECKED_TRIGGERS,
  BUG023_DOWN_SQL,
  BUG023_PARITY_TRIGGERS_ADDED,
  BUG023_TRUNCATE_TABLES,
  bug023SelfCheckProblems,
  bug023UpSql,
} from './grant-parity-truncate-sql';

/**
 * BUG-023 (SQL-REVIEW §106, owner answer A6 / H60 2026-12-26): the migration's DDL is exactly the owner-approved text, in
 * the approved order. These strings are copied from §106 "up(): verbatim SQL" (without the trailing semicolons).
 */
const APPROVED_UP: readonly string[] = [
  `DROP TRIGGER _report_export_grant_parity_delete ON core."report_export"`,
  `CREATE TRIGGER _report_export_grant_parity_delete BEFORE DELETE ON core."report_export" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _report_export_grant_parity_truncate BEFORE TRUNCATE ON core."report_export" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _email_outbox_grant_parity_truncate BEFORE TRUNCATE ON core."email_outbox" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _host_label_claim_grant_parity_truncate BEFORE TRUNCATE ON core."host_label_claim" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _hws_backfill_checkpoint_grant_parity_truncate BEFORE TRUNCATE ON core."hws_backfill_checkpoint" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _navigation_layout_grant_parity_truncate BEFORE TRUNCATE ON core."navigation_layout" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _oauth_transaction_state_grant_parity_truncate BEFORE TRUNCATE ON core."oauth_transaction_state" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _push_delivery_grant_parity_truncate BEFORE TRUNCATE ON core."push_delivery" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _realtime_event_grant_parity_truncate BEFORE TRUNCATE ON core."realtime_event" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _reserved_host_label_grant_parity_truncate BEFORE TRUNCATE ON core."reserved_host_label" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _shift_staff_review_grant_parity_truncate BEFORE TRUNCATE ON core."shift_staff_review" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _stored_file_grant_parity_truncate BEFORE TRUNCATE ON core."stored_file" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _worker_event_grant_parity_truncate BEFORE TRUNCATE ON core."worker_event" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _workspace_membership_grant_parity_truncate BEFORE TRUNCATE ON core."workspace_membership" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _workspace_schema_registry_grant_parity_truncate BEFORE TRUNCATE ON core."workspace_schema_registry" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _ai_action_proposal_grant_parity_truncate BEFORE TRUNCATE ON core."ai_action_proposal" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _ai_agent_grant_parity_truncate BEFORE TRUNCATE ON core."ai_agent" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _ai_agent_event_grant_parity_truncate BEFORE TRUNCATE ON core."ai_agent_event" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _ai_agent_trigger_grant_parity_truncate BEFORE TRUNCATE ON core."ai_agent_trigger" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _ai_conversation_grant_parity_truncate BEFORE TRUNCATE ON core."ai_conversation" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _ai_input_request_grant_parity_truncate BEFORE TRUNCATE ON core."ai_input_request" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _ai_message_grant_parity_truncate BEFORE TRUNCATE ON core."ai_message" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _ai_skill_grant_parity_truncate BEFORE TRUNCATE ON core."ai_skill" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _ai_usage_grant_parity_truncate BEFORE TRUNCATE ON core."ai_usage" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _ai_usage_daily_grant_parity_truncate BEFORE TRUNCATE ON core."ai_usage_daily" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _organisation_ai_assistant_grant_parity_truncate BEFORE TRUNCATE ON core."organisation_ai_assistant" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _organisation_ai_instruction_grant_parity_truncate BEFORE TRUNCATE ON core."organisation_ai_instruction" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _organisation_ai_model_policy_grant_parity_truncate BEFORE TRUNCATE ON core."organisation_ai_model_policy" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _organisation_ai_model_preference_grant_parity_truncate BEFORE TRUNCATE ON core."organisation_ai_model_preference" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  `CREATE TRIGGER _organisation_ai_setting_grant_parity_truncate BEFORE TRUNCATE ON core."organisation_ai_setting" FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
];

const APPROVED_DOWN_TAIL: readonly string[] = [
  `DROP TRIGGER IF EXISTS _report_export_grant_parity_delete ON core."report_export"`,
  `CREATE TRIGGER _report_export_grant_parity_delete BEFORE DELETE ON core."report_export" FOR EACH ROW EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
];

const fact = (tbl: string, patch: Partial<GrantParityFacts> = {}): GrantParityFacts => ({
  tbl,
  owner: 'crewflow',
  app_insert: true,
  app_any_insert: true,
  app_update: false,
  app_delete: false,
  app_truncate: false,
  updatable_columns: [],
  column_count: 5,
  ...patch,
});
const facts = () => BUG023_TRUNCATE_TABLES.map((t) => fact(t));

describe('BUG-023 grant-parity TRUNCATE guards and the statement-level report_export DELETE guard (SQL-REVIEW §106)', () => {
  it('up() is exactly the approved DDL, in the approved order (Parts A, B and C)', () => {
    expect(bug023UpSql(facts())).toEqual(APPROVED_UP);
  });

  it('covers 29 tables: report_export, the 13 Part B tables and the 15 AI tables; workspace_schema_migration is not one', () => {
    expect(BUG023_TRUNCATE_TABLES).toHaveLength(29);
    expect(new Set(BUG023_TRUNCATE_TABLES).size).toBe(29);
    expect(BUG023_TRUNCATE_TABLES).not.toContain('workspace_schema_migration');
    expect(BUG023_TRUNCATE_TABLES).not.toContain('notification_inbox_revision'); // Part D is BUG-024, its own review
    expect(BUG023_PARITY_TRIGGERS_ADDED).toEqual(BUG023_TRUNCATE_TABLES.map((t) => `_${t}_grant_parity_truncate`));
    expect(BUG023_CHECKED_TRIGGERS).toEqual(['_report_export_grant_parity_delete', ...BUG023_PARITY_TRIGGERS_ADDED]);
  });

  it('down() drops the 29 TRUNCATE guards and puts the report_export DELETE guard back to FOR EACH ROW', () => {
    expect(BUG023_DOWN_SQL).toEqual([
      ...BUG023_TRUNCATE_TABLES.map((t) => `DROP TRIGGER IF EXISTS _${t}_grant_parity_truncate ON core."${t}"`),
      ...APPROVED_DOWN_TAIL,
    ]);
  });

  it.each<[string, Partial<GrantParityFacts>, RegExp]>([
    ['crewflow_app holds TRUNCATE on an AI table', { app_truncate: true }, /holds TRUNCATE; review the parity list/],
    ['a table owned by another role', { owner: 'rab_secure_owner' }, /is owned by rab_secure_owner, not crewflow/],
  ])('refuses before anything runs when %s (review the list, never silently guard)', (_label, patch, message) => {
    const f = facts().map((x) => (x.tbl === 'ai_skill' ? { ...x, ...patch } : x));
    expect(() => bug023UpSql(f)).toThrow(message);
  });

  it('refuses when crewflow_app holds DELETE on report_export, or a table is missing', () => {
    expect(() => bug023UpSql(facts().map((x) => (x.tbl === 'report_export' ? { ...x, app_delete: true } : x)))).toThrow(/holds DELETE/);
    expect(() => bug023UpSql(facts().filter((x) => x.tbl !== 'stored_file'))).toThrow(/core\.stored_file is missing/);
  });

  describe('self-check', () => {
    const good = () => [
      { tbl: 'report_export', trg: '_report_export_grant_parity_delete', tgtype: 10, enabled: 'O', fn: 'core.owner_login_grant_parity_guard()', nargs: 0 },
      ...BUG023_TRUNCATE_TABLES.map((t) => ({ tbl: t, trg: `_${t}_grant_parity_truncate`, tgtype: 34, enabled: 'O', fn: 'core.owner_login_grant_parity_guard()', nargs: 0 })),
    ];

    it('passes on the expected end state', () => {
      expect(bug023SelfCheckProblems(good())).toEqual([]);
    });

    it('refuses a row-level DELETE guard left in place, a disabled or missing trigger, and another function', () => {
      const rowLevel = good().map((r) => (r.trg === '_report_export_grant_parity_delete' ? { ...r, tgtype: 11 } : r));
      expect(bug023SelfCheckProblems(rowLevel).join()).toMatch(/_report_export_grant_parity_delete tbl=report_export tgtype=11/);
      const disabled = good().map((r) => (r.tbl === 'ai_usage' ? { ...r, enabled: 'D' } : r));
      expect(bug023SelfCheckProblems(disabled).join()).toMatch(/_ai_usage_grant_parity_truncate .*enabled=D/);
      expect(bug023SelfCheckProblems(good().filter((r) => r.tbl !== 'stored_file')).join()).toMatch(/_stored_file_grant_parity_truncate found 0 time/);
      const other = good().map((r) => (r.tbl === 'ai_skill' ? { ...r, fn: 'core.something_else()' } : r));
      expect(bug023SelfCheckProblems(other).join()).toMatch(/_ai_skill_grant_parity_truncate .*fn=core\.something_else\(\)/);
    });

    it('refuses a duplicated trigger, a trigger with arguments, one on the wrong table, and an extra row', () => {
      const all = good();
      const dup = [...all, all.find((r) => r.tbl === 'ai_usage')!];
      expect(bug023SelfCheckProblems(dup).join()).toMatch(/_ai_usage_grant_parity_truncate found 2 time/);
      const withArgs = all.map((r) => (r.tbl === 'shift_staff_review' ? { ...r, nargs: 1 } : r));
      expect(bug023SelfCheckProblems(withArgs).join()).toMatch(/_shift_staff_review_grant_parity_truncate .*nargs=1/);
      const wrongTable = all.map((r) => (r.tbl === 'ai_message' ? { ...r, tbl: 'ai_conversation' } : r));
      expect(bug023SelfCheckProblems(wrongTable).join()).toMatch(/_ai_message_grant_parity_truncate tbl=ai_conversation/);
      const extra = [...all, { ...all[1]!, trg: '_stray_grant_parity_truncate' }];
      expect(bug023SelfCheckProblems(extra)).toEqual(['expected 30 triggers, found 31']);
    });
  });
});
