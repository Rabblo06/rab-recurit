import { checkPasswordStrength } from '@rab/shared';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { DataSource, QueryFailedError } from 'typeorm';

import { AuditAction, AuditService } from '../../../../engine/core-modules/audit/audit.service';
import { PasswordHashingService } from '../../../../engine/core-modules/auth/services/password-hashing.service';
import { EnvironmentService } from '../../../../engine/core-modules/environment/environment.service';
import { InvitationRateLimitService } from '../../../../engine/core-modules/rate-limit/invitation-rate-limit.service';
import { AuthContext } from '../../../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../../../engine/core-modules/tenant/tenant-context.service';
import { resolveUniqueOrganisationSlug } from '../../../../engine/utils/organisation-slug.util';
import { slugify, trimEdgeChar } from '../../../../engine/utils/slug.util';
import { ensureOperationalIdentity } from '../../platform-admin-bootstrap/services/operational-identity';

/** FirstRunPlatformAdmin1786724830000. */
export const FIRST_RUN_IS_OPEN_SQL = 'SELECT core.first_run_is_open() AS open';
export const FIRST_RUN_CREATE_SQL = `SELECT outcome, user_id, organisation_id
  FROM core.first_run_create_platform_admin($1::public.citext, $2, $3, $4, $5::public.citext, $6)`;
/** §161 A: the §91 statement (OrganisationSlugReserved1786724530000), byte-identical to onboarding's resolveUniqueSlug call. */
export const FIRST_RUN_SLUG_TAKEN_SQL = 'SELECT core.organisation_slug_taken($1, $2) AS organisation_slug_taken';
/** The nil UUID: no organisation exists yet, so `organisation_slug_taken`'s `id <> $2` exclusion must be a no-op (as onboarding). */
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

/** The organisation slug's shape in core.first_run_create_platform_admin: `^[a-z0-9][a-z0-9-]{0,62}$`. */
const MAX_SLUG_LENGTH = 63;
/** Stored in the audit metadata only; a longer header is cut, never refused. */
const MAX_USER_AGENT_LENGTH = 512;

export interface FirstRunSignUpInput {
  email: string;
  firstName: string;
  lastName: string;
  organisationName: string;
  password: string;
}

export interface FirstRunRequestMeta {
  /** resolveClientIp: the trusted-proxy-aware client address. */
  ip: string;
  userAgent: string | null;
}

interface FirstRunRow {
  outcome: string;
  user_id: string | null;
  organisation_id: string | null;
}

/** The organisation slug from its name: the same `slugify` the CEO-invitation path uses, cut to the function's 63 characters. */
export function firstRunOrganisationSlug(organisationName: string): string {
  return trimEdgeChar(slugify(organisationName, '-', 'organisation').slice(0, MAX_SLUG_LENGTH), '-') || 'organisation';
}

/**
 * The public first-run sign-up (owner decision H66/H90 (a), SQL-REVIEW §117): on an EMPTY install (no platform admin ever,
 * no organisation, no user) the first person to sign up becomes the platform admin; afterwards the route is closed for good.
 * Layer 2: every rule is here, not in the controller, so nothing that calls this service can skip one.
 *
 *   1. Per-IP limit (the invitation redeem bucket, MEMBER_INVITE_RATE_REDEEM_PER_IP_PER_HOUR; Redis down → 503, fail closed).
 *   2. Closed → null (the controller answers 404 like an unknown route). Checked BEFORE the password is hashed, so a closed
 *      install spends no argon2 time on a stranger's request. The definitive check is step 4's, under the lock.
 *   3. Password strength (checkPasswordStrength), argon2id hash (PasswordHashingService), slug from the organisation name,
 *      chosen like onboarding's (§161 A): a reserved host label never becomes the slug ("API" → org-api, "Demo" → demo-2),
 *      and after 50 refused candidates the answer is a 409, never a 500 from the function's own slug checks.
 *   4. ONE transaction: core.first_run_create_platform_admin takes the bootstrap advisory lock, re-checks the install is
 *      empty (CLOSED → null, nothing written) and writes the organisation, the ACTIVE user (their own password; email not
 *      yet proven, §117 Q4) and the platform_admin row. Then, still in that transaction and under that lock, with the new
 *      organisation and user bound (ordinary FORCE RLS): the CEO role, membership and manager profile (the shared
 *      ensureOperationalIdentity), and two audit rows, ORGANISATION_CREATED (via first_run) and PLATFORM_ADMIN_BOOTSTRAPPED
 *      (via first_run_signup; actor = the new user; the request IP and user agent). Any failure rolls all of it back,
 *      the platform_admin row included, so the route stays open (§117 abuse case 11).
 *   5. No session is issued: the person signs in on the normal sign-in page, where the limiter, two-factor and every other
 *      sign-in control apply.
 *
 * Grants only the platform-admin row (not an impersonation right: H86). Two-factor is not required to create it (§117 Q3:
 * every AUTH_MFA_ENFORCE_* flag stays off); the sign-in screens prompt the new admin to turn it on.
 */
