import { render, screen } from '@testing-library/react';
import { QueryClientProvider, useQuery, type QueryKey } from '@tanstack/react-query';

import { createAppQueryClient } from './create-app-query-client';
import { replaceRecord, updateRecordInCache } from './normalized-cache';

const grand = { id: 'v1', name: 'The Grand', status: 'active', address: { line1: '1 Example St', city: 'London' } };
const other = { id: 'v2', name: 'Riverside', status: 'active', address: { line1: '2 River Rd', city: 'Leeds' } };

function Show({ queryKey, read, fetcher }: { queryKey: QueryKey; read: (data: any) => string; fetcher: jest.Mock }) {
  const { data } = useQuery({ queryKey, queryFn: fetcher });
  return <p data-testid={JSON.stringify(queryKey)}>{data === undefined ? 'loading' : read(data)}</p>;
}

describe('§4.2 normalised updates: one saved record shows in every list and detail that holds it', () => {
  it('a mutation updates the record in every cached list and detail without a refetch', async () => {
    const qc = createAppQueryClient({ defaultOptions: { queries: { retry: false } } });
    const views: [QueryKey, unknown, (data: any) => string][] = [
      [['venues', { page: 1 }], { data: [grand, other], total: 2 }, (d) => d.data.map((v: { name: string }) => v.name).join('|')],
      [['venues', 'with-archived'], [grand, other], (d) => d.map((v: { name: string }) => v.name).join('|')],
      [['dashboard', 'venues'], [{ id: 'v1', name: 'The Grand' }], (d) => d[0].name],
      [['up-next', 'manager', 'venues'], [{ id: 'v1', name: 'The Grand' }], (d) => d[0].name],
      [['venue', 'v1'], grand, (d) => `${d.name} (${d.address.city})`],
    ];
    const fetchers = views.map(([, data]) => jest.fn().mockResolvedValue(data));
    // Money is never written from the client, even when it embeds the record.
    const reportsFetcher = jest.fn().mockResolvedValue([{ id: 'v1', name: 'The Grand' }]);
    const unrelatedFetcher = jest.fn().mockResolvedValue([{ id: 's1', venueId: 'v1' }]);
    render(
      <QueryClientProvider client={qc}>
        {views.map(([key, , read], i) => <Show key={i} queryKey={key} read={read} fetcher={fetchers[i]!} />)}
        <Show queryKey={['reports', 'venues']} read={(d) => d[0].name} fetcher={reportsFetcher} />
        <Show queryKey={['shifts', { page: 1 }]} read={(d) => d[0].venueId} fetcher={unrelatedFetcher} />
      </QueryClientProvider>,
    );
    await screen.findByText('The Grand (London)');
    await screen.findByText('The Grand|Riverside', { selector: `[data-testid='${JSON.stringify(['venues', { page: 1 }])}']` });
    const shiftsBefore = qc.getQueryData(['shifts', { page: 1 }]);
    const reportsBefore = qc.getQueryData(['reports', 'venues']);

    // The PATCH answer: the full saved venue (one field the list rows do not have, which must not be added to them).
    const changed = updateRecordInCache(qc, 'venue', { ...grand, name: 'The Grand Hotel', geofenceRadiusM: 150 });

    expect(changed).toBe(5);
    expect(await screen.findByText('The Grand Hotel|Riverside', { selector: `[data-testid='${JSON.stringify(['venues', { page: 1 }])}']` })).toBeTruthy();
    expect(screen.getByTestId(JSON.stringify(['venues', 'with-archived'])).textContent).toBe('The Grand Hotel|Riverside');
    expect(screen.getByTestId(JSON.stringify(['dashboard', 'venues'])).textContent).toBe('The Grand Hotel');
    expect(screen.getByTestId(JSON.stringify(['up-next', 'manager', 'venues'])).textContent).toBe('The Grand Hotel');
    expect(screen.getByTestId(JSON.stringify(['venue', 'v1'])).textContent).toBe('The Grand Hotel (London)');
    // No list or detail was asked for again.
    fetchers.forEach((fetcher) => expect(fetcher).toHaveBeenCalledTimes(1));
    // Rows keep their own shape; untouched data keeps its identity; money is left to the server.
    expect((qc.getQueryData(['dashboard', 'venues']) as object[])[0]).toEqual({ id: 'v1', name: 'The Grand Hotel' });
    expect(qc.getQueryData(['shifts', { page: 1 }])).toBe(shiftsBefore);
    expect(qc.getQueryData(['reports', 'venues'])).toBe(reportsBefore);
    // Marked stale, so the next screen that opens revalidates (a cheap 304 when unchanged), but nothing refetched now.
    expect(qc.getQueryState(['venues', { page: 1 }])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['shifts', { page: 1 }])?.isInvalidated).toBe(false);
  });

  it('replaceRecord keeps the same reference when the record is absent or unchanged, and walks infinite pages', () => {
    const list = { data: [other], total: 1 };
    expect(replaceRecord(list, { ...grand, name: 'X' })).toBe(list);
    const same = { data: [grand], total: 1 };
    expect(replaceRecord(same, grand)).toBe(same);
    const pages = { pages: [{ data: [other] }, { data: [grand] }], pageParams: [0, 1] };
    const next = replaceRecord(pages, { id: 'v1', name: 'Renamed' }) as typeof pages;
    expect(next.pages[1]!.data[0]!.name).toBe('Renamed');
    expect(next.pages[0]).toBe(pages.pages[0]);
  });

  it('a field the server did not send (undefined) never blanks a cached field', () => {
    const row = { id: 'v1', name: 'The Grand', photoFileId: 'file-1' };
    expect(replaceRecord(row, { id: 'v1', name: 'The Grand', photoFileId: undefined })).toBe(row);
  });
});
