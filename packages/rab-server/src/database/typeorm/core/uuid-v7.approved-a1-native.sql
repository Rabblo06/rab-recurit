CREATE OR REPLACE FUNCTION core.uuid_v7() RETURNS uuid
  LANGUAGE plpgsql VOLATILE PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN pg_catalog.uuidv7();
END
$fn$;
