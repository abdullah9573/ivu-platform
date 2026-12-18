-- The append-only security audit log (database design D12, D8, D10; data
-- model 2.17, 2.19.5, 2.19.6; Milestone 0 task 9; threat model AUD-1 to AUD-6).
--
-- Two-stage seal. Stage 1: a business transaction inserts one row into
-- audit.events (the only cross-schema write the D9 guard allows). No hash, no
-- sequence and no shared row, so concurrent writers never wait on each other.
-- Stage 2: the sealer (app_audit_sealer, one per cluster,
-- apps/api/src/platform/audit/sealer.ts) reads committed events below the
-- xid8 horizon, gives each a gap-free sequence number per stream (one stream
-- per tenant in this cluster) in audit.chain_entries, and writes signed,
-- chained audit.seals. The verifier recomputes everything.
--
-- Tenant scope in the policies comes only from the D3 context functions of
-- task 8 (`app.tenant_ids()`, `app.person_id()`, `app.scope_all()`,
-- `app.hq_tenant_id()`), in the 02 D3 cast form; they fail closed when a
-- setting is unset. Students insert their own events on the HQ stream through
-- the self-scope policy (data model 2.19.5). This migration runs after task 8's
-- migrations, which create those functions (decision log 2026-12-18).

-- migration-safety: allow AUDIT_SCHEMA -- reason: this is the audit schema's own creation migration (tables, triggers, policies, grants and partitions)
CREATE SCHEMA audit;
COMMENT ON SCHEMA audit IS 'Security audit log, one per database cluster (database design D12).';

-- ---------------------------------------------------------------------------
-- Shared trigger functions
-- ---------------------------------------------------------------------------

-- D8: append-only tables refuse UPDATE, DELETE and TRUNCATE for everyone,
-- the table owner and migrations included.
CREATE FUNCTION audit.refuse_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  RAISE EXCEPTION 'audit table %.% is append-only: % is not allowed',
    TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
REVOKE ALL ON FUNCTION audit.refuse_change() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- detail_schemas (kind G): the allowlist for plain `details`
-- ---------------------------------------------------------------------------

CREATE TABLE audit.detail_schemas (
  action text NOT NULL,
  schema_version bigint NOT NULL,
  allowed_keys text[] NOT NULL,
  json_schema jsonb NOT NULL,
  approved_by uuid NOT NULL,
  approved_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (action, schema_version),
  CONSTRAINT detail_schemas_action_format
    CHECK (action ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,5}$'),
  CONSTRAINT detail_schemas_version_positive CHECK (schema_version >= 1),
  CONSTRAINT detail_schemas_keys_present
    CHECK (pg_catalog.cardinality(allowed_keys) BETWEEN 1 AND 50),
  CONSTRAINT detail_schemas_keys_format CHECK (
    pg_catalog.array_to_string(allowed_keys, ',') ~ '^[a-z][a-z0-9_]{0,62}(,[a-z][a-z0-9_]{0,62})*$'),
  CONSTRAINT detail_schemas_schema_is_object
    CHECK (pg_catalog.jsonb_typeof(json_schema) = 'object')
);
COMMENT ON TABLE audit.detail_schemas IS
  'Registered (action, schema_version) pairs whose details may be stored as plain canonical JSON. Every key holds an ID, a code or a public/internal value. Added only by reviewed migrations; never changed (D12).';
COMMENT ON COLUMN audit.detail_schemas.action IS 'class=internal';
COMMENT ON COLUMN audit.detail_schemas.schema_version IS 'class=internal';
COMMENT ON COLUMN audit.detail_schemas.allowed_keys IS 'class=internal';
COMMENT ON COLUMN audit.detail_schemas.json_schema IS 'class=internal';
COMMENT ON COLUMN audit.detail_schemas.approved_by IS 'class=internal';
COMMENT ON COLUMN audit.detail_schemas.approved_at IS 'class=internal';
COMMENT ON COLUMN audit.detail_schemas.created_at IS 'class=internal';

CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON audit.detail_schemas
  FOR EACH ROW EXECUTE FUNCTION audit.refuse_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON audit.detail_schemas
  FOR EACH STATEMENT EXECUTE FUNCTION audit.refuse_change();

-- ---------------------------------------------------------------------------
-- events (kind T, stream = tenant; partitioned by id, monthly; append-only)
-- ---------------------------------------------------------------------------

