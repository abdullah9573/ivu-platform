-- The per-module tables of the core module (database design D8, D9, D10,
-- D13; data model 2.18, 2.19.5, 2.19.6; SRS §19; threat model OBX-1 to
-- OBX-6, TOP-8; Milestone 0 task 10):
--
-- core.outbox             kind T, partitioned by id (daily), append-only.
--                         Thin events written in the business transaction;
--                         read only by the relay (app_outbox_relay).
-- core.outbox_relay_state kind G: the relay cursor (last_xid, last_id).
-- core.idempotency_keys   kind T: one row per (tenant, principal, key) with
--                         the request hash and the result (status code and
--                         resource id), never a response body; 24 h retention.
-- core.status_history     kind T, append-only: business status timelines.
--
-- The relay publishes rows below the xid8 horizon in (writer_xid, id) order,
-- so a transaction that commits late is never skipped (D13). Partitions are
-- removed only by core.maintain_outbox() (the post-deploy migration
-- 20261219000500), run as the owner, and only when every relay cursor is
-- past their last row (D10).
--
-- Every index on a kind T table leads with tenant_id (D3), with ONE recorded
-- exception: the relay index on core.outbox is (writer_xid, id), the index
-- the data model names, because the relay reads across tenants in exactly
-- that order with LIMIT and a tenant-first index cannot serve it in order.
-- The relay is the only reader of the outbox; app roles have no SELECT on it
-- (decision log 2026-12-19). The retention purge index stays tenant-first
-- and uses skip scan.
--
-- migration-safety: allow GRANT -- reason: exact grants of the RLS manifest (column-level INSERT without id and writer_xid, D12)

-- ---------------------------------------------------------------------------
-- outbox (kind T; partitioned by id, daily; append-only)
-- ---------------------------------------------------------------------------

CREATE TABLE core.outbox (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  writer_xid xid8 NOT NULL DEFAULT pg_catalog.pg_current_xact_id(),
  actor_type text NOT NULL,
  actor_id uuid,
  event_type text NOT NULL,
  schema_version bigint NOT NULL DEFAULT 1,
  aggregate_type text NOT NULL,
  aggregate_id uuid NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  correlation_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT outbox_actor_type_known
    CHECK (actor_type IN ('person', 'service', 'agent', 'system')),
  CONSTRAINT outbox_actor_id_present CHECK (actor_type = 'system' OR actor_id IS NOT NULL),
  CONSTRAINT outbox_event_type_format
    CHECK (event_type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,5}$'),
  CONSTRAINT outbox_schema_version_positive CHECK (schema_version >= 1),
  CONSTRAINT outbox_aggregate_type_format CHECK (aggregate_type ~ '^[a-z][a-z0-9_.]{0,63}$'),
  CONSTRAINT outbox_payload_size CHECK (pg_catalog.pg_column_size(payload) <= 4096)
) PARTITION BY RANGE (id);
COMMENT ON TABLE core.outbox IS
  'Thin domain events of the core module, written in the business transaction and relayed in xid8 horizon order (D13).';
COMMENT ON COLUMN core.outbox.tenant_id IS 'class=internal';
COMMENT ON COLUMN core.outbox.id IS 'class=internal';
COMMENT ON COLUMN core.outbox.writer_xid IS 'class=internal';
COMMENT ON COLUMN core.outbox.actor_type IS 'class=internal';
COMMENT ON COLUMN core.outbox.actor_id IS 'class=internal';
COMMENT ON COLUMN core.outbox.event_type IS 'class=internal';
COMMENT ON COLUMN core.outbox.schema_version IS 'class=internal';
COMMENT ON COLUMN core.outbox.aggregate_type IS 'class=internal';
COMMENT ON COLUMN core.outbox.aggregate_id IS 'class=internal';
COMMENT ON COLUMN core.outbox.payload IS 'class=internal; IDs and codes only (D13)';
COMMENT ON COLUMN core.outbox.correlation_id IS 'class=internal';
COMMENT ON COLUMN core.outbox.created_at IS 'class=internal';

