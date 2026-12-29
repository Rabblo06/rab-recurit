import { SEMANTIC_GOLDEN_PG16 } from '../posture-drift/semantic-golden.pg16';
import { SEMANTIC_GOLDEN_PG17 } from '../posture-drift/semantic-golden.pg17';
import { SEMANTIC_GOLDEN_PG18 } from '../posture-drift/semantic-golden.pg18';
import { AUDIT_SHIP_EXPECTED_TRIGGERS, AUDIT_SHIP_TRIGGER_DEFS, AUDIT_SHIP_TRIGGER_GATE_SQL, auditShipTriggerProblems } from './audit-ship-trigger-gate';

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
    ['the audit_log trigger with another definition (e.g. WHEN changed)', { pending_table: true, triggers: AUDIT_SHIP_EXPECTED_TRIGGERS.replace(AUDIT_SHIP_TRIGGER_DEFS.audit_log_ship_enqueue, '0'.repeat(32)) }],
    ['the login_history trigger with another definition (e.g. WHEN changed)', { pending_table: true, triggers: AUDIT_SHIP_EXPECTED_TRIGGERS.replace(AUDIT_SHIP_TRIGGER_DEFS.login_history_ship_enqueue, '0'.repeat(32)) }],
    ['the definition hash missing', { pending_table: true, triggers: AUDIT_SHIP_EXPECTED_TRIGGERS.replace(/:def=[0-9a-f]{32}/g, '') }],
  ])('refuses: %s', async (_label, row) => {
    expect((await auditShipTriggerProblems(fake(row))).length).toBeGreaterThan(0);
  });

  // §85.9a item 2: the gate's def= is the semantic golden's trigger hash, so the expected values must equal the reviewed
  // golden line of each trigger on every supported major (the per-major goldens agree; a divergence fails here).
  it.each([
    ['16', SEMANTIC_GOLDEN_PG16],
    ['17', SEMANTIC_GOLDEN_PG17],
    ['18', SEMANTIC_GOLDEN_PG18],
  ] as Array<[string, readonly string[]]>)('the expected definition hashes equal the PostgreSQL %s semantic golden', (_major, golden) => {
    expect(golden.filter((l) => /^trigger\|(audit_log|login_history)\|[a-z_]+_ship_enqueue\|/.test(l))).toEqual([
      `trigger|audit_log|audit_log_ship_enqueue|enabled=O|core.audit_ship_enqueue_audit_row()|def=${AUDIT_SHIP_TRIGGER_DEFS.audit_log_ship_enqueue}`,
      `trigger|login_history|login_history_ship_enqueue|enabled=O|core.audit_ship_enqueue_login_failed()|def=${AUDIT_SHIP_TRIGGER_DEFS.login_history_ship_enqueue}`,
    ]);
  });

  it('the gate query computes def= with the semantic posture trigger expression (schema fixed to core), read-only on pg_catalog', () => {
    expect(AUDIT_SHIP_TRIGGER_GATE_SQL).toContain("':def=' || pg_catalog.md5(t.tgtype::text");
    expect(AUDIT_SHIP_TRIGGER_GATE_SQL).toContain('pg_catalog.pg_get_triggerdef(t.oid)');
    expect(AUDIT_SHIP_TRIGGER_GATE_SQL.trim().startsWith('SELECT ')).toBe(true);
    expect(AUDIT_SHIP_TRIGGER_GATE_SQL).not.toMatch(/\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|GRANT|SET)\b/);
  });
});
