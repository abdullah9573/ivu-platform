-- The `app` schema: context functions and shared views only, never tables
-- (database design D9). Owned by platform/ (ADR-009). Task 8 adds the tenant
-- context functions; this migration adds the UUIDv7 key generator.

CREATE SCHEMA app;
COMMENT ON SCHEMA app IS 'Context functions and shared views (database design D9). No tables.';

-- D1: every surrogate key default is written as app.uuidv7(), never the
-- built-in name directly. The database is PostgreSQL 18 (the Aurora major,
-- docker/postgres), which has uuidv7() built in, so this is a thin wrapper.
-- On an older major this function would be replaced by a PL/pgSQL shim with
-- the same RFC 9562 layout; the Phase 0 test checks the server version.
CREATE FUNCTION app.uuidv7() RETURNS uuid
  LANGUAGE sql
  VOLATILE
  PARALLEL SAFE
  RETURN pg_catalog.uuidv7();
COMMENT ON FUNCTION app.uuidv7() IS 'UUIDv7 key generator (D1): wrapper over the PostgreSQL 18 built-in.';

-- Functions are executable by PUBLIC by default; grant to named roles only.
REVOKE ALL ON FUNCTION app.uuidv7() FROM PUBLIC;

-- migration-safety: allow GRANT -- reason: every D17 login role needs the app schema and the key generator for column defaults
GRANT USAGE ON SCHEMA app TO
  app_api, app_api_hq, app_worker, app_ai_gateway, app_ai_tutor, app_ai_grader, app_scoring,
  app_ai_ingest, app_outbox_relay, app_audit_sealer, app_audit_reader, app_reporting,
  app_consistency, app_refdata_sync;
GRANT EXECUTE ON FUNCTION app.uuidv7() TO
  app_api, app_api_hq, app_worker, app_ai_gateway, app_ai_tutor, app_ai_grader, app_scoring,
  app_ai_ingest, app_outbox_relay, app_audit_sealer, app_audit_reader, app_reporting,
  app_consistency, app_refdata_sync;
