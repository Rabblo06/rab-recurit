/**
 * #432 (owner requirement with the SQL-REVIEW §85.9 approval, 2026-12-19): a start-up check that BOTH outbox enqueue
 * triggers exist and are enabled, failing closed like the posture and dispatch-trigger checks. Without them a committed
 * security audit row gets no pending row, so a lost live copy would never be shipped — silently. Run by
 * runDatabaseBootGates (database-boot-gates.ts) after the gates proved no migration is pending, so
 * AuditShipOutbox1786724400000 is applied and both triggers must be there.
 *
 * Refused (gate `audit-ship-triggers`): the pending table missing, a trigger missing, not ENABLED in origin mode ('O':
 * `ALTER TABLE ... DISABLE TRIGGER` gives 'D', `ENABLE REPLICA TRIGGER` gives 'R' and would not fire for normal sessions),
 * bound to another function, or with another type than AFTER INSERT FOR EACH ROW; and (SQL-REVIEW §85.9a item 2, owner
 * addition 2026-12-20) any other change to a trigger's full definition: `def=` is the md5 the semantic posture golden
 * computes for the same trigger (semantic-posture.ts SEMANTIC_OBJECT_SQL, the trigger branch, with the schema fixed to
 * core): tgtype, the UPDATE OF columns, the WHEN clause as pg_get_triggerdef prints it (whitespace-normalised, the core.
 * qualifier removed), DEFERRABLE / INITIALLY DEFERRED, the arguments and the transition-table names. So a re-created
 * trigger with another WHEN refuses boot. The expected hashes equal the pg16 / pg17 / pg18 golden lines (unit-tested).
 * Catalog read only (pg_catalog), one statement. Not part of the approved migration SQL: a read-only check added with the
 * build.
 */
export const AUDIT_SHIP_TRIGGER_GATE_SQL = `
SELECT pg_catalog.to_regclass('core.audit_ship_pending') IS NOT NULL AS pending_table,
       COALESCE((SELECT pg_catalog.string_agg(c.relname || '.' || t.tgname || ':' || t.tgenabled::text || ':' || t.tgtype::text || ':'
                                              || n.nspname || '.' || p.proname || ':def=' || pg_catalog.md5(t.tgtype::text
              || '|' || coalesce((SELECT pg_catalog.string_agg(a.attname::text, ',' ORDER BY a.attname::text) FROM pg_catalog.pg_attribute a
                                   WHERE a.attrelid = t.tgrelid AND a.attnum = ANY (t.tgattr::pg_catalog.int2[])), '-')
              || '|' || CASE WHEN t.tgqual IS NULL THEN '-' ELSE coalesce(pg_catalog.regexp_replace(pg_catalog.regexp_replace(
                   pg_catalog.substring(pg_catalog.pg_get_triggerdef(t.oid), ' WHEN \\((.*)\\) EXECUTE (FUNCTION|PROCEDURE) '),
                   '\\s+', ' ', 'g'), '(^|[^[:alnum:]_.$"])' || 'core' || '\\.', '\\1', 'g'), '?') END
              || '|' || t.tgdeferrable::text || '|' || t.tginitdeferred::text || '|' || pg_catalog.encode(t.tgargs, 'hex')
              || '|' || coalesce(t.tgoldtable::text, '-') || '|' || coalesce(t.tgnewtable::text, '-')), ',' ORDER BY c.relname, t.tgname)
                   FROM pg_catalog.pg_trigger t
                   JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
                   JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
                   JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
                  WHERE c.relnamespace = 'core'::regnamespace AND NOT t.tgisinternal
                    AND t.tgname IN ('audit_log_ship_enqueue', 'login_history_ship_enqueue')), '') AS triggers`;

/**
 * tgtype 5 = ROW (1) + INSERT (4), AFTER (no BEFORE bit); enabled 'O' = fires in origin (normal) sessions; def= = the
 * semantic golden's md5 for the trigger (identical in the pg16, pg17 and pg18 goldens; the unit spec compares them).
 */
export const AUDIT_SHIP_TRIGGER_DEFS = {
  audit_log_ship_enqueue: 'c0c9cbb0d5d450d27f7840cc2fb3be8a',
  login_history_ship_enqueue: '82b1eb08c457798b23de2f03729b7116',
} as const;
export const AUDIT_SHIP_EXPECTED_TRIGGERS = [
  `audit_log.audit_log_ship_enqueue:O:5:core.audit_ship_enqueue_audit_row:def=${AUDIT_SHIP_TRIGGER_DEFS.audit_log_ship_enqueue}`,
  `login_history.login_history_ship_enqueue:O:5:core.audit_ship_enqueue_login_failed:def=${AUDIT_SHIP_TRIGGER_DEFS.login_history_ship_enqueue}`,
].join(',');

/** Every problem; empty = both enqueue triggers present and enabled. A read that returns nothing is a problem (fail closed). */
export async function auditShipTriggerProblems(query: (sql: string) => Promise<Array<Record<string, unknown>>>): Promise<string[]> {
  const [row] = await query(AUDIT_SHIP_TRIGGER_GATE_SQL);
  if (!row) return ['the audit-ship trigger check returned no row'];
  const problems: string[] = [];
  if (row.pending_table !== true) problems.push('core.audit_ship_pending does not exist (migration AuditShipOutbox1786724400000 missing)');
  if (row.triggers !== AUDIT_SHIP_EXPECTED_TRIGGERS) {
    problems.push(`the audit-ship enqueue triggers are not exactly as reviewed: expected "${AUDIT_SHIP_EXPECTED_TRIGGERS}", found "${String(row.triggers ?? '')}"`);
  }
  return problems;
}
