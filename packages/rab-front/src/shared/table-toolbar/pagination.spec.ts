import { api } from '../api';
import { fetchAllPages, ListTooLargeError, ListUnreadableError, MAX_PAGE_SIZE, MAX_WALK_PAGES } from './pagination';

jest.mock('../api', () => ({ api: { get: jest.fn() } }));
const get = api.get as jest.Mock;

const rows = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ id: `r${from + i}` }));

beforeEach(() => get.mockReset());

it('walks every page of 200 until total, so nothing past the first page is silently dropped', async () => {
  const all = rows(450);
  get.mockImplementation(async (_url: string, { params }: { params: { page: number; limit: number } }) => ({
    data: { data: all.slice((params.page - 1) * params.limit, params.page * params.limit), total: all.length },
  }));
  const result = await fetchAllPages<{ id: string }>('/shifts', { from: 'a', to: 'b' });
  expect(result).toHaveLength(450);
  expect(get.mock.calls.map(([, o]) => o.params)).toEqual([
    { from: 'a', to: 'b', page: 1, limit: MAX_PAGE_SIZE },
    { from: 'a', to: 'b', page: 2, limit: MAX_PAGE_SIZE },
    { from: 'a', to: 'b', page: 3, limit: MAX_PAGE_SIZE },
  ]);
});

it('one short page is one request; a bare array is returned as is', async () => {
  get.mockResolvedValueOnce({ data: { data: rows(3), total: 3 } });
  expect(await fetchAllPages('/venues')).toHaveLength(3);
  get.mockResolvedValueOnce({ data: rows(2) });
  expect(await fetchAllPages('/job-roles')).toHaveLength(2);
  expect(get).toHaveBeenCalledTimes(2);
});

it('stops on a full last page whose total is reached (no extra empty request)', async () => {
  get.mockResolvedValueOnce({ data: { data: rows(200), total: 200 } });
  expect(await fetchAllPages('/staff')).toHaveLength(200);
  expect(get).toHaveBeenCalledTimes(1);
});

it('a total on page 1 only (null afterwards, owner decision 60) still walks every page and stops on hasMore false', async () => {
  const all = rows(400);
  get.mockImplementation(async (_url: string, { params }: { params: { page: number; limit: number } }) => {
    const data = all.slice((params.page - 1) * params.limit, params.page * params.limit);
    return { data: { data, total: params.page === 1 ? all.length : null, hasMore: params.page * params.limit < all.length } };
  });
  expect(await fetchAllPages('/attendance')).toHaveLength(400);
  // Exactly two requests: the full second page carries hasMore false, so no empty third request.
  expect(get).toHaveBeenCalledTimes(2);
});

it('page 2+ with total null and no hasMore keeps walking until a short page', async () => {
  const all = rows(450);
  get.mockImplementation(async (_url: string, { params }: { params: { page: number; limit: number } }) => ({
    data: { data: all.slice((params.page - 1) * params.limit, params.page * params.limit), total: params.page === 1 ? 450 : null },
  }));
  expect(await fetchAllPages('/attendance')).toHaveLength(450);
});

it('fails loudly instead of truncating a list too large to walk', async () => {
  get.mockImplementation(async (_url: string, { params }: { params: { page: number } }) => ({
    data: { data: rows(MAX_PAGE_SIZE, (params.page - 1) * MAX_PAGE_SIZE) },
  }));
  await expect(fetchAllPages('/attendance')).rejects.toBeInstanceOf(ListTooLargeError);
  expect(get).toHaveBeenCalledTimes(MAX_WALK_PAGES);
});

it.each([
  ['an empty object', {}],
  ['null', null],
  ['an HTML page served with 200', '<!doctype html><html><body>Bad gateway</body></html>'],
  ['an object whose data is not a list', { data: { rows: [] }, total: 0 }],
])('fails closed on a 200 whose body is %s, never an empty list', async (_label, body) => {
  get.mockResolvedValueOnce({ data: body });
  await expect(fetchAllPages('/offers')).rejects.toBeInstanceOf(ListUnreadableError);
  expect(get).toHaveBeenCalledTimes(1);
});

it('fails closed on a later page that is not a list, never keeping page 1 alone', async () => {
  get.mockResolvedValueOnce({ data: { data: rows(MAX_PAGE_SIZE), total: 300 } }).mockResolvedValueOnce({ data: {} });
  await expect(fetchAllPages('/offers')).rejects.toBeInstanceOf(ListUnreadableError);
});

it('a row seen on an earlier page (the list shifted while paging) rejects the read', async () => {
  const first = rows(MAX_PAGE_SIZE);
  get
    .mockResolvedValueOnce({ data: { data: first, total: 250 } })
    .mockResolvedValueOnce({ data: { data: [first[MAX_PAGE_SIZE - 1], ...rows(49, MAX_PAGE_SIZE)], total: 250 } });
  await expect(fetchAllPages('/offers')).rejects.toBeInstanceOf(ListUnreadableError);
});

it('a short page while fewer than total rows are in hand (rows deleted mid-walk) is accepted, not an error', async () => {
  get
    .mockResolvedValueOnce({ data: { data: rows(MAX_PAGE_SIZE), total: 260 } })
    .mockResolvedValueOnce({ data: { data: rows(40, MAX_PAGE_SIZE), total: 240 } });
  expect(await fetchAllPages('/offers')).toHaveLength(240);
  expect(get).toHaveBeenCalledTimes(2);
});

it('rows without an id cannot be checked for repeats and are kept as before', async () => {
  const noId = Array.from({ length: MAX_PAGE_SIZE }, (_, i) => ({ name: `n${i % 2}` }));
  get.mockResolvedValueOnce({ data: { data: noId, total: 201 } }).mockResolvedValueOnce({ data: { data: [{ name: 'n0' }], total: 201 } });
  expect(await fetchAllPages('/odd')).toHaveLength(201);
});
