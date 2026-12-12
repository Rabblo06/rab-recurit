import { NotificationType } from '@rab/shared';

import { NOTIFICATION_TYPES_AFTER_1786722300000 } from './staff-document-sql';
import {
  NOTIFICATION_TYPES_AFTER_1786723410000,
  NOTIFICATION_TYPES_BEFORE_1786723410000,
  notificationTypeCheckIs,
  notificationTypeCheckValues,
} from './report-export-sql';

/**
 * #340 review (HIGH): ReportExport1786723410000's preference CHECK is built on main's list (StaffDocumentSchema1786722300000),
 * never a copy, and is compared EXACTLY before and after. Behaviour after all migrations:
 * notification-preference-types.integration.spec.ts.
 */
const deparsed = (values: readonly string[]) => `CHECK ((notification_type = ANY (ARRAY[${values.map((v) => `'${v}'::text`).join(', ')}])))`;

describe('ReportExport1786723410000 notification type CHECK (static)', () => {
  it('BEFORE is the StaffDocument list itself (imported, not copied) and keeps staff_document_expiring', () => {
    expect(NOTIFICATION_TYPES_BEFORE_1786723410000).toBe(NOTIFICATION_TYPES_AFTER_1786722300000);
    expect(NOTIFICATION_TYPES_BEFORE_1786723410000).toContain('staff_document_expiring');
    expect(NOTIFICATION_TYPES_BEFORE_1786723410000).not.toContain('report_export_ready');
  });

  it('AFTER is exactly BEFORE plus report_export_ready', () => {
    expect(NOTIFICATION_TYPES_AFTER_1786723410000).toEqual([...NOTIFICATION_TYPES_BEFORE_1786723410000, 'report_export_ready']);
    expect(Object.isFrozen(NOTIFICATION_TYPES_AFTER_1786723410000)).toBe(true);
  });

  it('AFTER holds exactly every NotificationType that existed at this migration (the latest list: payroll-rejection-notification-sql.spec.ts)', () => {
    const later = [NotificationType.PAYROLL_RECORD_REJECTED, NotificationType.PAYROLL_HOURS_RECHECKED] as string[];
    expect([...NOTIFICATION_TYPES_AFTER_1786723410000].sort()).toEqual(Object.values(NotificationType).filter((v) => !later.includes(v)).sort());
  });

  it('parses the deparsed CHECK (as PostgreSQL 16 / 18 print it) and compares exactly', () => {
    const def = deparsed(NOTIFICATION_TYPES_AFTER_1786723410000);
    expect(notificationTypeCheckValues(def)).toEqual([...NOTIFICATION_TYPES_AFTER_1786723410000]);
    expect(notificationTypeCheckIs(def, NOTIFICATION_TYPES_AFTER_1786723410000)).toBe(true);
    expect(notificationTypeCheckIs(def, NOTIFICATION_TYPES_BEFORE_1786723410000)).toBe(false);
    expect(notificationTypeCheckIs(deparsed(NOTIFICATION_TYPES_BEFORE_1786723410000), NOTIFICATION_TYPES_BEFORE_1786723410000)).toBe(true);
  });

  it('refuses a missing value, an extra value, another order and any other shape', () => {
    const before = NOTIFICATION_TYPES_BEFORE_1786723410000;
    // The pre-Lane-D list the review caught (staff_document_expiring missing) is not BEFORE.
    expect(notificationTypeCheckIs(deparsed(before.filter((v) => v !== 'staff_document_expiring')), before)).toBe(false);
    expect(notificationTypeCheckIs(deparsed([...before, 'extra_type']), before)).toBe(false);
    expect(notificationTypeCheckIs(deparsed([...before].reverse()), before)).toBe(false);
    expect(notificationTypeCheckValues(undefined)).toBeNull();
    expect(notificationTypeCheckValues(`CHECK ((other_column = ANY (ARRAY['offer_sent'::text])))`)).toBeNull();
    expect(notificationTypeCheckValues(`CHECK (((notification_type = ANY (ARRAY['offer_sent'::text])) OR true))`)).toBeNull();
    expect(notificationTypeCheckValues(`CHECK ((notification_type = ANY (ARRAY['offer_sent'::character varying])))`)).toBeNull();
  });
});
