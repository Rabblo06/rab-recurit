import { createHash } from 'node:crypto';

import {
  boundedPurgeBody,
  NO_SHOW_COMMENT,
  OUTBOX_PURGE_BATCH_BOUND_DOWN_SQL,
  OUTBOX_PURGE_BATCH_BOUND_UP_SQL,
  previousPurgeBody,
  purgeFunctionNames,
  replayPurgeBody,
} from './outbox-purge-batch-bound-sql';
import { PURGE_TERMINAL_WORKER_EVENT_SKIPS_NO_SHOW_SQL } from './outbox-retention-no-show-sql';
import { OUTBOX_PURGE_SPECS, OUTBOX_RETENTION_UP_SQL } from './outbox-retention-sql';
import { SEMANTIC_GOLDEN_BY_MAJOR } from '../../posture-drift/semantic-golden';

/**
 * BUG-046 (OutboxPurgeBatchBound1786724810000), no database: down() must put back EXACTLY the bodies each function has right
 * before it (OutboxRetentionReplay1786719940000's for three tables; BUG-014's WorkerEventNoShowRetention1786724510000 body for
 * worker_event), up() must keep BUG-014's no-show exclusion, and the committed goldens must carry the new bodies' hashes.
 * The semantic posture hashes a function body as md5(prosrc || '|' || coalesce(pg_get_function_sqlbody(oid), '')), and a
 * PL/pgSQL function has no SQL body, so the hash is md5(body + '|').
 */
const md5 = (body: string) => createHash('md5').update(`${body}|`).digest('hex');
const bodyIn = (sql: string, table: string): string => {
  const m = sql.match(new RegExp(`FUNCTION core\\.purge_terminal_${table}\\(p_retention interval, p_batch integer\\)[\\s\\S]*?AS \\$f\\$([\\s\\S]*?)\\$f\\$;`));
  if (!m) throw new Error(`no purge_terminal_${table} in the SQL`);
  return m[1]!;
};
/** Hashes the PREVIOUS goldens recorded for these bodies (before BUG-046; identical on 16, 17 and 18). */
const PREVIOUS_HASH: Record<string, string> = {
  email_outbox: 'd7effe2ca39e5b0fa05730b359605b91',
  push_delivery: '6f56732f78dfb74f95ec5259edebd50d',
  realtime_event: '8b93756e50886dbea333f5dd13b32bac',
  worker_event: 'ad521619ff50b830e33525ddb8846e0a', // BUG-014 (WorkerEventNoShowRetention1786724510000)
};
/** The new hashes, pinned literally as well (the golden check below derives them from the module). */
const NEW_HASH: Record<string, string> = {
  email_outbox: '09bf9099b7248e7e1896a6bb03214850',
  push_delivery: '83c4c700775897609bfb71128bb59d82',
  realtime_event: '537509b0f3e6b355c3b1c745cbae2f29',
  worker_event: '9b5736e2ff4f67da53baf972ed7bfe54',
};
const NO_SHOW_INNER = "\n       AND x.event_type <> 'no_show'";
const NO_SHOW_OUTER = "\n     AND o.event_type <> 'no_show'";

