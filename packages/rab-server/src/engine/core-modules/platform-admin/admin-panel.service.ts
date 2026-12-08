import { HealthStatus, HealthStatusType } from '@rab/shared';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { TypeOrmHealthIndicator } from '@nestjs/terminus';
import nodemailer from 'nodemailer';
import { EntityManager } from 'typeorm';

import { AuditAction, AuditService } from '../audit/audit.service';
import { SecurityVersionService } from '../auth/services/security-version.service';
import { StepUpReauthService } from '../auth/services/step-up-reauth.service';
import { EnvironmentService } from '../environment/environment.service';
import { smtpTlsOptions } from '../email/smtp-tls-options';
import { SecretEncryptionService } from '../secret-encryption/secret-encryption.service';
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
import { requireReason } from './admin-actor';

/** The admin SMTP test's connection, greeting and inactivity bound. */
const SMTP_TEST_TIMEOUT_MS = 10_000;

/** The saved SMTP target a stored password belongs to, and a candidate target (an update or a test). */
interface SmtpTarget {
  host: string;
  port: number;
  username?: string | null;
  encryption: string;
}

/**
 * SMTP-TLS-01 (#373 re-review F1): the stored SMTP password is bound to the host, port, username and encryption it was
 * saved with. Returns what differs between that saved target and a candidate (empty = the same target). Encryption
 * 'none' never qualifies: the password would cross the network in clear text.
 */