-- Text columns hold codes only: the patterns make free text such as names,
-- email addresses or addresses impossible to store (no raw personal data).
-- Encrypted columns must hold a key-store envelope (threat model AUD-5):
-- the 4-byte header 'IVE' + version 0x01, a 12-byte nonce, then at least
-- 16 bytes of ciphertext and tag (platform/audit/encryption/envelope.ts).
-- Plaintext with a made-up key id therefore cannot be stored. Key ids carry
-- the key store's fixed prefixes: `dek:` (a person's data key) and `ctx:`
-- (the monthly security-context key).
CREATE TABLE audit.events (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  writer_xid xid8 NOT NULL DEFAULT pg_catalog.pg_current_xact_id(),
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  schema_version bigint NOT NULL DEFAULT 1,
  category text NOT NULL,
  action text NOT NULL,
  outcome text NOT NULL,
  reason_code text,
  severity text NOT NULL DEFAULT 'info',
  actor_type text NOT NULL,
  actor_id uuid,
  actor_session_id text,
  auth_method text,
  mfa_level text,
  role_grant_id uuid,
  on_behalf_of_actor_id uuid,
  agent_config_version_id uuid,
  agent_run_id uuid,
  target_type text,
  target_id uuid,
  target_tenant_id uuid,
  acting_scope_tenant_id uuid,
  request_id uuid,
  correlation_id uuid,
  route text,
  context_key_id text,
  src_ip_enc bytea,
  user_agent_enc bytea,
  subject_person_id uuid,
  details_dek_id text,
  details bytea,
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT events_schema_version_positive CHECK (schema_version >= 1),
  CONSTRAINT events_occurred_at_range CHECK (
    pg_catalog.isfinite(occurred_at)
    AND occurred_at BETWEEN '2000-01-01T00:00:00Z' AND '2200-01-01T00:00:00Z'),
  CONSTRAINT events_recorded_at_range CHECK (
    pg_catalog.isfinite(recorded_at)
    AND recorded_at BETWEEN '2000-01-01T00:00:00Z' AND '2200-01-01T00:00:00Z'),
  CONSTRAINT events_category_known CHECK (category IN (
    'authentication', 'authorization', 'account_change', 'api_activity', 'data_access',
    'admin', 'ai_decision', 'finance', 'academic')),
  CONSTRAINT events_action_format CHECK (action ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,5}$'),
  CONSTRAINT events_outcome_known CHECK (outcome IN ('success', 'failure', 'denied')),
  CONSTRAINT events_reason_code_format CHECK (reason_code ~ '^[a-z0-9][a-z0-9_.:-]{0,63}$'),
  CONSTRAINT events_severity_known
    CHECK (severity IN ('info', 'low', 'medium', 'high', 'critical')),
  CONSTRAINT events_actor_type_known
    CHECK (actor_type IN ('person', 'service', 'agent', 'system')),
  CONSTRAINT events_actor_id_present CHECK (actor_type = 'system' OR actor_id IS NOT NULL),
  CONSTRAINT events_session_format CHECK (actor_session_id ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  CONSTRAINT events_auth_method_format CHECK (auth_method ~ '^[a-z0-9][a-z0-9_.:-]{0,63}$'),
  CONSTRAINT events_mfa_level_format CHECK (mfa_level ~ '^[a-z0-9][a-z0-9_.:-]{0,63}$'),
  CONSTRAINT events_target_type_format CHECK (target_type ~ '^[a-z][a-z0-9_.]{0,63}$'),
  CONSTRAINT events_route_format CHECK (route ~ '^/[A-Za-z0-9_/:{}.-]{0,199}$'),
  CONSTRAINT events_context_key_format CHECK (context_key_id ~ '^ctx:[A-Za-z0-9_.:-]{1,120}$'),
  CONSTRAINT events_context_key_present CHECK (
    (src_ip_enc IS NULL AND user_agent_enc IS NULL) OR context_key_id IS NOT NULL),
  CONSTRAINT events_dek_format CHECK (details_dek_id ~ '^dek:[A-Za-z0-9_.:-]{1,120}$'),
  CONSTRAINT events_dek_needs_details CHECK (details_dek_id IS NULL OR details IS NOT NULL),
  CONSTRAINT events_details_envelope CHECK (
    details_dek_id IS NULL
    OR (pg_catalog.substr(details, 1, 4) = '\x49564501'::bytea
        AND pg_catalog.length(details) >= 32)),
  CONSTRAINT events_src_ip_envelope CHECK (
    pg_catalog.substr(src_ip_enc, 1, 4) = '\x49564501'::bytea
    AND pg_catalog.length(src_ip_enc) >= 32),
  CONSTRAINT events_user_agent_envelope CHECK (
    pg_catalog.substr(user_agent_enc, 1, 4) = '\x49564501'::bytea
    AND pg_catalog.length(user_agent_enc) >= 32),
  CONSTRAINT events_details_size CHECK (pg_catalog.length(details) <= 16384),
  CONSTRAINT events_context_size CHECK (
    pg_catalog.length(src_ip_enc) <= 1024 AND pg_catalog.length(user_agent_enc) <= 4096)
) PARTITION BY RANGE (id);
COMMENT ON TABLE audit.events IS
  'Stage 1 of the audit seal: insert-only security events, written in the business transaction without hashes (D12).';
COMMENT ON COLUMN audit.events.tenant_id IS 'class=internal';
COMMENT ON COLUMN audit.events.id IS 'class=internal';
COMMENT ON COLUMN audit.events.writer_xid IS 'class=internal';
COMMENT ON COLUMN audit.events.occurred_at IS 'class=internal';
COMMENT ON COLUMN audit.events.recorded_at IS 'class=internal';
COMMENT ON COLUMN audit.events.schema_version IS 'class=internal';
COMMENT ON COLUMN audit.events.category IS 'class=internal';
COMMENT ON COLUMN audit.events.action IS 'class=internal';
COMMENT ON COLUMN audit.events.outcome IS 'class=internal';
COMMENT ON COLUMN audit.events.reason_code IS 'class=internal';
COMMENT ON COLUMN audit.events.severity IS 'class=internal';
COMMENT ON COLUMN audit.events.actor_type IS 'class=internal';
COMMENT ON COLUMN audit.events.actor_id IS 'class=internal';
COMMENT ON COLUMN audit.events.actor_session_id IS 'class=internal';
COMMENT ON COLUMN audit.events.auth_method IS 'class=internal';
COMMENT ON COLUMN audit.events.mfa_level IS 'class=internal';
COMMENT ON COLUMN audit.events.role_grant_id IS 'class=internal';
COMMENT ON COLUMN audit.events.on_behalf_of_actor_id IS 'class=internal';
COMMENT ON COLUMN audit.events.agent_config_version_id IS 'class=internal';
COMMENT ON COLUMN audit.events.agent_run_id IS 'class=internal';
COMMENT ON COLUMN audit.events.target_type IS 'class=internal';
COMMENT ON COLUMN audit.events.target_id IS 'class=internal';
COMMENT ON COLUMN audit.events.target_tenant_id IS 'class=internal';
COMMENT ON COLUMN audit.events.acting_scope_tenant_id IS 'class=internal';
COMMENT ON COLUMN audit.events.request_id IS 'class=internal';
COMMENT ON COLUMN audit.events.correlation_id IS 'class=internal';
COMMENT ON COLUMN audit.events.route IS 'class=internal';
COMMENT ON COLUMN audit.events.context_key_id IS 'class=internal';
COMMENT ON COLUMN audit.events.src_ip_enc IS 'class=pii; ciphertext under the monthly security-context key';
COMMENT ON COLUMN audit.events.user_agent_enc IS 'class=pii; ciphertext under the monthly security-context key';
COMMENT ON COLUMN audit.events.subject_person_id IS 'class=internal';
COMMENT ON COLUMN audit.events.details_dek_id IS 'class=internal';
COMMENT ON COLUMN audit.events.details IS 'class=pii; canonical JSON of a registered schema, or ciphertext under the subject person key';

-- The sealer reads new events per stream in commit-safe order. tenant_id
-- leads (D3); PostgreSQL 18 skip scan serves the cross-stream horizon range.
CREATE INDEX events_stream_xid_idx ON audit.events (tenant_id, writer_xid, id);

-- Insert-time guard (data model 2.19.6, threat model AUD-2, AUD-5). App
-- roles cannot name id, writer_xid or recorded_at at all (column grants);
-- this backstop holds for any role with wider rights. It checks and never
-- overwrites, because a BEFORE row trigger may not move a row to another
-- partition. For plain details it enforces the registered schema itself:
-- the (action, schema_version) pair is registered, every key is allowed and
-- its value matches the property rule (uuid, code, integer, boolean, enum),
-- required keys are present, and the stored bytes are exactly the RFC 8785
-- canonical form rebuilt from the parsed value (so a duplicate key cannot
-- hide free text that jsonb would drop). Messages are fixed codes: they
-- never echo a key or a value.
CREATE FUNCTION audit.events_insert_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  allowed text[];
  spec jsonb;
  rule jsonb;
  doc jsonb;
  entry record;
  kind text;
  value text;
  canonical text := '';
  required text;
BEGIN
  IF NEW.writer_xid IS DISTINCT FROM pg_catalog.pg_current_xact_id() THEN
    RAISE EXCEPTION 'audit.writer_xid_forged: writer_xid must be the current transaction'
      USING ERRCODE = 'check_violation';
  END IF;
  IF pg_catalog.uuid_extract_version(NEW.id) IS DISTINCT FROM 7 THEN
    RAISE EXCEPTION 'audit.event_id_not_uuidv7: event id must be a UUIDv7'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (pg_catalog.abs(EXTRACT(EPOCH FROM
        pg_catalog.uuid_extract_timestamp(NEW.id) - pg_catalog.clock_timestamp())) > 5)
     IS NOT FALSE THEN
    RAISE EXCEPTION 'audit.event_id_time: event id time is out of range'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.recorded_at IS DISTINCT FROM pg_catalog.now() THEN
    RAISE EXCEPTION 'audit.recorded_at_forged: recorded_at must be the transaction time'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT pg_catalog.isfinite(NEW.occurred_at)
     OR NEW.occurred_at NOT BETWEEN '2000-01-01T00:00:00Z' AND '2200-01-01T00:00:00Z' THEN
    RAISE EXCEPTION 'audit.occurred_at_range: occurred_at is out of range'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.details IS NOT NULL AND NEW.details_dek_id IS NULL THEN
    SELECT d.allowed_keys, d.json_schema INTO allowed, spec
      FROM audit.detail_schemas d
     WHERE d.action = NEW.action AND d.schema_version = NEW.schema_version;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'audit.details_unregistered: plain details need a registered schema'
        USING ERRCODE = 'check_violation';
    END IF;
    BEGIN
      doc := pg_catalog.convert_from(NEW.details, 'UTF8')::jsonb;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'audit.details_not_json: plain details must be UTF-8 JSON'
        USING ERRCODE = 'check_violation';
    END;
    IF pg_catalog.jsonb_typeof(doc) <> 'object' THEN
      RAISE EXCEPTION 'audit.details_not_object: plain details must be a JSON object'
        USING ERRCODE = 'check_violation';
    END IF;
    FOR entry IN
      SELECT e.key, e.value FROM pg_catalog.jsonb_each(doc) AS e ORDER BY e.key COLLATE "C"
    LOOP
      rule := spec -> 'properties' -> entry.key;
      IF NOT (entry.key = ANY (allowed)) OR rule IS NULL THEN
        RAISE EXCEPTION 'audit.details_key_not_registered: a details key is not registered'
          USING ERRCODE = 'check_violation';
      END IF;
      kind := pg_catalog.jsonb_typeof(entry.value);
      value := entry.value #>> '{}';
      IF kind = 'null' THEN
        NULL;
      ELSIF rule ? 'enum' THEN
        IF kind <> 'string' OR NOT ((rule -> 'enum') @> pg_catalog.jsonb_build_array(entry.value)) THEN
          RAISE EXCEPTION 'audit.details_value_invalid: a details value breaks its rule'
            USING ERRCODE = 'check_violation';
        END IF;
      ELSIF rule ->> 'type' = 'string' AND rule ->> 'format' = 'uuid' THEN
        IF kind <> 'string'
           OR value !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
          RAISE EXCEPTION 'audit.details_value_invalid: a details value breaks its rule'
            USING ERRCODE = 'check_violation';
        END IF;
      ELSIF rule ->> 'type' = 'string' AND rule ->> 'format' = 'code' THEN
        IF kind <> 'string' OR value !~ '^[A-Za-z0-9_.:+/-]{0,128}$' THEN
          RAISE EXCEPTION 'audit.details_value_invalid: a details value breaks its rule'
            USING ERRCODE = 'check_violation';
        END IF;
      ELSIF rule ->> 'type' = 'integer' THEN
        IF kind <> 'number' OR value !~ '^-?(0|[1-9][0-9]{0,15})$'
           OR pg_catalog.abs(value::numeric) > 9007199254740991 THEN
          RAISE EXCEPTION 'audit.details_value_invalid: a details value breaks its rule'
            USING ERRCODE = 'check_violation';
        END IF;
      ELSIF rule ->> 'type' = 'boolean' THEN
        IF kind <> 'boolean' THEN
          RAISE EXCEPTION 'audit.details_value_invalid: a details value breaks its rule'
            USING ERRCODE = 'check_violation';
        END IF;
      ELSE
        RAISE EXCEPTION 'audit.details_schema_unsupported: the registered rule is not supported'
          USING ERRCODE = 'check_violation';
      END IF;
      canonical := canonical || CASE WHEN canonical = '' THEN '' ELSE ',' END
        || pg_catalog.to_json(entry.key)::text || ':' || (entry.value)::text;
    END LOOP;
    FOR required IN
      SELECT r FROM pg_catalog.jsonb_array_elements_text(
        COALESCE(spec -> 'required', '[]'::jsonb)) AS r
    LOOP
      IF NOT doc ? required THEN
        RAISE EXCEPTION 'audit.details_required_missing: a required details key is missing'
          USING ERRCODE = 'check_violation';
      END IF;
    END LOOP;
    IF '{' || canonical || '}' IS DISTINCT FROM pg_catalog.convert_from(NEW.details, 'UTF8') THEN
      RAISE EXCEPTION 'audit.details_not_canonical: plain details must be RFC 8785 canonical JSON'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION audit.events_insert_guard() FROM PUBLIC;

CREATE TRIGGER events_insert_guard BEFORE INSERT ON audit.events
  FOR EACH ROW EXECUTE FUNCTION audit.events_insert_guard();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON audit.events
  FOR EACH ROW EXECUTE FUNCTION audit.refuse_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON audit.events
  FOR EACH STATEMENT EXECUTE FUNCTION audit.refuse_change();

-- ---------------------------------------------------------------------------
-- chain_entries (kind T; partitioned by event_id on the same monthly bounds)
-- ---------------------------------------------------------------------------

CREATE TABLE audit.chain_entries (
  tenant_id uuid NOT NULL,
  event_id uuid NOT NULL,
  seq bigint NOT NULL,
  event_hash bytea NOT NULL,
  seal_no bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, event_id),
  CONSTRAINT chain_entries_seq_positive CHECK (seq >= 1),
  CONSTRAINT chain_entries_seal_positive CHECK (seal_no >= 1),
  CONSTRAINT chain_entries_hash_size CHECK (pg_catalog.length(event_hash) = 32)
) PARTITION BY RANGE (event_id);
COMMENT ON TABLE audit.chain_entries IS
  'Stage 2: the gap-free sequence number and hash of every sealed event, per stream (D12).';
