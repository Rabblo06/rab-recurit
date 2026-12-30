import { HealthStatus, HealthStatusType } from '@rab/shared';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { TypeOrmHealthIndicator } from '@nestjs/terminus';
import nodemailer from 'nodemailer';

import { AuditAction, AuditService } from '../audit/audit.service';
import { SecurityVersionService } from '../auth/services/security-version.service';
import { EnvironmentService } from '../environment/environment.service';
import { smtpTlsOptions } from '../email/smtp-tls-options';
import { isProductionRuntime } from '../throttler/rate-limit-bypass';
import { FileService } from '../storage/file.service';
import { ThrottlerRedisClientProvider } from '../throttler/throttler-redis-client.provider';
import { AuthContext } from '../tenant/auth-context.interface';
import { TenantContextService } from '../tenant/tenant-context.service';
import { WORKER_HEARTBEAT_KEY, WORKER_HEARTBEAT_TTL_SECONDS } from '../../worker-shared/heartbeat.constants';
import { PlatformConfig, User } from '../identity/entities';
import { MaintenanceModeDto } from './dto/maintenance-mode.dto';
import { TestSmtpDto } from './dto/test-smtp.dto';
import { UpdateSmtpConfigDto } from './dto/update-smtp-config.dto';
import { assertPublicHost } from './utils/assert-public-host.util';
import { assertActivePlatformAdmin, refuseInspection, requireReason } from './admin-actor';
import { PlatformAdminService } from './platform-admin.service';

/** The admin SMTP test's connection, greeting and inactivity bound. */
const SMTP_TEST_TIMEOUT_MS = 10_000;

/** The SMTP target of an admin SMTP test (only its host, port and encryption are ever audited). */
interface SmtpTarget {
  host: string;
  port: number;
  encryption: string;
}

export interface RecentUserItem {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  createdAt: Date;
}

export interface GeneralInfo {
  version: string;
  // Always null — there's no update-check mechanism in this codebase (no
  // registry/release feed this self-hosted app polls against). Present so
  // the field structurally exists rather than silently fabricated; a real
  // value needs its own explicit decision (what feed, how often, etc.),
  // not a guess folded into this endpoint.
  latestVersion: string | null;
}

export interface SmtpConfigResponse {
  host: string | null;
  port: number | null;
  encryption: string | null;
  username: string | null;
  fromName: string | null;
  fromEmail: string | null;
}

export interface ConfigResponse {
  authentication: { method: string };
  smtp: SmtpConfigResponse;
  storage: { driver: string };
  maintenanceMode: { enabled: boolean; message: string | null };
}

export interface HealthCheckItem {
  name: string;
  status: HealthStatusType;
  detail?: string;
}

