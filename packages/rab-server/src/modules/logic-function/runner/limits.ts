import { DEFAULT_LIMITS, HARD_LIMITS, type Limits } from './runner.contract';

/**
 * Merges caller overrides onto the defaults. A value that is not a positive integer falls back to the default; a value
 * above the hard ceiling is clamped to it. A caller can tighten any limit, never loosen one past `HARD_LIMITS`.
 */
export function resolveLimits(overrides?: Partial<Limits>): Limits {
  const out = { ...DEFAULT_LIMITS };
  if (!overrides) return out;
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof Limits)[]) {
    if (!Object.prototype.hasOwnProperty.call(overrides, key)) continue;
    const value = overrides[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) continue;
    out[key] = Math.min(value, HARD_LIMITS[key]);
  }
  return out;
}

/** UTF-8 byte length of a JS string without allocating. A lone surrogate counts as 3 bytes (U+FFFD). */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

/** Formats a limit for a message: 8000 → "8,000". */
export function formatCount(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
