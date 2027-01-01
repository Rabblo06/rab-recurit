CREATE OR REPLACE FUNCTION core.uuid_v7() RETURNS uuid
  LANGUAGE sql VOLATILE PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT pg_catalog.uuidv7()
$fn$;
