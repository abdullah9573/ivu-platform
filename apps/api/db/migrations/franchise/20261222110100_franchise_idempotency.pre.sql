-- Idempotency keys and the status timeline of the franchise routes (database
-- design D8, D9, D13; data model 2.18; SRS §19; threat model OBX-5, OBX-6;
-- Milestone 1 task 19). The franchise application routes change state, and
-- their work and their key must commit in one transaction; a franchise
-- transaction may not touch core (D9), so the franchise module keeps its own
-- copy of core.idempotency_keys (the same pattern as finance, task 18). Same
-- columns, checks and 24-hour retention as core's. Applicants act in self
-- scope, so their keys use the HQ tenant with principal_id = the caller
-- (data model 2.19.5), like core's self keys. The purge function is in the
-- next file.
--
-- franchise.status_history is the module's business timeline (data model
-- 2.18, D8): written only by the definer trigger on every application
-- status change (owner fn_franchise_history), with the actor always the
-- person in the transaction context (core review S6).
--
-- migration-safety: allow GRANT -- reason: exact grants of the RLS manifest entries (app_api reads and inserts its own keys and reads the timeline; the NOLOGIN purge owner sees and deletes expired keys only; the NOLOGIN history owner inserts timeline rows and reads the caller's person id)

CREATE TABLE franchise.idempotency_keys (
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
COMMENT ON TABLE franchise.idempotency_keys IS
  'Idempotency keys of franchise routes, scoped by (tenant, principal, key), with the request hash and result; no response body (D13, SRS §19).';
COMMENT ON COLUMN franchise.idempotency_keys.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.idempotency_keys.principal_id IS 'class=internal';
COMMENT ON COLUMN franchise.idempotency_keys.key IS 'class=internal';
COMMENT ON COLUMN franchise.idempotency_keys.route IS 'class=internal';
COMMENT ON COLUMN franchise.idempotency_keys.request_hash IS 'class=internal';
COMMENT ON COLUMN franchise.idempotency_keys.status_code IS 'class=internal';
COMMENT ON COLUMN franchise.idempotency_keys.resource_type IS 'class=internal';
COMMENT ON COLUMN franchise.idempotency_keys.resource_id IS 'class=internal';
COMMENT ON COLUMN franchise.idempotency_keys.created_at IS 'class=internal';
COMMENT ON COLUMN franchise.idempotency_keys.expires_at IS 'class=internal';

-- The retention purge reads expired rows across tenants.
CREATE INDEX idempotency_keys_expiry_idx ON franchise.idempotency_keys (tenant_id, expires_at);

ALTER TABLE franchise.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.idempotency_keys FORCE ROW LEVEL SECURITY;

-- Every policy also binds the principal, so one caller can never read or
-- block another caller's key (threat model OBX-5). Self-scope rows
-- (applicants) use the HQ tenant, which is never in an applicant's scope
-- (data model 2.19.5).
CREATE POLICY idempotency_keys_select ON franchise.idempotency_keys FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_select_self ON franchise.idempotency_keys FOR SELECT TO app_api
  USING (tenant_id = app.hq_tenant_id() AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_insert ON franchise.idempotency_keys FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_insert_self ON franchise.idempotency_keys FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id() AND principal_id = (SELECT app.person_id()));
-- The purge function's owner sees and deletes expired rows only.
CREATE POLICY idempotency_keys_purge_select ON franchise.idempotency_keys FOR SELECT
  TO fn_franchise_retention
  USING (expires_at < pg_catalog.now());
CREATE POLICY idempotency_keys_purge_delete ON franchise.idempotency_keys FOR DELETE
  TO fn_franchise_retention
  USING (expires_at < pg_catalog.now());

-- ---------------------------------------------------------------------------
-- status_history (kind T; append-only): business timelines (D8)
-- ---------------------------------------------------------------------------

CREATE TABLE franchise.status_history (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  from_status text,
  to_status text NOT NULL,
  effective_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  reason_code text,
  actor_type text NOT NULL,
  actor_id uuid,
  correlation_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT status_history_entity_type_format CHECK (entity_type ~ '^[a-z][a-z0-9_.]{0,63}$'),
  CONSTRAINT status_history_from_status_format CHECK (from_status ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT status_history_to_status_format CHECK (to_status ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT status_history_status_changes CHECK (from_status IS DISTINCT FROM to_status),
  CONSTRAINT status_history_effective_at_range CHECK (
    pg_catalog.isfinite(effective_at)
    AND effective_at BETWEEN '2000-01-01T00:00:00Z' AND '2200-01-01T00:00:00Z'),
  CONSTRAINT status_history_reason_code_format CHECK (reason_code ~ '^[a-z0-9][a-z0-9_.:-]{0,63}$'),
  CONSTRAINT status_history_actor_type_known
    CHECK (actor_type IN ('person', 'service', 'agent', 'system')),
  CONSTRAINT status_history_actor_id_present CHECK (actor_type = 'system' OR actor_id IS NOT NULL)
);
COMMENT ON TABLE franchise.status_history IS
  'Append-only business status timeline of franchise entities (D8); security events go to the audit log.';
COMMENT ON COLUMN franchise.status_history.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.status_history.id IS 'class=internal';
COMMENT ON COLUMN franchise.status_history.entity_type IS 'class=internal';
COMMENT ON COLUMN franchise.status_history.entity_id IS 'class=internal';
COMMENT ON COLUMN franchise.status_history.from_status IS 'class=internal';
COMMENT ON COLUMN franchise.status_history.to_status IS 'class=internal';
COMMENT ON COLUMN franchise.status_history.effective_at IS 'class=internal';
COMMENT ON COLUMN franchise.status_history.reason_code IS 'class=internal';
COMMENT ON COLUMN franchise.status_history.actor_type IS 'class=internal';
COMMENT ON COLUMN franchise.status_history.actor_id IS 'class=internal';
COMMENT ON COLUMN franchise.status_history.correlation_id IS 'class=internal';
COMMENT ON COLUMN franchise.status_history.created_at IS 'class=internal';

CREATE INDEX status_history_entity_idx
  ON franchise.status_history (tenant_id, entity_type, entity_id, effective_at);

CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON franchise.status_history
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON franchise.status_history
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

ALTER TABLE franchise.status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.status_history FORCE ROW LEVEL SECURITY;

-- HQ reviewers read the timeline in their scope; the applicant's own rows
-- are read through the application. Only the NOLOGIN fn_franchise_history,
-- the owner of the status trigger franchise.record_application_status(),
-- inserts, and only application rows with the caller as the actor (review
-- of task 19: no app role writes a timeline row that no status change
-- explains).
CREATE POLICY status_history_select ON franchise.status_history FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY status_history_insert_history ON franchise.status_history FOR INSERT
  TO fn_franchise_history
  WITH CHECK (entity_type = 'franchise.application'
              AND actor_type = 'person' AND actor_id = (SELECT app.person_id()));

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA franchise TO fn_franchise_retention;
-- Without created_at and expires_at: the retention period is not the caller's choice.
GRANT SELECT ON franchise.idempotency_keys TO app_api;
GRANT INSERT (tenant_id, principal_id, key, route, request_hash, status_code, resource_type,
              resource_id)
  ON franchise.idempotency_keys TO app_api;
GRANT SELECT, DELETE ON franchise.idempotency_keys TO fn_franchise_retention;

GRANT SELECT ON franchise.status_history TO app_api;
GRANT USAGE ON SCHEMA franchise, app TO fn_franchise_history;
GRANT EXECUTE ON FUNCTION app.person_id(), app.uuidv7() TO fn_franchise_history;
GRANT INSERT (tenant_id, entity_type, entity_id, from_status, to_status, reason_code, actor_type,
              actor_id, correlation_id)
  ON franchise.status_history TO fn_franchise_history;