export function storedSmtpTargetChanges(
  stored: Pick<PlatformConfig, 'smtpHost' | 'smtpPort' | 'smtpUsername' | 'smtpEncryption'>,
  target: SmtpTarget,
): string[] {
  const changes: string[] = [];
  if ((stored.smtpHost ?? null) !== target.host) changes.push('host');
  if ((stored.smtpPort ?? null) !== target.port) changes.push('port');
  if ((stored.smtpUsername ?? null) !== (target.username ?? null)) changes.push('username');
  if ((stored.smtpEncryption ?? null) !== target.encryption) changes.push('encryption');
  if (target.encryption === 'none') changes.push('encryption_none');
  return changes;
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
  hasPassword: boolean;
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
    private readonly secretEncryption: SecretEncryptionService,
    private readonly typeOrmHealth: TypeOrmHealthIndicator,
    private readonly redisClient: ThrottlerRedisClientProvider,
    private readonly fileService: FileService,
    private readonly securityVersion: SecurityVersionService,
    private readonly stepUp: StepUpReauthService,
  ) {}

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
      const config = await this.loadSmtpConfig(manager, ctx);
      const hasPassword = Boolean(config?.smtpPasswordEncrypted);

      return {
        authentication: { method: 'email_password' },
        smtp: {
          host: config?.smtpHost ?? null,
          port: config?.smtpPort ?? null,
          encryption: config?.smtpEncryption ?? null,
          username: config?.smtpUsername ?? null,
          fromName: config?.smtpFromName ?? null,
          fromEmail: config?.smtpFromEmail ?? null,
          hasPassword,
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
    // Lane D (M10-2): who receives every outgoing email (incl. password-reset links) — a recent step-up is required.
    await this.stepUp.assertRecentStepUp(ctx, 'platform.smtp_config.update');
    const refusedChanges = await this.tenantContext.runInTenantContext(ctx, async (manager): Promise<string[] | null> => {
      const existing = await this.loadSmtpConfig(manager, ctx);
      // SMTP-TLS-01 (#373 re-review F1): keeping the stored password is allowed only for the target it was saved for.
      // Otherwise a stepped-up session could move the host to its own relay and let the test endpoint send it there.
      if (!dto.password && existing?.smtpPasswordEncrypted) {
        const changes = storedSmtpTargetChanges(existing, dto);
        if (changes.length > 0) return changes;
      }
      const passwordEncrypted = dto.password
        ? this.secretEncryption.encrypt(dto.password)
        : existing?.smtpPasswordEncrypted;

      const values = {
        organisationId: ctx.organisationId!,
        smtpHost: dto.host,
        smtpPort: dto.port,
        smtpEncryption: dto.encryption,
        smtpUsername: dto.username,
        smtpFromName: dto.fromName,
        smtpFromEmail: dto.fromEmail,
        smtpPasswordEncrypted: passwordEncrypted,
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
      return null;
    });
    if (refusedChanges) {
      await this.auditStoredPasswordRefused(ctx, 'update', dto, refusedChanges);
      throw new BadRequestException('Re-enter the SMTP password when changing the host, port, username or encryption');
    }
    return this.getConfig(ctx);
  }

  /** The tenant's platform_config row INCLUDING the hidden (`select: false`) encrypted password column. */
  private loadSmtpConfig(manager: EntityManager, ctx: AuthContext): Promise<PlatformConfig | null> {
    // The PROPERTY path: `pc.smtp_password_encrypted` (the column name) is selected unaliased and never hydrated.
    return manager
      .createQueryBuilder(PlatformConfig, 'pc')
      .addSelect('pc.smtpPasswordEncrypted')
      .where('pc.organisation_id = :id', { id: ctx.organisationId })
      .getOne();
  }

  /**
   * SMTP-TLS-01 (#373 re-review N2): an attempt to use the stored password for another target is audited in its OWN
   * transaction, so the refusal that follows cannot roll it back. Never the password.
   */
  private async auditStoredPasswordRefused(ctx: AuthContext, route: 'update' | 'test', target: SmtpTarget, changes: string[]): Promise<void> {
    await this.tenantContext.runInTenantContext(ctx, (manager) =>
      this.auditService.record(manager, ctx, AuditAction.PLATFORM_CONFIG_SMTP_STORED_PASSWORD_REFUSED, {
        metadata: { route, changes, host: target.host, port: target.port, encryption: target.encryption },
      }),
    );
  }

  async setMaintenanceMode(ctx: AuthContext, dto: MaintenanceModeDto): Promise<ConfigResponse> {
    // Admin panel follow-up (T1, owner: required): the reason is re-validated here (layer 2; a direct caller has no DTO)
    // BEFORE the step-up, so a missing reason is a 400 and never costs the admin a re-authentication.
    const reason = requireReason(dto?.reason);
    await this.stepUp.assertRecentStepUp(ctx, 'platform.maintenance_mode.update');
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
   * SMTP-TLS-01 follow-up (security review of #373, F1): the STORED SMTP password is a secret this endpoint must never
   * hand to an arbitrary host. So, in this order:
   *   1. a production runtime (`isProductionRuntime`) refuses `encryption: 'none'` together with credentials (400,
   *      before anything else);
   *   2. a recent step-up is required (`platform.smtp_config.test`, as for updating the settings) before any read or
   *      decrypt, so a hijacked session alone cannot run it;
   *   3. the stored password is used ONLY when `password` is omitted AND host, port, username and encryption equal the
   *      saved ones AND the encryption is not 'none' (`storedSmtpTargetChanges`); anything else needs the password typed
   *      in: 400, audited in its own transaction, nothing decrypted, checked before any DNS lookup. updateSmtpConfig keeps
   *      that binding true: it never keeps the stored password for a changed target;
   *   4. the test is audited (host, port, encryption, whether the stored password was used; never a secret or address)
   *      BEFORE any socket is opened: an audit that cannot be written means no test (fail closed);
   *   5. 'starttls' REQUIRES STARTTLS (never a clear-text fallback), 'tls' is implicit TLS.
   */
  async testSmtp(ctx: AuthContext, dto: TestSmtpDto): Promise<{ ok: boolean; message: string }> {
    const hasCredentials = Boolean(dto.username || dto.password);
    if (dto.encryption === 'none' && hasCredentials && isProductionRuntime(process.env)) {
      throw new BadRequestException('An SMTP test with a username or password needs encryption (STARTTLS or TLS) in production.');
    }
    await this.stepUp.assertRecentStepUp(ctx, 'platform.smtp_config.test');

    let password = dto.password;
    let usedStoredPassword = false;
    if (!password && dto.username) {
      const refusedChanges = await this.tenantContext.runInTenantContext(ctx, async (manager): Promise<string[] | null> => {
        const stored = await this.loadSmtpConfig(manager, ctx);
        if (!stored?.smtpPasswordEncrypted) return ['no_stored_password'];
        const changes = storedSmtpTargetChanges(stored, dto);
        if (changes.length > 0) return changes;
        password = this.secretEncryption.decrypt(stored.smtpPasswordEncrypted);
        usedStoredPassword = true;
        return null;
      });
      if (refusedChanges) {
        if (!refusedChanges.includes('no_stored_password')) await this.auditStoredPasswordRefused(ctx, 'test', dto, refusedChanges);
        throw new BadRequestException('Enter the SMTP password: the saved password is only used for the saved host, port, username and encryption, never without encryption.');
      }
    }

    try {
      await assertPublicHost(dto.host);
    } catch {
      return { ok: false, message: 'Could not connect. Check the host, port and credentials.' };
    }

    await this.tenantContext.runInTenantContext(ctx, async (manager) => {
      // Never the password or the recipient address, not even hashed — see AuditService.record's own doc comment.
      await this.auditService.record(manager, ctx, AuditAction.PLATFORM_CONFIG_SMTP_TESTED, {
        metadata: { host: dto.host, port: dto.port, encryption: dto.encryption, usedStoredPassword, testEmail: Boolean(dto.sendTo) },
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