-- The relay reads rows above its cursor and below the horizon in this order
-- (data model 2.18, 5). The D3 exception above; listed in the RLS manifest.
CREATE INDEX outbox_relay_idx ON core.outbox (writer_xid, id);

CREATE TRIGGER outbox_insert_guard BEFORE INSERT ON core.outbox
  FOR EACH ROW EXECUTE FUNCTION app.outbox_insert_guard();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON core.outbox
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON core.outbox
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

ALTER TABLE core.outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.outbox FORCE ROW LEVEL SECURITY;

-- Writers insert into their tenant scope; students write their own events on
-- the HQ tenant as themselves (data model 2.19.5); the HQ pool (scope_all)
-- writes any tenant. The actor is bound to the caller (threat model OBX-1):
-- a session with a person writes only as that person; app_worker (no
-- person) writes only as `system`. No SELECT, UPDATE or DELETE for app roles.
-- TODO(M0-13): a service principal (no person) cannot write events yet; the
-- fix binds actor_type = 'service' AND actor_id = the service principal from
-- the context, never anything looser (decision log 2026-12-19).
CREATE POLICY outbox_insert_scoped ON core.outbox FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND actor_type = 'person' AND actor_id = (SELECT app.person_id()));
CREATE POLICY outbox_insert_self ON core.outbox FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND actor_type = 'person' AND actor_id = (SELECT app.person_id()));
CREATE POLICY outbox_insert_hq ON core.outbox FOR INSERT TO app_api_hq
  WITH CHECK ((SELECT app.scope_all())
              AND actor_type = 'person' AND actor_id = (SELECT app.person_id()));
CREATE POLICY outbox_insert_worker ON core.outbox FOR INSERT TO app_worker
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND actor_type = 'system' AND actor_id IS NULL);
-- Tenant-tree events come only from the tree functions (their trigger runs
-- as fn_core_tenancy). A restrictive policy refuses them from every app role
-- whatever the permissive policies allow (threat model OBX-1, review SF-2).
-- Consumers still rebuild tree changes from core.tenant_parents and never
-- trust the payload alone.
CREATE POLICY outbox_no_tree_events ON core.outbox AS RESTRICTIVE FOR INSERT
  TO app_api, app_api_hq, app_worker
  WITH CHECK (event_type !~ '^core\.tenant\.');
-- The relay is a cross-tenant job with a named policy on this outbox only (D13, D17).
CREATE POLICY outbox_select_relay ON core.outbox FOR SELECT TO app_outbox_relay
  USING (true);

-- ---------------------------------------------------------------------------
-- outbox_relay_state (kind G): one cursor per relay
-- ---------------------------------------------------------------------------

CREATE TABLE core.outbox_relay_state (
  relay_name text NOT NULL,
  last_xid xid8 NOT NULL,
  last_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (relay_name),
  CONSTRAINT outbox_relay_state_name_format CHECK (relay_name ~ '^[a-z][a-z0-9_.-]{0,62}$')
);
COMMENT ON TABLE core.outbox_relay_state IS
  'The cursor (last_xid, last_id) of each relay of core.outbox; partition drops check it (D10, D13).';
COMMENT ON COLUMN core.outbox_relay_state.relay_name IS 'class=internal';
COMMENT ON COLUMN core.outbox_relay_state.last_xid IS 'class=internal';
COMMENT ON COLUMN core.outbox_relay_state.last_id IS 'class=internal';
COMMENT ON COLUMN core.outbox_relay_state.created_at IS 'class=internal';
COMMENT ON COLUMN core.outbox_relay_state.updated_at IS 'class=internal';

-- ---------------------------------------------------------------------------
-- idempotency_keys (kind T)
-- ---------------------------------------------------------------------------

