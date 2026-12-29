import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { AuditAction } from '../audit/audit.service';
import { PRIVILEGED_COPY_AUDIT_ACTION, PRIVILEGED_COPY_SKIPPED_AUDIT_ACTION } from '../../../database/typeorm/workspace-schema/backfill/privileged-copy';
import { AUDIT_SHIP_NOT_ENQUEUED_ACTIONS_V1 } from '../../../database/typeorm/core/audit-ship-outbox-sql';
import { classifyAuditAction, LOGIN_FAILED_EVENT_TYPE, NOT_SHIPPED_AUDIT_ACTIONS, SECURITY_AUDIT_CATEGORIES, SHIPPED_AUDIT_ACTIONS } from './security-audit-event-catalogue';

/**
 * X1.1: every action that can reach core.audit_log has ONE decision (shipped off-host or not), and the owner's event list
 * (logins success+fail, MFA, password reset, grants/revokes, role and permission changes, platform-admin actions, payroll
 * approval, account deletion, suspension, security configuration) is covered.
 */
const shipped = Object.keys(SHIPPED_AUDIT_ACTIONS);
const REPO = join(__dirname, '../../../../../..');
const repoFile = (rel: string) => readFileSync(join(REPO, rel), 'utf8');

/** Every production source file of every package (tests, specs, builds and dependencies excluded). */
function productionSources(): string[] {
  const out: string[] = [];
  const skip = new Set(['node_modules', 'dist', 'dist-cjs', 'dist-esm', '__tests__', 'coverage', '.nx', 'build']);
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (skip.has(name) || name.startsWith('.')) continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx|js|cjs|mjs|sql)$/.test(name) && !/\.(spec|test)\.[a-z]+$/.test(name)) out.push(relative(REPO, full).split(sep).join('/'));
    }
  };
  walk(join(REPO, 'packages'));
  return out;
}

/** A raw insert into core.audit_log, whatever the case, quoting or whitespace. */
const RAW_AUDIT_INSERT = /insert\s+into\s+(?:"?core"?\s*\.\s*)?"?audit_log"?/i;

/**
 * The ONLY production files allowed to write core.audit_log without AuditService.record, and how each reaches the off-host
 * path. A new raw insert anywhere in packages/ fails here until it is routed (shipAuditRowAfterCommit) and listed.
 */
const DIRECT_WRITERS: Record<string, { shippedBy: string | null }> = {
  'packages/rab-worker/src/queues/rab-email/email-dispatch.job.ts': { shippedBy: 'packages/rab-worker/src/queues/rab-email/email-dispatch.job.ts' },
  'packages/rab-worker/src/queues/rab-push/push-dispatch.job.ts': { shippedBy: 'packages/rab-worker/src/queues/rab-push/push-dispatch.job.ts' },
  'packages/rab-worker/src/queues/rab-maintenance/account-invite-cleanup.job.ts': { shippedBy: 'packages/rab-worker/src/queues/rab-maintenance/account-invite-cleanup.job.ts' },
  // core.replay_failed_email (frozen with its migration): its caller ships the row it wrote.
  'packages/rab-server/src/database/typeorm/core/outbox-retention-sql.ts': { shippedBy: 'packages/rab-server/src/engine/core-modules/platform-admin/outbox-operations.service.ts' },
  // Frozen with the applied one-off migration HwsHistoricalRowsPrivilegedCopy1786719520000: never shipped (documented).
  'packages/rab-server/src/database/typeorm/workspace-schema/backfill/privileged-copy.ts': { shippedBy: null },
  // Part C3 upgrade command (migrate-on-start child, before the API listens): its per-workspace record
  // 'workspace.hws_cutover_verified' is an operational upgrade record, deliberately not shipped (NOT_SHIPPED_AUDIT_ACTIONS).
  'packages/rab-server/src/engine/core-modules/upgrade/upgrade-commands/0-7/hws-cutover.ts': { shippedBy: null },
};

