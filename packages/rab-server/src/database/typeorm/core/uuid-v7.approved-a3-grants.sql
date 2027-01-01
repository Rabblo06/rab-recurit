ALTER FUNCTION core.uuid_v7() OWNER TO rab_secure_owner;
REVOKE ALL ON FUNCTION core.uuid_v7() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.uuid_v7() TO crewflow_app;
GRANT EXECUTE ON FUNCTION core.uuid_v7() TO crewflow;
COMMENT ON FUNCTION core.uuid_v7() IS
  'RFC 9562 UUID v7 for new row ids (default only). Never read time or order from an id: use created_at.';
