import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';

/**
 * Owner decision H66/H90 (a) with H43 ("a retired key gives a warning, never a refusal"): the BOOTSTRAP_ADMIN_* environment
 * keys the API used to read at boot are retired. Nothing reads them; the first platform administrator is the first sign-up on
 * an empty install (FirstRunService), or the `bootstrap-admin --email …` command. A leftover value only produces ONE warning
 * line at API start, naming the variables (never a value). BOOTSTRAP_ADMIN_PASSWORD is not here: it stays REFUSED in every
 * runtime process (never-in-runtime-env.ts), as before.
 */
export const RETIRED_BOOTSTRAP_ADMIN_ENV_NAMES: readonly string[] = Object.freeze([
  'BOOTSTRAP_ADMIN_EMAIL',
  'BOOTSTRAP_ADMIN_FIRST_NAME',
  'BOOTSTRAP_ADMIN_LAST_NAME',
  'BOOTSTRAP_ADMIN_ORG_SLUG',
  'BOOTSTRAP_ADMIN_ORG_NAME',
]);

/** The one warning line, or null when none of the retired names is set (blank counts as unset). Names only. */
export function retiredBootstrapAdminEnvWarning(env: Record<string, string | undefined>): string | null {
  const names = RETIRED_BOOTSTRAP_ADMIN_ENV_NAMES.filter((name) => (env[name]?.trim() ?? '') !== '');
  if (names.length === 0) return null;
  return (
    `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} set but no longer read: the first platform administrator is the first ` +
    'sign-up on an empty install (the first-run page), or the bootstrap-admin command with --email. Nothing was done; remove ' +
    `${names.length === 1 ? 'it' : 'them'} when convenient.`
  );
}

@Injectable()
export class RetiredBootstrapAdminEnvWarning implements OnApplicationBootstrap {
  private readonly logger = new Logger('FirstRun');

  onApplicationBootstrap(): void {
    const warning = retiredBootstrapAdminEnvWarning(process.env);
    if (warning) this.logger.warn(warning);
  }
}
