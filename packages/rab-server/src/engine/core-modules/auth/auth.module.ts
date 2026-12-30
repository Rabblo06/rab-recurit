import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';

import { ThrottlerRedisClientModule } from '../throttler/throttler-redis-client.module';
import { AwaitCacheDeletesInterceptor } from '../session-snapshot-cache/await-cache-deletes.interceptor';
import { SessionSnapshotCacheService } from '../session-snapshot-cache/session-snapshot-cache.service';
import { AuthController } from './controllers/auth.controller';
import { GoogleAuthController } from './controllers/google-auth.controller';
import { MicrosoftAuthController } from './controllers/microsoft-auth.controller';
import { OAuthHandoffController } from './controllers/oauth-handoff.controller';
import { MfaAdminController, MfaController } from './controllers/mfa.controller';
import { MfaStore } from './mfa/mfa-store';
import { MfaChallengeService } from './services/mfa-challenge.service';
import { MfaFactorService } from './services/mfa-factor.service';
import { MfaLoginService } from './services/mfa-login.service';
import { MfaManagementService } from './services/mfa-management.service';
import { AccountInviteService } from './services/account-invite.service';
import { AccountLifecycleService } from './services/account-lifecycle.service';
import { AuthCacheRedisClientProvider } from './services/auth-cache-redis-client.provider';
import { AuthContextCacheService } from './services/auth-context-cache.service';
import { AuthSecuritySnapshotService } from './services/auth-security-snapshot.service';
import { AuthService } from './services/auth.service';
import { LoginAttemptLimiterService } from './services/login-attempt-limiter.service';
import { PasswordResetEmailLimiterService } from './services/password-reset-email-limiter.service';
import { AuthCookieMigrationService } from './services/auth-cookie-migration.service';
import { LoginSecondFactorPolicyService } from './services/login-second-factor-policy.service';
import { OAuthInvitationHandlerRegistry } from './services/oauth-invitation-handler.registry';
import { OAuthSignInFlowService } from './services/oauth-sign-in-flow.service';
import { OAuthTransactionStateService } from './services/oauth-transaction-state.service';
import { OidcClientFactoryService } from './services/oidc-client-factory.service';
import { OidcLoginService } from './services/oidc-login.service';
import { OrganisationAuthProvidersService } from './services/organisation-auth-providers.service';
import { PasswordHashingService } from './services/password-hashing.service';
import { PasswordSessionRevocationService } from './services/password-session-revocation.service';
import { SecurityVersionService } from './services/security-version.service';
import { SessionValidityService } from './services/session-validity.service';
import { StepUpReauthService } from './services/step-up-reauth.service';
import { MfaSecurityNoticeService } from './services/mfa-security-notice.service';
import { OidcReauthService } from './services/oidc-reauth.service';
import { UserAuthIdentityService } from './services/user-auth-identity.service';
import { UserSessionCacheService } from './services/user-session-cache.service';
import { AccessTokenService } from './token/services/access-token.service';
import { PasswordResetTokenService } from './token/services/password-reset-token.service';
import { RefreshTokenService } from './token/services/refresh-token.service';
import { ActiveAccountGuard } from './guards/active-account.guard';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { MaintenanceModeGuard } from './guards/maintenance-mode.guard';
import { MustResetPasswordGuard } from './guards/must-reset-password.guard';
import { OrganisationSuspendedGuard } from './guards/organisation-suspended.guard';

import { IssuedRecoveryCodeService } from './two-factor/issued-recovery-code.service';
import { OrganisationTwoFactorRequirementService } from './two-factor/organisation-two-factor-requirement.service';
import { IssuedRecoveryCodeStore, OrganisationTwoFactorRequirementStore, SqlIssuedRecoveryCodeStore, SqlOrganisationTwoFactorRequirementStore } from './two-factor/two-factor-stores';

