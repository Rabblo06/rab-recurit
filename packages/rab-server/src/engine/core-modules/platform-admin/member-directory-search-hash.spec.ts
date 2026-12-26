import { createHash, createHmac, hkdfSync } from 'node:crypto';

import {
  MEMBER_DIRECTORY_SEARCH_HASH_INFO,
  memberDirectorySearchHash,
  memberDirectorySearchKey,
} from './member-directory-search-hash';

describe('admin member-directory search fingerprint (HMAC-SHA256, HKDF key from APP_SECRET)', () => {
  const secret = 'a'.repeat(32);
  const term = 'Jane.Doe@example.test';

  it('is not the old unkeyed sha256(prefix + term), nor a plain sha256 of the term', () => {
    const hash = memberDirectorySearchHash(
      memberDirectorySearchKey(secret),
      term,
    );
    const normalised = term.trim().toLowerCase();
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toBe(
      createHash('sha256')
        .update(`${MEMBER_DIRECTORY_SEARCH_HASH_INFO}:${normalised}`)
        .digest('hex'),
    );
    expect(hash).not.toBe(
      createHash('sha256').update(normalised).digest('hex'),
    );
  });

  it('is HMAC-SHA256 under the HKDF-SHA256 key (info label, empty salt, 32 bytes) of the normalised term', () => {
    const key = Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(secret, 'utf8'),
        Buffer.alloc(0),
        MEMBER_DIRECTORY_SEARCH_HASH_INFO,
        32,
      ),
    );
    expect(MEMBER_DIRECTORY_SEARCH_HASH_INFO).toBe(
      'crewflow-admin-member-directory-search-v1',
    );
    expect(memberDirectorySearchKey(secret).equals(key)).toBe(true);
    expect(memberDirectorySearchHash(key, `  ${term}  `)).toBe(
      createHmac('sha256', key).update(term.toLowerCase()).digest('hex'),
    );
  });

  it('two different keys give different hashes; the same key is deterministic', () => {
    const one = memberDirectorySearchKey(secret);
    const two = memberDirectorySearchKey('b'.repeat(32));
    expect(memberDirectorySearchHash(one, term)).not.toBe(
      memberDirectorySearchHash(two, term),
    );
    expect(memberDirectorySearchHash(one, term)).toBe(
      memberDirectorySearchHash(
        memberDirectorySearchKey(secret),
        term.toUpperCase(),
      ),
    );
  });

  it.each([undefined, null, ''])(
    'fails closed when APP_SECRET is %p (throws, never an unkeyed hash)',
    (missing) => {
      expect(() => memberDirectorySearchKey(missing)).toThrow(
        /APP_SECRET is missing/,
      );
    },
  );

  it('refuses a key that did not come from memberDirectorySearchKey', () => {
    expect(() => memberDirectorySearchHash(Buffer.alloc(0), term)).toThrow(
      /32-byte key/,
    );
    expect(() =>
      memberDirectorySearchHash('secret' as unknown as Buffer, term),
    ).toThrow(/32-byte key/);
  });
});
