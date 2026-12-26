import { createHmac, hkdfSync } from 'node:crypto';

/**
 * Audit fingerprint of an admin member-directory search term (D10: the term itself is never stored).
 *
 * HMAC-SHA256 keyed with a key HKDF-SHA256-derived from the existing APP_SECRET (info label below, empty salt, 32 bytes),
 * so a reader of the audit log cannot confirm a guessed term by hashing it themselves (an unkeyed SHA-256 of a short name
 * or email is a dictionary lookup away). No new environment variable: APP_SECRET is already required at boot, so this
 * cannot crash-loop a deploy. Fail closed: a missing or empty secret THROWS, it never falls back to an unkeyed hash.
 */
export const MEMBER_DIRECTORY_SEARCH_HASH_INFO =
  'crewflow-admin-member-directory-search-v1';
const KEY_LENGTH = 32;

export function memberDirectorySearchKey(
  appSecret: string | null | undefined,
): Buffer {
  if (typeof appSecret !== 'string' || appSecret.length === 0) {
    throw new Error(
      'memberDirectorySearchKey: APP_SECRET is missing; refusing to fingerprint a search term without a key',
    );
  }
  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(appSecret, 'utf8'),
      Buffer.alloc(0),
      MEMBER_DIRECTORY_SEARCH_HASH_INFO,
      KEY_LENGTH,
    ),
  );
}

/** HMAC-SHA256 (hex) of the trimmed, lower-cased term under `key` (from memberDirectorySearchKey). */
export function memberDirectorySearchHash(key: Buffer, search: string): string {
  if (!Buffer.isBuffer(key) || key.length !== KEY_LENGTH) {
    throw new Error(
      'memberDirectorySearchHash: a 32-byte key from memberDirectorySearchKey is required',
    );
  }
  return createHmac('sha256', key)
    .update(search.trim().toLowerCase(), 'utf8')
    .digest('hex');
}
