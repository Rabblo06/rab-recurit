/**
 * Owner rules R.1 (26 Dec 21:00): two-factor is optional for everyone, platform
 * administrators included, like Twenty; the only requirement is an organisation's own "Require two-factor" switch.
 * These server-wide settings are therefore RETIRED: nothing reads them, and the production boot refusal that required
 * AUTH_MFA_ENFORCE_PLATFORM_ADMIN=true (with its break-glass override) is gone.
 *
 * A deployment that still sets one is not refused (that would turn a harmless leftover into an outage): the API and the
 * Worker log one warning per start naming the variables, never their values. Read from the RAW configuration, because
 * the names are no longer schema properties. A blank value counts as unset.
 *
 * It lives in worker-shared/ because the Worker logs the same warning, and worker-shared/ is the only rab-server folder
 * Worker code may import (tools/check-import-boundaries.cjs, worker-deep-import). It reads only its argument.
 */
export const RETIRED_SECOND_FACTOR_SETTINGS = [
  'AUTH_MFA_ENFORCE_PLATFORM_ADMIN',
  'AUTH_MFA_ENFORCE_ORGANISATION_OWNER',
  'AUTH_MFA_ENFORCE_INITIAL_MANAGER',
  'AUTH_MFA_ENFORCE_OTHER_WEB_USERS',
  'AUTH_MFA_PLATFORM_ADMIN_OVERRIDE_UNSAFE',
  'AUTH_MFA_MOBILE_POLICY',
] as const;

/** The start-up warning, or null when none of the retired names is set. Names only. */
export function retiredSecondFactorSettingsWarning(raw: Record<string, string | undefined>): string | null {
  const present = RETIRED_SECOND_FACTOR_SETTINGS.filter((name) => typeof raw[name] === 'string' && raw[name]!.trim() !== '');
  if (present.length === 0) return null;
  return (
    `[two-factor] WARNING: ${present.join(', ')} ${present.length === 1 ? 'is' : 'are'} no longer read and can be removed. ` +
    'Two-factor is optional for everyone; an organisation requires it with its own "Require two-factor" setting.'
  );
}
