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
import ipaddr from 'ipaddr.js';

import { EDGE_PROXY_SECRET_HEADER } from '../../../utils/edge-proxy.util';

export const ADMIN_IDENTITY_ASSERTION_VARIABLES = [
  'SERVER_ADMIN_IDENTITY_ASSERTION_HEADER',
  'SERVER_ADMIN_IDENTITY_ASSERTION_JWKS_URL',
  'SERVER_ADMIN_IDENTITY_ASSERTION_ISSUER',
  'SERVER_ADMIN_IDENTITY_ASSERTION_AUDIENCE',
] as const;

export type AdminIdentityAssertionVariable = (typeof ADMIN_IDENTITY_ASSERTION_VARIABLES)[number];

export interface AdminIdentityAssertionConfig {
  /** Lower-case, as Node exposes incoming header names. */
  header: string;
  jwksUrl: string;
  issuer: string;
  audience: string;
}

/**
 * Header names the API already gives another meaning, or that a client fully controls for other reasons (standard request
 * headers, the client-IP headers a proxy sets, and the edge Worker's shared-secret header, #509 review item 6).
 */
export const RESERVED_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'cookie',
  'host',
  'origin',
  'referer',
  'user-agent',
  'accept',
  'content-type',
  'if-none-match',
  'last-event-id',
  'cf-connecting-ip',
  'x-real-ip',
  EDGE_PROXY_SECRET_HEADER,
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

/**
 * True for every spelling of "this machine" (#509 review item 8): `localhost` and `*.localhost` with or without the
 * trailing dot, all of 127.0.0.0/8, 0.0.0.0, `::1`, `::` and IPv4-mapped forms of those. `URL` has already normalised the
 * IPv4 spellings (`127.1`, `0x7f.1`, decimal) to dotted quads.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (!ipaddr.isValid(host)) return false;
  const range = ipaddr.process(host).range();
  return range === 'loopback' || range === 'unspecified';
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
      `The platform-admin identity proxy is all or nothing: set all four SERVER_ADMIN_IDENTITY_ASSERTION_* variables or none. Missing: ${missing.join(', ')}.`,
    );
  }

  const header = valueOf(env, 'SERVER_ADMIN_IDENTITY_ASSERTION_HEADER')?.toLowerCase();
  if (header !== undefined) {
    if (!HEADER_NAME.test(header)) {
      problems.push('SERVER_ADMIN_IDENTITY_ASSERTION_HEADER must be a plain header name (letters, digits and hyphens, at most 64), for example Cf-Access-Jwt-Assertion.');
    } else if (RESERVED_HEADERS.has(header) || header.startsWith('x-forwarded-') || header === 'forwarded') {
      problems.push('SERVER_ADMIN_IDENTITY_ASSERTION_HEADER names a header the API already uses for something else. Use the header your identity proxy adds, for example Cf-Access-Jwt-Assertion.');
    }
  }

  const jwksUrl = valueOf(env, 'SERVER_ADMIN_IDENTITY_ASSERTION_JWKS_URL');
  if (jwksUrl !== undefined) {
    let url: URL | null = null;
    try {
      url = new URL(jwksUrl);
    } catch {
      url = null;
    }
    if (!url) {
      problems.push('SERVER_ADMIN_IDENTITY_ASSERTION_JWKS_URL must be a full URL.');
    } else {
      const loopback = isLoopbackHost(url.hostname);
      const httpsOk = url.protocol === 'https:' && !(production && loopback);
      const localHttpOk = !production && url.protocol === 'http:' && loopback;
      if (!httpsOk && !localHttpOk) {
        problems.push(
          production
            ? 'SERVER_ADMIN_IDENTITY_ASSERTION_JWKS_URL must be an https:// URL that is not localhost.'
            : 'SERVER_ADMIN_IDENTITY_ASSERTION_JWKS_URL must be https:// (http:// only for a localhost mock outside production).',
        );
      }
      if (url.username || url.password) problems.push('SERVER_ADMIN_IDENTITY_ASSERTION_JWKS_URL must not contain a user name or password.');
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
      header: valueOf(env, 'SERVER_ADMIN_IDENTITY_ASSERTION_HEADER')!.toLowerCase(),
      jwksUrl: valueOf(env, 'SERVER_ADMIN_IDENTITY_ASSERTION_JWKS_URL')!,
      issuer: valueOf(env, 'SERVER_ADMIN_IDENTITY_ASSERTION_ISSUER')!,
      audience: valueOf(env, 'SERVER_ADMIN_IDENTITY_ASSERTION_AUDIENCE')!,
    },
  };
}