@Module({
  // No default secret/options here — AccessTokenService passes its purpose key
  // (keyring kid, or the HKDF-derived default) explicitly on every sign()/verify()
  // call, so no APP_SECRET-rooted key is ever duplicated into JwtModule config.
  imports: [JwtModule.register({}), ThrottlerRedisClientModule],
  controllers: [AuthController, GoogleAuthController, MicrosoftAuthController, OAuthHandoffController, MfaController, MfaAdminController],
  providers: [
    AuthService,
    AccountLifecycleService,
    AccountInviteService,
    PasswordHashingService,
    AccessTokenService,
    RefreshTokenService,
    PasswordResetTokenService,
    SessionValidityService,
    AuthSecuritySnapshotService,
    SecurityVersionService,
    AuthCacheRedisClientProvider,
    AuthContextCacheService,
    UserSessionCacheService,
    // Recruit §7 (H47 Y3): a request answers only after its session-cache deletes land (USER_SESSION_SNAPSHOT_CACHE_ENABLED only).
    { provide: APP_INTERCEPTOR, useClass: AwaitCacheDeletesInterceptor },
    // Recruit §7 PR B: the session-snapshot cache (USER_SESSION_SNAPSHOT_CACHE_ENABLED, default false).
    SessionSnapshotCacheService,
    OrganisationAuthProvidersService,
    UserAuthIdentityService,
    OAuthTransactionStateService,
    OidcClientFactoryService,
    OidcLoginService,
    OAuthSignInFlowService,
    OAuthInvitationHandlerRegistry,
    LoginSecondFactorPolicyService,
    LoginAttemptLimiterService,
    PasswordResetEmailLimiterService,
    AuthCookieMigrationService,
    PasswordSessionRevocationService,
    JwtAuthGuard,
    ActiveAccountGuard,
    MustResetPasswordGuard,
    MaintenanceModeGuard,
    OrganisationSuspendedGuard,
    StepUpReauthService,
    // Wave 4 lane MFA
    MfaStore,
    MfaChallengeService,
    MfaFactorService,
    MfaLoginService,
    MfaManagementService,
    // Account security step 1
    MfaSecurityNoticeService,
    OidcReauthService,
    // Admin sign-in like Twenty, PR 4 (owner H68): the SQL stores over the TW-2 column and the TW-5 table
    // (OrganisationRequireTwoFactor1786724411000, MfaIssuedRecoveryCode1786724412000).
    { provide: OrganisationTwoFactorRequirementStore, useClass: SqlOrganisationTwoFactorRequirementStore },
    { provide: IssuedRecoveryCodeStore, useClass: SqlIssuedRecoveryCodeStore },
    OrganisationTwoFactorRequirementService,
    IssuedRecoveryCodeService,
  ],
  exports: [
    // Wave 4 lane MFA: LoginHandoffModule issues the workspace-host session through the same AuthService.
    AuthService,
    AccessTokenService,
    AccountLifecycleService,
    AccountInviteService,
    JwtAuthGuard,
    ActiveAccountGuard,
    MustResetPasswordGuard,
    MaintenanceModeGuard,
    OrganisationSuspendedGuard,
    PasswordHashingService,
    PasswordResetTokenService,
    RefreshTokenService,
    SessionValidityService,
    AuthSecuritySnapshotService,
    SecurityVersionService,
    AuthContextCacheService,
    UserSessionCacheService,
    SessionSnapshotCacheService,
    OrganisationAuthProvidersService,
    UserAuthIdentityService,
    StepUpReauthService,
    // Owner H123: the own-email change asks the same policy whether an enrolment is required and missing.
    LoginSecondFactorPolicyService,
    OAuthInvitationHandlerRegistry,
    // Redis checkpoint — Core/Workspace Metadata Cache: exported so EntityCacheModule can reuse
    // this exact fail-fast client (same REDIS_URL, same bounded-timeout config already tuned for
    // a request's hot path) instead of opening a second connection. See that provider's own doc
    // comment for why its timeout/retry shape differs from BullMQ's/the throttler's own client.
    AuthCacheRedisClientProvider,
    // PR 4: the identity module's workspace / admin settings and the membership module's CEO route use these.
    OrganisationTwoFactorRequirementService,
    IssuedRecoveryCodeService,
    // UserDeletionService revokes a deleted account's live issued codes in the soft-delete transaction (TW-5 §5.4 rev 4).
    IssuedRecoveryCodeStore,
    // #557 delta review I1: EmailChangeService.confirm reads the switch again inside its transaction (FOR SHARE).
    OrganisationTwoFactorRequirementStore,
  ],
})
export class AuthModule {}
