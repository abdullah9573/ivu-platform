-- Idempotency keys of the finance routes (database design D9, D13; data
-- model 2.18; SRS §19; threat model OBX-5, OBX-6; Milestone 1 task 18).
-- Fee, award, invoice and credit-note routes change state, and their work
-- and their key must commit in one transaction; a finance transaction may
-- not touch core (D9), so finance keeps its own copy of core.idempotency_keys
-- (deferred to this task by the owner on 2026-12-21, task 17). Same columns,
-- checks and 24-hour retention as core's; only app_api uses it (finance
-- routes run in the caller's tenant scope, never with all-tenant scope or
-- self scope). The purge function is in the next file.
--
-- migration-safety: allow GRANT -- reason: exact grants of the RLS manifest entry (app_api reads and inserts its own keys; the NOLOGIN purge owner sees and deletes expired rows only)

CREATE TABLE finance.idempotency_keys (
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
COMMENT ON TABLE finance.idempotency_keys IS
  'Idempotency keys of finance routes, scoped by (tenant, principal, key), with the request hash and result; no response body (D13, SRS §19).';
COMMENT ON COLUMN finance.idempotency_keys.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.idempotency_keys.principal_id IS 'class=internal';
COMMENT ON COLUMN finance.idempotency_keys.key IS 'class=internal';
COMMENT ON COLUMN finance.idempotency_keys.route IS 'class=internal';
COMMENT ON COLUMN finance.idempotency_keys.request_hash IS 'class=internal';
COMMENT ON COLUMN finance.idempotency_keys.status_code IS 'class=internal';
COMMENT ON COLUMN finance.idempotency_keys.resource_type IS 'class=internal';
COMMENT ON COLUMN finance.idempotency_keys.resource_id IS 'class=internal';
COMMENT ON COLUMN finance.idempotency_keys.created_at IS 'class=internal';
COMMENT ON COLUMN finance.idempotency_keys.expires_at IS 'class=internal';

-- The retention purge reads expired rows across tenants.
CREATE INDEX idempotency_keys_expiry_idx ON finance.idempotency_keys (tenant_id, expires_at);

ALTER TABLE finance.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.idempotency_keys FORCE ROW LEVEL SECURITY;

-- Every policy also binds the principal, so one caller can never read or
-- block another caller's key (threat model OBX-5).
CREATE POLICY idempotency_keys_select ON finance.idempotency_keys FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_insert ON finance.idempotency_keys FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND principal_id = (SELECT app.person_id()));
-- The purge function's owner sees and deletes expired rows only.
CREATE POLICY idempotency_keys_purge_select ON finance.idempotency_keys FOR SELECT
  TO fn_finance_retention
  USING (expires_at < pg_catalog.now());
CREATE POLICY idempotency_keys_purge_delete ON finance.idempotency_keys FOR DELETE
  TO fn_finance_retention
  USING (expires_at < pg_catalog.now());

GRANT USAGE ON SCHEMA finance TO fn_finance_retention;
GRANT SELECT ON finance.idempotency_keys TO app_api;
GRANT INSERT (tenant_id, principal_id, key, route, request_hash, status_code, resource_type,
              resource_id)
  ON finance.idempotency_keys TO app_api;
GRANT SELECT, DELETE ON finance.idempotency_keys TO fn_finance_retention;