COMMENT ON COLUMN audit.chain_entries.tenant_id IS 'class=internal';
COMMENT ON COLUMN audit.chain_entries.event_id IS 'class=internal';
COMMENT ON COLUMN audit.chain_entries.seq IS 'class=internal';
COMMENT ON COLUMN audit.chain_entries.event_hash IS 'class=internal';
COMMENT ON COLUMN audit.chain_entries.seal_no IS 'class=internal';
COMMENT ON COLUMN audit.chain_entries.created_at IS 'class=internal';

CREATE INDEX chain_entries_stream_seq_idx ON audit.chain_entries (tenant_id, seq);

CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON audit.chain_entries
  FOR EACH ROW EXECUTE FUNCTION audit.refuse_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON audit.chain_entries
  FOR EACH STATEMENT EXECUTE FUNCTION audit.refuse_change();

-- ---------------------------------------------------------------------------
-- seals (kind T; append-only): signed, chained per stream
-- ---------------------------------------------------------------------------

CREATE TABLE audit.seals (
  tenant_id uuid NOT NULL,
  seal_no bigint NOT NULL,
  cluster_code text NOT NULL,
  format_version bigint NOT NULL,
  first_seq bigint NOT NULL,
  last_seq bigint NOT NULL,
  event_count bigint NOT NULL,
  xid_from xid8 NOT NULL,
  xid_to xid8 NOT NULL,
  merkle_root bytea NOT NULL,
  prev_seal_hash bytea NOT NULL,
  seal_hash bytea NOT NULL,
  signature bytea NOT NULL,
  kms_key_id text NOT NULL,
  signature_algorithm text NOT NULL,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  sealed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, seal_no),
  CONSTRAINT seals_seal_no_positive CHECK (seal_no >= 1),
  CONSTRAINT seals_cluster_format CHECK (cluster_code ~ '^[a-z0-9][a-z0-9-]{0,31}$'),
  CONSTRAINT seals_format_known CHECK (format_version = 1),
  CONSTRAINT seals_count_matches
    CHECK (event_count >= 0 AND first_seq >= 1 AND last_seq = first_seq + event_count - 1),
  CONSTRAINT seals_xid_order CHECK (xid_to >= xid_from),
  CONSTRAINT seals_period_order CHECK (period_end >= period_start),
  CONSTRAINT seals_hash_sizes CHECK (
    pg_catalog.length(merkle_root) = 32 AND pg_catalog.length(prev_seal_hash) = 32
    AND pg_catalog.length(seal_hash) = 32),
  CONSTRAINT seals_key_format CHECK (kms_key_id ~ '^[A-Za-z0-9_.:/-]{1,255}$'),
  CONSTRAINT seals_algorithm_format CHECK (signature_algorithm ~ '^[A-Za-z0-9_-]{1,32}$')
);
COMMENT ON TABLE audit.seals IS
  'Signed seals over each batch of a stream: Merkle root, sequence range and the previous seal hash, including empty-period seals (D12).';
