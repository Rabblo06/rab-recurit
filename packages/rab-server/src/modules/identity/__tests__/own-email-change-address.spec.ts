import { BadRequestException, ConflictException } from '@nestjs/common';

import { assertOwnEmailChangeAddress, OwnEmailChangeService } from '../services/own-email-change.service';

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

/** Owner H118 (27 Dec 18:30), like Twenty: an address another account uses is answered as "already in use". */
describe('OwnEmailChangeService availability check (H118)', () => {
  type Check = (manager: unknown, organisationId: string, email: string) => Promise<void>;
  const check = (OwnEmailChangeService.prototype as unknown as { assertEmailAvailableTx: Check }).assertEmailAvailableTx;
  const managerFor = (local: boolean, elsewhere: boolean | Error) => ({
    query: jest.fn(async (sql: string) => {
      if (sql.includes('email_registered_in_another_organisation')) {
        if (elsewhere instanceof Error) throw elsewhere;
        return [{ taken: elsewhere }];
      }
      return local ? [{ '?column?': 1 }] : [];
    }),
  });
  const bodyOf = async (run: Promise<void>) => {
    try {
      await run;
    } catch (error) {
      expect(error).toBeInstanceOf(ConflictException);
      return (error as ConflictException).getResponse();
    }
    throw new Error('expected a refusal');
  };
  const IN_USE = { code: 'EMAIL_ALREADY_IN_USE', message: 'This email is already in use.' };

  it('in use in this organisation → 409 EMAIL_ALREADY_IN_USE, without asking about other organisations', async () => {
    const manager = managerFor(true, false);
    expect(await bodyOf(check.call({}, manager, 'org-1', 'a@example.test'))).toEqual(IN_USE);
    expect(manager.query).toHaveBeenCalledTimes(1);
  });

  it('in use in another organisation → 409 EMAIL_ALREADY_IN_USE', async () => {
    expect(await bodyOf(check.call({}, managerFor(false, true), 'org-1', 'a@example.test'))).toEqual(IN_USE);
  });

  it('the cross-organisation unique index firing in a race → 409 EMAIL_ALREADY_IN_USE', async () => {
    const violation = Object.assign(new Error('duplicate'), { code: '23505', constraint: 'user_email_registered_in_another_organisation' });
    expect(await bodyOf(check.call({}, managerFor(false, violation), 'org-1', 'a@example.test'))).toEqual(IN_USE);
  });

  it('any other database error is not turned into an answer about the address', async () => {
    await expect(check.call({}, managerFor(false, new Error('connection lost')), 'org-1', 'a@example.test')).rejects.toThrow('connection lost');
  });

  it('a free address passes', async () => {
    await expect(check.call({}, managerFor(false, false), 'org-1', 'a@example.test')).resolves.toBeUndefined();
  });
});
