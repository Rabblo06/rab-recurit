import { BadRequestException } from '@nestjs/common';

import { assertOwnEmailChangeAddress } from '../services/own-email-change.service';

/** #557 security review L4: the service checks the address shape itself (layer 2), not only the DTO. */
describe('assertOwnEmailChangeAddress (layer 2)', () => {
  it('accepts an ordinary address, trimmed and lower-cased like the DTO path', () => {
    expect(assertOwnEmailChangeAddress('  Ada.Lovelace+crew@Example.TEST ')).toBe('ada.lovelace+crew@example.test');
  });

  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['no @', 'not-an-email'],
    ['CR/LF header injection', 'a@b.com\r\nBcc: c@d.com'],
    ['a space inside', 'a b@example.test'],
    ['a tab inside', 'a\tb@example.test'],
    ['a NUL', 'a\u0000b@example.test'],
    ['DEL', 'a\u007fb@example.test'],
    ['a quoted local part', '"x"@example.test'],
    ['a quoted local part with an @', '"x@evil"@example.test'],
    ['longer than 254', `${'a'.repeat(64)}@${'b'.repeat(190)}.test`],
    ['not a string (undefined)', undefined],
    ['not a string (number)', 42],
    ['not a string (object)', { toString: () => 'a@b.com' }],
  ])('refuses %s with 400 EMAIL_INVALID', (_label, value) => {
    let thrown: unknown;
    try {
      assertOwnEmailChangeAddress(value);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(BadRequestException);
    expect((thrown as BadRequestException).getResponse()).toMatchObject({ code: 'EMAIL_INVALID' });
  });
});
