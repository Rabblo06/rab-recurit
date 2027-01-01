CREATE OR REPLACE FUNCTION core.uuid_v7() RETURNS uuid
  LANGUAGE plpgsql VOLATILE PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN (
  SELECT pg_catalog.encode(
           pg_catalog.set_byte(
             pg_catalog.set_byte(
               pg_catalog.overlay(
                 pg_catalog.uuid_send(pg_catalog.gen_random_uuid()),
                 pg_catalog.substring(pg_catalog.int8send(t.us / 1000), 3, 6),
                 1, 6),
               6, (112 | (((t.us % 1000) * 4096 / 1000) >> 8))::integer),
             7, (((t.us % 1000) * 4096 / 1000) & 255)::integer),
           'hex')::uuid
    FROM (SELECT (extract(epoch FROM pg_catalog.clock_timestamp()) * 1000000)::bigint AS us) AS t
  );
END
$fn$;