COMMENT ON COLUMN audit.seals.tenant_id IS 'class=internal';
COMMENT ON COLUMN audit.seals.seal_no IS 'class=internal';
COMMENT ON COLUMN audit.seals.cluster_code IS 'class=internal';
COMMENT ON COLUMN audit.seals.format_version IS 'class=internal';
COMMENT ON COLUMN audit.seals.first_seq IS 'class=internal';
COMMENT ON COLUMN audit.seals.last_seq IS 'class=internal';
COMMENT ON COLUMN audit.seals.event_count IS 'class=internal';
COMMENT ON COLUMN audit.seals.xid_from IS 'class=internal';
COMMENT ON COLUMN audit.seals.xid_to IS 'class=internal';
COMMENT ON COLUMN audit.seals.merkle_root IS 'class=internal';
COMMENT ON COLUMN audit.seals.prev_seal_hash IS 'class=internal';
COMMENT ON COLUMN audit.seals.seal_hash IS 'class=internal';
COMMENT ON COLUMN audit.seals.signature IS 'class=internal';
COMMENT ON COLUMN audit.seals.kms_key_id IS 'class=internal';
COMMENT ON COLUMN audit.seals.signature_algorithm IS 'class=internal';
COMMENT ON COLUMN audit.seals.period_start IS 'class=internal';
COMMENT ON COLUMN audit.seals.period_end IS 'class=internal';
COMMENT ON COLUMN audit.seals.sealed_at IS 'class=internal';
COMMENT ON COLUMN audit.seals.created_at IS 'class=internal';

CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON audit.seals
  FOR EACH ROW EXECUTE FUNCTION audit.refuse_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON audit.seals
  FOR EACH STATEMENT EXECUTE FUNCTION audit.refuse_change();

-- ---------------------------------------------------------------------------
-- sealer_state (kind T): the head of each stream, updated only by the sealer
-- ---------------------------------------------------------------------------

CREATE TABLE audit.sealer_state (
  tenant_id uuid NOT NULL,
  last_xid xid8 NOT NULL,
  last_seq bigint NOT NULL,
  last_seal_no bigint NOT NULL,
  last_seal_hash bytea NOT NULL,
  last_period_end timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id),
  CONSTRAINT sealer_state_counts CHECK (last_seq >= 0 AND last_seal_no >= 1),
  CONSTRAINT sealer_state_hash_size CHECK (pg_catalog.length(last_seal_hash) = 32)
);
COMMENT ON TABLE audit.sealer_state IS
  'Head of each stream (last horizon, sequence and seal). Written only by the sealer of this cluster (D12).';
COMMENT ON COLUMN audit.sealer_state.tenant_id IS 'class=internal';
COMMENT ON COLUMN audit.sealer_state.last_xid IS 'class=internal';
COMMENT ON COLUMN audit.sealer_state.last_seq IS 'class=internal';
COMMENT ON COLUMN audit.sealer_state.last_seal_no IS 'class=internal';
COMMENT ON COLUMN audit.sealer_state.last_seal_hash IS 'class=internal';
COMMENT ON COLUMN audit.sealer_state.last_period_end IS 'class=internal';
COMMENT ON COLUMN audit.sealer_state.updated_at IS 'class=internal';

