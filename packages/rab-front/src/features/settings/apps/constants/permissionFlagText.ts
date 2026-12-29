import { PermissionFlag, type PermissionFlagType } from '@rab/shared';

/**
 * Settings → Apps → Standard → Permission flags (owner H80 item 5: match the demo): a friendly name and a one-line
 * description per flag, instead of the raw key. Display text only. The server lists the flags and says which ones the
 * caller holds (`allowed`); a flag missing here shows its key and the server's description, never a guessed name.
 */
export const PERMISSION_FLAG_TEXT: Record<PermissionFlagType, readonly [name: string, description: string]> = {
  [PermissionFlag.STAFF_VIEW]: ['Staff', 'See staff profiles'],
  [PermissionFlag.STAFF_CREATE]: ['Add staff', 'Add new staff members'],
  [PermissionFlag.STAFF_EDIT]: ['Edit staff', 'Change staff profiles'],
  [PermissionFlag.STAFF_DEACTIVATE]: ['Deactivate staff', 'Turn staff accounts off'],
  [PermissionFlag.STAFF_VIEW_SENSITIVE]: ['Sensitive staff details', 'See bank, tax and contact details'],
  [PermissionFlag.MANAGER_MANAGE]: ['Managers', 'Add and manage managers'],
  [PermissionFlag.USER_MANAGE_PERMISSIONS]: ['User permissions', 'Change what a user can do'],
  [PermissionFlag.USER_RESET_PASSWORD]: ['Reset passwords', 'Send a user a password reset'],
  [PermissionFlag.VENUE_VIEW]: ['Venues', 'See venues'],
  [PermissionFlag.VENUE_CREATE]: ['Add venues', 'Create new venues'],
  [PermissionFlag.VENUE_MANAGER_CREATE]: ['Venue managers', 'Add venue managers to your workspace'],
  [PermissionFlag.VENUE_EDIT]: ['Edit venues', 'Change venue details'],
  [PermissionFlag.SCHEDULE_VIEW]: ['Shifts', 'See the schedule'],
  [PermissionFlag.SCHEDULE_CREATE]: ['Create shifts', 'Add shifts to the schedule'],
  [PermissionFlag.SCHEDULE_PUBLISH]: ['Publish shifts', 'Make shifts visible to staff'],
  [PermissionFlag.SCHEDULE_BULK]: ['Bulk shifts', 'Create or change many shifts at once'],
  [PermissionFlag.SCHEDULE_OVERRIDE_CONFLICT]: ['Override conflicts', 'Book a shift despite a conflict'],
  [PermissionFlag.OFFER_SEND]: ['Offers', 'Send shift offers'],
  [PermissionFlag.OFFER_WITHDRAW]: ['Withdraw offers', 'Take back a sent offer'],
  [PermissionFlag.OFFER_RESPOND]: ['Respond to offers', 'Accept or decline own offers'],
  [PermissionFlag.OFFER_CONFIRM]: ['Confirm offers', 'Confirm an accepted offer'],
  [PermissionFlag.ATTENDANCE_CLOCK]: ['Clock in and out', 'Record own start and end times'],
  [PermissionFlag.ATTENDANCE_VIEW]: ['Attendance', 'See time records'],
  [PermissionFlag.ATTENDANCE_EDIT]: ['Edit attendance', 'Correct time records'],
  [PermissionFlag.ATTENDANCE_APPROVE]: ['Approve attendance', 'Review time records'],
  [PermissionFlag.ATTENDANCE_CLOCK_OVERRIDE]: ['Clock for others', 'Clock a staff member in or out'],
  [PermissionFlag.PAYROLL_VIEW]: ['Payroll', 'See payroll records'],
  [PermissionFlag.PAYROLL_CALCULATE]: ['Calculate payroll', 'Prepare staff payments'],
  [PermissionFlag.PAYROLL_APPROVE]: ['Approve payroll', 'Approve prepared payments'],
  [PermissionFlag.PAYROLL_MARK_PAID]: ['Mark as paid', 'Record that payments were made'],
  [PermissionFlag.PAYSLIP_VIEW_OWN]: ['Own payslips', 'See own payslips'],
  [PermissionFlag.PAYSLIP_VIEW_ALL]: ['All payslips', 'See every staff payslip'],
  [PermissionFlag.REVIEW_CREATE]: ['Reviews', 'Review staff after a shift'],
  [PermissionFlag.STAFFING_REQUEST_CREATE]: ['Staffing requests', 'Ask for staff for a venue'],
  [PermissionFlag.STAFFING_REQUEST_APPROVE]: ['Approve requests', 'Approve staffing requests'],
  [PermissionFlag.REPORT_VIEW]: ['Reports', 'See reports'],
  [PermissionFlag.REPORT_EXPORT]: ['Export CSV', 'Download records as CSV'],
  [PermissionFlag.AUDIT_VIEW]: ['Audit log', 'See who changed what'],
  [PermissionFlag.SETTINGS_EDIT]: ['Workspace', 'Manage workspace preferences'],
  [PermissionFlag.DASHBOARD_VIEW]: ['Dashboard', 'See the dashboard'],
  [PermissionFlag.SETTINGS_VIEW]: ['Settings', 'See workspace settings'],
  [PermissionFlag.ROLE_VIEW]: ['Roles', 'See member roles'],
  [PermissionFlag.ROLE_MANAGE]: ['Manage roles', 'Manage member access'],
  [PermissionFlag.AI_USE]: ['Workspace AI', 'Use the assistant'],
  [PermissionFlag.AI_SETTINGS]: ['AI settings', 'Configure the assistant'],
  [PermissionFlag.AI_AGENTS_MANAGE]: ['AI agents', 'Define AI agents'],
  [PermissionFlag.STAFF_DOCUMENT_VIEW]: ['Files', 'See staff documents'],
  [PermissionFlag.STAFF_DOCUMENT_MANAGE]: ['Manage files', 'Upload workspace documents'],
  [PermissionFlag.STAFF_DOCUMENT_CONFIGURE]: ['Required documents', 'Choose which documents staff need'],
  [PermissionFlag.STAFF_DOCUMENT_OWN]: ['Own documents', 'See and upload own documents'],
};

/** The flag's friendly name and description; an unknown key keeps its key and the server's own description. */
export function permissionFlagText(key: string, serverDescription: string | null): { name: string; description: string } {
  const text = Object.prototype.hasOwnProperty.call(PERMISSION_FLAG_TEXT, key) ? PERMISSION_FLAG_TEXT[key as PermissionFlagType] : undefined;
  return text ? { name: text[0], description: text[1] } : { name: key, description: serverDescription ?? '' };
}