CREATE TABLE core.idempotency_keys (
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
COMMENT ON TABLE core.idempotency_keys IS
  'Idempotency keys of core routes, scoped by (tenant, principal, key), with the request hash and result; no response body (D13, SRS §19).';
COMMENT ON COLUMN core.idempotency_keys.tenant_id IS 'class=internal';
COMMENT ON COLUMN core.idempotency_keys.principal_id IS 'class=internal';
COMMENT ON COLUMN core.idempotency_keys.key IS 'class=internal';
COMMENT ON COLUMN core.idempotency_keys.route IS 'class=internal';
COMMENT ON COLUMN core.idempotency_keys.request_hash IS 'class=internal';
COMMENT ON COLUMN core.idempotency_keys.status_code IS 'class=internal';
COMMENT ON COLUMN core.idempotency_keys.resource_type IS 'class=internal';
COMMENT ON COLUMN core.idempotency_keys.resource_id IS 'class=internal';
COMMENT ON COLUMN core.idempotency_keys.created_at IS 'class=internal';
COMMENT ON COLUMN core.idempotency_keys.expires_at IS 'class=internal';

-- The retention purge reads expired rows across tenants.
CREATE INDEX idempotency_keys_expiry_idx ON core.idempotency_keys (tenant_id, expires_at);

ALTER TABLE core.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.idempotency_keys FORCE ROW LEVEL SECURITY;

-- Every app_api policy also binds the principal, so one caller can never
-- read or block another caller's key (threat model OBX-5). Self scope rows
-- (students) use the HQ tenant, which is never in a student's scope
-- (data model 2.19.5).
CREATE POLICY idempotency_keys_select ON core.idempotency_keys FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_select_self ON core.idempotency_keys FOR SELECT TO app_api
  USING (tenant_id = app.hq_tenant_id() AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_insert ON core.idempotency_keys FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_insert_self ON core.idempotency_keys FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id() AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_hq_select ON core.idempotency_keys FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()) AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_hq_insert ON core.idempotency_keys FOR INSERT TO app_api_hq
  WITH CHECK ((SELECT app.scope_all()) AND principal_id = (SELECT app.person_id()));
-- The purge function's owner sees and deletes expired rows only.
CREATE POLICY idempotency_keys_purge_select ON core.idempotency_keys FOR SELECT
  TO fn_core_idempotency
  USING (expires_at < pg_catalog.now());
CREATE POLICY idempotency_keys_purge_delete ON core.idempotency_keys FOR DELETE
  TO fn_core_idempotency
  USING (expires_at < pg_catalog.now());

-- ---------------------------------------------------------------------------
-- status_history (kind T; append-only): business timelines (D8)
-- ---------------------------------------------------------------------------

CREATE TABLE core.status_history (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  from_status text,
  to_status text NOT NULL,
  effective_at timestamptz NOT NULL,
  reason_code text,
  reason text,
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
  CONSTRAINT status_history_reason_shape
    CHECK (char_length(reason) BETWEEN 1 AND 1000 AND reason !~ '[[:cntrl:]]'),
  CONSTRAINT status_history_actor_type_known
    CHECK (actor_type IN ('person', 'service', 'agent', 'system')),
  CONSTRAINT status_history_actor_id_present CHECK (actor_type = 'system' OR actor_id IS NOT NULL)
);
COMMENT ON TABLE core.status_history IS
  'Append-only business status timeline of core entities (D8); security events go to the audit log.';
COMMENT ON COLUMN core.status_history.tenant_id IS 'class=internal';
COMMENT ON COLUMN core.status_history.id IS 'class=internal';
COMMENT ON COLUMN core.status_history.entity_type IS 'class=internal';
COMMENT ON COLUMN core.status_history.entity_id IS 'class=internal';
COMMENT ON COLUMN core.status_history.from_status IS 'class=internal';
COMMENT ON COLUMN core.status_history.to_status IS 'class=internal';
COMMENT ON COLUMN core.status_history.effective_at IS 'class=internal';
COMMENT ON COLUMN core.status_history.reason_code IS 'class=internal';
COMMENT ON COLUMN core.status_history.reason IS 'class=confidential; free text written by staff';
COMMENT ON COLUMN core.status_history.actor_type IS 'class=internal';
COMMENT ON COLUMN core.status_history.actor_id IS 'class=internal';
COMMENT ON COLUMN core.status_history.correlation_id IS 'class=internal';
COMMENT ON COLUMN core.status_history.created_at IS 'class=internal';

CREATE INDEX status_history_entity_idx
  ON core.status_history (tenant_id, entity_type, entity_id, effective_at);

CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON core.status_history
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON core.status_history
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

ALTER TABLE core.status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.status_history FORCE ROW LEVEL SECURITY;

-- App roles read only: rows will be written by reviewed definer functions
-- (the first will be core.set_tenant_status(), in the Milestone 1
-- franchise-lifecycle task), which set the actor from the context, so no
-- caller can record a status change under another actor (review S6).
CREATE POLICY status_history_select ON core.status_history FOR SELECT TO app_api, app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY status_history_hq_select ON core.status_history FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA core TO app_worker, app_outbox_relay, fn_core_idempotency;

-- Column-level INSERT without id, writer_xid and created_at, so their
-- defaults always apply (D12 rule on insert-time columns, data model 2.19.6).
GRANT INSERT (tenant_id, actor_type, actor_id, event_type, schema_version, aggregate_type,
              aggregate_id, payload, correlation_id)
  ON core.outbox TO app_api, app_api_hq, app_worker;
GRANT SELECT ON core.outbox TO app_outbox_relay;
GRANT SELECT, INSERT, UPDATE ON core.outbox_relay_state TO app_outbox_relay;

-- Without created_at and expires_at: the retention period is not the caller's choice.
GRANT SELECT ON core.idempotency_keys TO app_api, app_api_hq;
GRANT INSERT (tenant_id, principal_id, key, route, request_hash, status_code, resource_type,
              resource_id)
  ON core.idempotency_keys TO app_api, app_api_hq;
GRANT SELECT, DELETE ON core.idempotency_keys TO fn_core_idempotency;

GRANT SELECT ON core.status_history TO app_api, app_api_hq, app_worker;

-- ---------------------------------------------------------------------------
-- Outbox partitions (D10): daily by UUIDv7 id with pg_partman, 14 days ahead
-- ---------------------------------------------------------------------------

-- No default partition: an id outside every partition makes the insert fail
-- loudly; the partitions-ahead check alerts long before (D10). Children get
-- no privileges (pg_partman inherit_privileges is false by default, D3).
SELECT partman.create_parent(
  p_parent_table := 'core.outbox',
  p_control := 'id',
  p_interval := '1 day',
  p_premake := 14,
  p_default_table := false,
  p_time_encoder := 'partman.uuid7_time_encoder',
  p_time_decoder := 'partman.uuid7_time_decoder'
);

-- Statement-level TRUNCATE triggers are not cloned to partitions, so every
-- child gets its own (D8). Run after every partition maintenance, as the
-- owner. Every name is qualified; the function sets no search_path, so this
-- file changes none (the migration-safety rule on unqualified statements).
CREATE FUNCTION core.add_outbox_truncate_guards() RETURNS integer
  LANGUAGE plpgsql
AS $fn$
DECLARE
  child regclass;
  added integer := 0;
BEGIN
  FOR child IN
    SELECT i.inhrelid::regclass
      FROM pg_catalog.pg_inherits i
     WHERE i.inhparent = 'core.outbox'::regclass
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
                        WHERE t.tgrelid = i.inhrelid AND t.tgname = 'append_only_truncate')
     ORDER BY 1
  LOOP
    EXECUTE pg_catalog.format(
      'CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON %s '
      'FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change()', child);
    added := added + 1;
  END LOOP;
  RETURN added;
END
$fn$;
COMMENT ON FUNCTION core.add_outbox_truncate_guards() IS
  'Adds the append-only TRUNCATE guard to every core.outbox partition that lacks it (D8).';
REVOKE ALL ON FUNCTION core.add_outbox_truncate_guards() FROM PUBLIC;

SELECT core.add_outbox_truncate_guards();