describe('security audit event catalogue (X1.1)', () => {
  it('every AuditAction is classified exactly once: shipped XOR deliberately not shipped', () => {
    const notShipped = new Set(NOT_SHIPPED_AUDIT_ACTIONS);
    expect(notShipped.size).toBe(NOT_SHIPPED_AUDIT_ACTIONS.length); // no duplicates
    expect(shipped.filter((a) => notShipped.has(a))).toEqual([]); // no overlap
    const unclassified = Object.values(AuditAction).filter((a) => !notShipped.has(a) && !(a in SHIPPED_AUDIT_ACTIONS));
    expect(unclassified).toEqual([]);
  });

  it('every raw INSERT INTO core.audit_log in any production source file is a known, routed writer', () => {
    const writers = productionSources().filter((f) => RAW_AUDIT_INSERT.test(readFileSync(join(REPO, f), 'utf8')));
    expect(writers.sort()).toEqual(Object.keys(DIRECT_WRITERS).sort());
    for (const { shippedBy } of Object.values(DIRECT_WRITERS)) if (shippedBy) expect([shippedBy, repoFile(shippedBy).includes('shipAuditRowAfterCommit(')]).toEqual([shippedBy, true]);
  });

  it('owner decision 2026-11-12 (a): privileged-copy.ts is excluded from shipped events (code AND catalogue)', () => {
    const file = 'packages/rab-server/src/database/typeorm/workspace-schema/backfill/privileged-copy.ts';
    expect(DIRECT_WRITERS[file]).toEqual({ shippedBy: null });
    expect(repoFile(file)).not.toContain('shipAuditRowAfterCommit');
    for (const action of [PRIVILEGED_COPY_AUDIT_ACTION, PRIVILEGED_COPY_SKIPPED_AUDIT_ACTION]) {
      expect(classifyAuditAction(action)).toBeNull();
      expect(NOT_SHIPPED_AUDIT_ACTIONS).toContain(action);
    }
  });

  it('the actions the Worker and SQL write directly (not AuditAction constants) are classified too', () => {
    const direct = new Set<string>();
    for (const file of ['packages/rab-worker/src/queues/rab-email/email-dispatch.job.ts', 'packages/rab-worker/src/queues/rab-push/push-dispatch.job.ts', 'packages/rab-worker/src/queues/rab-maintenance/account-invite-cleanup.job.ts']) {
      const src = repoFile(file);
      // writeAuditRow(manager, org, id, 'action', ...) — possibly across lines.
      for (const m of src.matchAll(/writeAuditRow\(\s*[^;]*?'([a-z_]+\.[a-z_]+)'/g)) direct.add(m[1]!);
    }
    expect(direct.size).toBeGreaterThanOrEqual(6);
    direct.add('email.replay_requested'); // core.replay_failed_email (outbox-retention-sql.ts)
    expect(repoFile('packages/rab-server/src/database/typeorm/core/outbox-retention-sql.ts')).toContain("'email.replay_requested'");
    direct.add(PRIVILEGED_COPY_AUDIT_ACTION);
    direct.add(PRIVILEGED_COPY_SKIPPED_AUDIT_ACTION);
    direct.add('workspace.hws_cutover_verified'); // upgrade-commands/0-7/hws-cutover.ts
    expect(repoFile('packages/rab-server/src/engine/core-modules/upgrade/upgrade-commands/0-7/hws-cutover.ts')).toContain("'workspace.hws_cutover_verified'");
    const known = new Set([...shipped, ...NOT_SHIPPED_AUDIT_ACTIONS]);
    expect([...direct].filter((a) => !known.has(a))).toEqual([]);
  });

  it("covers every category of the owner's list", () => {
    const byCategory = new Map<string, string[]>();
    for (const [action, { category }] of Object.entries(SHIPPED_AUDIT_ACTIONS)) byCategory.set(category, [...(byCategory.get(category) ?? []), action]);
    expect([...byCategory.keys()].sort()).toEqual([...SECURITY_AUDIT_CATEGORIES].sort());
    const expected: Record<string, string[]> = {
      login: [AuditAction.USER_LOGIN, LOGIN_FAILED_EVENT_TYPE, AuditAction.APPLICATION_ACCESS_DENIED, AuditAction.REFRESH_TOKEN_REUSE_DETECTED],
      mfa: [AuditAction.MFA_CHALLENGE_FAILED, AuditAction.MFA_ENABLED, AuditAction.MFA_DISABLED, AuditAction.MFA_RESET_BY_ADMIN],
      password: [AuditAction.PASSWORD_RESET_REQUESTED, AuditAction.PASSWORD_RESET_COMPLETED, AuditAction.ADMIN_PASSWORD_RESET, AuditAction.PASSWORD_CHANGED],
      access_grant: [AuditAction.PLATFORM_ADMIN_GRANTED, AuditAction.PLATFORM_ADMIN_REVOKED, AuditAction.MEMBER_INVITATION_REVOKED, AuditAction.MANAGER_VENUE_ASSIGNED],
      role_permission: [AuditAction.ROLE_PERMISSIONS_UPDATED, AuditAction.MEMBER_ROLE_CHANGED, AuditAction.ROLE_DELETED],
      platform_admin: [AuditAction.ADMIN_INSPECT_STARTED, AuditAction.ADMIN_SESSIONS_REVOKED, AuditAction.ORGANISATION_CREATED, 'email.replay_requested'],
      payroll_approval: [AuditAction.PAYROLL_RECORD_APPROVED, AuditAction.PAYROLL_RECORD_REJECTED, AuditAction.PAYROLL_RUN_FINALISED],
      account_deletion: [AuditAction.USER_DELETED, AuditAction.ACCOUNT_INVITE_CLEANED_UP],
      suspension: [AuditAction.ACCOUNT_SUSPENDED, AuditAction.MEMBER_SUSPENDED, AuditAction.ORGANISATION_SUSPENDED, AuditAction.ACCOUNT_REACTIVATED],
      security_configuration: [AuditAction.ORGANISATION_AUTH_PROVIDERS_UPDATED, AuditAction.PLATFORM_CONFIG_SMTP_UPDATED, AuditAction.WORKSPACE_SUBDOMAIN_CHANGED],
    };
    for (const [category, actions] of Object.entries(expected)) {
      for (const action of actions) expect([action, classifyAuditAction(action)?.category]).toEqual([action, category]);
    }
  });

  it('business, delivery and AI telemetry actions are not shipped; an unknown action is not shipped', () => {
    for (const action of [AuditAction.OFFER_SENT, AuditAction.STAFF_CLOCKED_IN, AuditAction.AI_TOOL_CALLED, AuditAction.EMAIL_DELIVERY_FAILED, 'not.an_action']) {
      expect(classifyAuditAction(action)).toBeNull();
    }
    expect(classifyAuditAction('__proto__')).toBeNull();
    expect(classifyAuditAction('constructor')).toBeNull();
  });

  it('every shipped action is a valid sink event type', () => {
    for (const action of shipped) expect(action).toMatch(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+){1,5}$/);
  });
  // #432 outbox (owner decision O1 (a), SQL-REVIEW §85.9): the audit_log enqueue trigger skips the actions frozen in
  // AUDIT_SHIP_NOT_ENQUEUED_ACTIONS_V1 (a migration never changes after merge). A SHIPPED action on that list would never be
  // durable: hard failure. A NOT_SHIPPED action missing from it is only enqueued and acked without an emit (fail closed,
  // an extra insert and delete): reported, not failed.
  it('the outbox trigger skips no shipped action (frozen not-enqueued list)', () => {
    const frozen = new Set(AUDIT_SHIP_NOT_ENQUEUED_ACTIONS_V1);
    expect(shipped.filter((action) => frozen.has(action))).toEqual([]);
    expect([...AUDIT_SHIP_NOT_ENQUEUED_ACTIONS_V1].sort()).toEqual([...AUDIT_SHIP_NOT_ENQUEUED_ACTIONS_V1]);
    expect(new Set(AUDIT_SHIP_NOT_ENQUEUED_ACTIONS_V1).size).toBe(AUDIT_SHIP_NOT_ENQUEUED_ACTIONS_V1.length);
    const enqueuedAnyway = NOT_SHIPPED_AUDIT_ACTIONS.filter((action) => !frozen.has(action));
    if (enqueuedAnyway.length) {
      // eslint-disable-next-line no-console
      console.warn(`audit ship outbox: ${enqueuedAnyway.length} not-shipped action(s) are enqueued and acked without an emit: ${enqueuedAnyway.join(', ')}`);
    }
  });
});
