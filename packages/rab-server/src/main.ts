import { releaseEarlyBootSignalGuard } from './engine/utils/early-boot-signal-guard'; // MUST stay the first import
import 'dotenv/config';
import './database/owner-login/one-url-env'; // One-URL plan §2: before anything reads PG_DATABASE_URL
import './instrument';

import { Logger } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import helmet from 'helmet';
import { DataSource } from 'typeorm';

import { AppModule } from './app.module';
import { EnvironmentService } from './engine/core-modules/environment/environment.service';
import { assertRuntimeDbRole } from './engine/utils/assert-runtime-db-role';
import { assertRuntimeSearchPathPinned } from './database/postgres/runtime-search-path';
import { applyGlobalValidationPipe } from './engine/utils/global-validation-pipe';
import { buildTrustProxyPredicate } from './engine/utils/trusted-proxy.util';
import { buildCorsOptionsDelegate, WorkspaceOriginTrustService } from './engine/core-modules/workspace-host/workspace-origin-trust.service';
import { WorkspaceHostResolverService } from './engine/core-modules/workspace-host/workspace-host-resolver.service';
import { assertHwsStartupInvariants, HwsStartupError } from './database/typeorm/core/hws-startup-guard';
import { assertRuntimeDatabaseIdentity, RuntimeDbError } from './database/typeorm/core/runtime-database-guard';
import { runDatabaseBootGates } from './database/boot-checks/database-boot-gates';
import { installSessionRoleResetOnDataSource } from './database/postgres/session-role-reset';
import { startSecurityPostureMonitoring } from './engine/core-modules/health/security-readiness';
import { reportPlatformAdminMfaOverride } from './engine/core-modules/environment/platform-admin-mfa-production';
import { isProductionRuntime } from './engine/core-modules/throttler/rate-limit-bypass';
import { redisProductionWarnings } from './engine/core-modules/environment/env.validation';
import { installHttpFirstShutdown } from './engine/utils/http-first-shutdown';
import { RealtimeConnectionRegistryService } from './engine/core-modules/realtime/realtime-connection-registry.service';
import { assertOneAddressProduction, OneAddressInputs, sameSiteNoneOverrideActive } from './engine/core-modules/environment/one-address';
import { authCookieSameSiteStartupWarning } from './engine/core-modules/auth/constants/cookie-attributes';
import { clearBootRefusals, waitAfterBootRefusal } from './engine/utils/boot-refusal-backoff';
import { cacheControlMiddleware } from './engine/core-modules/http-cache/cache-control.middleware';

/** What a refusal must close before it waits (perf step 7: the back-off wait holds no database or Redis connection). */
const opened: { app?: INestApplication; stopMonitoring?: () => void } = {};
let refusal: Promise<never> | undefined;
/** Upper bound on closing the half-started app before the wait (a hung close must not turn the refusal into a hang). */
const REFUSAL_CLOSE_TIMEOUT_MS = 10_000;

/**
 * Refuses to start: prints a sanitised reason, closes what this start opened, waits the growing back-off (perf step 7,
 * engine/utils/boot-refusal-backoff.ts: 15 s, 30 s, 60 s ... at most 30 min, counted in Redis across restarts, so a
 * restart policy cannot turn a refusal into a restart storm against the database) and exits non-zero. Idempotent: a second
 * refusal while the first one waits returns the same promise. The app's listener is never opened before a refusal; after
 * more than 3 refusals in a row the wait itself serves only a 503 health responder on PORT (owner item 8b).
 */
function refuseStartup(error: unknown): Promise<never> {
  if (refusal) return refusal;
  const message = error instanceof Error ? error.message : 'unknown error';
  // eslint-disable-next-line no-console
  console.error(
    error instanceof RuntimeDbError
      ? `[runtime-db-guard] refused: ${message}`
      : error instanceof HwsStartupError
        ? `[hws-startup-guard] refused: ${message}`
        : message,
  );
  refusal = (async (): Promise<never> => {
    let closed = true;
    try {
      opened.stopMonitoring?.();
      if (opened.app) {
        let timer: NodeJS.Timeout | undefined;
        closed = await Promise.race([
          opened.app.close().then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), REFUSAL_CLOSE_TIMEOUT_MS);
          }),
        ]).finally(() => timer && clearTimeout(timer));
      }
    } catch {
      closed = false;
    }
    // Review L3: a close that failed or hung may still hold database / Redis connections; exiting releases them, so no
    // wait then (the wait must never hold a connection). Otherwise the growing back-off.
    if (closed) await waitAfterBootRefusal({ label: 'rab-server' });
    process.exit(1);
  })();
  return refusal;
}

