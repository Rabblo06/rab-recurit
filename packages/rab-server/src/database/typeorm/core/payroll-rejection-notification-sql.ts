import { NOTIFICATION_TYPES_AFTER_1786723410000 } from './report-export-sql';

/**
 * Owner decision 6 (PayrollRejectionNotificationTypes1786724320000): the two notices of a rejected payroll record. The
 * BEFORE list is main's latest widened CHECK (ReportExport1786723410000), imported, never copied, so no value already
 * allowed on main can be dropped (the #340 review's HIGH finding was exactly that kind of drop).
 */
export const PAYROLL_REJECTION_NOTIFICATION_TYPES: readonly string[] = Object.freeze(['payroll_record_rejected', 'payroll_hours_rechecked']);
export const NOTIFICATION_TYPES_BEFORE_1786724320000: readonly string[] = NOTIFICATION_TYPES_AFTER_1786723410000;
export const NOTIFICATION_TYPES_AFTER_1786724320000: readonly string[] = Object.freeze([
  ...NOTIFICATION_TYPES_BEFORE_1786724320000,
  ...PAYROLL_REJECTION_NOTIFICATION_TYPES,
]);

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

export const NOTIFICATION_PREFERENCE_TYPE_DROP_SQL_1786724320000 =
  'ALTER TABLE core.notification_preference DROP CONSTRAINT notification_preference_notification_type_check';

/** The CHECK rebuilt from one of the two frozen lists above (constants of this file; no request or row data). */
export function notificationPreferenceTypeAddSql1786724320000(types: readonly string[]): string {
  // sql-injection-reviewed: the only interpolation is one of the frozen constant lists of this file.
  return `ALTER TABLE core.notification_preference ADD CONSTRAINT notification_preference_notification_type_check CHECK (notification_type IN (${list(types)}))`;
}
