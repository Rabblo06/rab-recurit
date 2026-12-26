/**
 * Admin sign-in like Twenty, PR 7 (doc row 12): configuration of the optional platform-admin identity proxy.
 *
 * Behaviour modelled on Twenty (read, not copied; AGPL): the four variables are all or nothing, and a partial
 * configuration refuses to boot (twenty-config/utils/get-missing-server-admin-identity-assertion-variables.util.ts:17-33,
 * applied at twenty-config/config-variables.ts:2907-2917). Crewflow adds checks Twenty does not make: the header name must
 * be a plain HTTP token that is not one the API already reads for something else, and the key URL must be https
 * (production: not localhost) with no credentials in it.
 *
 * Pure functions only, so env.validation.ts (boot) and AdminIdentityAssertionService (runtime) read the same rules.
 */

export const ADMIN_IDENTITY_ASSERTION_VARIABLES = [
  'PLATFORM_ADMIN_IDENTITY_ASSERTION_HEADER',
  'PLATFORM_ADMIN_IDENTITY_ASSERTION_JWKS_URL',
  'PLATFORM_ADMIN_IDENTITY_ASSERTION_ISSUER',
  'PLATFORM_ADMIN_IDENTITY_ASSERTION_AUDIENCE',
] as const;

export type AdminIdentityAssertionVariable = (typeof ADMIN_IDENTITY_ASSERTION_VARIABLES)[number];

export interface AdminIdentityAssertionConfig {
  /** Lower-case, as Node exposes incoming header names. */
  header: string;
  jwksUrl: string;
  issuer: string;
  audience: string;
}

/** Header names the API already gives another meaning, or that a client fully controls for other reasons. */
const RESERVED_HEADERS = new Set([
  'authorization',
  'cookie',
  'host',
  'origin',
  'referer',
  'user-agent',
  'x-application-target',
  'x-client-platform',
  'x-client-capabilities',
  'x-inspect-session-id',
  'x-crewflow-background',
  'x-crewflow-expected-session-id',
]);

const HEADER_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

function valueOf(env: Partial<Record<AdminIdentityAssertionVariable, unknown>>, name: AdminIdentityAssertionVariable): string | undefined {
  const raw = env[name];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  // Compose passes an unset `${X:-}` as an empty string: that is "off", never a value.
  return trimmed === '' ? undefined : trimmed;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost');
}

/**
 * Every reason the configuration cannot be used, by variable name only (never a value). Empty = usable or off.
 * `production`: the key URL must be https and not loopback. Outside production a loopback http URL is allowed, for a
 * local mock identity provider.
 */
export function adminIdentityAssertionConfigProblems(
  env: Partial<Record<AdminIdentityAssertionVariable, unknown>>,
  production: boolean,
): string[] {
  const set = ADMIN_IDENTITY_ASSERTION_VARIABLES.filter((name) => valueOf(env, name) !== undefined);
  if (set.length === 0) return [];
  const missing = ADMIN_IDENTITY_ASSERTION_VARIABLES.filter((name) => valueOf(env, name) === undefined);
  const problems: string[] = [];
  if (missing.length > 0) {
    problems.push(
      `The platform-admin identity proxy is all or nothing: set all four PLATFORM_ADMIN_IDENTITY_ASSERTION_* variables or none. Missing: ${missing.join(', ')}.`,
    );
  }

  const header = valueOf(env, 'PLATFORM_ADMIN_IDENTITY_ASSERTION_HEADER')?.toLowerCase();
  if (header !== undefined) {
    if (!HEADER_NAME.test(header)) {
      problems.push('PLATFORM_ADMIN_IDENTITY_ASSERTION_HEADER must be a plain header name (letters, digits and hyphens, at most 64), for example Cf-Access-Jwt-Assertion.');
    } else if (RESERVED_HEADERS.has(header) || header.startsWith('x-forwarded-') || header === 'forwarded') {
      problems.push('PLATFORM_ADMIN_IDENTITY_ASSERTION_HEADER names a header the API already uses for something else. Use the header your identity proxy adds, for example Cf-Access-Jwt-Assertion.');
    }
  }

  const jwksUrl = valueOf(env, 'PLATFORM_ADMIN_IDENTITY_ASSERTION_JWKS_URL');
  if (jwksUrl !== undefined) {
    let url: URL | null = null;
    try {
      url = new URL(jwksUrl);
    } catch {
      url = null;
    }
    if (!url) {
      problems.push('PLATFORM_ADMIN_IDENTITY_ASSERTION_JWKS_URL must be a full URL.');
    } else {
      const loopback = isLoopbackHost(url.hostname);
      const httpsOk = url.protocol === 'https:' && !(production && loopback);
      const localHttpOk = !production && url.protocol === 'http:' && loopback;
      if (!httpsOk && !localHttpOk) {
        problems.push(
          production
            ? 'PLATFORM_ADMIN_IDENTITY_ASSERTION_JWKS_URL must be an https:// URL that is not localhost.'
            : 'PLATFORM_ADMIN_IDENTITY_ASSERTION_JWKS_URL must be https:// (http:// only for a localhost mock outside production).',
        );
      }
      if (url.username || url.password) problems.push('PLATFORM_ADMIN_IDENTITY_ASSERTION_JWKS_URL must not contain a user name or password.');
    }
  }
  return problems;
}

/**
 * The usable configuration, or null when the option is off. A configuration with problems is also null here, but it can
 * never reach runtime: boot refuses it first (env.validation.ts). The service treats "problems at runtime" as refusing
 * every platform-admin request (fail closed), never as "off" — see AdminIdentityAssertionService.
 */
export function readAdminIdentityAssertionConfig(
  env: Partial<Record<AdminIdentityAssertionVariable, unknown>>,
  production: boolean,
): { state: 'off' } | { state: 'on'; config: AdminIdentityAssertionConfig } | { state: 'invalid' } {
  const anySet = ADMIN_IDENTITY_ASSERTION_VARIABLES.some((name) => valueOf(env, name) !== undefined);
  if (!anySet) return { state: 'off' };
  if (adminIdentityAssertionConfigProblems(env, production).length > 0) return { state: 'invalid' };
  return {
    state: 'on',
    config: {
      header: valueOf(env, 'PLATFORM_ADMIN_IDENTITY_ASSERTION_HEADER')!.toLowerCase(),
      jwksUrl: valueOf(env, 'PLATFORM_ADMIN_IDENTITY_ASSERTION_JWKS_URL')!,
      issuer: valueOf(env, 'PLATFORM_ADMIN_IDENTITY_ASSERTION_ISSUER')!,
      audience: valueOf(env, 'PLATFORM_ADMIN_IDENTITY_ASSERTION_AUDIENCE')!,
    },
  };
}