describe('BUG-046 purge batch bound: SQL text (no database)', () => {
  it('covers exactly the four purge functions', () => {
    expect(purgeFunctionNames()).toEqual(['purge_terminal_email_outbox', 'purge_terminal_push_delivery', 'purge_terminal_realtime_event', 'purge_terminal_worker_event']);
  });

  it.each(OUTBOX_PURGE_SPECS.map((s) => [s.table, s] as const))('%s: down() restores the immediately previous frozen body byte-for-byte', (table, s) => {
    const frozen = table === 'worker_event' ? PURGE_TERMINAL_WORKER_EVENT_SKIPS_NO_SHOW_SQL : OUTBOX_RETENTION_UP_SQL;
    expect(previousPurgeBody(s)).toBe(bodyIn(frozen, table));
    expect(bodyIn(OUTBOX_PURGE_BATCH_BOUND_DOWN_SQL, table)).toBe(bodyIn(frozen, table));
    expect(md5(previousPurgeBody(s))).toBe(PREVIOUS_HASH[table]);
    // The replay body is still the OutboxRetentionReplay1786719940000 text for every table (worker_event's is BUG-014's "before").
    expect(replayPurgeBody(s)).toBe(bodyIn(OUTBOX_RETENTION_UP_SQL, table));
  });

  it('worker_event: up() keeps BUG-014 (no_show excluded in the batch CTE and in the DELETE re-check) and differs from the other shape only there', () => {
    const s = OUTBOX_PURGE_SPECS.find((x) => x.table === 'worker_event')!;
    const body = boundedPurgeBody(s);
    expect(body.split("event_type <> 'no_show'")).toHaveLength(3);
    expect(body).toContain(`FOR UPDATE SKIP LOCKED)\n  DELETE FROM core.worker_event o`);
    const batch = body.slice(body.indexOf('WITH batch AS MATERIALIZED ('), body.indexOf('  DELETE FROM'));
    const del = body.slice(body.indexOf('  DELETE FROM'));
    expect(batch).toContain(NO_SHOW_INNER);
    expect(del).toContain(NO_SHOW_OUTER);
    // The comment is BUG-014's, verbatim.
    expect(previousPurgeBody(s)).toContain(NO_SHOW_COMMENT);
    expect(body).toContain(NO_SHOW_COMMENT);
    // Strip the BUG-014 additions and what is left is the same bounded shape as the other three tables.
    const stripped = body.replace(NO_SHOW_COMMENT, '').replace(NO_SHOW_INNER, '').replace(NO_SHOW_OUTER, '');
    const email = OUTBOX_PURGE_SPECS.find((x) => x.table === 'email_outbox')!;
    const shape = (b: string) => b.replace(/purge_terminal_[a-z_]+|core\.[a-z_]+|'[^']*'(, '[^']*')*|coalesce\([^)]*\)|x\.\w+ < /g, '#');
    expect(shape(stripped).split('WITH batch')[1]).toBe(shape(boundedPurgeBody(email)).split('WITH batch')[1]);
  });

  it('the other three tables never mention no_show', () => {
    for (const s of OUTBOX_PURGE_SPECS.filter((x) => x.table !== 'worker_event')) {
      expect(boundedPurgeBody(s)).not.toContain('no_show');
      expect(previousPurgeBody(s)).not.toContain('no_show');
    }
  });

  it.each(OUTBOX_PURGE_SPECS.map((s) => [s.table, s] as const))('%s: up() installs the bounded body, and every golden major carries its hash', (table, s) => {
    const body = bodyIn(OUTBOX_PURGE_BATCH_BOUND_UP_SQL, table);
    expect(body).toBe(boundedPurgeBody(s));
    expect(body).toContain('WITH batch AS MATERIALIZED (');
    expect(body).toContain('USING batch b');
    expect(body).not.toContain('IN (SELECT');
    expect(md5(body)).toBe(NEW_HASH[table]);
    // Only the DELETE changed: the checks (messages, SQLSTATE, bounds, no-context 0) are the same text as before.
    const checks = (b: string) => b.slice(0, b.indexOf('IF v_org IS NULL THEN RETURN 0; END IF;'));
    expect(checks(body)).toBe(checks(previousPurgeBody(s)));
    for (const [major, golden] of Object.entries(SEMANTIC_GOLDEN_BY_MAJOR)) {
      const line = golden.find((l) => l.startsWith(`function|purge_terminal_${table}(p_retention interval, p_batch integer)|`));
      expect([major, line]).toEqual([
        major,
        `function|purge_terminal_${table}(p_retention interval, p_batch integer)|owner=crewflow|definer=true|lang=plpgsql|vol=v|strict=false|leakproof=false|config=search_path=pg_catalog, pg_temp|body=${md5(body)}`,
      ]);
    }
  });

  it('both directions keep owner crewflow, EXECUTE for crewflow_app only, and SECURITY DEFINER with the pinned search_path', () => {
    for (const sql of [OUTBOX_PURGE_BATCH_BOUND_UP_SQL, OUTBOX_PURGE_BATCH_BOUND_DOWN_SQL]) {
      for (const name of purgeFunctionNames()) {
        expect(sql).toContain(`CREATE OR REPLACE FUNCTION core.${name}(p_retention interval, p_batch integer)\nRETURNS integer\nLANGUAGE plpgsql\nSECURITY DEFINER\nSET search_path = pg_catalog, pg_temp\nAS $f$`);
        expect(sql).toContain(`ALTER FUNCTION core.${name}(interval, integer) OWNER TO crewflow;`);
        expect(sql).toContain(`REVOKE ALL ON FUNCTION core.${name}(interval, integer) FROM PUBLIC;`);
        expect(sql).toContain(`GRANT EXECUTE ON FUNCTION core.${name}(interval, integer) TO crewflow_app;`);
      }
      expect(sql).not.toMatch(/\b(DROP|TRUNCATE|CREATE INDEX|POLICY|ALTER TABLE)\b/);
    }
  });
});
