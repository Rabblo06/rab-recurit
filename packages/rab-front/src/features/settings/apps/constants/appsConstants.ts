/**
 * Settings → Apps constants: the route root and the display mirror of the server contract's limits and lookups. Every
 * rule is enforced again on the server, which is the authority.
 */
export const APPS_ROOT = '/settings/apps';

export const LOGIC_FUNCTION_LIMITS = Object.freeze({
  nameMaxChars: 48,
  descriptionMaxChars: 300,
  sourceMaxBytes: 16_000,
  timeoutMinSeconds: 1,
  timeoutMaxSeconds: 900,
  timeoutDefaultSeconds: 300,
  jsonMaxBytes: 8_192,
  toolParametersMax: 10,
  toolParameterNameMaxChars: 40,
  guidedNameFilterMaxChars: 80,
  guidedResultLimitMax: 25,
  maxPerOwner: 50,
  /** Of those, functions with AI tool on (one chat turn offers at most 20 custom tools). */
  maxToolsPerOwner: 20,
  searchMaxChars: 80,
  /** The Test input limit (be-exec LOGIC_FUNCTION_MAX_INPUT_BYTES, UTF-8 bytes). */
  inputMaxBytes: 8_192,
});

export const LOGIC_FUNCTION_NAME_PATTERN = /^[a-z][a-z0-9-]{1,47}$/;
