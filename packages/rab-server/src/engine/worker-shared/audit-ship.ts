/**
 * The Worker's entry point for the durable audit-ship sweep (#432, rab-worker/src/core/audit-ship/audit-ship-sweep.ts):
 * the sink, the shared event builders, the shipped-action catalogue and the cursor table's constants, re-exported from
 * the declared worker surface so the sweep does not deep-import rab-server (tools/check-import-boundaries.cjs,
 * rule worker-deep-import). Re-exports only: no logic lives here.
 */
export { formatSecurityAuditEvent } from '../core-modules/audit-sink/security-audit-sink';
export type { SecurityAuditEvent, SecurityAuditSink } from '../core-modules/audit-sink/security-audit-sink';
export { buildAuditRowSecurityEvent, buildLoginFailedSecurityEvent } from '../core-modules/audit-events/build-security-audit-event';
export type { AuditLogShippingRow } from '../core-modules/audit-events/build-security-audit-event';
export { SHIPPED_AUDIT_ACTIONS } from '../core-modules/audit-events/security-audit-event-catalogue';
export { AUDIT_SHIP_LOGIN_FAILURES_MAX } from '../../database/typeorm/core/audit-ship-cursor-sql';
export type { AuditShipSink, AuditShipStream } from '../../database/typeorm/core/audit-ship-cursor-sql';