@Injectable()
export class AdminPanelService {
  private readonly logger = new Logger(AdminPanelService.name);

  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly auditService: AuditService,
    private readonly env: EnvironmentService,
    private readonly typeOrmHealth: TypeOrmHealthIndicator,
    private readonly redisClient: ThrottlerRedisClientProvider,
    private readonly fileService: FileService,
    private readonly securityVersion: SecurityVersionService,
    private readonly platformAdmin: PlatformAdminService,
  ) {}

  /**
   * Layer 2 for the panel's writes (CLAUDE.md §5.2): the controller's PlatformAdminGuard is not reached by a direct service
   * caller, so every write re-checks here. Owner H87 removed the step-up these writes had, which had also refused an
   * Inspect or session-less context.
   */
  private async assertAdminActor(ctx: AuthContext): Promise<void> {
    refuseInspection(ctx);
    await assertActivePlatformAdmin(this.platformAdmin, ctx);
  }

  getGeneral(): GeneralInfo {
    return {
      version: this.env.get('APP_VERSION') || 'dev',
      latestVersion: null,
    };
  }

  /**
   * Explicit organisationId filter (layer 3, CLAUDE.md §5.2), not just RLS
   * (layer 4) — `user` is one of the four tables that only gets ENABLE, not
   * FORCE, RLS (pre-auth login lookup needs it readable before tenant
   * context exists), so a query relying on RLS alone here would return
   * every organisation's users the moment the connecting DB role owns the
   * table (as `rab_owner` currently does for all runtime traffic — see the
   * SECURITY FINDING flagged in this session for the fix at the connection
   * level). This filter makes the endpoint correct independent of that.
   */
  async getRecentUsers(ctx: AuthContext, search?: string): Promise<RecentUserItem[]> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      const qb = manager
        .createQueryBuilder(User, 'u')
        .where('u.organisationId = :orgId', { orgId: ctx.organisationId })
        .andWhere('u.deletedAt IS NULL');
      const trimmed = search?.trim();
      if (trimmed) {
        qb.andWhere('(u.firstName ILIKE :s OR u.lastName ILIKE :s OR u.email ILIKE :s)', { s: `%${trimmed}%` });
      }
      qb.orderBy('u.createdAt', 'DESC').limit(trimmed ? 20 : 10);
      const users = await qb.getMany();
      return users.map((u) => ({
        id: u.id,
        firstName: u.firstName,
        lastName: u.lastName,
        email: u.email,
        createdAt: u.createdAt,
      }));
    });
  }

  async getConfig(ctx: AuthContext): Promise<ConfigResponse> {
    return this.tenantContext.runInTenantContext(ctx, async (manager) => {
      const config = await manager.findOne(PlatformConfig, { where: { organisationId: ctx.organisationId! } });

      return {
        authentication: { method: 'email_password' },
        smtp: {
          host: config?.smtpHost ?? null,
          port: config?.smtpPort ?? null,
          encryption: config?.smtpEncryption ?? null,
          username: config?.smtpUsername ?? null,
          fromName: config?.smtpFromName ?? null,
          fromEmail: config?.smtpFromEmail ?? null,
        },
        storage: { driver: this.env.get('STORAGE_DRIVER') },
        maintenanceMode: {
          enabled: config?.maintenanceModeEnabled ?? false,
          message: config?.maintenanceModeMessage ?? null,
        },
      };
    });
  }

  async updateSmtpConfig(ctx: AuthContext, dto: UpdateSmtpConfigDto): Promise<ConfigResponse> {
    // Informational only: real sends (password resets, invitations, every outbox email) use the EMAIL_SMTP_* environment
    // (email-driver.factory.ts), and no sender in the server or the Worker reads these stored fields. So a stolen admin
    // session that edits them changes only what the Admin Panel shows (audited); it cannot redirect any email or read a
    // password (none is stored). Owner H87 (2026-12-26): no step-up, like Twenty (`admin-panel.resolver.ts`
    // `updateDatabaseConfigVariable`: guards only). Layer 2 is the platform-admin check.
    await this.assertAdminActor(ctx);
    // Decision 105 (owner, 2026-12-09): no SMTP password is stored any more (the column is dropped by
    // DropSmtpPasswordEncrypted1786724300000). Real sends use EMAIL_SMTP_*; the admin test takes the password per request.
    await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      const existing = await manager.findOne(PlatformConfig, { where: { organisationId: ctx.organisationId! } });
      const values = {
        organisationId: ctx.organisationId!,
        smtpHost: dto.host,
        smtpPort: dto.port,
        smtpEncryption: dto.encryption,
        smtpUsername: dto.username,
        smtpFromName: dto.fromName,
        smtpFromEmail: dto.fromEmail,
        updatedBy: ctx.userId,
      };

      if (existing) {
        await manager.update(PlatformConfig, { organisationId: ctx.organisationId! }, values);
      } else {
        await manager.insert(PlatformConfig, values);
      }

      // Never the password, not even hashed — see AuditService.record's own doc comment.
      await this.auditService.record(manager, ctx, AuditAction.PLATFORM_CONFIG_SMTP_UPDATED, {
        metadata: { host: dto.host, port: dto.port, encryption: dto.encryption },
      });
    });
    return this.getConfig(ctx);
  }

  /**
   * SMTP-TLS-01 (#373 re-review N2): a test without a password (which once meant "use the stored one") is audited in its
   * OWN transaction, so the refusal that follows cannot roll it back. Never the password. Since Decision 105 only the
   * 'test' route can reach this: an update no longer carries or keeps a password.
   */
  private async auditStoredPasswordRefused(ctx: AuthContext, route: 'test', target: SmtpTarget, changes: string[]): Promise<void> {
    await this.tenantContext.runInTenantContext(ctx, (manager) =>
      this.auditService.record(manager, ctx, AuditAction.PLATFORM_CONFIG_SMTP_STORED_PASSWORD_REFUSED, {
        metadata: { route, changes, host: target.host, port: target.port, encryption: target.encryption },
      }),
    );
  }

  async setMaintenanceMode(ctx: AuthContext, dto: MaintenanceModeDto): Promise<ConfigResponse> {
    // Owner H87 (2026-12-26): no step-up, like Twenty (`admin-panel.resolver.ts` `setMaintenanceMode`: guards only).
    // Layer 2: Inspect refused and the platform-admin check, then the reason (T1, owner: required; a direct caller has no DTO).
    await this.assertAdminActor(ctx);
    const reason = requireReason(dto?.reason);
    await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      const existing = await manager.findOne(PlatformConfig, { where: { organisationId: ctx.organisationId! } });
      const values = {
        organisationId: ctx.organisationId!,
        maintenanceModeEnabled: dto.enabled,
        maintenanceModeMessage: dto.message,
        updatedBy: ctx.userId,
      };
      if (existing) {
        await manager.update(PlatformConfig, { organisationId: ctx.organisationId! }, values);
      } else {
        await manager.insert(PlatformConfig, values);
      }
      await this.securityVersion.bumpOrganisation(manager, ctx.organisationId!);
      await this.auditService.record(manager, ctx, AuditAction.PLATFORM_CONFIG_MAINTENANCE_MODE_CHANGED, {
        metadata: { enabled: dto.enabled, reason },
      });
    });
    return this.getConfig(ctx);
  }

  /**
   * Tested against unsaved/candidate values. Never reflects the raw connection error to the caller
   * (rab-workforce-architecture.md-style SSRF mitigation — this opens a real socket to an admin-supplied host:port).
   *
   * `assertPublicHost` resolves `dto.host` and rejects loopback/private/link-local/metadata addresses before nodemailer
   * ever opens a socket — see its own doc comment for the residual DNS-rebinding risk this doesn't close.
   *
   * SMTP-TLS-01 (#373 reviews, owner decision on the re-review of ed15009f8): this endpoint NEVER reads or decrypts the
   * stored SMTP password, so it can only send what the admin typed in this request. In this order:
   *   1. a production runtime (`isProductionRuntime`) refuses `encryption: 'none'` together with credentials (400,
   *      before anything else);
   *   2. layer 2: Admin Inspect is refused and the actor must be an active platform admin (owner H87: no step-up any
   *      more, like Twenty's config-variable mutations);
   *   3. `password` is required: without it, 400, audited (`platform_config.smtp_stored_password_refused`, route 'test')
   *      in its own transaction, before any DNS lookup or socket;
   *   4. the test is audited (host, port, encryption, whether a test email was asked for; never a secret or address)
   *      BEFORE any socket is opened: an audit that cannot be written means no test (fail closed);
   *   5. 'starttls' REQUIRES STARTTLS (never a clear-text fallback), 'tls' is implicit TLS.
   */
  async testSmtp(ctx: AuthContext, dto: TestSmtpDto): Promise<{ ok: boolean; message: string }> {
    const hasCredentials = Boolean(dto.username || dto.password);
    if (dto.encryption === 'none' && hasCredentials && isProductionRuntime(process.env)) {
      throw new BadRequestException('An SMTP test with a username or password needs encryption (STARTTLS or TLS) in production.');
    }
    await this.assertAdminActor(ctx);

    const password = dto.password;
    if (!password) {
      await this.auditStoredPasswordRefused(ctx, 'test', dto, ['password_required']);
      throw new BadRequestException('Enter the SMTP password: the test never uses the saved password.');
    }

    try {
      await assertPublicHost(dto.host);
    } catch {
      return { ok: false, message: 'Could not connect. Check the host, port and credentials.' };
    }

    await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      // Never the password or the recipient address, not even hashed — see AuditService.record's own doc comment.
      await this.auditService.record(manager, ctx, AuditAction.PLATFORM_CONFIG_SMTP_TESTED, {
        metadata: { host: dto.host, port: dto.port, encryption: dto.encryption, testEmail: Boolean(dto.sendTo) },
      });
    });

    const transport = nodemailer.createTransport({
      host: dto.host,
      port: dto.port,
      secure: dto.encryption === 'tls',
      // SMTP-TLS-01: "starttls" means STARTTLS is required, never a silent clear-text fallback that would send the
      // password unencrypted.
      requireTLS: dto.encryption === 'starttls',
      ignoreTLS: dto.encryption === 'none',
      auth: dto.username && password ? { user: dto.username, pass: password } : undefined,
      // Bounded like the health probes: an admin request never hangs on nodemailer's two-minute defaults.
      connectionTimeout: SMTP_TEST_TIMEOUT_MS,
      greetingTimeout: SMTP_TEST_TIMEOUT_MS,
      socketTimeout: SMTP_TEST_TIMEOUT_MS,
    });

    try {
      await transport.verify();
      if (dto.sendTo) {
        await transport.sendMail({
          to: dto.sendTo,
          from: dto.username || dto.sendTo,
          subject: 'rab — SMTP test email',
          text: 'This is a test email from your rab workspace Admin Panel.',
        });
      }
      return { ok: true, message: dto.sendTo ? 'Test email sent.' : 'Connection succeeded.' };
    } catch (error) {
      this.logger.warn(`SMTP test failed for host ${dto.host}: ${(error as Error).message}`);
      return { ok: false, message: 'Could not connect. Check the host, port and credentials.' };
    } finally {
      transport.close();
    }
  }

  async getHealth(): Promise<HealthCheckItem[]> {
    const [database, email, storage, redis, worker] = await Promise.all([
      this.checkDatabase(),
      this.checkEmail(),
      this.checkStorage(),
      this.checkRedis(),
      this.checkWorker(),
    ]);
    return [
      database,
      { name: 'API', status: HealthStatus.OPERATIONAL },
      email,
      storage,
      redis,
      worker,
    ];
  }

  private async checkDatabase(): Promise<HealthCheckItem> {
    try {
      // See HealthController's matching comment — Terminus's 1000ms default is too tight for a managed Postgres.
      await this.typeOrmHealth.pingCheck('database', { timeout: 5_000 });
      return { name: 'Database', status: HealthStatus.OPERATIONAL };
    } catch (error) {
      return { name: 'Database', status: HealthStatus.DOWN, detail: (error as Error).message };
    }
  }

  private async checkEmail(): Promise<HealthCheckItem> {
    if (this.env.get('EMAIL_DRIVER') !== 'SMTP') {
      return { name: 'Email / SMTP', status: HealthStatus.UNKNOWN, detail: 'No SMTP driver configured.' };
    }
    try {
      const transport = nodemailer.createTransport({
        host: this.env.get('EMAIL_SMTP_HOST'),
        port: this.env.get('EMAIL_SMTP_PORT'),
        // SMTP-TLS-01: the same TLS options as the real sends, so the probe reports what a send would do.
        ...smtpTlsOptions(this.env.get('EMAIL_SMTP_PORT'), this.env.get('EMAIL_SMTP_NO_TLS')),
      });
      try {
        await transport.verify();
      } finally {
        transport.close();
      }
      return { name: 'Email / SMTP', status: HealthStatus.OPERATIONAL };
    } catch {
      return { name: 'Email / SMTP', status: HealthStatus.DOWN };
    }
  }

  private async checkStorage(): Promise<HealthCheckItem> {
    try {
      await this.fileService.healthProbe();
      return { name: 'Storage', status: HealthStatus.OPERATIONAL };
    } catch (error) {
      return { name: 'Storage', status: HealthStatus.DOWN, detail: (error as Error).message };
    }
  }

  private async checkRedis(): Promise<HealthCheckItem> {
    try {
      const pong = await this.redisClient.client.ping();
      return { name: 'Redis / Cache', status: pong === 'PONG' ? HealthStatus.OPERATIONAL : HealthStatus.DEGRADED };
    } catch {
      return { name: 'Redis / Cache', status: HealthStatus.DOWN };
    }
  }

  private async checkWorker(): Promise<HealthCheckItem> {
    try {
      const value = await this.redisClient.client.get(WORKER_HEARTBEAT_KEY);
      if (!value) return { name: 'Worker', status: HealthStatus.UNKNOWN, detail: 'No heartbeat seen yet.' };
      const ageSeconds = (Date.now() - Number(value)) / 1000;
      if (ageSeconds > WORKER_HEARTBEAT_TTL_SECONDS) {
        return { name: 'Worker', status: HealthStatus.DEGRADED, detail: 'Heartbeat is stale.' };
      }
      return { name: 'Worker', status: HealthStatus.OPERATIONAL };
    } catch {
      return { name: 'Worker', status: HealthStatus.UNKNOWN };
    }
  }
}
