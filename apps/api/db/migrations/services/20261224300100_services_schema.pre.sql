-- The services schema, its idempotency keys and their retention purge
-- (Milestone 1 task 45; database design D3 "SECURITY DEFINER rules", D9,
-- D13; data model 2.18; SRS §19; threat model OBX-5, OBX-6). The services
-- routes change state, and their work and their key must commit in one
-- transaction; a services transaction may not touch core (D9), so the module
-- keeps its own copy of core.idempotency_keys (the pattern of finance, task
-- 18, and franchise, task 19): same columns, checks and 24-hour retention.
-- The worker calls services.purge_expired_idempotency_keys() with the core
-- purge, as app_worker; it runs as its NOLOGIN owner fn_services_retention,
-- whose policies see and delete expired rows only.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: exact grants of the RLS manifest entry (app_api reads and inserts its own keys; the NOLOGIN purge owner sees and deletes expired keys only) and the purge definer owned by fn_services_retention, executable only by app_worker (D3)

CREATE SCHEMA services;
COMMENT ON SCHEMA services IS
  'Student and staff services: tickets, the safeguarding route (task 45) and, later, the helpdesk (task 55).';

CREATE TABLE services.idempotency_keys (
  tenant_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  key text NOT NULL,
  route text NOT NULL,
  request_hash bytea NOT NULL,
  -- Squawk: an HTTP status code (data model 2.18), not a key or a counter.
  -- squawk-ignore prefer-bigint-over-smallint
  status_code smallint NOT NULL,
  resource_type text,
  resource_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- The retention period (threat model OBX-6): set only by this default.
  expires_at timestamptz NOT NULL DEFAULT pg_catalog.now() + interval '24 hours',
  PRIMARY KEY (tenant_id, principal_id, key),
  -- Client keys are opaque tokens such as UUIDs: no spaces and no '@', so a
  -- key cannot carry personal data.
  CONSTRAINT idempotency_keys_key_format CHECK (key ~ '^[A-Za-z0-9_.:-]{8,128}$'),
  CONSTRAINT idempotency_keys_route_format
    CHECK (route ~ '^(POST|PUT|PATCH|DELETE) /[A-Za-z0-9_/:{}.-]{0,199}$'),
  CONSTRAINT idempotency_keys_hash_size CHECK (pg_catalog.length(request_hash) = 32),
  -- Only a committed success is stored: a failed request rolls back with
  -- its key, so a retry runs it again.
  CONSTRAINT idempotency_keys_status_success CHECK (status_code BETWEEN 200 AND 299),
  CONSTRAINT idempotency_keys_resource_type_format
    CHECK (resource_type ~ '^[a-z][a-z0-9_.]{0,63}$'),
  CONSTRAINT idempotency_keys_resource_pair CHECK ((resource_type IS NULL) = (resource_id IS NULL)),
  CONSTRAINT idempotency_keys_retention
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '7 days')
);
COMMENT ON TABLE services.idempotency_keys IS
  'Idempotency keys of services routes, scoped by (tenant, principal, key), with the request hash and result; no response body (D13, SRS §19).';
COMMENT ON COLUMN services.idempotency_keys.tenant_id IS 'class=internal';
COMMENT ON COLUMN services.idempotency_keys.principal_id IS 'class=internal';
COMMENT ON COLUMN services.idempotency_keys.key IS 'class=internal';
COMMENT ON COLUMN services.idempotency_keys.route IS 'class=internal';
COMMENT ON COLUMN services.idempotency_keys.request_hash IS 'class=internal';
COMMENT ON COLUMN services.idempotency_keys.status_code IS 'class=internal';
COMMENT ON COLUMN services.idempotency_keys.resource_type IS 'class=internal';
COMMENT ON COLUMN services.idempotency_keys.resource_id IS 'class=internal';
COMMENT ON COLUMN services.idempotency_keys.created_at IS 'class=internal';
COMMENT ON COLUMN services.idempotency_keys.expires_at IS 'class=internal';

-- The retention purge reads expired rows across tenants.
CREATE INDEX idempotency_keys_expiry_idx ON services.idempotency_keys (tenant_id, expires_at);

ALTER TABLE services.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE services.idempotency_keys FORCE ROW LEVEL SECURITY;

-- Every policy also binds the principal, so one caller can never read or
-- block another caller's key (threat model OBX-5).
CREATE POLICY idempotency_keys_select ON services.idempotency_keys FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_insert ON services.idempotency_keys FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND principal_id = (SELECT app.person_id()));
-- The purge function's owner sees and deletes expired rows only.
CREATE POLICY idempotency_keys_purge_select ON services.idempotency_keys FOR SELECT
  TO fn_services_retention
  USING (expires_at < pg_catalog.now());
CREATE POLICY idempotency_keys_purge_delete ON services.idempotency_keys FOR DELETE
  TO fn_services_retention
  USING (expires_at < pg_catalog.now());

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA services TO app_api, app_worker, fn_services_retention;
-- Without created_at and expires_at: the retention period is not the caller's choice.
GRANT SELECT ON services.idempotency_keys TO app_api;
GRANT INSERT (tenant_id, principal_id, key, route, request_hash, status_code, resource_type,
              resource_id)
  ON services.idempotency_keys TO app_api;
GRANT SELECT, DELETE ON services.idempotency_keys TO fn_services_retention;

-- ---------------------------------------------------------------------------
-- Retention purge (owner fn_services_retention)
-- ---------------------------------------------------------------------------

-- Deletes at most p_limit expired keys, oldest first, and returns how many.
-- A cross-tenant system job: it takes no tenant from its caller and touches
-- only rows past their retention, which hold IDs and hashes only, so it
-- writes no audit event (like the core purge, decision log 2026-12-19).
CREATE FUNCTION services.purge_expired_idempotency_keys(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  purged integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'idempotency.purge_limit: the batch size is 1 to 10000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM services.idempotency_keys k
   WHERE (k.tenant_id, k.principal_id, k.key) IN (
           SELECT e.tenant_id, e.principal_id, e.key
             FROM services.idempotency_keys e
            WHERE e.expires_at < pg_catalog.now()
            ORDER BY e.expires_at
            LIMIT p_limit);
  GET DIAGNOSTICS purged = ROW_COUNT;
  RETURN purged;
END
$fn$;
COMMENT ON FUNCTION services.purge_expired_idempotency_keys(integer) IS
  'Retention purge of services.idempotency_keys (OBX-6): deletes up to p_limit expired rows.';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION services.purge_expired_idempotency_keys(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION services.purge_expired_idempotency_keys(integer) TO app_worker;
-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA services TO fn_services_retention;
ALTER FUNCTION services.purge_expired_idempotency_keys(integer) OWNER TO fn_services_retention;
REVOKE CREATE ON SCHEMA services FROM fn_services_retention;
