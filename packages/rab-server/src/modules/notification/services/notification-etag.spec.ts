import { ifNoneMatchMatches, notificationEtag } from './notification-etag';

const base = {
  env: 'test',
  organisationId: 'org-a',
  workspaceId: 'ws-a',
  userId: 'user-a',
  endpoint: 'unread-count' as const,
  revision: '7',
};

describe('notificationEtag (Step 9)', () => {
  it('is a quoted, opaque 32-character tag, stable for the same inputs', () => {
    expect(notificationEtag(base)).toMatch(/^"[A-Za-z0-9_-]{32}"$/);
    expect(notificationEtag(base)).toBe(notificationEtag({ ...base }));
  });

  it('changes with every identity part, the endpoint and the revision', () => {
    const tag = notificationEtag(base);
    for (const change of [
      { env: 'production' },
      { organisationId: 'org-b' },
      { organisationId: null },
      { workspaceId: 'ws-b' },
      { workspaceId: null },
      { userId: 'user-b' },
      { inspectedBy: 'admin-1' },
      { endpoint: 'list' as const },
      { revision: '8' },
    ]) {
      expect({ change, same: notificationEtag({ ...base, ...change }) === tag }).toEqual({ change, same: false });
    }
  });

  it('cannot be forged by moving a separator between parts', () => {
    expect(notificationEtag({ ...base, organisationId: 'org-a\u0000ws', workspaceId: '-a' })).not.toBe(notificationEtag(base));
  });
});

describe('ifNoneMatchMatches', () => {
  const tag = notificationEtag(base);
  it('matches the tag, its weak form, a list containing it, and *', () => {
    expect(ifNoneMatchMatches(tag, tag)).toBe(true);
    expect(ifNoneMatchMatches(`W/${tag}`, tag)).toBe(true);
    expect(ifNoneMatchMatches(`"other", ${tag}`, tag)).toBe(true);
    expect(ifNoneMatchMatches([`"x"`, tag], tag)).toBe(true);
    expect(ifNoneMatchMatches('*', tag)).toBe(true);
  });
  it('does not match absent, other, unquoted or oversized headers', () => {
    expect(ifNoneMatchMatches(undefined, tag)).toBe(false);
    expect(ifNoneMatchMatches('', tag)).toBe(false);
    expect(ifNoneMatchMatches('"other"', tag)).toBe(false);
    expect(ifNoneMatchMatches(tag.slice(1, -1), tag)).toBe(false);
    expect(ifNoneMatchMatches(`${' '.repeat(2100)}${tag}`, tag)).toBe(false);
  });
});
