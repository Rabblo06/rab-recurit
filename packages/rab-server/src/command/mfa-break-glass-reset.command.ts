import { Type } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Command, Option } from 'nest-commander';
import { DataSource, EntityManager } from 'typeorm';

import { resolvePgEnvironmentCached } from '../database/postgres';
import { AuditAction, AuditService } from '../engine/core-modules/audit/audit.service';
import { maskEmailForAudit } from '../engine/core-modules/audit-events/build-security-audit-event';
import { createSecurityAuditSink, SecurityAuditEvent, SecurityAuditSink, securityAuditSinkConfig } from '../engine/core-modules/audit-sink/security-audit-sink';
import { MfaFactorService } from '../engine/core-modules/auth/services/mfa-factor.service';
import { MfaSecurityNoticeService } from '../engine/core-modules/auth/services/mfa-security-notice.service';
import { SecurityVersionService } from '../engine/core-modules/auth/services/security-version.service';
import { RefreshTokenService } from '../engine/core-modules/auth/token/services/refresh-token.service';
import { AdminInspectService } from '../engine/core-modules/platform-admin/admin-inspect.service';
import { PlatformAdminService } from '../engine/core-modules/platform-admin/platform-admin.service';
import { TenantContextService } from '../engine/core-modules/tenant/tenant-context.service';
import { CliUserCandidate, findCliUsersByEmail } from './cli-user-lookup';
import { verifyOpsAppSession } from './ops/elevated-ops-session';
import { OpsCommandRunner, opsLabelFlagsOf } from './ops/ops-command-runner';
import { assertOpsRun, describeOpsLabel, OpsLabelFlags, OpsOperationalLabel, opsAuditMetadata } from './ops/ops-run';

export const MFA_BREAK_GLASS_COMMAND = 'mfa:break-glass-reset';
/** `core.user_session.revoked_reason` of every session this command ends (≤ 200 characters, checked by the table). */
export const MFA_BREAK_GLASS_REVOKE_REASON = 'mfa_reset_break_glass';

export interface MfaBreakGlassOptions extends OpsLabelFlags {
  email?: string;
  org?: string;
  execute?: boolean;
}

export class MfaBreakGlassRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MfaBreakGlassRefusal';
  }
}

/** The factor went away between the read and the write: the transaction rolls back (nothing changed). */
class MfaBreakGlassRaceRefusal extends MfaBreakGlassRefusal {}

/**
 * #580 review L1: the external-sink event of an `--execute` refusal that leaves no audit row: before a single target is
 * known there is no organisation to write a row in (a malformed --email / --org, no match, several organisations), and
 * the race refusal rolls its transaction back. Like the pre-auth login failures, the event goes to the sink only, with
 * the address MASKED (`a***@example.com`, maskEmailForAudit) and never raw. A refusal found inside the target
 * transaction (not a platform admin, two-factor off, not visible) is an audit row instead (`user.mfa_reset_refused`),
 * which the catalogue ships. A dry run records nothing anywhere (it writes nothing by definition).
 */
export const MFA_BREAK_GLASS_REFUSED_EVENT_TYPE = 'mfa.break_glass_refused';
export type BreakGlassSinkRefusal = 'invalid_email' | 'invalid_org' | 'no_match' | 'several_organisations' | 'switched_off_during_run';

export interface BreakGlassSinkRefusalInput {
  refusal: BreakGlassSinkRefusal;
  /** The --email exactly as given: masked here, never shipped raw. */
  email: unknown;
  matches?: number;
  organisationId?: string;
  targetUserId?: string;
}

export function buildBreakGlassRefusalEvent(label: OpsOperationalLabel, input: BreakGlassSinkRefusalInput): SecurityAuditEvent {
  return {
    type: MFA_BREAK_GLASS_REFUSED_EVENT_TYPE,
    severity: 'warning',
    process: `cli:${MFA_BREAK_GLASS_COMMAND}`,
    organisationId: input.organisationId ?? null,
    actorUserId: null,
    detail: {
      category: 'mfa',
      command: MFA_BREAK_GLASS_COMMAND,
      mode: 'execute',
      refusal: input.refusal,
      email: maskEmailForAudit(input.email),
      ...(input.matches !== undefined ? { matches: input.matches } : {}),
      ...(input.targetUserId ? { targetUserId: input.targetUserId } : {}),
      // The operator label (a CLAIM, like the audit rows'): who said they ran it, the change reference and the run id.
      operationalLabel: { runId: label.runId, changeRef: label.changeRef, operator: label.actorId, operatorSource: label.actorSource, path: label.path },
    },
  };
}

