// The perf scripts' one way to turn PERF_ADMIN_URL into a pg connection (seed-volume.mjs, single-shift-clockin.mjs).
//
// #590 review L1: checking only `new URL(...).hostname` is not enough, because pg (pg-connection-string) also reads the
// target from the query string (`?host=`, `?hostaddr=`, `?options=`, ...). A loopback authority with `?host=db.example.com`
// would connect remotely and send the password before any catalogue refusal could run. So:
//   - the authority must be a loopback host;
//   - the query string may carry only `sslmode` (ignored: TLS comes from PERF_PG_CA, as before), nothing else;
//   - pg.Client gets explicit host / port / user / password / database from the checked parts, never a connection
//     string, so nothing left in the URL can redirect it.
// Errors name the refused parameter, never a value (the URL holds a password).
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function loopbackPgConfig(raw, { ca } = {}) {
  let url;
  try {
    url = new URL(raw ?? '');
  } catch {
    throw new Error('refusing: PERF_ADMIN_URL is not a valid URL');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') throw new Error('refusing: PERF_ADMIN_URL is not a postgres:// URL');
  if (!LOOPBACK.has(url.hostname)) throw new Error('refusing: PERF_ADMIN_URL is not a loopback host');
  const extra = [...new Set(url.searchParams.keys())].filter((k) => k !== 'sslmode');
  if (extra.length) throw new Error(`refusing: PERF_ADMIN_URL carries connection parameter(s) ${extra.join(', ')}; only sslmode is allowed`);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!database || database.includes('/')) throw new Error('refusing: PERF_ADMIN_URL names no single database');
  const user = decodeURIComponent(url.username);
  if (!user) throw new Error('refusing: PERF_ADMIN_URL names no user');
  return {
    host: url.hostname.replace(/^\[(.*)\]$/, '$1'),
    port: url.port ? Number(url.port) : 5432,
    user,
    password: decodeURIComponent(url.password),
    database,
    ssl: ca ? { ca, rejectUnauthorized: true } : undefined,
  };
}
