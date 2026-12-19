import { AUDIT_SHIP_EXPECTED_TRIGGERS, AUDIT_SHIP_TRIGGER_GATE_SQL, auditShipTriggerProblems } from './audit-ship-trigger-gate';

/**
 * #432 start-up check (owner requirement with SQL-REVIEW §85.9): both outbox enqueue triggers present and ENABLED, else
 * the boot gate refuses. The real catalog read runs in audit-ship-outbox.integration.spec.ts (rab-server, against the
 * migrated test database, including a DISABLEd trigger).
 */
const fake = (row: Record<string, unknown> | undefined) => async (sql: string) => {
  expect(sql).toBe(AUDIT_SHIP_TRIGGER_GATE_SQL);
  return row ? [row] : [];
};

describe('audit-ship trigger boot gate', () => {
  it('passes when the table exists and both triggers are enabled and bound as reviewed', async () => {
    expect(await auditShipTriggerProblems(fake({ pending_table: true, triggers: AUDIT_SHIP_EXPECTED_TRIGGERS }))).toEqual([]);
  });

  it.each<[string, Record<string, unknown> | undefined]>([
    ['no row at all (fail closed)', undefined],
    ['the pending table missing', { pending_table: false, triggers: AUDIT_SHIP_EXPECTED_TRIGGERS }],
    ['the audit_log trigger DISABLEd', { pending_table: true, triggers: AUDIT_SHIP_EXPECTED_TRIGGERS.replace('audit_log_ship_enqueue:O', 'audit_log_ship_enqueue:D') }],
    ['the login_history trigger set to fire only on replicas', { pending_table: true, triggers: AUDIT_SHIP_EXPECTED_TRIGGERS.replace('login_history_ship_enqueue:O', 'login_history_ship_enqueue:R') }],
    ['the login_history trigger dropped', { pending_table: true, triggers: AUDIT_SHIP_EXPECTED_TRIGGERS.split(',')[0] }],
    ['both dropped', { pending_table: true, triggers: '' }],
    ['a trigger re-pointed at another function', { pending_table: true, triggers: AUDIT_SHIP_EXPECTED_TRIGGERS.replace('core.audit_ship_enqueue_audit_row', 'public.audit_ship_enqueue_audit_row') }],
    ['a trigger changed to BEFORE INSERT', { pending_table: true, triggers: AUDIT_SHIP_EXPECTED_TRIGGERS.replace(':O:5:core.audit_ship_enqueue_audit_row', ':O:7:core.audit_ship_enqueue_audit_row') }],
  ])('refuses: %s', async (_label, row) => {
    expect((await auditShipTriggerProblems(fake(row))).length).toBeGreaterThan(0);
  });
});
