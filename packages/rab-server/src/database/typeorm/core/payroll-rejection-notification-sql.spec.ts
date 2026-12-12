import { NotificationType } from '@rab/shared';

import {
  NOTIFICATION_PREFERENCE_TYPE_DROP_SQL_1786724320000,
  NOTIFICATION_TYPES_AFTER_1786724320000,
  NOTIFICATION_TYPES_BEFORE_1786724320000,
  notificationPreferenceTypeAddSql1786724320000,
  PAYROLL_REJECTION_NOTIFICATION_TYPES,
} from './payroll-rejection-notification-sql';
import { NOTIFICATION_TYPES_AFTER_1786723410000, notificationTypeCheckIs } from './report-export-sql';

/**
 * PayrollRejectionNotificationTypes1786724320000 (owner decision 6): built on main's latest CHECK list (imported, never
 * copied), so no value main already allows can be dropped. Behaviour after all migrations:
 * notification-preference-types.integration.spec.ts.
 */
const deparsed = (values: readonly string[]) => `CHECK ((notification_type = ANY (ARRAY[${values.map((v) => `'${v}'::text`).join(', ')}])))`;

describe('PayrollRejectionNotificationTypes1786724320000 notification type CHECK (static)', () => {
  it('BEFORE is the ReportExport list itself and keeps every earlier value', () => {
    expect(NOTIFICATION_TYPES_BEFORE_1786724320000).toBe(NOTIFICATION_TYPES_AFTER_1786723410000);
    for (const kept of ['staff_document_expiring', 'report_export_ready', 'payslip_available']) expect(NOTIFICATION_TYPES_BEFORE_1786724320000).toContain(kept);
    for (const added of PAYROLL_REJECTION_NOTIFICATION_TYPES) expect(NOTIFICATION_TYPES_BEFORE_1786724320000).not.toContain(added);
  });

  it('AFTER is exactly BEFORE plus the two rejection notices, frozen', () => {
    expect(PAYROLL_REJECTION_NOTIFICATION_TYPES).toEqual([NotificationType.PAYROLL_RECORD_REJECTED, NotificationType.PAYROLL_HOURS_RECHECKED]);
    expect(NOTIFICATION_TYPES_AFTER_1786724320000).toEqual([...NOTIFICATION_TYPES_BEFORE_1786724320000, ...PAYROLL_REJECTION_NOTIFICATION_TYPES]);
    expect(Object.isFrozen(NOTIFICATION_TYPES_AFTER_1786724320000)).toBe(true);
  });

  it('AFTER (the latest widened CHECK) holds exactly every NotificationType: none missing, none extra', () => {
    expect([...NOTIFICATION_TYPES_AFTER_1786724320000].sort()).toEqual(Object.values(NotificationType).sort());
  });

  it('the statements: one DROP of the named CHECK, and an ADD that lists exactly the given values', () => {
    expect(NOTIFICATION_PREFERENCE_TYPE_DROP_SQL_1786724320000).toBe(
      'ALTER TABLE core.notification_preference DROP CONSTRAINT notification_preference_notification_type_check',
    );
    const add = notificationPreferenceTypeAddSql1786724320000(NOTIFICATION_TYPES_AFTER_1786724320000);
    expect(add.startsWith('ALTER TABLE core.notification_preference ADD CONSTRAINT notification_preference_notification_type_check CHECK (notification_type IN (')).toBe(true);
    expect(add).toContain(`'payroll_record_rejected', 'payroll_hours_rechecked'))`);
    expect(add.match(/'[a-z0-9_]+'/g)).toEqual(NOTIFICATION_TYPES_AFTER_1786724320000.map((v) => `'${v}'`));
  });

  it('the pre-check refuses the old (pre-StaffDocument / pre-ReportExport) list the stale branch carried', () => {
    const stale = NOTIFICATION_TYPES_BEFORE_1786724320000.filter((v) => v !== 'staff_document_expiring' && v !== 'report_export_ready');
    expect(notificationTypeCheckIs(deparsed(stale), NOTIFICATION_TYPES_BEFORE_1786724320000)).toBe(false);
    expect(notificationTypeCheckIs(deparsed(NOTIFICATION_TYPES_BEFORE_1786724320000), NOTIFICATION_TYPES_BEFORE_1786724320000)).toBe(true);
    expect(notificationTypeCheckIs(deparsed(NOTIFICATION_TYPES_AFTER_1786724320000), NOTIFICATION_TYPES_BEFORE_1786724320000)).toBe(false);
  });
});
