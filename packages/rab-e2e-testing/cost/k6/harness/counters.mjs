// counters.mjs: database counters around every measured window, read as the disposable cluster superuser from the
// `postgres` database (so the harness's own reads never land in the application database's counters).
//   statements   pg_stat_statements calls in the application database, track = all like the cost harness: top-level
//                (what the API and the Worker sent; the "SQL statements per request" figure) and nested (statements run
//                inside SECURITY DEFINER functions) counted separately
//   transactions pg_stat_database xact_commit + xact_rollback; also rows returned / fetched / written and blocks
//   WAL          pg_current_wal_lsn() difference (cluster-wide; the application database is the only writer in the window)
//   bytes        harness/proxy.mjs: PostgreSQL -> app ("down", what a hosted database bills as transfer) and app -> PostgreSQL,
//                and the same for each Redis link
// Same counters as the cost harness (lib/analyze-idle.js: pg_stat_statements + pg_stat_database deltas) plus wire bytes.

export async function snapshot(admin, db, proxy) {
  const pgss = (
    await admin.query(
      `select coalesce(sum(s.calls) filter (where s.toplevel), 0)::bigint as calls,
              coalesce(sum(s.calls) filter (where not s.toplevel), 0)::bigint as nested,
              coalesce(sum(s.rows) filter (where s.toplevel), 0)::bigint as rows,
              coalesce(sum(s.shared_blks_hit + s.shared_blks_read), 0)::bigint as blks
         from pg_stat_statements s
        where s.dbid = (select oid from pg_database where datname = $1)`,
      [db],
    )
  ).rows[0];
  const dealloc = (
    await admin.query(`select dealloc from pg_stat_statements_info`)
  ).rows[0].dealloc;
  const sd = (
    await admin.query(
      `select xact_commit, xact_rollback, tup_returned, tup_fetched, tup_inserted, tup_updated, tup_deleted, blks_read, blks_hit
         from pg_stat_database where datname = $1`,
      [db],
    )
  ).rows[0];
  const wal = (await admin.query(`select pg_current_wal_lsn()::text as lsn`))
    .rows[0].lsn;
  return {
    at: Date.now(),
    pgss,
    dealloc: Number(dealloc),
    sd,
    wal,
    proxy: proxy.stats(),
  };
}

const n = (x) => Number(x);

export async function delta(admin, a, b) {
  const walBytes = n(
    (
      await admin.query(`select pg_wal_lsn_diff($1::pg_lsn, $2::pg_lsn) as d`, [
        b.wal,
        a.wal,
      ])
    ).rows[0].d,
  );
  const link = (k) => ({
    down: b.proxy[k].down - a.proxy[k].down,
    up: b.proxy[k].up - a.proxy[k].up,
    connections: b.proxy[k].connections - a.proxy[k].connections,
  });
  return {
    seconds: (b.at - a.at) / 1000,
    statements: n(b.pgss.calls) - n(a.pgss.calls),
    nested_statements: n(b.pgss.nested) - n(a.pgss.nested),
    statement_rows: n(b.pgss.rows) - n(a.pgss.rows),
    statement_blocks: n(b.pgss.blks) - n(a.pgss.blks),
    pgss_evictions: b.dealloc - a.dealloc,
    transactions:
      n(b.sd.xact_commit) +
      n(b.sd.xact_rollback) -
      n(a.sd.xact_commit) -
      n(a.sd.xact_rollback),
    rows_returned: n(b.sd.tup_returned) - n(a.sd.tup_returned),
    rows_fetched: n(b.sd.tup_fetched) - n(a.sd.tup_fetched),
    rows_written:
      n(b.sd.tup_inserted) +
      n(b.sd.tup_updated) +
      n(b.sd.tup_deleted) -
      n(a.sd.tup_inserted) -
      n(a.sd.tup_updated) -
      n(a.sd.tup_deleted),
    blocks:
      n(b.sd.blks_read) +
      n(b.sd.blks_hit) -
      n(a.sd.blks_read) -
      n(a.sd.blks_hit),
    wal_bytes: walBytes,
    db: link('pg'),
    redis_cache: link('redisCache'),
    redis_queue: link('redisQueue'),
  };
}

/** Per request (k6 request count) and per hour (idle windows). */
export function perRequest(d, requests) {
  const r = requests > 0 ? requests : NaN;
  return {
    requests,
    statements_per_request: d.statements / r,
    nested_statements_per_request: d.nested_statements / r,
    transactions_per_request: d.transactions / r,
    db_bytes_down_per_request: d.db.down / r,
    db_bytes_up_per_request: d.db.up / r,
    rows_written_per_request: d.rows_written / r,
    redis_bytes_per_request:
      (d.redis_cache.down +
        d.redis_cache.up +
        d.redis_queue.down +
        d.redis_queue.up) /
      r,
  };
}
export function perHour(d) {
  const h = d.seconds / 3600;
  return {
    seconds: d.seconds,
    statements_per_hour: d.statements / h,
    nested_statements_per_hour: d.nested_statements / h,
    transactions_per_hour: d.transactions / h,
    db_bytes_down_per_hour: d.db.down / h,
    db_bytes_up_per_hour: d.db.up / h,
    db_bytes_per_hour: (d.db.down + d.db.up) / h,
    wal_bytes_per_hour: d.wal_bytes / h,
    redis_bytes_per_hour:
      (d.redis_cache.down +
        d.redis_cache.up +
        d.redis_queue.down +
        d.redis_queue.up) /
      h,
  };
}