-- ---------------------------------------------------------------------------
-- verifications (kind G; append-only; RLS): results of every verifier run.
-- Details hold finding codes and counts only, never another tenant's ids;
-- only HQ audit staff (scope_all) read them. Per-tenant results come later
-- through the audit read API (decision log 2026-12-18).
-- ---------------------------------------------------------------------------

CREATE TABLE audit.verifications (
  id uuid NOT NULL DEFAULT app.uuidv7(),
  cluster_code text NOT NULL,
  scope text NOT NULL,
  started_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL,
  result text NOT NULL,
  streams_checked bigint NOT NULL,
  events_checked bigint NOT NULL,
  failure_count bigint NOT NULL,
  first_failure text,
  details jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (id),
  CONSTRAINT verifications_cluster_format CHECK (cluster_code ~ '^[a-z0-9][a-z0-9-]{0,31}$'),
  CONSTRAINT verifications_scope_known CHECK (scope IN ('full', 'unsealed')),
  CONSTRAINT verifications_result_known CHECK (result IN ('pass', 'fail')),
  CONSTRAINT verifications_result_matches CHECK ((result = 'pass') = (failure_count = 0)),
  CONSTRAINT verifications_first_failure_format
    CHECK (first_failure ~ '^[a-z][a-z0-9-]{0,63}$'),
  CONSTRAINT verifications_details_is_array CHECK (pg_catalog.jsonb_typeof(details) = 'array')
);
COMMENT ON TABLE audit.verifications IS
  'Verifier results (SEC-07 alert source). Findings hold codes and IDs only (D12).';
COMMENT ON COLUMN audit.verifications.id IS 'class=internal';
COMMENT ON COLUMN audit.verifications.cluster_code IS 'class=internal';
COMMENT ON COLUMN audit.verifications.scope IS 'class=internal';
COMMENT ON COLUMN audit.verifications.started_at IS 'class=internal';
COMMENT ON COLUMN audit.verifications.finished_at IS 'class=internal';
COMMENT ON COLUMN audit.verifications.result IS 'class=internal';
COMMENT ON COLUMN audit.verifications.streams_checked IS 'class=internal';
COMMENT ON COLUMN audit.verifications.events_checked IS 'class=internal';
COMMENT ON COLUMN audit.verifications.failure_count IS 'class=internal';
COMMENT ON COLUMN audit.verifications.first_failure IS 'class=internal';
COMMENT ON COLUMN audit.verifications.details IS 'class=internal';
COMMENT ON COLUMN audit.verifications.created_at IS 'class=internal';

CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON audit.verifications
  FOR EACH ROW EXECUTE FUNCTION audit.refuse_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON audit.verifications
  FOR EACH STATEMENT EXECUTE FUNCTION audit.refuse_change();

-- ---------------------------------------------------------------------------
-- Row-level security (D3): per-command policies, each naming its role
-- ---------------------------------------------------------------------------

ALTER TABLE audit.events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit.events FORCE ROW LEVEL SECURITY;
ALTER TABLE audit.chain_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit.chain_entries FORCE ROW LEVEL SECURITY;
ALTER TABLE audit.seals ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit.seals FORCE ROW LEVEL SECURITY;
ALTER TABLE audit.sealer_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit.sealer_state FORCE ROW LEVEL SECURITY;
ALTER TABLE audit.verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit.verifications FORCE ROW LEVEL SECURITY;
-- detail_schemas is global (kind G) but forced too, like every audit table;
-- every role that may read it reads every row.
ALTER TABLE audit.detail_schemas ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit.detail_schemas FORCE ROW LEVEL SECURITY;
CREATE POLICY detail_schemas_select ON audit.detail_schemas FOR SELECT
  TO app_api, app_api_hq, app_worker, app_audit_sealer, app_audit_reader
  USING (true);
-- New schemas arrive only through reviewed migrations, run by the owner;
-- FORCE binds the owner too, so it needs these two policies.
CREATE POLICY detail_schemas_select_owner ON audit.detail_schemas FOR SELECT TO app_migrator
  USING (true);
CREATE POLICY detail_schemas_insert_owner ON audit.detail_schemas FOR INSERT TO app_migrator
  WITH CHECK (true);

-- Writers: staff and jobs insert into the streams of their tenant scope;
-- the HQ pool (scope_all) inserts into any stream. Insert only: no SELECT,
-- UPDATE or DELETE policy exists for these roles.
CREATE POLICY events_insert_scoped ON audit.events FOR INSERT TO app_api, app_worker
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
-- Students write their own events on the HQ stream, as themselves (data
-- model 2.19.5): HQ is never in a student's tenant scope, so this is the
-- only way a self-scope request can audit itself.
CREATE POLICY events_insert_self ON audit.events FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND actor_type = 'person' AND actor_id = (SELECT app.person_id()));
CREATE POLICY events_insert_hq ON audit.events FOR INSERT TO app_api_hq
  WITH CHECK ((SELECT app.scope_all()));

-- The sealer is a cross-tenant job with named policies (D3, D17).
CREATE POLICY events_select_sealer ON audit.events FOR SELECT TO app_audit_sealer
  USING (true);
CREATE POLICY chain_entries_select_sealer ON audit.chain_entries FOR SELECT TO app_audit_sealer
  USING (true);
CREATE POLICY chain_entries_insert_sealer ON audit.chain_entries FOR INSERT TO app_audit_sealer
  WITH CHECK (true);
CREATE POLICY seals_select_sealer ON audit.seals FOR SELECT TO app_audit_sealer
  USING (true);
CREATE POLICY seals_insert_sealer ON audit.seals FOR INSERT TO app_audit_sealer
  WITH CHECK (true);
CREATE POLICY sealer_state_select_sealer ON audit.sealer_state FOR SELECT TO app_audit_sealer
  USING (true);
CREATE POLICY sealer_state_insert_sealer ON audit.sealer_state FOR INSERT TO app_audit_sealer
  WITH CHECK (true);
CREATE POLICY sealer_state_update_sealer ON audit.sealer_state FOR UPDATE TO app_audit_sealer
  USING (true) WITH CHECK (true);

CREATE POLICY verifications_select_sealer ON audit.verifications FOR SELECT TO app_audit_sealer
  USING (true);
CREATE POLICY verifications_insert_sealer ON audit.verifications FOR INSERT TO app_audit_sealer
  WITH CHECK (true);
-- Verifier results span every stream: all-tenant scope only. app.scope_all()
-- is true only in an app_api_hq session (task 8), so app_audit_reader reads
-- no verification results until the audit read API defines how HQ audit
-- staff get all-tenant scope (fail closed; decision log 2026-12-18).
CREATE POLICY verifications_select_reader ON audit.verifications FOR SELECT TO app_audit_reader
  USING ((SELECT app.scope_all()));

-- The audit read API (security_auditor) reads under the D3 scope rules.
CREATE POLICY events_select_reader ON audit.events FOR SELECT TO app_audit_reader
  USING (
    tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
    OR (SELECT app.scope_all()));