const EMAIL_MAX = 254;
const ORG_SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

/** `--email`: trimmed and lower-cased; refused when empty, too long, or holding whitespace / control characters. */
export function parseBreakGlassEmail(raw: string | undefined): string {
  const value = (raw ?? '').trim().toLowerCase();
  // eslint-disable-next-line no-control-regex
  if (!value || value.length > EMAIL_MAX || /[\s\u0000-\u001f\u007f"]/.test(value) || !/^[^@]+@[^@]+$/.test(value)) {
    throw new MfaBreakGlassRefusal(`${MFA_BREAK_GLASS_COMMAND} needs --email <the platform administrator's sign-in email>.`);
  }
  return value;
}

/**
 * Sends one sink-only refusal event. NEVER throws: a sink that cannot be built (bad configuration) or refuses / fails the
 * write is reported through `warn` (no address, no event body), and the caller's refusal stands either way.
 */
export async function shipRefusalToSink(sink: () => SecurityAuditSink, event: SecurityAuditEvent, warn: (line: string) => void): Promise<void> {
  try {
    const target = sink();
    const accepted = await target.emit(event);
    if (accepted !== true) warn(`[${MFA_BREAK_GLASS_COMMAND}] refusal NOT recorded in the external audit sink (sink ${target.mode}).`);
  } catch (error) {
    warn(`[${MFA_BREAK_GLASS_COMMAND}] refusal NOT recorded in the external audit sink (${(error as Error)?.name ?? 'Error'}).`);
  }
}

/** What one target transaction found (and, with --execute, did). */
export type BreakGlassOutcome =
  | { kind: 'not_found' }
  | { kind: 'not_platform_admin' }
  | { kind: 'not_enabled' }
  | { kind: 'would_reset' }
  | { kind: 'reset'; endedInspectSessions: number; notice: { id: string; organisationId: string } | null };

/** Everything one run needs (the Nest command wires the real services; the unit test passes fakes). */
export interface MfaBreakGlassDeps {
  /** Database facts of this session (exactly crewflow_owner, the deployment identity); refuses otherwise. */
  verifyAppSession(): Promise<{ login: string; identity: string }>;
  /** The pre-auth email lookup (cli-user-lookup.ts, shared with grant-platform-admin). */
  findUsers(email: string, orgSlug?: string): Promise<CliUserCandidate[]>;
  /** One transaction in the TARGET's tenant context (FORCE RLS binds the owner login there); read-only unless `readWrite`. */
  inTargetTransaction<T>(target: CliUserCandidate, readWrite: boolean, fn: (manager: EntityManager) => Promise<T>): Promise<T>;
  isActivePlatformAdmin(manager: EntityManager, userId: string): Promise<boolean>;
  twoFactorEnabled(manager: EntityManager, userId: string): Promise<boolean | null>;
  /** core.mfa_disable: clears the secret, the replay step and every recovery code. False: nothing to clear. */
  disableFactor(manager: EntityManager, userId: string): Promise<boolean>;
  /** Every refresh token and every session of the user (RefreshTokenService.revokeAllForUser). */
  revokeSessions(manager: EntityManager, userId: string, reason: string): Promise<void>;
  bumpSecurityVersion(manager: EntityManager, userId: string): Promise<void>;
  endInspectSessions(manager: EntityManager, adminUserId: string): Promise<number>;
  recordAudit(manager: EntityManager, target: CliUserCandidate, action: 'reset' | 'refused', metadata: Record<string, unknown>): Promise<void>;
  enqueueNotice(manager: EntityManager, target: CliUserCandidate): Promise<{ id: string; organisationId: string } | null>;
  /** After commit only (best effort; the outbox dispatcher delivers the row anyway). */
  publishNotice(row: { id: string; organisationId: string } | null): void;
  /** #580 review L1: an `--execute` refusal with no audit row goes to the external sink (masked address). Never throws. */
  shipRefusal(event: SecurityAuditEvent): Promise<void>;
  log(line: string): void;
}

/**
 * H119 (owner 27 Dec, option a): the break-glass reset of ONE named platform administrator's two-factor, run from the
 * server shell only. Order, each step fail-closed:
 *  1. (the caller, first statement) assertOpsRun: the CLI process, the owner login crewflow_owner, the operator label;
 *  2. --email is validated; the session's database facts are verified (verifyOpsAppSession) before any data statement;
 *  3. the email must name exactly one live user (`--org <slug>` when it exists in more than one organisation);
 *  4. in the target's tenant context: the user must be an ACTIVE platform admin and have two-factor ON. Anything else is
 *     refused and nothing changes; with --execute the refusal is audited (`user.mfa_reset_refused`);
 *     A refusal before a single target is known (malformed --email / --org, no match, several organisations) and the
 *     race refusal leave no audit row; with --execute they go to the external audit sink instead (masked address);
 *  5. without --execute (the default) nothing is written: the target transaction is READ ONLY, and the run says what it
 *     would do;
 *  6. with --execute, in ONE transaction: core.mfa_disable (secret, replay step and every recovery code), every session
 *     and refresh token revoked, the user's security version bumped, every open Admin Inspect session of the admin
 *     ended, the audit row (`user.mfa_reset_by_admin`, no actor: actor `server_cli`, the operator label and the verified
 *     database facts; the security catalogue ships it to the external audit sink after commit) and the notice email
 *     (queued in the outbox; published after commit).
 * Prints ids, mode and counts only: never a secret, code, token, password or connection string.
 */
export async function runMfaBreakGlassReset(label: OpsOperationalLabel, options: MfaBreakGlassOptions, deps: MfaBreakGlassDeps): Promise<BreakGlassOutcome> {
  const execute = options.execute === true;
  const refusedToSink = async (input: Omit<BreakGlassSinkRefusalInput, 'email'>, error: Error): Promise<never> => {
    if (execute) await deps.shipRefusal(buildBreakGlassRefusalEvent(label, { ...input, email: options.email }));
    throw error;
  };
  let email: string;
  try {
    email = parseBreakGlassEmail(options.email);
  } catch (error) {
    return refusedToSink({ refusal: 'invalid_email' }, error as Error);
  }
  if (options.org !== undefined && !ORG_SLUG.test(options.org.trim())) return refusedToSink({ refusal: 'invalid_org' }, new MfaBreakGlassRefusal('--org must be an organisation slug.'));
  const orgSlug = options.org?.trim() || undefined;

  const app = await deps.verifyAppSession();
  const candidates = await deps.findUsers(email, orgSlug);
  if (candidates.length === 0) {
    return refusedToSink(
      { refusal: 'no_match', matches: 0 },
      new MfaBreakGlassRefusal(`${MFA_BREAK_GLASS_COMMAND} refused: no live user has that email${orgSlug ? ' in that organisation' : ''}. Nothing was changed.`),
    );
  }
  if (candidates.length > 1) {
    return refusedToSink({ refusal: 'several_organisations', matches: candidates.length }, new MfaBreakGlassRefusal(
      `${MFA_BREAK_GLASS_COMMAND} refused: that email matches ${candidates.length} users in different organisations. Re-run with one of:\n` +
        candidates.map((c) => `  --org ${c.org_slug}`).join('\n'),
    ));
  }
  const target = candidates[0]!;
  const base = {
    via: 'server_cli',
    actor: 'server_cli',
    command: MFA_BREAK_GLASS_COMMAND,
    ...opsAuditMetadata(label, { appLogin: app.login, identity: app.identity }),
  };

  const outcome = await deps.inTargetTransaction<BreakGlassOutcome>(target, execute, async (manager) => {
    const refuse = async (refusal: 'not_platform_admin' | 'not_enabled' | 'not_found'): Promise<BreakGlassOutcome> => {
      if (execute) await deps.recordAudit(manager, target, 'refused', { ...base, refusal });
      return { kind: refusal };
    };
    if (!(await deps.isActivePlatformAdmin(manager, target.id))) return refuse('not_platform_admin');
    const enabled = await deps.twoFactorEnabled(manager, target.id);
    if (enabled === null) return refuse('not_found');
    if (!enabled) return refuse('not_enabled');
    if (!execute) return { kind: 'would_reset' };

    // A false here means the factor went away between the read and the write: roll back, change nothing.
    if (!(await deps.disableFactor(manager, target.id))) throw new MfaBreakGlassRaceRefusal(`${MFA_BREAK_GLASS_COMMAND} refused: two-factor was switched off while this ran. Nothing was changed.`);
    await deps.revokeSessions(manager, target.id, MFA_BREAK_GLASS_REVOKE_REASON);
    await deps.bumpSecurityVersion(manager, target.id);
    const endedInspectSessions = await deps.endInspectSessions(manager, target.id);
    await deps.recordAudit(manager, target, 'reset', { ...base, endedInspectSessions });
    const notice = await deps.enqueueNotice(manager, target);
    return { kind: 'reset', endedInspectSessions, notice };
  }).catch((error: unknown) => {
    // The rollback took any refusal row with it: the race refusal goes to the sink instead.
    if (error instanceof MfaBreakGlassRaceRefusal) {
      return refusedToSink({ refusal: 'switched_off_during_run', organisationId: target.organisation_id, targetUserId: target.id }, error);
    }
    throw error;
  });

  const where = `user=${target.id} organisation=${target.org_slug} run=${label.runId}`;
  switch (outcome.kind) {
    case 'not_platform_admin':
      throw new MfaBreakGlassRefusal(`${MFA_BREAK_GLASS_COMMAND} refused (${where}): that user is not an active platform administrator; this command resets only a platform administrator. Nothing was changed.`);
    case 'not_found':
      throw new MfaBreakGlassRefusal(`${MFA_BREAK_GLASS_COMMAND} refused (${where}): the account is not visible in its organisation. Nothing was changed.`);
    case 'not_enabled':
      throw new MfaBreakGlassRefusal(`${MFA_BREAK_GLASS_COMMAND} refused (${where}): two-factor is not on for that account. Nothing was changed.`);
    case 'would_reset':
      deps.log(`[${MFA_BREAK_GLASS_COMMAND}] mode=dry-run ${where}: would turn two-factor off, delete the recovery codes and sign the account out everywhere. Nothing was written; re-run with --execute.`);
      return outcome;
    case 'reset':
      deps.publishNotice(outcome.notice);
      deps.log(
        `[${MFA_BREAK_GLASS_COMMAND}] mode=execute ${where}: two-factor reset, recovery codes deleted, every session ended (inspect sessions ended: ${outcome.endedInspectSessions}), audited, notice ${outcome.notice ? 'queued' : 'NOT queued (account email not visible)'}.`,
      );
      return outcome;
  }
}

/**
 * `mfa:break-glass-reset --email <platform admin> [--org <slug>] --operator "<name>" --change-ref <ref> [--execute]`
 * (H119, owner decision 27 Dec, option a, like Twenty's server commands): resets two-factor for ONE named, ACTIVE
 * platform administrator who has lost their authenticator and every recovery code. Dry-run by default.
 *
 * Server shell only. It is an ops command (ops-run.ts OPS_COMMANDS): it runs only as a one-off CLI process under the
 * owner login crewflow_owner, with the operator label required and recorded in the audit row. No HTTP or GraphQL route
 * reaches it (mfa-break-glass-reset-cli-only.spec.ts). Keep a second enrolled platform administrator so this is never
 * needed (OWNER-LOGIN-DEPLOYMENT.md, break-glass).
 *
 *   docker compose run --rm --no-deps rab-api node packages/rab-server/dist/command/main.js \
 *     mfa:break-glass-reset --email admin@example.com --operator "Jane Smith" --change-ref OPS-123 --execute
 */
@Command({
  name: MFA_BREAK_GLASS_COMMAND,
  description: 'Break-glass: reset two-factor for ONE named active platform admin (server shell only; audited; dry-run by default)',
})
export class MfaBreakGlassResetCommand extends OpsCommandRunner {
  constructor(
    private readonly dataSource: DataSource,
    private readonly tenantContext: TenantContextService,
    private readonly platformAdmin: PlatformAdminService,
    private readonly adminInspect: AdminInspectService,
    private readonly refreshTokens: RefreshTokenService,
    private readonly securityVersion: SecurityVersionService,
    private readonly audit: AuditService,
    private readonly moduleRef: ModuleRef,
  ) {
    super();
  }

  /**
   * #580 review L2: MfaFactorService and MfaSecurityNoticeService stay PRIVATE to AuthModule (not exported, so no other
   * module can inject them). This one CLI command looks the app's own instances up in the application graph instead;
   * mfa-break-glass-reset-cli-only.spec.ts allows that lookup, and any other reference to them, only here and in
   * engine/core-modules/auth.
   */
  private authPrivate<T>(token: Type<T>): T {
    return this.moduleRef.get(token, { strict: false });
  }

  private sink?: SecurityAuditSink;

  /** Never throws: a sink that is missing or fails is reported on the console; the refusal itself stands either way. */
  private shipToSink(event: SecurityAuditEvent): Promise<void> {
    return shipRefusalToSink(
      () => (this.sink ??= createSecurityAuditSink(securityAuditSinkConfig(process.env))),
      event,
      (line) => console.warn(line), // eslint-disable-line no-console
    );
  }

  @Option({ flags: '-e, --email <email>', description: "The platform administrator's sign-in email (required)" })
  parseEmail(value: string): string {
    return value;
  }

  @Option({ flags: '-o, --org <slug>', description: 'Organisation slug, only needed when the email exists in more than one organisation' })
  parseOrg(value: string): string {
    return value;
  }

  @Option({ flags: '--execute', description: 'Perform the reset (without this, dry-run: nothing is written)' })
  parseExecute(): boolean {
    return true;
  }

  async run(_passedParams: string[], options: MfaBreakGlassOptions = {}): Promise<void> {
    const execute = options.execute === true;
    const resolved = resolvePgEnvironmentCached(process.env);
    // Layer 2, before anything else: the CLI process, the owner login, the operator label.
    const label = assertOpsRun(MFA_BREAK_GLASS_COMMAND, execute ? 'execute' : 'dry-run', resolved, process.env, opsLabelFlagsOf(options));
    // eslint-disable-next-line no-console
    console.log(describeOpsLabel(label));

    const factors = this.authPrivate(MfaFactorService);
    const notices = this.authPrivate(MfaSecurityNoticeService);
    await runMfaBreakGlassReset(label, options, {
      verifyAppSession: () => verifyOpsAppSession(this.dataSource, resolved, process.env, MFA_BREAK_GLASS_COMMAND),
      findUsers: (email, orgSlug) => findCliUsersByEmail(this.dataSource, email, orgSlug),
      // #580 review I3: a dry run is a READ ONLY transaction (transaction_read_only), so a write there fails closed.
      inTargetTransaction: (target, readWrite, fn) =>
        this.tenantContext.runInTenantContext({ organisationId: target.organisation_id, workspaceId: null, userId: target.id, role: '' }, fn, { readOnly: !readWrite }),
      isActivePlatformAdmin: (manager, userId) => this.platformAdmin.isPlatformAdminTx(manager, { userId }),
      twoFactorEnabled: async (manager, userId) => {
        const state = await factors.state(manager, userId);
        return state ? state.totpEnabled : null;
      },
      disableFactor: (manager, userId) => factors.disable(manager, userId),
      revokeSessions: (manager, userId, reason) => this.refreshTokens.revokeAllForUser(manager, userId, reason),
      bumpSecurityVersion: (manager, userId) => this.securityVersion.bumpUser(manager, userId),
      endInspectSessions: (manager, adminUserId) => this.adminInspect.endAllForAdminTx(manager, adminUserId),
      // No authenticated human exists for a server-shell run: actor_user_id is NULL (never fabricated, as in
      // grant-platform-admin); who ran it is the operator label, recorded as a claim.
      recordAudit: (manager, target, action, metadata) =>
        this.audit.record(
          manager,
          { organisationId: target.organisation_id, userId: target.id },
          action === 'reset' ? AuditAction.MFA_RESET_BY_ADMIN : AuditAction.MFA_RESET_REFUSED,
          { targetUserId: target.id, actorUserId: null, metadata },
        ),
      enqueueNotice: (manager, target) => notices.enqueue(manager, target.organisation_id, target.id, 'reset_by_server'),
      publishNotice: (row) => notices.publish(row),
      shipRefusal: (event) => this.shipToSink(event),
      // eslint-disable-next-line no-console
      log: (line) => console.log(line),
    });
  }
}