@Injectable()
export class FirstRunService {
  private readonly logger = new Logger('FirstRun');

  constructor(
    private readonly dataSource: DataSource,
    private readonly auditService: AuditService,
    private readonly tenantContext: TenantContextService,
    private readonly passwordHashing: PasswordHashingService,
    private readonly rateLimit: InvitationRateLimitService,
    private readonly env: EnvironmentService,
  ) {}

  /** `GET /auth/first-run`. Only `true` opens it (fail closed): nothing else about the install is disclosed. */
  async isOpen(): Promise<boolean> {
    const [row] = await this.dataSource.query<Array<{ open: boolean | null }>>(FIRST_RUN_IS_OPEN_SQL);
    return row?.open === true;
  }

  /** `POST /auth/first-run`. Returns null when the install is not empty (the caller answers 404). */
  async signUp(input: FirstRunSignUpInput, meta: FirstRunRequestMeta): Promise<{ managerLoginUrl: string } | null> {
    await this.rateLimit.assertCanRedeem(meta.ip);
    if (!(await this.isOpen())) return null;

    const email = (input.email ?? '').trim().toLowerCase();
    const firstName = (input.firstName ?? '').trim();
    const lastName = (input.lastName ?? '').trim();
    const organisationName = (input.organisationName ?? '').trim().replace(/\s+/g, ' ');
    if (!email) throw new BadRequestException('Enter a valid email address.');
    if (!firstName || !lastName) throw new BadRequestException('Enter your first and last name.');
    if (!organisationName || organisationName.length > 120) throw new BadRequestException('Enter your organisation name (up to 120 characters).');
    const { valid, reasons } = checkPasswordStrength(input.password ?? '', email);
    if (!valid) throw new BadRequestException(reasons.join(' '));

    const passwordHash = await this.passwordHashing.hash(input.password);
    // §161 A: the §91 check, before the transaction, with candidates chosen exactly like onboarding's (shared helper).
    const slug = await resolveUniqueOrganisationSlug(
      firstRunOrganisationSlug(organisationName),
      async (candidate) => {
        const rows = await this.dataSource.query<Array<{ organisation_slug_taken: boolean }>>(FIRST_RUN_SLUG_TAKEN_SQL, [candidate, NIL_UUID]);
        return rows[0]!.organisation_slug_taken;
      },
      { maxLength: MAX_SLUG_LENGTH },
    );
    const userAgent = meta.userAgent ? meta.userAgent.slice(0, MAX_USER_AGENT_LENGTH) : null;

    // READ COMMITTED explicitly: the function re-reads the three tables after it takes the advisory lock, and only a
    // statement-level snapshot sees a racing sign-up that committed while this one waited. Under REPEATABLE READ the
    // waiter would keep its pre-lock snapshot, so a database whose default isolation was raised must not change this.
    const created = await this.dataSource
      .transaction('READ COMMITTED', async (manager) => {
        const [row] = await manager.query<FirstRunRow[]>(FIRST_RUN_CREATE_SQL, [email, firstName, lastName, organisationName, slug, passwordHash]);
        if (row?.outcome === 'CLOSED') return null;
        // Fail closed: anything but a complete CREATED row rolls the transaction back.
        if (!row || row.outcome !== 'CREATED' || !row.user_id || !row.organisation_id) {
          throw new Error(`first-run: unexpected answer from core.first_run_create_platform_admin (${String(row?.outcome)}); nothing was committed.`);
        }
        const userId = row.user_id;
        const organisationId = row.organisation_id;
        const ctx: AuthContext = { organisationId, workspaceId: null, userId, role: '' };
        await this.tenantContext.bindCoreIdentityGucs(manager, ctx);

        await ensureOperationalIdentity(manager, organisationId, userId);

        await this.auditService.record(manager, ctx, AuditAction.ORGANISATION_CREATED, {
          entityType: 'organisation',
          entityId: organisationId,
          actorUserId: userId,
          metadata: { name: organisationName, slug, via: 'first_run' },
        });
        await this.auditService.record(manager, ctx, AuditAction.PLATFORM_ADMIN_BOOTSTRAPPED, {
          targetUserId: userId,
          actorUserId: userId,
          metadata: { via: 'first_run_signup', ip: meta.ip || null, userAgent },
        });
        return { userId };
      })
      .catch((error: unknown) => {
        // The function's own input checks (22023). The DTO and the checks above make this unreachable in practice; it stays
        // a readable 400 with no SQL text, and nothing was written (the transaction rolled back).
        if (error instanceof QueryFailedError && (error as unknown as { code?: string }).code === '22023') {
          throw new BadRequestException('Check the details and try again.');
        }
        throw error;
      });
    if (!created) return null;

    // The user id and the time (ADMIN-SIGNIN Row 1); never the email address.
    this.logger.log(`First platform administrator created by the first-run sign-up (user ${created.userId}) at ${new Date().toISOString()}; the first-run route is now closed.`);
    return { managerLoginUrl: `${this.env.get('APP_URL').replace(/\/+$/, '')}/login` };
  }
}
