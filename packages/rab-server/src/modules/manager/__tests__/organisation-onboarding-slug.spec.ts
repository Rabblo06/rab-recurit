import { ConflictException } from '@nestjs/common';

import { MAX_SLUG_ATTEMPTS, OrganisationOnboardingService } from '../services/organisation-onboarding.service';

/**
 * BUG-016 (H39 B, SQL-REVIEW §97 B): the onboarding slug loop, service layer only. `organisation_slug_taken` now answers
 * true for reserved host labels, so the loop (1) prefixes a base caught by a reserved PREFIX rule with `org-`, and (2) stops
 * after MAX_SLUG_ATTEMPTS taken candidates with a 409 instead of looping without end. The database answer itself is covered
 * by organisation-slug-reserved.integration.spec.ts.
 */
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

function build(taken: (slug: string) => boolean) {
  const asked: string[] = [];
  const dataSource = {
    query: jest.fn(async (sql: string, params: [string, string]) => {
      expect(sql).toBe('SELECT core.organisation_slug_taken($1, $2) AS organisation_slug_taken');
      expect(params[1]).toBe(NIL_UUID);
      asked.push(params[0]);
      return [{ organisation_slug_taken: taken(params[0]) }];
    }),
  };
  const service = Object.create(OrganisationOnboardingService.prototype) as OrganisationOnboardingService;
  Object.assign(service, { dataSource });
  const resolve = (name: string) => (service as unknown as { resolveUniqueSlug(name: string): Promise<string> }).resolveUniqueSlug(name);
  return { resolve, asked, dataSource };
}

describe('OrganisationOnboardingService slug resolution (BUG-016)', () => {
  it('the cap is 50 attempts (owner decision H39 B)', () => {
    expect(MAX_SLUG_ATTEMPTS).toBe(50);
  });

  it('stops after exactly 50 taken candidates with a clear 409, never a 51st query', async () => {
    const { resolve, asked } = build(() => true);
    const err = await resolve('Acme').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).message).toBe('No free subdomain could be found for this organisation name. Choose a different name.');
    expect(asked).toHaveLength(50);
    expect(asked[0]).toBe('acme');
    expect(asked[1]).toBe('acme-2');
    expect(asked[49]).toBe('acme-50');
  });

  it('returns the 50th candidate when only it is free', async () => {
    const { resolve, asked } = build((slug) => slug !== 'acme-50');
    expect(await resolve('Acme')).toBe('acme-50');
    expect(asked).toHaveLength(50);
  });

  it('a base caught by a reserved prefix rule is prefixed with org- before the first query', async () => {
    const { resolve, asked } = build(() => false);
    expect(await resolve('API Team')).toBe('org-api-team');
    expect(asked).toEqual(['org-api-team']);
  });

  it('a base reserved only as an exact label keeps its name and gets -2', async () => {
    const { resolve, asked } = build((slug) => slug === 'demo');
    expect(await resolve('Demo')).toBe('demo-2');
    expect(asked).toEqual(['demo', 'demo-2']);
  });

  it('a name with nothing sluggable falls back to organisation, then organisation-2', async () => {
    const { resolve, asked } = build((slug) => slug === 'organisation');
    expect(await resolve('!!!')).toBe('organisation-2');
    expect(asked).toEqual(['organisation', 'organisation-2']);
  });
});
