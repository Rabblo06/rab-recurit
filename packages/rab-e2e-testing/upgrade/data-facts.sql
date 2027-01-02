-- ci-upgrade-with-data (TEST-ONLY, disposable CI database): the facts compare-facts.mjs compares BEFORE and AFTER the upgrade.
-- Run by the workflow with psql inside the disposable-postgres container as its superuser (ci_bootstrap), connected to the
-- seeded database. One line per fact, `kind|key|value`, sorted, no secret (table names, organisation slugs, counts, md5):
--   rows|<table>|<org slug>|<count>:<md5 of the sorted row ids>   every table with organisation_id and an id column, per
--                                                                  organisation, its rows in core AND in every workspace
--                                                                  schema (workspace_<32 hex>) together
--   count|<table>|<rows>                                            every table of core and of the workspace schemas, summed
--                                                                  by table name over those schemas
--   fk|<child>.<constraint>|<orphan rows>                          every FOREIGN KEY between those schemas (child `ws:<table>`
--                                                                  for a workspace schema, summed over them)
--   schemas|workspace|<n>                                          the number of workspace schemas
-- A row lives in core before the one-schema-per-workspace cutover and in its workspace's schema after it, so each fact reads a
-- table name in core and in every workspace schema TOGETHER: a row moved between them (same id) is the same fact; a row
-- lost or added is not. Same approach as packages/rab-docker/deploy-order-tests/data-facts.sql, for every organisation.
-- Writes nothing: it creates TEMP tables only.
\set ON_ERROR_STOP on
SET client_min_messages = warning;
CREATE TEMP TABLE uwd_fact (kind text, key text, value text);
CREATE TEMP TABLE uwd_schema (nsp text PRIMARY KEY);
DO $facts$
DECLARE
  t record; c record; n bigint; src text; cond text; ocond text;
BEGIN
  INSERT INTO uwd_schema VALUES ('core');
  INSERT INTO uwd_schema SELECT nspname::text FROM pg_catalog.pg_namespace WHERE nspname ~ '^workspace_[0-9a-f]{32}$';
  INSERT INTO uwd_fact SELECT 'schemas', 'workspace', (count(*) - 1)::text FROM uwd_schema;

  FOR t IN
    SELECT cl.relname::text AS relname, array_agg(ns.nspname::text ORDER BY ns.nspname) AS nsps,
           bool_and(EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = cl.oid AND a.attname = 'organisation_id' AND NOT a.attisdropped)
                AND EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = cl.oid AND a.attname = 'id' AND NOT a.attisdropped)) AS tenant
      FROM pg_catalog.pg_class cl JOIN pg_catalog.pg_namespace ns ON ns.oid = cl.relnamespace
      JOIN uwd_schema s ON s.nsp = ns.nspname
     WHERE cl.relkind IN ('r', 'p')
     GROUP BY cl.relname
     ORDER BY cl.relname
  LOOP
    SELECT string_agg(format('SELECT count(*) AS n FROM %I.%I', s, t.relname), ' UNION ALL ') INTO src FROM unnest(t.nsps) AS s;
    EXECUTE format('SELECT coalesce(sum(n), 0) FROM (%s) x', src) INTO n;
    INSERT INTO uwd_fact VALUES ('count', t.relname, n::text);
    IF t.tenant THEN
      SELECT string_agg(format('SELECT organisation_id, id FROM %I.%I', s, t.relname), ' UNION ALL ') INTO src FROM unnest(t.nsps) AS s;
      FOR c IN EXECUTE format(
        'SELECT o.slug::text AS slug, count(x.id) AS n, coalesce(md5(string_agg(x.id::text, '','' ORDER BY x.id::text)), ''-'') AS h
           FROM core.organisation o LEFT JOIN (%s) x ON x.organisation_id = o.id GROUP BY o.slug', src)
      LOOP
        INSERT INTO uwd_fact VALUES ('rows', t.relname || '|' || c.slug, c.n || ':' || c.h);
      END LOOP;
    END IF;
  END LOOP;

  FOR c IN
    SELECT con.conname::text AS conname, ch.relname::text AS child, pa.relname::text AS parent, cn.nspname::text AS cns, pn.nspname::text AS pns,
           (SELECT array_agg(a.attname::text ORDER BY k.i) FROM unnest(con.conkey) WITH ORDINALITY k(n, i) JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n) AS ccols,
           (SELECT array_agg(a.attname::text ORDER BY k.i) FROM unnest(con.confkey) WITH ORDINALITY k(n, i) JOIN pg_catalog.pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n) AS pcols
      FROM pg_catalog.pg_constraint con
      JOIN pg_catalog.pg_class ch ON ch.oid = con.conrelid JOIN pg_catalog.pg_namespace cn ON cn.oid = ch.relnamespace
      JOIN pg_catalog.pg_class pa ON pa.oid = con.confrelid JOIN pg_catalog.pg_namespace pn ON pn.oid = pa.relnamespace
     WHERE con.contype = 'f' AND cn.nspname IN (SELECT nsp FROM uwd_schema) AND pn.nspname IN (SELECT nsp FROM uwd_schema)
     ORDER BY con.conname, ch.relname, cn.nspname
  LOOP
    SELECT string_agg(format('c.%I = p.%I', c.ccols[i], c.pcols[i]), ' AND '),
           string_agg(format('c.%I IS NOT NULL', c.ccols[i]), ' AND ')
      INTO cond, ocond FROM generate_subscripts(c.ccols, 1) AS i;
    EXECUTE format('SELECT count(*) FROM %I.%I c WHERE %s AND NOT EXISTS (SELECT 1 FROM %I.%I p WHERE %s)', c.cns, c.child, ocond, c.pns, c.parent, cond) INTO n;
    INSERT INTO uwd_fact VALUES ('fk', CASE WHEN c.cns = 'core' THEN '' ELSE 'ws:' END || c.child || '.' || c.conname, n::text);
  END LOOP;
END
$facts$;
-- Workspace schemas share constraint names, so a `ws:` key can repeat: sum it.
-- (The cast sits inside the aggregate's CASE: an aggregate's argument is evaluated for every group, whatever an outer
-- CASE says, so `sum(value::bigint)` would cast the rows| values too.)
SELECT kind || '|' || key || '|' || CASE WHEN kind = 'fk' THEN sum(CASE WHEN kind = 'fk' THEN value::bigint END)::text ELSE min(value) END
  FROM uwd_fact GROUP BY kind, key ORDER BY 1;
