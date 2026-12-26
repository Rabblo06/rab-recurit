import { PermissionFlag, PermissionFlagType } from './permission-flags';

/**
 * Role-wide permission categories (owner decision 2026-12-09, §76a). The organisation-level system `ceo` role holds the
 * categories `settings` and `ai` role-wide: a permission whose catalogue row declares one of them reaches every CEO with no
 * per-organisation `role_permission` backfill. Every other key reaches a role only through an explicit `role_permission` row
 * (or a per-user grant).
 *
 * This map mirrors `core.permission.role_wide_category` exactly (permission-catalogue.spec.ts compares them). It is an
 * exhaustive Record on purpose: a new PermissionFlag does not compile until its author decides, and NULL is the default
 * answer. The database refuses a category for money, pay, AI spend and authority keys (RoleWideCategories1786724250000), so
 * a mistake here fails the catalogue spec and the migration, never silently widens access.
 *
 * Never role-wide (owner decisions, §76a): payroll / payslip / pay rates / attendance / offers (money), `ai.settings` (AI
 * spend is money), `manager.manage` (decision 101 / F1), `settings.edit` (W6-E2E-04) and every role / user / privilege key.
 */
export const ROLE_WIDE_CATEGORIES = ['settings', 'ai'] as const;
export type RoleWideCategory = (typeof ROLE_WIDE_CATEGORIES)[number];

export const ROLE_WIDE_CATEGORY: Readonly<Record<PermissionFlagType, RoleWideCategory | null>> = Object.freeze({
  [PermissionFlag.STAFF_VIEW]: null,
  [PermissionFlag.STAFF_CREATE]: null,
  [PermissionFlag.STAFF_EDIT]: null,
  [PermissionFlag.STAFF_DEACTIVATE]: null,
  [PermissionFlag.STAFF_VIEW_SENSITIVE]: null,
  [PermissionFlag.MANAGER_MANAGE]: null,
  [PermissionFlag.USER_MANAGE_PERMISSIONS]: null,
  [PermissionFlag.USER_RESET_PASSWORD]: null,
  [PermissionFlag.VENUE_VIEW]: null,
  [PermissionFlag.VENUE_CREATE]: null,
  [PermissionFlag.VENUE_MANAGER_CREATE]: null,
  [PermissionFlag.VENUE_EDIT]: null,
  [PermissionFlag.SCHEDULE_VIEW]: null,
  [PermissionFlag.SCHEDULE_CREATE]: null,
  [PermissionFlag.SCHEDULE_PUBLISH]: null,
  [PermissionFlag.SCHEDULE_BULK]: null,
  [PermissionFlag.SCHEDULE_OVERRIDE_CONFLICT]: null,
  [PermissionFlag.OFFER_SEND]: null,
  [PermissionFlag.OFFER_WITHDRAW]: null,
  [PermissionFlag.OFFER_RESPOND]: null,
  [PermissionFlag.OFFER_CONFIRM]: null,
  [PermissionFlag.ATTENDANCE_CLOCK]: null,
  [PermissionFlag.ATTENDANCE_VIEW]: null,
  [PermissionFlag.ATTENDANCE_EDIT]: null,
  [PermissionFlag.ATTENDANCE_APPROVE]: null,
  [PermissionFlag.ATTENDANCE_CLOCK_OVERRIDE]: null,
  [PermissionFlag.PAYROLL_VIEW]: null,
  [PermissionFlag.PAYROLL_CALCULATE]: null,
  [PermissionFlag.PAYROLL_APPROVE]: null,
  [PermissionFlag.PAYROLL_MARK_PAID]: null,
  [PermissionFlag.PAYSLIP_VIEW_OWN]: null,
  [PermissionFlag.PAYSLIP_VIEW_ALL]: null,
  [PermissionFlag.REVIEW_CREATE]: null,
  [PermissionFlag.STAFFING_REQUEST_CREATE]: null,
  [PermissionFlag.STAFFING_REQUEST_APPROVE]: null,
  [PermissionFlag.REPORT_VIEW]: null,
  [PermissionFlag.REPORT_EXPORT]: null,
  [PermissionFlag.AUDIT_VIEW]: null,
  [PermissionFlag.SETTINGS_EDIT]: null,
  [PermissionFlag.DASHBOARD_VIEW]: null,
  [PermissionFlag.SETTINGS_VIEW]: 'settings',
  [PermissionFlag.ROLE_VIEW]: null,
  [PermissionFlag.ROLE_MANAGE]: null,
  [PermissionFlag.AI_USE]: 'ai',
  [PermissionFlag.AI_SETTINGS]: null,
  [PermissionFlag.AI_AGENTS_MANAGE]: 'ai',
  [PermissionFlag.STAFF_DOCUMENT_VIEW]: null,
  [PermissionFlag.STAFF_DOCUMENT_MANAGE]: null,
  [PermissionFlag.STAFF_DOCUMENT_CONFIGURE]: null,
  [PermissionFlag.STAFF_DOCUMENT_OWN]: null,
});
