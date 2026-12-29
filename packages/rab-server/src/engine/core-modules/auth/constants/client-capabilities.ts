/**
 * Account security step 1 (P3): a mobile client declares which sign-in steps it can complete with
 * `X-Client-Capabilities: mfa-verify[,mfa-enrol,…]` (comma-separated tokens, case-insensitive, whitespace ignored).
 *
 * Client-ASSERTED and never a credential: the header can only ENABLE the challenge path for a client that says it can
 * finish it. It can never skip, weaken or replace a check — a client that omits it (an old build) gets
 * 409 CLIENT_UPDATE_REQUIRED instead of a challenge it cannot complete, and a client that lies about it simply receives
 * a challenge it then cannot finish (no session either way).
 */
export const CLIENT_CAPABILITIES_HEADER = 'x-client-capabilities';

/** The mobile client can show the second-factor code step and finish a `verify` challenge. */
export const CAPABILITY_MFA_VERIFY = 'mfa-verify';

/**
 * The mobile client can show the in-sign-in set-up steps (`POST /auth/mfa/challenge/enrolment` and `/confirm`) and finish
 * an `enroll` challenge. Separate from `mfa-verify` on purpose: a build that can type a code may still have no set-up
 * screen, and a build that sends only one of the two tokens gets CLIENT_UPDATE_REQUIRED for the other requirement.
 */
export const CAPABILITY_MFA_ENROL = 'mfa-enrol';

/** The capability a client must declare to finish a challenge with this requirement. */
export function capabilityForSecondFactor(requirement: 'verify' | 'enroll'): string {
  return requirement === 'verify' ? CAPABILITY_MFA_VERIFY : CAPABILITY_MFA_ENROL;
}

/**
 * Whether a sign-in must be refused with CLIENT_UPDATE_REQUIRED instead of getting a challenge: a second factor is
 * required, the sign-in is on a mobile transport (`X-Client-Platform: mobile`, or any target other than `manager_web`),
 * and the client did not declare the capability for THAT requirement. Web never reads the header. The answer can only
 * turn a challenge into a refusal; it never turns a challenge into a session.
 */
export function clientCannotFinishSecondFactor(
  requirement: 'none' | 'verify' | 'enroll',
  mobileTransport: boolean,
  capabilities: readonly string[] | undefined,
): boolean {
  if (requirement === 'none' || !mobileTransport) return false;
  return !hasClientCapability(capabilities, capabilityForSecondFactor(requirement));
}

const MAX_HEADER_LENGTH = 512;
const MAX_TOKENS = 16;

/** Parses the raw header value(s). Malformed / oversized input yields no capabilities (fail closed). */
export function parseClientCapabilities(raw: string | string[] | undefined): string[] {
  if (raw === undefined) return [];
  const joined = Array.isArray(raw) ? raw.join(',') : raw;
  if (typeof joined !== 'string' || joined.length > MAX_HEADER_LENGTH) return [];
  const tokens = joined
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter((token) => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(token));
  return [...new Set(tokens)].slice(0, MAX_TOKENS);
}

export function hasClientCapability(capabilities: readonly string[] | undefined, capability: string): boolean {
  return (capabilities ?? []).includes(capability.toLowerCase());
}

/** The answer an old mobile client gets instead of a `verify` challenge (its pre-MFA builds display `message` as-is). */
export const CLIENT_UPDATE_REQUIRED_BODY = {
  code: 'CLIENT_UPDATE_REQUIRED',
  message: 'Update Crewflow to sign in. Your account uses two-factor authentication, and this version of the app can’t ask for your code.',
} as const;

/** The same refusal for an `enroll` challenge: the same code, a message that names set-up (API contract §7 C7). */
export const CLIENT_UPDATE_REQUIRED_ENROL_BODY = {
  code: 'CLIENT_UPDATE_REQUIRED',
  message: 'Your account needs two-factor set up, and this version of the app can’t do that. Update Crewflow, or set up two-factor in the web console first and then sign in here.',
} as const;

export function clientUpdateRequiredBody(requirement: 'verify' | 'enroll'): typeof CLIENT_UPDATE_REQUIRED_BODY | typeof CLIENT_UPDATE_REQUIRED_ENROL_BODY {
  return requirement === 'verify' ? CLIENT_UPDATE_REQUIRED_BODY : CLIENT_UPDATE_REQUIRED_ENROL_BODY;
}