async function bootstrap(): Promise<void> {
  // RUNTIME boundary: the database identity is verified BEFORE NestFactory opens any connection or any listener.
  await assertRuntimeDatabaseIdentity('api').catch(refuseStartup);
  // Phase B boot gates (role, version, extensions, deployment identity, FORCE RLS, TLS, pending migrations), before Nest.
  const gateReport = await runDatabaseBootGates('api').catch(refuseStartup);
  const app = await NestFactory.create(AppModule);
  opened.app = app;
  await assertRuntimeDbRole(app.get(DataSource), 'API server');
  // H144 (a): the runtime pool's sessions must really start with the search_path pin (a pooler may drop startup options).
  await assertRuntimeSearchPathPinned('API runtime pool', (sql) => app.get(DataSource).query(sql));
  // Owner-login architecture (Agent 3's controls): RESET ROLE on every checkout of the request pool (idempotent; the
  // tenant context installs it too), then the external security audit sink and the semantic posture monitor, whose drift
  // turns /readyz and /healthz 503 (security-readiness.ts; memory only). An invalid audit-sink configuration refuses to start.
  installSessionRoleResetOnDataSource(app.get(DataSource));
  // A refusal here propagates to bootstrap()'s catch (refuseStartup), like every other step.
  const securityMonitoring = startSecurityPostureMonitoring({ dataSource: app.get(DataSource), baseline: gateReport.semanticBaseline, processLabel: 'api process' });
  opened.stopMonitoring = securityMonitoring.stop;
  const environmentService = app.get(EnvironmentService);
  // BUG-001 (fail closed): production serves the web app and the API on one address through the edge Worker; refuse to
  // start without its proxy secret, with a web API URL other than the relative /rest/v1, or with AUTH_COOKIE_SAME_SITE=none
  // and no written override (one-address.ts). API only: the Worker process never receives web traffic.
  const oneAddress: OneAddressInputs = {
    isProduction: environmentService.get('NODE_ENV') === 'production' || isProductionRuntime(process.env),
    edgeProxySecret: environmentService.edgeProxySecret,
    viteApiUrl: environmentService.get('VITE_API_URL'),
    sameSite: environmentService.get('AUTH_COOKIE_SAME_SITE'),
    sameSiteNoneOverride: environmentService.get('AUTH_COOKIE_SAME_SITE_NONE_OVERRIDE_UNSAFE'),
  };
  try {
    assertOneAddressProduction(oneAddress);
  } catch (error) {
    return refuseStartup(error);
  }
  const sameSiteWarning = authCookieSameSiteStartupWarning(environmentService.get('AUTH_COOKIE_SAME_SITE'));
  if (sameSiteWarning) console.warn(sameSiteWarning); // eslint-disable-line no-console
  if (sameSiteNoneOverrideActive(oneAddress)) {
    // Names only, never the reason text (it may name people or tickets).
    console.warn('[auth-cookies] WARNING: AUTH_COOKIE_SAME_SITE_NONE_OVERRIDE_UNSAFE is set: production runs with SameSite=None (BUG-001 rollback).'); // eslint-disable-line no-console
  }
  // Step 6, owner decision 5d: a production Redis without a password (private network only) or with a password shorter than
  // 32 characters is a WARNING, never a refusal (env validation already refused a public Redis without password + TLS).
  for (const warning of redisProductionWarnings(process.env)) new Logger('Redis').warn(warning);
  // Owner decision 2 + review of #327: env validation already refused a production start with platform-admin MFA off and
  // no override; an active break-glass override is logged and audited here, every start (an unwritable event refuses).
  await reportPlatformAdminMfaOverride({
    env: {
      AUTH_MFA_ENFORCE_PLATFORM_ADMIN: environmentService.get('AUTH_MFA_ENFORCE_PLATFORM_ADMIN'),
      AUTH_MFA_PLATFORM_ADMIN_OVERRIDE_UNSAFE: environmentService.get('AUTH_MFA_PLATFORM_ADMIN_OVERRIDE_UNSAFE'),
    },
    // The same any-signal production predicate as env validation (NODE_ENV, RAB_RUNTIME_ENV or DB_TARGET).
    production: environmentService.get('NODE_ENV') === 'production' || isProductionRuntime(process.env),
    sink: securityMonitoring.sink,
    processLabel: 'api process',
    log: (line) => console.error(line), // eslint-disable-line no-console
  }).catch(refuseStartup);
  // HWS runtime cutover (Part 26; Part C4: on every start, HWS is the only mode): a hole in the registry, the entity/schema
  // classification, or the migrations-table qualification is refused here, before any request or job.
  await assertHwsStartupInvariants(app.get(DataSource)).catch(refuseStartup);
  // SIGTERM/SIGINT -> stop accepting connections, let in-flight requests finish, then close Postgres/Redis/BullMQ
  // (each provider's onModuleDestroy). Without this Node exits immediately and drops in-flight requests and connections.
  // XR-09: in THAT order. Nest's own enableShutdownHooks() quits the Redis/queue clients first and closes HTTP last, so the
  // throttler answered 503 to every credential request during the stop window (engine/utils/http-first-shutdown.ts).
  // R3: the realtime streams end in staggered batches inside the drain, not all in one instant (no reconnect storm).
  const realtimeRegistry = app.get(RealtimeConnectionRegistryService);
  installHttpFirstShutdown(app, { closeStreams: (budgetMs) => realtimeRegistry.drainStreams(budgetMs) });
  releaseEarlyBootSignalGuard(); // the HTTP-first SIGTERM/SIGINT handling is now installed

  // SEC-03 / PHASE 11 EDGE-01: without `trust proxy`, Express ignores
  // `X-Forwarded-For` entirely (default `trust proxy = false`), so every
  // request — from every distinct real client — reaches `req.ip`/`req.ips`
  // as whichever proxy fronts this service instead of the real caller: the
  // rate limiter (`RabThrottlerModule`) would then bucket every caller
  // together under one shared address, letting one abusive client exhaust
  // the limit for everyone else.
  //
  // The function form (not a bare hop-count number, and never `true`) only
  // trusts an X-Forwarded-For entry as a proxy hop when that entry's own
  // address is itself listed in `TRUSTED_PROXY_CIDRS` — see
  // `trusted-proxy.util.ts`'s doc comment for why header PRESENCE was never
  // sufficient proof on its own. Empty by default: an unconfigured
  // deployment trusts no hop at all, and `req.ip` resolves to the raw
  // socket peer for every caller — always safe, never a spoofing vector,
  // even though it means every real caller behind an actual,
  // still-unconfigured proxy shares one address until that proxy's address
  // range is added to the config. `resolveClientIp`
  // (`engine/utils/client-ip.util.ts`, used by the throttler and by
  // `login_history`'s IP column) additionally prefers Cloudflare's own
  // `CF-Connecting-IP` header over this resolution, but ONLY for a peer
  // this SAME predicate already trusts — never unconditionally.
  // Owner H24: the Cache-Control of every response this API writes (no-store for the sensitive routes, errors and cookie
  // responses; private, no-cache otherwise). Registered first, so it also covers what runs before AppModule's middleware
  // (Nest's body parsers refusing a body, the CORS preflight answer below).
  app.use(cacheControlMiddleware);

  app
    .getHttpAdapter()
    .getInstance()
    .set('trust proxy', buildTrustProxyPredicate(environmentService.trustedProxyCidrs));

  // The one shared configuration (whitelist + forbidNonWhitelisted + transform); every test bootstrap applies the same.
  applyGlobalValidationPipe(app);

  // cookie-parser is registered in AppModule.configure(), not here — see
  // that comment for why (test bootstraps never run this function at all).

  // Helmet's default Cross-Origin-Resource-Policy is 'same-origin' — correct
  // for a server that also serves its own HTML, wrong here: this is a pure
  // JSON API that `rab-front`/`rab-mobile` call cross-origin by design (CORS
  // above is the actual access control). 'cross-origin' is Helmet's own
  // documented setting for exactly this API-server shape.
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

  // Explicit origin allowlist from env, never "*" — rab-workforce-architecture.md §5.5.
  // Function form (not the plain corsOrigins array) so a workspace subdomain origin can
  // also be trusted — see EnvironmentService.isTrustedOrigin's own doc comment for the
  // exact rule. Never reflects an arbitrary Origin: a request from an untrusted origin is
  // rejected (`callback(null, false)`), not allowed through with no CORS headers.
  //
  // Wave 3 lane H: the callback first resolves a workspace-shaped Origin against the host-label registry (READY workspace,
  // exact canonical origin — see WorkspaceOriginTrustService), then applies the same synchronous predicate every other
  // consumer uses. Any failure means "not allowed".
  // W6-E2E-03: per request. On a workspace host only that host's own origin (and CORS_ORIGINS) may read credentialed
  // responses; other workspaces' origins are trusted for their own hosts only (buildCorsOptionsDelegate).
  app.enableCors(
    buildCorsOptionsDelegate(app.get(WorkspaceOriginTrustService), app.get(WorkspaceHostResolverService), {
      credentials: true,
      exposedHeaders: ['Retry-After'],
    }),
  );

  const port = environmentService.get('PORT');

  await app.listen(port);
  // eslint-disable-next-line no-console
  console.log(`rab-server listening on :${port}`);
  // Perf step 7: started — the next refusal waits from the base again (best effort; the count also expires on its own).
  await clearBootRefusals();
}

// Every failure that reaches bootstrap() (the refusals above, and anything else that throws there, e.g. the runtime role
// check or listen) takes the same path: sanitised message, close, growing back-off, exit 1. Before perf step 7 such an
// error outside the explicit refusals was an unhandled rejection that exited at once. NOT covered: a failure inside
// NestFactory.create (module / provider init, environment validation): Nest's default abortOnError exits 1 itself.
bootstrap().catch(refuseStartup);
