import { ConflictException } from '@nestjs/common';

import { MAX_SLUG_ATTEMPTS, NO_FREE_SLUG_MESSAGE, resolveUniqueOrganisationSlug } from './organisation-slug.util';

/** The shared candidate loop (BUG-016, §161 A): onboarding (no length cap) and the first-run sign-up (63 characters). */
describe('resolveUniqueOrganisationSlug', () => {
  const takenIn = (labels: string[]) => {
    const calls: string[] = [];
    const isTaken = jest.fn(async (candidate: string) => {
      calls.push(candidate);
      return labels.includes(candidate);
    });
    return { calls, isTaken };
  };

  it('a free base is used as it is, with one check', async () => {
    const { calls, isTaken } = takenIn([]);
    expect(await resolveUniqueOrganisationSlug('acme', isTaken)).toBe('acme');
    expect(calls).toEqual(['acme']);
  });

  it.each([
    ['api', 'org-api'],
    ['www', 'org-www'],
    ['crewflow', 'org-crewflow'],
    ['api-team', 'org-api-team'],
    ['xn--abc', 'org-xn--abc'],
  ])('a reserved prefix (or prefix stem) %p becomes %p before any check', async (slug, expected) => {
    const { calls, isTaken } = takenIn([]);
    expect(await resolveUniqueOrganisationSlug(slug, isTaken)).toBe(expected);
    expect(calls).toEqual([expected]);
  });

  it('a refused base tries base-2, base-3 … in order', async () => {
    const { calls, isTaken } = takenIn(['demo', 'demo-2']);
    expect(await resolveUniqueOrganisationSlug('demo', isTaken)).toBe('demo-3');
    expect(calls).toEqual(['demo', 'demo-2', 'demo-3']);
  });

  it(`after ${MAX_SLUG_ATTEMPTS} refused candidates: the same 409 for every caller, no further check`, async () => {
    const isTaken = jest.fn(async () => true);
    await expect(resolveUniqueOrganisationSlug('acme', isTaken)).rejects.toThrow(new ConflictException(NO_FREE_SLUG_MESSAGE));
    expect(isTaken).toHaveBeenCalledTimes(50);
    expect(isTaken).toHaveBeenLastCalledWith('acme-50');
  });

  it('without maxLength a candidate is never cut (onboarding, unchanged)', async () => {
    const long = 'a'.repeat(80);
    const { calls, isTaken } = takenIn([long]);
    expect(await resolveUniqueOrganisationSlug(long, isTaken)).toBe(`${long}-2`);
    expect(calls).toEqual([long, `${long}-2`]);
  });

  it('with maxLength each candidate fits: the base is cut for its suffix, never ending in "-"', async () => {
    const { calls, isTaken } = takenIn(['a'.repeat(63), `${'a'.repeat(61)}-2`]);
    expect(await resolveUniqueOrganisationSlug('a'.repeat(63), isTaken, { maxLength: 63 })).toBe(`${'a'.repeat(61)}-3`);
    for (const candidate of calls) expect(candidate.length).toBeLessThanOrEqual(63);
    const dashed = `${'a'.repeat(60)}-bb`;
    const dash = takenIn([dashed]);
    // `aaa…a-bb` cut to 61 for "-2" would end in "-": the trailing hyphen is trimmed.
    expect(await resolveUniqueOrganisationSlug(dashed, dash.isTaken, { maxLength: 63 })).toBe(`${'a'.repeat(60)}-2`);
  });

  it('a failing check propagates (fail closed: no slug is chosen)', async () => {
    await expect(resolveUniqueOrganisationSlug('acme', async () => Promise.reject(new Error('db down')))).rejects.toThrow('db down');
  });
});
