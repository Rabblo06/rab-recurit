import { QueryClient } from '@tanstack/react-query';
import { applyIdentityFromServer, markUnauthenticated } from './auth-session';
import { bindQueryCacheToSession } from './query-cache-scope';

/** Step 9 — one identity per cache: what one person's session cached is never readable after the identity changes. */
describe('bindQueryCacheToSession', () => {
  const A = { userId: 'user-a', sessionId: 'session-a' };
  const B = { userId: 'user-b', sessionId: 'session-b' };
  let qc: QueryClient;
  let unbind: () => void;

  beforeEach(() => {
    markUnauthenticated();
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    unbind = bindQueryCacheToSession(qc);
  });

  afterEach(() => {
    unbind();
    qc.clear();
    markUnauthenticated();
  });

  it('keeps the cache through a same-identity refresh', () => {
    applyIdentityFromServer(A);
    qc.setQueryData(['venue-offers', {}], { data: ['a-row'] });
    applyIdentityFromServer(A);
    expect(qc.getQueryData(['venue-offers', {}])).toEqual({ data: ['a-row'] });
  });

  it('empties the whole cache when another account takes over the tab', () => {
    applyIdentityFromServer(A);
    qc.setQueryData(['me'], { id: 'user-a' });
    qc.setQueryData(['notifications'], [{ id: 'n-a' }]);
    applyIdentityFromServer(B);
    expect(qc.getQueryData(['me'])).toBeUndefined();
    expect(qc.getQueryData(['notifications'])).toBeUndefined();
    expect(qc.getQueryCache().getAll()).toHaveLength(0);
  });

  it('empties the cache on sign-out (any path, not only the explicit ones)', () => {
    applyIdentityFromServer(A);
    qc.setQueryData(['payroll', 'period'], { totalPence: '100' });
    markUnauthenticated();
    expect(qc.getQueryCache().getAll()).toHaveLength(0);
  });

  it('keeps what was read before the first sign-in of the page (public reads, the seeded me)', () => {
    qc.setQueryData(['workspace-host'], { state: 'workspace' });
    applyIdentityFromServer(A);
    expect(qc.getQueryData(['workspace-host'])).toEqual({ state: 'workspace' });
  });

  it('a read started for the previous account never lands in the cache of the next one', async () => {
    applyIdentityFromServer(A);
    let answer: (value: string[]) => void = () => undefined;
    const pending = qc.fetchQuery({ queryKey: ['staff'], queryFn: () => new Promise<string[]>((resolve) => { answer = resolve; }) });
    pending.catch(() => undefined);
    applyIdentityFromServer(B);
    answer(['a-only-row']);
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(qc.getQueryData(['staff'])).toBeUndefined();
    expect(qc.getQueryCache().find({ queryKey: ['staff'] })).toBeUndefined();
  });

  it('after a first identity, signing in again from signed out clears what was read while signed out', () => {
    applyIdentityFromServer(A);
    markUnauthenticated();
    qc.setQueryData(['staff'], ['read-while-signed-out']);
    applyIdentityFromServer(B);
    expect(qc.getQueryData(['staff'])).toBeUndefined();
  });

  it('a sign-in that clears and then seeds ["me"] keeps the seeded value (Login / OAuth / handoff order)', () => {
    applyIdentityFromServer(A);
    markUnauthenticated();
    applyIdentityFromServer(B);
    qc.clear();
    qc.setQueryData(['me'], { id: 'user-b' });
    applyIdentityFromServer(B);
    expect(qc.getQueryData(['me'])).toEqual({ id: 'user-b' });
  });

  it('clears pending mutations too', () => {
    applyIdentityFromServer(A);
    qc.getMutationCache().build(qc, { mutationKey: ['accept'], mutationFn: async () => undefined });
    expect(qc.getMutationCache().getAll()).toHaveLength(1);
    applyIdentityFromServer(B);
    expect(qc.getMutationCache().getAll()).toHaveLength(0);
  });

  it('stops after unbinding', () => {
    applyIdentityFromServer(A);
    unbind();
    qc.setQueryData(['me'], { id: 'user-a' });
    applyIdentityFromServer(B);
    expect(qc.getQueryData(['me'])).toEqual({ id: 'user-a' });
    unbind = () => undefined;
  });
});