CREATE POLICY chain_entries_select_reader ON audit.chain_entries FOR SELECT TO app_audit_reader
  USING (
    tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
    OR (SELECT app.scope_all()));
CREATE POLICY seals_select_reader ON audit.seals FOR SELECT TO app_audit_reader
  USING (
    tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
    OR (SELECT app.scope_all()));

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

-- migration-safety: allow GRANT -- reason: audit writers get column-level INSERT without id, writer_xid and recorded_at (D12); the sealer and reader get only what D17 lists
GRANT USAGE ON SCHEMA audit TO
  app_api, app_api_hq, app_worker, app_audit_sealer, app_audit_reader;

GRANT INSERT (tenant_id, occurred_at, schema_version, category, action, outcome, reason_code,
              severity, actor_type, actor_id, actor_session_id, auth_method, mfa_level,
              role_grant_id, on_behalf_of_actor_id, agent_config_version_id, agent_run_id,
              target_type, target_id, target_tenant_id, acting_scope_tenant_id, request_id,
              correlation_id, route, context_key_id, src_ip_enc, user_agent_enc,
              subject_person_id, details_dek_id, details)
  ON audit.events TO app_api, app_api_hq, app_worker;
GRANT SELECT ON audit.events TO app_audit_sealer, app_audit_reader;

-- The insert guard reads the registered detail schemas as the inserting role.
GRANT SELECT ON audit.detail_schemas TO
  app_api, app_api_hq, app_worker, app_audit_sealer, app_audit_reader;

GRANT SELECT, INSERT ON audit.chain_entries, audit.seals TO app_audit_sealer;
GRANT SELECT ON audit.chain_entries, audit.seals TO app_audit_reader;
GRANT SELECT, INSERT, UPDATE ON audit.sealer_state TO app_audit_sealer;
GRANT SELECT, INSERT ON audit.verifications TO app_audit_sealer;
GRANT SELECT ON audit.verifications TO app_audit_reader;

-- ---------------------------------------------------------------------------
-- Partitions (D10): monthly by UUIDv7 id with pg_partman, 4 months ahead
-- ---------------------------------------------------------------------------

-- No default partition: an id outside every partition makes the insert fail
-- loudly instead of hiding rows in a default partition that later blocks the
-- real one; the partitions-ahead check alerts long before (D10). Children get
-- no privileges (pg_partman inherit_privileges is false by default, D3).
SELECT partman.create_parent(
  p_parent_table := 'audit.events',
  p_control := 'id',
  p_interval := '1 month',
  p_premake := 4,
  p_default_table := false,
  p_time_encoder := 'partman.uuid7_time_encoder',
  p_time_decoder := 'partman.uuid7_time_decoder'
);
SELECT partman.create_parent(
  p_parent_table := 'audit.chain_entries',
  p_control := 'event_id',
  p_interval := '1 month',
  p_premake := 4,
  p_default_table := false,
  p_time_encoder := 'partman.uuid7_time_encoder',
  p_time_decoder := 'partman.uuid7_time_decoder'
);

-- Row triggers on a partitioned table are cloned to every partition, present
-- and future; statement-level TRUNCATE triggers are not. This adds the
-- append-only TRUNCATE guard to every child partition that lacks it, so a
-- TRUNCATE of one partition is refused too. Run after every partition
-- maintenance (audit.maintain_partitions). Not executable by app roles.
CREATE FUNCTION audit.add_truncate_guards() RETURNS integer
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  child regclass;
  added integer := 0;
BEGIN
  FOR child IN
    SELECT i.inhrelid::regclass
      FROM pg_catalog.pg_inherits i
     WHERE i.inhparent IN ('audit.events'::regclass, 'audit.chain_entries'::regclass)
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
                        WHERE t.tgrelid = i.inhrelid AND t.tgname = 'append_only_truncate')
     ORDER BY 1
  LOOP
    EXECUTE pg_catalog.format(
      'CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON %s '
      'FOR EACH STATEMENT EXECUTE FUNCTION audit.refuse_change()', child);
    added := added + 1;
  END LOOP;
  RETURN added;
END
$$;
REVOKE ALL ON FUNCTION audit.add_truncate_guards() FROM PUBLIC;

-- Keeps the partitions ahead and guards new ones. Run as the table owner by
-- the scheduled maintenance; which runner and role is decided in task 10 or
-- Milestone 1 (decision log 2026-12-18, "partition maintenance runner").
CREATE FUNCTION audit.maintain_partitions() RETURNS integer
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  PERFORM partman.run_maintenance(p_parent_table := 'audit.events');
  PERFORM partman.run_maintenance(p_parent_table := 'audit.chain_entries');
  RETURN audit.add_truncate_guards();
END
$$;
REVOKE ALL ON FUNCTION audit.maintain_partitions() FROM PUBLIC;

SELECT audit.add_truncate_guards();
