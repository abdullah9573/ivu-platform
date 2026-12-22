--
-- PostgreSQL database dump
--

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: app; Type: SCHEMA; Schema: -; Owner: app_migrator
--

CREATE SCHEMA app;

ALTER SCHEMA app OWNER TO app_migrator;

--
-- Name: SCHEMA app; Type: COMMENT; Schema: -; Owner: app_migrator
--

COMMENT ON SCHEMA app IS 'Context functions and shared views (database design D9). No tables.';

--
-- Name: audit; Type: SCHEMA; Schema: -; Owner: app_migrator
--

CREATE SCHEMA audit;

ALTER SCHEMA audit OWNER TO app_migrator;

--
-- Name: SCHEMA audit; Type: COMMENT; Schema: -; Owner: app_migrator
--

COMMENT ON SCHEMA audit IS 'Security audit log, one per database cluster (database design D12).';

--
-- Name: compliance; Type: SCHEMA; Schema: -; Owner: app_migrator
--

CREATE SCHEMA compliance;

ALTER SCHEMA compliance OWNER TO app_migrator;

--
-- Name: SCHEMA compliance; Type: COMMENT; Schema: -; Owner: app_migrator
--

COMMENT ON SCHEMA compliance IS 'Compliance: country policies and program authorizations (D2 kind R) and, later, audits (T).';

--
-- Name: core; Type: SCHEMA; Schema: -; Owner: app_migrator
--

CREATE SCHEMA core;

ALTER SCHEMA core OWNER TO app_migrator;

--
-- Name: SCHEMA core; Type: COMMENT; Schema: -; Owner: app_migrator
--

COMMENT ON SCHEMA core IS 'Tenancy, identity and authorization (module core, D9).';

--
-- Name: curriculum; Type: SCHEMA; Schema: -; Owner: app_migrator
--

CREATE SCHEMA curriculum;

ALTER SCHEMA curriculum OWNER TO app_migrator;

--
-- Name: SCHEMA curriculum; Type: COMMENT; Schema: -; Owner: app_migrator
--

COMMENT ON SCHEMA curriculum IS 'Curriculum (D2 kind R): programs, courses, versions and rules, written only by app_refdata_sync.';

--
-- Name: finance; Type: SCHEMA; Schema: -; Owner: app_migrator
--

CREATE SCHEMA finance;

ALTER SCHEMA finance OWNER TO app_migrator;

--
-- Name: SCHEMA finance; Type: COMMENT; Schema: -; Owner: app_migrator
--

COMMENT ON SCHEMA finance IS 'Finance: tax reference data (D2 kind R), the ledger core (Milestone 1 task 17), fees, awards, invoices and credit notes (task 18) and, later, payments (T).';

--
-- Name: franchise; Type: SCHEMA; Schema: -; Owner: app_migrator
--

CREATE SCHEMA franchise;

ALTER SCHEMA franchise OWNER TO app_migrator;

--
-- Name: SCHEMA franchise; Type: COMMENT; Schema: -; Owner: app_migrator
--

COMMENT ON SCHEMA franchise IS 'Franchise network: territories (D2 kind R) and, later, applications, agreements and rights (T).';

--
-- Name: notifications; Type: SCHEMA; Schema: -; Owner: app_migrator
--

CREATE SCHEMA notifications;

ALTER SCHEMA notifications OWNER TO app_migrator;

--
-- Name: SCHEMA notifications; Type: COMMENT; Schema: -; Owner: app_migrator
--

COMMENT ON SCHEMA notifications IS 'Notification templates, preferences and deliveries (module notifications, D9).';

--
-- Name: privacy; Type: SCHEMA; Schema: -; Owner: app_migrator
--

CREATE SCHEMA privacy;

ALTER SCHEMA privacy OWNER TO app_migrator;

--
-- Name: SCHEMA privacy; Type: COMMENT; Schema: -; Owner: app_migrator
--

COMMENT ON SCHEMA privacy IS 'Privacy: purposes and notices (D2 kind R) and, later, consent, requests and holds (T).';

--
-- Name: ref; Type: SCHEMA; Schema: -; Owner: app_migrator
--

CREATE SCHEMA ref;

ALTER SCHEMA ref OWNER TO app_migrator;

--
-- Name: SCHEMA ref; Type: COMMENT; Schema: -; Owner: app_migrator
--

COMMENT ON SCHEMA ref IS 'Global reference data (D2 kind R), written only by app_refdata_sync.';

--
-- Name: schema_migrations; Type: SCHEMA; Schema: -; Owner: app_migrator
--

CREATE SCHEMA schema_migrations;

ALTER SCHEMA schema_migrations OWNER TO app_migrator;

--
-- Name: SCHEMA schema_migrations; Type: COMMENT; Schema: -; Owner: app_migrator
--

COMMENT ON SCHEMA schema_migrations IS 'Migration history (D20). No grants to application roles.';

--
-- Name: btree_gist; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;

--
-- Name: EXTENSION btree_gist; Type: COMMENT; Schema: -; Owner: 
--

COMMENT ON EXTENSION btree_gist IS 'support for indexing common datatypes in GiST';

--
-- Name: pg_partman; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS pg_partman WITH SCHEMA partman;

--
-- Name: EXTENSION pg_partman; Type: COMMENT; Schema: -; Owner: 
--

COMMENT ON EXTENSION pg_partman IS 'Extension to manage partitioned tables by time or ID';

--
-- Name: vector; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;

--
-- Name: EXTENSION vector; Type: COMMENT; Schema: -; Owner: 
--

COMMENT ON EXTENSION vector IS 'vector data type and ivfflat and hnsw access methods';

--
-- Name: hq_tenant_id(); Type: FUNCTION; Schema: app; Owner: app_migrator
--

CREATE FUNCTION app.hq_tenant_id() RETURNS uuid
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    RETURN '019b2a00-0000-7000-8000-000000000001'::uuid;

ALTER FUNCTION app.hq_tenant_id() OWNER TO app_migrator;

--
-- Name: FUNCTION hq_tenant_id(); Type: COMMENT; Schema: app; Owner: app_migrator
--

COMMENT ON FUNCTION app.hq_tenant_id() IS 'The HQ tenant id of this cell (D2, D3).';

--
-- Name: outbox_insert_guard(); Type: FUNCTION; Schema: app; Owner: app_migrator
--

CREATE FUNCTION app.outbox_insert_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  entry record;
  keys integer := 0;
BEGIN
  IF NEW.writer_xid IS DISTINCT FROM pg_catalog.pg_current_xact_id() THEN
    RAISE EXCEPTION 'outbox.writer_xid_forged: writer_xid must be the current transaction'
      USING ERRCODE = 'check_violation';
  END IF;
  IF pg_catalog.uuid_extract_version(NEW.id) IS DISTINCT FROM 7 THEN
    RAISE EXCEPTION 'outbox.event_id_not_uuidv7: event id must be a UUIDv7'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (pg_catalog.abs(EXTRACT(EPOCH FROM
        pg_catalog.uuid_extract_timestamp(NEW.id) - pg_catalog.clock_timestamp())) > 5)
     IS NOT FALSE THEN
    RAISE EXCEPTION 'outbox.event_id_time: event id time is out of range'
      USING ERRCODE = 'check_violation';
  END IF;
  IF pg_catalog.jsonb_typeof(NEW.payload) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'outbox.payload_not_object: the payload must be a JSON object'
      USING ERRCODE = 'check_violation';
  END IF;
  FOR entry IN SELECT e.key, e.value FROM pg_catalog.jsonb_each(NEW.payload) AS e LOOP
    keys := keys + 1;
    IF keys > 32 OR entry.key !~ '^[a-z][a-z0-9_]{0,62}$' THEN
      RAISE EXCEPTION 'outbox.payload_key_invalid: payload keys are at most 32 lower-case codes'
        USING ERRCODE = 'check_violation';
    END IF;
    CASE pg_catalog.jsonb_typeof(entry.value)
      WHEN 'string' THEN
        IF (entry.value #>> '{}') !~ '^[A-Za-z0-9_.:+/-]{0,128}$' THEN
          RAISE EXCEPTION 'outbox.payload_value_invalid: payload values are IDs and codes only'
            USING ERRCODE = 'check_violation';
        END IF;
      WHEN 'number' THEN
        IF (entry.value #>> '{}') !~ '^-?(0|[1-9][0-9]{0,15})$' THEN
          RAISE EXCEPTION 'outbox.payload_value_invalid: payload values are IDs and codes only'
            USING ERRCODE = 'check_violation';
        END IF;
      WHEN 'boolean', 'null' THEN
        NULL;
      ELSE
        RAISE EXCEPTION 'outbox.payload_value_invalid: payload values are IDs and codes only'
          USING ERRCODE = 'check_violation';
    END CASE;
  END LOOP;
  RETURN NEW;
END
$_$;

ALTER FUNCTION app.outbox_insert_guard() OWNER TO app_migrator;

--
-- Name: FUNCTION outbox_insert_guard(); Type: COMMENT; Schema: app; Owner: app_migrator
--

COMMENT ON FUNCTION app.outbox_insert_guard() IS 'BEFORE INSERT trigger of every outbox (D12, D13): defaults-only id and writer_xid, thin payloads.';

--
-- Name: person_id(); Type: FUNCTION; Schema: app; Owner: app_migrator
--

CREATE FUNCTION app.person_id() RETURNS uuid
    LANGUAGE sql STABLE PARALLEL SAFE
    RETURN (NULLIF(current_setting('app.person_id'::text, true), ''::text))::uuid;

ALTER FUNCTION app.person_id() OWNER TO app_migrator;

--
-- Name: FUNCTION person_id(); Type: COMMENT; Schema: app; Owner: app_migrator
--

COMMENT ON FUNCTION app.person_id() IS 'The acting person (D4), from app.person_id; NULL when unset (fails closed).';

--
-- Name: refuse_append_only_change(); Type: FUNCTION; Schema: app; Owner: app_migrator
--

CREATE FUNCTION app.refuse_append_only_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RAISE EXCEPTION 'table %.% is append-only: % is not allowed', TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;

ALTER FUNCTION app.refuse_append_only_change() OWNER TO app_migrator;

--
-- Name: FUNCTION refuse_append_only_change(); Type: COMMENT; Schema: app; Owner: app_migrator
--

COMMENT ON FUNCTION app.refuse_append_only_change() IS 'Trigger for append-only tables (D8): refuses row changes and truncation for every role.';

--
-- Name: refuse_refdata_change(); Type: FUNCTION; Schema: app; Owner: app_migrator
--

CREATE FUNCTION app.refuse_refdata_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_old jsonb;
  v_new jsonb;
  v_column text;
  v_rule text;
  v_table text := TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME;
BEGIN
  -- TRUNCATE comes from the statement-level trigger (fix round 1, N6).
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'refdata.row_never_deleted: % rows are retired or ended, never deleted', v_table
      USING ERRCODE = 'check_violation';
  END IF;
  v_old := pg_catalog.to_jsonb(OLD) - 'updated_at';
  v_new := pg_catalog.to_jsonb(NEW) - 'updated_at';
  -- A no-op update is refused too: it would still make the row look
  -- written by this transaction (its xmin), which the child-row wall must
  -- never trust (fix round 2, P-xmin).
  IF v_old = v_new THEN
    RAISE EXCEPTION 'refdata.no_op_update: % rows change only through a real change', v_table
      USING ERRCODE = 'check_violation';
  END IF;
  FOR i IN 0 .. TG_NARGS - 1 LOOP
    v_column := pg_catalog.split_part(TG_ARGV[i], ':', 1);
    v_rule := pg_catalog.split_part(TG_ARGV[i], ':', 2);
    IF (v_old -> v_column) IS DISTINCT FROM (v_new -> v_column) THEN
      IF v_rule = 'once' AND (v_old -> v_column) <> 'null'::jsonb THEN
        RAISE EXCEPTION 'refdata.set_once: %.% is set once and never changed', v_table, v_column
          USING ERRCODE = 'check_violation';
      ELSIF v_rule = 'retire' AND (v_new ->> v_column) IS DISTINCT FROM 'retired' THEN
        RAISE EXCEPTION 'refdata.retire_only: %.% may only become retired', v_table, v_column
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    v_old := v_old - v_column;
    v_new := v_new - v_column;
  END LOOP;
  IF v_old IS DISTINCT FROM v_new THEN
    RAISE EXCEPTION 'refdata.approved_row_immutable: an approved % row never changes; add a new version', v_table
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION app.refuse_refdata_change() OWNER TO app_migrator;

--
-- Name: FUNCTION refuse_refdata_change(); Type: COMMENT; Schema: app; Owner: app_migrator
--

COMMENT ON FUNCTION app.refuse_refdata_change() IS 'Kind R rows are never deleted; updates only to the columns named in the trigger arguments (D2, D23, task 1).';

--
-- Name: refuse_tenant_key_change(); Type: FUNCTION; Schema: app; Owner: app_migrator
--

CREATE FUNCTION app.refuse_tenant_key_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'tenant_id and id never change on %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION app.refuse_tenant_key_change() OWNER TO app_migrator;

--
-- Name: FUNCTION refuse_tenant_key_change(); Type: COMMENT; Schema: app; Owner: app_migrator
--

COMMENT ON FUNCTION app.refuse_tenant_key_change() IS 'BEFORE UPDATE trigger for tenant-owned tables: tenant_id and id never change (SEC-2).';

--
-- Name: scope_all(); Type: FUNCTION; Schema: app; Owner: app_migrator
--

CREATE FUNCTION app.scope_all() RETURNS boolean
    LANGUAGE sql STABLE PARALLEL SAFE
    RETURN ((COALESCE(current_setting('app.scope_all'::text, true), ''::text) = 'on'::text) AND (SESSION_USER = 'app_api_hq'::name));

ALTER FUNCTION app.scope_all() OWNER TO app_migrator;

--
-- Name: FUNCTION scope_all(); Type: COMMENT; Schema: app; Owner: app_migrator
--

COMMENT ON FUNCTION app.scope_all() IS 'All-tenant scope (D3): app.scope_all = on, and only in an app_api_hq session; false otherwise.';

--
-- Name: service_principal_id(); Type: FUNCTION; Schema: app; Owner: app_migrator
--

CREATE FUNCTION app.service_principal_id() RETURNS uuid
    LANGUAGE sql STABLE PARALLEL SAFE
    RETURN (NULLIF(current_setting('app.service_principal_id'::text, true), ''::text))::uuid;

ALTER FUNCTION app.service_principal_id() OWNER TO app_migrator;

--
-- Name: FUNCTION service_principal_id(); Type: COMMENT; Schema: app; Owner: app_migrator
--

COMMENT ON FUNCTION app.service_principal_id() IS 'The acting service principal (task 13), from app.service_principal_id; NULL when unset (fails closed).';

--
-- Name: tenant_ids(); Type: FUNCTION; Schema: app; Owner: app_migrator
--

CREATE FUNCTION app.tenant_ids() RETURNS uuid[]
    LANGUAGE sql STABLE PARALLEL SAFE
    RETURN (COALESCE(NULLIF(current_setting('app.tenant_ids'::text, true), ''::text), '{}'::text))::uuid[];

ALTER FUNCTION app.tenant_ids() OWNER TO app_migrator;

--
-- Name: FUNCTION tenant_ids(); Type: COMMENT; Schema: app; Owner: app_migrator
--

COMMENT ON FUNCTION app.tenant_ids() IS 'Tenants in the caller scope (D3), from app.tenant_ids; empty when unset (fails closed).';

--
-- Name: uuidv7(); Type: FUNCTION; Schema: app; Owner: app_migrator
--

CREATE FUNCTION app.uuidv7() RETURNS uuid
    LANGUAGE sql PARALLEL SAFE
    RETURN uuidv7();

ALTER FUNCTION app.uuidv7() OWNER TO app_migrator;

--
-- Name: FUNCTION uuidv7(); Type: COMMENT; Schema: app; Owner: app_migrator
--

COMMENT ON FUNCTION app.uuidv7() IS 'UUIDv7 key generator (D1): wrapper over the PostgreSQL 18 built-in.';

--
-- Name: add_truncate_guards(); Type: FUNCTION; Schema: audit; Owner: app_migrator
--

CREATE FUNCTION audit.add_truncate_guards() RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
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

ALTER FUNCTION audit.add_truncate_guards() OWNER TO app_migrator;

--
-- Name: events_insert_guard(); Type: FUNCTION; Schema: audit; Owner: app_migrator
--

CREATE FUNCTION audit.events_insert_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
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
$_$;

ALTER FUNCTION audit.events_insert_guard() OWNER TO app_migrator;

--
-- Name: maintain_partitions(); Type: FUNCTION; Schema: audit; Owner: app_migrator
--

CREATE FUNCTION audit.maintain_partitions() RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM partman.run_maintenance(p_parent_table := 'audit.events');
  PERFORM partman.run_maintenance(p_parent_table := 'audit.chain_entries');
  RETURN audit.add_truncate_guards();
END
$$;

ALTER FUNCTION audit.maintain_partitions() OWNER TO app_migrator;

--
-- Name: refuse_change(); Type: FUNCTION; Schema: audit; Owner: app_migrator
--

CREATE FUNCTION audit.refuse_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RAISE EXCEPTION 'audit table %.% is append-only: % is not allowed',
    TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;

ALTER FUNCTION audit.refuse_change() OWNER TO app_migrator;

SET default_table_access_method = heap;

--
-- Name: refdata_new_parents; Type: TABLE; Schema: compliance; Owner: app_migrator
--

CREATE TABLE compliance.refdata_new_parents (
    txid xid8 NOT NULL,
    parent_table text NOT NULL,
    parent_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT refdata_new_parents_table_format CHECK ((parent_table ~ '^[a-z_]+\.[a-z_]+$'::text))
);

ALTER TABLE compliance.refdata_new_parents OWNER TO app_migrator;

--
-- Name: TABLE refdata_new_parents; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON TABLE compliance.refdata_new_parents IS 'Reference parents inserted per transaction, for the child-row wall (task 1, P-xmin).';

--
-- Name: COLUMN refdata_new_parents.txid; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.refdata_new_parents.txid IS 'class=internal';

--
-- Name: COLUMN refdata_new_parents.parent_table; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.refdata_new_parents.parent_table IS 'class=internal';

--
-- Name: COLUMN refdata_new_parents.parent_id; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.refdata_new_parents.parent_id IS 'class=internal';

--
-- Name: COLUMN refdata_new_parents.created_at; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.refdata_new_parents.created_at IS 'class=internal';

--
-- Name: refdata_parent_is_new(text, uuid); Type: FUNCTION; Schema: compliance; Owner: fn_core_refdata
--

CREATE FUNCTION compliance.refdata_parent_is_new(p_table text, p_id uuid) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (EXISTS (SELECT 1 FROM compliance.refdata_new_parents r WHERE ((r.txid = pg_current_xact_id()) AND (r.parent_table = refdata_parent_is_new.p_table) AND (r.parent_id = refdata_parent_is_new.p_id))));

ALTER FUNCTION compliance.refdata_parent_is_new(p_table text, p_id uuid) OWNER TO fn_core_refdata;

--
-- Name: FUNCTION refdata_parent_is_new(p_table text, p_id uuid); Type: COMMENT; Schema: compliance; Owner: fn_core_refdata
--

COMMENT ON FUNCTION compliance.refdata_parent_is_new(p_table text, p_id uuid) IS 'True when the reference parent was inserted in this transaction (task 1, P-xmin).';

--
-- Name: refdata_register_parent(); Type: FUNCTION; Schema: compliance; Owner: fn_core_refdata
--

CREATE FUNCTION compliance.refdata_register_parent() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  DELETE FROM compliance.refdata_new_parents r
   WHERE r.txid < pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot());
  INSERT INTO compliance.refdata_new_parents (txid, parent_table, parent_id)
  VALUES (pg_catalog.pg_current_xact_id(), TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, NEW.id)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;

ALTER FUNCTION compliance.refdata_register_parent() OWNER TO fn_core_refdata;

--
-- Name: FUNCTION refdata_register_parent(); Type: COMMENT; Schema: compliance; Owner: fn_core_refdata
--

COMMENT ON FUNCTION compliance.refdata_register_parent() IS 'Records a reference parent inserted in this transaction (task 1, P-xmin).';

--
-- Name: refuse_late_child_row(); Type: FUNCTION; Schema: compliance; Owner: fn_core_refdata
--

CREATE FUNCTION compliance.refuse_late_child_row() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_is_new boolean;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'program_authorization_locations' THEN
      v_is_new := compliance.refdata_parent_is_new('compliance.program_authorizations', NEW.program_authorization_id);
  END CASE;
  IF v_is_new IS NOT TRUE THEN
    RAISE EXCEPTION 'refdata.child_of_existing_row: a compliance.% row is added only with a new parent; add a new version', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION compliance.refuse_late_child_row() OWNER TO fn_core_refdata;

--
-- Name: FUNCTION refuse_late_child_row(); Type: COMMENT; Schema: compliance; Owner: fn_core_refdata
--

COMMENT ON FUNCTION compliance.refuse_late_child_row() IS 'Child rows of approved reference rows arrive only with a new parent (task 1, B1).';

--
-- Name: accept_invitation(text); Type: FUNCTION; Schema: core; Owner: fn_core_memberships
--

CREATE FUNCTION core.accept_invitation(p_token text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  v_me uuid := app.person_id();
  v_tenant uuid;
  v_invitation uuid;
  v_kind text;
  v_title text;
  v_email_hmac bytea;
  v_key_version integer;
  v_inviter uuid;
  v_membership uuid := app.uuidv7();
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  -- `<tenant uuid>.<43 base64url characters>` (32 random bytes).
  IF p_token IS NULL OR p_token !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$' THEN
    RAISE EXCEPTION 'core.invitation_invalid: invalid or expired invitation' USING ERRCODE = '42501';
  END IF;
  v_tenant := pg_catalog.split_part(p_token, '.', 1)::uuid;
  SELECT i.id, i.kind, i.title, i.email_hmac, i.email_hmac_key_version, i.invited_by
    INTO v_invitation, v_kind, v_title, v_email_hmac, v_key_version, v_inviter
    FROM core.invitations i
   WHERE i.tenant_id = v_tenant
     AND i.token_sha256 = pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8'))
     AND i.status = 'pending'
     AND i.expires_at > pg_catalog.now()
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.invitation_invalid: invalid or expired invitation' USING ERRCODE = '42501';
  END IF;
  -- An invitation lives no longer than its inviter's permission (review
  -- round 2, P2-2): the inviter must still hold `core.membership.manage`
  -- on the tenant, and on the HQ tenant for an owner.
  IF NOT core.has_permission(v_inviter, v_tenant, 'core.membership.manage')
     OR (v_kind = 'owner'
         AND NOT core.has_permission(v_inviter, app.hq_tenant_id(), 'core.membership.manage')) THEN
    RAISE EXCEPTION 'core.invitation_invalid: invalid or expired invitation' USING ERRCODE = '42501';
  END IF;
  -- The invitation was sent to an email address; the signed-in person must
  -- own it, proven by the identity provider.
  PERFORM 1 FROM core.person_pii p
   WHERE p.person_id = v_me AND p.email_hmac = v_email_hmac
     AND p.hmac_key_version = v_key_version AND p.email_verified_at IS NOT NULL;
  IF NOT FOUND THEN
    PERFORM core.write_identity_audit(v_tenant, 'admin', 'core.invitation.refused',
                                      'core.invitation', v_invitation, v_me, 'other_person',
                                      'denied');
    RETURN NULL;
  END IF;
  UPDATE core.invitations i
     SET status = 'accepted', accepted_at = pg_catalog.now(), accepted_person_id = v_me,
         row_version = i.row_version + 1, updated_at = pg_catalog.now()
   WHERE i.tenant_id = v_tenant AND i.id = v_invitation;
  INSERT INTO core.memberships (tenant_id, id, person_id, kind, title, origin, invitation_id,
                                valid_from, status)
  VALUES (v_tenant, v_membership, v_me, v_kind, v_title, 'invitation', v_invitation,
          pg_catalog.now(), 'active');
  PERFORM core.apply_person_link(v_tenant, v_me, 'staff', v_membership, NULL, NULL, NULL);
  PERFORM core.write_identity_audit(v_tenant, 'admin', 'core.membership.created',
                                    'core.membership', v_membership, v_me, 'invitation');
  RETURN v_membership;
END
$_$;

ALTER FUNCTION core.accept_invitation(p_token text) OWNER TO fn_core_memberships;

--
-- Name: FUNCTION accept_invitation(p_token text); Type: COMMENT; Schema: core; Owner: fn_core_memberships
--

COMMENT ON FUNCTION core.accept_invitation(p_token text) IS 'Creates a staff membership from an invitation, only in the invitee''s own verified session (V-N1, IDN-12).';

--
-- Name: account_session_target(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.account_session_target(p_account_id uuid) RETURNS TABLE(person_id_out uuid, idp_issuer_out text, idp_subject_out text, tokens_revoked_before_out timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RETURN QUERY
    SELECT a.person_id, a.idp_issuer, a.idp_subject, a.tokens_revoked_before
      FROM core.accounts a
     WHERE a.id = p_account_id;
END
$$;

ALTER FUNCTION core.account_session_target(p_account_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION account_session_target(p_account_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.account_session_target(p_account_id uuid) IS 'Identity and token cut-off of an account, for the sign-out job (task 3, IDN-4).';

--
-- Name: add_outbox_truncate_guards(); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.add_outbox_truncate_guards() RETURNS integer
    LANGUAGE plpgsql
    AS $$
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
$$;

ALTER FUNCTION core.add_outbox_truncate_guards() OWNER TO app_migrator;

--
-- Name: FUNCTION add_outbox_truncate_guards(); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.add_outbox_truncate_guards() IS 'Adds the append-only TRUNCATE guard to every core.outbox partition that lacks it (D8).';

--
-- Name: apply_person_link(uuid, uuid, text, uuid, uuid, timestamp with time zone, timestamp with time zone); Type: FUNCTION; Schema: core; Owner: fn_core_person_links
--

CREATE FUNCTION core.apply_person_link(p_tenant_id uuid, p_person_id uuid, p_reason text, p_source_ref_id uuid, p_source_event_id uuid, p_valid_from timestamp with time zone, p_valid_to timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_person uuid;
  v_origin text;
  v_invitation uuid;
  v_status text;
  v_from timestamptz;
  v_to timestamptz;
  v_accepted uuid;
BEGIN
  IF p_reason IN ('student', 'applicant', 'guardian') THEN
    RAISE EXCEPTION 'core.link_source_unavailable: no source module for this link reason yet'
      USING ERRCODE = '42501';
  ELSIF p_reason IS DISTINCT FROM 'staff' THEN
    RAISE EXCEPTION 'core.link_reason_invalid: unknown link reason' USING ERRCODE = '22023';
  END IF;

  SELECT m.person_id, m.origin, m.invitation_id, m.status, m.valid_from, m.valid_to
    INTO v_person, v_origin, v_invitation, v_status, v_from, v_to
    FROM core.memberships m
   WHERE m.tenant_id = p_tenant_id AND m.id = p_source_ref_id;
  IF NOT FOUND OR v_person IS DISTINCT FROM p_person_id THEN
    RAISE EXCEPTION 'core.link_source_invalid: no valid source for this link' USING ERRCODE = '42501';
  END IF;
  IF v_origin = 'invitation' THEN
    SELECT i.accepted_person_id INTO v_accepted
      FROM core.invitations i
     WHERE i.tenant_id = p_tenant_id AND i.id = v_invitation;
    IF v_accepted IS DISTINCT FROM p_person_id THEN
      RAISE EXCEPTION 'core.link_source_invalid: no valid source for this link' USING ERRCODE = '42501';
    END IF;
  ELSIF v_origin IS DISTINCT FROM 'new_person' THEN
    RAISE EXCEPTION 'core.link_source_invalid: no valid source for this link' USING ERRCODE = '42501';
  END IF;

  IF v_status = 'ended' THEN
    UPDATE core.person_tenant_links l
       SET valid_to = v_to
     WHERE l.tenant_id = p_tenant_id AND l.person_id = p_person_id AND l.reason = 'staff'
       AND l.source_ref_id = p_source_ref_id
       AND (l.valid_to IS NULL OR l.valid_to > v_to);
    IF FOUND THEN
      PERFORM core.write_identity_audit(p_tenant_id, 'authorization', 'core.person_link.closed',
                                        'core.membership', p_source_ref_id, p_person_id, 'staff');
    END IF;
  ELSE
    PERFORM 1 FROM core.person_tenant_links l
     WHERE l.tenant_id = p_tenant_id AND l.person_id = p_person_id AND l.reason = 'staff'
       AND l.source_ref_id = p_source_ref_id;
    IF NOT FOUND THEN
      INSERT INTO core.person_tenant_links (tenant_id, person_id, reason, source_ref_id,
                                            valid_from, valid_to)
      VALUES (p_tenant_id, p_person_id, 'staff', p_source_ref_id, v_from, v_to);
      PERFORM core.write_identity_audit(p_tenant_id, 'authorization', 'core.person_link.opened',
                                        'core.membership', p_source_ref_id, p_person_id, 'staff');
    END IF;
  END IF;
END
$$;

ALTER FUNCTION core.apply_person_link(p_tenant_id uuid, p_person_id uuid, p_reason text, p_source_ref_id uuid, p_source_event_id uuid, p_valid_from timestamp with time zone, p_valid_to timestamp with time zone) OWNER TO fn_core_person_links;

--
-- Name: FUNCTION apply_person_link(p_tenant_id uuid, p_person_id uuid, p_reason text, p_source_ref_id uuid, p_source_event_id uuid, p_valid_from timestamp with time zone, p_valid_to timestamp with time zone); Type: COMMENT; Schema: core; Owner: fn_core_person_links
--

COMMENT ON FUNCTION core.apply_person_link(p_tenant_id uuid, p_person_id uuid, p_reason text, p_source_ref_id uuid, p_source_event_id uuid, p_valid_from timestamp with time zone, p_valid_to timestamp with time zone) IS 'The only writer of core.person_tenant_links (D3, D14): checks the source before writing.';

--
-- Name: apply_tenant_status_change(uuid, uuid); Type: FUNCTION; Schema: core; Owner: fn_core_tenancy
--

CREATE FUNCTION core.apply_tenant_status_change(p_tenant_id uuid, p_change_id uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_change core.tenant_status_changes%ROWTYPE;
  v_me uuid := app.person_id();
BEGIN
  SELECT * INTO v_change FROM core.tenant_status_changes c
   WHERE c.tenant_id = p_tenant_id AND c.id = p_change_id;
  IF NOT FOUND OR v_change.state <> 'applied'
     OR v_change.applied_xid <> pg_catalog.pg_current_xact_id() THEN
    RAISE EXCEPTION 'core.tenant_status_unrecorded: the change is not applied in this transaction'
      USING ERRCODE = '42501';
  END IF;

  UPDATE core.tenants t
     SET status = v_change.to_status, row_version = t.row_version + 1, updated_at = pg_catalog.now()
   WHERE t.id = p_tenant_id AND t.status = v_change.from_status;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.tenant_change_stale: the tenant is no longer in the change''s from status'
      USING ERRCODE = '55000';
  END IF;

  UPDATE core.tenant_status_changes c
     SET state = 'superseded', decided_at = pg_catalog.now(), row_version = c.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE c.tenant_id = p_tenant_id AND c.state = 'pending' AND c.id <> p_change_id;

  INSERT INTO core.status_history (tenant_id, entity_type, entity_id, from_status, to_status,
                                   effective_at, reason_code, actor_type, actor_id)
  VALUES (p_tenant_id, 'core.tenant', p_tenant_id, v_change.from_status, v_change.to_status,
          pg_catalog.now(), v_change.reason_code, 'person', v_me);

  -- Canonical details (RFC 8785: sorted keys, no spaces): a UUID and two codes.
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, details)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin', 'core.tenant.status_changed',
          'success', v_change.reason_code, 'person', v_me, 'core.tenant', p_tenant_id,
          p_tenant_id,
          pg_catalog.convert_to('{"change_id":"' || p_change_id::text
                                || '","from_status":"' || v_change.from_status
                                || '","to_status":"' || v_change.to_status || '"}', 'UTF8'));

  INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                           aggregate_type, aggregate_id, payload)
  VALUES (p_tenant_id, 'person', v_me, 'core.tenant.status_changed', 1, 'core.tenant', p_tenant_id,
          pg_catalog.jsonb_build_object('tenant_id', p_tenant_id, 'change_id', p_change_id,
                                        'from_status', v_change.from_status,
                                        'to_status', v_change.to_status,
                                        'reason_code', v_change.reason_code));
  IF v_change.to_status = 'active' AND v_change.from_status = 'onboarding' THEN
    INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                             aggregate_type, aggregate_id, payload)
    VALUES (p_tenant_id, 'person', v_me, 'core.tenant.activated', 1, 'core.tenant', p_tenant_id,
            pg_catalog.jsonb_build_object('tenant_id', p_tenant_id, 'change_id', p_change_id));
  ELSIF v_change.to_status = 'active' THEN
    INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                             aggregate_type, aggregate_id, payload)
    VALUES (p_tenant_id, 'person', v_me, 'core.tenant.reinstated', 1, 'core.tenant', p_tenant_id,
            pg_catalog.jsonb_build_object('tenant_id', p_tenant_id, 'change_id', p_change_id));
  ELSIF v_change.to_status = 'suspended' THEN
    INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                             aggregate_type, aggregate_id, payload)
    VALUES (p_tenant_id, 'person', v_me, 'core.tenant.suspended', 1, 'core.tenant', p_tenant_id,
            pg_catalog.jsonb_build_object('tenant_id', p_tenant_id, 'change_id', p_change_id,
                                          'reason_code', v_change.reason_code));
  END IF;
END
$$;

ALTER FUNCTION core.apply_tenant_status_change(p_tenant_id uuid, p_change_id uuid) OWNER TO fn_core_tenancy;

--
-- Name: FUNCTION apply_tenant_status_change(p_tenant_id uuid, p_change_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_tenancy
--

COMMENT ON FUNCTION core.apply_tenant_status_change(p_tenant_id uuid, p_change_id uuid) IS 'Writes status, history, audit and outbox for a change applied in this transaction (owner only).';

--
-- Name: approve_privileged_removal(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.approve_privileged_removal(p_request_id uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_me uuid := app.person_id();
  v_hq uuid := app.hq_tenant_id();
  v_request core.privileged_removal_requests%ROWTYPE;
  v_refusal text;
  v_learner boolean;
  v_closed uuid;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 12);
  SELECT * INTO v_request FROM core.privileged_removal_requests r
   WHERE r.id = p_request_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.removal_not_found: no removal request with this id' USING ERRCODE = '22023';
  END IF;
  v_refusal := core.privileged_removal_refusal(v_me, p_request_id);
  IF v_refusal IS NOT NULL THEN
    RAISE EXCEPTION '%: the caller may not decide this removal', v_refusal USING ERRCODE = '42501';
  END IF;
  IF v_request.status <> 'pending' THEN
    RAISE EXCEPTION 'core.removal_not_pending: the request was already decided' USING ERRCODE = '55000';
  END IF;
  -- An expired request does nothing (24 hours, Milestone 1 task 4).
  IF v_request.expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'core.removal_expired: the request has expired' USING ERRCODE = '55000';
  END IF;
  -- The requester must still hold the duty that let them ask (S3).
  IF NOT core.has_permission(v_request.requested_by, v_hq, 'core.person.offboard') THEN
    RAISE EXCEPTION 'core.removal_requester_not_allowed: the requester no longer holds the permission'
      USING ERRCODE = '55000';
  END IF;
  UPDATE core.privileged_removal_requests r
     SET status = 'approved', decided_by = v_me, decided_at = pg_catalog.now(),
         decided_xid = pg_catalog.pg_current_xact_id()
   WHERE r.id = p_request_id;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (v_hq, pg_catalog.now(), 1, 'account_change', 'core.privileged_removal.approved',
          'success', v_request.reason_code, 'person', v_me, 'core.privileged_removal_request',
          p_request_id, v_hq, v_request.person_id);
  -- The runbook order: memberships locked, grants revoked, accounts locked,
  -- memberships ended.
  PERFORM core.privileged_removal_memberships(p_request_id, false);
  PERFORM core.privileged_removal_grants(p_request_id);
  -- A student, applicant or guardian keeps an active account and their
  -- learning (FMS-08, FINF-07, REG-06); their tokens are still cut off.
  v_learner := EXISTS (SELECT 1 FROM core.person_tenant_links l
                        WHERE l.person_id = v_request.person_id AND l.reason <> 'staff'
                          AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now()));
  UPDATE core.accounts a
     SET status = CASE WHEN v_learner THEN a.status ELSE 'locked' END,
         tokens_revoked_before = pg_catalog.now(), row_version = a.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE a.person_id = v_request.person_id;
  IF v_learner THEN
    PERFORM core.write_identity_audit(v_hq, 'account_change', 'core.account.tokens_revoked',
                                      'core.person', v_request.person_id, v_request.person_id,
                                      v_request.reason_code);
  ELSE
    PERFORM core.write_identity_audit(v_hq, 'account_change', 'core.account.locked',
                                      'core.person', v_request.person_id, v_request.person_id,
                                      v_request.reason_code);
  END IF;
  PERFORM core.privileged_removal_memberships(p_request_id, true);
  -- Nothing the removed person asked for can be finished later (S3).
  FOR v_closed IN
    UPDATE core.privileged_removal_requests r
       SET status = 'rejected', decided_at = pg_catalog.now(),
           decision_reason = 'requester_removed'
     WHERE r.requested_by = v_request.person_id AND r.status = 'pending'
    RETURNING r.id
  LOOP
    INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                              reason_code, actor_type, actor_id, target_type, target_id,
                              target_tenant_id, subject_person_id)
    SELECT v_hq, pg_catalog.now(), 1, 'account_change', 'core.privileged_removal.rejected',
           'success', 'requester_removed', 'person', v_me, 'core.privileged_removal_request',
           r.id, v_hq, r.person_id
      FROM core.privileged_removal_requests r WHERE r.id = v_closed;
  END LOOP;
  RETURN v_request.person_id;
END
$$;

ALTER FUNCTION core.approve_privileged_removal(p_request_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION approve_privileged_removal(p_request_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.approve_privileged_removal(p_request_id uuid) IS 'Second-person approval of a removal: revokes grants, locks accounts, ends memberships (Milestone 1 task 4).';

--
-- Name: approve_role_grant(uuid, uuid); Type: FUNCTION; Schema: core; Owner: fn_core_grants
--

CREATE FUNCTION core.approve_role_grant(p_tenant_id uuid, p_grant_id uuid) RETURNS TABLE(grantee_person_id uuid, level_before text, level_after text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_me uuid := app.person_id();
  v_role uuid;
  v_kind text;
  v_status text;
  v_first_approver uuid;
  v_person uuid;
  v_before text;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  SELECT g.role_id, g.kind, g.status, g.approved_by, m.person_id
    INTO v_role, v_kind, v_status, v_first_approver, v_person
    FROM core.role_grants g
    JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
   WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id
     FOR UPDATE OF g;
  IF NOT FOUND OR v_status <> 'requested' THEN
    RAISE EXCEPTION 'core.grant_not_pending: no pending grant with this id' USING ERRCODE = '22023';
  END IF;
  IF NOT core.can_grant_role(v_me, p_tenant_id, v_role) THEN
    RAISE EXCEPTION 'core.grant_not_allowed: the caller may not approve this role here'
      USING ERRCODE = '42501';
  END IF;
  v_before := core.authentication_level_for(v_person);
  IF v_kind = 'break_glass' AND v_first_approver IS NULL THEN
    UPDATE core.role_grants g
       SET approved_by = v_me, approved_at = pg_catalog.now(),
           row_version = g.row_version + 1, updated_at = pg_catalog.now()
     WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id;
    PERFORM core.write_identity_audit(p_tenant_id, 'authorization', 'core.role_grant.approved',
                                      'core.role_grant', p_grant_id, v_person, 'first_of_two');
  ELSIF v_kind = 'break_glass' THEN
    UPDATE core.role_grants g
       SET second_approver_id = v_me, status = 'approved',
           row_version = g.row_version + 1, updated_at = pg_catalog.now()
     WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id;
    PERFORM core.write_identity_audit(p_tenant_id, 'authorization', 'core.role_grant.approved',
                                      'core.role_grant', p_grant_id, v_person, 'second_of_two');
  ELSE
    UPDATE core.role_grants g
       SET status = 'approved', approved_by = v_me, approved_at = pg_catalog.now(),
           row_version = g.row_version + 1, updated_at = pg_catalog.now()
     WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id;
    PERFORM core.write_identity_audit(p_tenant_id, 'authorization', 'core.role_grant.approved',
                                      'core.role_grant', p_grant_id, v_person, NULL);
  END IF;
  grantee_person_id := v_person;
  level_before := v_before;
  level_after := core.authentication_level_for(v_person);
  RETURN NEXT;
END
$$;

ALTER FUNCTION core.approve_role_grant(p_tenant_id uuid, p_grant_id uuid) OWNER TO fn_core_grants;

--
-- Name: FUNCTION approve_role_grant(p_tenant_id uuid, p_grant_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_grants
--

COMMENT ON FUNCTION core.approve_role_grant(p_tenant_id uuid, p_grant_id uuid) IS 'Approves a requested grant (D16): grantability, approver rules and separation of duties.';

--
-- Name: approve_tenant_status_change(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_tenancy
--

CREATE FUNCTION core.approve_tenant_status_change(p_change_id uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_me uuid := app.person_id();
  v_tenant core.tenants%ROWTYPE;
  v_change core.tenant_status_changes%ROWTYPE;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.permission_denied: a signed-in person is required' USING ERRCODE = '42501';
  END IF;
  v_tenant := core.lock_lifecycle_tenant(core.lifecycle_change_tenant(p_change_id));
  SELECT * INTO v_change FROM core.tenant_status_changes c
   WHERE c.tenant_id = v_tenant.id AND c.id = p_change_id FOR UPDATE;
  IF v_change.state <> 'pending' THEN
    RAISE EXCEPTION 'core.tenant_change_not_pending: the change is not waiting for approval'
      USING ERRCODE = '55000';
  END IF;
  -- The time after the lock wait, not the transaction start (review N1).
  IF v_change.expires_at <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'core.tenant_change_expired: the request has lapsed' USING ERRCODE = '55000';
  END IF;
  IF v_change.requested_by = v_me THEN
    RAISE EXCEPTION 'core.tenant_change_same_person: the requester cannot approve their own request'
      USING ERRCODE = '42501';
  END IF;
  IF NOT core.holds_hq_permission(v_me, v_change.permission_code) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not approve this change'
      USING ERRCODE = '42501';
  END IF;
  -- The request still needs its requester's authority (an offboarded or
  -- removed requester's request cannot be completed by one person).
  IF NOT core.holds_hq_permission(v_change.requested_by, v_change.permission_code) THEN
    RAISE EXCEPTION 'core.tenant_change_requester_inactive: the requester no longer holds the permission'
      USING ERRCODE = '55000';
  END IF;
  UPDATE core.tenant_status_changes c
     SET state = 'applied', decided_by = v_me, decided_at = pg_catalog.now(),
         applied_at = pg_catalog.now(), applied_xid = pg_catalog.pg_current_xact_id(),
         row_version = c.row_version + 1, updated_at = pg_catalog.now()
   WHERE c.tenant_id = v_tenant.id AND c.id = p_change_id;
  PERFORM core.apply_tenant_status_change(v_tenant.id, p_change_id);
  RETURN p_change_id;
END
$$;

ALTER FUNCTION core.approve_tenant_status_change(p_change_id uuid) OWNER TO fn_core_tenancy;

--
-- Name: FUNCTION approve_tenant_status_change(p_change_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_tenancy
--

COMMENT ON FUNCTION core.approve_tenant_status_change(p_change_id uuid) IS 'Second-person approval of a pending lifecycle change (Decision 9).';

--
-- Name: audit_tenant_tree_change(); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.audit_tenant_tree_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_previous_parent uuid;
  v_type text;
  v_person uuid := app.person_id();
  v_action text;
  v_details text;
BEGIN
  -- Only the tree functions are application actions. A direct write by the
  -- table owner (a migration or a repair) is not one; database activity
  -- logging covers it (Milestone 1), and the owner could remove the trigger.
  -- Any other role fails closed: a future INSERT grant can never write the
  -- tree without an audit event.
  IF CURRENT_USER <> 'fn_core_tenancy'::name THEN
    IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'audit.tenant_tree_unaudited_writer: only the tenant-tree functions write the tree'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.parent_id INTO v_previous_parent
    FROM core.tenant_parents p
   WHERE p.tenant_id = NEW.tenant_id
     AND p.valid_to = NEW.valid_from
     AND p.valid_from < NEW.valid_from;
  IF FOUND THEN
    v_action := 'core.tenant.reparented';
    v_details := '{"new_parent_tenant_id":"' || NEW.parent_id::text
                 || '","old_parent_tenant_id":"' || v_previous_parent::text || '"}';
  ELSE
    SELECT t.type INTO v_type FROM core.tenants t WHERE t.id = NEW.tenant_id;
    v_action := 'core.tenant.created';
    v_details := '{"parent_tenant_id":"' || NEW.parent_id::text
                 || '","tenant_type":"' || v_type || '"}';
  END IF;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            actor_type, actor_id, target_type, target_id, target_tenant_id,
                            details)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin', v_action, 'success',
          CASE WHEN v_person IS NULL THEN 'system' ELSE 'person' END, v_person,
          'core.tenant', NEW.tenant_id, NEW.tenant_id,
          pg_catalog.convert_to(v_details, 'UTF8'));
  RETURN NULL;
END
$$;

ALTER FUNCTION core.audit_tenant_tree_change() OWNER TO app_migrator;

--
-- Name: FUNCTION audit_tenant_tree_change(); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.audit_tenant_tree_change() IS 'Writes the audit event of a tenant-tree change in the same transaction (D3 rule 5, D12).';

--
-- Name: memberships; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.memberships (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    person_id uuid NOT NULL,
    kind text NOT NULL,
    title text,
    origin text NOT NULL,
    invitation_id uuid,
    valid_from timestamp with time zone NOT NULL,
    valid_to timestamp with time zone,
    status text DEFAULT 'active'::text NOT NULL,
    ended_reason text,
    row_version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT memberships_ended_fields CHECK ((((status = 'ended'::text) = (ended_reason IS NOT NULL)) AND ((status <> 'ended'::text) OR (valid_to IS NOT NULL)))),
    CONSTRAINT memberships_ended_reason_format CHECK ((ended_reason ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT memberships_invitation_by_origin CHECK (((origin = 'invitation'::text) = (invitation_id IS NOT NULL))),
    CONSTRAINT memberships_kind_known CHECK ((kind = ANY (ARRAY['staff'::text, 'contractor'::text, 'owner'::text]))),
    CONSTRAINT memberships_origin_known CHECK ((origin = ANY (ARRAY['invitation'::text, 'new_person'::text, 'seed'::text]))),
    CONSTRAINT memberships_row_version_positive CHECK ((row_version > 0)),
    CONSTRAINT memberships_status_known CHECK ((status = ANY (ARRAY['active'::text, 'suspended'::text, 'ended'::text]))),
    CONSTRAINT memberships_title_shape CHECK ((((char_length(title) >= 1) AND (char_length(title) <= 200)) AND (title !~ '[[:cntrl:]]'::text))),
    CONSTRAINT memberships_valid_range CHECK (((valid_to IS NULL) OR (valid_to > valid_from)))
);

ALTER TABLE ONLY core.memberships FORCE ROW LEVEL SECURITY;

ALTER TABLE core.memberships OWNER TO app_migrator;

--
-- Name: TABLE memberships; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.memberships IS 'Staff memberships only (D4). Created only by core.accept_invitation() or core.create_staff_person().';

--
-- Name: COLUMN memberships.tenant_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.memberships.tenant_id IS 'class=internal';

--
-- Name: COLUMN memberships.id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.memberships.id IS 'class=internal';

--
-- Name: COLUMN memberships.person_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.memberships.person_id IS 'class=internal';

--
-- Name: COLUMN memberships.kind; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.memberships.kind IS 'class=internal';

--
-- Name: COLUMN memberships.title; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.memberships.title IS 'class=internal';

--
-- Name: COLUMN memberships.origin; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.memberships.origin IS 'class=internal';

--
-- Name: COLUMN memberships.invitation_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.memberships.invitation_id IS 'class=internal';

--
-- Name: COLUMN memberships.valid_from; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.memberships.valid_from IS 'class=internal';

--
-- Name: COLUMN memberships.valid_to; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.memberships.valid_to IS 'class=internal';

--
-- Name: COLUMN memberships.status; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.memberships.status IS 'class=internal';

--
-- Name: COLUMN memberships.ended_reason; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.memberships.ended_reason IS 'class=internal';

--
-- Name: COLUMN memberships.row_version; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.memberships.row_version IS 'class=internal';

--
-- Name: COLUMN memberships.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.memberships.created_at IS 'class=internal';

--
-- Name: COLUMN memberships.updated_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.memberships.updated_at IS 'class=internal';

--
-- Name: role_grants; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.role_grants (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    membership_id uuid NOT NULL,
    role_id uuid NOT NULL,
    scope_object_type text,
    scope_object_id uuid,
    scope_key uuid GENERATED ALWAYS AS (COALESCE(scope_object_id, '00000000-0000-0000-0000-000000000000'::uuid)) STORED,
    kind text DEFAULT 'standard'::text NOT NULL,
    status text DEFAULT 'requested'::text NOT NULL,
    purpose text,
    reason text,
    valid_from timestamp with time zone NOT NULL,
    valid_to timestamp with time zone,
    requested_by uuid NOT NULL,
    requested_at timestamp with time zone DEFAULT now() NOT NULL,
    approved_by uuid,
    approved_at timestamp with time zone,
    second_approver_id uuid,
    revoked_at timestamp with time zone,
    revoked_by uuid,
    revoke_reason text,
    row_version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT approved_has_approver CHECK (((status = ANY (ARRAY['requested'::text, 'rejected'::text])) OR ((approved_by IS NOT NULL) AND (approved_at IS NOT NULL)))),
    CONSTRAINT break_glass_rules CHECK (((kind <> 'break_glass'::text) OR ((purpose IS NOT NULL) AND (valid_to IS NOT NULL) AND (valid_to <= (valid_from + '24:00:00'::interval)) AND ((status = ANY (ARRAY['requested'::text, 'rejected'::text])) OR ((second_approver_id IS NOT NULL) AND (second_approver_id IS DISTINCT FROM approved_by) AND (second_approver_id IS DISTINCT FROM requested_by)))))),
    CONSTRAINT revoked_has_fields CHECK ((((status = 'revoked'::text) = (revoked_at IS NOT NULL)) AND ((status <> 'revoked'::text) OR ((revoked_by IS NOT NULL) AND (revoke_reason IS NOT NULL))))),
    CONSTRAINT role_grants_kind_known CHECK ((kind = ANY (ARRAY['standard'::text, 'delegation'::text, 'break_glass'::text]))),
    CONSTRAINT role_grants_object_pair CHECK (((scope_object_type IS NULL) = (scope_object_id IS NULL))),
    CONSTRAINT role_grants_object_type_known CHECK ((scope_object_type = ANY (ARRAY['course_offering'::text, 'section'::text, 'assessment_delivery'::text, 'exam_sitting'::text]))),
    CONSTRAINT role_grants_purpose_shape CHECK ((((char_length(purpose) >= 1) AND (char_length(purpose) <= 500)) AND (purpose !~ '[[:cntrl:]]'::text))),
    CONSTRAINT role_grants_reason_shape CHECK ((((char_length(reason) >= 1) AND (char_length(reason) <= 500)) AND (reason !~ '[[:cntrl:]]'::text))),
    CONSTRAINT role_grants_revoke_reason_format CHECK ((revoke_reason ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT role_grants_row_version_positive CHECK ((row_version > 0)),
    CONSTRAINT role_grants_status_known CHECK ((status = ANY (ARRAY['requested'::text, 'approved'::text, 'rejected'::text, 'revoked'::text]))),
    CONSTRAINT role_grants_valid_range CHECK (((valid_to IS NULL) OR (valid_to > valid_from)))
);

ALTER TABLE ONLY core.role_grants FORCE ROW LEVEL SECURITY;

ALTER TABLE core.role_grants OWNER TO app_migrator;

--
-- Name: TABLE role_grants; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.role_grants IS 'Role grants with a lifecycle (D16): only approved, unrevoked rows give access. Never deleted.';

--
-- Name: COLUMN role_grants.tenant_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.tenant_id IS 'class=internal';

--
-- Name: COLUMN role_grants.id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.id IS 'class=internal';

--
-- Name: COLUMN role_grants.membership_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.membership_id IS 'class=internal';

--
-- Name: COLUMN role_grants.role_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.role_id IS 'class=internal';

--
-- Name: COLUMN role_grants.scope_object_type; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.scope_object_type IS 'class=internal';

--
-- Name: COLUMN role_grants.scope_object_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.scope_object_id IS 'class=internal';

--
-- Name: COLUMN role_grants.scope_key; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.scope_key IS 'class=internal';

--
-- Name: COLUMN role_grants.kind; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.kind IS 'class=internal';

--
-- Name: COLUMN role_grants.status; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.status IS 'class=internal';

--
-- Name: COLUMN role_grants.purpose; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.purpose IS 'class=internal';

--
-- Name: COLUMN role_grants.reason; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.reason IS 'class=internal';

--
-- Name: COLUMN role_grants.valid_from; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.valid_from IS 'class=internal';

--
-- Name: COLUMN role_grants.valid_to; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.valid_to IS 'class=internal';

--
-- Name: COLUMN role_grants.requested_by; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.requested_by IS 'class=internal';

--
-- Name: COLUMN role_grants.requested_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.requested_at IS 'class=internal';

--
-- Name: COLUMN role_grants.approved_by; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.approved_by IS 'class=internal';

--
-- Name: COLUMN role_grants.approved_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.approved_at IS 'class=internal';

--
-- Name: COLUMN role_grants.second_approver_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.second_approver_id IS 'class=internal';

--
-- Name: COLUMN role_grants.revoked_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.revoked_at IS 'class=internal';

--
-- Name: COLUMN role_grants.revoked_by; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.revoked_by IS 'class=internal';

--
-- Name: COLUMN role_grants.revoke_reason; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.revoke_reason IS 'class=internal';

--
-- Name: COLUMN role_grants.row_version; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.row_version IS 'class=internal';

--
-- Name: COLUMN role_grants.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.created_at IS 'class=internal';

--
-- Name: COLUMN role_grants.updated_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grants.updated_at IS 'class=internal';

--
-- Name: roles; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.roles (
    id uuid NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    scope_level text NOT NULL,
    object_scope_type text,
    inherits_down boolean DEFAULT false NOT NULL,
    allows_global_scope boolean DEFAULT false NOT NULL,
    requires_mfa boolean DEFAULT true NOT NULL,
    is_privileged boolean DEFAULT false NOT NULL,
    requires_approval boolean DEFAULT false NOT NULL,
    max_grant_days integer,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    grant_needs_second_approver boolean DEFAULT false NOT NULL,
    CONSTRAINT roles_code_format CHECK ((code ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT roles_description_shape CHECK ((char_length(description) <= 2000)),
    CONSTRAINT roles_global_needs_inherit CHECK (((NOT allows_global_scope) OR (inherits_down AND (scope_level = 'hq'::text) AND (object_scope_type IS NULL)))),
    CONSTRAINT roles_max_grant_days_positive CHECK (((max_grant_days >= 1) AND (max_grant_days <= 3660))),
    CONSTRAINT roles_name_shape CHECK ((((char_length(name) >= 1) AND (char_length(name) <= 200)) AND (name !~ '[[:cntrl:]]'::text))),
    CONSTRAINT roles_object_scope_known CHECK ((object_scope_type = ANY (ARRAY['course_offering'::text, 'section'::text, 'assessment_delivery'::text, 'exam_sitting'::text]))),
    CONSTRAINT roles_platform_admin_not_global CHECK (((code <> 'platform_admin'::text) OR (NOT allows_global_scope))),
    CONSTRAINT roles_privileged_needs_mfa CHECK (((NOT is_privileged) OR requires_mfa)),
    CONSTRAINT roles_scope_level_known CHECK ((scope_level = ANY (ARRAY['hq'::text, 'region'::text, 'country'::text, 'franchise'::text, 'centre'::text, 'self'::text]))),
    CONSTRAINT roles_second_approver_privileged CHECK (((NOT grant_needs_second_approver) OR is_privileged)),
    CONSTRAINT roles_status_known CHECK ((status = ANY (ARRAY['active'::text, 'retired'::text])))
);

ALTER TABLE core.roles OWNER TO app_migrator;

--
-- Name: TABLE roles; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.roles IS 'Role catalog (D16, kind R): HQ-defined, synced by app_refdata_sync.';

--
-- Name: COLUMN roles.id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.roles.id IS 'class=public';

--
-- Name: COLUMN roles.code; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.roles.code IS 'class=public';

--
-- Name: COLUMN roles.name; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.roles.name IS 'class=public';

--
-- Name: COLUMN roles.description; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.roles.description IS 'class=public';

--
-- Name: COLUMN roles.scope_level; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.roles.scope_level IS 'class=public';

--
-- Name: COLUMN roles.object_scope_type; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.roles.object_scope_type IS 'class=public';

--
-- Name: COLUMN roles.inherits_down; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.roles.inherits_down IS 'class=public';

--
-- Name: COLUMN roles.allows_global_scope; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.roles.allows_global_scope IS 'class=internal';

--
-- Name: COLUMN roles.requires_mfa; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.roles.requires_mfa IS 'class=public';

--
-- Name: COLUMN roles.is_privileged; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.roles.is_privileged IS 'class=internal';

--
-- Name: COLUMN roles.requires_approval; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.roles.requires_approval IS 'class=internal';

--
-- Name: COLUMN roles.max_grant_days; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.roles.max_grant_days IS 'class=internal';

--
-- Name: COLUMN roles.status; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.roles.status IS 'class=public';

--
-- Name: COLUMN roles.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.roles.created_at IS 'class=internal';

--
-- Name: COLUMN roles.updated_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.roles.updated_at IS 'class=internal';

--
-- Name: COLUMN roles.grant_needs_second_approver; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.roles.grant_needs_second_approver IS 'class=internal';

--
-- Name: authentication_level_for(uuid); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.authentication_level_for(p_person_id uuid) RETURNS text
    LANGUAGE sql STABLE
    RETURN (SELECT CASE WHEN bool_or(((r.scope_level = 'hq'::text) AND r.is_privileged)) THEN 'phishing_resistant'::text WHEN bool_or(r.requires_mfa) THEN 'mfa'::text ELSE 'password'::text END AS "case" FROM ((core.role_grants g JOIN core.memberships m ON (((m.tenant_id = g.tenant_id) AND (m.id = g.membership_id)))) JOIN core.roles r ON ((r.id = g.role_id))) WHERE ((m.person_id = authentication_level_for.p_person_id) AND (m.status = 'active'::text) AND (m.valid_from <= now()) AND ((m.valid_to IS NULL) OR (m.valid_to > now())) AND (g.status = 'approved'::text) AND (g.revoked_at IS NULL) AND ((g.valid_to IS NULL) OR (g.valid_to > now()))));

ALTER FUNCTION core.authentication_level_for(p_person_id uuid) OWNER TO app_migrator;

--
-- Name: FUNCTION authentication_level_for(p_person_id uuid); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.authentication_level_for(p_person_id uuid) IS 'Sign-in strength a person needs from their current grants (IDN-1, decision log 2026-12-17).';

--
-- Name: authz_grant_facts(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.authz_grant_facts(p_person_id uuid) RETURNS TABLE(grant_id uuid, person_id uuid, tenant_id uuid, kind text, inherits_down boolean, scope_object_type text, scope_object_id uuid, valid_from timestamp with time zone, valid_until timestamp with time zone, permissions text[])
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RETURN QUERY
    SELECT g.id, m.person_id, g.tenant_id, g.kind, r.inherits_down,
           g.scope_object_type, g.scope_object_id,
           GREATEST(g.valid_from, m.valid_from),
           -- LEAST ignores NULL: an open grant in an ending membership ends with it.
           LEAST(g.valid_to, m.valid_to),
           coalesce((SELECT pg_catalog.array_agg(rp.permission_code ORDER BY rp.permission_code)
                       FROM core.role_permissions rp
                      WHERE rp.role_id = r.id), '{}'::text[])
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      JOIN core.roles r ON r.id = g.role_id
     WHERE (p_person_id IS NULL OR m.person_id = p_person_id)
       AND g.status = 'approved'
       AND g.revoked_at IS NULL
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
       AND m.status = 'active'
       AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
       AND r.status = 'active'
     ORDER BY g.id;
END
$$;

ALTER FUNCTION core.authz_grant_facts(p_person_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION authz_grant_facts(p_person_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.authz_grant_facts(p_person_id uuid) IS 'Grants that give access, for the OpenFGA tuple sync (D16, task 13). IDs, codes and times only.';

--
-- Name: authz_role_holders(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.authz_role_holders(p_role_id uuid) RETURNS TABLE(person_id uuid)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RETURN QUERY
    SELECT DISTINCT m.person_id
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
     WHERE g.role_id = p_role_id
       AND g.status = 'approved'
       AND g.revoked_at IS NULL
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
     ORDER BY m.person_id;
END
$$;

ALTER FUNCTION core.authz_role_holders(p_role_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION authz_role_holders(p_role_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.authz_role_holders(p_role_id uuid) IS 'Persons holding a role, for the OpenFGA re-sync after a catalog change (D16, task 13). IDs only.';

--
-- Name: authz_tenant_edges(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.authz_tenant_edges(p_tenant_id uuid) RETURNS TABLE(parent_id uuid, child_id uuid)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RETURN QUERY
    SELECT c.ancestor_id, c.descendant_id
      FROM core.tenant_closure c
     WHERE c.depth = 1
       AND (p_tenant_id IS NULL OR c.descendant_id = p_tenant_id)
     ORDER BY c.descendant_id;
END
$$;

ALTER FUNCTION core.authz_tenant_edges(p_tenant_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION authz_tenant_edges(p_tenant_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.authz_tenant_edges(p_tenant_id uuid) IS 'Parent edges of the current tenant tree, for the OpenFGA tuple sync (D16, task 13).';

--
-- Name: privileged_removal_requests; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.privileged_removal_requests (
    id uuid DEFAULT app.uuidv7() NOT NULL,
    person_id uuid NOT NULL,
    requested_by uuid NOT NULL,
    reason_code text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    decided_by uuid,
    decided_at timestamp with time zone,
    decision_reason text,
    decided_xid xid8,
    suspension_needs_confirmation boolean DEFAULT false CONSTRAINT privileged_removal_requests_suspension_needs_confirmat_not_null NOT NULL,
    suspension_confirmed_by uuid,
    suspension_confirmed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT privileged_removal_requests_confirmation CHECK ((((NOT suspension_needs_confirmation) OR (reason_code = 'suspected_takeover'::text)) AND ((suspension_confirmed_by IS NULL) = (suspension_confirmed_at IS NULL)) AND ((suspension_confirmed_at IS NULL) OR suspension_needs_confirmation) AND ((suspension_confirmed_by IS NULL) OR ((suspension_confirmed_by <> requested_by) AND (suspension_confirmed_by <> person_id))))),
    CONSTRAINT privileged_removal_requests_decided CHECK ((((status = ANY (ARRAY['approved'::text, 'rejected'::text])) = (decided_at IS NOT NULL)) AND ((status <> 'approved'::text) OR (decided_by IS NOT NULL)) AND ((status <> 'rejected'::text) OR (decided_by IS NOT NULL) OR (decision_reason IS NOT NULL)))),
    CONSTRAINT privileged_removal_requests_decider CHECK (((decided_by IS NULL) OR ((decided_by <> requested_by) AND (decided_by <> person_id)))),
    CONSTRAINT privileged_removal_requests_decision_reason_known CHECK ((decision_reason = 'requester_removed'::text)),
    CONSTRAINT privileged_removal_requests_reason_format CHECK ((reason_code ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT privileged_removal_requests_status_known CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'expired'::text]))),
    CONSTRAINT privileged_removal_requests_two_people CHECK ((requested_by <> person_id)),
    CONSTRAINT privileged_removal_requests_xid CHECK (((status = 'approved'::text) = (decided_xid IS NOT NULL)))
);

ALTER TABLE core.privileged_removal_requests OWNER TO app_migrator;

--
-- Name: TABLE privileged_removal_requests; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.privileged_removal_requests IS 'Two-person removal of HQ privileged holders (Milestone 1 task 4): written only by fn_core_identity functions.';

--
-- Name: COLUMN privileged_removal_requests.id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.privileged_removal_requests.id IS 'class=internal';

--
-- Name: COLUMN privileged_removal_requests.person_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.privileged_removal_requests.person_id IS 'class=internal';

--
-- Name: COLUMN privileged_removal_requests.requested_by; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.privileged_removal_requests.requested_by IS 'class=internal';

--
-- Name: COLUMN privileged_removal_requests.reason_code; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.privileged_removal_requests.reason_code IS 'class=internal';

--
-- Name: COLUMN privileged_removal_requests.status; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.privileged_removal_requests.status IS 'class=internal';

--
-- Name: COLUMN privileged_removal_requests.expires_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.privileged_removal_requests.expires_at IS 'class=internal';

--
-- Name: COLUMN privileged_removal_requests.decided_by; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.privileged_removal_requests.decided_by IS 'class=internal';

--
-- Name: COLUMN privileged_removal_requests.decided_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.privileged_removal_requests.decided_at IS 'class=internal';

--
-- Name: COLUMN privileged_removal_requests.decision_reason; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.privileged_removal_requests.decision_reason IS 'class=internal';

--
-- Name: COLUMN privileged_removal_requests.decided_xid; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.privileged_removal_requests.decided_xid IS 'class=internal';

--
-- Name: COLUMN privileged_removal_requests.suspension_needs_confirmation; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.privileged_removal_requests.suspension_needs_confirmation IS 'class=internal';

--
-- Name: COLUMN privileged_removal_requests.suspension_confirmed_by; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.privileged_removal_requests.suspension_confirmed_by IS 'class=internal';

--
-- Name: COLUMN privileged_removal_requests.suspension_confirmed_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.privileged_removal_requests.suspension_confirmed_at IS 'class=internal';

--
-- Name: COLUMN privileged_removal_requests.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.privileged_removal_requests.created_at IS 'class=internal';

--
-- Name: privileged_grants_suspended(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.privileged_grants_suspended(p_person_id uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (EXISTS (SELECT 1 FROM core.privileged_removal_requests r WHERE ((r.person_id = privileged_grants_suspended.p_person_id) AND (r.status = 'pending'::text) AND (r.reason_code = 'suspected_takeover'::text) AND (r.expires_at > now()) AND ((NOT r.suspension_needs_confirmation) OR (r.suspension_confirmed_at IS NOT NULL)))));

ALTER FUNCTION core.privileged_grants_suspended(p_person_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION privileged_grants_suspended(p_person_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.privileged_grants_suspended(p_person_id uuid) IS 'True while a (confirmed) suspected-takeover removal of the person is pending: their non-learner grants give no authority (Milestone 1 task 4, S4).';

--
-- Name: role_grantability; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.role_grantability (
    grantor_role_id uuid NOT NULL,
    grantable_role_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE core.role_grantability OWNER TO app_migrator;

--
-- Name: TABLE role_grantability; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.role_grantability IS 'Which role may grant which role (D16, kind R); replaces the v1 uuid[] array.';

--
-- Name: COLUMN role_grantability.grantor_role_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grantability.grantor_role_id IS 'class=public';

--
-- Name: COLUMN role_grantability.grantable_role_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grantability.grantable_role_id IS 'class=public';

--
-- Name: COLUMN role_grantability.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_grantability.created_at IS 'class=internal';

--
-- Name: tenant_closure; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.tenant_closure (
    ancestor_id uuid NOT NULL,
    descendant_id uuid NOT NULL,
    depth integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tenant_closure_depth_positive CHECK ((depth >= 0)),
    CONSTRAINT tenant_closure_self_at_zero CHECK (((depth = 0) = (ancestor_id = descendant_id)))
);

ALTER TABLE core.tenant_closure OWNER TO app_migrator;

--
-- Name: TABLE tenant_closure; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.tenant_closure IS 'Current tenant tree (D13). Scope-defining: written only by fn_core_tenancy.';

--
-- Name: COLUMN tenant_closure.ancestor_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_closure.ancestor_id IS 'class=internal';

--
-- Name: COLUMN tenant_closure.descendant_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_closure.descendant_id IS 'class=internal';

--
-- Name: COLUMN tenant_closure.depth; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_closure.depth IS 'class=internal';

--
-- Name: COLUMN tenant_closure.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_closure.created_at IS 'class=internal';

--
-- Name: can_grant_role(uuid, uuid, uuid); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.can_grant_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid) RETURNS boolean
    LANGUAGE sql STABLE
    RETURN (EXISTS (SELECT 1 FROM (((core.role_grants g JOIN core.memberships m ON (((m.tenant_id = g.tenant_id) AND (m.id = g.membership_id)))) JOIN core.roles gr ON ((gr.id = g.role_id))) JOIN core.role_grantability x ON (((x.grantor_role_id = g.role_id) AND (x.grantable_role_id = can_grant_role.p_role_id)))) WHERE ((m.person_id = can_grant_role.p_person_id) AND (m.status = 'active'::text) AND (m.valid_from <= now()) AND ((m.valid_to IS NULL) OR (m.valid_to > now())) AND (g.status = 'approved'::text) AND (g.revoked_at IS NULL) AND (g.valid_from <= now()) AND ((g.valid_to IS NULL) OR (g.valid_to > now())) AND (g.scope_object_id IS NULL) AND (gr.status = 'active'::text) AND (NOT ((gr.scope_level <> 'self'::text) AND core.privileged_grants_suspended(can_grant_role.p_person_id))) AND ((g.tenant_id = can_grant_role.p_tenant_id) OR (gr.inherits_down AND (g.kind <> 'break_glass'::text) AND (EXISTS (SELECT 1 FROM core.tenant_closure c WHERE ((c.ancestor_id = g.tenant_id) AND (c.descendant_id = can_grant_role.p_tenant_id)))))))));

ALTER FUNCTION core.can_grant_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid) OWNER TO app_migrator;

--
-- Name: FUNCTION can_grant_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.can_grant_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid) IS 'Grantability (D16, 4.4): a current grant of a grantor role on the tenant or an ancestor.';

--
-- Name: role_removability; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.role_removability (
    remover_role_id uuid NOT NULL,
    removable_role_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE core.role_removability OWNER TO app_migrator;

--
-- Name: TABLE role_removability; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.role_removability IS 'Which role may remove holders of which role (target protection, R3-3; kind R).';

--
-- Name: COLUMN role_removability.remover_role_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_removability.remover_role_id IS 'class=public';

--
-- Name: COLUMN role_removability.removable_role_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_removability.removable_role_id IS 'class=public';

--
-- Name: COLUMN role_removability.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_removability.created_at IS 'class=internal';

--
-- Name: can_remove_role(uuid, uuid, uuid); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.can_remove_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid) RETURNS boolean
    LANGUAGE sql STABLE
    RETURN (EXISTS (SELECT 1 FROM (((core.role_grants g JOIN core.memberships m ON (((m.tenant_id = g.tenant_id) AND (m.id = g.membership_id)))) JOIN core.roles gr ON ((gr.id = g.role_id))) JOIN core.role_removability x ON (((x.remover_role_id = g.role_id) AND (x.removable_role_id = can_remove_role.p_role_id)))) WHERE ((m.person_id = can_remove_role.p_person_id) AND (m.status = 'active'::text) AND (m.valid_from <= now()) AND ((m.valid_to IS NULL) OR (m.valid_to > now())) AND (g.status = 'approved'::text) AND (g.revoked_at IS NULL) AND (g.valid_from <= now()) AND ((g.valid_to IS NULL) OR (g.valid_to > now())) AND (g.scope_object_id IS NULL) AND (gr.status = 'active'::text) AND (NOT ((gr.scope_level <> 'self'::text) AND core.privileged_grants_suspended(can_remove_role.p_person_id))) AND ((g.tenant_id = can_remove_role.p_tenant_id) OR (gr.inherits_down AND (g.kind <> 'break_glass'::text) AND (EXISTS (SELECT 1 FROM core.tenant_closure c WHERE ((c.ancestor_id = g.tenant_id) AND (c.descendant_id = can_remove_role.p_tenant_id)))))))));

ALTER FUNCTION core.can_remove_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid) OWNER TO app_migrator;

--
-- Name: FUNCTION can_remove_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.can_remove_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid) IS 'Removability (R3-3): a current grant of a remover role on the tenant or an ancestor.';

--
-- Name: check_file_change(); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.check_file_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'awaiting_upload' OR NEW.scan_status <> 'pending'
       OR NEW.rejection_reason IS NOT NULL OR NEW.s3_version_id IS NOT NULL
       OR NEW.uploaded_at IS NOT NULL OR NEW.scanned_at IS NOT NULL THEN
      RAISE EXCEPTION 'core.file_start: a file starts awaiting its upload, not scanned'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.purpose IS DISTINCT FROM OLD.purpose
     OR NEW.module IS DISTINCT FROM OLD.module
     OR NEW.owner_person_id IS DISTINCT FROM OLD.owner_person_id
     OR NEW.sha256 IS DISTINCT FROM OLD.sha256
     OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes
     OR NEW.content_type IS DISTINCT FROM OLD.content_type
     OR NEW.classification IS DISTINCT FROM OLD.classification
     OR NEW.retention_category IS DISTINCT FROM OLD.retention_category
     OR NEW.uploaded_by IS DISTINCT FROM OLD.uploaded_by
     OR NEW.upload_expires_at IS DISTINCT FROM OLD.upload_expires_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'core.file_fixed: what was declared for a file never changes'
      USING ERRCODE = '23514';
  END IF;
  IF OLD.status IN ('available', 'rejected') THEN
    RAISE EXCEPTION 'core.file_final: a % file never changes', OLD.status
      USING ERRCODE = '23514';
  END IF;
  IF NOT (
       (OLD.status = 'awaiting_upload' AND NEW.status = 'uploaded')
    OR (OLD.status = 'uploaded' AND NEW.status IN ('available', 'rejected'))
  ) THEN
    RAISE EXCEPTION 'core.file_transition: % -> % is not allowed', OLD.status, NEW.status
      USING ERRCODE = '23514';
  END IF;
  -- The scan result, version and times are written once, with the final step.
  IF NEW.status = 'uploaded' AND (NEW.scan_status <> 'pending' OR NEW.s3_version_id IS NOT NULL
                                  OR NEW.scanned_at IS NOT NULL) THEN
    RAISE EXCEPTION 'core.file_scan_early: a file is checked only after its upload'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status <> 'uploaded' AND NEW.uploaded_at IS DISTINCT FROM OLD.uploaded_at THEN
    RAISE EXCEPTION 'core.file_fixed: the upload time never changes'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION core.check_file_change() OWNER TO app_migrator;

--
-- Name: FUNCTION check_file_change(); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.check_file_change() IS 'BEFORE INSERT OR UPDATE trigger: the file status steps (Milestone 1 task 6).';

--
-- Name: confirm_privileged_removal_suspension(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.confirm_privileged_removal_suspension(p_request_id uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_me uuid := app.person_id();
  v_hq uuid := app.hq_tenant_id();
  v_request core.privileged_removal_requests%ROWTYPE;
  v_refusal text;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 12);
  SELECT * INTO v_request FROM core.privileged_removal_requests r
   WHERE r.id = p_request_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.removal_not_found: no removal request with this id' USING ERRCODE = '22023';
  END IF;
  v_refusal := core.privileged_removal_refusal(v_me, p_request_id);
  IF v_refusal IS NOT NULL THEN
    RAISE EXCEPTION '%: the caller may not decide this removal', v_refusal USING ERRCODE = '42501';
  END IF;
  IF v_request.status <> 'pending' THEN
    RAISE EXCEPTION 'core.removal_not_pending: the request was already decided' USING ERRCODE = '55000';
  END IF;
  IF v_request.expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'core.removal_expired: the request has expired' USING ERRCODE = '55000';
  END IF;
  IF NOT v_request.suspension_needs_confirmation OR v_request.suspension_confirmed_at IS NOT NULL THEN
    RAISE EXCEPTION 'core.removal_suspension_not_pending: no suspension waits for confirmation'
      USING ERRCODE = '55000';
  END IF;
  UPDATE core.privileged_removal_requests r
     SET suspension_confirmed_by = v_me, suspension_confirmed_at = pg_catalog.now()
   WHERE r.id = p_request_id;
  -- Signed out again: a session started since the request ends now too
  -- (review round 3, R2-N2).
  UPDATE core.accounts a
     SET tokens_revoked_before = pg_catalog.now(), row_version = a.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE a.person_id = v_request.person_id;
  PERFORM core.write_identity_audit(v_hq, 'account_change', 'core.account.tokens_revoked',
                                    'core.person', v_request.person_id, v_request.person_id,
                                    'suspension_confirmed');
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id, severity)
  VALUES (v_hq, pg_catalog.now(), 1, 'account_change',
          'core.privileged_removal.suspension_confirmed', 'success', 'suspected_takeover',
          'person', v_me, 'core.privileged_removal_request', p_request_id, v_hq,
          v_request.person_id, 'high');
  RETURN v_request.person_id;
END
$$;

ALTER FUNCTION core.confirm_privileged_removal_suspension(p_request_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION confirm_privileged_removal_suspension(p_request_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.confirm_privileged_removal_suspension(p_request_id uuid) IS 'Second-approver confirmation of the suspension of a suspected takeover of an approver (Milestone 1 task 4).';

--
-- Name: consume_offboarding_request(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.consume_offboarding_request(p_request_id uuid) RETURNS TABLE(person_id_out uuid, reason_code_out text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_request core.offboarding_requests%ROWTYPE;
BEGIN
  SELECT * INTO v_request FROM core.offboarding_requests r
   WHERE r.id = p_request_id
     FOR UPDATE;
  IF NOT FOUND OR v_request.status <> 'pending' THEN
    RAISE EXCEPTION 'core.request_not_pending: no pending offboarding request with this id'
      USING ERRCODE = '22023';
  END IF;
  IF app.person_id() IS DISTINCT FROM v_request.actor_person_id THEN
    RAISE EXCEPTION 'core.request_actor_mismatch: the request runs only as the person who asked'
      USING ERRCODE = '42501';
  END IF;
  UPDATE core.offboarding_requests r
     SET status = 'consumed', consumed_xid = pg_catalog.pg_current_xact_id(),
         consumed_at = pg_catalog.now()
   WHERE r.id = p_request_id;
  person_id_out := v_request.person_id;
  reason_code_out := v_request.reason_code;
  RETURN NEXT;
END
$$;

ALTER FUNCTION core.consume_offboarding_request(p_request_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION consume_offboarding_request(p_request_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.consume_offboarding_request(p_request_id uuid) IS 'Consumes an offboarding request as its actor, in the transaction that offboards (R2-S3).';

--
-- Name: create_staff_person(uuid, text, text, bytea, integer, uuid, bytea, bytea, bytea, bytea, bytea, bytea, integer, timestamp with time zone); Type: FUNCTION; Schema: core; Owner: fn_core_memberships
--

CREATE FUNCTION core.create_staff_person(p_tenant_id uuid, p_kind text, p_title text, p_identity_hmac bytea, p_identity_hmac_key_version integer, p_dek_id uuid, p_given_name_enc bytea, p_family_name_enc bytea, p_email_enc bytea, p_email_hmac bytea, p_phone_enc bytea, p_phone_hmac bytea, p_hmac_key_version integer, p_valid_to timestamp with time zone) RETURNS TABLE(new_person_id uuid, new_membership_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_me uuid := app.person_id();
  v_person uuid := app.uuidv7();
  v_membership uuid := app.uuidv7();
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  IF NOT core.has_permission(v_me, p_tenant_id, 'core.membership.manage')
     OR (p_kind = 'owner'
         AND NOT core.has_permission(v_me, app.hq_tenant_id(), 'core.membership.manage')) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not create staff here'
      USING ERRCODE = '42501';
  END IF;
  INSERT INTO core.persons (id, identity_hmac, identity_hmac_key_version)
  VALUES (v_person, p_identity_hmac, p_identity_hmac_key_version);
  INSERT INTO core.person_pii (person_id, dek_id, given_name_enc, family_name_enc, email_enc,
                               email_hmac, phone_enc, phone_hmac, hmac_key_version)
  VALUES (v_person, p_dek_id, p_given_name_enc, p_family_name_enc, p_email_enc, p_email_hmac,
          p_phone_enc, p_phone_hmac, p_hmac_key_version);
  INSERT INTO core.memberships (tenant_id, id, person_id, kind, title, origin, valid_from,
                                valid_to, status)
  VALUES (p_tenant_id, v_membership, v_person, p_kind, p_title, 'new_person', pg_catalog.now(),
          p_valid_to, 'active');
  PERFORM core.apply_person_link(p_tenant_id, v_person, 'staff', v_membership, NULL, NULL, NULL);
  PERFORM core.write_identity_audit(p_tenant_id, 'admin', 'core.membership.created',
                                    'core.membership', v_membership, v_person, 'new_person');
  new_person_id := v_person;
  new_membership_id := v_membership;
  RETURN NEXT;
END
$$;

ALTER FUNCTION core.create_staff_person(p_tenant_id uuid, p_kind text, p_title text, p_identity_hmac bytea, p_identity_hmac_key_version integer, p_dek_id uuid, p_given_name_enc bytea, p_family_name_enc bytea, p_email_enc bytea, p_email_hmac bytea, p_phone_enc bytea, p_phone_hmac bytea, p_hmac_key_version integer, p_valid_to timestamp with time zone) OWNER TO fn_core_memberships;

--
-- Name: FUNCTION create_staff_person(p_tenant_id uuid, p_kind text, p_title text, p_identity_hmac bytea, p_identity_hmac_key_version integer, p_dek_id uuid, p_given_name_enc bytea, p_family_name_enc bytea, p_email_enc bytea, p_email_hmac bytea, p_phone_enc bytea, p_phone_hmac bytea, p_hmac_key_version integer, p_valid_to timestamp with time zone); Type: COMMENT; Schema: core; Owner: fn_core_memberships
--

COMMENT ON FUNCTION core.create_staff_person(p_tenant_id uuid, p_kind text, p_title text, p_identity_hmac bytea, p_identity_hmac_key_version integer, p_dek_id uuid, p_given_name_enc bytea, p_family_name_enc bytea, p_email_enc bytea, p_email_hmac bytea, p_phone_enc bytea, p_phone_hmac bytea, p_hmac_key_version integer, p_valid_to timestamp with time zone) IS 'Creates a new staff person with their membership in one call (2.19.3, core.membership.manage).';

--
-- Name: create_tenant(text, uuid, text, text, uuid, text, text, text); Type: FUNCTION; Schema: core; Owner: fn_core_tenancy
--

CREATE FUNCTION core.create_tenant(p_type text, p_parent_id uuid, p_name text, p_source_type text, p_source_id uuid, p_legal_name text, p_country_code text, p_timezone text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_parent core.tenants%ROWTYPE;
  v_id uuid;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'core.create_tenant() runs only in READ COMMITTED'
      USING ERRCODE = '25001';
  END IF;
  -- Two-key form: the IVU namespace and the tree key (apps/api/AGENTS.md,
  -- platform/db/advisory-locks.ts), so no other lock can collide with it.
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 1);

  -- Scope first, so an out-of-scope parent and a missing one look the same
  -- (threat model PG-8).
  IF p_parent_id IS NULL
     OR NOT (p_parent_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'parent tenant is not in the caller''s scope' USING ERRCODE = '42501';
  END IF;

  IF p_type IS NULL OR p_type NOT IN ('region', 'country', 'master_franchise', 'franchise', 'centre') THEN
    RAISE EXCEPTION 'tenant type % cannot be created', p_type USING ERRCODE = '22023';
  END IF;
  IF p_type IN ('region', 'country') THEN
    -- Regions and countries: only on the HQ pool, never from a source (D13).
    IF NOT app.scope_all() THEN
      RAISE EXCEPTION 'only HQ with all-tenant scope may create a % tenant', p_type
        USING ERRCODE = '42501';
    END IF;
    IF p_source_type IS NOT NULL OR p_source_id IS NOT NULL THEN
      RAISE EXCEPTION 'a % tenant has no source', p_type USING ERRCODE = '22023';
    END IF;
  ELSE
    RAISE EXCEPTION 'a % tenant needs an approved source, which the franchise module adds', p_type
      USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_parent FROM core.tenants t WHERE t.id = p_parent_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'parent tenant is not in the caller''s scope' USING ERRCODE = '42501';
  END IF;
  IF v_parent.status <> 'active' THEN
    RAISE EXCEPTION 'the parent tenant is not active' USING ERRCODE = '22023';
  END IF;
  IF NOT core.tenant_parent_type_allowed(p_type, v_parent.type) THEN
    RAISE EXCEPTION 'a % tenant cannot sit under a % tenant', p_type, v_parent.type
      USING ERRCODE = '22023';
  END IF;
  IF p_country_code IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ref.countries c WHERE c.code = p_country_code
  ) THEN
    RAISE EXCEPTION 'unknown country code' USING ERRCODE = '22023';
  END IF;
  IF p_timezone IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = p_timezone
  ) THEN
    RAISE EXCEPTION 'unknown time zone' USING ERRCODE = '22023';
  END IF;

  -- A new tenant lives in its parent's cell; moving cells is a transfer job (D23).
  INSERT INTO core.tenants (type, name, legal_name, country_code, home_cell, timezone, status,
                            source_type, source_id)
  VALUES (p_type, p_name, p_legal_name, p_country_code, v_parent.home_cell, p_timezone, 'active',
          p_source_type, p_source_id)
  RETURNING id INTO v_id;

  INSERT INTO core.tenant_parents (tenant_id, valid_from, parent_id)
  VALUES (v_id, pg_catalog.now(), p_parent_id);

  INSERT INTO core.tenant_closure (ancestor_id, descendant_id, depth)
  SELECT v_id, v_id, 0
  UNION ALL
  SELECT c.ancestor_id, v_id, c.depth + 1
    FROM core.tenant_closure c
   WHERE c.descendant_id = p_parent_id;

  RETURN v_id;
END
$$;

ALTER FUNCTION core.create_tenant(p_type text, p_parent_id uuid, p_name text, p_source_type text, p_source_id uuid, p_legal_name text, p_country_code text, p_timezone text) OWNER TO fn_core_tenancy;

--
-- Name: FUNCTION create_tenant(p_type text, p_parent_id uuid, p_name text, p_source_type text, p_source_id uuid, p_legal_name text, p_country_code text, p_timezone text); Type: COMMENT; Schema: core; Owner: fn_core_tenancy
--

COMMENT ON FUNCTION core.create_tenant(p_type text, p_parent_id uuid, p_name text, p_source_type text, p_source_id uuid, p_legal_name text, p_country_code text, p_timezone text) IS 'The only way to create a tenant (D13): scope, type and parent checks under the tree lock.';

--
-- Name: drop_published_outbox_partitions(interval, integer); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.drop_published_outbox_partitions(p_keep interval, p_limit integer) RETURNS TABLE(dropped integer, skipped integer)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET lock_timeout TO '200ms'
    AS $$
DECLARE
  part record;
  upper_id uuid;
  upper_time timestamptz;
  pending boolean;
  attempt integer;
  locked boolean;
  busy boolean := false;
BEGIN
  dropped := 0;
  skipped := 0;
  IF p_keep IS NULL OR p_keep < interval '1 day' THEN
    RAISE EXCEPTION 'outbox.keep_too_short: keep outbox partitions for at least 1 day'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION 'outbox.drop_limit: drop 1 to 100 partitions per call'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR part IN
    SELECT i.inhrelid::regclass AS child,
           pg_catalog.pg_get_expr(c.relpartbound, c.oid) AS bound
      FROM pg_catalog.pg_inherits i
      JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = 'core.outbox'::regclass
     ORDER BY 1
  LOOP
    EXIT WHEN dropped >= p_limit;
    upper_id := pg_catalog.substring(part.bound, 'TO \(''([0-9a-f-]{36})''\)')::uuid;
    -- pg_partman's bounds are not version-7 UUIDs (uuid_extract_timestamp
    -- returns NULL for them), so the time is read from the first 48 bits.
    upper_time := pg_catalog.to_timestamp(
      ('x' || pg_catalog.substr(pg_catalog.replace(upper_id::text, '-', ''), 1, 12))::bit(48)::bigint
      / 1000.0);
    -- Fail closed: a bound that cannot be read keeps its partition.
    CONTINUE WHEN (upper_time <= pg_catalog.now() - p_keep) IS NOT TRUE;
    IF busy THEN
      skipped := skipped + 1;
      CONTINUE;
    END IF;
    locked := false;
    FOR attempt IN 1..3 LOOP
      BEGIN
        LOCK TABLE core.outbox IN ACCESS EXCLUSIVE MODE;
        EXECUTE pg_catalog.format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE', part.child);
        locked := true;
        EXECUTE pg_catalog.format(
          'SELECT EXISTS (SELECT 1 FROM %s o
                           WHERE NOT EXISTS (SELECT 1 FROM core.outbox_relay_state)
                              OR EXISTS (SELECT 1 FROM core.outbox_relay_state s
                                          WHERE (o.writer_xid, o.id) > (s.last_xid, s.last_id)))',
          part.child) INTO pending;
        IF NOT pending THEN
          EXECUTE pg_catalog.format('DROP TABLE %s', part.child);
          dropped := dropped + 1;
        END IF;
        EXIT;
      EXCEPTION WHEN lock_not_available THEN
        -- Busy: release (the block rolls back) and try again.
        NULL;
      END;
    END LOOP;
    IF NOT locked THEN
      skipped := skipped + 1;
      busy := true;
    END IF;
  END LOOP;
  RETURN NEXT;
END
$$;

ALTER FUNCTION core.drop_published_outbox_partitions(p_keep interval, p_limit integer) OWNER TO app_migrator;

--
-- Name: FUNCTION drop_published_outbox_partitions(p_keep interval, p_limit integer); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.drop_published_outbox_partitions(p_keep interval, p_limit integer) IS 'Drops up to p_limit core.outbox partitions older than p_keep whose rows every relay has published (D10); counts partitions skipped on busy locks.';

--
-- Name: end_membership(uuid, uuid, text); Type: FUNCTION; Schema: core; Owner: fn_core_memberships
--

CREATE FUNCTION core.end_membership(p_tenant_id uuid, p_membership_id uuid, p_reason_code text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_me uuid := app.person_id();
  v_person uuid;
  v_kind text;
  v_revoked uuid;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_id IS NULL
     OR NOT (core.has_permission(v_me, p_tenant_id, 'core.membership.manage')
             OR core.has_permission(v_me, p_tenant_id, 'core.person.offboard')) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not end memberships here'
      USING ERRCODE = '42501';
  END IF;
  -- FOR UPDATE: the role-grant guard's FOR KEY SHARE waits, so no grant is
  -- approved on this membership while it ends (R3-8).
  SELECT m.person_id, m.kind INTO v_person, v_kind
    FROM core.memberships m
   WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id AND m.status <> 'ended'
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.membership_not_found: no live membership with this id' USING ERRCODE = '22023';
  END IF;
  -- An owner membership needs the HQ permission, as inviting one does
  -- (review round 2, P2-1).
  IF v_kind = 'owner'
     AND NOT (core.has_permission(v_me, app.hq_tenant_id(), 'core.membership.manage')
              OR core.has_permission(v_me, app.hq_tenant_id(), 'core.person.offboard')) THEN
    RAISE EXCEPTION 'core.permission_denied: an owner membership needs the HQ permission'
      USING ERRCODE = '42501';
  END IF;
  -- Only the grants of THIS membership matter (R3-1): a franchise may end
  -- its own membership of a person who holds roles elsewhere.
  IF EXISTS (SELECT 1 FROM core.role_grants g
              WHERE g.tenant_id = p_tenant_id AND g.membership_id = p_membership_id
                AND g.status = 'approved' AND g.revoked_at IS NULL
                AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
                AND NOT core.can_remove_role(v_me, g.tenant_id, g.role_id)) THEN
    RAISE EXCEPTION 'core.target_protected: the membership holds a role the caller may not remove'
      USING ERRCODE = '42501';
  END IF;
  UPDATE core.memberships m
     SET status = 'ended',
         valid_to = CASE WHEN m.valid_to IS NULL OR m.valid_to > pg_catalog.now()
                         THEN pg_catalog.now() ELSE m.valid_to END,
         ended_reason = p_reason_code,
         row_version = m.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id AND m.status <> 'ended';
  PERFORM core.apply_person_link(p_tenant_id, v_person, 'staff', p_membership_id, NULL, NULL, NULL);
  -- One audit event per invitation revoked with its inviter (R2-D3).
  FOR v_revoked IN
    UPDATE core.invitations i
       SET status = 'revoked', row_version = i.row_version + 1, updated_at = pg_catalog.now()
     WHERE i.tenant_id = p_tenant_id AND i.invited_by = v_person AND i.status = 'pending'
    RETURNING i.id
  LOOP
    PERFORM core.write_identity_audit(p_tenant_id, 'admin', 'core.invitation.revoked',
                                      'core.invitation', v_revoked, NULL, 'inviter_left');
  END LOOP;
  PERFORM core.write_identity_audit(p_tenant_id, 'admin', 'core.membership.ended',
                                    'core.membership', p_membership_id, v_person, p_reason_code);
END
$$;

ALTER FUNCTION core.end_membership(p_tenant_id uuid, p_membership_id uuid, p_reason_code text) OWNER TO fn_core_memberships;

--
-- Name: FUNCTION end_membership(p_tenant_id uuid, p_membership_id uuid, p_reason_code text); Type: COMMENT; Schema: core; Owner: fn_core_memberships
--

COMMENT ON FUNCTION core.end_membership(p_tenant_id uuid, p_membership_id uuid, p_reason_code text) IS 'Ends a membership, closes its person link and revokes its pending invitations (TEN-04).';

--
-- Name: expire_privileged_removals(integer); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.expire_privileged_removals(p_limit integer) RETURNS TABLE(request_id_out uuid, reason_code_out text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_hq uuid := app.hq_tenant_id();
  v_row record;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'core.expiry_limit: the batch size is 1 to 1000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 12);
  FOR v_row IN
    UPDATE core.privileged_removal_requests r
       SET status = 'expired'
     WHERE r.id IN (SELECT e.id FROM core.privileged_removal_requests e
                     WHERE e.status = 'pending' AND e.expires_at <= pg_catalog.now()
                     ORDER BY e.expires_at
                     LIMIT p_limit)
    RETURNING r.id, r.person_id, r.reason_code
  LOOP
    INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                              reason_code, actor_type, actor_id, target_type, target_id,
                              target_tenant_id, subject_person_id)
    VALUES (v_hq, pg_catalog.now(), 1, 'account_change', 'core.privileged_removal.expired',
            'success', 'expired_unanswered', 'system', NULL, 'core.privileged_removal_request',
            v_row.id, v_hq, v_row.person_id);
    request_id_out := v_row.id;
    reason_code_out := v_row.reason_code;
    RETURN NEXT;
  END LOOP;
END
$$;

ALTER FUNCTION core.expire_privileged_removals(p_limit integer) OWNER TO fn_core_identity;

--
-- Name: FUNCTION expire_privileged_removals(p_limit integer); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.expire_privileged_removals(p_limit integer) IS 'Worker expiry sweep of removal requests past their end, audited (Milestone 1 task 4).';

--
-- Name: find_account(text, text); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.find_account(p_idp_issuer text, p_idp_subject text) RETURNS TABLE(account_id uuid, account_person_id uuid, account_status text, required_level text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RETURN QUERY
    SELECT a.id, a.person_id, a.status, core.authentication_level_for(a.person_id)
      FROM core.accounts a
     WHERE a.idp_issuer = p_idp_issuer AND a.idp_subject = p_idp_subject;
END
$$;

ALTER FUNCTION core.find_account(p_idp_issuer text, p_idp_subject text) OWNER TO fn_core_identity;

--
-- Name: FUNCTION find_account(p_idp_issuer text, p_idp_subject text); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.find_account(p_idp_issuer text, p_idp_subject text) IS 'Account status and needed sign-in level for the sign-in guard (4.2, IDN-4).';

--
-- Name: find_service_principal(text, text); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.find_service_principal(p_idp_issuer text, p_client_id text) RETURNS TABLE(principal_id uuid, principal_status text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RETURN QUERY
    SELECT s.id, s.status FROM core.service_principals s WHERE s.idp_client_id = p_client_id;
END
$$;

ALTER FUNCTION core.find_service_principal(p_idp_issuer text, p_client_id text) OWNER TO fn_core_identity;

--
-- Name: FUNCTION find_service_principal(p_idp_issuer text, p_client_id text); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.find_service_principal(p_idp_issuer text, p_client_id text) IS 'The service principal of a Keycloak client, for the sign-in guard (4.1, IDN-9).';

--
-- Name: grant_job_target(uuid, uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.grant_job_target(p_tenant_id uuid, p_grant_id uuid) RETURNS TABLE(grantee_person_id uuid, grant_current boolean, target_issuer text, target_subject text, target_status text, target_level text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RETURN QUERY
    SELECT m.person_id,
           (g.status = 'approved' AND g.revoked_at IS NULL
            AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
            AND m.status = 'active'
            AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())),
           a.idp_issuer, a.idp_subject, a.status, core.authentication_level_for(m.person_id)
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      LEFT JOIN core.accounts a ON a.person_id = m.person_id
     WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id;
END
$$;

ALTER FUNCTION core.grant_job_target(p_tenant_id uuid, p_grant_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION grant_job_target(p_tenant_id uuid, p_grant_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.grant_job_target(p_tenant_id uuid, p_grant_id uuid) IS 'Grantee identities and needed level for the grant jobs, from the grant itself (S2, D3).';

--
-- Name: grant_needs_enrolment(uuid, uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.grant_needs_enrolment(p_tenant_id uuid, p_grant_id uuid) RETURNS boolean
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_person uuid;
  v_approved_at timestamptz;
  v_level integer;
  v_before integer;
BEGIN
  SELECT m.person_id, g.approved_at,
         CASE WHEN r.scope_level = 'hq' AND r.is_privileged THEN 2
              WHEN r.requires_mfa THEN 1
              ELSE 0 END
    INTO v_person, v_approved_at, v_level
    FROM core.role_grants g
    JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
    JOIN core.roles r ON r.id = g.role_id
   WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id
     AND g.status = 'approved' AND g.revoked_at IS NULL
     AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
     AND m.status = 'active'
     AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now());
  IF NOT FOUND OR v_level = 0 THEN
    RETURN false;
  END IF;
  SELECT coalesce(max(CASE WHEN r.scope_level = 'hq' AND r.is_privileged THEN 2
                           WHEN r.requires_mfa THEN 1
                           ELSE 0 END), 0)
    INTO v_before
    FROM core.role_grants g
    JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
    JOIN core.roles r ON r.id = g.role_id
   WHERE m.person_id = v_person
     AND NOT (g.tenant_id = p_tenant_id AND g.id = p_grant_id)
     AND g.status = 'approved' AND g.revoked_at IS NULL
     AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
     AND m.status = 'active'
     AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
     AND (g.approved_at < v_approved_at OR (g.approved_at = v_approved_at AND g.id < p_grant_id));
  RETURN v_level > v_before;
END
$$;

ALTER FUNCTION core.grant_needs_enrolment(p_tenant_id uuid, p_grant_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION grant_needs_enrolment(p_tenant_id uuid, p_grant_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.grant_needs_enrolment(p_tenant_id uuid, p_grant_id uuid) IS 'True when a current grant raised its person''s needed sign-in level (MFA enrolment job, R2-S3).';

--
-- Name: role_permissions; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.role_permissions (
    role_id uuid NOT NULL,
    permission_code text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE core.role_permissions OWNER TO app_migrator;

--
-- Name: TABLE role_permissions; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.role_permissions IS 'Permissions of each role (kind R).';

--
-- Name: COLUMN role_permissions.role_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_permissions.role_id IS 'class=public';

--
-- Name: COLUMN role_permissions.permission_code; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_permissions.permission_code IS 'class=public';

--
-- Name: COLUMN role_permissions.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_permissions.created_at IS 'class=internal';

--
-- Name: has_permission(uuid, uuid, text); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.has_permission(p_person_id uuid, p_tenant_id uuid, p_permission_code text) RETURNS boolean
    LANGUAGE sql STABLE
    RETURN (EXISTS (SELECT 1 FROM (((core.role_grants g JOIN core.memberships m ON (((m.tenant_id = g.tenant_id) AND (m.id = g.membership_id)))) JOIN core.roles r ON ((r.id = g.role_id))) JOIN core.role_permissions rp ON (((rp.role_id = g.role_id) AND (rp.permission_code = has_permission.p_permission_code)))) WHERE ((m.person_id = has_permission.p_person_id) AND (m.status = 'active'::text) AND (m.valid_from <= now()) AND ((m.valid_to IS NULL) OR (m.valid_to > now())) AND (g.status = 'approved'::text) AND (g.revoked_at IS NULL) AND (g.valid_from <= now()) AND ((g.valid_to IS NULL) OR (g.valid_to > now())) AND (g.scope_object_id IS NULL) AND (r.status = 'active'::text) AND (NOT ((r.scope_level <> 'self'::text) AND core.privileged_grants_suspended(has_permission.p_person_id))) AND ((g.tenant_id = has_permission.p_tenant_id) OR (r.inherits_down AND (g.kind <> 'break_glass'::text) AND (EXISTS (SELECT 1 FROM core.tenant_closure c WHERE ((c.ancestor_id = g.tenant_id) AND (c.descendant_id = has_permission.p_tenant_id)))))))));

ALTER FUNCTION core.has_permission(p_person_id uuid, p_tenant_id uuid, p_permission_code text) OWNER TO app_migrator;

--
-- Name: FUNCTION has_permission(p_person_id uuid, p_tenant_id uuid, p_permission_code text); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.has_permission(p_person_id uuid, p_tenant_id uuid, p_permission_code text) IS 'In-database permission check (review S1): a current grant holding the permission on the tenant or an ancestor.';

--
-- Name: holds_hq_permission(uuid, text); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.holds_hq_permission(p_person_id uuid, p_permission_code text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN ((p_person_id IS NOT NULL) AND core.has_permission(p_person_id, app.hq_tenant_id(), p_permission_code));

ALTER FUNCTION core.holds_hq_permission(p_person_id uuid, p_permission_code text) OWNER TO fn_core_identity;

--
-- Name: FUNCTION holds_hq_permission(p_person_id uuid, p_permission_code text); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.holds_hq_permission(p_person_id uuid, p_permission_code text) IS 'The person holds the permission on the HQ tenant (lifecycle approvals, Milestone 1 task 15).';

--
-- Name: holds_hq_privileged_role(uuid); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.holds_hq_privileged_role(p_person_id uuid) RETURNS boolean
    LANGUAGE sql STABLE
    RETURN (EXISTS (SELECT 1 FROM ((core.role_grants g JOIN core.memberships m ON (((m.tenant_id = g.tenant_id) AND (m.id = g.membership_id)))) JOIN core.roles r ON ((r.id = g.role_id))) WHERE ((m.person_id = holds_hq_privileged_role.p_person_id) AND (m.status <> 'ended'::text) AND (g.status = 'approved'::text) AND (g.revoked_at IS NULL) AND ((g.valid_to IS NULL) OR (g.valid_to > now())) AND (r.scope_level = 'hq'::text) AND r.is_privileged)));

ALTER FUNCTION core.holds_hq_privileged_role(p_person_id uuid) OWNER TO app_migrator;

--
-- Name: FUNCTION holds_hq_privileged_role(p_person_id uuid); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.holds_hq_privileged_role(p_person_id uuid) IS 'True when the person holds a current grant on an HQ privileged role (Milestone 1 task 4).';

--
-- Name: holds_unremovable_role(uuid, uuid); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.holds_unremovable_role(p_actor_id uuid, p_target_id uuid) RETURNS boolean
    LANGUAGE sql STABLE
    RETURN (EXISTS (SELECT 1 FROM (core.role_grants g JOIN core.memberships m ON (((m.tenant_id = g.tenant_id) AND (m.id = g.membership_id)))) WHERE ((m.person_id = holds_unremovable_role.p_target_id) AND (m.status <> 'ended'::text) AND (g.status = 'approved'::text) AND (g.revoked_at IS NULL) AND ((g.valid_to IS NULL) OR (g.valid_to > now())) AND (NOT core.can_remove_role(holds_unremovable_role.p_actor_id, g.tenant_id, g.role_id)))));

ALTER FUNCTION core.holds_unremovable_role(p_actor_id uuid, p_target_id uuid) OWNER TO app_migrator;

--
-- Name: FUNCTION holds_unremovable_role(p_actor_id uuid, p_target_id uuid); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.holds_unremovable_role(p_actor_id uuid, p_target_id uuid) IS 'Target protection (R2-S2, R3-3): the target holds a current grant the actor may not remove.';

--
-- Name: invite_member(uuid, text, text, bytea, integer, bytea); Type: FUNCTION; Schema: core; Owner: fn_core_memberships
--

CREATE FUNCTION core.invite_member(p_tenant_id uuid, p_kind text, p_title text, p_email_hmac bytea, p_email_hmac_key_version integer, p_token_sha256 bytea) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_me uuid := app.person_id();
  v_id uuid := app.uuidv7();
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  IF NOT core.has_permission(v_me, p_tenant_id, 'core.membership.manage')
     OR (p_kind = 'owner'
         AND NOT core.has_permission(v_me, app.hq_tenant_id(), 'core.membership.manage')) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not invite members here'
      USING ERRCODE = '42501';
  END IF;
  INSERT INTO core.invitations (tenant_id, id, kind, title, email_hmac, email_hmac_key_version,
                                token_sha256, invited_by, expires_at)
  VALUES (p_tenant_id, v_id, p_kind, p_title, p_email_hmac, p_email_hmac_key_version,
          p_token_sha256, v_me, pg_catalog.now() + interval '7 days');
  PERFORM core.write_identity_audit(p_tenant_id, 'admin', 'core.invitation.created',
                                    'core.invitation', v_id, NULL, NULL);
  RETURN v_id;
END
$$;

ALTER FUNCTION core.invite_member(p_tenant_id uuid, p_kind text, p_title text, p_email_hmac bytea, p_email_hmac_key_version integer, p_token_sha256 bytea) OWNER TO fn_core_memberships;

--
-- Name: FUNCTION invite_member(p_tenant_id uuid, p_kind text, p_title text, p_email_hmac bytea, p_email_hmac_key_version integer, p_token_sha256 bytea); Type: COMMENT; Schema: core; Owner: fn_core_memberships
--

COMMENT ON FUNCTION core.invite_member(p_tenant_id uuid, p_kind text, p_title text, p_email_hmac bytea, p_email_hmac_key_version integer, p_token_sha256 bytea) IS 'Creates an invitation (core.membership.manage); stores only the token hash (IDN-12).';

--
-- Name: is_eligible_removal_approver(uuid); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.is_eligible_removal_approver(p_person_id uuid) RETURNS boolean
    LANGUAGE sql STABLE
    RETURN ((NOT core.privileged_grants_suspended(p_person_id)) AND (EXISTS (SELECT 1 FROM ((core.role_grants g JOIN core.memberships m ON (((m.tenant_id = g.tenant_id) AND (m.id = g.membership_id)))) JOIN core.roles r ON ((r.id = g.role_id))) WHERE ((m.person_id = is_eligible_removal_approver.p_person_id) AND (m.status = 'active'::text) AND (m.valid_from <= now()) AND ((m.valid_to IS NULL) OR (m.valid_to > now())) AND (g.tenant_id = app.hq_tenant_id()) AND (g.status = 'approved'::text) AND (g.revoked_at IS NULL) AND (g.kind <> 'break_glass'::text) AND (g.valid_from <= now()) AND ((g.valid_to IS NULL) OR (g.valid_to > now())) AND (g.scope_object_id IS NULL) AND (r.status = 'active'::text) AND (r.code = ANY (ARRAY['privacy_officer'::text, 'security_auditor'::text]))))));

ALTER FUNCTION core.is_eligible_removal_approver(p_person_id uuid) OWNER TO app_migrator;

--
-- Name: FUNCTION is_eligible_removal_approver(p_person_id uuid); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.is_eligible_removal_approver(p_person_id uuid) IS 'The eligible-approver test of the two-person removal of HQ privileged holders (Milestone 1 task 4).';

--
-- Name: is_session_denylisted(text, text); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.is_session_denylisted(p_idp_issuer text, p_session_id text) RETURNS boolean
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  -- Fails closed: a token without a session id counts as denylisted.
  RETURN p_session_id IS NULL
      OR EXISTS (SELECT 1 FROM core.session_revocations s
                  WHERE s.idp_issuer = p_idp_issuer AND s.session_id = p_session_id);
END
$$;

ALTER FUNCTION core.is_session_denylisted(p_idp_issuer text, p_session_id text) OWNER TO fn_core_identity;

--
-- Name: FUNCTION is_session_denylisted(p_idp_issuer text, p_session_id text); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.is_session_denylisted(p_idp_issuer text, p_session_id text) IS 'Session denylist only, for an identity without an account yet (registration, IDN-3, IDN-4).';

--
-- Name: is_session_revoked(text, text, text, timestamp with time zone); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.is_session_revoked(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone) RETURNS boolean
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RETURN EXISTS (SELECT 1 FROM core.session_revocations s
                  WHERE s.idp_issuer = p_idp_issuer AND s.session_id = p_session_id)
      OR NOT EXISTS (SELECT 1 FROM core.accounts a
                      WHERE a.idp_issuer = p_idp_issuer AND a.idp_subject = p_idp_subject
                        AND p_issued_at IS NOT NULL
                        AND (a.tokens_revoked_before IS NULL
                             OR p_issued_at >= a.tokens_revoked_before));
END
$$;

ALTER FUNCTION core.is_session_revoked(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone) OWNER TO fn_core_identity;

--
-- Name: FUNCTION is_session_revoked(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.is_session_revoked(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone) IS 'Session denylist and per-account token cut-off (decision log 2026-12-17, IDN-4).';

--
-- Name: is_session_revoked_at(text, text, text, timestamp with time zone, timestamp with time zone); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.is_session_revoked_at(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone, p_authenticated_at timestamp with time zone) RETURNS boolean
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RETURN EXISTS (SELECT 1 FROM core.session_revocations s
                  WHERE s.idp_issuer = p_idp_issuer AND s.session_id = p_session_id)
      OR NOT EXISTS (SELECT 1 FROM core.accounts a
                      WHERE a.idp_issuer = p_idp_issuer AND a.idp_subject = p_idp_subject
                        AND p_issued_at IS NOT NULL
                        AND (a.tokens_revoked_before IS NULL
                             OR coalesce(p_authenticated_at, p_issued_at)
                                  >= a.tokens_revoked_before));
END
$$;

ALTER FUNCTION core.is_session_revoked_at(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone, p_authenticated_at timestamp with time zone) OWNER TO fn_core_identity;

--
-- Name: FUNCTION is_session_revoked_at(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone, p_authenticated_at timestamp with time zone); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.is_session_revoked_at(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone, p_authenticated_at timestamp with time zone) IS 'Session denylist and per-account cut-off by last sign-in, auth_time (task 3 review B1, IDN-4).';

--
-- Name: keep_token_cutoff(); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.keep_token_cutoff() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF OLD.tokens_revoked_before IS NOT NULL
     AND (NEW.tokens_revoked_before IS NULL
          OR NEW.tokens_revoked_before < OLD.tokens_revoked_before) THEN
    NEW.tokens_revoked_before := OLD.tokens_revoked_before;
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION core.keep_token_cutoff() OWNER TO app_migrator;

--
-- Name: FUNCTION keep_token_cutoff(); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.keep_token_cutoff() IS 'Keeps an account''s token cut-off from moving backwards or being cleared (task 3 review R2-N1, IDN-4).';

--
-- Name: tenant_status_approval(text, text); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.tenant_status_approval(p_from text, p_to text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    RETURN CASE WHEN ((p_from = 'prospect'::text) AND (p_to = 'applicant'::text)) THEN 'single'::text WHEN ((p_from = 'applicant'::text) AND (p_to = 'due_diligence'::text)) THEN 'single'::text WHEN ((p_from = 'due_diligence'::text) AND (p_to = 'approved'::text)) THEN 'single'::text WHEN ((p_from = 'approved'::text) AND (p_to = 'contracted'::text)) THEN 'single'::text WHEN ((p_from = 'contracted'::text) AND (p_to = 'onboarding'::text)) THEN 'single'::text WHEN ((p_from = 'onboarding'::text) AND (p_to = 'active'::text)) THEN 'two_person'::text WHEN ((p_from = 'active'::text) AND (p_to = 'suspended'::text)) THEN 'single_reviewed'::text WHEN ((p_from = 'suspended'::text) AND (p_to = 'active'::text)) THEN 'two_person'::text WHEN ((p_from = ANY (ARRAY['active'::text, 'suspended'::text])) AND (p_to = ANY (ARRAY['expired'::text, 'terminated'::text]))) THEN 'two_person'::text WHEN ((p_from = ANY (ARRAY['contracted'::text, 'onboarding'::text])) AND (p_to = 'terminated'::text)) THEN 'two_person'::text WHEN ((p_from = ANY (ARRAY['expired'::text, 'terminated'::text])) AND (p_to = 'exited'::text)) THEN 'two_person'::text ELSE NULL::text END;

ALTER FUNCTION core.tenant_status_approval(p_from text, p_to text) OWNER TO app_migrator;

--
-- Name: FUNCTION tenant_status_approval(p_from text, p_to text); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.tenant_status_approval(p_from text, p_to text) IS 'FMS-08 transition table: single, single_reviewed or two_person, NULL when not allowed (Decisions 9, 12).';

--
-- Name: tenant_status_permission(text, text); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.tenant_status_permission(p_from text, p_to text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    RETURN CASE WHEN (core.tenant_status_approval(p_from, p_to) IS NULL) THEN NULL::text WHEN (p_to = ANY (ARRAY['applicant'::text, 'due_diligence'::text, 'approved'::text])) THEN 'franchise.application.decide'::text WHEN (p_to = 'contracted'::text) THEN 'franchise.agreement.approve'::text WHEN (p_to = 'onboarding'::text) THEN 'franchise.lifecycle.activate'::text WHEN ((p_to = 'active'::text) AND (p_from = 'onboarding'::text)) THEN 'franchise.lifecycle.activate'::text WHEN ((p_to = 'active'::text) AND (p_from = 'suspended'::text)) THEN 'franchise.lifecycle.reinstate'::text WHEN (p_to = 'suspended'::text) THEN 'franchise.lifecycle.suspend'::text ELSE 'franchise.lifecycle.terminate'::text END;

ALTER FUNCTION core.tenant_status_permission(p_from text, p_to text) OWNER TO app_migrator;

--
-- Name: FUNCTION tenant_status_permission(p_from text, p_to text); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.tenant_status_permission(p_from text, p_to text) IS 'The HQ permission an FMS-08 transition needs, NULL when the transition is not allowed.';

--
-- Name: tenant_status_changes; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.tenant_status_changes (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    from_status text NOT NULL,
    to_status text NOT NULL,
    approval text NOT NULL,
    permission_code text NOT NULL,
    reason_code text NOT NULL,
    reason text,
    requested_by uuid NOT NULL,
    requested_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone,
    state text NOT NULL,
    decided_by uuid,
    decided_at timestamp with time zone,
    decision_reason_code text,
    applied_at timestamp with time zone,
    applied_xid xid8,
    review_state text,
    reviewed_by uuid,
    reviewed_at timestamp with time zone,
    review_reason_code text,
    row_version integer DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tenant_status_changes_allowed CHECK (((approval = core.tenant_status_approval(from_status, to_status)) AND (permission_code = core.tenant_status_permission(from_status, to_status)))),
    CONSTRAINT tenant_status_changes_applied CHECK (((state = 'applied'::text) = ((applied_at IS NOT NULL) AND (applied_xid IS NOT NULL)))),
    CONSTRAINT tenant_status_changes_decision_reason_format CHECK ((decision_reason_code ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT tenant_status_changes_expiry CHECK (((approval = 'two_person'::text) = (expires_at IS NOT NULL))),
    CONSTRAINT tenant_status_changes_pending_two_person CHECK (((state <> 'pending'::text) OR (approval = 'two_person'::text))),
    CONSTRAINT tenant_status_changes_reason_code_format CHECK ((reason_code ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT tenant_status_changes_reason_shape CHECK ((((char_length(reason) >= 1) AND (char_length(reason) <= 1000)) AND (reason !~ '[[:cntrl:]]'::text))),
    CONSTRAINT tenant_status_changes_rejected CHECK (((state <> 'rejected'::text) OR ((decided_by IS NOT NULL) AND (decided_at IS NOT NULL) AND (decision_reason_code IS NOT NULL)))),
    CONSTRAINT tenant_status_changes_review_kind CHECK (((approval = 'single_reviewed'::text) = (review_state IS NOT NULL))),
    CONSTRAINT tenant_status_changes_review_reason_format CHECK ((review_reason_code ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT tenant_status_changes_review_state_known CHECK ((review_state = ANY (ARRAY['pending'::text, 'upheld'::text, 'overturned'::text]))),
    CONSTRAINT tenant_status_changes_reviewed CHECK (((review_state = ANY (ARRAY['upheld'::text, 'overturned'::text])) = ((reviewed_by IS NOT NULL) AND (reviewed_at IS NOT NULL) AND (review_reason_code IS NOT NULL)))),
    CONSTRAINT tenant_status_changes_reviewer CHECK (((reviewed_by IS NULL) OR (reviewed_by <> requested_by))),
    CONSTRAINT tenant_status_changes_row_version_positive CHECK ((row_version > 0)),
    CONSTRAINT tenant_status_changes_state_known CHECK ((state = ANY (ARRAY['pending'::text, 'applied'::text, 'rejected'::text, 'expired'::text, 'superseded'::text]))),
    CONSTRAINT tenant_status_changes_statuses_known CHECK (((from_status = ANY (ARRAY['prospect'::text, 'applicant'::text, 'due_diligence'::text, 'approved'::text, 'contracted'::text, 'onboarding'::text, 'active'::text, 'suspended'::text, 'expired'::text, 'terminated'::text, 'exited'::text])) AND (to_status = ANY (ARRAY['prospect'::text, 'applicant'::text, 'due_diligence'::text, 'approved'::text, 'contracted'::text, 'onboarding'::text, 'active'::text, 'suspended'::text, 'expired'::text, 'terminated'::text, 'exited'::text])))),
    CONSTRAINT tenant_status_changes_two_people CHECK (((approval <> 'two_person'::text) OR (state <> 'applied'::text) OR ((decided_by IS NOT NULL) AND (decided_by <> requested_by)))),
    CONSTRAINT tenant_status_changes_undecided CHECK (((state <> 'pending'::text) OR ((decided_by IS NULL) AND (decided_at IS NULL))))
);

ALTER TABLE ONLY core.tenant_status_changes FORCE ROW LEVEL SECURITY;

ALTER TABLE core.tenant_status_changes OWNER TO app_migrator;

--
-- Name: TABLE tenant_status_changes; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.tenant_status_changes IS 'Franchise lifecycle changes and their approval evidence (FMS-08): written only by fn_core_tenancy.';

--
-- Name: COLUMN tenant_status_changes.tenant_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.tenant_id IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.id IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.from_status; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.from_status IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.to_status; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.to_status IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.approval; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.approval IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.permission_code; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.permission_code IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.reason_code; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.reason_code IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.reason; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.reason IS 'class=confidential; free text written by staff';

--
-- Name: COLUMN tenant_status_changes.requested_by; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.requested_by IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.requested_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.requested_at IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.expires_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.expires_at IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.state; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.state IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.decided_by; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.decided_by IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.decided_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.decided_at IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.decision_reason_code; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.decision_reason_code IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.applied_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.applied_at IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.applied_xid; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.applied_xid IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.review_state; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.review_state IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.reviewed_by; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.reviewed_by IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.reviewed_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.reviewed_at IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.review_reason_code; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.review_reason_code IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.row_version; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.row_version IS 'class=internal';

--
-- Name: COLUMN tenant_status_changes.updated_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_status_changes.updated_at IS 'class=internal';

--
-- Name: lifecycle_change_tenant(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_tenancy
--

CREATE FUNCTION core.lifecycle_change_tenant(p_change_id uuid) RETURNS uuid
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (SELECT c.tenant_id FROM core.tenant_status_changes c WHERE (c.id = lifecycle_change_tenant.p_change_id));

ALTER FUNCTION core.lifecycle_change_tenant(p_change_id uuid) OWNER TO fn_core_tenancy;

--
-- Name: FUNCTION lifecycle_change_tenant(p_change_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_tenancy
--

COMMENT ON FUNCTION core.lifecycle_change_tenant(p_change_id uuid) IS 'The tenant of a lifecycle change (owner only).';

--
-- Name: tenants; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.tenants (
    id uuid DEFAULT app.uuidv7() NOT NULL,
    type text NOT NULL,
    name text NOT NULL,
    legal_name text,
    country_code text,
    home_cell text NOT NULL,
    timezone text NOT NULL,
    status text NOT NULL,
    source_type text,
    source_id uuid,
    valid_from timestamp with time zone DEFAULT now() NOT NULL,
    valid_to timestamp with time zone,
    row_version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tenants_country_code_format CHECK ((country_code ~ '^[A-Z]{2}$'::text)),
    CONSTRAINT tenants_country_needed CHECK (((type = ANY (ARRAY['hq'::text, 'region'::text])) OR (country_code IS NOT NULL))),
    CONSTRAINT tenants_home_cell_format CHECK ((home_cell ~ '^[a-z0-9][a-z0-9-]{0,31}$'::text)),
    CONSTRAINT tenants_hq_id CHECK (((type = 'hq'::text) = (id = app.hq_tenant_id()))),
    CONSTRAINT tenants_legal_name_shape CHECK ((((char_length(legal_name) >= 1) AND (char_length(legal_name) <= 200)) AND (legal_name !~ '[[:cntrl:]]'::text))),
    CONSTRAINT tenants_name_shape CHECK ((((char_length(name) >= 1) AND (char_length(name) <= 200)) AND (name !~ '[[:cntrl:]]'::text))),
    CONSTRAINT tenants_row_version_positive CHECK ((row_version > 0)),
    CONSTRAINT tenants_source_by_type CHECK ((((type = ANY (ARRAY['hq'::text, 'region'::text, 'country'::text])) AND (source_type IS NULL)) OR ((type = ANY (ARRAY['master_franchise'::text, 'franchise'::text])) AND (source_type = 'franchise_application'::text)) OR ((type = 'centre'::text) AND (source_type = 'centre_request'::text)))),
    CONSTRAINT tenants_source_pair CHECK (((source_type IS NULL) = (source_id IS NULL))),
    CONSTRAINT tenants_source_type_known CHECK ((source_type = ANY (ARRAY['franchise_application'::text, 'centre_request'::text]))),
    CONSTRAINT tenants_status_known CHECK ((status = ANY (ARRAY['prospect'::text, 'applicant'::text, 'due_diligence'::text, 'approved'::text, 'contracted'::text, 'onboarding'::text, 'active'::text, 'suspended'::text, 'expired'::text, 'terminated'::text, 'exited'::text]))),
    CONSTRAINT tenants_timezone_present CHECK ((timezone <> ''::text)),
    CONSTRAINT tenants_type_known CHECK ((type = ANY (ARRAY['hq'::text, 'region'::text, 'country'::text, 'master_franchise'::text, 'franchise'::text, 'centre'::text]))),
    CONSTRAINT tenants_valid_range CHECK (((valid_to IS NULL) OR (valid_to > valid_from)))
);

ALTER TABLE ONLY core.tenants FORCE ROW LEVEL SECURITY;

ALTER TABLE core.tenants OWNER TO app_migrator;

--
-- Name: TABLE tenants; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.tenants IS 'Tenant registry (D2 kind Gr). Written only by core.create_tenant() (fn_core_tenancy).';

--
-- Name: COLUMN tenants.id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenants.id IS 'class=internal';

--
-- Name: COLUMN tenants.type; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenants.type IS 'class=internal';

--
-- Name: COLUMN tenants.name; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenants.name IS 'class=internal';

--
-- Name: COLUMN tenants.legal_name; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenants.legal_name IS 'class=internal';

--
-- Name: COLUMN tenants.country_code; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenants.country_code IS 'class=internal';

--
-- Name: COLUMN tenants.home_cell; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenants.home_cell IS 'class=internal';

--
-- Name: COLUMN tenants.timezone; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenants.timezone IS 'class=internal';

--
-- Name: COLUMN tenants.status; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenants.status IS 'class=internal';

--
-- Name: COLUMN tenants.source_type; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenants.source_type IS 'class=internal';

--
-- Name: COLUMN tenants.source_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenants.source_id IS 'class=internal';

--
-- Name: COLUMN tenants.valid_from; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenants.valid_from IS 'class=internal';

--
-- Name: COLUMN tenants.valid_to; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenants.valid_to IS 'class=internal';

--
-- Name: COLUMN tenants.row_version; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenants.row_version IS 'class=internal';

--
-- Name: COLUMN tenants.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenants.created_at IS 'class=internal';

--
-- Name: COLUMN tenants.updated_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenants.updated_at IS 'class=internal';

--
-- Name: lock_lifecycle_tenant(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_tenancy
--

CREATE FUNCTION core.lock_lifecycle_tenant(p_tenant_id uuid) RETURNS core.tenants
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_tenant core.tenants%ROWTYPE;
BEGIN
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_tenant FROM core.tenants t WHERE t.id = p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  IF v_tenant.type NOT IN ('franchise', 'master_franchise') THEN
    RAISE EXCEPTION 'core.tenant_not_lifecycle: only franchise tenants follow the lifecycle'
      USING ERRCODE = '22023';
  END IF;
  RETURN v_tenant;
END
$$;

ALTER FUNCTION core.lock_lifecycle_tenant(p_tenant_id uuid) OWNER TO fn_core_tenancy;

--
-- Name: FUNCTION lock_lifecycle_tenant(p_tenant_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_tenancy
--

COMMENT ON FUNCTION core.lock_lifecycle_tenant(p_tenant_id uuid) IS 'Scope and type check, then the row lock of a franchise tenant (owner only).';

--
-- Name: maintain_outbox(interval); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.maintain_outbox(p_keep interval) RETURNS TABLE(dropped integer, skipped integer)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM partman.run_maintenance(p_parent_table := 'core.outbox');
  PERFORM core.add_outbox_truncate_guards();
  RETURN QUERY SELECT d.dropped, d.skipped FROM core.drop_published_outbox_partitions(p_keep, 1) d;
END
$$;

ALTER FUNCTION core.maintain_outbox(p_keep interval) OWNER TO app_migrator;

--
-- Name: FUNCTION maintain_outbox(p_keep interval); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.maintain_outbox(p_keep interval) IS 'Owner-run outbox maintenance (D10): make partitions ahead, guard them, drop at most one published partition.';

--
-- Name: offboard_person(uuid, text); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.offboard_person(p_person_id uuid, p_reason_code text) RETURNS TABLE(idp_issuer_out text, idp_subject_out text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  v_me uuid := app.person_id();
  v_membership record;
BEGIN
  IF p_reason_code IS NULL OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$' THEN
    RAISE EXCEPTION 'core.reason_invalid: a reason code is required' USING ERRCODE = '22023';
  END IF;
  IF v_me IS NULL OR p_person_id IS NULL OR NOT EXISTS (
       SELECT 1 FROM core.memberships m
        WHERE m.person_id = p_person_id AND m.status <> 'ended'
          AND core.has_permission(v_me, m.tenant_id, 'core.person.offboard')) THEN
    RAISE EXCEPTION 'core.person_out_of_scope: the caller may not offboard this person'
      USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM core.memberships m
              WHERE m.person_id = p_person_id AND m.status <> 'ended'
                AND NOT core.has_permission(v_me, m.tenant_id, 'core.person.offboard')) THEN
    RAISE EXCEPTION 'core.offboard_other_tenants: the person also works for another tenant'
      USING ERRCODE = '42501';
  END IF;
  -- An owner needs the HQ permission (P2-1); a person holding, in any
  -- tenant, a role the actor may not remove is protected (R2-S2, R3-3).
  IF EXISTS (SELECT 1 FROM core.memberships m
              WHERE m.person_id = p_person_id AND m.status <> 'ended' AND m.kind = 'owner')
     AND NOT core.has_permission(v_me, app.hq_tenant_id(), 'core.person.offboard') THEN
    RAISE EXCEPTION 'core.permission_denied: offboarding an owner needs the HQ permission'
      USING ERRCODE = '42501';
  END IF;
  IF core.holds_unremovable_role(v_me, p_person_id) THEN
    RAISE EXCEPTION 'core.target_protected: the person holds a role the caller may not remove'
      USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM core.person_tenant_links l
              WHERE l.person_id = p_person_id AND l.reason <> 'staff'
                AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now())) THEN
    RAISE EXCEPTION 'core.offboard_learner: a student or applicant keeps their account'
      USING ERRCODE = '42501';
  END IF;
  FOR v_membership IN
    SELECT m.tenant_id, m.id FROM core.memberships m
     WHERE m.person_id = p_person_id AND m.status <> 'ended'
  LOOP
    PERFORM core.end_membership(v_membership.tenant_id, v_membership.id, p_reason_code);
  END LOOP;
  UPDATE core.accounts a
     SET status = 'locked', tokens_revoked_before = pg_catalog.now(),
         row_version = a.row_version + 1, updated_at = pg_catalog.now()
   WHERE a.person_id = p_person_id;
  PERFORM core.write_identity_audit(app.hq_tenant_id(), 'account_change', 'core.account.locked',
                                    'core.person', p_person_id, p_person_id, p_reason_code);
  RETURN QUERY
    SELECT a.idp_issuer, a.idp_subject FROM core.accounts a WHERE a.person_id = p_person_id;
END
$_$;

ALTER FUNCTION core.offboard_person(p_person_id uuid, p_reason_code text) OWNER TO fn_core_identity;

--
-- Name: FUNCTION offboard_person(p_person_id uuid, p_reason_code text); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.offboard_person(p_person_id uuid, p_reason_code text) IS 'Offboarding (OPS-05, core.person.offboard): ends memberships, locks accounts, refuses tokens.';

--
-- Name: offboarding_request(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.offboarding_request(p_request_id uuid) RETURNS TABLE(person_id_out uuid, actor_person_id_out uuid, status_out text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RETURN QUERY
    SELECT r.person_id, r.actor_person_id, r.status
      FROM core.offboarding_requests r
     WHERE r.id = p_request_id;
END
$$;

ALTER FUNCTION core.offboarding_request(p_request_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION offboarding_request(p_request_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.offboarding_request(p_request_id uuid) IS 'The person, actor and state of an offboarding request, for the worker (R2-S3).';

--
-- Name: offboarding_request_identities(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.offboarding_request_identities(p_request_id uuid) RETURNS TABLE(idp_issuer_out text, idp_subject_out text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM core.offboarding_requests r
               JOIN core.memberships m ON m.person_id = r.person_id
              WHERE r.id = p_request_id AND r.status = 'consumed'
                AND m.status <> 'ended' AND m.valid_from > r.consumed_at) THEN
    RAISE EXCEPTION 'core.offboarding_rehired: the person works again since the offboarding'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT a.idp_issuer, a.idp_subject
      FROM core.offboarding_requests r
      JOIN core.accounts a ON a.person_id = r.person_id
     WHERE r.id = p_request_id AND r.status = 'consumed' AND a.status = 'locked'
     ORDER BY a.id;
END
$$;

ALTER FUNCTION core.offboarding_request_identities(p_request_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION offboarding_request_identities(p_request_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.offboarding_request_identities(p_request_id uuid) IS 'Locked Keycloak identities of the person of a consumed offboarding request; refused after a rehire (R2-S1).';

--
-- Name: offboarding_write_guard(); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.offboarding_write_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF SESSION_USER <> 'app_worker' THEN
    RETURN NEW;
  END IF;
  -- Each branch reads only its own table's columns.
  IF TG_TABLE_NAME = 'memberships' THEN
    IF NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.status <> 'ended' THEN
      RETURN NEW;
    END IF;
  ELSIF TG_TABLE_NAME = 'accounts' THEN
    IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
      RETURN NEW;
    END IF;
  ELSE
    RAISE EXCEPTION 'core.offboarding_guard_misplaced: unexpected table'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM core.offboarding_requests r
        WHERE r.person_id = NEW.person_id
          AND r.actor_person_id = app.person_id()
          AND r.status = 'consumed'
          AND r.consumed_xid = pg_catalog.pg_current_xact_id()) THEN
    RAISE EXCEPTION 'core.offboarding_without_request: the worker offboards only through a consumed request'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION core.offboarding_write_guard() OWNER TO fn_core_identity;

--
-- Name: FUNCTION offboarding_write_guard(); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.offboarding_write_guard() IS 'Binds the worker''s offboarding writes to a request consumed in the same transaction (R2-S3).';

--
-- Name: outbox_identity_change(); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.outbox_identity_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_person uuid := app.person_id();
  v_actor text;
  v_writer name;
  v_tenant uuid;
  v_event text;
  v_aggregate text;
  v_payload jsonb;
  v_grantee uuid;
  v_role text;
BEGIN
  v_writer := CASE TG_TABLE_NAME
                WHEN 'memberships' THEN 'fn_core_memberships'::name
                WHEN 'role_grants' THEN 'fn_core_grants'::name
                WHEN 'accounts' THEN 'fn_core_identity'::name
              END;
  IF v_writer IS NULL OR TG_TABLE_SCHEMA <> 'core' THEN
    RAISE EXCEPTION 'outbox.identity_trigger_misplaced: unexpected table'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Changes that do not give or take access emit nothing, whoever makes
  -- them (app roles may update a membership's title, D3).
  -- Each branch reads only its own table's columns (a PL/pgSQL expression
  -- naming a column the row lacks fails).
  IF TG_OP = 'UPDATE' THEN
    IF TG_TABLE_NAME = 'memberships' THEN
      IF NEW.status IS NOT DISTINCT FROM OLD.status
         AND NEW.valid_to IS NOT DISTINCT FROM OLD.valid_to THEN
        RETURN NULL;
      END IF;
    ELSIF TG_TABLE_NAME = 'role_grants' THEN
      IF NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.status NOT IN ('approved', 'revoked') THEN
        RETURN NULL;
      END IF;
    ELSIF NEW.status IS NOT DISTINCT FROM OLD.status
          AND NEW.tokens_revoked_before IS NOT DISTINCT FROM OLD.tokens_revoked_before THEN
      RETURN NULL;
    END IF;
  END IF;
  IF CURRENT_USER <> v_writer THEN
    IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'outbox.identity_unrecorded_writer: only the identity functions change access'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := CASE WHEN v_person IS NULL THEN 'system' ELSE 'person' END;

  IF TG_TABLE_NAME = 'memberships' THEN
    v_tenant := NEW.tenant_id;
    v_aggregate := 'core.membership';
    v_event := CASE TG_OP WHEN 'INSERT' THEN 'core.membership.created'
                          ELSE 'core.membership.changed' END;
    v_payload := pg_catalog.jsonb_build_object(
      'membership_id', NEW.id, 'person_id', NEW.person_id, 'status', NEW.status);
  ELSIF TG_TABLE_NAME = 'role_grants' THEN
    SELECT m.person_id INTO v_grantee
      FROM core.memberships m
     WHERE m.tenant_id = NEW.tenant_id AND m.id = NEW.membership_id;
    SELECT r.code INTO v_role FROM core.roles r WHERE r.id = NEW.role_id;
    v_tenant := NEW.tenant_id;
    v_aggregate := 'core.role_grant';
    v_event := 'core.role_grant.' || NEW.status;
    v_payload := pg_catalog.jsonb_build_object(
      'grant_id', NEW.id, 'membership_id', NEW.membership_id, 'person_id', v_grantee,
      'role_code', v_role, 'status', NEW.status);
  ELSE
    v_tenant := app.hq_tenant_id();
    v_aggregate := 'core.account';
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                               aggregate_type, aggregate_id, payload)
      VALUES (v_tenant, v_actor, v_person, 'core.account.status_changed', 1, v_aggregate,
              NEW.id, pg_catalog.jsonb_build_object(
                'account_id', NEW.id, 'person_id', NEW.person_id, 'status', NEW.status));
    END IF;
    IF NEW.tokens_revoked_before IS DISTINCT FROM OLD.tokens_revoked_before THEN
      INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                               aggregate_type, aggregate_id, payload)
      VALUES (v_tenant, v_actor, v_person, 'core.account.tokens_revoked', 1, v_aggregate,
              NEW.id, pg_catalog.jsonb_build_object(
                'account_id', NEW.id, 'person_id', NEW.person_id));
    END IF;
    RETURN NULL;
  END IF;

  INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                           aggregate_type, aggregate_id, payload)
  VALUES (v_tenant, v_actor, v_person, v_event, 1, v_aggregate, NEW.id, v_payload);
  RETURN NULL;
END
$$;

ALTER FUNCTION core.outbox_identity_change() OWNER TO app_migrator;

--
-- Name: FUNCTION outbox_identity_change(); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.outbox_identity_change() IS 'Writes the outbox event of a membership, role-grant or account change in the same transaction (D13, task 13).';

--
-- Name: outbox_role_catalog_change(); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.outbox_role_catalog_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_role uuid;
BEGIN
  IF TG_TABLE_SCHEMA <> 'core' OR TG_TABLE_NAME NOT IN ('roles', 'role_permissions')
     OR TG_LEVEL <> 'STATEMENT' THEN
    RAISE EXCEPTION 'outbox.role_trigger_misplaced: unexpected table or level'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- SESSION_USER is the login role even inside this definer function. The
  -- control-plane sync and reviewed migrations (the table owner) are the
  -- only catalog writers; both emit, so a migration that changes a role
  -- re-syncs its holders at once (review R2-N3). Anyone else fails closed.
  IF SESSION_USER <> 'app_refdata_sync'::name
     AND SESSION_USER <> (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                            FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RAISE EXCEPTION 'outbox.role_catalog_unrecorded_writer: only app_refdata_sync and migrations write the catalog'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- One event per changed role per statement (review R2-DN3). Each branch
  -- reads only the transition tables its trigger defines.
  IF TG_TABLE_NAME = 'roles' THEN
    FOR v_role IN
      SELECT n.id FROM new_rows n JOIN old_rows o ON o.id = n.id
       WHERE n.inherits_down IS DISTINCT FROM o.inherits_down
          OR n.status IS DISTINCT FROM o.status
          OR n.object_scope_type IS DISTINCT FROM o.object_scope_type
       ORDER BY n.id
    LOOP
      PERFORM core.write_role_access_changed(v_role);
    END LOOP;
  ELSIF TG_OP = 'INSERT' THEN
    FOR v_role IN SELECT DISTINCT n.role_id FROM new_rows n ORDER BY n.role_id LOOP
      PERFORM core.write_role_access_changed(v_role);
    END LOOP;
  ELSIF TG_OP = 'DELETE' THEN
    FOR v_role IN SELECT DISTINCT o.role_id FROM old_rows o ORDER BY o.role_id LOOP
      PERFORM core.write_role_access_changed(v_role);
    END LOOP;
  ELSE
    FOR v_role IN
      SELECT DISTINCT r.role_id
        FROM (SELECT n.role_id FROM new_rows n UNION SELECT o.role_id FROM old_rows o) r
       ORDER BY r.role_id
    LOOP
      PERFORM core.write_role_access_changed(v_role);
    END LOOP;
  END IF;
  RETURN NULL;
END
$$;

ALTER FUNCTION core.outbox_role_catalog_change() OWNER TO fn_core_identity;

--
-- Name: FUNCTION outbox_role_catalog_change(); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.outbox_role_catalog_change() IS 'Writes core.role.access_changed, once per changed role and statement, when a role''s permissions or inheritance change (D16, task 13).';

--
-- Name: outbox_tenant_tree_change(); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.outbox_tenant_tree_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_previous_parent uuid;
  v_type text;
  v_person uuid := app.person_id();
  v_event text;
  v_payload jsonb;
BEGIN
  -- Only the tree functions are application actions; a direct write by the
  -- table owner (a migration or a repair) is not, and any other role fails
  -- closed, as in core.audit_tenant_tree_change().
  IF CURRENT_USER <> 'fn_core_tenancy'::name THEN
    IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'outbox.tenant_tree_unrecorded_writer: only the tenant-tree functions write the tree'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.parent_id INTO v_previous_parent
    FROM core.tenant_parents p
   WHERE p.tenant_id = NEW.tenant_id
     AND p.valid_to = NEW.valid_from
     AND p.valid_from < NEW.valid_from;
  IF FOUND THEN
    v_event := 'core.tenant.reparented';
    v_payload := pg_catalog.jsonb_build_object(
      'tenant_id', NEW.tenant_id,
      'old_parent_tenant_id', v_previous_parent,
      'new_parent_tenant_id', NEW.parent_id);
  ELSE
    SELECT t.type INTO v_type FROM core.tenants t WHERE t.id = NEW.tenant_id;
    v_event := 'core.tenant.created';
    v_payload := pg_catalog.jsonb_build_object(
      'tenant_id', NEW.tenant_id,
      'parent_tenant_id', NEW.parent_id,
      'tenant_type', v_type);
  END IF;
  INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                           aggregate_type, aggregate_id, payload)
  VALUES (app.hq_tenant_id(), CASE WHEN v_person IS NULL THEN 'system' ELSE 'person' END,
          v_person, v_event, 1, 'core.tenant', NEW.tenant_id, v_payload);
  RETURN NULL;
END
$$;

ALTER FUNCTION core.outbox_tenant_tree_change() OWNER TO app_migrator;

--
-- Name: FUNCTION outbox_tenant_tree_change(); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.outbox_tenant_tree_change() IS 'Writes the outbox event of a tenant-tree change in the same transaction (D3 rule 5, D13).';

--
-- Name: privileged_removal_alert(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.privileged_removal_alert(p_alert_id uuid) RETURNS TABLE(request_id_out uuid, recipient_person_id_out uuid, recipient_current_out boolean, recent_requests_out integer, names_approver_out boolean)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RETURN QUERY
    SELECT a.request_id, a.recipient_person_id,
           EXISTS (SELECT 1
                     FROM core.role_grants g
                     JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
                     JOIN core.roles r ON r.id = g.role_id
                    WHERE g.tenant_id = app.hq_tenant_id()
                      AND r.code = 'security_auditor'
                      AND m.person_id = a.recipient_person_id
                      AND m.status = 'active'
                      AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
                      AND g.status = 'approved'
                      AND g.revoked_at IS NULL
                      AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())),
           (SELECT count(*)::integer FROM core.privileged_removal_requests o
             WHERE o.person_id = q.person_id
               AND o.created_at <= q.created_at
               AND o.created_at > q.created_at - interval '7 days'),
           q.suspension_needs_confirmation
      FROM core.privileged_removal_alerts a
      JOIN core.privileged_removal_requests q ON q.id = a.request_id
     WHERE a.id = p_alert_id;
END
$$;

ALTER FUNCTION core.privileged_removal_alert(p_alert_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION privileged_removal_alert(p_alert_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.privileged_removal_alert(p_alert_id uuid) IS 'Source of the removal alert email: request, recipient, whether they still audit, recent requests (Milestone 1 task 4).';

--
-- Name: privileged_removal_alert_address(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.privileged_removal_alert_address(p_alert_id uuid) RETURNS TABLE(dek_id_out uuid, email_enc_out bytea)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RETURN QUERY
    SELECT p.dek_id, p.email_enc
      FROM core.privileged_removal_alert(p_alert_id) a
      JOIN core.person_pii p ON p.person_id = a.recipient_person_id_out
     WHERE a.recipient_current_out;
END
$$;

ALTER FUNCTION core.privileged_removal_alert_address(p_alert_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION privileged_removal_alert_address(p_alert_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.privileged_removal_alert_address(p_alert_id uuid) IS 'Encrypted email of a current removal-alert recipient, for the email job (Milestone 1 task 4).';

--
-- Name: privileged_removal_expiry_guard(); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.privileged_removal_expiry_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF OLD.status = 'pending'
     AND OLD.expires_at <= pg_catalog.clock_timestamp()
     AND (NEW.decided_by IS NOT NULL
          OR NEW.suspension_confirmed_by IS DISTINCT FROM OLD.suspension_confirmed_by
          OR NEW.suspension_confirmed_at IS DISTINCT FROM OLD.suspension_confirmed_at) THEN
    RAISE EXCEPTION 'core.removal_expired: the request has expired' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION core.privileged_removal_expiry_guard() OWNER TO app_migrator;

--
-- Name: FUNCTION privileged_removal_expiry_guard(); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.privileged_removal_expiry_guard() IS 'Refuses a decision or suspension confirmation on a removal request past its end, by the clock at the write (Milestone 1 task 4).';

--
-- Name: privileged_removal_grants(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_grants
--

CREATE FUNCTION core.privileged_removal_grants(p_request_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_me uuid := app.person_id();
  v_person uuid;
  v_reason text;
  v_grant record;
BEGIN
  SELECT r.person_id, r.reason_code INTO v_person, v_reason
    FROM core.privileged_removal_requests r
   WHERE r.id = p_request_id AND r.status = 'approved'
     AND r.decided_xid = pg_catalog.pg_current_xact_id();
  IF NOT FOUND OR v_me IS NULL THEN
    RAISE EXCEPTION 'core.removal_not_approved_here: no request approved in this transaction'
      USING ERRCODE = '42501';
  END IF;
  FOR v_grant IN
    UPDATE core.role_grants g
       SET status = 'revoked', revoked_at = pg_catalog.now(), revoked_by = v_me,
           revoke_reason = v_reason, row_version = g.row_version + 1,
           updated_at = pg_catalog.now()
      FROM core.memberships m
     WHERE m.tenant_id = g.tenant_id AND m.id = g.membership_id
       AND m.person_id = v_person
       AND g.status = 'approved'
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
    RETURNING g.tenant_id, g.id
  LOOP
    PERFORM core.write_identity_audit(v_grant.tenant_id, 'authorization', 'core.role_grant.revoked',
                                      'core.role_grant', v_grant.id, v_person, v_reason);
  END LOOP;
  FOR v_grant IN
    UPDATE core.role_grants g
       SET status = 'rejected', row_version = g.row_version + 1, updated_at = pg_catalog.now()
     WHERE g.status = 'requested'
       AND (g.requested_by = v_person
            OR g.approved_by = v_person
            OR (g.tenant_id, g.membership_id) IN (
                 SELECT m.tenant_id, m.id FROM core.memberships m WHERE m.person_id = v_person))
    RETURNING g.tenant_id, g.id
  LOOP
    PERFORM core.write_identity_audit(v_grant.tenant_id, 'authorization', 'core.role_grant.rejected',
                                      'core.role_grant', v_grant.id, NULL, 'approver_removed');
  END LOOP;
END
$$;

ALTER FUNCTION core.privileged_removal_grants(p_request_id uuid) OWNER TO fn_core_grants;

--
-- Name: FUNCTION privileged_removal_grants(p_request_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_grants
--

COMMENT ON FUNCTION core.privileged_removal_grants(p_request_id uuid) IS 'Revokes and rejects the grants of the person of a removal approved in this transaction (Milestone 1 task 4).';

--
-- Name: privileged_removal_memberships(uuid, boolean); Type: FUNCTION; Schema: core; Owner: fn_core_memberships
--

CREATE FUNCTION core.privileged_removal_memberships(p_request_id uuid, p_end boolean) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_person uuid;
  v_reason text;
  v_membership record;
  v_revoked uuid;
BEGIN
  SELECT r.person_id, r.reason_code INTO v_person, v_reason
    FROM core.privileged_removal_requests r
   WHERE r.id = p_request_id AND r.status = 'approved'
     AND r.decided_xid = pg_catalog.pg_current_xact_id();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.removal_not_approved_here: no request approved in this transaction'
      USING ERRCODE = '42501';
  END IF;
  IF NOT p_end THEN
    PERFORM 1 FROM core.memberships m
      WHERE m.person_id = v_person AND m.status <> 'ended'
        FOR UPDATE;
    RETURN;
  END IF;
  FOR v_membership IN
    SELECT m.tenant_id, m.id, m.origin FROM core.memberships m
     WHERE m.person_id = v_person AND m.status <> 'ended'
     ORDER BY m.tenant_id, m.id
  LOOP
    UPDATE core.memberships m
       SET status = 'ended',
           valid_to = CASE WHEN m.valid_to IS NULL OR m.valid_to > pg_catalog.now()
                           THEN pg_catalog.now() ELSE m.valid_to END,
           ended_reason = v_reason,
           row_version = m.row_version + 1,
           updated_at = pg_catalog.now()
     WHERE m.tenant_id = v_membership.tenant_id AND m.id = v_membership.id;
    -- Only invitation and new-person memberships have a staff link; a seed
    -- membership (bootstrap runbook) has none, and the link function would
    -- refuse it.
    IF v_membership.origin IN ('invitation', 'new_person') THEN
      PERFORM core.apply_person_link(v_membership.tenant_id, v_person, 'staff', v_membership.id,
                                     NULL, NULL, NULL);
    END IF;
    FOR v_revoked IN
      UPDATE core.invitations i
         SET status = 'revoked', row_version = i.row_version + 1, updated_at = pg_catalog.now()
       WHERE i.tenant_id = v_membership.tenant_id AND i.invited_by = v_person
         AND i.status = 'pending'
      RETURNING i.id
    LOOP
      PERFORM core.write_identity_audit(v_membership.tenant_id, 'admin', 'core.invitation.revoked',
                                        'core.invitation', v_revoked, NULL, 'inviter_left');
    END LOOP;
    PERFORM core.write_identity_audit(v_membership.tenant_id, 'admin', 'core.membership.ended',
                                      'core.membership', v_membership.id, v_person, v_reason);
  END LOOP;
END
$$;

ALTER FUNCTION core.privileged_removal_memberships(p_request_id uuid, p_end boolean) OWNER TO fn_core_memberships;

--
-- Name: FUNCTION privileged_removal_memberships(p_request_id uuid, p_end boolean); Type: COMMENT; Schema: core; Owner: fn_core_memberships
--

COMMENT ON FUNCTION core.privileged_removal_memberships(p_request_id uuid, p_end boolean) IS 'Locks or ends the memberships of the person of a removal approved in this transaction (Milestone 1 task 4).';

--
-- Name: privileged_removal_refusal(uuid, uuid); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.privileged_removal_refusal(p_person_id uuid, p_request_id uuid) RETURNS text
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_request core.privileged_removal_requests%ROWTYPE;
BEGIN
  SELECT * INTO v_request FROM core.privileged_removal_requests r WHERE r.id = p_request_id;
  IF NOT FOUND THEN
    RETURN 'core.removal_not_found';
  END IF;
  IF p_person_id = v_request.person_id THEN
    RETURN 'core.removal_approver_is_target';
  END IF;
  IF p_person_id = v_request.requested_by THEN
    RETURN 'core.removal_approver_is_requester';
  END IF;
  IF NOT core.is_eligible_removal_approver(p_person_id) THEN
    RETURN 'core.removal_approver_not_allowed';
  END IF;
  IF core.removal_approver_conflicted(p_person_id) THEN
    RETURN 'core.removal_approver_conflict';
  END IF;
  RETURN NULL;
END
$$;

ALTER FUNCTION core.privileged_removal_refusal(p_person_id uuid, p_request_id uuid) OWNER TO app_migrator;

--
-- Name: FUNCTION privileged_removal_refusal(p_person_id uuid, p_request_id uuid); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.privileged_removal_refusal(p_person_id uuid, p_request_id uuid) IS 'Why a person may not decide a removal request, or NULL (owner decision 2026-12-19).';

--
-- Name: privileged_removal_requests_view(uuid, uuid, integer); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.privileged_removal_requests_view(p_request_id uuid, p_after_id uuid, p_limit integer) RETURNS TABLE(id_out uuid, person_id_out uuid, requested_by_out uuid, reason_code_out text, status_out text, created_at_out timestamp with time zone, expires_at_out timestamp with time zone, decided_by_out uuid, decided_at_out timestamp with time zone, decision_reason_out text, suspension_needs_confirmation_out boolean, suspension_confirmed_by_out uuid, suspension_confirmed_at_out timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_me uuid := app.person_id();
  v_hq uuid := app.hq_tenant_id();
  v_all boolean;
BEGIN
  v_all := v_me IS NOT NULL AND core.has_permission(v_me, v_hq, 'core.privileged_removal.approve');
  IF v_me IS NULL
     OR NOT (v_all
             OR core.has_permission(v_me, v_hq, 'core.privileged_removal.read')
             OR core.has_permission(v_me, v_hq, 'core.person.offboard')) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not read removal requests'
      USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 101 THEN
    RAISE EXCEPTION 'core.page_limit: the page size is 1 to 101' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT r.id, r.person_id, r.requested_by, r.reason_code,
           CASE WHEN r.status = 'pending' AND r.expires_at <= pg_catalog.now() THEN 'expired'
                ELSE r.status END,
           r.created_at, r.expires_at, r.decided_by, r.decided_at, r.decision_reason,
           r.suspension_needs_confirmation, r.suspension_confirmed_by, r.suspension_confirmed_at
      FROM core.privileged_removal_requests r
     WHERE (v_all OR r.requested_by = v_me)
       AND (p_request_id IS NULL OR r.id = p_request_id)
       AND (p_after_id IS NULL OR r.id > p_after_id)
     ORDER BY r.id
     LIMIT p_limit;
END
$$;

ALTER FUNCTION core.privileged_removal_requests_view(p_request_id uuid, p_after_id uuid, p_limit integer) OWNER TO fn_core_identity;

--
-- Name: FUNCTION privileged_removal_requests_view(p_request_id uuid, p_after_id uuid, p_limit integer); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.privileged_removal_requests_view(p_request_id uuid, p_after_id uuid, p_limit integer) IS 'Removal requests: all for approvers, their own for requesters (Milestone 1 task 4).';

--
-- Name: privileged_removal_unanswered(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.privileged_removal_unanswered(p_request_id uuid) RETURNS TABLE(unanswered_out boolean)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RETURN QUERY
    SELECT (r.status = 'expired' AND r.reason_code = 'suspected_takeover')
      FROM core.privileged_removal_requests r
     WHERE r.id = p_request_id;
END
$$;

ALTER FUNCTION core.privileged_removal_unanswered(p_request_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION privileged_removal_unanswered(p_request_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.privileged_removal_unanswered(p_request_id uuid) IS 'Whether a removal request is an expired suspected takeover, for the worker alert job (Milestone 1 task 4).';

--
-- Name: purge_expired_idempotency_keys(integer); Type: FUNCTION; Schema: core; Owner: fn_core_idempotency
--

CREATE FUNCTION core.purge_expired_idempotency_keys(p_limit integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  purged integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'idempotency.purge_limit: the batch size is 1 to 10000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM core.idempotency_keys k
   WHERE (k.tenant_id, k.principal_id, k.key) IN (
           SELECT e.tenant_id, e.principal_id, e.key
             FROM core.idempotency_keys e
            WHERE e.expires_at < pg_catalog.now()
            ORDER BY e.expires_at
            LIMIT p_limit);
  GET DIAGNOSTICS purged = ROW_COUNT;
  RETURN purged;
END
$$;

ALTER FUNCTION core.purge_expired_idempotency_keys(p_limit integer) OWNER TO fn_core_idempotency;

--
-- Name: FUNCTION purge_expired_idempotency_keys(p_limit integer); Type: COMMENT; Schema: core; Owner: fn_core_idempotency
--

COMMENT ON FUNCTION core.purge_expired_idempotency_keys(p_limit integer) IS 'Retention purge of core.idempotency_keys (OBX-6): deletes up to p_limit expired rows.';

--
-- Name: purge_expired_session_revocations(integer); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.purge_expired_session_revocations(p_limit integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  purged integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'core.purge_limit: the batch size is 1 to 10000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM core.session_revocations s
   WHERE (s.idp_issuer, s.session_id) IN (
           SELECT e.idp_issuer, e.session_id
             FROM core.session_revocations e
            WHERE e.expires_at < pg_catalog.now()
            ORDER BY e.expires_at
            LIMIT p_limit);
  GET DIAGNOSTICS purged = ROW_COUNT;
  RETURN purged;
END
$$;

ALTER FUNCTION core.purge_expired_session_revocations(p_limit integer) OWNER TO fn_core_identity;

--
-- Name: FUNCTION purge_expired_session_revocations(p_limit integer); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.purge_expired_session_revocations(p_limit integer) IS 'Retention purge of the session denylist (IDN-4): deletes up to p_limit expired rows.';

--
-- Name: record_idp_logout(text, text, text, timestamp with time zone); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.record_idp_logout(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF p_session_id IS NOT NULL THEN
    INSERT INTO core.session_revocations (idp_issuer, session_id, expires_at)
    VALUES (p_idp_issuer, p_session_id, pg_catalog.now() + interval '11 hours')
    ON CONFLICT DO NOTHING;
  ELSIF p_idp_subject IS NOT NULL AND p_issued_at IS NOT NULL THEN
    UPDATE core.accounts a
       SET tokens_revoked_before = GREATEST(coalesce(a.tokens_revoked_before, '-infinity'),
                                            LEAST(p_issued_at, pg_catalog.now())
                                              + interval '1 second'),
           row_version = a.row_version + 1, updated_at = pg_catalog.now()
     WHERE a.idp_issuer = p_idp_issuer AND a.idp_subject = p_idp_subject;
  ELSE
    RAISE EXCEPTION 'core.logout_target_missing: a session id or a subject is required'
      USING ERRCODE = '22023';
  END IF;
  PERFORM core.write_identity_audit(app.hq_tenant_id(), 'authentication', 'core.session.revoked',
                                    'core.session', NULL, NULL, 'idp_logout');
END
$$;

ALTER FUNCTION core.record_idp_logout(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone) OWNER TO fn_core_identity;

--
-- Name: FUNCTION record_idp_logout(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.record_idp_logout(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone) IS 'Feeds the session denylist and token cut-off from Keycloak logouts (IDN-4).';

--
-- Name: record_offboarding_finished(uuid, boolean); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.record_offboarding_finished(p_request_id uuid, p_succeeded boolean) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_person uuid;
BEGIN
  SELECT r.person_id INTO v_person FROM core.offboarding_requests r
   WHERE r.id = p_request_id AND r.status = 'consumed';
  IF NOT FOUND OR p_succeeded IS NULL THEN
    RAISE EXCEPTION 'core.request_not_consumed: no consumed offboarding request with this id'
      USING ERRCODE = '22023';
  END IF;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'account_change', 'core.offboarding.finished',
          CASE WHEN p_succeeded THEN 'success' ELSE 'failure' END, 'owner_command', 'system',
          NULL, 'core.offboarding_request', p_request_id, app.hq_tenant_id(), v_person);
END
$$;

ALTER FUNCTION core.record_offboarding_finished(p_request_id uuid, p_succeeded boolean) OWNER TO fn_core_identity;

--
-- Name: FUNCTION record_offboarding_finished(p_request_id uuid, p_succeeded boolean); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.record_offboarding_finished(p_request_id uuid, p_succeeded boolean) IS 'Audit event of the owner command that finishes an offboarding (R2-S3).';

--
-- Name: record_provisioned_account(uuid, uuid, text, text); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.record_provisioned_account(p_tenant_id uuid, p_membership_id uuid, p_idp_issuer text, p_idp_subject text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_person uuid;
  v_account uuid;
BEGIN
  SELECT m.person_id INTO v_person
    FROM core.memberships m
   WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id
     AND m.origin = 'new_person' AND m.status = 'active'
     AND m.valid_from <= pg_catalog.now()
     AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now());
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.provisioning_not_eligible: no live administrator-created membership with this id'
      USING ERRCODE = '42501';
  END IF;
  SELECT a.id INTO v_account FROM core.accounts a
   WHERE a.person_id = v_person AND a.idp_issuer = p_idp_issuer AND a.idp_subject = p_idp_subject;
  IF FOUND THEN
    RETURN v_account;
  END IF;
  IF EXISTS (SELECT 1 FROM core.accounts a WHERE a.person_id = v_person) THEN
    RAISE EXCEPTION 'core.account_exists: the person already has an account'
      USING ERRCODE = '42501';
  END IF;
  -- The unique (issuer, subject) key refuses an identity that belongs to
  -- another person (23505).
  INSERT INTO core.accounts (person_id, idp_issuer, idp_subject)
  VALUES (v_person, p_idp_issuer, p_idp_subject)
  RETURNING id INTO v_account;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'account_change', 'core.account.provisioned',
          'success', 'new_person', 'system', NULL, 'core.membership', p_membership_id,
          p_tenant_id, v_person);
  RETURN v_account;
END
$$;

ALTER FUNCTION core.record_provisioned_account(p_tenant_id uuid, p_membership_id uuid, p_idp_issuer text, p_idp_subject text) OWNER TO fn_core_identity;

--
-- Name: FUNCTION record_provisioned_account(p_tenant_id uuid, p_membership_id uuid, p_idp_issuer text, p_idp_subject text); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.record_provisioned_account(p_tenant_id uuid, p_membership_id uuid, p_idp_issuer text, p_idp_subject text) IS 'Records the Keycloak identity created for an administrator-created person (task 3, Q3).';

--
-- Name: record_refdata_run(text, text, bigint, bigint, bigint, timestamp with time zone, boolean); Type: FUNCTION; Schema: core; Owner: fn_core_refdata
--

CREATE FUNCTION core.record_refdata_run(p_checksum text, p_status text, p_inserted bigint, p_updated bigint, p_deleted bigint, p_started_at timestamp with time zone, p_includes_fixtures boolean) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_id uuid := app.uuidv7();
BEGIN
  INSERT INTO core.refdata_sync_runs (id, checksum, status, inserted, updated, deleted, started_at,
                                      includes_fixtures)
  VALUES (v_id, p_checksum, p_status, p_inserted, p_updated, p_deleted, p_started_at,
          p_includes_fixtures);
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin',
          CASE WHEN p_status = 'applied' THEN 'core.refdata.applied' ELSE 'core.refdata.failed' END,
          CASE WHEN p_status = 'applied' THEN 'success' ELSE 'failure' END,
          -- The reason code tells a run with fake fixture rows apart (R2-S2).
          CASE WHEN p_includes_fixtures THEN 'refdata_sync_fixtures' ELSE 'refdata_sync' END,
          'system', NULL, 'core.refdata_sync_run', v_id, app.hq_tenant_id());
  RETURN v_id;
END
$$;

ALTER FUNCTION core.record_refdata_run(p_checksum text, p_status text, p_inserted bigint, p_updated bigint, p_deleted bigint, p_started_at timestamp with time zone, p_includes_fixtures boolean) OWNER TO fn_core_refdata;

--
-- Name: FUNCTION record_refdata_run(p_checksum text, p_status text, p_inserted bigint, p_updated bigint, p_deleted bigint, p_started_at timestamp with time zone, p_includes_fixtures boolean); Type: COMMENT; Schema: core; Owner: fn_core_refdata
--

COMMENT ON FUNCTION core.record_refdata_run(p_checksum text, p_status text, p_inserted bigint, p_updated bigint, p_deleted bigint, p_started_at timestamp with time zone, p_includes_fixtures boolean) IS 'Records one reference-data apply and its audit event (task 1, D2, D23).';

--
-- Name: record_staff_provisioning_refused(uuid, uuid, text); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.record_staff_provisioning_refused(p_tenant_id uuid, p_membership_id uuid, p_reason_code text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  v_person uuid;
BEGIN
  IF p_reason_code IS NULL OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$' THEN
    RAISE EXCEPTION 'core.reason_invalid: a reason code is required' USING ERRCODE = '22023';
  END IF;
  SELECT m.person_id INTO v_person
    FROM core.memberships m
   WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id AND m.origin = 'new_person';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.provisioning_not_eligible: no administrator-created membership with this id'
      USING ERRCODE = '42501';
  END IF;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'account_change',
          'core.account.provisioning_refused', 'failure', p_reason_code, 'system', NULL,
          'core.membership', p_membership_id, p_tenant_id, v_person);
END
$_$;

ALTER FUNCTION core.record_staff_provisioning_refused(p_tenant_id uuid, p_membership_id uuid, p_reason_code text) OWNER TO fn_core_identity;

--
-- Name: FUNCTION record_staff_provisioning_refused(p_tenant_id uuid, p_membership_id uuid, p_reason_code text); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.record_staff_provisioning_refused(p_tenant_id uuid, p_membership_id uuid, p_reason_code text) IS 'Audit event of a refused staff provisioning (task 3).';

--
-- Name: register_person(text, text, bytea, integer, uuid, bytea, bytea, bytea, bytea, integer); Type: FUNCTION; Schema: core; Owner: fn_core_memberships
--

CREATE FUNCTION core.register_person(p_idp_issuer text, p_idp_subject text, p_identity_hmac bytea, p_identity_hmac_key_version integer, p_dek_id uuid, p_given_name_enc bytea, p_family_name_enc bytea, p_email_enc bytea, p_email_hmac bytea, p_hmac_key_version integer) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_person uuid := app.uuidv7();
BEGIN
  IF app.person_id() IS NOT NULL OR pg_catalog.cardinality(app.tenant_ids()) > 0
     OR app.scope_all() THEN
    RAISE EXCEPTION 'core.register_fresh_session: register only from a session without a person or scope'
      USING ERRCODE = '42501';
  END IF;
  IF p_email_enc IS NULL OR p_email_hmac IS NULL THEN
    RAISE EXCEPTION 'core.register_email_required: a verified email is required' USING ERRCODE = '22023';
  END IF;
  INSERT INTO core.persons (id, identity_hmac, identity_hmac_key_version)
  VALUES (v_person, p_identity_hmac, p_identity_hmac_key_version);
  INSERT INTO core.person_pii (person_id, dek_id, given_name_enc, family_name_enc, email_enc,
                               email_hmac, email_verified_at, hmac_key_version)
  VALUES (v_person, p_dek_id, p_given_name_enc, p_family_name_enc, p_email_enc, p_email_hmac,
          pg_catalog.now(), p_hmac_key_version);
  INSERT INTO core.accounts (person_id, idp_issuer, idp_subject)
  VALUES (v_person, p_idp_issuer, p_idp_subject);
  PERFORM core.write_identity_audit(app.hq_tenant_id(), 'account_change', 'core.person.registered',
                                    'core.person', v_person, v_person, NULL);
  RETURN v_person;
END
$$;

ALTER FUNCTION core.register_person(p_idp_issuer text, p_idp_subject text, p_identity_hmac bytea, p_identity_hmac_key_version integer, p_dek_id uuid, p_given_name_enc bytea, p_family_name_enc bytea, p_email_enc bytea, p_email_hmac bytea, p_hmac_key_version integer) OWNER TO fn_core_memberships;

--
-- Name: FUNCTION register_person(p_idp_issuer text, p_idp_subject text, p_identity_hmac bytea, p_identity_hmac_key_version integer, p_dek_id uuid, p_given_name_enc bytea, p_family_name_enc bytea, p_email_enc bytea, p_email_hmac bytea, p_hmac_key_version integer); Type: COMMENT; Schema: core; Owner: fn_core_memberships
--

COMMENT ON FUNCTION core.register_person(p_idp_issuer text, p_idp_subject text, p_identity_hmac bytea, p_identity_hmac_key_version integer, p_dek_id uuid, p_given_name_enc bytea, p_family_name_enc bytea, p_email_enc bytea, p_email_hmac bytea, p_hmac_key_version integer) IS 'Creates a self-registered person with a verified email and their account (IDN-3).';

--
-- Name: reject_privileged_removal(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.reject_privileged_removal(p_request_id uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_me uuid := app.person_id();
  v_hq uuid := app.hq_tenant_id();
  v_request core.privileged_removal_requests%ROWTYPE;
  v_refusal text;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 12);
  SELECT * INTO v_request FROM core.privileged_removal_requests r
   WHERE r.id = p_request_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.removal_not_found: no removal request with this id' USING ERRCODE = '22023';
  END IF;
  v_refusal := core.privileged_removal_refusal(v_me, p_request_id);
  IF v_refusal IS NOT NULL THEN
    RAISE EXCEPTION '%: the caller may not decide this removal', v_refusal USING ERRCODE = '42501';
  END IF;
  IF v_request.status <> 'pending' THEN
    RAISE EXCEPTION 'core.removal_not_pending: the request was already decided' USING ERRCODE = '55000';
  END IF;
  IF v_request.expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'core.removal_expired: the request has expired' USING ERRCODE = '55000';
  END IF;
  UPDATE core.privileged_removal_requests r
     SET status = 'rejected', decided_by = v_me, decided_at = pg_catalog.now()
   WHERE r.id = p_request_id;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (v_hq, pg_catalog.now(), 1, 'account_change', 'core.privileged_removal.rejected',
          'success', NULL, 'person', v_me, 'core.privileged_removal_request', p_request_id, v_hq,
          v_request.person_id);
  RETURN v_request.person_id;
END
$$;

ALTER FUNCTION core.reject_privileged_removal(p_request_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION reject_privileged_removal(p_request_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.reject_privileged_removal(p_request_id uuid) IS 'Refuses a removal request (Milestone 1 task 4); the token cut-off stays where it is.';

--
-- Name: reject_role_grant(uuid, uuid); Type: FUNCTION; Schema: core; Owner: fn_core_grants
--

CREATE FUNCTION core.reject_role_grant(p_tenant_id uuid, p_grant_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_me uuid := app.person_id();
  v_role uuid;
  v_status text;
  v_requester uuid;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  SELECT g.role_id, g.status, g.requested_by INTO v_role, v_status, v_requester
    FROM core.role_grants g
   WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id
     FOR UPDATE;
  IF NOT FOUND OR v_status <> 'requested' THEN
    RAISE EXCEPTION 'core.grant_not_pending: no pending grant with this id' USING ERRCODE = '22023';
  END IF;
  IF v_requester <> v_me AND NOT core.can_grant_role(v_me, p_tenant_id, v_role) THEN
    RAISE EXCEPTION 'core.grant_not_allowed: the caller may not reject this grant'
      USING ERRCODE = '42501';
  END IF;
  UPDATE core.role_grants g
     SET status = 'rejected', row_version = g.row_version + 1, updated_at = pg_catalog.now()
   WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id;
  PERFORM core.write_identity_audit(p_tenant_id, 'authorization', 'core.role_grant.rejected',
                                    'core.role_grant', p_grant_id, NULL, NULL);
END
$$;

ALTER FUNCTION core.reject_role_grant(p_tenant_id uuid, p_grant_id uuid) OWNER TO fn_core_grants;

--
-- Name: FUNCTION reject_role_grant(p_tenant_id uuid, p_grant_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_grants
--

COMMENT ON FUNCTION core.reject_role_grant(p_tenant_id uuid, p_grant_id uuid) IS 'Rejects or withdraws a requested grant (D16).';

--
-- Name: reject_tenant_status_change(uuid, text); Type: FUNCTION; Schema: core; Owner: fn_core_tenancy
--

CREATE FUNCTION core.reject_tenant_status_change(p_change_id uuid, p_reason_code text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  v_me uuid := app.person_id();
  v_tenant core.tenants%ROWTYPE;
  v_change core.tenant_status_changes%ROWTYPE;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.permission_denied: a signed-in person is required' USING ERRCODE = '42501';
  END IF;
  IF p_reason_code IS NULL OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$' THEN
    RAISE EXCEPTION 'core.reason_invalid: a reason code is required' USING ERRCODE = '22023';
  END IF;
  v_tenant := core.lock_lifecycle_tenant(core.lifecycle_change_tenant(p_change_id));
  SELECT * INTO v_change FROM core.tenant_status_changes c
   WHERE c.tenant_id = v_tenant.id AND c.id = p_change_id FOR UPDATE;
  IF v_change.state <> 'pending' THEN
    RAISE EXCEPTION 'core.tenant_change_not_pending: the change is not waiting for approval'
      USING ERRCODE = '55000';
  END IF;
  IF NOT core.holds_hq_permission(v_me, v_change.permission_code) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not decide this change'
      USING ERRCODE = '42501';
  END IF;
  UPDATE core.tenant_status_changes c
     SET state = 'rejected', decided_by = v_me, decided_at = pg_catalog.now(),
         decision_reason_code = p_reason_code, row_version = c.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE c.tenant_id = v_tenant.id AND c.id = p_change_id;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, details)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin', 'core.tenant.status_change_rejected',
          'success', p_reason_code, 'person', v_me, 'core.tenant', v_tenant.id, v_tenant.id,
          pg_catalog.convert_to('{"change_id":"' || p_change_id::text || '"}', 'UTF8'));
  INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                           aggregate_type, aggregate_id, payload)
  VALUES (v_tenant.id, 'person', v_me, 'core.tenant.status_change_rejected', 1, 'core.tenant',
          v_tenant.id,
          pg_catalog.jsonb_build_object('tenant_id', v_tenant.id, 'change_id', p_change_id,
                                        'reason_code', p_reason_code));
  RETURN p_change_id;
END
$_$;

ALTER FUNCTION core.reject_tenant_status_change(p_change_id uuid, p_reason_code text) OWNER TO fn_core_tenancy;

--
-- Name: FUNCTION reject_tenant_status_change(p_change_id uuid, p_reason_code text); Type: COMMENT; Schema: core; Owner: fn_core_tenancy
--

COMMENT ON FUNCTION core.reject_tenant_status_change(p_change_id uuid, p_reason_code text) IS 'Closes a pending lifecycle change without applying it (Decision 9).';

--
-- Name: role_conflicts; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.role_conflicts (
    role_a_id uuid NOT NULL,
    role_b_id uuid NOT NULL,
    reason text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT role_conflicts_ordered CHECK ((role_a_id < role_b_id)),
    CONSTRAINT role_conflicts_reason_format CHECK ((reason ~ '^[a-z][a-z0-9_]{0,63}$'::text))
);

ALTER TABLE core.role_conflicts OWNER TO app_migrator;

--
-- Name: TABLE role_conflicts; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.role_conflicts IS 'Static separation of duties (D16, kind R), checked across overlapping scopes.';

--
-- Name: COLUMN role_conflicts.role_a_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_conflicts.role_a_id IS 'class=public';

--
-- Name: COLUMN role_conflicts.role_b_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_conflicts.role_b_id IS 'class=public';

--
-- Name: COLUMN role_conflicts.reason; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_conflicts.reason IS 'class=public';

--
-- Name: COLUMN role_conflicts.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.role_conflicts.created_at IS 'class=internal';

--
-- Name: removal_approver_conflicted(uuid); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.removal_approver_conflicted(p_person_id uuid) RETURNS boolean
    LANGUAGE sql STABLE
    RETURN (core.has_permission(p_person_id, app.hq_tenant_id(), 'core.person.offboard'::text) OR (EXISTS (SELECT 1 FROM (((((core.role_grants a JOIN core.memberships am ON (((am.tenant_id = a.tenant_id) AND (am.id = a.membership_id)))) JOIN core.roles ar ON ((ar.id = a.role_id))) JOIN core.role_grants o ON ((o.role_id <> a.role_id))) JOIN core.memberships om ON (((om.tenant_id = o.tenant_id) AND (om.id = o.membership_id)))) JOIN core.role_conflicts c ON (((c.role_a_id = LEAST(a.role_id, o.role_id)) AND (c.role_b_id = GREATEST(a.role_id, o.role_id))))) WHERE ((am.person_id = removal_approver_conflicted.p_person_id) AND (om.person_id = removal_approver_conflicted.p_person_id) AND (ar.code = ANY (ARRAY['privacy_officer'::text, 'security_auditor'::text])) AND (a.status = 'approved'::text) AND (a.revoked_at IS NULL) AND ((a.valid_to IS NULL) OR (a.valid_to > now())) AND (o.status = 'approved'::text) AND (o.revoked_at IS NULL) AND ((o.valid_to IS NULL) OR (o.valid_to > now())) AND (am.status <> 'ended'::text) AND (om.status <> 'ended'::text)))));

ALTER FUNCTION core.removal_approver_conflicted(p_person_id uuid) OWNER TO app_migrator;

--
-- Name: FUNCTION removal_approver_conflicted(p_person_id uuid); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.removal_approver_conflicted(p_person_id uuid) IS 'True when a person is in conflict as a removal approver (Milestone 1 task 4).';

--
-- Name: reparent_tenant(uuid, uuid, timestamp with time zone); Type: FUNCTION; Schema: core; Owner: fn_core_tenancy
--

CREATE FUNCTION core.reparent_tenant(p_tenant_id uuid, p_new_parent_id uuid, p_valid_from timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_tenant core.tenants%ROWTYPE;
  v_parent core.tenants%ROWTYPE;
  v_current core.tenant_parents%ROWTYPE;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'core.reparent_tenant() runs only in READ COMMITTED'
      USING ERRCODE = '25001';
  END IF;
  -- Two-key form: the IVU namespace and the tree key (apps/api/AGENTS.md,
  -- platform/db/advisory-locks.ts), so no other lock can collide with it.
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 1);

  IF NOT app.scope_all() THEN
    RAISE EXCEPTION 'only HQ with all-tenant scope may re-parent a tenant' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_tenant FROM core.tenants t WHERE t.id = p_tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown tenant' USING ERRCODE = '22023';
  END IF;
  IF v_tenant.type = 'hq' THEN
    RAISE EXCEPTION 'the HQ tenant has no parent' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_parent FROM core.tenants t WHERE t.id = p_new_parent_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown parent tenant' USING ERRCODE = '22023';
  END IF;
  IF v_parent.status <> 'active' THEN
    RAISE EXCEPTION 'the parent tenant is not active' USING ERRCODE = '22023';
  END IF;
  -- A tenant and its parent live in the same cell; moving cells is a
  -- transfer job (D23, review SEC-N6).
  IF v_parent.home_cell <> v_tenant.home_cell THEN
    RAISE EXCEPTION 'the new parent is in another cell; use the cell transfer job'
      USING ERRCODE = '22023';
  END IF;
  -- No cycle: the new parent may not be the tenant or one of its descendants.
  -- Checked before the type rule, so it holds whatever the type rules allow.
  IF EXISTS (
    SELECT 1 FROM core.tenant_closure c
     WHERE c.ancestor_id = p_tenant_id AND c.descendant_id = p_new_parent_id
  ) THEN
    RAISE EXCEPTION 'the new parent is inside the tenant''s own subtree (cycle)'
      USING ERRCODE = '23514';
  END IF;
  IF NOT core.tenant_parent_type_allowed(v_tenant.type, v_parent.type) THEN
    RAISE EXCEPTION 'a % tenant cannot sit under a % tenant', v_tenant.type, v_parent.type
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_current FROM core.tenant_parents p
   WHERE p.tenant_id = p_tenant_id AND p.valid_to IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the tenant has no current parent' USING ERRCODE = '22023';
  END IF;
  IF v_current.parent_id = p_new_parent_id THEN
    RAISE EXCEPTION 'the tenant already has this parent' USING ERRCODE = '22023';
  END IF;
  -- The closure is the current tree, so the change takes effect now. No
  -- back-dating (lead decision 2026-12-18): valid_from may be at most
  -- 5 minutes in the past, until finance period closing exists. No future
  -- date either: the closure would show the new parent before valid_from.
  IF p_valid_from IS NULL OR p_valid_from <= v_current.valid_from
     OR p_valid_from < pg_catalog.now() - interval '5 minutes'
     OR p_valid_from > pg_catalog.now() THEN
    RAISE EXCEPTION 'valid_from must be within the last 5 minutes, after the current parent row starts'
      USING ERRCODE = '22023';
  END IF;

  UPDATE core.tenant_parents p SET valid_to = p_valid_from
   WHERE p.tenant_id = p_tenant_id AND p.valid_from = v_current.valid_from;
  INSERT INTO core.tenant_parents (tenant_id, valid_from, parent_id)
  VALUES (p_tenant_id, p_valid_from, p_new_parent_id);

  -- Detach the subtree from its old ancestors, then attach it to the new ones.
  DELETE FROM core.tenant_closure c
   WHERE c.descendant_id IN (SELECT s.descendant_id FROM core.tenant_closure s
                              WHERE s.ancestor_id = p_tenant_id)
     AND c.ancestor_id IN (SELECT a.ancestor_id FROM core.tenant_closure a
                            WHERE a.descendant_id = p_tenant_id AND a.ancestor_id <> p_tenant_id);
  INSERT INTO core.tenant_closure (ancestor_id, descendant_id, depth)
  SELECT a.ancestor_id, s.descendant_id, a.depth + s.depth + 1
    FROM core.tenant_closure a
   CROSS JOIN core.tenant_closure s
   WHERE a.descendant_id = p_new_parent_id AND s.ancestor_id = p_tenant_id;
END
$$;

ALTER FUNCTION core.reparent_tenant(p_tenant_id uuid, p_new_parent_id uuid, p_valid_from timestamp with time zone) OWNER TO fn_core_tenancy;

--
-- Name: FUNCTION reparent_tenant(p_tenant_id uuid, p_new_parent_id uuid, p_valid_from timestamp with time zone); Type: COMMENT; Schema: core; Owner: fn_core_tenancy
--

COMMENT ON FUNCTION core.reparent_tenant(p_tenant_id uuid, p_new_parent_id uuid, p_valid_from timestamp with time zone) IS 'The only way to move a tenant (D13): HQ scope, type and cycle checks under the tree lock.';

--
-- Name: request_offboarding(uuid, text); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.request_offboarding(p_person_id uuid, p_reason_code text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  v_me uuid := app.person_id();
  v_id uuid;
  v_reason text;
BEGIN
  IF p_reason_code IS NULL OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$' THEN
    RAISE EXCEPTION 'core.reason_invalid: a reason code is required' USING ERRCODE = '22023';
  END IF;
  IF v_me IS NULL OR p_person_id IS NULL OR NOT EXISTS (
       SELECT 1 FROM core.memberships m
        WHERE m.person_id = p_person_id AND m.status <> 'ended'
          AND core.has_permission(v_me, m.tenant_id, 'core.person.offboard')) THEN
    RAISE EXCEPTION 'core.person_out_of_scope: the caller may not offboard this person'
      USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM core.memberships m
              WHERE m.person_id = p_person_id AND m.status <> 'ended'
                AND NOT core.has_permission(v_me, m.tenant_id, 'core.person.offboard')) THEN
    RAISE EXCEPTION 'core.offboard_other_tenants: the person also works for another tenant'
      USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM core.memberships m
              WHERE m.person_id = p_person_id AND m.status <> 'ended' AND m.kind = 'owner')
     AND NOT core.has_permission(v_me, app.hq_tenant_id(), 'core.person.offboard') THEN
    RAISE EXCEPTION 'core.permission_denied: offboarding an owner needs the HQ permission'
      USING ERRCODE = '42501';
  END IF;
  IF core.holds_unremovable_role(v_me, p_person_id) THEN
    RAISE EXCEPTION 'core.target_protected: the person holds a role the caller may not remove'
      USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM core.person_tenant_links l
              WHERE l.person_id = p_person_id AND l.reason <> 'staff'
                AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now())) THEN
    RAISE EXCEPTION 'core.offboard_learner: a student or applicant keeps their account'
      USING ERRCODE = '42501';
  END IF;
  SELECT r.id, r.reason_code INTO v_id, v_reason FROM core.offboarding_requests r
   WHERE r.person_id = p_person_id AND r.actor_person_id = v_me AND r.status = 'pending'
   ORDER BY r.id
   LIMIT 1
     FOR UPDATE;
  IF FOUND THEN
    UPDATE core.offboarding_requests r
       SET published_at = pg_catalog.now()
     WHERE r.id = v_id AND r.published_at < pg_catalog.now() - interval '10 minutes';
    IF FOUND THEN
      INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                               aggregate_type, aggregate_id, payload)
      -- The event repeats the request as stored, never this call's reason (R3-N1).
      VALUES (app.hq_tenant_id(), 'person', v_me, 'core.offboarding.requested', 1,
              'core.offboarding_request', v_id,
              pg_catalog.jsonb_build_object('request_id', v_id, 'person_id', p_person_id,
                                            'reason_code', v_reason));
    END IF;
    RETURN v_id;
  END IF;
  INSERT INTO core.offboarding_requests (person_id, actor_person_id, reason_code)
  VALUES (p_person_id, v_me, p_reason_code)
  RETURNING id INTO v_id;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'account_change',
          'core.offboarding.requested', 'success', p_reason_code, 'person', v_me,
          'core.person', p_person_id, app.hq_tenant_id(), p_person_id);
  INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                           aggregate_type, aggregate_id, payload)
  VALUES (app.hq_tenant_id(), 'person', v_me, 'core.offboarding.requested', 1,
          'core.offboarding_request', v_id,
          pg_catalog.jsonb_build_object('request_id', v_id, 'person_id', p_person_id,
                                        'reason_code', p_reason_code));
  RETURN v_id;
END
$_$;

ALTER FUNCTION core.request_offboarding(p_person_id uuid, p_reason_code text) OWNER TO fn_core_identity;

--
-- Name: FUNCTION request_offboarding(p_person_id uuid, p_reason_code text); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.request_offboarding(p_person_id uuid, p_reason_code text) IS 'Writes an offboarding request for the calling administrator after the offboarding checks (OPS-05, R2-S3).';

--
-- Name: request_privileged_removal(uuid, text); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.request_privileged_removal(p_person_id uuid, p_reason_code text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  v_me uuid := app.person_id();
  v_hq uuid := app.hq_tenant_id();
  v_id uuid;
  v_row record;
  v_recent integer;
  v_names_approver boolean;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_reason_code IS NULL OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$' THEN
    RAISE EXCEPTION 'core.reason_invalid: a reason code is required' USING ERRCODE = '22023';
  END IF;
  IF NOT core.has_permission(v_me, v_hq, 'core.person.offboard') THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not ask for this removal'
      USING ERRCODE = '42501';
  END IF;
  IF p_person_id IS NULL OR p_person_id = v_me THEN
    RAISE EXCEPTION 'core.removal_self: nobody asks for their own removal' USING ERRCODE = '42501';
  END IF;
  -- Requests and decisions run one at a time (review N1, N2): crossed
  -- requests and the limits below cannot race. Two-key form, key 12
  -- (platform/db/advisory-locks.ts).
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 12);
  -- A person whose own removal is open asks for nobody's (S1 d).
  IF EXISTS (SELECT 1 FROM core.privileged_removal_requests r
              WHERE r.person_id = v_me AND r.status = 'pending'
                AND r.expires_at > pg_catalog.now()) THEN
    RAISE EXCEPTION 'core.removal_actor_under_removal: the caller is under an open removal request'
      USING ERRCODE = '42501';
  END IF;
  IF NOT core.holds_hq_privileged_role(p_person_id) THEN
    RAISE EXCEPTION 'core.removal_target_not_privileged: the person holds no HQ privileged role'
      USING ERRCODE = '22023';
  END IF;
  -- Requests past their end are marked expired, each with its audit event (N3).
  FOR v_row IN
    UPDATE core.privileged_removal_requests r
       SET status = 'expired'
     WHERE r.status = 'pending' AND r.expires_at <= pg_catalog.now()
       AND (r.person_id = p_person_id OR r.requested_by = v_me)
    RETURNING r.id, r.person_id, r.reason_code
  LOOP
    INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                              reason_code, actor_type, actor_id, target_type, target_id,
                              target_tenant_id, subject_person_id)
    VALUES (v_hq, pg_catalog.now(), 1, 'account_change', 'core.privileged_removal.expired',
            'success', 'expired_unanswered', 'person', v_me, 'core.privileged_removal_request',
            v_row.id, v_hq, v_row.person_id);
    -- An unanswered suspected takeover is never expired silently (review
    -- round 3, R2-S1): the worker turns this event into the same alert the
    -- expiry sweep raises.
    IF v_row.reason_code = 'suspected_takeover' THEN
      INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                               aggregate_type, aggregate_id, payload)
      VALUES (v_hq, 'person', v_me, 'core.privileged_removal.expired_unanswered', 1,
              'core.privileged_removal_request', v_row.id,
              pg_catalog.jsonb_build_object('request_id', v_row.id));
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM core.privileged_removal_requests r
              WHERE r.person_id = p_person_id AND r.status = 'pending') THEN
    RAISE EXCEPTION 'core.removal_already_requested: a removal of this person is already open'
      USING ERRCODE = '55000';
  END IF;
  -- At most one open request per requester (S1 b).
  IF EXISTS (SELECT 1 FROM core.privileged_removal_requests r
              WHERE r.requested_by = v_me AND r.status = 'pending') THEN
    RAISE EXCEPTION 'core.removal_requester_busy: the caller already has an open removal request'
      USING ERRCODE = '55000';
  END IF;
  -- At most one suspected-takeover request per requester per 24 hours,
  -- whoever it names (review round 2).
  IF p_reason_code = 'suspected_takeover' AND EXISTS (
       SELECT 1 FROM core.privileged_removal_requests r
        WHERE r.requested_by = v_me AND r.reason_code = 'suspected_takeover'
          AND r.created_at > pg_catalog.now() - interval '24 hours') THEN
    RAISE EXCEPTION 'core.removal_takeover_limit: one suspected-takeover request per 24 hours'
      USING ERRCODE = '55000';
  END IF;
  -- No new request about the same person from the same requester within
  -- 24 hours of a refusal or an expiry (S1 c).
  IF EXISTS (SELECT 1 FROM core.privileged_removal_requests r
              WHERE r.requested_by = v_me AND r.person_id = p_person_id
                AND ((r.status = 'rejected'
                      AND r.decided_at > pg_catalog.now() - interval '24 hours')
                     OR (r.status = 'expired'
                         AND r.expires_at > pg_catalog.now() - interval '24 hours'))) THEN
    RAISE EXCEPTION 'core.removal_cooling_down: wait 24 hours after a refused or expired request'
      USING ERRCODE = '55000';
  END IF;
  -- A suspected takeover of an approver waits for a second approver before
  -- it suspends anything (review round 2: no approver lockout by one person).
  -- Only a person who could actually decide (eligible and not in conflict)
  -- counts as an approver here (final review).
  v_names_approver := p_reason_code = 'suspected_takeover'
                      AND core.is_eligible_removal_approver(p_person_id)
                      AND NOT core.removal_approver_conflicted(p_person_id);
  INSERT INTO core.privileged_removal_requests (person_id, requested_by, reason_code, expires_at,
                                                suspension_needs_confirmation)
  VALUES (p_person_id, v_me, p_reason_code, pg_catalog.now() + interval '24 hours',
          v_names_approver)
  RETURNING id INTO v_id;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (v_hq, pg_catalog.now(), 1, 'account_change', 'core.privileged_removal.requested',
          'success', p_reason_code, 'person', v_me, 'core.privileged_removal_request', v_id, v_hq,
          p_person_id);
  -- A person asked about again within 7 days is flagged (S1 f); the alert
  -- email shows the same count.
  SELECT count(*) INTO v_recent FROM core.privileged_removal_requests r
   WHERE r.person_id = p_person_id AND r.created_at > pg_catalog.now() - interval '7 days';
  IF v_recent > 1 THEN
    INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                              reason_code, actor_type, actor_id, target_type, target_id,
                              target_tenant_id, subject_person_id, severity)
    VALUES (v_hq, pg_catalog.now(), 1, 'account_change', 'core.privileged_removal.repeated',
            'success', 'repeated_within_7_days', 'person', v_me,
            'core.privileged_removal_request', v_id, v_hq, p_person_id, 'high');
  END IF;
  IF v_names_approver THEN
    INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                              reason_code, actor_type, actor_id, target_type, target_id,
                              target_tenant_id, subject_person_id, severity)
    VALUES (v_hq, pg_catalog.now(), 1, 'account_change', 'core.privileged_removal.approver_named',
            'success', 'suspension_needs_confirmation', 'person', v_me,
            'core.privileged_removal_request', v_id, v_hq, p_person_id, 'high');
  END IF;
  -- The target is signed out at once: the API refuses every token from an
  -- earlier sign-in, and the account trigger's `core.account.tokens_revoked`
  -- event makes the sign-out job end their Keycloak sessions (IDN-4).
  UPDATE core.accounts a
     SET tokens_revoked_before = pg_catalog.now(), row_version = a.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE a.person_id = p_person_id;
  PERFORM core.write_identity_audit(v_hq, 'account_change', 'core.account.tokens_revoked',
                                    'core.person', p_person_id, p_person_id,
                                    'privileged_removal_requested');
  -- One alert per current security auditor (never the target): the email
  -- job runs once per alert event.
  FOR v_row IN
    INSERT INTO core.privileged_removal_alerts (request_id, recipient_person_id)
    SELECT DISTINCT v_id, m.person_id
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      JOIN core.roles r ON r.id = g.role_id
     WHERE g.tenant_id = v_hq
       AND r.code = 'security_auditor'
       AND m.person_id <> p_person_id
       AND m.status = 'active'
       AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
       AND g.status = 'approved'
       AND g.revoked_at IS NULL
       AND g.valid_from <= pg_catalog.now()
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
    RETURNING id
  LOOP
    INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                             aggregate_type, aggregate_id, payload)
    VALUES (v_hq, 'person', v_me, 'core.privileged_removal.alert', 1,
            'core.privileged_removal_alert', v_row.id,
            pg_catalog.jsonb_build_object('alert_id', v_row.id, 'request_id', v_id));
  END LOOP;
  RETURN v_id;
END
$_$;

ALTER FUNCTION core.request_privileged_removal(p_person_id uuid, p_reason_code text) OWNER TO fn_core_identity;

--
-- Name: FUNCTION request_privileged_removal(p_person_id uuid, p_reason_code text); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.request_privileged_removal(p_person_id uuid, p_reason_code text) IS 'Asks for the two-person removal of an HQ privileged holder; signs them out at once (Milestone 1 task 4).';

--
-- Name: request_role_grant(uuid, uuid, text, text, uuid, text, text, text, timestamp with time zone, timestamp with time zone); Type: FUNCTION; Schema: core; Owner: fn_core_grants
--

CREATE FUNCTION core.request_role_grant(p_tenant_id uuid, p_membership_id uuid, p_role_code text, p_scope_object_type text, p_scope_object_id uuid, p_kind text, p_purpose text, p_reason text, p_valid_from timestamp with time zone, p_valid_to timestamp with time zone) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_me uuid := app.person_id();
  v_id uuid := app.uuidv7();
  v_role uuid;
  v_level text;
  v_object_type text;
  v_role_status text;
  v_tenant_type text;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  SELECT r.id, r.scope_level, r.object_scope_type, r.status
    INTO v_role, v_level, v_object_type, v_role_status
    FROM core.roles r
   WHERE r.code = p_role_code;
  IF NOT FOUND OR v_role_status <> 'active' OR v_level = 'self' THEN
    RAISE EXCEPTION 'core.role_not_grantable: the role cannot be granted' USING ERRCODE = '22023';
  END IF;
  SELECT t.type INTO v_tenant_type FROM core.tenants t WHERE t.id = p_tenant_id;
  IF NOT (v_level = v_tenant_type OR (v_level = 'franchise' AND v_tenant_type = 'master_franchise')) THEN
    RAISE EXCEPTION 'core.role_scope_mismatch: the role does not apply to this tenant type'
      USING ERRCODE = '22023';
  END IF;
  IF p_scope_object_type IS DISTINCT FROM v_object_type
     OR ((p_scope_object_id IS NULL) <> (v_object_type IS NULL)) THEN
    RAISE EXCEPTION 'core.role_object_scope: the object scope does not match the role'
      USING ERRCODE = '22023';
  END IF;
  IF NOT core.can_grant_role(v_me, p_tenant_id, v_role) THEN
    RAISE EXCEPTION 'core.grant_not_allowed: the caller may not grant this role here'
      USING ERRCODE = '42501';
  END IF;
  INSERT INTO core.role_grants (tenant_id, id, membership_id, role_id, scope_object_type,
                                scope_object_id, kind, purpose, reason, valid_from, valid_to,
                                requested_by)
  VALUES (p_tenant_id, v_id, p_membership_id, v_role, p_scope_object_type, p_scope_object_id,
          coalesce(p_kind, 'standard'), p_purpose, p_reason,
          coalesce(p_valid_from, pg_catalog.now()), p_valid_to, v_me);
  PERFORM core.write_identity_audit(p_tenant_id, 'authorization', 'core.role_grant.requested',
                                    'core.role_grant', v_id, NULL, NULL);
  RETURN v_id;
END
$$;

ALTER FUNCTION core.request_role_grant(p_tenant_id uuid, p_membership_id uuid, p_role_code text, p_scope_object_type text, p_scope_object_id uuid, p_kind text, p_purpose text, p_reason text, p_valid_from timestamp with time zone, p_valid_to timestamp with time zone) OWNER TO fn_core_grants;

--
-- Name: FUNCTION request_role_grant(p_tenant_id uuid, p_membership_id uuid, p_role_code text, p_scope_object_type text, p_scope_object_id uuid, p_kind text, p_purpose text, p_reason text, p_valid_from timestamp with time zone, p_valid_to timestamp with time zone); Type: COMMENT; Schema: core; Owner: fn_core_grants
--

COMMENT ON FUNCTION core.request_role_grant(p_tenant_id uuid, p_membership_id uuid, p_role_code text, p_scope_object_type text, p_scope_object_id uuid, p_kind text, p_purpose text, p_reason text, p_valid_from timestamp with time zone, p_valid_to timestamp with time zone) IS 'Requests a role grant: scope, role level and grantability checked (D16, 4.4).';

--
-- Name: request_staff_setup_link(uuid, uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.request_staff_setup_link(p_tenant_id uuid, p_membership_id uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_me uuid := app.person_id();
  v_person uuid;
  v_kind text;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  IF NOT core.has_permission(v_me, p_tenant_id, 'core.membership.manage') THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not manage staff here'
      USING ERRCODE = '42501';
  END IF;
  SELECT m.person_id, m.kind INTO v_person, v_kind
    FROM core.memberships m
   WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.membership_not_found: no membership with this id' USING ERRCODE = '22023';
  END IF;
  IF v_kind = 'owner'
     AND NOT core.has_permission(v_me, app.hq_tenant_id(), 'core.membership.manage') THEN
    RAISE EXCEPTION 'core.permission_denied: an owner membership needs the HQ permission'
      USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM core.memberships m
                  WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id
                    AND m.origin = 'new_person' AND m.status = 'active'
                    AND m.valid_from <= pg_catalog.now()
                    AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())) THEN
    RAISE EXCEPTION 'core.setup_link_not_eligible: only a live administrator-created membership gets a setup link'
      USING ERRCODE = '22023';
  END IF;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (p_tenant_id, pg_catalog.now(), 1, 'admin', 'core.staff.setup_link_requested',
          'success', NULL, 'person', v_me, 'core.membership', p_membership_id, p_tenant_id,
          v_person);
  INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                           aggregate_type, aggregate_id, payload)
  VALUES (p_tenant_id, 'person', v_me, 'core.staff.setup_link_requested', 1, 'core.membership',
          p_membership_id,
          pg_catalog.jsonb_build_object('membership_id', p_membership_id, 'person_id', v_person));
  RETURN v_person;
END
$$;

ALTER FUNCTION core.request_staff_setup_link(p_tenant_id uuid, p_membership_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION request_staff_setup_link(p_tenant_id uuid, p_membership_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.request_staff_setup_link(p_tenant_id uuid, p_membership_id uuid) IS 'Asks the worker to send the account setup link again (task 3 review D4, core.membership.manage).';

--
-- Name: review_tenant_suspension(uuid, text, text); Type: FUNCTION; Schema: core; Owner: fn_core_tenancy
--

CREATE FUNCTION core.review_tenant_suspension(p_change_id uuid, p_outcome text, p_reason_code text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  v_me uuid := app.person_id();
  v_tenant core.tenants%ROWTYPE;
  v_change core.tenant_status_changes%ROWTYPE;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.permission_denied: a signed-in person is required' USING ERRCODE = '42501';
  END IF;
  IF p_reason_code IS NULL OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$' THEN
    RAISE EXCEPTION 'core.reason_invalid: a reason code is required' USING ERRCODE = '22023';
  END IF;
  IF p_outcome IS NULL OR p_outcome NOT IN ('upheld', 'overturned') THEN
    RAISE EXCEPTION 'core.review_outcome_invalid: the outcome is upheld or overturned'
      USING ERRCODE = '22023';
  END IF;
  v_tenant := core.lock_lifecycle_tenant(core.lifecycle_change_tenant(p_change_id));
  SELECT * INTO v_change FROM core.tenant_status_changes c
   WHERE c.tenant_id = v_tenant.id AND c.id = p_change_id FOR UPDATE;
  IF v_change.approval <> 'single_reviewed' OR v_change.review_state <> 'pending' THEN
    RAISE EXCEPTION 'core.tenant_review_not_pending: the change has no pending review'
      USING ERRCODE = '55000';
  END IF;
  IF v_change.requested_by = v_me THEN
    RAISE EXCEPTION 'core.tenant_review_same_person: the suspender cannot review their own suspension'
      USING ERRCODE = '42501';
  END IF;
  IF NOT core.holds_hq_permission(v_me, v_change.permission_code) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not review this suspension'
      USING ERRCODE = '42501';
  END IF;
  UPDATE core.tenant_status_changes c
     SET review_state = p_outcome, reviewed_by = v_me, reviewed_at = pg_catalog.now(),
         review_reason_code = p_reason_code, row_version = c.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE c.tenant_id = v_tenant.id AND c.id = p_change_id;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, details)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin', 'core.tenant.suspension_reviewed',
          'success', p_reason_code, 'person', v_me, 'core.tenant', v_tenant.id, v_tenant.id,
          pg_catalog.convert_to('{"change_id":"' || p_change_id::text
                                || '","outcome":"' || p_outcome || '"}', 'UTF8'));
  INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                           aggregate_type, aggregate_id, payload)
  VALUES (v_tenant.id, 'person', v_me, 'core.tenant.suspension_reviewed', 1, 'core.tenant',
          v_tenant.id,
          pg_catalog.jsonb_build_object('tenant_id', v_tenant.id, 'change_id', p_change_id,
                                        'outcome', p_outcome));
  RETURN p_change_id;
END
$_$;

ALTER FUNCTION core.review_tenant_suspension(p_change_id uuid, p_outcome text, p_reason_code text) OWNER TO fn_core_tenancy;

--
-- Name: FUNCTION review_tenant_suspension(p_change_id uuid, p_outcome text, p_reason_code text); Type: COMMENT; Schema: core; Owner: fn_core_tenancy
--

COMMENT ON FUNCTION core.review_tenant_suspension(p_change_id uuid, p_outcome text, p_reason_code text) IS 'Second HQ approver reviews a suspension after the fact (Decision 12).';

--
-- Name: revoke_account_tokens(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.revoke_account_tokens(p_person_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF v_me IS NULL OR p_person_id IS NULL THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not end this person''s sessions'
      USING ERRCODE = '42501';
  END IF;
  -- Someone else's sessions: every live staff link of the target lies in a
  -- tenant where the caller holds `core.session.revoke` (R2-N4), and the
  -- target holds no role the caller may not remove (R2-S2, R3-3).
  IF p_person_id <> v_me AND (
       NOT EXISTS (SELECT 1 FROM core.person_tenant_links l
                    WHERE l.person_id = p_person_id AND l.reason = 'staff'
                      AND l.valid_from <= pg_catalog.now()
                      AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now()))
       OR EXISTS (SELECT 1 FROM core.person_tenant_links l
                   WHERE l.person_id = p_person_id AND l.reason = 'staff'
                     AND l.valid_from <= pg_catalog.now()
                     AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now())
                     AND NOT core.has_permission(v_me, l.tenant_id, 'core.session.revoke'))
       OR core.holds_unremovable_role(v_me, p_person_id)) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not end this person''s sessions'
      USING ERRCODE = '42501';
  END IF;
  UPDATE core.accounts a
     SET tokens_revoked_before = pg_catalog.now(), row_version = a.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE a.person_id = p_person_id;
  PERFORM core.write_identity_audit(app.hq_tenant_id(), 'account_change',
                                    'core.account.tokens_revoked', 'core.person', p_person_id,
                                    p_person_id, NULL);
END
$$;

ALTER FUNCTION core.revoke_account_tokens(p_person_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION revoke_account_tokens(p_person_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.revoke_account_tokens(p_person_id uuid) IS 'Moves the token cut-off of every account of a person to now (IDN-4, core.session.revoke).';

--
-- Name: revoke_grantee_tokens(uuid, uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.revoke_grantee_tokens(p_tenant_id uuid, p_grant_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_person uuid;
BEGIN
  SELECT m.person_id INTO v_person
    FROM core.role_grants g
    JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
   WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id
     AND g.status = 'approved' AND g.revoked_at IS NULL
     AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now());
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.grant_not_active: no current grant with this id' USING ERRCODE = '22023';
  END IF;
  UPDATE core.accounts a
     SET tokens_revoked_before = pg_catalog.now(), row_version = a.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE a.person_id = v_person;
  PERFORM core.write_identity_audit(app.hq_tenant_id(), 'account_change',
                                    'core.account.tokens_revoked', 'core.person', v_person,
                                    v_person, 'mfa_enrolment');
END
$$;

ALTER FUNCTION core.revoke_grantee_tokens(p_tenant_id uuid, p_grant_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION revoke_grantee_tokens(p_tenant_id uuid, p_grant_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.revoke_grantee_tokens(p_tenant_id uuid, p_grant_id uuid) IS 'MFA enrolment job: token cut-off for the grantee of a current grant (IDN-4).';

--
-- Name: revoke_invitation(uuid, uuid); Type: FUNCTION; Schema: core; Owner: fn_core_memberships
--

CREATE FUNCTION core.revoke_invitation(p_tenant_id uuid, p_invitation_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF v_me IS NULL OR p_tenant_id IS NULL
     OR NOT core.has_permission(v_me, p_tenant_id, 'core.membership.manage') THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not revoke invitations here'
      USING ERRCODE = '42501';
  END IF;
  UPDATE core.invitations i
     SET status = 'revoked', row_version = i.row_version + 1, updated_at = pg_catalog.now()
   WHERE i.tenant_id = p_tenant_id AND i.id = p_invitation_id AND i.status = 'pending';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.invitation_not_pending: no pending invitation with this id'
      USING ERRCODE = '22023';
  END IF;
  PERFORM core.write_identity_audit(p_tenant_id, 'admin', 'core.invitation.revoked',
                                    'core.invitation', p_invitation_id, NULL, NULL);
END
$$;

ALTER FUNCTION core.revoke_invitation(p_tenant_id uuid, p_invitation_id uuid) OWNER TO fn_core_memberships;

--
-- Name: FUNCTION revoke_invitation(p_tenant_id uuid, p_invitation_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_memberships
--

COMMENT ON FUNCTION core.revoke_invitation(p_tenant_id uuid, p_invitation_id uuid) IS 'Revokes a pending invitation (core.membership.manage).';

--
-- Name: revoke_role_grant(uuid, uuid, text); Type: FUNCTION; Schema: core; Owner: fn_core_grants
--

CREATE FUNCTION core.revoke_role_grant(p_tenant_id uuid, p_grant_id uuid, p_reason_code text) RETURNS TABLE(grantee_person_id uuid, level_before text, level_after text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_me uuid := app.person_id();
  v_role uuid;
  v_status text;
  v_person uuid;
  v_before text;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  SELECT g.role_id, g.status, m.person_id INTO v_role, v_status, v_person
    FROM core.role_grants g
    JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
   WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id
     FOR UPDATE OF g;
  IF NOT FOUND OR v_status <> 'approved' THEN
    RAISE EXCEPTION 'core.grant_not_active: no approved grant with this id' USING ERRCODE = '22023';
  END IF;
  -- All-tenant scope is no authority here (R3-2): only someone who may
  -- grant or remove the role revokes it.
  IF NOT (core.can_grant_role(v_me, p_tenant_id, v_role)
          OR core.can_remove_role(v_me, p_tenant_id, v_role)) THEN
    RAISE EXCEPTION 'core.grant_not_allowed: the caller may not revoke this grant'
      USING ERRCODE = '42501';
  END IF;
  v_before := core.authentication_level_for(v_person);
  UPDATE core.role_grants g
     SET status = 'revoked', revoked_at = pg_catalog.now(), revoked_by = v_me,
         revoke_reason = p_reason_code, row_version = g.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id;
  PERFORM core.write_identity_audit(p_tenant_id, 'authorization', 'core.role_grant.revoked',
                                    'core.role_grant', p_grant_id, v_person, p_reason_code);
  grantee_person_id := v_person;
  level_before := v_before;
  level_after := core.authentication_level_for(v_person);
  RETURN NEXT;
END
$$;

ALTER FUNCTION core.revoke_role_grant(p_tenant_id uuid, p_grant_id uuid, p_reason_code text) OWNER TO fn_core_grants;

--
-- Name: FUNCTION revoke_role_grant(p_tenant_id uuid, p_grant_id uuid, p_reason_code text); Type: COMMENT; Schema: core; Owner: fn_core_grants
--

COMMENT ON FUNCTION core.revoke_role_grant(p_tenant_id uuid, p_grant_id uuid, p_reason_code text) IS 'Revokes an approved grant (D16); grants are never deleted.';

--
-- Name: role_grants_catalog_guard(); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.role_grants_catalog_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_needs_second boolean;
  v_level text;
  v_tenant_type text;
BEGIN
  SELECT r.grant_needs_second_approver, r.scope_level INTO v_needs_second, v_level
    FROM core.roles r
   WHERE r.id = NEW.role_id;
  IF v_needs_second IS NULL THEN
    RAISE EXCEPTION 'core.grant_target_missing: membership or role not found'
      USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- The same rule as core.request_role_grant() (task 12): self roles are
    -- never granted; a franchise role also fits a master franchise.
    SELECT t.type INTO v_tenant_type FROM core.tenants t WHERE t.id = NEW.tenant_id;
    -- Fail closed when the tenant cannot be read (fix round 1, N5).
    IF v_tenant_type IS NULL THEN
      RAISE EXCEPTION 'core.grant_tenant_missing: the grant''s tenant could not be read'
        USING ERRCODE = '42501';
    END IF;
    IF v_level = 'self'
       OR NOT (v_level = v_tenant_type
               OR (v_level = 'franchise' AND v_tenant_type = 'master_franchise')) THEN
      RAISE EXCEPTION 'core.role_scope_mismatch: the role does not apply to this tenant type'
        USING ERRCODE = '22023';
    END IF;
  END IF;
  IF v_needs_second AND NEW.status = 'approved'
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'approved')
     AND (NEW.second_approver_id IS NULL
          OR NEW.second_approver_id IS NOT DISTINCT FROM NEW.approved_by
          OR NEW.second_approver_id IS NOT DISTINCT FROM NEW.requested_by) THEN
    RAISE EXCEPTION 'core.grant_needs_second_approver: this role needs a second approver who is neither the requester nor the first approver'
      USING ERRCODE = '42501';
  END IF;
  -- The second approver is an HQ person with authority (fix round 1, D3):
  -- an active HQ membership with a current, approved, unrevoked grant of an
  -- active HQ privileged role, and no role in conflict with the role being
  -- granted (so, for example, a franchise admin never co-approves a
  -- franchise director).
  IF v_needs_second AND NEW.status = 'approved'
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'approved') THEN
    IF NOT EXISTS (
      SELECT 1
        FROM core.memberships m
        JOIN core.role_grants g ON g.tenant_id = m.tenant_id AND g.membership_id = m.id
        JOIN core.roles r ON r.id = g.role_id
       WHERE m.person_id = NEW.second_approver_id
         AND m.tenant_id = app.hq_tenant_id()
         AND m.status = 'active'
         AND m.valid_from <= pg_catalog.now()
         AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
         AND g.status = 'approved' AND g.revoked_at IS NULL
         AND g.valid_from <= pg_catalog.now()
         AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
         AND r.scope_level = 'hq' AND r.is_privileged AND r.status = 'active') THEN
      RAISE EXCEPTION 'core.grant_second_approver_not_authorized: the second approver needs a current HQ privileged grant'
        USING ERRCODE = '42501';
    END IF;
    IF EXISTS (
      SELECT 1
        FROM core.memberships m
        JOIN core.role_grants g ON g.tenant_id = m.tenant_id AND g.membership_id = m.id
        JOIN core.role_conflicts c
          ON c.role_a_id = LEAST(g.role_id, NEW.role_id)
         AND c.role_b_id = GREATEST(g.role_id, NEW.role_id)
       WHERE m.person_id = NEW.second_approver_id
         AND g.status = 'approved' AND g.revoked_at IS NULL
         AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())) THEN
      RAISE EXCEPTION 'core.grant_second_approver_conflict: the second approver holds a role in conflict with the role being granted'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NEW.second_approver_id IS NOT NULL AND NEW.kind <> 'break_glass' AND NOT v_needs_second THEN
    RAISE EXCEPTION 'core.grant_second_approver_unexpected: only break-glass grants and roles that need two approvers have a second approver'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION core.role_grants_catalog_guard() OWNER TO app_migrator;

--
-- Name: FUNCTION role_grants_catalog_guard(); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.role_grants_catalog_guard() IS 'Role level matches the tenant type; roles with grant_needs_second_approver need two distinct approvers (owner decision 2026-12-19, task 1).';

--
-- Name: role_grants_guard(); Type: FUNCTION; Schema: core; Owner: fn_core_grants
--

CREATE FUNCTION core.role_grants_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_grantee uuid;
  v_member_status text;
  v_member_to timestamptz;
  v_role_status text;
  v_role_hq_inheriting boolean;
  v_needs_two boolean;
  v_max_days integer;
  v_conflict uuid;
BEGIN
  -- FOR KEY SHARE: a concurrent core.end_membership() (FOR UPDATE) waits,
  -- so a grant is never approved on a membership being ended (R3-8).
  SELECT m.person_id, m.status, m.valid_to
    INTO v_grantee, v_member_status, v_member_to
    FROM core.memberships m
   WHERE m.tenant_id = NEW.tenant_id AND m.id = NEW.membership_id
     FOR KEY SHARE;
  SELECT (r.requires_approval OR r.is_privileged), r.status, r.max_grant_days,
         (r.scope_level = 'hq' AND r.inherits_down)
    INTO v_needs_two, v_role_status, v_max_days, v_role_hq_inheriting
    FROM core.roles r
   WHERE r.id = NEW.role_id;
  IF v_grantee IS NULL OR v_needs_two IS NULL THEN
    RAISE EXCEPTION 'core.grant_target_missing: membership or role not found'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'requested' OR NEW.approved_by IS NOT NULL
       OR NEW.second_approver_id IS NOT NULL OR NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'core.grant_starts_requested: a grant starts as requested'
        USING ERRCODE = '23514';
    END IF;
    -- No back-dating (review D6), as for re-parenting: a small tolerance
    -- for clock and request time only.
    IF NEW.valid_from < pg_catalog.now() - interval '5 minutes' THEN
      RAISE EXCEPTION 'core.grant_backdated: a grant cannot start in the past'
        USING ERRCODE = '23514';
    END IF;
    -- Break-glass starts now, not later (review round 2, R2-D4): at most 5
    -- minutes ahead, for clock and request time only.
    IF NEW.kind = 'break_glass' AND NEW.valid_from > pg_catalog.now() + interval '5 minutes' THEN
      RAISE EXCEPTION 'core.break_glass_future: a break-glass grant starts now'
        USING ERRCODE = '23514';
    END IF;
    -- Break-glass stays narrow (02 D3, TEN-05; review B1): never on an HQ
    -- role that inherits down, which would cover every tenant.
    IF NEW.kind = 'break_glass' AND v_role_hq_inheriting THEN
      RAISE EXCEPTION 'core.break_glass_too_wide: break-glass is never on an inheriting HQ role'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    IF NEW.membership_id IS DISTINCT FROM OLD.membership_id
       OR NEW.role_id IS DISTINCT FROM OLD.role_id
       OR NEW.scope_object_type IS DISTINCT FROM OLD.scope_object_type
       OR NEW.scope_object_id IS DISTINCT FROM OLD.scope_object_id
       OR NEW.kind IS DISTINCT FROM OLD.kind
       OR NEW.purpose IS DISTINCT FROM OLD.purpose
       OR NEW.reason IS DISTINCT FROM OLD.reason
       OR NEW.valid_from IS DISTINCT FROM OLD.valid_from
       OR NEW.valid_to IS DISTINCT FROM OLD.valid_to
       OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
       OR NEW.requested_at IS DISTINCT FROM OLD.requested_at THEN
      RAISE EXCEPTION 'core.grant_immutable: a grant''s role, scope and validity never change'
        USING ERRCODE = '23514';
    END IF;
    IF (OLD.approved_by IS NOT NULL AND NEW.approved_by IS DISTINCT FROM OLD.approved_by)
       OR (OLD.approved_at IS NOT NULL AND NEW.approved_at IS DISTINCT FROM OLD.approved_at)
       OR (OLD.second_approver_id IS NOT NULL
           AND NEW.second_approver_id IS DISTINCT FROM OLD.second_approver_id)
       OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
       OR (OLD.revoked_by IS NOT NULL AND NEW.revoked_by IS DISTINCT FROM OLD.revoked_by)
       OR (OLD.revoke_reason IS NOT NULL AND NEW.revoke_reason IS DISTINCT FROM OLD.revoke_reason) THEN
      RAISE EXCEPTION 'core.grant_write_once: approval and revocation fields are written once'
        USING ERRCODE = '23514';
    END IF;
    IF NOT (NEW.status = OLD.status
            OR (OLD.status = 'requested' AND NEW.status IN ('approved', 'rejected'))
            OR (OLD.status = 'approved' AND NEW.status = 'revoked')) THEN
      RAISE EXCEPTION 'core.grant_transition: status % cannot become %', OLD.status, NEW.status
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- IS NOT DISTINCT FROM: v_grantee is never NULL here, so a NULL approver
  -- (a grant still requested) does not match, and a set one is compared
  -- exactly (2.19.8).
  IF NEW.approved_by IS NOT DISTINCT FROM v_grantee
     OR NEW.second_approver_id IS NOT DISTINCT FROM v_grantee THEN
    RAISE EXCEPTION 'core.grant_self_approval: a person cannot approve a grant to themselves'
      USING ERRCODE = '42501';
  END IF;
  IF (v_needs_two OR NEW.kind <> 'standard')
     AND NEW.approved_by IS NOT DISTINCT FROM NEW.requested_by THEN
    RAISE EXCEPTION 'core.grant_approver_is_requester: the approver must differ from the requester'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'approved' AND (TG_OP = 'INSERT' OR OLD.status <> 'approved') THEN
    IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'core.grant_isolation: grants are approved only in READ COMMITTED'
        USING ERRCODE = '25001';
    END IF;
    IF v_member_status <> 'active' OR (v_member_to IS NOT NULL AND v_member_to <= pg_catalog.now()) THEN
      RAISE EXCEPTION 'core.grant_membership_inactive: the membership is not active'
        USING ERRCODE = '42501';
    END IF;
    IF v_role_status <> 'active' THEN
      RAISE EXCEPTION 'core.grant_role_retired: the role is retired' USING ERRCODE = '42501';
    END IF;
    IF v_max_days IS NOT NULL
       AND (NEW.valid_to IS NULL
            OR NEW.valid_to > NEW.valid_from + pg_catalog.make_interval(days => v_max_days)) THEN
      RAISE EXCEPTION 'core.grant_too_long: the grant is longer than the role allows'
        USING ERRCODE = '23514';
    END IF;

    -- Two-key form: the IVU namespace and the role-grant key (apps/api/AGENTS.md,
    -- platform/db/advisory-locks.ts).
    PERFORM pg_catalog.pg_advisory_xact_lock(738685, 3);
    SELECT g.id INTO v_conflict
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      JOIN core.role_conflicts c
        ON c.role_a_id = LEAST(g.role_id, NEW.role_id)
       AND c.role_b_id = GREATEST(g.role_id, NEW.role_id)
     WHERE m.person_id = v_grantee
       AND g.status = 'approved'
       AND g.revoked_at IS NULL
       AND NOT (g.tenant_id = NEW.tenant_id AND g.id = NEW.id)
       AND tstzrange(g.valid_from, g.valid_to) && tstzrange(NEW.valid_from, NEW.valid_to)
       AND (EXISTS (SELECT 1 FROM core.tenant_closure t
                     WHERE (t.ancestor_id = g.tenant_id AND t.descendant_id = NEW.tenant_id)
                        OR (t.ancestor_id = NEW.tenant_id AND t.descendant_id = g.tenant_id))
            OR (g.scope_object_id IS NOT NULL AND g.scope_object_id = NEW.scope_object_id))
     LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'core.grant_conflict: the role conflicts with an existing grant (separation of duties)'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION core.role_grants_guard() OWNER TO fn_core_grants;

--
-- Name: FUNCTION role_grants_guard(); Type: COMMENT; Schema: core; Owner: fn_core_grants
--

COMMENT ON FUNCTION core.role_grants_guard() IS 'Role-grant backstop (2.19.8, D16): lifecycle, approver rules and separation of duties.';

--
-- Name: set_tenant_status(uuid, text, text, text); Type: FUNCTION; Schema: core; Owner: fn_core_tenancy
--

CREATE FUNCTION core.set_tenant_status(p_tenant_id uuid, p_status text, p_reason_code text, p_reason text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  v_me uuid := app.person_id();
  v_tenant core.tenants%ROWTYPE;
  v_approval text;
  v_permission text;
  v_id uuid;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.permission_denied: a signed-in person is required' USING ERRCODE = '42501';
  END IF;
  IF p_reason_code IS NULL OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$'
     OR (p_reason IS NOT NULL
         AND (pg_catalog.char_length(p_reason) NOT BETWEEN 1 AND 1000 OR p_reason ~ '[[:cntrl:]]')) THEN
    RAISE EXCEPTION 'core.reason_invalid: a reason code is required' USING ERRCODE = '22023';
  END IF;
  v_tenant := core.lock_lifecycle_tenant(p_tenant_id);

  v_approval := core.tenant_status_approval(v_tenant.status, p_status);
  IF v_approval IS NULL THEN
    RAISE EXCEPTION 'core.tenant_transition_invalid: the status change is not an allowed transition'
      USING ERRCODE = '22023';
  END IF;
  v_permission := core.tenant_status_permission(v_tenant.status, p_status);
  IF NOT core.holds_hq_permission(v_me, v_permission) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not make this change'
      USING ERRCODE = '42501';
  END IF;

  -- A lapsed request blocks nobody; the time after the lock wait (review N1).
  UPDATE core.tenant_status_changes c
     SET state = 'expired', decided_at = pg_catalog.now(), row_version = c.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE c.tenant_id = p_tenant_id AND c.state = 'pending'
     AND c.expires_at <= pg_catalog.clock_timestamp();

  IF v_approval = 'two_person' THEN
    SELECT c.id INTO v_id FROM core.tenant_status_changes c
     WHERE c.tenant_id = p_tenant_id AND c.state = 'pending' AND c.requested_by = v_me
       AND c.from_status = v_tenant.status AND c.to_status = p_status
       AND c.reason_code = p_reason_code;
    IF FOUND THEN
      RETURN v_id;
    END IF;
    IF EXISTS (SELECT 1 FROM core.tenant_status_changes c
                WHERE c.tenant_id = p_tenant_id AND c.state = 'pending') THEN
      RAISE EXCEPTION 'core.tenant_change_pending: another change of this tenant waits for approval'
        USING ERRCODE = '55000';
    END IF;
    INSERT INTO core.tenant_status_changes (tenant_id, from_status, to_status, approval,
                                            permission_code, reason_code, reason, requested_by,
                                            expires_at, state)
    VALUES (p_tenant_id, v_tenant.status, p_status, v_approval, v_permission, p_reason_code,
            p_reason, v_me, pg_catalog.now() + interval '7 days', 'pending')
    RETURNING id INTO v_id;
    INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                              reason_code, actor_type, actor_id, target_type, target_id,
                              target_tenant_id, details)
    VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin',
            'core.tenant.status_change_requested', 'success', p_reason_code, 'person', v_me,
            'core.tenant', p_tenant_id, p_tenant_id,
            pg_catalog.convert_to('{"change_id":"' || v_id::text
                                  || '","from_status":"' || v_tenant.status
                                  || '","to_status":"' || p_status || '"}', 'UTF8'));
    INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                             aggregate_type, aggregate_id, payload)
    VALUES (p_tenant_id, 'person', v_me, 'core.tenant.status_change_requested', 1, 'core.tenant',
            p_tenant_id,
            pg_catalog.jsonb_build_object('tenant_id', p_tenant_id, 'change_id', v_id,
                                          'to_status', p_status));
    RETURN v_id;
  END IF;

  INSERT INTO core.tenant_status_changes (tenant_id, from_status, to_status, approval,
                                          permission_code, reason_code, reason, requested_by,
                                          state, applied_at, applied_xid, review_state)
  VALUES (p_tenant_id, v_tenant.status, p_status, v_approval, v_permission, p_reason_code,
          p_reason, v_me, 'applied', pg_catalog.now(), pg_catalog.pg_current_xact_id(),
          CASE WHEN v_approval = 'single_reviewed' THEN 'pending' END)
  RETURNING id INTO v_id;
  PERFORM core.apply_tenant_status_change(p_tenant_id, v_id);
  RETURN v_id;
END
$_$;

ALTER FUNCTION core.set_tenant_status(p_tenant_id uuid, p_status text, p_reason_code text, p_reason text) OWNER TO fn_core_tenancy;

--
-- Name: FUNCTION set_tenant_status(p_tenant_id uuid, p_status text, p_reason_code text, p_reason text); Type: COMMENT; Schema: core; Owner: fn_core_tenancy
--

COMMENT ON FUNCTION core.set_tenant_status(p_tenant_id uuid, p_status text, p_reason_code text, p_reason text) IS 'The only way to change a franchise status (FMS-08): allowed transition, reason code, approval rules.';

--
-- Name: staff_provisioning_target(uuid, uuid, text); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.staff_provisioning_target(p_tenant_id uuid, p_membership_id uuid, p_idp_issuer text) RETURNS TABLE(person_id_out uuid, eligible_out boolean, account_subject_out text, has_other_account_out boolean, dek_id_out uuid, given_name_enc_out bytea, family_name_enc_out bytea, email_enc_out bytea)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_person uuid;
  v_eligible boolean;
  v_subject text;
  v_other boolean;
BEGIN
  SELECT m.person_id,
         (m.origin = 'new_person' AND m.status = 'active'
          AND m.valid_from <= pg_catalog.now()
          AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now()))
    INTO v_person, v_eligible
    FROM core.memberships m
   WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT a.idp_subject INTO v_subject FROM core.accounts a
   WHERE a.person_id = v_person AND a.idp_issuer = p_idp_issuer
   ORDER BY a.id
   LIMIT 1;
  v_other := EXISTS (SELECT 1 FROM core.accounts a
                      WHERE a.person_id = v_person
                        AND (v_subject IS NULL OR a.idp_issuer <> p_idp_issuer
                             OR a.idp_subject <> v_subject));
  person_id_out := v_person;
  eligible_out := v_eligible;
  account_subject_out := v_subject;
  has_other_account_out := v_other;
  IF v_eligible AND v_subject IS NULL AND NOT v_other THEN
    SELECT i.dek_id, i.given_name_enc, i.family_name_enc, i.email_enc
      INTO dek_id_out, given_name_enc_out, family_name_enc_out, email_enc_out
      FROM core.person_pii i
     WHERE i.person_id = v_person;
  END IF;
  RETURN NEXT;
END
$$;

ALTER FUNCTION core.staff_provisioning_target(p_tenant_id uuid, p_membership_id uuid, p_idp_issuer text) OWNER TO fn_core_identity;

--
-- Name: FUNCTION staff_provisioning_target(p_tenant_id uuid, p_membership_id uuid, p_idp_issuer text); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.staff_provisioning_target(p_tenant_id uuid, p_membership_id uuid, p_idp_issuer text) IS 'Person, eligibility, existing account and encrypted name and email for the staff provisioning job (task 3).';

--
-- Name: tenant_birth_status_guard(); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.tenant_birth_status_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM 'approved' THEN
    RAISE EXCEPTION 'core.tenant_birth_status: a franchise tenant starts in status approved'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION core.tenant_birth_status_guard() OWNER TO app_migrator;

--
-- Name: FUNCTION tenant_birth_status_guard(); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.tenant_birth_status_guard() IS 'Refuses a franchise or master franchise tenant inserted in any status but approved (FMS-08).';

--
-- Name: tenant_lifecycle_refusal(uuid, text); Type: FUNCTION; Schema: core; Owner: fn_core_tenancy
--

CREATE FUNCTION core.tenant_lifecycle_refusal(p_tenant_id uuid, p_activity text) RETURNS text
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_rank integer;
BEGIN
  IF p_activity IS NULL OR p_activity NOT IN ('recruit', 'enrol') THEN
    RAISE EXCEPTION 'core.activity_invalid: the activity is recruit or enrol' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM core.tenants t WHERE t.id = p_tenant_id) THEN
    RETURN 'core.tenant_not_found';
  END IF;
  -- 0 allowed, 1 not live, 2 suspended, 3 ended; depth 0 is the tenant.
  SELECT pg_catalog.max(CASE
           WHEN t.status = 'active' THEN 0
           WHEN t.status = 'suspended' THEN 2
           WHEN t.status IN ('expired', 'terminated', 'exited') THEN 3
           ELSE 1
         END)
    INTO v_rank
    FROM core.tenant_closure c
    JOIN core.tenants t ON t.id = c.ancestor_id
   WHERE c.descendant_id = p_tenant_id
     AND (c.depth = 0 OR t.type IN ('franchise', 'master_franchise'));
  RETURN CASE COALESCE(v_rank, 1)
    WHEN 0 THEN NULL
    WHEN 2 THEN 'core.tenant_suspended'
    WHEN 3 THEN 'core.tenant_ended'
    ELSE 'core.tenant_not_live'
  END;
END
$$;

ALTER FUNCTION core.tenant_lifecycle_refusal(p_tenant_id uuid, p_activity text) OWNER TO fn_core_tenancy;

--
-- Name: FUNCTION tenant_lifecycle_refusal(p_tenant_id uuid, p_activity text); Type: COMMENT; Schema: core; Owner: fn_core_tenancy
--

COMMENT ON FUNCTION core.tenant_lifecycle_refusal(p_tenant_id uuid, p_activity text) IS 'Why a tenant may not recruit or enrol now, NULL when it may (FMS-07, FMS-08).';

--
-- Name: tenant_parent_type_allowed(text, text); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.tenant_parent_type_allowed(p_child_type text, p_parent_type text) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    RETURN CASE p_child_type WHEN 'region'::text THEN (p_parent_type = 'hq'::text) WHEN 'country'::text THEN (p_parent_type = ANY (ARRAY['hq'::text, 'region'::text])) WHEN 'master_franchise'::text THEN (p_parent_type = ANY (ARRAY['hq'::text, 'region'::text, 'country'::text])) WHEN 'franchise'::text THEN (p_parent_type = ANY (ARRAY['hq'::text, 'region'::text, 'country'::text, 'master_franchise'::text])) WHEN 'centre'::text THEN (p_parent_type = ANY (ARRAY['master_franchise'::text, 'franchise'::text])) ELSE false END;

ALTER FUNCTION core.tenant_parent_type_allowed(p_child_type text, p_parent_type text) OWNER TO app_migrator;

--
-- Name: FUNCTION tenant_parent_type_allowed(p_child_type text, p_parent_type text); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.tenant_parent_type_allowed(p_child_type text, p_parent_type text) IS 'Allowed parent type per tenant type (FMS-01); used by the tenant-tree functions.';

--
-- Name: tenant_status_guard(); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.tenant_status_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF core.tenant_status_approval(OLD.status, NEW.status) IS NULL THEN
    RAISE EXCEPTION 'core.tenant_transition_invalid: the status change is not an allowed transition'
      USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM core.tenant_status_changes c
     WHERE c.tenant_id = NEW.id
       AND c.state = 'applied'
       AND c.applied_xid = pg_catalog.pg_current_xact_id()
       AND c.from_status = OLD.status
       AND c.to_status = NEW.status) THEN
    RAISE EXCEPTION 'core.tenant_status_unrecorded: a status change needs its applied change row'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION core.tenant_status_guard() OWNER TO app_migrator;

--
-- Name: FUNCTION tenant_status_guard(); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.tenant_status_guard() IS 'Refuses a tenant status change that is not an allowed, recorded transition (FMS-08).';

--
-- Name: write_identity_audit(uuid, text, text, text, uuid, uuid, text, text); Type: FUNCTION; Schema: core; Owner: app_migrator
--

CREATE FUNCTION core.write_identity_audit(p_tenant_id uuid, p_category text, p_action text, p_target_type text, p_target_id uuid, p_subject_person_id uuid, p_reason_code text, p_outcome text DEFAULT 'success'::text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_person uuid := app.person_id();
BEGIN
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (p_tenant_id, pg_catalog.now(), 1, p_category, p_action, p_outcome, p_reason_code,
          CASE WHEN v_person IS NULL THEN 'system' ELSE 'person' END, v_person,
          p_target_type, p_target_id, p_tenant_id, p_subject_person_id);
END
$$;

ALTER FUNCTION core.write_identity_audit(p_tenant_id uuid, p_category text, p_action text, p_target_type text, p_target_id uuid, p_subject_person_id uuid, p_reason_code text, p_outcome text) OWNER TO app_migrator;

--
-- Name: FUNCTION write_identity_audit(p_tenant_id uuid, p_category text, p_action text, p_target_type text, p_target_id uuid, p_subject_person_id uuid, p_reason_code text, p_outcome text); Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON FUNCTION core.write_identity_audit(p_tenant_id uuid, p_category text, p_action text, p_target_type text, p_target_id uuid, p_subject_person_id uuid, p_reason_code text, p_outcome text) IS 'Writes the audit event of an identity write in the same transaction (D3 rule 5).';

--
-- Name: write_role_access_changed(uuid); Type: FUNCTION; Schema: core; Owner: fn_core_identity
--

CREATE FUNCTION core.write_role_access_changed(p_role_id uuid) RETURNS void
    LANGUAGE sql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                           aggregate_type, aggregate_id, payload)
  VALUES (app.hq_tenant_id(), 'system', NULL, 'core.role.access_changed', 1, 'core.role',
          p_role_id, pg_catalog.jsonb_build_object('role_id', p_role_id));
$$;

ALTER FUNCTION core.write_role_access_changed(p_role_id uuid) OWNER TO fn_core_identity;

--
-- Name: FUNCTION write_role_access_changed(p_role_id uuid); Type: COMMENT; Schema: core; Owner: fn_core_identity
--

COMMENT ON FUNCTION core.write_role_access_changed(p_role_id uuid) IS 'Helper of core.outbox_role_catalog_change(): one core.role.access_changed event (task 13).';

--
-- Name: refdata_new_parents; Type: TABLE; Schema: curriculum; Owner: app_migrator
--

CREATE TABLE curriculum.refdata_new_parents (
    txid xid8 NOT NULL,
    parent_table text NOT NULL,
    parent_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT refdata_new_parents_table_format CHECK ((parent_table ~ '^[a-z_]+\.[a-z_]+$'::text))
);

ALTER TABLE curriculum.refdata_new_parents OWNER TO app_migrator;

--
-- Name: TABLE refdata_new_parents; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON TABLE curriculum.refdata_new_parents IS 'Reference parents inserted per transaction, for the child-row wall (task 1, P-xmin).';

--
-- Name: COLUMN refdata_new_parents.txid; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.refdata_new_parents.txid IS 'class=internal';

--
-- Name: COLUMN refdata_new_parents.parent_table; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.refdata_new_parents.parent_table IS 'class=internal';

--
-- Name: COLUMN refdata_new_parents.parent_id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.refdata_new_parents.parent_id IS 'class=internal';

--
-- Name: COLUMN refdata_new_parents.created_at; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.refdata_new_parents.created_at IS 'class=internal';

--
-- Name: refdata_parent_is_new(text, uuid); Type: FUNCTION; Schema: curriculum; Owner: fn_core_refdata
--

CREATE FUNCTION curriculum.refdata_parent_is_new(p_table text, p_id uuid) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (EXISTS (SELECT 1 FROM curriculum.refdata_new_parents r WHERE ((r.txid = pg_current_xact_id()) AND (r.parent_table = refdata_parent_is_new.p_table) AND (r.parent_id = refdata_parent_is_new.p_id))));

ALTER FUNCTION curriculum.refdata_parent_is_new(p_table text, p_id uuid) OWNER TO fn_core_refdata;

--
-- Name: FUNCTION refdata_parent_is_new(p_table text, p_id uuid); Type: COMMENT; Schema: curriculum; Owner: fn_core_refdata
--

COMMENT ON FUNCTION curriculum.refdata_parent_is_new(p_table text, p_id uuid) IS 'True when the reference parent was inserted in this transaction (task 1, P-xmin).';

--
-- Name: refdata_register_parent(); Type: FUNCTION; Schema: curriculum; Owner: fn_core_refdata
--

CREATE FUNCTION curriculum.refdata_register_parent() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  DELETE FROM curriculum.refdata_new_parents r
   WHERE r.txid < pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot());
  INSERT INTO curriculum.refdata_new_parents (txid, parent_table, parent_id)
  VALUES (pg_catalog.pg_current_xact_id(), TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, NEW.id)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;

ALTER FUNCTION curriculum.refdata_register_parent() OWNER TO fn_core_refdata;

--
-- Name: FUNCTION refdata_register_parent(); Type: COMMENT; Schema: curriculum; Owner: fn_core_refdata
--

COMMENT ON FUNCTION curriculum.refdata_register_parent() IS 'Records a reference parent inserted in this transaction (task 1, P-xmin).';

--
-- Name: refuse_late_child_row(); Type: FUNCTION; Schema: curriculum; Owner: fn_core_refdata
--

CREATE FUNCTION curriculum.refuse_late_child_row() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_is_new boolean;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'grade_scheme_bands' THEN
      v_is_new := curriculum.refdata_parent_is_new('curriculum.grade_scheme_versions', NEW.grade_scheme_version_id);
    WHEN 'prerequisite_groups' THEN
      v_is_new := curriculum.refdata_parent_is_new('curriculum.course_versions', NEW.course_version_id);
    WHEN 'prerequisite_courses' THEN
      v_is_new := curriculum.refdata_parent_is_new('curriculum.prerequisite_groups', NEW.group_id);
    WHEN 'program_version_courses' THEN
      v_is_new := curriculum.refdata_parent_is_new('curriculum.program_versions', NEW.program_version_id);
    WHEN 'program_requirements' THEN
      v_is_new := curriculum.refdata_parent_is_new('curriculum.program_versions', NEW.program_version_id);
    WHEN 'requirement_courses' THEN
      v_is_new := curriculum.refdata_parent_is_new('curriculum.program_requirements', NEW.requirement_id);
  END CASE;
  IF v_is_new IS NOT TRUE THEN
    RAISE EXCEPTION 'refdata.child_of_existing_row: a curriculum.% row is added only with a new parent; add a new version', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION curriculum.refuse_late_child_row() OWNER TO fn_core_refdata;

--
-- Name: FUNCTION refuse_late_child_row(); Type: COMMENT; Schema: curriculum; Owner: fn_core_refdata
--

COMMENT ON FUNCTION curriculum.refuse_late_child_row() IS 'Child rows of approved reference rows arrive only with a new parent (task 1, B1).';

--
-- Name: journal_lines; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.journal_lines (
    tenant_id uuid NOT NULL,
    entry_id uuid NOT NULL,
    line_no integer NOT NULL,
    account_id uuid NOT NULL,
    currency text NOT NULL,
    amount_minor bigint NOT NULL,
    account_version bigint,
    memo_code text,
    CONSTRAINT journal_lines_amount_range CHECK (((amount_minor <> 0) AND (amount_minor > '-1000000000000000000'::bigint) AND (amount_minor < '1000000000000000000'::bigint))),
    CONSTRAINT journal_lines_line_no_range CHECK (((line_no >= 1) AND (line_no <= 500))),
    CONSTRAINT journal_lines_memo_code_format CHECK ((memo_code ~ '^[a-z][a-z0-9_.:-]{0,63}$'::text))
);

ALTER TABLE ONLY finance.journal_lines FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.journal_lines OWNER TO app_migrator;

--
-- Name: TABLE journal_lines; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.journal_lines IS 'Append-only journal lines in minor units (+ debit, - credit); balanced per currency at commit (D6).';

--
-- Name: COLUMN journal_lines.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_lines.tenant_id IS 'class=internal';

--
-- Name: COLUMN journal_lines.entry_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_lines.entry_id IS 'class=internal';

--
-- Name: COLUMN journal_lines.line_no; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_lines.line_no IS 'class=internal';

--
-- Name: COLUMN journal_lines.account_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_lines.account_id IS 'class=internal';

--
-- Name: COLUMN journal_lines.currency; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_lines.currency IS 'class=internal';

--
-- Name: COLUMN journal_lines.amount_minor; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_lines.amount_minor IS 'class=confidential';

--
-- Name: COLUMN journal_lines.account_version; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_lines.account_version IS 'class=internal';

--
-- Name: COLUMN journal_lines.memo_code; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_lines.memo_code IS 'class=internal';

--
-- Name: ledger_accounts; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.ledger_accounts (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    type text NOT NULL,
    currency text NOT NULL,
    holder_type text DEFAULT 'none'::text NOT NULL,
    holder_id uuid,
    normal_side text NOT NULL,
    enforce_balance boolean DEFAULT false NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ledger_accounts_code_format CHECK ((code ~ '^[a-z][a-z0-9_.:-]{0,63}$'::text)),
    CONSTRAINT ledger_accounts_currency_format CHECK ((currency ~ '^[A-Z]{3}$'::text)),
    CONSTRAINT ledger_accounts_holder_pair CHECK (((holder_type = 'none'::text) = (holder_id IS NULL))),
    CONSTRAINT ledger_accounts_holder_type_known CHECK ((holder_type = ANY (ARRAY['none'::text, 'student'::text, 'tenant'::text, 'provider'::text]))),
    CONSTRAINT ledger_accounts_name_shape CHECK ((((char_length(name) >= 1) AND (char_length(name) <= 200)) AND (name !~ '[[:cntrl:]]'::text))),
    CONSTRAINT ledger_accounts_normal_side_known CHECK ((normal_side = ANY (ARRAY['debit'::text, 'credit'::text]))),
    CONSTRAINT ledger_accounts_status_known CHECK ((status = ANY (ARRAY['active'::text, 'closed'::text]))),
    CONSTRAINT ledger_accounts_type_known CHECK ((type = ANY (ARRAY['asset'::text, 'liability'::text, 'income'::text, 'expense'::text, 'equity'::text])))
);

ALTER TABLE ONLY finance.ledger_accounts FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.ledger_accounts OWNER TO app_migrator;

--
-- Name: TABLE ledger_accounts; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.ledger_accounts IS 'Ledger accounts of one book (tenant); one fixed currency each (D6, data model 2.11).';

--
-- Name: COLUMN ledger_accounts.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.ledger_accounts.tenant_id IS 'class=internal';

--
-- Name: COLUMN ledger_accounts.id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.ledger_accounts.id IS 'class=internal';

--
-- Name: COLUMN ledger_accounts.code; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.ledger_accounts.code IS 'class=internal';

--
-- Name: COLUMN ledger_accounts.name; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.ledger_accounts.name IS 'class=internal';

--
-- Name: COLUMN ledger_accounts.type; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.ledger_accounts.type IS 'class=internal';

--
-- Name: COLUMN ledger_accounts.currency; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.ledger_accounts.currency IS 'class=internal';

--
-- Name: COLUMN ledger_accounts.holder_type; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.ledger_accounts.holder_type IS 'class=internal';

--
-- Name: COLUMN ledger_accounts.holder_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.ledger_accounts.holder_id IS 'class=confidential';

--
-- Name: COLUMN ledger_accounts.normal_side; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.ledger_accounts.normal_side IS 'class=internal';

--
-- Name: COLUMN ledger_accounts.enforce_balance; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.ledger_accounts.enforce_balance IS 'class=internal';

--
-- Name: COLUMN ledger_accounts.status; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.ledger_accounts.status IS 'class=internal';

--
-- Name: COLUMN ledger_accounts.created_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.ledger_accounts.created_at IS 'class=internal';

--
-- Name: billing_entry_accounts_valid(uuid, uuid, uuid, integer); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.billing_entry_accounts_valid(p_tenant_id uuid, p_entry_id uuid, p_student uuid, p_receivable_sign integer) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (NOT (EXISTS (SELECT 1 FROM (finance.journal_lines l JOIN finance.ledger_accounts a ON (((a.tenant_id = l.tenant_id) AND (a.id = l.account_id)))) WHERE ((l.tenant_id = billing_entry_accounts_valid.p_tenant_id) AND (l.entry_id = billing_entry_accounts_valid.p_entry_id) AND (NOT (((sign((l.amount_minor)::double precision) = (billing_entry_accounts_valid.p_receivable_sign)::double precision) AND (a.code = ('ar.student:'::text || (billing_entry_accounts_valid.p_student)::text)) AND (a.holder_type = 'student'::text) AND (a.holder_id = billing_entry_accounts_valid.p_student)) OR ((sign((l.amount_minor)::double precision) = ((- billing_entry_accounts_valid.p_receivable_sign))::double precision) AND (a.code = ANY (ARRAY['deferred_tuition_revenue'::text, 'fee_revenue'::text, 'tax_payable'::text])))))))));

ALTER FUNCTION finance.billing_entry_accounts_valid(p_tenant_id uuid, p_entry_id uuid, p_student uuid, p_receivable_sign integer) OWNER TO app_migrator;

--
-- Name: FUNCTION billing_entry_accounts_valid(p_tenant_id uuid, p_entry_id uuid, p_student uuid, p_receivable_sign integer); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.billing_entry_accounts_valid(p_tenant_id uuid, p_entry_id uuid, p_student uuid, p_receivable_sign integer) IS 'True when a billing entry posts only to the student receivable and the revenue and tax accounts (D6).';

--
-- Name: credit_notes; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.credit_notes (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    invoice_id uuid NOT NULL,
    series_code text DEFAULT 'credit_note'::text NOT NULL,
    credit_note_number text,
    reason_code text NOT NULL,
    status text DEFAULT 'requested'::text NOT NULL,
    requested_by uuid NOT NULL,
    requested_at timestamp with time zone DEFAULT now() NOT NULL,
    decided_by uuid,
    decided_at timestamp with time zone,
    issued_on date,
    journal_entry_id uuid,
    row_version integer DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT credit_notes_issued_fields CHECK ((((status = 'issued'::text) = (credit_note_number IS NOT NULL)) AND ((status = 'issued'::text) = (issued_on IS NOT NULL)) AND ((status = 'issued'::text) = (journal_entry_id IS NOT NULL)))),
    CONSTRAINT credit_notes_issued_range CHECK (((issued_on >= '2000-01-01'::date) AND (issued_on < '2200-01-01'::date))),
    CONSTRAINT credit_notes_number_format CHECK ((credit_note_number ~ '^CN-[0-9]{4}-[0-9]{6,12}$'::text)),
    CONSTRAINT credit_notes_reason_known CHECK ((reason_code = ANY (ARRAY['withdrawal'::text, 'billing_error'::text, 'duplicate'::text, 'fee_change'::text, 'goodwill'::text, 'other'::text]))),
    CONSTRAINT credit_notes_row_version_positive CHECK ((row_version > 0)),
    CONSTRAINT credit_notes_series_known CHECK ((series_code = 'credit_note'::text)),
    CONSTRAINT credit_notes_status_known CHECK ((status = ANY (ARRAY['requested'::text, 'issued'::text, 'rejected'::text]))),
    CONSTRAINT credit_notes_two_people CHECK (((status = 'requested'::text) OR ((decided_by IS NOT NULL) AND (decided_at IS NOT NULL) AND (decided_by <> requested_by))))
);

ALTER TABLE ONLY finance.credit_notes FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.credit_notes OWNER TO app_migrator;

--
-- Name: TABLE credit_notes; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.credit_notes IS 'Credit notes: corrections of issued invoices, requested by one person and issued by a second (FINF-05, D6).';

--
-- Name: COLUMN credit_notes.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_notes.tenant_id IS 'class=internal';

--
-- Name: COLUMN credit_notes.id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_notes.id IS 'class=internal';

--
-- Name: COLUMN credit_notes.invoice_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_notes.invoice_id IS 'class=internal';

--
-- Name: COLUMN credit_notes.series_code; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_notes.series_code IS 'class=internal';

--
-- Name: COLUMN credit_notes.credit_note_number; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_notes.credit_note_number IS 'class=internal';

--
-- Name: COLUMN credit_notes.reason_code; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_notes.reason_code IS 'class=confidential';

--
-- Name: COLUMN credit_notes.status; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_notes.status IS 'class=internal';

--
-- Name: COLUMN credit_notes.requested_by; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_notes.requested_by IS 'class=internal';

--
-- Name: COLUMN credit_notes.requested_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_notes.requested_at IS 'class=internal';

--
-- Name: COLUMN credit_notes.decided_by; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_notes.decided_by IS 'class=internal';

--
-- Name: COLUMN credit_notes.decided_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_notes.decided_at IS 'class=internal';

--
-- Name: COLUMN credit_notes.issued_on; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_notes.issued_on IS 'class=confidential';

--
-- Name: COLUMN credit_notes.journal_entry_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_notes.journal_entry_id IS 'class=internal';

--
-- Name: COLUMN credit_notes.row_version; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_notes.row_version IS 'class=internal';

--
-- Name: COLUMN credit_notes.updated_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_notes.updated_at IS 'class=internal';

--
-- Name: check_credit_note_issue(finance.credit_notes); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.check_credit_note_issue(p_new finance.credit_notes) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_total bigint;
  v_credits bigint;
  v_invoice record;
BEGIN
  SELECT i.issued_on, i.bill_to_person_id INTO v_invoice
    FROM finance.invoices i
   WHERE i.tenant_id = p_new.tenant_id AND i.id = p_new.invoice_id AND i.status = 'issued'
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finance.invoice_not_issued: only an issued invoice is credited'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_new.issued_on < v_invoice.issued_on THEN
    RAISE EXCEPTION 'finance.credit_before_invoice: a credit note is never dated before its invoice'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM finance.credit_note_lines c
                  WHERE c.tenant_id = p_new.tenant_id AND c.credit_note_id = p_new.id) THEN
    RAISE EXCEPTION 'finance.credit_note_empty: a credit note needs at least one line'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
       SELECT 1 FROM finance.invoice_lines l
        WHERE l.tenant_id = p_new.tenant_id AND l.invoice_id = p_new.invoice_id
          AND (SELECT coalesce(sum(c.amount_minor), 0)
                 FROM finance.credit_note_lines c
                 JOIN finance.credit_notes n
                   ON n.tenant_id = c.tenant_id AND n.id = c.credit_note_id
                WHERE c.tenant_id = l.tenant_id AND c.invoice_id = l.invoice_id
                  AND c.invoice_line_no = l.line_no
                  AND (n.status = 'issued' OR n.id = p_new.id)) > l.amount_minor) THEN
    RAISE EXCEPTION 'finance.credit_exceeds_invoice: a line would be credited beyond its amount'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
       SELECT 1 FROM finance.invoice_line_taxes t
        WHERE t.tenant_id = p_new.tenant_id AND t.invoice_id = p_new.invoice_id
          AND (SELECT coalesce(sum(ct.tax_minor), 0)
                 FROM finance.credit_note_line_taxes ct
                 JOIN finance.credit_note_lines c
                   ON c.tenant_id = ct.tenant_id AND c.credit_note_id = ct.credit_note_id
                  AND c.line_no = ct.line_no
                 JOIN finance.credit_notes n
                   ON n.tenant_id = c.tenant_id AND n.id = c.credit_note_id
                WHERE c.tenant_id = t.tenant_id AND c.invoice_id = t.invoice_id
                  AND c.invoice_line_no = t.line_no
                  AND ct.tax_rate_version_id = t.tax_rate_version_id
                  AND (n.status = 'issued' OR n.id = p_new.id)) > t.tax_minor)
     OR EXISTS (
       SELECT 1 FROM finance.credit_note_line_taxes ct
         JOIN finance.credit_note_lines c
           ON c.tenant_id = ct.tenant_id AND c.credit_note_id = ct.credit_note_id
          AND c.line_no = ct.line_no
        WHERE ct.tenant_id = p_new.tenant_id AND ct.credit_note_id = p_new.id
          AND (ct.base_minor <> c.amount_minor
               OR NOT EXISTS (SELECT 1 FROM finance.invoice_line_taxes t
                               WHERE t.tenant_id = c.tenant_id AND t.invoice_id = c.invoice_id
                                 AND t.line_no = c.invoice_line_no
                                 AND t.tax_rate_version_id = ct.tax_rate_version_id))) THEN
    RAISE EXCEPTION 'finance.credit_exceeds_invoice: a tax would be credited beyond the invoice''s'
      USING ERRCODE = 'check_violation';
  END IF;
  -- A line credited in full gives back its whole tax, never less (FINF-03).
  IF EXISTS (
       SELECT 1 FROM finance.invoice_line_taxes t
         JOIN finance.invoice_lines l
           ON l.tenant_id = t.tenant_id AND l.invoice_id = t.invoice_id AND l.line_no = t.line_no
        WHERE t.tenant_id = p_new.tenant_id AND t.invoice_id = p_new.invoice_id
          AND EXISTS (SELECT 1 FROM finance.credit_note_lines c
                       WHERE c.tenant_id = p_new.tenant_id AND c.credit_note_id = p_new.id
                         AND c.invoice_line_no = l.line_no)
          AND (SELECT coalesce(sum(c.amount_minor), 0)
                 FROM finance.credit_note_lines c
                 JOIN finance.credit_notes n
                   ON n.tenant_id = c.tenant_id AND n.id = c.credit_note_id
                WHERE c.tenant_id = l.tenant_id AND c.invoice_id = l.invoice_id
                  AND c.invoice_line_no = l.line_no
                  AND (n.status = 'issued' OR n.id = p_new.id)) = l.amount_minor
          AND (SELECT coalesce(sum(ct.tax_minor), 0)
                 FROM finance.credit_note_line_taxes ct
                 JOIN finance.credit_note_lines c
                   ON c.tenant_id = ct.tenant_id AND c.credit_note_id = ct.credit_note_id
                  AND c.line_no = ct.line_no
                 JOIN finance.credit_notes n
                   ON n.tenant_id = c.tenant_id AND n.id = c.credit_note_id
                WHERE c.tenant_id = t.tenant_id AND c.invoice_id = t.invoice_id
                  AND c.invoice_line_no = t.line_no
                  AND ct.tax_rate_version_id = t.tax_rate_version_id
                  AND (n.status = 'issued' OR n.id = p_new.id)) <> t.tax_minor) THEN
    RAISE EXCEPTION 'finance.credit_tax_invalid: a line credited in full gives back its whole tax'
      USING ERRCODE = 'check_violation';
  END IF;
  v_total := (SELECT coalesce(sum(c.amount_minor), 0) FROM finance.credit_note_lines c
               WHERE c.tenant_id = p_new.tenant_id AND c.credit_note_id = p_new.id)
           + (SELECT coalesce(sum(ct.tax_minor), 0) FROM finance.credit_note_line_taxes ct
               WHERE ct.tenant_id = p_new.tenant_id AND ct.credit_note_id = p_new.id);
  SELECT -sum(jl.amount_minor) FILTER (WHERE jl.amount_minor < 0) INTO v_credits
    FROM finance.journal_entries e
    JOIN finance.journal_lines jl ON jl.tenant_id = e.tenant_id AND jl.entry_id = e.id
   WHERE e.tenant_id = p_new.tenant_id AND e.id = p_new.journal_entry_id
     AND e.kind = 'credit_note' AND e.source_module = 'finance'
     AND e.source_type = 'finance.credit_note' AND e.source_id = p_new.id
     AND e.effective_on = p_new.issued_on;
  IF v_credits IS DISTINCT FROM v_total
     OR NOT finance.billing_entry_accounts_valid(p_new.tenant_id, p_new.journal_entry_id,
                                                 v_invoice.bill_to_person_id, -1) THEN
    RAISE EXCEPTION 'finance.credit_note_posting_mismatch: the ledger entry does not match the credit note'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT finance.number_is_allocated(p_new.tenant_id, 'credit_note', 'CN',
                                     p_new.credit_note_number, p_new.issued_on) THEN
    RAISE EXCEPTION 'finance.number_invalid: the number is not the series'' next number'
      USING ERRCODE = 'check_violation';
  END IF;
END
$$;

ALTER FUNCTION finance.check_credit_note_issue(p_new finance.credit_notes) OWNER TO app_migrator;

--
-- Name: FUNCTION check_credit_note_issue(p_new finance.credit_notes); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.check_credit_note_issue(p_new finance.credit_notes) IS 'Checks a credit note at issue: within what is left of the invoice, and posted to the ledger (D6, FINF-05).';

--
-- Name: invoices; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.invoices (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    series_code text DEFAULT 'invoice'::text NOT NULL,
    invoice_number text,
    bill_to_kind text DEFAULT 'student'::text NOT NULL,
    bill_to_person_id uuid NOT NULL,
    fee_tenant_id uuid NOT NULL,
    fee_schedule_version_id uuid NOT NULL,
    currency text NOT NULL,
    installment_plan_id uuid,
    due_on date,
    status text DEFAULT 'draft'::text NOT NULL,
    tax_rounding_scope text,
    tax_rounding_mode text,
    issued_on date,
    issued_at timestamp with time zone,
    issued_by uuid,
    journal_entry_id uuid,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    cancelled_by uuid,
    cancelled_at timestamp with time zone,
    row_version integer DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT invoices_bill_to_kind_known CHECK ((bill_to_kind = 'student'::text)),
    CONSTRAINT invoices_cancelled_fields CHECK (((status = 'cancelled'::text) = ((cancelled_by IS NOT NULL) AND (cancelled_at IS NOT NULL)))),
    CONSTRAINT invoices_currency_format CHECK ((currency ~ '^[A-Z]{3}$'::text)),
    CONSTRAINT invoices_due_known CHECK (((installment_plan_id IS NOT NULL) OR (due_on IS NOT NULL))),
    CONSTRAINT invoices_due_range CHECK (((due_on >= '2000-01-01'::date) AND (due_on < '2200-01-01'::date))),
    CONSTRAINT invoices_issued_fields CHECK ((((status = 'issued'::text) = (invoice_number IS NOT NULL)) AND ((status <> 'issued'::text) OR ((issued_on IS NOT NULL) AND (issued_at IS NOT NULL) AND (issued_by IS NOT NULL) AND (journal_entry_id IS NOT NULL) AND (due_on IS NOT NULL))))),
    CONSTRAINT invoices_issued_range CHECK (((issued_on >= '2000-01-01'::date) AND (issued_on < '2200-01-01'::date))),
    CONSTRAINT invoices_number_format CHECK ((invoice_number ~ '^INV-[0-9]{4}-[0-9]{6,12}$'::text)),
    CONSTRAINT invoices_rounding_mode_known CHECK ((tax_rounding_mode = ANY (ARRAY['half_up'::text, 'half_even'::text]))),
    CONSTRAINT invoices_rounding_pair CHECK (((tax_rounding_scope IS NULL) = (tax_rounding_mode IS NULL))),
    CONSTRAINT invoices_rounding_scope_known CHECK ((tax_rounding_scope = ANY (ARRAY['line'::text, 'invoice'::text]))),
    CONSTRAINT invoices_row_version_positive CHECK ((row_version > 0)),
    CONSTRAINT invoices_series_known CHECK ((series_code = 'invoice'::text)),
    CONSTRAINT invoices_status_known CHECK ((status = ANY (ARRAY['draft'::text, 'issued'::text, 'cancelled'::text])))
);

ALTER TABLE ONLY finance.invoices FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.invoices OWNER TO app_migrator;

--
-- Name: TABLE invoices; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.invoices IS 'Invoices: draft, issued (number at issue, never changed after) or cancelled while a draft; no stored total (D6, FINF-01).';

--
-- Name: COLUMN invoices.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.tenant_id IS 'class=internal';

--
-- Name: COLUMN invoices.id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.id IS 'class=internal';

--
-- Name: COLUMN invoices.series_code; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.series_code IS 'class=internal';

--
-- Name: COLUMN invoices.invoice_number; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.invoice_number IS 'class=internal';

--
-- Name: COLUMN invoices.bill_to_kind; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.bill_to_kind IS 'class=internal';

--
-- Name: COLUMN invoices.bill_to_person_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.bill_to_person_id IS 'class=confidential';

--
-- Name: COLUMN invoices.fee_tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.fee_tenant_id IS 'class=internal';

--
-- Name: COLUMN invoices.fee_schedule_version_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.fee_schedule_version_id IS 'class=internal';

--
-- Name: COLUMN invoices.currency; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.currency IS 'class=internal';

--
-- Name: COLUMN invoices.installment_plan_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.installment_plan_id IS 'class=internal';

--
-- Name: COLUMN invoices.due_on; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.due_on IS 'class=confidential';

--
-- Name: COLUMN invoices.status; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.status IS 'class=internal';

--
-- Name: COLUMN invoices.tax_rounding_scope; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.tax_rounding_scope IS 'class=internal';

--
-- Name: COLUMN invoices.tax_rounding_mode; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.tax_rounding_mode IS 'class=internal';

--
-- Name: COLUMN invoices.issued_on; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.issued_on IS 'class=confidential';

--
-- Name: COLUMN invoices.issued_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.issued_at IS 'class=internal';

--
-- Name: COLUMN invoices.issued_by; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.issued_by IS 'class=internal';

--
-- Name: COLUMN invoices.journal_entry_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.journal_entry_id IS 'class=internal';

--
-- Name: COLUMN invoices.created_by; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.created_by IS 'class=internal';

--
-- Name: COLUMN invoices.created_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.created_at IS 'class=internal';

--
-- Name: COLUMN invoices.cancelled_by; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.cancelled_by IS 'class=internal';

--
-- Name: COLUMN invoices.cancelled_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.cancelled_at IS 'class=internal';

--
-- Name: COLUMN invoices.row_version; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.row_version IS 'class=internal';

--
-- Name: COLUMN invoices.updated_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoices.updated_at IS 'class=internal';

--
-- Name: check_invoice_issue(finance.invoices); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.check_invoice_issue(p_new finance.invoices) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_version record;
  v_total bigint;
  v_debits bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM finance.invoice_lines l
                  WHERE l.tenant_id = p_new.tenant_id AND l.invoice_id = p_new.id) THEN
    RAISE EXCEPTION 'finance.invoice_empty: an invoice needs at least one line'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT v.status, v.effective_from, v.fee_schedule_id INTO v_version
    FROM finance.fee_schedule_versions v
   WHERE v.tenant_id = p_new.fee_tenant_id AND v.id = p_new.fee_schedule_version_id;
  IF v_version.status IS DISTINCT FROM 'approved' OR v_version.effective_from > p_new.issued_on THEN
    RAISE EXCEPTION 'finance.fee_version_not_in_force: the fee version is not approved and in force on the issue date'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM finance.fee_schedule_versions v
              WHERE v.tenant_id = p_new.fee_tenant_id
                AND v.fee_schedule_id = v_version.fee_schedule_id
                AND v.status = 'approved'
                AND v.effective_from > v_version.effective_from
                AND v.effective_from <= p_new.issued_on) THEN
    RAISE EXCEPTION 'finance.fee_version_not_in_force: a later approved version is in force on the issue date'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Every taxed line has exactly one tax row, of its own code, valid on the
  -- issue date, with the version's rate and rounding rule, on the line's net.
  IF EXISTS (SELECT 1 FROM finance.invoice_lines l
              WHERE l.tenant_id = p_new.tenant_id AND l.invoice_id = p_new.id
                AND l.tax_code_id IS NOT NULL
                AND (SELECT count(*) FROM finance.invoice_line_taxes t
                       JOIN finance.tax_rate_versions r ON r.id = t.tax_rate_version_id
                      WHERE t.tenant_id = l.tenant_id AND t.invoice_id = l.invoice_id
                        AND t.line_no = l.line_no AND r.tax_code_id = l.tax_code_id
                        AND r.valid_from <= p_new.issued_on
                        AND (r.valid_to IS NULL OR r.valid_to > p_new.issued_on)
                        AND t.rate_bp = r.rate_bp AND t.rounding_scope = r.rounding_scope
                        AND t.rounding_mode = r.rounding_mode
                        AND t.base_minor = l.amount_minor) <> 1)
     OR EXISTS (SELECT 1 FROM finance.invoice_line_taxes t
                  JOIN finance.invoice_lines l
                    ON l.tenant_id = t.tenant_id AND l.invoice_id = t.invoice_id
                   AND l.line_no = t.line_no
                 WHERE t.tenant_id = p_new.tenant_id AND t.invoice_id = p_new.id
                   AND l.tax_code_id IS NULL) THEN
    RAISE EXCEPTION 'finance.invoice_tax_invalid: every taxed line needs its tax at the rate in force'
      USING ERRCODE = 'check_violation';
  END IF;
  -- One rounding rule per invoice, recorded on it (FINF-03).
  IF EXISTS (SELECT 1 FROM finance.invoice_line_taxes t
              WHERE t.tenant_id = p_new.tenant_id AND t.invoice_id = p_new.id
                AND (t.rounding_scope IS DISTINCT FROM p_new.tax_rounding_scope
                     OR t.rounding_mode IS DISTINCT FROM p_new.tax_rounding_mode))
     OR (p_new.tax_rounding_scope IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM finance.invoice_line_taxes t
                          WHERE t.tenant_id = p_new.tenant_id AND t.invoice_id = p_new.id)) THEN
    RAISE EXCEPTION 'finance.invoice_rounding_mixed: an invoice''s taxes share one rounding rule, recorded on it'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The rounding rule itself: per line, each tax is its base times the rate,
  -- rounded; per invoice, the taxes of one rate version add up to the sum
  -- of their bases times the rate, rounded once.
  IF p_new.tax_rounding_scope = 'line' AND EXISTS (
       SELECT 1 FROM finance.invoice_line_taxes t
        WHERE t.tenant_id = p_new.tenant_id AND t.invoice_id = p_new.id
          AND t.tax_minor <> finance.divide_rounded(t.base_minor::numeric * t.rate_bp, 10000,
                                                    t.rounding_mode)) THEN
    RAISE EXCEPTION 'finance.invoice_tax_invalid: a line''s tax does not follow its rounding rule'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_new.tax_rounding_scope = 'invoice' AND EXISTS (
       SELECT 1 FROM finance.invoice_line_taxes t
        WHERE t.tenant_id = p_new.tenant_id AND t.invoice_id = p_new.id
        GROUP BY t.tax_rate_version_id, t.rate_bp, t.rounding_mode
       HAVING sum(t.tax_minor) <> finance.divide_rounded(sum(t.base_minor)::numeric * t.rate_bp,
                                                          10000, t.rounding_mode)) THEN
    RAISE EXCEPTION 'finance.invoice_tax_invalid: the invoice''s tax does not follow its rounding rule'
      USING ERRCODE = 'check_violation';
  END IF;
  v_total := finance.invoice_total_minor(p_new.tenant_id, p_new.id);
  -- Nothing to collect (a full waiver) is not an invoice: no posting exists
  -- for it, and a zero document would only add a number.
  IF v_total <= 0 THEN
    RAISE EXCEPTION 'finance.invoice_zero_total: an invoice must have something to collect'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Installments: present exactly when there is a plan, adding up to the total.
  IF (p_new.installment_plan_id IS NOT NULL) <> EXISTS (
        SELECT 1 FROM finance.invoice_installments i
         WHERE i.tenant_id = p_new.tenant_id AND i.invoice_id = p_new.id)
     OR (p_new.installment_plan_id IS NOT NULL AND v_total <> (
        SELECT sum(i.amount_minor) FROM finance.invoice_installments i
         WHERE i.tenant_id = p_new.tenant_id AND i.invoice_id = p_new.id)) THEN
    RAISE EXCEPTION 'finance.installments_invalid: the installments must add up to the total'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The ledger entry of this invoice, dated on the issue date, whose
  -- debits equal the total (Dr student receivable).
  SELECT sum(jl.amount_minor) FILTER (WHERE jl.amount_minor > 0) INTO v_debits
    FROM finance.journal_entries e
    JOIN finance.journal_lines jl ON jl.tenant_id = e.tenant_id AND jl.entry_id = e.id
   WHERE e.tenant_id = p_new.tenant_id AND e.id = p_new.journal_entry_id
     AND e.kind = 'invoice' AND e.source_module = 'finance'
     AND e.source_type = 'finance.invoice' AND e.source_id = p_new.id
     AND e.effective_on = p_new.issued_on;
  IF v_debits IS DISTINCT FROM v_total
     OR NOT finance.billing_entry_accounts_valid(p_new.tenant_id, p_new.journal_entry_id,
                                                 p_new.bill_to_person_id, 1) THEN
    RAISE EXCEPTION 'finance.invoice_posting_mismatch: the ledger entry does not match the invoice'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The number is the one just handed out by the gap-free series (D13).
  IF NOT finance.number_is_allocated(p_new.tenant_id, 'invoice', 'INV', p_new.invoice_number,
                                     p_new.issued_on) THEN
    RAISE EXCEPTION 'finance.number_invalid: the number is not the series'' next number'
      USING ERRCODE = 'check_violation';
  END IF;
  -- An award reduces one issued invoice only: approved relief is given once.
  -- The awards are locked first (in id order, so two issuers never deadlock):
  -- a second issuer of the same award waits here and then sees the first
  -- one's issued invoice (task 18 review round 2).
  PERFORM 1 FROM finance.student_awards a
   WHERE a.tenant_id = p_new.tenant_id
     AND a.id IN (SELECT l.student_award_id FROM finance.invoice_lines l
                   WHERE l.tenant_id = p_new.tenant_id AND l.invoice_id = p_new.id
                     AND l.student_award_id IS NOT NULL)
   ORDER BY a.id
     FOR UPDATE;
  IF EXISTS (SELECT 1 FROM finance.invoice_lines l
               JOIN finance.invoice_lines o
                 ON o.tenant_id = l.tenant_id AND o.student_award_id = l.student_award_id
                AND o.invoice_id <> l.invoice_id
               JOIN finance.invoices oi ON oi.tenant_id = o.tenant_id AND oi.id = o.invoice_id
              WHERE l.tenant_id = p_new.tenant_id AND l.invoice_id = p_new.id
                AND l.student_award_id IS NOT NULL AND oi.status = 'issued') THEN
    RAISE EXCEPTION 'finance.award_used: the award already reduced an issued invoice'
      USING ERRCODE = 'check_violation';
  END IF;
END
$$;

ALTER FUNCTION finance.check_invoice_issue(p_new finance.invoices) OWNER TO app_migrator;

--
-- Name: FUNCTION check_invoice_issue(p_new finance.invoices); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.check_invoice_issue(p_new finance.invoices) IS 'Checks an invoice at issue: price version in force, taxes and rounding (FINF-03), installments, ledger posting.';

--
-- Name: check_journal_entry_insert(); Type: FUNCTION; Schema: finance; Owner: fn_finance_ledger
--

CREATE FUNCTION finance.check_journal_entry_insert() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_status text;
  v_start date;
  v_end date;
BEGIN
  IF NEW.created_xid IS DISTINCT FROM pg_catalog.pg_current_xact_id() THEN
    RAISE EXCEPTION 'finance.entry_forged: created_xid is set only by its default'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT p.status, p.period_start, p.period_end INTO v_status, v_start, v_end
    FROM finance.accounting_periods p
   WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.period_id
     FOR SHARE;
  IF v_status IS DISTINCT FROM 'open'
     OR NEW.effective_on NOT BETWEEN v_start AND v_end THEN
    RAISE EXCEPTION 'finance.period_not_open: no open period holds this date'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Nothing is ever dated on or before the end of a closed period, even
  -- in a period that should not exist there (task 17 review B1).
  IF EXISTS (SELECT 1 FROM finance.accounting_periods p
              WHERE p.tenant_id = NEW.tenant_id AND p.status = 'closed'
                AND p.period_end >= NEW.effective_on) THEN
    RAISE EXCEPTION 'finance.date_in_closed_time: the date is on or before a closed period''s end'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION finance.check_journal_entry_insert() OWNER TO fn_finance_ledger;

--
-- Name: FUNCTION check_journal_entry_insert(); Type: COMMENT; Schema: finance; Owner: fn_finance_ledger
--

COMMENT ON FUNCTION finance.check_journal_entry_insert() IS 'BEFORE INSERT trigger on journal entries: an open period that holds the date, locked until commit (D6).';

--
-- Name: divide_rounded(numeric, numeric, text); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.divide_rounded(p_numerator numeric, p_denominator numeric, p_mode text) RETURNS bigint
    LANGUAGE plpgsql IMMUTABLE STRICT
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_quotient numeric;
  v_twice_rest numeric;
BEGIN
  IF p_numerator < 0 OR p_denominator <= 0 OR p_mode NOT IN ('half_up', 'half_even') THEN
    RAISE EXCEPTION 'finance.rounding_invalid: a non-negative ratio and a known mode are needed'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_quotient := pg_catalog.div(p_numerator, p_denominator);
  v_twice_rest := 2 * (p_numerator - v_quotient * p_denominator);
  IF v_twice_rest > p_denominator
     OR (v_twice_rest = p_denominator
         AND (p_mode = 'half_up' OR pg_catalog.mod(v_quotient, 2) = 1)) THEN
    v_quotient := v_quotient + 1;
  END IF;
  RETURN v_quotient::bigint;
END
$$;

ALTER FUNCTION finance.divide_rounded(p_numerator numeric, p_denominator numeric, p_mode text) OWNER TO app_migrator;

--
-- Name: FUNCTION divide_rounded(p_numerator numeric, p_denominator numeric, p_mode text); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.divide_rounded(p_numerator numeric, p_denominator numeric, p_mode text) IS 'Exact integer division with half_up or half_even rounding (D5, FINF-03); the same rule as the TypeScript domain.';

--
-- Name: document_actor(); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.document_actor() RETURNS uuid
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_person uuid := app.person_id();
BEGIN
  IF v_person IS NULL THEN
    RAISE EXCEPTION 'finance.person_required: only a signed-in person writes finance documents'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN v_person;
END
$$;

ALTER FUNCTION finance.document_actor() OWNER TO app_migrator;

--
-- Name: FUNCTION document_actor(); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.document_actor() IS 'The acting person of a fee, award, invoice or credit-note write; refuses a context without one.';

--
-- Name: entry_balanced(); Type: FUNCTION; Schema: finance; Owner: fn_finance_ledger
--

CREATE FUNCTION finance.entry_balanced() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM finance.journal_lines l
                  WHERE l.tenant_id = NEW.tenant_id AND l.entry_id = NEW.entry_id
                    AND l.line_no = NEW.line_no) THEN
    RAISE EXCEPTION 'finance.entry_unverifiable: the balance check cannot read the entry'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM finance.journal_lines l
              WHERE l.tenant_id = NEW.tenant_id AND l.entry_id = NEW.entry_id
              GROUP BY l.currency HAVING sum(l.amount_minor) <> 0) THEN
    RAISE EXCEPTION 'finance.entry_unbalanced: a journal entry must balance per currency'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;

ALTER FUNCTION finance.entry_balanced() OWNER TO fn_finance_ledger;

--
-- Name: FUNCTION entry_balanced(); Type: COMMENT; Schema: finance; Owner: fn_finance_ledger
--

COMMENT ON FUNCTION finance.entry_balanced() IS 'Deferred constraint trigger on journal lines: each entry balances per currency at commit (D6).';

--
-- Name: entry_has_lines(); Type: FUNCTION; Schema: finance; Owner: fn_finance_ledger
--

CREATE FUNCTION finance.entry_has_lines() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF (SELECT count(*) FROM finance.journal_lines l
       WHERE l.tenant_id = NEW.tenant_id AND l.entry_id = NEW.id) < 2 THEN
    RAISE EXCEPTION 'finance.entry_too_short: a journal entry needs at least two lines'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;

ALTER FUNCTION finance.entry_has_lines() OWNER TO fn_finance_ledger;

--
-- Name: FUNCTION entry_has_lines(); Type: COMMENT; Schema: finance; Owner: fn_finance_ledger
--

COMMENT ON FUNCTION finance.entry_has_lines() IS 'Deferred constraint trigger on journal entries: at least two lines at commit (D6).';

--
-- Name: guard_account_balance_change(); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.guard_account_balance_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.ledger_immutable: a balance row is never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.tenant_id, NEW.account_id, NEW.currency) IS DISTINCT FROM
     (OLD.tenant_id, OLD.account_id, OLD.currency)
     OR NEW.version IS DISTINCT FROM OLD.version + 1 THEN
    RAISE EXCEPTION 'finance.balance_version: each posting moves the version by one'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION finance.guard_account_balance_change() OWNER TO app_migrator;

--
-- Name: FUNCTION guard_account_balance_change(); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.guard_account_balance_change() IS 'BEFORE UPDATE OR DELETE trigger: balance rows stay; each change moves the version by one (D6).';

--
-- Name: guard_accounting_period_change(); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.guard_accounting_period_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.ledger_immutable: an accounting period is never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.period_start, NEW.period_end, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.id, OLD.period_start, OLD.period_end, OLD.created_at) THEN
    RAISE EXCEPTION 'finance.ledger_immutable: the dates of a period never change'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'open' AND NEW.status = 'closing')
    OR (OLD.status = 'closing' AND NEW.status IN ('open', 'closed'))) THEN
    RAISE EXCEPTION 'finance.period_transition: % -> % is not allowed', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION finance.guard_accounting_period_change() OWNER TO app_migrator;

--
-- Name: FUNCTION guard_accounting_period_change(); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.guard_accounting_period_change() IS 'BEFORE UPDATE OR DELETE trigger: fixed dates; open -> closing -> closed, closing -> open (D6).';

--
-- Name: guard_credit_note_change(); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.guard_credit_note_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_actor uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.document_immutable: a credit note is never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := finance.document_actor();
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'requested' OR NEW.credit_note_number IS NOT NULL
       OR NEW.journal_entry_id IS NOT NULL OR NEW.issued_on IS NOT NULL THEN
      RAISE EXCEPTION 'finance.credit_note_transition: a credit note starts as requested'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM finance.invoices i
                    WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.invoice_id
                      AND i.status = 'issued') THEN
      RAISE EXCEPTION 'finance.invoice_not_issued: only an issued invoice is credited'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM finance.invoices i
                WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.invoice_id
                  AND i.bill_to_person_id = v_actor) THEN
      RAISE EXCEPTION 'finance.self_approval: nobody requests a credit on their own invoice'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.requested_by := v_actor;
    NEW.requested_at := pg_catalog.now();
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'requested' THEN
    RAISE EXCEPTION 'finance.credit_note_issued: an issued or rejected credit note never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.invoice_id, NEW.series_code, NEW.reason_code, NEW.requested_by,
      NEW.requested_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.invoice_id, OLD.series_code, OLD.reason_code, OLD.requested_by,
      OLD.requested_at) THEN
    RAISE EXCEPTION 'finance.document_immutable: a credit note keeps its terms'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status NOT IN ('issued', 'rejected') THEN
    RAISE EXCEPTION 'finance.credit_note_transition: this status change is not allowed'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Approver differs from requester (FINF-05, D16) and from the student
  -- the invoice bills.
  IF v_actor = OLD.requested_by OR EXISTS (
       SELECT 1 FROM finance.invoices i
        WHERE i.tenant_id = OLD.tenant_id AND i.id = OLD.invoice_id
          AND i.bill_to_person_id = v_actor) THEN
    RAISE EXCEPTION 'finance.self_approval: the requester or the student cannot decide this credit note'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.decided_by := v_actor;
  NEW.decided_at := pg_catalog.now();
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := pg_catalog.now();
  IF NEW.status = 'issued' THEN
    PERFORM finance.check_credit_note_issue(NEW);
  ELSIF (NEW.credit_note_number, NEW.issued_on, NEW.journal_entry_id) IS DISTINCT FROM
        (NULL::text, NULL::date, NULL::uuid) THEN
    RAISE EXCEPTION 'finance.document_immutable: rejecting changes only the status'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION finance.guard_credit_note_change() OWNER TO app_migrator;

--
-- Name: FUNCTION guard_credit_note_change(); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.guard_credit_note_change() IS 'BEFORE INSERT OR UPDATE OR DELETE trigger: requested -> issued (checked) or rejected by a second person (FINF-05, D16).';

--
-- Name: guard_credit_note_content(); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.guard_credit_note_content() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_status text;
  v_requester uuid;
BEGIN
  SELECT n.status, n.requested_by INTO v_status, v_requester
    FROM finance.credit_notes n
   WHERE n.tenant_id = NEW.tenant_id AND n.id = NEW.credit_note_id
     FOR SHARE;
  IF v_status IS DISTINCT FROM 'requested' THEN
    RAISE EXCEPTION 'finance.credit_note_issued: an issued or rejected credit note never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The amounts are the requester's alone (the approver adds only the tax
  -- rows at issue), so nobody changes a request someone else decides (D16).
  IF TG_TABLE_NAME = 'credit_note_lines' AND v_requester IS DISTINCT FROM finance.document_actor() THEN
    RAISE EXCEPTION 'finance.document_immutable: only the requester adds credit note lines'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION finance.guard_credit_note_content() OWNER TO app_migrator;

--
-- Name: FUNCTION guard_credit_note_content(); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.guard_credit_note_content() IS 'BEFORE INSERT trigger on credit note rows: only while the note is requested.';

--
-- Name: guard_document_series_change(); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.guard_document_series_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.next_value <> 2 THEN
      RAISE EXCEPTION 'finance.series_start: a series starts by handing out number 1'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.ledger_immutable: a document series is never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.tenant_id, NEW.series_code, NEW.period_year, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.series_code, OLD.period_year, OLD.created_at)
     OR NEW.next_value IS DISTINCT FROM OLD.next_value + 1 THEN
    RAISE EXCEPTION 'finance.series_step: a series only moves up by one'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION finance.guard_document_series_change() OWNER TO app_migrator;

--
-- Name: FUNCTION guard_document_series_change(); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.guard_document_series_change() IS 'BEFORE INSERT OR UPDATE OR DELETE trigger: gap-free series start at 1 and move up by one (D13).';

--
-- Name: guard_fee_schedule_insert(); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.guard_fee_schedule_insert() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  NEW.created_by := finance.document_actor();
  NEW.scope := CASE WHEN NEW.tenant_id = app.hq_tenant_id() THEN 'hq_default' ELSE 'local' END;
  RETURN NEW;
END
$$;

ALTER FUNCTION finance.guard_fee_schedule_insert() OWNER TO app_migrator;

--
-- Name: FUNCTION guard_fee_schedule_insert(); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.guard_fee_schedule_insert() IS 'BEFORE INSERT trigger on fee schedules: scope from the owner tenant, creator from the context (DM-2).';

--
-- Name: guard_fee_version_change(); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.guard_fee_version_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_actor uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.document_immutable: a fee schedule version is never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := finance.document_actor();
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'finance.fee_version_transition: a version starts as a draft'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM ref.currencies c WHERE c.code = NEW.currency) THEN
      RAISE EXCEPTION 'finance.currency_unknown: the currency is not in ref.currencies'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    NEW.created_by := v_actor;
    NEW.submitted_by := NULL;
    NEW.submitted_at := NULL;
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    NEW.decision_reason_code := NULL;
    RETURN NEW;
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.fee_schedule_id, NEW.version_no, NEW.effective_from,
      NEW.currency, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.fee_schedule_id, OLD.version_no, OLD.effective_from,
      OLD.currency, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'finance.document_immutable: a fee schedule version keeps its content'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'draft' AND NEW.status = 'submitted' THEN
    IF NOT EXISTS (SELECT 1 FROM finance.fee_items i
                    WHERE i.tenant_id = NEW.tenant_id AND i.fee_schedule_version_id = NEW.id) THEN
      RAISE EXCEPTION 'finance.fee_version_empty: a version needs at least one fee item'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM finance.installment_plans p
                WHERE p.tenant_id = NEW.tenant_id AND p.fee_schedule_version_id = NEW.id
                  AND coalesce((SELECT sum(l.share_bp) FROM finance.installment_plan_lines l
                                 WHERE l.tenant_id = p.tenant_id AND l.plan_id = p.id), 0) <> 10000) THEN
      RAISE EXCEPTION 'finance.installment_shares: every plan''s shares add up to 10000 basis points'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.submitted_by := v_actor;
    NEW.submitted_at := pg_catalog.now();
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    NEW.decision_reason_code := NULL;
  ELSIF OLD.status = 'submitted' AND NEW.status IN ('approved', 'rejected') THEN
    -- Approver differs from creator and submitter (CMS-FIN-01, D16).
    IF v_actor = OLD.submitted_by OR v_actor = OLD.created_by THEN
      RAISE EXCEPTION 'finance.self_approval: the creator or submitter cannot decide this version'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.submitted_by := OLD.submitted_by;
    NEW.submitted_at := OLD.submitted_at;
    NEW.decided_by := v_actor;
    NEW.decided_at := pg_catalog.now();
  ELSE
    RAISE EXCEPTION 'finance.fee_version_transition: this status change is not allowed'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$$;

ALTER FUNCTION finance.guard_fee_version_change() OWNER TO app_migrator;

--
-- Name: FUNCTION guard_fee_version_change(); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.guard_fee_version_change() IS 'BEFORE INSERT OR UPDATE OR DELETE trigger: draft -> submitted -> approved/rejected by a second person; immutable content (D8, D16).';

--
-- Name: guard_fee_version_content(); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.guard_fee_version_content() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_status text;
  v_creator uuid;
BEGIN
  IF TG_TABLE_NAME = 'installment_plan_lines' THEN
    SELECT v.status, v.created_by INTO v_status, v_creator
      FROM finance.installment_plans p
      JOIN finance.fee_schedule_versions v
        ON v.tenant_id = p.tenant_id AND v.id = p.fee_schedule_version_id
     WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.plan_id
       FOR SHARE OF v;
  ELSE
    SELECT v.status, v.created_by INTO v_status, v_creator
      FROM finance.fee_schedule_versions v
     WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.fee_schedule_version_id
       FOR SHARE;
  END IF;
  IF v_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'finance.fee_version_sealed: a submitted version never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_creator IS DISTINCT FROM finance.document_actor() THEN
    RAISE EXCEPTION 'finance.document_immutable: only the drafter adds to a draft'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION finance.guard_fee_version_content() OWNER TO app_migrator;

--
-- Name: FUNCTION guard_fee_version_content(); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.guard_fee_version_content() IS 'BEFORE INSERT trigger on fee items and installment plans: only while the version is a draft (D8).';

--
-- Name: guard_invoice_change(); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.guard_invoice_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_actor uuid;
  v_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.document_immutable: an invoice is never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := finance.document_actor();
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' OR NEW.invoice_number IS NOT NULL OR NEW.journal_entry_id IS NOT NULL
       OR NEW.issued_on IS NOT NULL OR NEW.tax_rounding_scope IS NOT NULL THEN
      RAISE EXCEPTION 'finance.invoice_transition: an invoice starts as an empty draft'
        USING ERRCODE = 'check_violation';
    END IF;
    -- A cross-tenant reference only from the HQ book to a franchise's
    -- local tuition (decision log 2026-12-21, the D1/D3 exception of M1-18).
    IF NOT (NEW.fee_tenant_id = NEW.tenant_id OR NEW.tenant_id = app.hq_tenant_id()) THEN
      RAISE EXCEPTION 'finance.fee_owner_invalid: a book uses its own fees, or HQ a franchise''s'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT v.status INTO v_status
      FROM finance.fee_schedule_versions v
     WHERE v.tenant_id = NEW.fee_tenant_id AND v.id = NEW.fee_schedule_version_id;
    IF v_status IS DISTINCT FROM 'approved' THEN
      RAISE EXCEPTION 'finance.fee_version_not_approved: the fee version is not approved'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_by := v_actor;
    NEW.created_at := pg_catalog.now();
    NEW.issued_at := NULL;
    NEW.issued_by := NULL;
    NEW.cancelled_by := NULL;
    NEW.cancelled_at := NULL;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'draft' THEN
    RAISE EXCEPTION 'finance.invoice_issued: an issued or cancelled invoice never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.series_code, NEW.bill_to_kind, NEW.bill_to_person_id,
      NEW.fee_tenant_id, NEW.fee_schedule_version_id, NEW.currency, NEW.installment_plan_id,
      NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.series_code, OLD.bill_to_kind, OLD.bill_to_person_id,
      OLD.fee_tenant_id, OLD.fee_schedule_version_id, OLD.currency, OLD.installment_plan_id,
      OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'finance.document_immutable: a draft keeps its terms; cancel it and draft again'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'issued' THEN
    NEW.issued_by := v_actor;
    NEW.issued_at := pg_catalog.now();
    NEW.cancelled_by := NULL;
    NEW.cancelled_at := NULL;
    PERFORM finance.check_invoice_issue(NEW);
  ELSIF NEW.status = 'cancelled' THEN
    IF (NEW.invoice_number, NEW.issued_on, NEW.journal_entry_id, NEW.tax_rounding_scope,
        NEW.tax_rounding_mode, NEW.due_on)
       IS DISTINCT FROM
       (OLD.invoice_number, OLD.issued_on, OLD.journal_entry_id, OLD.tax_rounding_scope,
        OLD.tax_rounding_mode, OLD.due_on) THEN
      RAISE EXCEPTION 'finance.document_immutable: cancelling changes only the status'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.cancelled_by := v_actor;
    NEW.cancelled_at := pg_catalog.now();
  ELSE
    RAISE EXCEPTION 'finance.invoice_transition: this status change is not allowed'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$$;

ALTER FUNCTION finance.guard_invoice_change() OWNER TO app_migrator;

--
-- Name: FUNCTION guard_invoice_change(); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.guard_invoice_change() IS 'BEFORE INSERT OR UPDATE OR DELETE trigger: draft -> issued (checked) or cancelled; issued invoices never change (D6).';

--
-- Name: guard_invoice_content(); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.guard_invoice_content() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_invoice record;
  v_item record;
  v_award record;
  v_gross numeric;
  v_discount bigint;
BEGIN
  SELECT i.status, i.bill_to_person_id INTO v_invoice
    FROM finance.invoices i
   WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.invoice_id
     FOR SHARE;
  IF v_invoice.status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'finance.invoice_issued: an issued or cancelled invoice never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_TABLE_NAME <> 'invoice_lines' THEN
    RETURN NEW;
  END IF;
  -- The price snapshot (CMS-FIN-01): the line copies its fee item exactly.
  SELECT f.kind, f.description, f.amount_minor, f.tax_code_id INTO v_item
    FROM finance.fee_items f
   WHERE f.tenant_id = NEW.fee_tenant_id AND f.id = NEW.fee_item_id
     AND f.fee_schedule_version_id = NEW.fee_schedule_version_id;
  IF NOT FOUND
     OR (NEW.fee_kind, NEW.description, NEW.unit_amount_minor, NEW.tax_code_id)
        IS DISTINCT FROM (v_item.kind, v_item.description, v_item.amount_minor, v_item.tax_code_id) THEN
    RAISE EXCEPTION 'finance.line_price_mismatch: a line copies its fee item''s kind, text, price and tax code'
      USING ERRCODE = 'check_violation';
  END IF;
  v_gross := NEW.quantity::numeric * NEW.unit_amount_minor::numeric;
  IF NEW.student_award_id IS NULL THEN
    v_discount := 0;
  ELSE
    SELECT a.status, a.student_person_id, a.fee_tenant_id, a.fee_schedule_version_id,
           a.applies_to_kind, a.amount_minor, a.percent_bp
      INTO v_award
      FROM finance.student_awards a
     WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.student_award_id;
    IF v_award.status IS DISTINCT FROM 'approved'
       OR v_award.student_person_id IS DISTINCT FROM v_invoice.bill_to_person_id
       OR (v_award.fee_tenant_id, v_award.fee_schedule_version_id)
          IS DISTINCT FROM (NEW.fee_tenant_id, NEW.fee_schedule_version_id)
       OR v_award.applies_to_kind IS DISTINCT FROM NEW.fee_kind THEN
      RAISE EXCEPTION 'finance.award_not_applicable: the award is not approved for this student, version and fee'
        USING ERRCODE = 'check_violation';
    END IF;
    -- An amount never exceeds the gross; a percentage rounds half up.
    IF v_award.amount_minor IS NOT NULL THEN
      v_discount := least(v_award.amount_minor::numeric, v_gross)::bigint;
    ELSE
      v_discount := finance.divide_rounded(v_gross * v_award.percent_bp, 10000, 'half_up');
    END IF;
  END IF;
  IF NEW.discount_minor <> v_discount THEN
    RAISE EXCEPTION 'finance.line_discount_mismatch: the discount is not the award''s'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION finance.guard_invoice_content() OWNER TO app_migrator;

--
-- Name: FUNCTION guard_invoice_content(); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.guard_invoice_content() IS 'BEFORE INSERT trigger on invoice rows: only while the invoice is a draft; lines copy their fee item and award (CMS-FIN-01).';

--
-- Name: guard_ledger_account_change(); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.guard_ledger_account_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.ledger_immutable: a ledger account is never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.code, NEW.name, NEW.type, NEW.currency, NEW.holder_type,
      NEW.holder_id, NEW.normal_side, NEW.enforce_balance, NEW.created_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.code, OLD.name, OLD.type, OLD.currency, OLD.holder_type,
      OLD.holder_id, OLD.normal_side, OLD.enforce_balance, OLD.created_at)
     OR (NEW.status IS DISTINCT FROM OLD.status
         AND NOT (OLD.status = 'active' AND NEW.status = 'closed')) THEN
    RAISE EXCEPTION 'finance.ledger_immutable: only an active account may be closed'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION finance.guard_ledger_account_change() OWNER TO app_migrator;

--
-- Name: FUNCTION guard_ledger_account_change(); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.guard_ledger_account_change() IS 'BEFORE UPDATE OR DELETE trigger: accounts are never deleted; only active -> closed (D6).';

--
-- Name: guard_student_award_change(); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.guard_student_award_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_actor uuid;
  v_version record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.document_immutable: an award is never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := finance.document_actor();
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'requested' THEN
      RAISE EXCEPTION 'finance.award_transition: an award starts as requested'
        USING ERRCODE = 'check_violation';
    END IF;
    -- The same owner rule as invoices: a book's own fees, or (the HQ book)
    -- a franchise's local tuition (DM-2, Q-8).
    IF NOT (NEW.fee_tenant_id = NEW.tenant_id OR NEW.tenant_id = app.hq_tenant_id()) THEN
      RAISE EXCEPTION 'finance.fee_owner_invalid: a book uses its own fees, or HQ a franchise''s'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.student_person_id = v_actor THEN
      RAISE EXCEPTION 'finance.self_approval: nobody requests an award for themselves'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT v.status, v.currency INTO v_version
      FROM finance.fee_schedule_versions v
     WHERE v.tenant_id = NEW.fee_tenant_id AND v.id = NEW.fee_schedule_version_id;
    IF v_version.status IS DISTINCT FROM 'approved' THEN
      RAISE EXCEPTION 'finance.fee_version_not_approved: the fee version is not approved'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.currency IS NOT NULL AND NEW.currency <> v_version.currency THEN
      RAISE EXCEPTION 'finance.currency_mismatch: the award is not in the fee version''s currency'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.requested_by := v_actor;
    NEW.requested_at := pg_catalog.now();
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    NEW.decision_reason_code := NULL;
    RETURN NEW;
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.student_person_id, NEW.fee_tenant_id,
      NEW.fee_schedule_version_id, NEW.kind, NEW.applies_to_kind, NEW.amount_minor, NEW.currency,
      NEW.percent_bp, NEW.reason_code, NEW.requested_by, NEW.requested_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.student_person_id, OLD.fee_tenant_id,
      OLD.fee_schedule_version_id, OLD.kind, OLD.applies_to_kind, OLD.amount_minor, OLD.currency,
      OLD.percent_bp, OLD.reason_code, OLD.requested_by, OLD.requested_at) THEN
    RAISE EXCEPTION 'finance.document_immutable: an award keeps its terms'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (OLD.status = 'requested' AND NEW.status IN ('approved', 'rejected')) THEN
    RAISE EXCEPTION 'finance.award_transition: this status change is not allowed'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Approver differs from requester (CMS-FIN-01, D16) and from the student
  -- who benefits (staff may also be students).
  IF v_actor = OLD.requested_by OR v_actor = OLD.student_person_id THEN
    RAISE EXCEPTION 'finance.self_approval: the requester or the student cannot decide this award'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.status = 'approved') <> (NEW.decision_reason_code IS NULL) THEN
    RAISE EXCEPTION 'finance.award_transition: a rejection has a reason code, an approval none'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.decided_by := v_actor;
  NEW.decided_at := pg_catalog.now();
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$$;

ALTER FUNCTION finance.guard_student_award_change() OWNER TO app_migrator;

--
-- Name: FUNCTION guard_student_award_change(); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.guard_student_award_change() IS 'BEFORE INSERT OR UPDATE OR DELETE trigger: requested -> approved/rejected by a second person (CMS-FIN-01, D16).';

--
-- Name: invoice_line_taxes; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.invoice_line_taxes (
    tenant_id uuid NOT NULL,
    invoice_id uuid NOT NULL,
    line_no integer NOT NULL,
    tax_rate_version_id uuid NOT NULL,
    rate_bp integer NOT NULL,
    rounding_scope text NOT NULL,
    rounding_mode text NOT NULL,
    base_minor bigint NOT NULL,
    tax_minor bigint NOT NULL,
    CONSTRAINT invoice_line_taxes_base_range CHECK ((base_minor >= 0)),
    CONSTRAINT invoice_line_taxes_mode_known CHECK ((rounding_mode = ANY (ARRAY['half_up'::text, 'half_even'::text]))),
    CONSTRAINT invoice_line_taxes_rate_range CHECK (((rate_bp >= 0) AND (rate_bp <= 10000))),
    CONSTRAINT invoice_line_taxes_scope_known CHECK ((rounding_scope = ANY (ARRAY['line'::text, 'invoice'::text]))),
    CONSTRAINT invoice_line_taxes_tax_range CHECK ((tax_minor >= 0))
);

ALTER TABLE ONLY finance.invoice_line_taxes FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.invoice_line_taxes OWNER TO app_migrator;

--
-- Name: TABLE invoice_line_taxes; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.invoice_line_taxes IS 'Tax per invoice line and tax rate version, with the rate and rounding rule used (FINF-03).';

--
-- Name: COLUMN invoice_line_taxes.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_line_taxes.tenant_id IS 'class=internal';

--
-- Name: COLUMN invoice_line_taxes.invoice_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_line_taxes.invoice_id IS 'class=internal';

--
-- Name: COLUMN invoice_line_taxes.line_no; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_line_taxes.line_no IS 'class=internal';

--
-- Name: COLUMN invoice_line_taxes.tax_rate_version_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_line_taxes.tax_rate_version_id IS 'class=internal';

--
-- Name: COLUMN invoice_line_taxes.rate_bp; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_line_taxes.rate_bp IS 'class=internal';

--
-- Name: COLUMN invoice_line_taxes.rounding_scope; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_line_taxes.rounding_scope IS 'class=internal';

--
-- Name: COLUMN invoice_line_taxes.rounding_mode; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_line_taxes.rounding_mode IS 'class=internal';

--
-- Name: COLUMN invoice_line_taxes.base_minor; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_line_taxes.base_minor IS 'class=confidential';

--
-- Name: COLUMN invoice_line_taxes.tax_minor; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_line_taxes.tax_minor IS 'class=confidential';

--
-- Name: invoice_lines; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.invoice_lines (
    tenant_id uuid NOT NULL,
    invoice_id uuid NOT NULL,
    line_no integer NOT NULL,
    fee_tenant_id uuid NOT NULL,
    fee_schedule_version_id uuid NOT NULL,
    fee_item_id uuid NOT NULL,
    fee_kind text NOT NULL,
    description text NOT NULL,
    quantity integer NOT NULL,
    unit_amount_minor bigint NOT NULL,
    discount_minor bigint DEFAULT 0 NOT NULL,
    student_award_id uuid,
    amount_minor bigint NOT NULL,
    tax_code_id uuid,
    CONSTRAINT invoice_lines_amount_rule CHECK (((amount_minor >= 0) AND (amount_minor < '1000000000000000'::bigint) AND ((amount_minor)::numeric = (((quantity)::numeric * (unit_amount_minor)::numeric) - (discount_minor)::numeric)))),
    CONSTRAINT invoice_lines_discount_needs_award CHECK (((discount_minor = 0) OR (student_award_id IS NOT NULL))),
    CONSTRAINT invoice_lines_discount_range CHECK ((discount_minor >= 0)),
    CONSTRAINT invoice_lines_no_range CHECK (((line_no >= 1) AND (line_no <= 100))),
    CONSTRAINT invoice_lines_quantity_range CHECK (((quantity >= 1) AND (quantity <= 1000))),
    CONSTRAINT invoice_lines_unit_range CHECK (((unit_amount_minor > 0) AND (unit_amount_minor < '1000000000000000'::bigint)))
);

ALTER TABLE ONLY finance.invoice_lines FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.invoice_lines OWNER TO app_migrator;

--
-- Name: TABLE invoice_lines; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.invoice_lines IS 'Invoice lines: the price snapshot of a fee item less an approved award (CMS-FIN-01, 03 §3.2).';

--
-- Name: COLUMN invoice_lines.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_lines.tenant_id IS 'class=internal';

--
-- Name: COLUMN invoice_lines.invoice_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_lines.invoice_id IS 'class=internal';

--
-- Name: COLUMN invoice_lines.line_no; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_lines.line_no IS 'class=internal';

--
-- Name: COLUMN invoice_lines.fee_tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_lines.fee_tenant_id IS 'class=internal';

--
-- Name: COLUMN invoice_lines.fee_schedule_version_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_lines.fee_schedule_version_id IS 'class=internal';

--
-- Name: COLUMN invoice_lines.fee_item_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_lines.fee_item_id IS 'class=internal';

--
-- Name: COLUMN invoice_lines.fee_kind; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_lines.fee_kind IS 'class=internal';

--
-- Name: COLUMN invoice_lines.description; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_lines.description IS 'class=internal';

--
-- Name: COLUMN invoice_lines.quantity; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_lines.quantity IS 'class=confidential';

--
-- Name: COLUMN invoice_lines.unit_amount_minor; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_lines.unit_amount_minor IS 'class=confidential';

--
-- Name: COLUMN invoice_lines.discount_minor; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_lines.discount_minor IS 'class=confidential';

--
-- Name: COLUMN invoice_lines.student_award_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_lines.student_award_id IS 'class=internal';

--
-- Name: COLUMN invoice_lines.amount_minor; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_lines.amount_minor IS 'class=confidential';

--
-- Name: COLUMN invoice_lines.tax_code_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_lines.tax_code_id IS 'class=internal';

--
-- Name: invoice_total_minor(uuid, uuid); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.invoice_total_minor(p_tenant_id uuid, p_invoice_id uuid) RETURNS bigint
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN ((SELECT COALESCE(sum(l.amount_minor), (0)::numeric) AS "coalesce" FROM finance.invoice_lines l WHERE ((l.tenant_id = invoice_total_minor.p_tenant_id) AND (l.invoice_id = invoice_total_minor.p_invoice_id))) + (SELECT COALESCE(sum(t.tax_minor), (0)::numeric) AS "coalesce" FROM finance.invoice_line_taxes t WHERE ((t.tenant_id = invoice_total_minor.p_tenant_id) AND (t.invoice_id = invoice_total_minor.p_invoice_id))));

ALTER FUNCTION finance.invoice_total_minor(p_tenant_id uuid, p_invoice_id uuid) OWNER TO app_migrator;

--
-- Name: FUNCTION invoice_total_minor(p_tenant_id uuid, p_invoice_id uuid); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.invoice_total_minor(p_tenant_id uuid, p_invoice_id uuid) IS 'An invoice''s total: net lines plus taxes, in minor units (D5; no stored total, 03 §2.11).';

--
-- Name: ledger_actor(); Type: FUNCTION; Schema: finance; Owner: fn_finance_ledger
--

CREATE FUNCTION finance.ledger_actor(OUT actor_type text, OUT actor_id uuid) RETURNS record
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  actor_id := app.person_id();
  IF actor_id IS NOT NULL THEN
    actor_type := 'person';
    RETURN;
  END IF;
  actor_id := app.service_principal_id();
  IF actor_id IS NOT NULL THEN
    actor_type := 'service';
    RETURN;
  END IF;
  IF SESSION_USER = 'app_worker'::name THEN
    actor_type := 'system';
    RETURN;
  END IF;
  RAISE EXCEPTION 'finance.actor_required: a ledger write needs an acting person or service'
    USING ERRCODE = 'insufficient_privilege';
END
$$;

ALTER FUNCTION finance.ledger_actor(OUT actor_type text, OUT actor_id uuid) OWNER TO fn_finance_ledger;

--
-- Name: FUNCTION ledger_actor(OUT actor_type text, OUT actor_id uuid); Type: COMMENT; Schema: finance; Owner: fn_finance_ledger
--

COMMENT ON FUNCTION finance.ledger_actor(OUT actor_type text, OUT actor_id uuid) IS 'The actor of a ledger write from the transaction context (D3 rule 4); helper of the ledger functions.';

--
-- Name: lines_same_tx(); Type: FUNCTION; Schema: finance; Owner: fn_finance_ledger
--

CREATE FUNCTION finance.lines_same_tx() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_xid xid8;
BEGIN
  SELECT e.created_xid INTO v_xid
    FROM finance.journal_entries e
   WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.entry_id;
  IF v_xid IS DISTINCT FROM pg_catalog.pg_current_xact_id() THEN
    RAISE EXCEPTION 'finance.entry_sealed: lines are added only in the transaction that created the entry'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION finance.lines_same_tx() OWNER TO fn_finance_ledger;

--
-- Name: FUNCTION lines_same_tx(); Type: COMMENT; Schema: finance; Owner: fn_finance_ledger
--

COMMENT ON FUNCTION finance.lines_same_tx() IS 'BEFORE INSERT trigger on journal lines: only the creating transaction adds lines (D6).';

--
-- Name: lock_book_periods(uuid); Type: FUNCTION; Schema: finance; Owner: fn_finance_ledger
--

CREATE FUNCTION finance.lock_book_periods(p_tenant_id uuid) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN pg_advisory_xact_lock(73868516, hashtext((p_tenant_id)::text));

ALTER FUNCTION finance.lock_book_periods(p_tenant_id uuid) OWNER TO fn_finance_ledger;

--
-- Name: FUNCTION lock_book_periods(p_tenant_id uuid); Type: COMMENT; Schema: finance; Owner: fn_finance_ledger
--

COMMENT ON FUNCTION finance.lock_book_periods(p_tenant_id uuid) IS 'Takes the per-book period lock (advisory key 16, task 17 review B1); helper of the period functions.';

--
-- Name: document_series; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.document_series (
    tenant_id uuid NOT NULL,
    series_code text NOT NULL,
    period_year integer NOT NULL,
    next_value bigint NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT document_series_code_format CHECK ((series_code ~ '^[a-z][a-z0-9_]{0,31}$'::text)),
    CONSTRAINT document_series_next_value_range CHECK ((next_value >= 2)),
    CONSTRAINT document_series_year_range CHECK (((period_year >= 2000) AND (period_year <= 2199)))
);

ALTER TABLE ONLY finance.document_series FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.document_series OWNER TO app_migrator;

--
-- Name: TABLE document_series; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.document_series IS 'Gap-free document number series per book, series and year (D13); a value only moves up by one.';

--
-- Name: COLUMN document_series.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.document_series.tenant_id IS 'class=internal';

--
-- Name: COLUMN document_series.series_code; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.document_series.series_code IS 'class=internal';

--
-- Name: COLUMN document_series.period_year; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.document_series.period_year IS 'class=internal';

--
-- Name: COLUMN document_series.next_value; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.document_series.next_value IS 'class=internal';

--
-- Name: COLUMN document_series.created_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.document_series.created_at IS 'class=internal';

--
-- Name: COLUMN document_series.updated_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.document_series.updated_at IS 'class=internal';

--
-- Name: number_is_allocated(uuid, text, text, text, date); Type: FUNCTION; Schema: finance; Owner: app_migrator
--

CREATE FUNCTION finance.number_is_allocated(p_tenant_id uuid, p_series_code text, p_prefix text, p_number text, p_issued_on date) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN ((p_number IS NOT NULL) AND (split_part(p_number, '-'::text, 1) = p_prefix) AND (split_part(p_number, '-'::text, 2) = to_char((p_issued_on)::timestamp with time zone, 'YYYY'::text)) AND (EXISTS (SELECT 1 FROM finance.document_series d WHERE ((d.tenant_id = number_is_allocated.p_tenant_id) AND (d.series_code = number_is_allocated.p_series_code) AND (d.period_year = (date_part('year'::text, number_is_allocated.p_issued_on))::integer) AND ((d.next_value - 1) = (split_part(number_is_allocated.p_number, '-'::text, 3))::bigint)))));

ALTER FUNCTION finance.number_is_allocated(p_tenant_id uuid, p_series_code text, p_prefix text, p_number text, p_issued_on date) OWNER TO app_migrator;

--
-- Name: FUNCTION number_is_allocated(p_tenant_id uuid, p_series_code text, p_prefix text, p_number text, p_issued_on date); Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON FUNCTION finance.number_is_allocated(p_tenant_id uuid, p_series_code text, p_prefix text, p_number text, p_issued_on date) IS 'True when a document number is the value just allocated from its gap-free series for its year (D13).';

--
-- Name: open_accounting_period(uuid, date, date, uuid); Type: FUNCTION; Schema: finance; Owner: fn_finance_ledger
--

CREATE FUNCTION finance.open_accounting_period(p_tenant_id uuid, p_period_start date, p_period_end date, p_correlation_id uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_id uuid;
  v_actor record;
  v_latest_end date;
BEGIN
  PERFORM finance.require_book_in_scope(p_tenant_id);
  SELECT * INTO v_actor FROM finance.ledger_actor();
  PERFORM finance.lock_book_periods(p_tenant_id);
  -- Periods follow each other without gaps: a new period starts the day
  -- after the book's latest one, so no period can open before or between
  -- closed ones and take backdated postings (task 17 review B1).
  SELECT max(p.period_end) INTO v_latest_end
    FROM finance.accounting_periods p
   WHERE p.tenant_id = p_tenant_id;
  IF v_latest_end IS NOT NULL AND p_period_start IS DISTINCT FROM v_latest_end + 1 THEN
    RAISE EXCEPTION 'finance.period_not_next: a new period starts the day after the latest one'
      USING ERRCODE = 'check_violation';
  END IF;
  BEGIN
    INSERT INTO finance.accounting_periods (tenant_id, period_start, period_end)
    VALUES (p_tenant_id, p_period_start, p_period_end)
    RETURNING id INTO v_id;
  EXCEPTION WHEN exclusion_violation THEN
    RAISE EXCEPTION 'finance.period_overlap: the book already has a period on these dates'
      USING ERRCODE = 'exclusion_violation';
  END;
  INSERT INTO finance.status_history (tenant_id, entity_type, entity_id, from_status, to_status,
                                      effective_at, actor_type, actor_id, correlation_id)
  VALUES (p_tenant_id, 'finance.accounting_period', v_id, NULL, 'open', pg_catalog.now(),
          v_actor.actor_type, v_actor.actor_id, p_correlation_id);
  PERFORM finance.write_ledger_audit(p_tenant_id, 'finance.accounting_period.opened', NULL,
                                     'finance.accounting_period', v_id, p_correlation_id);
  RETURN v_id;
END
$$;

ALTER FUNCTION finance.open_accounting_period(p_tenant_id uuid, p_period_start date, p_period_end date, p_correlation_id uuid) OWNER TO fn_finance_ledger;

--
-- Name: FUNCTION open_accounting_period(p_tenant_id uuid, p_period_start date, p_period_end date, p_correlation_id uuid); Type: COMMENT; Schema: finance; Owner: fn_finance_ledger
--

COMMENT ON FUNCTION finance.open_accounting_period(p_tenant_id uuid, p_period_start date, p_period_end date, p_correlation_id uuid) IS 'Opens the next accounting period of the book, right after the latest one (D6, task 17 review B1).';

--
-- Name: open_ledger_account(uuid, text, text, text, text, text, text, uuid, boolean, uuid); Type: FUNCTION; Schema: finance; Owner: fn_finance_ledger
--

CREATE FUNCTION finance.open_ledger_account(p_tenant_id uuid, p_code text, p_name text, p_type text, p_currency text, p_normal_side text, p_holder_type text, p_holder_id uuid, p_enforce_balance boolean, p_correlation_id uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_id uuid;
BEGIN
  PERFORM finance.require_book_in_scope(p_tenant_id);
  PERFORM finance.ledger_actor();
  IF NOT EXISTS (SELECT 1 FROM ref.currencies c WHERE c.code = p_currency) THEN
    RAISE EXCEPTION 'finance.currency_unknown: the currency is not in ref.currencies'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  BEGIN
    INSERT INTO finance.ledger_accounts (tenant_id, code, name, type, currency, holder_type,
                                         holder_id, normal_side, enforce_balance)
    VALUES (p_tenant_id, p_code, p_name, p_type, p_currency, coalesce(p_holder_type, 'none'),
            p_holder_id, p_normal_side, coalesce(p_enforce_balance, false))
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'finance.account_exists: the book already has this code in this currency'
      USING ERRCODE = 'unique_violation';
  END;
  IF coalesce(p_enforce_balance, false) THEN
    INSERT INTO finance.account_balances (tenant_id, account_id, currency)
    VALUES (p_tenant_id, v_id, p_currency);
  END IF;
  PERFORM finance.write_ledger_audit(p_tenant_id, 'finance.ledger_account.opened', NULL,
                                     'finance.ledger_account', v_id, p_correlation_id);
  RETURN v_id;
END
$$;

ALTER FUNCTION finance.open_ledger_account(p_tenant_id uuid, p_code text, p_name text, p_type text, p_currency text, p_normal_side text, p_holder_type text, p_holder_id uuid, p_enforce_balance boolean, p_correlation_id uuid) OWNER TO fn_finance_ledger;

--
-- Name: FUNCTION open_ledger_account(p_tenant_id uuid, p_code text, p_name text, p_type text, p_currency text, p_normal_side text, p_holder_type text, p_holder_id uuid, p_enforce_balance boolean, p_correlation_id uuid); Type: COMMENT; Schema: finance; Owner: fn_finance_ledger
--

COMMENT ON FUNCTION finance.open_ledger_account(p_tenant_id uuid, p_code text, p_name text, p_type text, p_currency text, p_normal_side text, p_holder_type text, p_holder_id uuid, p_enforce_balance boolean, p_correlation_id uuid) IS 'Opens a ledger account in one fixed currency; enforce_balance accounts get a balance row (D6).';

--
-- Name: post_journal_entry(uuid, text, date, text, text, text, text, uuid, uuid[], text[], bigint[], text[], uuid); Type: FUNCTION; Schema: finance; Owner: fn_finance_ledger
--

CREATE FUNCTION finance.post_journal_entry(p_tenant_id uuid, p_idempotency_key text, p_effective_on date, p_kind text, p_description text, p_source_module text, p_source_type text, p_source_id uuid, p_line_accounts uuid[], p_line_currencies text[], p_line_amounts bigint[], p_line_memo_codes text[], p_correlation_id uuid) RETURNS TABLE(entry_id uuid, replayed boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF p_kind IS NULL OR p_kind = 'reversal' THEN
    RAISE EXCEPTION 'finance.kind_invalid: reversals go through finance.reverse_journal_entry()'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY SELECT w.entry_id, w.replayed
    FROM finance.write_journal_entry(p_tenant_id, p_idempotency_key, p_effective_on, p_kind,
                                     p_description, NULL, p_source_module, p_source_type,
                                     p_source_id, NULL, p_line_accounts, p_line_currencies,
                                     p_line_amounts, p_line_memo_codes, p_correlation_id) w;
END
$$;

ALTER FUNCTION finance.post_journal_entry(p_tenant_id uuid, p_idempotency_key text, p_effective_on date, p_kind text, p_description text, p_source_module text, p_source_type text, p_source_id uuid, p_line_accounts uuid[], p_line_currencies text[], p_line_amounts bigint[], p_line_memo_codes text[], p_correlation_id uuid) OWNER TO fn_finance_ledger;

--
-- Name: FUNCTION post_journal_entry(p_tenant_id uuid, p_idempotency_key text, p_effective_on date, p_kind text, p_description text, p_source_module text, p_source_type text, p_source_id uuid, p_line_accounts uuid[], p_line_currencies text[], p_line_amounts bigint[], p_line_memo_codes text[], p_correlation_id uuid); Type: COMMENT; Schema: finance; Owner: fn_finance_ledger
--

COMMENT ON FUNCTION finance.post_journal_entry(p_tenant_id uuid, p_idempotency_key text, p_effective_on date, p_kind text, p_description text, p_source_module text, p_source_type text, p_source_id uuid, p_line_accounts uuid[], p_line_currencies text[], p_line_amounts bigint[], p_line_memo_codes text[], p_correlation_id uuid) IS 'Posts one journal entry, balanced per currency, idempotent on (tenant, key) (D6, FINF-04).';

--
-- Name: purge_expired_idempotency_keys(integer); Type: FUNCTION; Schema: finance; Owner: fn_finance_retention
--

CREATE FUNCTION finance.purge_expired_idempotency_keys(p_limit integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  purged integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'idempotency.purge_limit: the batch size is 1 to 10000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM finance.idempotency_keys k
   WHERE (k.tenant_id, k.principal_id, k.key) IN (
           SELECT e.tenant_id, e.principal_id, e.key
             FROM finance.idempotency_keys e
            WHERE e.expires_at < pg_catalog.now()
            ORDER BY e.expires_at
            LIMIT p_limit);
  GET DIAGNOSTICS purged = ROW_COUNT;
  RETURN purged;
END
$$;

ALTER FUNCTION finance.purge_expired_idempotency_keys(p_limit integer) OWNER TO fn_finance_retention;

--
-- Name: FUNCTION purge_expired_idempotency_keys(p_limit integer); Type: COMMENT; Schema: finance; Owner: fn_finance_retention
--

COMMENT ON FUNCTION finance.purge_expired_idempotency_keys(p_limit integer) IS 'Retention purge of finance.idempotency_keys (OBX-6): deletes up to p_limit expired rows.';

--
-- Name: record_document_status(); Type: FUNCTION; Schema: finance; Owner: fn_finance_ledger
--

CREATE FUNCTION finance.record_document_status() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NULL;
  END IF;
  INSERT INTO finance.status_history (tenant_id, entity_type, entity_id, from_status, to_status,
                                      effective_at, reason_code, actor_type, actor_id)
  VALUES (NEW.tenant_id, TG_ARGV[0], NEW.id,
          CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status, pg_catalog.now(),
          pg_catalog.to_jsonb(NEW) ->> 'decision_reason_code', 'person', app.person_id());
  RETURN NULL;
END
$$;

ALTER FUNCTION finance.record_document_status() OWNER TO fn_finance_ledger;

--
-- Name: FUNCTION record_document_status(); Type: COMMENT; Schema: finance; Owner: fn_finance_ledger
--

COMMENT ON FUNCTION finance.record_document_status() IS 'AFTER INSERT OR UPDATE trigger: one finance.status_history row per document status change (D8).';

--
-- Name: require_book_in_scope(uuid); Type: FUNCTION; Schema: finance; Owner: fn_finance_ledger
--

CREATE FUNCTION finance.require_book_in_scope(p_tenant_id uuid) RETURNS void
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids())) THEN
    RAISE EXCEPTION 'finance.tenant_out_of_scope: the book is not in the caller''s scope'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;

ALTER FUNCTION finance.require_book_in_scope(p_tenant_id uuid) OWNER TO fn_finance_ledger;

--
-- Name: FUNCTION require_book_in_scope(p_tenant_id uuid); Type: COMMENT; Schema: finance; Owner: fn_finance_ledger
--

COMMENT ON FUNCTION finance.require_book_in_scope(p_tenant_id uuid) IS 'Refuses a book outside the caller''s tenant scope (D3 rule 4); helper of the ledger functions.';

--
-- Name: reverse_journal_entry(uuid, uuid, text, date, text, uuid); Type: FUNCTION; Schema: finance; Owner: fn_finance_ledger
--

CREATE FUNCTION finance.reverse_journal_entry(p_tenant_id uuid, p_entry_id uuid, p_idempotency_key text, p_effective_on date, p_reason_code text, p_correlation_id uuid) RETURNS TABLE(entry_id uuid, replayed boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
BEGIN
  IF p_entry_id IS NULL THEN
    RAISE EXCEPTION 'finance.entry_not_found: no such entry in this book'
      USING ERRCODE = 'no_data_found';
  END IF;
  IF p_reason_code IS NULL OR p_reason_code !~ '^[a-z0-9][a-z0-9_.:-]{0,63}$' THEN
    RAISE EXCEPTION 'finance.reason_invalid: a reversal needs a reason code'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY SELECT w.entry_id, w.replayed
    FROM finance.write_journal_entry(p_tenant_id, p_idempotency_key, p_effective_on, 'reversal',
                                     NULL, p_reason_code, NULL, NULL, NULL, p_entry_id,
                                     NULL, NULL, NULL, NULL, p_correlation_id) w;
END
$_$;

ALTER FUNCTION finance.reverse_journal_entry(p_tenant_id uuid, p_entry_id uuid, p_idempotency_key text, p_effective_on date, p_reason_code text, p_correlation_id uuid) OWNER TO fn_finance_ledger;

--
-- Name: FUNCTION reverse_journal_entry(p_tenant_id uuid, p_entry_id uuid, p_idempotency_key text, p_effective_on date, p_reason_code text, p_correlation_id uuid); Type: COMMENT; Schema: finance; Owner: fn_finance_ledger
--

COMMENT ON FUNCTION finance.reverse_journal_entry(p_tenant_id uuid, p_entry_id uuid, p_idempotency_key text, p_effective_on date, p_reason_code text, p_correlation_id uuid) IS 'Reverses one journal entry with a new entry of negated lines; never an edit (D6, D8).';

--
-- Name: set_accounting_period_status(uuid, uuid, text, text, uuid); Type: FUNCTION; Schema: finance; Owner: fn_finance_ledger
--

CREATE FUNCTION finance.set_accounting_period_status(p_tenant_id uuid, p_period_id uuid, p_status text, p_reason_code text, p_correlation_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  v_period record;
  v_actor record;
BEGIN
  PERFORM finance.require_book_in_scope(p_tenant_id);
  SELECT * INTO v_actor FROM finance.ledger_actor();
  IF p_reason_code IS NULL OR p_reason_code !~ '^[a-z0-9][a-z0-9_.:-]{0,63}$' THEN
    RAISE EXCEPTION 'finance.reason_invalid: a status change needs a reason code'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM finance.lock_book_periods(p_tenant_id);
  SELECT p.status, p.period_start, p.period_end INTO v_period
    FROM finance.accounting_periods p
   WHERE p.tenant_id = p_tenant_id AND p.id = p_period_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finance.period_not_found: no such period in this book'
      USING ERRCODE = 'no_data_found';
  END IF;
  IF p_status IS NULL OR NOT (
       (v_period.status = 'open' AND p_status = 'closing')
    OR (v_period.status = 'closing' AND p_status IN ('open', 'closed'))) THEN
    RAISE EXCEPTION 'finance.period_transition: this status change is not allowed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_status = 'closed' THEN
    IF EXISTS (SELECT 1 FROM finance.accounting_periods p
                WHERE p.tenant_id = p_tenant_id AND p.period_end < v_period.period_start
                  AND p.status <> 'closed') THEN
      RAISE EXCEPTION 'finance.earlier_period_open: close the earlier periods first'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Closing balances (+ debit, - credit) of every account with lines up to
    -- the last day; earlier periods are closed, so no line can join them later.
    INSERT INTO finance.account_balance_snapshots (tenant_id, account_id, period_id, currency,
                                                   closing_minor)
    SELECT l.tenant_id, l.account_id, p_period_id, l.currency, sum(l.amount_minor)::bigint
      FROM finance.journal_lines l
      JOIN finance.journal_entries e ON e.tenant_id = l.tenant_id AND e.id = l.entry_id
     WHERE l.tenant_id = p_tenant_id AND e.effective_on <= v_period.period_end
     GROUP BY l.tenant_id, l.account_id, l.currency;
  END IF;
  UPDATE finance.accounting_periods p
     SET status = p_status,
         closed_by = CASE WHEN p_status = 'closed' THEN v_actor.actor_id END,
         closed_at = CASE WHEN p_status = 'closed' THEN pg_catalog.now() END,
         row_version = p.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE p.tenant_id = p_tenant_id AND p.id = p_period_id;
  INSERT INTO finance.status_history (tenant_id, entity_type, entity_id, from_status, to_status,
                                      effective_at, reason_code, actor_type, actor_id,
                                      correlation_id)
  VALUES (p_tenant_id, 'finance.accounting_period', p_period_id, v_period.status, p_status,
          pg_catalog.now(), p_reason_code, v_actor.actor_type, v_actor.actor_id, p_correlation_id);
  PERFORM finance.write_ledger_audit(p_tenant_id, 'finance.accounting_period.status_changed',
                                     p_reason_code, 'finance.accounting_period', p_period_id,
                                     p_correlation_id);
END
$_$;

ALTER FUNCTION finance.set_accounting_period_status(p_tenant_id uuid, p_period_id uuid, p_status text, p_reason_code text, p_correlation_id uuid) OWNER TO fn_finance_ledger;

--
-- Name: FUNCTION set_accounting_period_status(p_tenant_id uuid, p_period_id uuid, p_status text, p_reason_code text, p_correlation_id uuid); Type: COMMENT; Schema: finance; Owner: fn_finance_ledger
--

COMMENT ON FUNCTION finance.set_accounting_period_status(p_tenant_id uuid, p_period_id uuid, p_status text, p_reason_code text, p_correlation_id uuid) IS 'Moves an accounting period open -> closing -> closed; closing writes closing balances (D6).';

--
-- Name: write_journal_entry(uuid, text, date, text, text, text, text, text, uuid, uuid, uuid[], text[], bigint[], text[], uuid); Type: FUNCTION; Schema: finance; Owner: fn_finance_ledger
--

CREATE FUNCTION finance.write_journal_entry(p_tenant_id uuid, p_idempotency_key text, p_effective_on date, p_kind text, p_description text, p_reason_code text, p_source_module text, p_source_type text, p_source_id uuid, p_reverses_entry_id uuid, p_line_accounts uuid[], p_line_currencies text[], p_line_amounts bigint[], p_line_memo_codes text[], p_correlation_id uuid) RETURNS TABLE(entry_id uuid, replayed boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  v_actor record;
  v_constraint text;
  v_hash bytea;
  v_found record;
  v_original record;
  v_accounts uuid[] := p_line_accounts;
  v_currencies text[] := p_line_currencies;
  v_amounts bigint[] := p_line_amounts;
  v_memos text[] := p_line_memo_codes;
  v_count integer;
  v_period uuid;
  v_id uuid;
  v_balance record;
  v_delta bigint;
  v_version bigint;
  v_versions jsonb := '{}'::jsonb;
BEGIN
  PERFORM finance.require_book_in_scope(p_tenant_id);
  SELECT * INTO v_actor FROM finance.ledger_actor();
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '^[A-Za-z0-9_.:-]{8,128}$' THEN
    RAISE EXCEPTION 'finance.key_invalid: the idempotency key is 8 to 128 safe characters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- The request hash covers everything the caller chose (FINF-04). Its
  -- input is deterministic: jsonb normalises key order and spacing, and the
  -- lines are an ordered array; amounts go in as text, never as numbers.
  v_hash := pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_object(
    'effective_on', p_effective_on,
    'kind', p_kind,
    'description', p_description,
    'reason_code', p_reason_code,
    'source_module', p_source_module,
    'source_type', p_source_type,
    'source_id', p_source_id,
    'reverses_entry_id', p_reverses_entry_id,
    'lines', (SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(
                                x.account_id, x.currency, x.amount::text, x.memo) ORDER BY x.ord),
                              '[]'::jsonb)
                FROM unnest(p_line_accounts, p_line_currencies, p_line_amounts, p_line_memo_codes)
                     WITH ORDINALITY AS x(account_id, currency, amount, memo, ord))
  )::text, 'UTF8'));

  -- A retry with the same key returns the same entry; another request with
  -- that key is refused, never silently accepted (D6, D13).
  SELECT e.id, e.request_hash INTO v_found
    FROM finance.journal_entries e
   WHERE e.tenant_id = p_tenant_id AND e.idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_found.request_hash <> v_hash THEN
      RAISE EXCEPTION 'finance.idempotency_mismatch: the key was used for another request'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    RETURN QUERY SELECT v_found.id, true;
    RETURN;
  END IF;

  IF p_reverses_entry_id IS NOT NULL THEN
    -- A correction is a new entry with every line negated (AGENTS.md
    -- section 4); a reversal is never reversed, and an entry only once.
    SELECT e.kind INTO v_original
      FROM finance.journal_entries e
     WHERE e.tenant_id = p_tenant_id AND e.id = p_reverses_entry_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'finance.entry_not_found: no such entry in this book'
        USING ERRCODE = 'no_data_found';
    END IF;
    IF v_original.kind = 'reversal' THEN
      RAISE EXCEPTION 'finance.reversal_of_reversal: post a new entry instead'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM finance.journal_entries e
                WHERE e.tenant_id = p_tenant_id AND e.reverses_entry_id = p_reverses_entry_id) THEN
      RAISE EXCEPTION 'finance.entry_already_reversed: the entry was reversed before'
        USING ERRCODE = 'unique_violation';
    END IF;
    SELECT array_agg(l.account_id ORDER BY l.line_no), array_agg(l.currency ORDER BY l.line_no),
           array_agg(-l.amount_minor ORDER BY l.line_no), array_agg(l.memo_code ORDER BY l.line_no)
      INTO v_accounts, v_currencies, v_amounts, v_memos
      FROM finance.journal_lines l
     WHERE l.tenant_id = p_tenant_id AND l.entry_id = p_reverses_entry_id;
  END IF;

  -- The lines: 2 to 500, nothing missing, never zero (D6).
  v_count := coalesce(pg_catalog.cardinality(v_accounts), 0);
  IF v_count < 2 OR v_count > 500 THEN
    RAISE EXCEPTION 'finance.entry_too_short: an entry has 2 to 500 lines'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_memos IS NULL THEN
    v_memos := pg_catalog.array_fill(NULL::text, ARRAY[v_count]);
  END IF;
  IF coalesce(pg_catalog.cardinality(v_currencies), 0) <> v_count
     OR coalesce(pg_catalog.cardinality(v_amounts), 0) <> v_count
     OR pg_catalog.cardinality(v_memos) <> v_count
     OR pg_catalog.array_position(v_accounts, NULL) IS NOT NULL
     OR pg_catalog.array_position(v_currencies, NULL) IS NOT NULL
     OR pg_catalog.array_position(v_amounts, NULL) IS NOT NULL
     OR 0::bigint = ANY (v_amounts) THEN
    RAISE EXCEPTION 'finance.lines_invalid: every line needs an account, a currency and a non-zero amount'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Balanced per currency (D6). The deferred trigger holds this at commit
  -- for any writer; checking here gives the caller a clear refusal.
  IF EXISTS (SELECT 1 FROM unnest(v_currencies, v_amounts) AS x(currency, amount)
              GROUP BY x.currency HAVING sum(x.amount) <> 0) THEN
    RAISE EXCEPTION 'finance.entry_unbalanced: the lines must balance per currency'
      USING ERRCODE = 'check_violation';
  END IF;

  -- Every account is an active account of this book in the line's currency
  -- (the composite foreign key holds the currency rule too, D6).
  IF EXISTS (SELECT 1 FROM unnest(v_accounts, v_currencies) AS x(account_id, currency)
              WHERE NOT EXISTS (SELECT 1 FROM finance.ledger_accounts a
                                 WHERE a.tenant_id = p_tenant_id AND a.id = x.account_id)) THEN
    RAISE EXCEPTION 'finance.account_not_found: an account is not in this book'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(v_accounts, v_currencies) AS x(account_id, currency)
               JOIN finance.ledger_accounts a ON a.tenant_id = p_tenant_id AND a.id = x.account_id
              WHERE a.currency <> x.currency) THEN
    RAISE EXCEPTION 'finance.currency_mismatch: a line''s currency is not its account''s currency'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(v_accounts) AS x(account_id)
               JOIN finance.ledger_accounts a ON a.tenant_id = p_tenant_id AND a.id = x.account_id
              WHERE a.status <> 'active') THEN
    RAISE EXCEPTION 'finance.account_closed: an account is closed'
      USING ERRCODE = 'check_violation';
  END IF;

  -- The open period that holds the date (the insert trigger checks it again
  -- under a lock).
  SELECT p.id INTO v_period
    FROM finance.accounting_periods p
   WHERE p.tenant_id = p_tenant_id AND p.status = 'open'
     AND p_effective_on BETWEEN p.period_start AND p.period_end;
  IF v_period IS NULL THEN
    RAISE EXCEPTION 'finance.period_not_open: no open period holds this date'
      USING ERRCODE = 'check_violation';
  END IF;

  -- The entry first: a concurrent call with the same key waits on the
  -- unique index, and when that call commits first this one becomes its
  -- replay before it has moved any balance. The insert trigger locks the
  -- period until commit.
  -- A second reversal of the same entry racing this one (another key)
  -- fails on journal_entries_one_reversal: the same refusal as above.
  BEGIN
    INSERT INTO finance.journal_entries (tenant_id, period_id, effective_on, kind, description,
                                         reason_code, source_module, source_type, source_id,
                                         idempotency_key, request_hash, reverses_entry_id,
                                         posted_by_type, posted_by)
    VALUES (p_tenant_id, v_period, p_effective_on, p_kind, p_description, p_reason_code,
            p_source_module, p_source_type, p_source_id, p_idempotency_key, v_hash,
            p_reverses_entry_id, v_actor.actor_type, v_actor.actor_id)
    ON CONFLICT ON CONSTRAINT journal_entries_key_unique DO NOTHING
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'journal_entries_one_reversal' THEN
      RAISE EXCEPTION 'finance.entry_already_reversed: the entry was reversed before'
        USING ERRCODE = 'unique_violation';
    END IF;
    RAISE;
  END;
  IF v_id IS NULL THEN
    SELECT e.id, e.request_hash INTO v_found
      FROM finance.journal_entries e
     WHERE e.tenant_id = p_tenant_id AND e.idempotency_key = p_idempotency_key;
    IF v_found.request_hash IS DISTINCT FROM v_hash THEN
      RAISE EXCEPTION 'finance.idempotency_mismatch: the key was used for another request'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    RETURN QUERY SELECT v_found.id, true;
    RETURN;
  END IF;

  -- Enforced balances (D6): rows locked in account order (no deadlock
  -- between two postings), each moved by its net amount on the normal side
  -- with an optimistic version check; a balance below zero is refused.
  FOR v_balance IN
    SELECT b.account_id, b.version, a.normal_side
      FROM finance.account_balances b
      JOIN finance.ledger_accounts a ON a.tenant_id = b.tenant_id AND a.id = b.account_id
     WHERE b.tenant_id = p_tenant_id AND b.account_id = ANY (v_accounts)
     ORDER BY b.account_id
       FOR UPDATE OF b
  LOOP
    SELECT sum(x.amount)::bigint INTO v_delta
      FROM unnest(v_accounts, v_amounts) AS x(account_id, amount)
     WHERE x.account_id = v_balance.account_id;
    IF v_balance.normal_side = 'credit' THEN
      v_delta := -v_delta;
    END IF;
    v_version := NULL;
    BEGIN
      UPDATE finance.account_balances b
         SET posted_minor = b.posted_minor + v_delta,
             version = b.version + 1,
             updated_at = pg_catalog.now()
       WHERE b.tenant_id = p_tenant_id AND b.account_id = v_balance.account_id
         AND b.version = v_balance.version
      RETURNING b.version INTO v_version;
    EXCEPTION WHEN check_violation THEN
      -- Only the no-negative limit is "insufficient"; any other check (the
      -- version guard) stays what it is (task 17 review N3).
      GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
      IF v_constraint = 'account_balances_not_negative' THEN
        RAISE EXCEPTION 'finance.balance_insufficient: the posting would take an account below zero'
          USING ERRCODE = 'check_violation';
      END IF;
      RAISE;
    END;
    IF v_version IS NULL THEN
      RAISE EXCEPTION 'finance.balance_version_conflict: the balance changed; retry'
        USING ERRCODE = 'serialization_failure';
    END IF;
    v_versions := v_versions || pg_catalog.jsonb_build_object(v_balance.account_id::text, v_version);
  END LOOP;

  INSERT INTO finance.journal_lines (tenant_id, entry_id, line_no, account_id, currency,
                                     amount_minor, account_version, memo_code)
  SELECT p_tenant_id, v_id, x.ord::integer, x.account_id, x.currency, x.amount,
         (v_versions ->> x.account_id::text)::bigint, x.memo
    FROM unnest(v_accounts, v_currencies, v_amounts, v_memos)
         WITH ORDINALITY AS x(account_id, currency, amount, memo, ord);

  PERFORM finance.write_ledger_audit(
    p_tenant_id,
    CASE WHEN p_reverses_entry_id IS NULL THEN 'finance.journal_entry.posted'
         ELSE 'finance.journal_entry.reversed' END,
    -- The reason of a reversal; a posting has none (its kind is on the entry).
    p_reason_code,
    'finance.journal_entry', v_id, p_correlation_id);
  RETURN QUERY SELECT v_id, false;
END
$_$;

ALTER FUNCTION finance.write_journal_entry(p_tenant_id uuid, p_idempotency_key text, p_effective_on date, p_kind text, p_description text, p_reason_code text, p_source_module text, p_source_type text, p_source_id uuid, p_reverses_entry_id uuid, p_line_accounts uuid[], p_line_currencies text[], p_line_amounts bigint[], p_line_memo_codes text[], p_correlation_id uuid) OWNER TO fn_finance_ledger;

--
-- Name: FUNCTION write_journal_entry(p_tenant_id uuid, p_idempotency_key text, p_effective_on date, p_kind text, p_description text, p_reason_code text, p_source_module text, p_source_type text, p_source_id uuid, p_reverses_entry_id uuid, p_line_accounts uuid[], p_line_currencies text[], p_line_amounts bigint[], p_line_memo_codes text[], p_correlation_id uuid); Type: COMMENT; Schema: finance; Owner: fn_finance_ledger
--

COMMENT ON FUNCTION finance.write_journal_entry(p_tenant_id uuid, p_idempotency_key text, p_effective_on date, p_kind text, p_description text, p_reason_code text, p_source_module text, p_source_type text, p_source_id uuid, p_reverses_entry_id uuid, p_line_accounts uuid[], p_line_currencies text[], p_line_amounts bigint[], p_line_memo_codes text[], p_correlation_id uuid) IS 'Writes one journal entry (posting or reversal): replay, checks, balances, lines, audit (D6).';

--
-- Name: write_ledger_audit(uuid, text, text, text, uuid, uuid); Type: FUNCTION; Schema: finance; Owner: fn_finance_ledger
--

CREATE FUNCTION finance.write_ledger_audit(p_tenant_id uuid, p_action text, p_reason_code text, p_target_type text, p_target_id uuid, p_correlation_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_actor record;
BEGIN
  SELECT * INTO v_actor FROM finance.ledger_actor();
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, correlation_id)
  VALUES (p_tenant_id, pg_catalog.now(), 1, 'finance', p_action, 'success', p_reason_code,
          v_actor.actor_type, v_actor.actor_id, p_target_type, p_target_id, p_tenant_id,
          p_correlation_id);
END
$$;

ALTER FUNCTION finance.write_ledger_audit(p_tenant_id uuid, p_action text, p_reason_code text, p_target_type text, p_target_id uuid, p_correlation_id uuid) OWNER TO fn_finance_ledger;

--
-- Name: FUNCTION write_ledger_audit(p_tenant_id uuid, p_action text, p_reason_code text, p_target_type text, p_target_id uuid, p_correlation_id uuid); Type: COMMENT; Schema: finance; Owner: fn_finance_ledger
--

COMMENT ON FUNCTION finance.write_ledger_audit(p_tenant_id uuid, p_action text, p_reason_code text, p_target_type text, p_target_id uuid, p_correlation_id uuid) IS 'Writes the audit event of a ledger write in the same transaction (D3 rule 5, D12).';

--
-- Name: refdata_new_parents; Type: TABLE; Schema: franchise; Owner: app_migrator
--

CREATE TABLE franchise.refdata_new_parents (
    txid xid8 NOT NULL,
    parent_table text NOT NULL,
    parent_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT refdata_new_parents_table_format CHECK ((parent_table ~ '^[a-z_]+\.[a-z_]+$'::text))
);

ALTER TABLE franchise.refdata_new_parents OWNER TO app_migrator;

--
-- Name: TABLE refdata_new_parents; Type: COMMENT; Schema: franchise; Owner: app_migrator
--

COMMENT ON TABLE franchise.refdata_new_parents IS 'Reference parents inserted per transaction, for the child-row wall (task 1, P-xmin).';

--
-- Name: COLUMN refdata_new_parents.txid; Type: COMMENT; Schema: franchise; Owner: app_migrator
--

COMMENT ON COLUMN franchise.refdata_new_parents.txid IS 'class=internal';

--
-- Name: COLUMN refdata_new_parents.parent_table; Type: COMMENT; Schema: franchise; Owner: app_migrator
--

COMMENT ON COLUMN franchise.refdata_new_parents.parent_table IS 'class=internal';

--
-- Name: COLUMN refdata_new_parents.parent_id; Type: COMMENT; Schema: franchise; Owner: app_migrator
--

COMMENT ON COLUMN franchise.refdata_new_parents.parent_id IS 'class=internal';

--
-- Name: COLUMN refdata_new_parents.created_at; Type: COMMENT; Schema: franchise; Owner: app_migrator
--

COMMENT ON COLUMN franchise.refdata_new_parents.created_at IS 'class=internal';

--
-- Name: refdata_parent_is_new(text, uuid); Type: FUNCTION; Schema: franchise; Owner: fn_core_refdata
--

CREATE FUNCTION franchise.refdata_parent_is_new(p_table text, p_id uuid) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (EXISTS (SELECT 1 FROM franchise.refdata_new_parents r WHERE ((r.txid = pg_current_xact_id()) AND (r.parent_table = refdata_parent_is_new.p_table) AND (r.parent_id = refdata_parent_is_new.p_id))));

ALTER FUNCTION franchise.refdata_parent_is_new(p_table text, p_id uuid) OWNER TO fn_core_refdata;

--
-- Name: FUNCTION refdata_parent_is_new(p_table text, p_id uuid); Type: COMMENT; Schema: franchise; Owner: fn_core_refdata
--

COMMENT ON FUNCTION franchise.refdata_parent_is_new(p_table text, p_id uuid) IS 'True when the reference parent was inserted in this transaction (task 1, P-xmin).';

--
-- Name: refdata_register_parent(); Type: FUNCTION; Schema: franchise; Owner: fn_core_refdata
--

CREATE FUNCTION franchise.refdata_register_parent() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  DELETE FROM franchise.refdata_new_parents r
   WHERE r.txid < pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot());
  INSERT INTO franchise.refdata_new_parents (txid, parent_table, parent_id)
  VALUES (pg_catalog.pg_current_xact_id(), TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, NEW.id)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;

ALTER FUNCTION franchise.refdata_register_parent() OWNER TO fn_core_refdata;

--
-- Name: FUNCTION refdata_register_parent(); Type: COMMENT; Schema: franchise; Owner: fn_core_refdata
--

COMMENT ON FUNCTION franchise.refdata_register_parent() IS 'Records a reference parent inserted in this transaction (task 1, P-xmin).';

--
-- Name: refuse_late_child_row(); Type: FUNCTION; Schema: franchise; Owner: fn_core_refdata
--

CREATE FUNCTION franchise.refuse_late_child_row() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_is_new boolean;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'territory_closure' THEN
      v_is_new := franchise.refdata_parent_is_new('franchise.territories', NEW.descendant_id);
  END CASE;
  IF v_is_new IS NOT TRUE THEN
    RAISE EXCEPTION 'refdata.child_of_existing_row: a franchise.% row is added only with a new parent; add a new version', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION franchise.refuse_late_child_row() OWNER TO fn_core_refdata;

--
-- Name: FUNCTION refuse_late_child_row(); Type: COMMENT; Schema: franchise; Owner: fn_core_refdata
--

COMMENT ON FUNCTION franchise.refuse_late_child_row() IS 'Child rows of approved reference rows arrive only with a new parent (task 1, B1).';

--
-- Name: check_delivery_change(); Type: FUNCTION; Schema: notifications; Owner: app_migrator
--

CREATE FUNCTION notifications.check_delivery_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('pending', 'skipped') OR NEW.attempts <> 0
       OR NEW.provider_ref IS NOT NULL OR NEW.sent_at IS NOT NULL THEN
      RAISE EXCEPTION 'notifications.delivery_start: a delivery starts pending or skipped'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.template_version_id IS DISTINCT FROM OLD.template_version_id
     OR NEW.channel IS DISTINCT FROM OLD.channel
     OR NEW.subject_type IS DISTINCT FROM OLD.subject_type
     OR NEW.subject_id IS DISTINCT FROM OLD.subject_id
     OR NEW.person_id IS DISTINCT FROM OLD.person_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'notifications.delivery_fixed: what and to whom never change'
      USING ERRCODE = '23514';
  END IF;
  IF OLD.status IN ('sent', 'rejected', 'skipped') THEN
    RAISE EXCEPTION 'notifications.delivery_final: a % delivery never changes', OLD.status
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = OLD.status AND NEW.status <> 'sending' THEN
    RETURN NEW;
  END IF;
  IF NOT (
       (OLD.status = 'pending' AND NEW.status IN ('sending', 'skipped'))
    OR (OLD.status = 'sending' AND NEW.status IN ('sent', 'failed', 'rejected'))
    OR (OLD.status = 'sending' AND NEW.status = 'sending'
        AND OLD.lease_expires_at < pg_catalog.now())
    OR (OLD.status = 'failed' AND NEW.status IN ('sending', 'rejected'))
  ) THEN
    RAISE EXCEPTION 'notifications.delivery_transition: % -> % is not allowed', OLD.status, NEW.status
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'sending' AND NEW.attempts <> OLD.attempts + 1 THEN
    RAISE EXCEPTION 'notifications.delivery_attempts: each send attempt counts once'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION notifications.check_delivery_change() OWNER TO app_migrator;

--
-- Name: FUNCTION check_delivery_change(); Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON FUNCTION notifications.check_delivery_change() IS 'BEFORE INSERT OR UPDATE trigger: the delivery status steps (data model 2.15).';

--
-- Name: maintain_partitions(); Type: FUNCTION; Schema: notifications; Owner: app_migrator
--

CREATE FUNCTION notifications.maintain_partitions() RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
  PERFORM partman.run_maintenance(p_parent_table := 'notifications.deliveries');
END
$$;

ALTER FUNCTION notifications.maintain_partitions() OWNER TO app_migrator;

--
-- Name: purge_expired_delivery_keys(integer); Type: FUNCTION; Schema: notifications; Owner: fn_notifications_retention
--

CREATE FUNCTION notifications.purge_expired_delivery_keys(p_limit integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  purged integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'notifications.purge_limit: the batch size is 1 to 10000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM notifications.delivery_keys k
   WHERE (k.tenant_id, k.idempotency_key) IN (
           SELECT e.tenant_id, e.idempotency_key
             FROM notifications.delivery_keys e
            WHERE e.created_at < pg_catalog.now() - interval '30 days'
            ORDER BY e.created_at
            LIMIT p_limit);
  GET DIAGNOSTICS purged = ROW_COUNT;
  RETURN purged;
END
$$;

ALTER FUNCTION notifications.purge_expired_delivery_keys(p_limit integer) OWNER TO fn_notifications_retention;

--
-- Name: FUNCTION purge_expired_delivery_keys(p_limit integer); Type: COMMENT; Schema: notifications; Owner: fn_notifications_retention
--

COMMENT ON FUNCTION notifications.purge_expired_delivery_keys(p_limit integer) IS 'Retention purge of notifications.delivery_keys: deletes up to p_limit keys older than 30 days.';

--
-- Name: refdata_new_parents; Type: TABLE; Schema: privacy; Owner: app_migrator
--

CREATE TABLE privacy.refdata_new_parents (
    txid xid8 NOT NULL,
    parent_table text NOT NULL,
    parent_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT refdata_new_parents_table_format CHECK ((parent_table ~ '^[a-z_]+\.[a-z_]+$'::text))
);

ALTER TABLE privacy.refdata_new_parents OWNER TO app_migrator;

--
-- Name: TABLE refdata_new_parents; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON TABLE privacy.refdata_new_parents IS 'Reference parents inserted per transaction, for the child-row wall (task 1, P-xmin).';

--
-- Name: COLUMN refdata_new_parents.txid; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.refdata_new_parents.txid IS 'class=internal';

--
-- Name: COLUMN refdata_new_parents.parent_table; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.refdata_new_parents.parent_table IS 'class=internal';

--
-- Name: COLUMN refdata_new_parents.parent_id; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.refdata_new_parents.parent_id IS 'class=internal';

--
-- Name: COLUMN refdata_new_parents.created_at; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.refdata_new_parents.created_at IS 'class=internal';

--
-- Name: refdata_parent_is_new(text, uuid); Type: FUNCTION; Schema: privacy; Owner: fn_core_refdata
--

CREATE FUNCTION privacy.refdata_parent_is_new(p_table text, p_id uuid) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    RETURN (EXISTS (SELECT 1 FROM privacy.refdata_new_parents r WHERE ((r.txid = pg_current_xact_id()) AND (r.parent_table = refdata_parent_is_new.p_table) AND (r.parent_id = refdata_parent_is_new.p_id))));

ALTER FUNCTION privacy.refdata_parent_is_new(p_table text, p_id uuid) OWNER TO fn_core_refdata;

--
-- Name: FUNCTION refdata_parent_is_new(p_table text, p_id uuid); Type: COMMENT; Schema: privacy; Owner: fn_core_refdata
--

COMMENT ON FUNCTION privacy.refdata_parent_is_new(p_table text, p_id uuid) IS 'True when the reference parent was inserted in this transaction (task 1, P-xmin).';

--
-- Name: refdata_register_parent(); Type: FUNCTION; Schema: privacy; Owner: fn_core_refdata
--

CREATE FUNCTION privacy.refdata_register_parent() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  DELETE FROM privacy.refdata_new_parents r
   WHERE r.txid < pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot());
  INSERT INTO privacy.refdata_new_parents (txid, parent_table, parent_id)
  VALUES (pg_catalog.pg_current_xact_id(), TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, NEW.id)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;

ALTER FUNCTION privacy.refdata_register_parent() OWNER TO fn_core_refdata;

--
-- Name: FUNCTION refdata_register_parent(); Type: COMMENT; Schema: privacy; Owner: fn_core_refdata
--

COMMENT ON FUNCTION privacy.refdata_register_parent() IS 'Records a reference parent inserted in this transaction (task 1, P-xmin).';

--
-- Name: refuse_late_child_row(); Type: FUNCTION; Schema: privacy; Owner: fn_core_refdata
--

CREATE FUNCTION privacy.refuse_late_child_row() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_is_new boolean;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'notice_version_purposes' THEN
      v_is_new := privacy.refdata_parent_is_new('privacy.notice_versions', NEW.notice_version_id);
  END CASE;
  IF v_is_new IS NOT TRUE THEN
    RAISE EXCEPTION 'refdata.child_of_existing_row: a privacy.% row is added only with a new parent; add a new version', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION privacy.refuse_late_child_row() OWNER TO fn_core_refdata;

--
-- Name: FUNCTION refuse_late_child_row(); Type: COMMENT; Schema: privacy; Owner: fn_core_refdata
--

COMMENT ON FUNCTION privacy.refuse_late_child_row() IS 'Child rows of approved reference rows arrive only with a new parent (task 1, B1).';

--
-- Name: chain_entries; Type: TABLE; Schema: audit; Owner: app_migrator
--

CREATE TABLE audit.chain_entries (
    tenant_id uuid NOT NULL,
    event_id uuid NOT NULL,
    seq bigint NOT NULL,
    event_hash bytea NOT NULL,
    seal_no bigint NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT chain_entries_hash_size CHECK ((length(event_hash) = 32)),
    CONSTRAINT chain_entries_seal_positive CHECK ((seal_no >= 1)),
    CONSTRAINT chain_entries_seq_positive CHECK ((seq >= 1))
)
PARTITION BY RANGE (event_id);

ALTER TABLE ONLY audit.chain_entries FORCE ROW LEVEL SECURITY;

ALTER TABLE audit.chain_entries OWNER TO app_migrator;

--
-- Name: TABLE chain_entries; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON TABLE audit.chain_entries IS 'Stage 2: the gap-free sequence number and hash of every sealed event, per stream (D12).';

--
-- Name: COLUMN chain_entries.tenant_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.chain_entries.tenant_id IS 'class=internal';

--
-- Name: COLUMN chain_entries.event_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.chain_entries.event_id IS 'class=internal';

--
-- Name: COLUMN chain_entries.seq; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.chain_entries.seq IS 'class=internal';

--
-- Name: COLUMN chain_entries.event_hash; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.chain_entries.event_hash IS 'class=internal';

--
-- Name: COLUMN chain_entries.seal_no; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.chain_entries.seal_no IS 'class=internal';

--
-- Name: COLUMN chain_entries.created_at; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.chain_entries.created_at IS 'class=internal';

--
-- Name: detail_schemas; Type: TABLE; Schema: audit; Owner: app_migrator
--

CREATE TABLE audit.detail_schemas (
    action text NOT NULL,
    schema_version bigint NOT NULL,
    allowed_keys text[] NOT NULL,
    json_schema jsonb NOT NULL,
    approved_by uuid NOT NULL,
    approved_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT detail_schemas_action_format CHECK ((action ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,5}$'::text)),
    CONSTRAINT detail_schemas_keys_format CHECK ((array_to_string(allowed_keys, ','::text) ~ '^[a-z][a-z0-9_]{0,62}(,[a-z][a-z0-9_]{0,62})*$'::text)),
    CONSTRAINT detail_schemas_keys_present CHECK (((cardinality(allowed_keys) >= 1) AND (cardinality(allowed_keys) <= 50))),
    CONSTRAINT detail_schemas_schema_is_object CHECK ((jsonb_typeof(json_schema) = 'object'::text)),
    CONSTRAINT detail_schemas_version_positive CHECK ((schema_version >= 1))
);

ALTER TABLE ONLY audit.detail_schemas FORCE ROW LEVEL SECURITY;

ALTER TABLE audit.detail_schemas OWNER TO app_migrator;

--
-- Name: TABLE detail_schemas; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON TABLE audit.detail_schemas IS 'Registered (action, schema_version) pairs whose details may be stored as plain canonical JSON. Every key holds an ID, a code or a public/internal value. Added only by reviewed migrations; never changed (D12).';

--
-- Name: COLUMN detail_schemas.action; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.detail_schemas.action IS 'class=internal';

--
-- Name: COLUMN detail_schemas.schema_version; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.detail_schemas.schema_version IS 'class=internal';

--
-- Name: COLUMN detail_schemas.allowed_keys; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.detail_schemas.allowed_keys IS 'class=internal';

--
-- Name: COLUMN detail_schemas.json_schema; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.detail_schemas.json_schema IS 'class=internal';

--
-- Name: COLUMN detail_schemas.approved_by; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.detail_schemas.approved_by IS 'class=internal';

--
-- Name: COLUMN detail_schemas.approved_at; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.detail_schemas.approved_at IS 'class=internal';

--
-- Name: COLUMN detail_schemas.created_at; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.detail_schemas.created_at IS 'class=internal';

--
-- Name: events; Type: TABLE; Schema: audit; Owner: app_migrator
--

CREATE TABLE audit.events (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    writer_xid xid8 DEFAULT pg_current_xact_id() NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    schema_version bigint DEFAULT 1 NOT NULL,
    category text NOT NULL,
    action text NOT NULL,
    outcome text NOT NULL,
    reason_code text,
    severity text DEFAULT 'info'::text NOT NULL,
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
    CONSTRAINT events_action_format CHECK ((action ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,5}$'::text)),
    CONSTRAINT events_actor_id_present CHECK (((actor_type = 'system'::text) OR (actor_id IS NOT NULL))),
    CONSTRAINT events_actor_type_known CHECK ((actor_type = ANY (ARRAY['person'::text, 'service'::text, 'agent'::text, 'system'::text]))),
    CONSTRAINT events_auth_method_format CHECK ((auth_method ~ '^[a-z0-9][a-z0-9_.:-]{0,63}$'::text)),
    CONSTRAINT events_category_known CHECK ((category = ANY (ARRAY['authentication'::text, 'authorization'::text, 'account_change'::text, 'api_activity'::text, 'data_access'::text, 'admin'::text, 'ai_decision'::text, 'finance'::text, 'academic'::text]))),
    CONSTRAINT events_context_key_format CHECK ((context_key_id ~ '^ctx:[A-Za-z0-9_.:-]{1,120}$'::text)),
    CONSTRAINT events_context_key_present CHECK ((((src_ip_enc IS NULL) AND (user_agent_enc IS NULL)) OR (context_key_id IS NOT NULL))),
    CONSTRAINT events_context_size CHECK (((length(src_ip_enc) <= 1024) AND (length(user_agent_enc) <= 4096))),
    CONSTRAINT events_dek_format CHECK ((details_dek_id ~ '^dek:[A-Za-z0-9_.:-]{1,120}$'::text)),
    CONSTRAINT events_dek_needs_details CHECK (((details_dek_id IS NULL) OR (details IS NOT NULL))),
    CONSTRAINT events_details_envelope CHECK (((details_dek_id IS NULL) OR ((substr(details, 1, 4) = '\x49564501'::bytea) AND (length(details) >= 32)))),
    CONSTRAINT events_details_size CHECK ((length(details) <= 16384)),
    CONSTRAINT events_mfa_level_format CHECK ((mfa_level ~ '^[a-z0-9][a-z0-9_.:-]{0,63}$'::text)),
    CONSTRAINT events_occurred_at_range CHECK ((isfinite(occurred_at) AND ((occurred_at >= '2000-01-01 00:00:00+00'::timestamp with time zone) AND (occurred_at <= '2200-01-01 00:00:00+00'::timestamp with time zone)))),
    CONSTRAINT events_outcome_known CHECK ((outcome = ANY (ARRAY['success'::text, 'failure'::text, 'denied'::text]))),
    CONSTRAINT events_reason_code_format CHECK ((reason_code ~ '^[a-z0-9][a-z0-9_.:-]{0,63}$'::text)),
    CONSTRAINT events_recorded_at_range CHECK ((isfinite(recorded_at) AND ((recorded_at >= '2000-01-01 00:00:00+00'::timestamp with time zone) AND (recorded_at <= '2200-01-01 00:00:00+00'::timestamp with time zone)))),
    CONSTRAINT events_route_format CHECK ((route ~ '^/[A-Za-z0-9_/:{}.-]{0,199}$'::text)),
    CONSTRAINT events_schema_version_positive CHECK ((schema_version >= 1)),
    CONSTRAINT events_session_format CHECK ((actor_session_id ~ '^[A-Za-z0-9_.:-]{1,128}$'::text)),
    CONSTRAINT events_severity_known CHECK ((severity = ANY (ARRAY['info'::text, 'low'::text, 'medium'::text, 'high'::text, 'critical'::text]))),
    CONSTRAINT events_src_ip_envelope CHECK (((substr(src_ip_enc, 1, 4) = '\x49564501'::bytea) AND (length(src_ip_enc) >= 32))),
    CONSTRAINT events_target_type_format CHECK ((target_type ~ '^[a-z][a-z0-9_.]{0,63}$'::text)),
    CONSTRAINT events_user_agent_envelope CHECK (((substr(user_agent_enc, 1, 4) = '\x49564501'::bytea) AND (length(user_agent_enc) >= 32)))
)
PARTITION BY RANGE (id);

ALTER TABLE ONLY audit.events FORCE ROW LEVEL SECURITY;

ALTER TABLE audit.events OWNER TO app_migrator;

--
-- Name: TABLE events; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON TABLE audit.events IS 'Stage 1 of the audit seal: insert-only security events, written in the business transaction without hashes (D12).';

--
-- Name: COLUMN events.tenant_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.tenant_id IS 'class=internal';

--
-- Name: COLUMN events.id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.id IS 'class=internal';

--
-- Name: COLUMN events.writer_xid; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.writer_xid IS 'class=internal';

--
-- Name: COLUMN events.occurred_at; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.occurred_at IS 'class=internal';

--
-- Name: COLUMN events.recorded_at; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.recorded_at IS 'class=internal';

--
-- Name: COLUMN events.schema_version; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.schema_version IS 'class=internal';

--
-- Name: COLUMN events.category; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.category IS 'class=internal';

--
-- Name: COLUMN events.action; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.action IS 'class=internal';

--
-- Name: COLUMN events.outcome; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.outcome IS 'class=internal';

--
-- Name: COLUMN events.reason_code; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.reason_code IS 'class=internal';

--
-- Name: COLUMN events.severity; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.severity IS 'class=internal';

--
-- Name: COLUMN events.actor_type; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.actor_type IS 'class=internal';

--
-- Name: COLUMN events.actor_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.actor_id IS 'class=internal';

--
-- Name: COLUMN events.actor_session_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.actor_session_id IS 'class=internal';

--
-- Name: COLUMN events.auth_method; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.auth_method IS 'class=internal';

--
-- Name: COLUMN events.mfa_level; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.mfa_level IS 'class=internal';

--
-- Name: COLUMN events.role_grant_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.role_grant_id IS 'class=internal';

--
-- Name: COLUMN events.on_behalf_of_actor_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.on_behalf_of_actor_id IS 'class=internal';

--
-- Name: COLUMN events.agent_config_version_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.agent_config_version_id IS 'class=internal';

--
-- Name: COLUMN events.agent_run_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.agent_run_id IS 'class=internal';

--
-- Name: COLUMN events.target_type; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.target_type IS 'class=internal';

--
-- Name: COLUMN events.target_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.target_id IS 'class=internal';

--
-- Name: COLUMN events.target_tenant_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.target_tenant_id IS 'class=internal';

--
-- Name: COLUMN events.acting_scope_tenant_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.acting_scope_tenant_id IS 'class=internal';

--
-- Name: COLUMN events.request_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.request_id IS 'class=internal';

--
-- Name: COLUMN events.correlation_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.correlation_id IS 'class=internal';

--
-- Name: COLUMN events.route; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.route IS 'class=internal';

--
-- Name: COLUMN events.context_key_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.context_key_id IS 'class=internal';

--
-- Name: COLUMN events.src_ip_enc; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.src_ip_enc IS 'class=pii; ciphertext under the monthly security-context key';

--
-- Name: COLUMN events.user_agent_enc; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.user_agent_enc IS 'class=pii; ciphertext under the monthly security-context key';

--
-- Name: COLUMN events.subject_person_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.subject_person_id IS 'class=internal';

--
-- Name: COLUMN events.details_dek_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.details_dek_id IS 'class=internal';

--
-- Name: COLUMN events.details; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.events.details IS 'class=pii; canonical JSON of a registered schema, or ciphertext under the subject person key';

--
-- Name: sealer_state; Type: TABLE; Schema: audit; Owner: app_migrator
--

CREATE TABLE audit.sealer_state (
    tenant_id uuid NOT NULL,
    last_xid xid8 NOT NULL,
    last_seq bigint NOT NULL,
    last_seal_no bigint NOT NULL,
    last_seal_hash bytea NOT NULL,
    last_period_end timestamp with time zone NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sealer_state_counts CHECK (((last_seq >= 0) AND (last_seal_no >= 1))),
    CONSTRAINT sealer_state_hash_size CHECK ((length(last_seal_hash) = 32))
);

ALTER TABLE ONLY audit.sealer_state FORCE ROW LEVEL SECURITY;

ALTER TABLE audit.sealer_state OWNER TO app_migrator;

--
-- Name: TABLE sealer_state; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON TABLE audit.sealer_state IS 'Head of each stream (last horizon, sequence and seal). Written only by the sealer of this cluster (D12).';

--
-- Name: COLUMN sealer_state.tenant_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.sealer_state.tenant_id IS 'class=internal';

--
-- Name: COLUMN sealer_state.last_xid; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.sealer_state.last_xid IS 'class=internal';

--
-- Name: COLUMN sealer_state.last_seq; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.sealer_state.last_seq IS 'class=internal';

--
-- Name: COLUMN sealer_state.last_seal_no; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.sealer_state.last_seal_no IS 'class=internal';

--
-- Name: COLUMN sealer_state.last_seal_hash; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.sealer_state.last_seal_hash IS 'class=internal';

--
-- Name: COLUMN sealer_state.last_period_end; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.sealer_state.last_period_end IS 'class=internal';

--
-- Name: COLUMN sealer_state.updated_at; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.sealer_state.updated_at IS 'class=internal';

--
-- Name: seals; Type: TABLE; Schema: audit; Owner: app_migrator
--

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
    period_start timestamp with time zone NOT NULL,
    period_end timestamp with time zone NOT NULL,
    sealed_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT seals_algorithm_format CHECK ((signature_algorithm ~ '^[A-Za-z0-9_-]{1,32}$'::text)),
    CONSTRAINT seals_cluster_format CHECK ((cluster_code ~ '^[a-z0-9][a-z0-9-]{0,31}$'::text)),
    CONSTRAINT seals_count_matches CHECK (((event_count >= 0) AND (first_seq >= 1) AND (last_seq = ((first_seq + event_count) - 1)))),
    CONSTRAINT seals_format_known CHECK ((format_version = 1)),
    CONSTRAINT seals_hash_sizes CHECK (((length(merkle_root) = 32) AND (length(prev_seal_hash) = 32) AND (length(seal_hash) = 32))),
    CONSTRAINT seals_key_format CHECK ((kms_key_id ~ '^[A-Za-z0-9_.:/-]{1,255}$'::text)),
    CONSTRAINT seals_period_order CHECK ((period_end >= period_start)),
    CONSTRAINT seals_seal_no_positive CHECK ((seal_no >= 1)),
    CONSTRAINT seals_xid_order CHECK ((xid_to >= xid_from))
);

ALTER TABLE ONLY audit.seals FORCE ROW LEVEL SECURITY;

ALTER TABLE audit.seals OWNER TO app_migrator;

--
-- Name: TABLE seals; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON TABLE audit.seals IS 'Signed seals over each batch of a stream: Merkle root, sequence range and the previous seal hash, including empty-period seals (D12).';

--
-- Name: COLUMN seals.tenant_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.tenant_id IS 'class=internal';

--
-- Name: COLUMN seals.seal_no; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.seal_no IS 'class=internal';

--
-- Name: COLUMN seals.cluster_code; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.cluster_code IS 'class=internal';

--
-- Name: COLUMN seals.format_version; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.format_version IS 'class=internal';

--
-- Name: COLUMN seals.first_seq; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.first_seq IS 'class=internal';

--
-- Name: COLUMN seals.last_seq; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.last_seq IS 'class=internal';

--
-- Name: COLUMN seals.event_count; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.event_count IS 'class=internal';

--
-- Name: COLUMN seals.xid_from; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.xid_from IS 'class=internal';

--
-- Name: COLUMN seals.xid_to; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.xid_to IS 'class=internal';

--
-- Name: COLUMN seals.merkle_root; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.merkle_root IS 'class=internal';

--
-- Name: COLUMN seals.prev_seal_hash; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.prev_seal_hash IS 'class=internal';

--
-- Name: COLUMN seals.seal_hash; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.seal_hash IS 'class=internal';

--
-- Name: COLUMN seals.signature; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.signature IS 'class=internal';

--
-- Name: COLUMN seals.kms_key_id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.kms_key_id IS 'class=internal';

--
-- Name: COLUMN seals.signature_algorithm; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.signature_algorithm IS 'class=internal';

--
-- Name: COLUMN seals.period_start; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.period_start IS 'class=internal';

--
-- Name: COLUMN seals.period_end; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.period_end IS 'class=internal';

--
-- Name: COLUMN seals.sealed_at; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.sealed_at IS 'class=internal';

--
-- Name: COLUMN seals.created_at; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.seals.created_at IS 'class=internal';

--
-- Name: verifications; Type: TABLE; Schema: audit; Owner: app_migrator
--

CREATE TABLE audit.verifications (
    id uuid DEFAULT app.uuidv7() NOT NULL,
    cluster_code text NOT NULL,
    scope text NOT NULL,
    started_at timestamp with time zone NOT NULL,
    finished_at timestamp with time zone NOT NULL,
    result text NOT NULL,
    streams_checked bigint NOT NULL,
    events_checked bigint NOT NULL,
    failure_count bigint NOT NULL,
    first_failure text,
    details jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT verifications_cluster_format CHECK ((cluster_code ~ '^[a-z0-9][a-z0-9-]{0,31}$'::text)),
    CONSTRAINT verifications_details_is_array CHECK ((jsonb_typeof(details) = 'array'::text)),
    CONSTRAINT verifications_first_failure_format CHECK ((first_failure ~ '^[a-z][a-z0-9-]{0,63}$'::text)),
    CONSTRAINT verifications_result_known CHECK ((result = ANY (ARRAY['pass'::text, 'fail'::text]))),
    CONSTRAINT verifications_result_matches CHECK (((result = 'pass'::text) = (failure_count = 0))),
    CONSTRAINT verifications_scope_known CHECK ((scope = ANY (ARRAY['full'::text, 'unsealed'::text])))
);

ALTER TABLE ONLY audit.verifications FORCE ROW LEVEL SECURITY;

ALTER TABLE audit.verifications OWNER TO app_migrator;

--
-- Name: TABLE verifications; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON TABLE audit.verifications IS 'Verifier results (SEC-07 alert source). Findings hold codes and IDs only (D12).';

--
-- Name: COLUMN verifications.id; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.verifications.id IS 'class=internal';

--
-- Name: COLUMN verifications.cluster_code; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.verifications.cluster_code IS 'class=internal';

--
-- Name: COLUMN verifications.scope; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.verifications.scope IS 'class=internal';

--
-- Name: COLUMN verifications.started_at; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.verifications.started_at IS 'class=internal';

--
-- Name: COLUMN verifications.finished_at; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.verifications.finished_at IS 'class=internal';

--
-- Name: COLUMN verifications.result; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.verifications.result IS 'class=internal';

--
-- Name: COLUMN verifications.streams_checked; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.verifications.streams_checked IS 'class=internal';

--
-- Name: COLUMN verifications.events_checked; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.verifications.events_checked IS 'class=internal';

--
-- Name: COLUMN verifications.failure_count; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.verifications.failure_count IS 'class=internal';

--
-- Name: COLUMN verifications.first_failure; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.verifications.first_failure IS 'class=internal';

--
-- Name: COLUMN verifications.details; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.verifications.details IS 'class=internal';

--
-- Name: COLUMN verifications.created_at; Type: COMMENT; Schema: audit; Owner: app_migrator
--

COMMENT ON COLUMN audit.verifications.created_at IS 'class=internal';

--
-- Name: country_policies; Type: TABLE; Schema: compliance; Owner: app_migrator
--

CREATE TABLE compliance.country_policies (
    id uuid NOT NULL,
    country_code text NOT NULL,
    version_no integer NOT NULL,
    launch_status text NOT NULL,
    residency_rule text NOT NULL,
    ai_rules jsonb DEFAULT '{}'::jsonb NOT NULL,
    guardian_consent_age smallint,
    effective_from date NOT NULL,
    approved_by text NOT NULL,
    approval_ref text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT country_policies_ai_rules_object CHECK ((jsonb_typeof(ai_rules) = 'object'::text)),
    CONSTRAINT country_policies_approver_format CHECK ((approved_by ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT country_policies_country_format CHECK ((country_code ~ '^[A-Z]{2}$'::text)),
    CONSTRAINT country_policies_guardian_age_range CHECK (((guardian_consent_age >= 1) AND (guardian_consent_age <= 25))),
    CONSTRAINT country_policies_launch_known CHECK ((launch_status = ANY (ARRAY['blocked'::text, 'approved'::text]))),
    CONSTRAINT country_policies_no_positive CHECK ((version_no >= 1)),
    CONSTRAINT country_policies_ref_format CHECK ((approval_ref ~ '^[a-z0-9][a-z0-9_.:/#-]{0,127}$'::text)),
    CONSTRAINT country_policies_residency_known CHECK ((residency_rule = ANY (ARRAY['none'::text, 'in_country'::text, 'in_region'::text])))
);

ALTER TABLE compliance.country_policies OWNER TO app_migrator;

--
-- Name: TABLE country_policies; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON TABLE compliance.country_policies IS 'Country launch policy versions (REG-01, TEN-06); a change is a new version.';

--
-- Name: COLUMN country_policies.id; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.country_policies.id IS 'class=internal';

--
-- Name: COLUMN country_policies.country_code; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.country_policies.country_code IS 'class=internal';

--
-- Name: COLUMN country_policies.version_no; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.country_policies.version_no IS 'class=internal';

--
-- Name: COLUMN country_policies.launch_status; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.country_policies.launch_status IS 'class=internal';

--
-- Name: COLUMN country_policies.residency_rule; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.country_policies.residency_rule IS 'class=internal';

--
-- Name: COLUMN country_policies.ai_rules; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.country_policies.ai_rules IS 'class=internal';

--
-- Name: COLUMN country_policies.guardian_consent_age; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.country_policies.guardian_consent_age IS 'class=internal';

--
-- Name: COLUMN country_policies.effective_from; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.country_policies.effective_from IS 'class=internal';

--
-- Name: COLUMN country_policies.approved_by; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.country_policies.approved_by IS 'class=internal';

--
-- Name: COLUMN country_policies.approval_ref; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.country_policies.approval_ref IS 'class=internal';

--
-- Name: COLUMN country_policies.created_at; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.country_policies.created_at IS 'class=internal';

--
-- Name: program_authorization_locations; Type: TABLE; Schema: compliance; Owner: app_migrator
--

CREATE TABLE compliance.program_authorization_locations (
    program_authorization_id uuid CONSTRAINT program_authorization_locatio_program_authorization_id_not_null NOT NULL,
    location_type text NOT NULL,
    location_ref text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT program_authorization_locations_ref_shape CHECK ((location_ref ~ '^[A-Za-z0-9*][A-Za-z0-9_.:-]{0,63}$'::text)),
    CONSTRAINT program_authorization_locations_type_known CHECK ((location_type = ANY (ARRAY['online'::text, 'country'::text, 'territory'::text, 'centre'::text])))
);

ALTER TABLE compliance.program_authorization_locations OWNER TO app_migrator;

--
-- Name: TABLE program_authorization_locations; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON TABLE compliance.program_authorization_locations IS 'Where an authorization permits delivery (03 §2.13).';

--
-- Name: COLUMN program_authorization_locations.program_authorization_id; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.program_authorization_locations.program_authorization_id IS 'class=internal';

--
-- Name: COLUMN program_authorization_locations.location_type; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.program_authorization_locations.location_type IS 'class=internal';

--
-- Name: COLUMN program_authorization_locations.location_ref; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.program_authorization_locations.location_ref IS 'class=internal';

--
-- Name: COLUMN program_authorization_locations.created_at; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.program_authorization_locations.created_at IS 'class=internal';

--
-- Name: program_authorizations; Type: TABLE; Schema: compliance; Owner: app_migrator
--

CREATE TABLE compliance.program_authorizations (
    id uuid NOT NULL,
    program_version_id uuid NOT NULL,
    country_code text NOT NULL,
    delivery_mode text NOT NULL,
    awarding_body text NOT NULL,
    qualification_level text NOT NULL,
    accreditation_scope text DEFAULT ''::text NOT NULL,
    assessment_rules text DEFAULT ''::text NOT NULL,
    recognition_notes text DEFAULT ''::text NOT NULL,
    valid_from timestamp with time zone NOT NULL,
    valid_to timestamp with time zone,
    approved_by text NOT NULL,
    approval_ref text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT program_authorizations_approver_format CHECK ((approved_by ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT program_authorizations_awarding_shape CHECK ((((char_length(awarding_body) >= 1) AND (char_length(awarding_body) <= 300)) AND (awarding_body !~ '[[:cntrl:]]'::text))),
    CONSTRAINT program_authorizations_country_format CHECK ((country_code ~ '^[A-Z]{2}$'::text)),
    CONSTRAINT program_authorizations_level_known CHECK ((qualification_level = ANY (ARRAY['ug'::text, 'pg'::text, 'ce'::text, 'micro'::text]))),
    CONSTRAINT program_authorizations_mode_known CHECK ((delivery_mode = ANY (ARRAY['online'::text, 'support_centre'::text, 'hybrid'::text]))),
    CONSTRAINT program_authorizations_notes_shape CHECK ((char_length(recognition_notes) <= 2000)),
    CONSTRAINT program_authorizations_ref_format CHECK ((approval_ref ~ '^[a-z0-9][a-z0-9_.:/#-]{0,127}$'::text)),
    CONSTRAINT program_authorizations_rules_shape CHECK ((char_length(assessment_rules) <= 2000)),
    CONSTRAINT program_authorizations_scope_shape CHECK ((char_length(accreditation_scope) <= 2000)),
    CONSTRAINT program_authorizations_valid_range CHECK (((valid_to IS NULL) OR (valid_to > valid_from)))
);

ALTER TABLE compliance.program_authorizations OWNER TO app_migrator;

--
-- Name: TABLE program_authorizations; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON TABLE compliance.program_authorizations IS 'Legal authorization of a program version in a country (REG-02, HEF-01).';

--
-- Name: COLUMN program_authorizations.id; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.program_authorizations.id IS 'class=internal';

--
-- Name: COLUMN program_authorizations.program_version_id; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.program_authorizations.program_version_id IS 'class=internal';

--
-- Name: COLUMN program_authorizations.country_code; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.program_authorizations.country_code IS 'class=internal';

--
-- Name: COLUMN program_authorizations.delivery_mode; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.program_authorizations.delivery_mode IS 'class=internal';

--
-- Name: COLUMN program_authorizations.awarding_body; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.program_authorizations.awarding_body IS 'class=internal';

--
-- Name: COLUMN program_authorizations.qualification_level; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.program_authorizations.qualification_level IS 'class=internal';

--
-- Name: COLUMN program_authorizations.accreditation_scope; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.program_authorizations.accreditation_scope IS 'class=internal';

--
-- Name: COLUMN program_authorizations.assessment_rules; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.program_authorizations.assessment_rules IS 'class=internal';

--
-- Name: COLUMN program_authorizations.recognition_notes; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.program_authorizations.recognition_notes IS 'class=internal';

--
-- Name: COLUMN program_authorizations.valid_from; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.program_authorizations.valid_from IS 'class=internal';

--
-- Name: COLUMN program_authorizations.valid_to; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.program_authorizations.valid_to IS 'class=internal';

--
-- Name: COLUMN program_authorizations.approved_by; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.program_authorizations.approved_by IS 'class=internal';

--
-- Name: COLUMN program_authorizations.approval_ref; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.program_authorizations.approval_ref IS 'class=internal';

--
-- Name: COLUMN program_authorizations.created_at; Type: COMMENT; Schema: compliance; Owner: app_migrator
--

COMMENT ON COLUMN compliance.program_authorizations.created_at IS 'class=internal';

--
-- Name: accounts; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.accounts (
    id uuid DEFAULT app.uuidv7() NOT NULL,
    person_id uuid NOT NULL,
    idp_issuer text NOT NULL,
    idp_subject text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    tokens_revoked_before timestamp with time zone,
    row_version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT accounts_issuer_format CHECK ((idp_issuer ~ '^https?://[^[:space:][:cntrl:]]{1,250}$'::text)),
    CONSTRAINT accounts_row_version_positive CHECK ((row_version > 0)),
    CONSTRAINT accounts_status_known CHECK ((status = ANY (ARRAY['active'::text, 'locked'::text, 'closed'::text]))),
    CONSTRAINT accounts_subject_format CHECK ((idp_subject ~ '^[A-Za-z0-9_.:-]{1,128}$'::text))
);

ALTER TABLE ONLY core.accounts FORCE ROW LEVEL SECURITY;

ALTER TABLE core.accounts OWNER TO app_migrator;

--
-- Name: TABLE accounts; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.accounts IS 'Keycloak identities of a person (4.2). Status and cut-off read on every request (IDN-4).';

--
-- Name: COLUMN accounts.id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.accounts.id IS 'class=internal';

--
-- Name: COLUMN accounts.person_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.accounts.person_id IS 'class=internal';

--
-- Name: COLUMN accounts.idp_issuer; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.accounts.idp_issuer IS 'class=internal';

--
-- Name: COLUMN accounts.idp_subject; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.accounts.idp_subject IS 'class=internal';

--
-- Name: COLUMN accounts.status; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.accounts.status IS 'class=internal';

--
-- Name: COLUMN accounts.tokens_revoked_before; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.accounts.tokens_revoked_before IS 'class=internal';

--
-- Name: COLUMN accounts.row_version; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.accounts.row_version IS 'class=internal';

--
-- Name: COLUMN accounts.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.accounts.created_at IS 'class=internal';

--
-- Name: COLUMN accounts.updated_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.accounts.updated_at IS 'class=internal';

--
-- Name: authz_sync_runs; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.authz_sync_runs (
    id uuid DEFAULT app.uuidv7() NOT NULL,
    started_at timestamp with time zone NOT NULL,
    finished_at timestamp with time zone NOT NULL,
    expected_tuples bigint NOT NULL,
    missing bigint NOT NULL,
    extra bigint NOT NULL,
    repaired bigint NOT NULL,
    skipped bigint DEFAULT 0 NOT NULL,
    status text NOT NULL,
    error_code text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT authz_sync_runs_error_code_format CHECK ((error_code ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT authz_sync_runs_expected_nonneg CHECK ((expected_tuples >= 0)),
    CONSTRAINT authz_sync_runs_extra_nonneg CHECK ((extra >= 0)),
    CONSTRAINT authz_sync_runs_missing_nonneg CHECK ((missing >= 0)),
    CONSTRAINT authz_sync_runs_period CHECK ((finished_at >= started_at)),
    CONSTRAINT authz_sync_runs_repaired_nonneg CHECK ((repaired >= 0)),
    CONSTRAINT authz_sync_runs_skipped_nonneg CHECK ((skipped >= 0)),
    CONSTRAINT authz_sync_runs_status_known CHECK ((status = ANY (ARRAY['in_sync'::text, 'repaired'::text, 'failed'::text]))),
    CONSTRAINT authz_sync_runs_status_matches CHECK ((((status = 'in_sync'::text) AND (missing = 0) AND (extra = 0) AND (error_code IS NULL)) OR ((status = 'repaired'::text) AND ((missing + extra) > 0) AND (error_code IS NULL)) OR ((status = 'failed'::text) AND (error_code IS NOT NULL))))
);

ALTER TABLE ONLY core.authz_sync_runs FORCE ROW LEVEL SECURITY;

ALTER TABLE core.authz_sync_runs OWNER TO app_migrator;

--
-- Name: TABLE authz_sync_runs; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.authz_sync_runs IS 'Hourly OpenFGA drift check runs (D16): counts and a status code only.';

--
-- Name: COLUMN authz_sync_runs.id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.authz_sync_runs.id IS 'class=internal';

--
-- Name: COLUMN authz_sync_runs.started_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.authz_sync_runs.started_at IS 'class=internal';

--
-- Name: COLUMN authz_sync_runs.finished_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.authz_sync_runs.finished_at IS 'class=internal';

--
-- Name: COLUMN authz_sync_runs.expected_tuples; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.authz_sync_runs.expected_tuples IS 'class=internal';

--
-- Name: COLUMN authz_sync_runs.missing; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.authz_sync_runs.missing IS 'class=internal';

--
-- Name: COLUMN authz_sync_runs.extra; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.authz_sync_runs.extra IS 'class=internal';

--
-- Name: COLUMN authz_sync_runs.repaired; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.authz_sync_runs.repaired IS 'class=internal';

--
-- Name: COLUMN authz_sync_runs.skipped; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.authz_sync_runs.skipped IS 'class=internal';

--
-- Name: COLUMN authz_sync_runs.status; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.authz_sync_runs.status IS 'class=internal';

--
-- Name: COLUMN authz_sync_runs.error_code; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.authz_sync_runs.error_code IS 'class=internal';

--
-- Name: COLUMN authz_sync_runs.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.authz_sync_runs.created_at IS 'class=internal';

--
-- Name: files; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.files (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    purpose text NOT NULL,
    module text NOT NULL,
    owner_person_id uuid,
    s3_key text GENERATED ALWAYS AS ((((
CASE
    WHEN (classification = 'sensitive'::text) THEN 'sensitive/'::text
    ELSE 'tenants/'::text
END || (tenant_id)::text) || '/files/'::text) || (id)::text)) STORED NOT NULL,
    s3_version_id text,
    sha256 bytea NOT NULL,
    size_bytes bigint NOT NULL,
    content_type text NOT NULL,
    classification text NOT NULL,
    retention_category text NOT NULL,
    status text DEFAULT 'awaiting_upload'::text NOT NULL,
    scan_status text DEFAULT 'pending'::text NOT NULL,
    rejection_reason text,
    uploaded_by uuid NOT NULL,
    upload_expires_at timestamp with time zone NOT NULL,
    uploaded_at timestamp with time zone,
    scanned_at timestamp with time zone,
    row_version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT files_available_needs_clean_version CHECK (((status <> 'available'::text) OR ((scan_status = 'clean'::text) AND (s3_version_id IS NOT NULL) AND (scanned_at IS NOT NULL)))),
    CONSTRAINT files_classification_known CHECK ((classification = ANY (ARRAY['public'::text, 'internal'::text, 'confidential'::text, 'sensitive'::text]))),
    CONSTRAINT files_content_type_known CHECK ((content_type = ANY (ARRAY['application/pdf'::text, 'image/png'::text, 'image/jpeg'::text]))),
    CONSTRAINT files_infected_is_rejected CHECK (((scan_status <> 'infected'::text) OR ((status = 'rejected'::text) AND (rejection_reason = 'infected'::text)))),
    CONSTRAINT files_module_format CHECK ((module ~ '^[a-z][a-z0-9_]{0,31}$'::text)),
    CONSTRAINT files_purpose_format CHECK ((purpose ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]{0,62}$'::text)),
    CONSTRAINT files_rejected_has_reason CHECK (((status = 'rejected'::text) = (rejection_reason IS NOT NULL))),
    CONSTRAINT files_rejection_reason_known CHECK ((rejection_reason = ANY (ARRAY['object_missing'::text, 'size_mismatch'::text, 'checksum_mismatch'::text, 'infected'::text, 'scan_failed'::text, 'type_mismatch'::text]))),
    CONSTRAINT files_retention_category_format CHECK ((retention_category ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT files_row_version_positive CHECK ((row_version > 0)),
    CONSTRAINT files_scan_status_known CHECK ((scan_status = ANY (ARRAY['pending'::text, 'clean'::text, 'infected'::text, 'error'::text]))),
    CONSTRAINT files_sha256_size CHECK ((length(sha256) = 32)),
    CONSTRAINT files_size_range CHECK (((size_bytes >= 1) AND (size_bytes <= 104857600))),
    CONSTRAINT files_status_known CHECK ((status = ANY (ARRAY['awaiting_upload'::text, 'uploaded'::text, 'available'::text, 'rejected'::text]))),
    CONSTRAINT files_upload_window CHECK (((upload_expires_at > created_at) AND (upload_expires_at <= (created_at + '00:15:00'::interval)))),
    CONSTRAINT files_uploaded_at_set CHECK (((status = 'awaiting_upload'::text) = (uploaded_at IS NULL))),
    CONSTRAINT files_version_format CHECK (((s3_version_id ~ '^[A-Za-z0-9._+/=-]+$'::text) AND (length(s3_version_id) <= 1024) AND (s3_version_id <> 'null'::text)))
);

ALTER TABLE ONLY core.files FORCE ROW LEVEL SECURITY;

ALTER TABLE core.files OWNER TO app_migrator;

--
-- Name: TABLE files; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.files IS 'Human-managed documents in S3 (data model 2.2; D11): key, version, hash, type, classification, scan result. Not for AI payloads.';

--
-- Name: COLUMN files.tenant_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.tenant_id IS 'class=internal';

--
-- Name: COLUMN files.id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.id IS 'class=internal';

--
-- Name: COLUMN files.purpose; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.purpose IS 'class=internal';

--
-- Name: COLUMN files.module; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.module IS 'class=internal';

--
-- Name: COLUMN files.owner_person_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.owner_person_id IS 'class=internal';

--
-- Name: COLUMN files.s3_key; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.s3_key IS 'class=internal';

--
-- Name: COLUMN files.s3_version_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.s3_version_id IS 'class=internal';

--
-- Name: COLUMN files.sha256; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.sha256 IS 'class=internal';

--
-- Name: COLUMN files.size_bytes; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.size_bytes IS 'class=internal';

--
-- Name: COLUMN files.content_type; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.content_type IS 'class=internal';

--
-- Name: COLUMN files.classification; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.classification IS 'class=internal';

--
-- Name: COLUMN files.retention_category; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.retention_category IS 'class=internal';

--
-- Name: COLUMN files.status; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.status IS 'class=internal';

--
-- Name: COLUMN files.scan_status; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.scan_status IS 'class=internal';

--
-- Name: COLUMN files.rejection_reason; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.rejection_reason IS 'class=internal';

--
-- Name: COLUMN files.uploaded_by; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.uploaded_by IS 'class=internal';

--
-- Name: COLUMN files.upload_expires_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.upload_expires_at IS 'class=internal';

--
-- Name: COLUMN files.uploaded_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.uploaded_at IS 'class=internal';

--
-- Name: COLUMN files.scanned_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.scanned_at IS 'class=internal';

--
-- Name: COLUMN files.row_version; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.row_version IS 'class=internal';

--
-- Name: COLUMN files.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.created_at IS 'class=internal';

--
-- Name: COLUMN files.updated_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.files.updated_at IS 'class=internal';

--
-- Name: idempotency_keys; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.idempotency_keys (
    tenant_id uuid NOT NULL,
    principal_id uuid NOT NULL,
    key text NOT NULL,
    route text NOT NULL,
    request_hash bytea NOT NULL,
    status_code smallint NOT NULL,
    resource_type text,
    resource_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone DEFAULT (now() + '24:00:00'::interval) NOT NULL,
    CONSTRAINT idempotency_keys_hash_size CHECK ((length(request_hash) = 32)),
    CONSTRAINT idempotency_keys_key_format CHECK ((key ~ '^[A-Za-z0-9_.:-]{8,128}$'::text)),
    CONSTRAINT idempotency_keys_resource_pair CHECK (((resource_type IS NULL) = (resource_id IS NULL))),
    CONSTRAINT idempotency_keys_resource_type_format CHECK ((resource_type ~ '^[a-z][a-z0-9_.]{0,63}$'::text)),
    CONSTRAINT idempotency_keys_retention CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '7 days'::interval)))),
    CONSTRAINT idempotency_keys_route_format CHECK ((route ~ '^(POST|PUT|PATCH|DELETE) /[A-Za-z0-9_/:{}.-]{0,199}$'::text)),
    CONSTRAINT idempotency_keys_status_success CHECK (((status_code >= 200) AND (status_code <= 299)))
);

ALTER TABLE ONLY core.idempotency_keys FORCE ROW LEVEL SECURITY;

ALTER TABLE core.idempotency_keys OWNER TO app_migrator;

--
-- Name: TABLE idempotency_keys; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.idempotency_keys IS 'Idempotency keys of core routes, scoped by (tenant, principal, key), with the request hash and result; no response body (D13, SRS §19).';

--
-- Name: COLUMN idempotency_keys.tenant_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.idempotency_keys.tenant_id IS 'class=internal';

--
-- Name: COLUMN idempotency_keys.principal_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.idempotency_keys.principal_id IS 'class=internal';

--
-- Name: COLUMN idempotency_keys.key; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.idempotency_keys.key IS 'class=internal';

--
-- Name: COLUMN idempotency_keys.route; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.idempotency_keys.route IS 'class=internal';

--
-- Name: COLUMN idempotency_keys.request_hash; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.idempotency_keys.request_hash IS 'class=internal';

--
-- Name: COLUMN idempotency_keys.status_code; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.idempotency_keys.status_code IS 'class=internal';

--
-- Name: COLUMN idempotency_keys.resource_type; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.idempotency_keys.resource_type IS 'class=internal';

--
-- Name: COLUMN idempotency_keys.resource_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.idempotency_keys.resource_id IS 'class=internal';

--
-- Name: COLUMN idempotency_keys.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.idempotency_keys.created_at IS 'class=internal';

--
-- Name: COLUMN idempotency_keys.expires_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.idempotency_keys.expires_at IS 'class=internal';

--
-- Name: invitations; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.invitations (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    kind text NOT NULL,
    title text,
    email_hmac bytea NOT NULL,
    email_hmac_key_version integer NOT NULL,
    token_sha256 bytea NOT NULL,
    invited_by uuid NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    accepted_at timestamp with time zone,
    accepted_person_id uuid,
    row_version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT invitations_accepted_fields CHECK ((((status = 'accepted'::text) = (accepted_at IS NOT NULL)) AND ((accepted_at IS NULL) = (accepted_person_id IS NULL)))),
    CONSTRAINT invitations_email_hmac_size CHECK ((length(email_hmac) = 32)),
    CONSTRAINT invitations_expiry CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '7 days'::interval)))),
    CONSTRAINT invitations_key_version_positive CHECK ((email_hmac_key_version >= 1)),
    CONSTRAINT invitations_kind_known CHECK ((kind = ANY (ARRAY['staff'::text, 'contractor'::text, 'owner'::text]))),
    CONSTRAINT invitations_row_version_positive CHECK ((row_version > 0)),
    CONSTRAINT invitations_status_known CHECK ((status = ANY (ARRAY['pending'::text, 'accepted'::text, 'revoked'::text, 'expired'::text]))),
    CONSTRAINT invitations_title_shape CHECK ((((char_length(title) >= 1) AND (char_length(title) <= 200)) AND (title !~ '[[:cntrl:]]'::text))),
    CONSTRAINT invitations_token_size CHECK ((length(token_sha256) = 32))
);

ALTER TABLE ONLY core.invitations FORCE ROW LEVEL SECURITY;

ALTER TABLE core.invitations OWNER TO app_migrator;

--
-- Name: TABLE invitations; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.invitations IS 'Invitations to join a tenant as staff (D3). Written only by fn_core_memberships functions.';

--
-- Name: COLUMN invitations.tenant_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.invitations.tenant_id IS 'class=internal';

--
-- Name: COLUMN invitations.id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.invitations.id IS 'class=internal';

--
-- Name: COLUMN invitations.kind; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.invitations.kind IS 'class=internal';

--
-- Name: COLUMN invitations.title; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.invitations.title IS 'class=internal';

--
-- Name: COLUMN invitations.email_hmac; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.invitations.email_hmac IS 'class=confidential; keyed HMAC blind index, key outside the database';

--
-- Name: COLUMN invitations.email_hmac_key_version; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.invitations.email_hmac_key_version IS 'class=internal';

--
-- Name: COLUMN invitations.token_sha256; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.invitations.token_sha256 IS 'class=confidential; hash of a one-time token';

--
-- Name: COLUMN invitations.invited_by; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.invitations.invited_by IS 'class=internal';

--
-- Name: COLUMN invitations.expires_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.invitations.expires_at IS 'class=internal';

--
-- Name: COLUMN invitations.status; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.invitations.status IS 'class=internal';

--
-- Name: COLUMN invitations.accepted_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.invitations.accepted_at IS 'class=internal';

--
-- Name: COLUMN invitations.accepted_person_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.invitations.accepted_person_id IS 'class=internal';

--
-- Name: COLUMN invitations.row_version; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.invitations.row_version IS 'class=internal';

--
-- Name: COLUMN invitations.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.invitations.created_at IS 'class=internal';

--
-- Name: COLUMN invitations.updated_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.invitations.updated_at IS 'class=internal';

--
-- Name: offboarding_requests; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.offboarding_requests (
    id uuid DEFAULT app.uuidv7() NOT NULL,
    person_id uuid NOT NULL,
    actor_person_id uuid NOT NULL,
    reason_code text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    consumed_xid xid8,
    consumed_at timestamp with time zone,
    published_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT offboarding_requests_consumed CHECK (((status = 'consumed'::text) = ((consumed_xid IS NOT NULL) AND (consumed_at IS NOT NULL)))),
    CONSTRAINT offboarding_requests_reason_format CHECK ((reason_code ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT offboarding_requests_status_known CHECK ((status = ANY (ARRAY['pending'::text, 'consumed'::text])))
);

ALTER TABLE core.offboarding_requests OWNER TO app_migrator;

--
-- Name: TABLE offboarding_requests; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.offboarding_requests IS 'Offboarding asked by an administrator (OPS-05, R2-S3): the authority of the worker job. Written only by fn_core_identity functions.';

--
-- Name: COLUMN offboarding_requests.id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.offboarding_requests.id IS 'class=internal';

--
-- Name: COLUMN offboarding_requests.person_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.offboarding_requests.person_id IS 'class=internal';

--
-- Name: COLUMN offboarding_requests.actor_person_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.offboarding_requests.actor_person_id IS 'class=internal';

--
-- Name: COLUMN offboarding_requests.reason_code; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.offboarding_requests.reason_code IS 'class=internal';

--
-- Name: COLUMN offboarding_requests.status; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.offboarding_requests.status IS 'class=internal';

--
-- Name: COLUMN offboarding_requests.consumed_xid; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.offboarding_requests.consumed_xid IS 'class=internal';

--
-- Name: COLUMN offboarding_requests.consumed_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.offboarding_requests.consumed_at IS 'class=internal';

--
-- Name: COLUMN offboarding_requests.published_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.offboarding_requests.published_at IS 'class=internal';

--
-- Name: COLUMN offboarding_requests.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.offboarding_requests.created_at IS 'class=internal';

--
-- Name: outbox; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.outbox (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    writer_xid xid8 DEFAULT pg_current_xact_id() NOT NULL,
    actor_type text NOT NULL,
    actor_id uuid,
    event_type text NOT NULL,
    schema_version bigint DEFAULT 1 NOT NULL,
    aggregate_type text NOT NULL,
    aggregate_id uuid NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    correlation_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT outbox_actor_id_present CHECK (((actor_type = 'system'::text) OR (actor_id IS NOT NULL))),
    CONSTRAINT outbox_actor_type_known CHECK ((actor_type = ANY (ARRAY['person'::text, 'service'::text, 'agent'::text, 'system'::text]))),
    CONSTRAINT outbox_aggregate_type_format CHECK ((aggregate_type ~ '^[a-z][a-z0-9_.]{0,63}$'::text)),
    CONSTRAINT outbox_event_type_format CHECK ((event_type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,5}$'::text)),
    CONSTRAINT outbox_payload_size CHECK ((pg_column_size(payload) <= 4096)),
    CONSTRAINT outbox_schema_version_positive CHECK ((schema_version >= 1))
)
PARTITION BY RANGE (id);

ALTER TABLE ONLY core.outbox FORCE ROW LEVEL SECURITY;

ALTER TABLE core.outbox OWNER TO app_migrator;

--
-- Name: TABLE outbox; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.outbox IS 'Thin domain events of the core module, written in the business transaction and relayed in xid8 horizon order (D13).';

--
-- Name: COLUMN outbox.tenant_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.outbox.tenant_id IS 'class=internal';

--
-- Name: COLUMN outbox.id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.outbox.id IS 'class=internal';

--
-- Name: COLUMN outbox.writer_xid; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.outbox.writer_xid IS 'class=internal';

--
-- Name: COLUMN outbox.actor_type; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.outbox.actor_type IS 'class=internal';

--
-- Name: COLUMN outbox.actor_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.outbox.actor_id IS 'class=internal';

--
-- Name: COLUMN outbox.event_type; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.outbox.event_type IS 'class=internal';

--
-- Name: COLUMN outbox.schema_version; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.outbox.schema_version IS 'class=internal';

--
-- Name: COLUMN outbox.aggregate_type; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.outbox.aggregate_type IS 'class=internal';

--
-- Name: COLUMN outbox.aggregate_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.outbox.aggregate_id IS 'class=internal';

--
-- Name: COLUMN outbox.payload; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.outbox.payload IS 'class=internal; IDs and codes only (D13)';

--
-- Name: COLUMN outbox.correlation_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.outbox.correlation_id IS 'class=internal';

--
-- Name: COLUMN outbox.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.outbox.created_at IS 'class=internal';

--
-- Name: outbox_relay_state; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.outbox_relay_state (
    relay_name text NOT NULL,
    last_xid xid8 NOT NULL,
    last_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT outbox_relay_state_name_format CHECK ((relay_name ~ '^[a-z][a-z0-9_.-]{0,62}$'::text))
);

ALTER TABLE core.outbox_relay_state OWNER TO app_migrator;

--
-- Name: TABLE outbox_relay_state; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.outbox_relay_state IS 'The cursor (last_xid, last_id) of each relay of core.outbox; partition drops check it (D10, D13).';

--
-- Name: COLUMN outbox_relay_state.relay_name; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.outbox_relay_state.relay_name IS 'class=internal';

--
-- Name: COLUMN outbox_relay_state.last_xid; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.outbox_relay_state.last_xid IS 'class=internal';

--
-- Name: COLUMN outbox_relay_state.last_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.outbox_relay_state.last_id IS 'class=internal';

--
-- Name: COLUMN outbox_relay_state.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.outbox_relay_state.created_at IS 'class=internal';

--
-- Name: COLUMN outbox_relay_state.updated_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.outbox_relay_state.updated_at IS 'class=internal';

--
-- Name: permissions; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.permissions (
    code text NOT NULL,
    module text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    is_sensitive boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT permissions_code_format CHECK ((code ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$'::text)),
    CONSTRAINT permissions_description_shape CHECK ((char_length(description) <= 2000)),
    CONSTRAINT permissions_module_format CHECK ((module ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT permissions_module_prefix CHECK ((split_part(code, '.'::text, 1) = module))
);

ALTER TABLE core.permissions OWNER TO app_migrator;

--
-- Name: TABLE permissions; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.permissions IS 'Permission codes module.resource.action (D16, kind R), defined in code next to the endpoints.';

--
-- Name: COLUMN permissions.code; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.permissions.code IS 'class=public';

--
-- Name: COLUMN permissions.module; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.permissions.module IS 'class=public';

--
-- Name: COLUMN permissions.description; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.permissions.description IS 'class=public';

--
-- Name: COLUMN permissions.is_sensitive; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.permissions.is_sensitive IS 'class=internal';

--
-- Name: COLUMN permissions.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.permissions.created_at IS 'class=internal';

--
-- Name: person_pii; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.person_pii (
    person_id uuid NOT NULL,
    dek_id uuid NOT NULL,
    given_name_enc bytea,
    family_name_enc bytea,
    preferred_name_enc bytea,
    date_of_birth_enc bytea,
    email_enc bytea,
    email_hmac bytea,
    email_verified_at timestamp with time zone,
    phone_enc bytea,
    phone_hmac bytea,
    address_enc bytea,
    emergency_contact_enc bytea,
    nationality_code text,
    hmac_key_version integer NOT NULL,
    row_version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT person_pii_address_envelope CHECK (((substr(address_enc, 1, 4) = '\x49564501'::bytea) AND ((length(address_enc) >= 32) AND (length(address_enc) <= 8192)))),
    CONSTRAINT person_pii_date_of_birth_envelope CHECK (((substr(date_of_birth_enc, 1, 4) = '\x49564501'::bytea) AND ((length(date_of_birth_enc) >= 32) AND (length(date_of_birth_enc) <= 4096)))),
    CONSTRAINT person_pii_email_envelope CHECK (((substr(email_enc, 1, 4) = '\x49564501'::bytea) AND ((length(email_enc) >= 32) AND (length(email_enc) <= 4096)))),
    CONSTRAINT person_pii_email_hmac_size CHECK ((length(email_hmac) = 32)),
    CONSTRAINT person_pii_email_pair CHECK (((email_hmac IS NULL) OR (email_enc IS NOT NULL))),
    CONSTRAINT person_pii_emergency_contact_envelope CHECK (((substr(emergency_contact_enc, 1, 4) = '\x49564501'::bytea) AND ((length(emergency_contact_enc) >= 32) AND (length(emergency_contact_enc) <= 8192)))),
    CONSTRAINT person_pii_family_name_envelope CHECK (((substr(family_name_enc, 1, 4) = '\x49564501'::bytea) AND ((length(family_name_enc) >= 32) AND (length(family_name_enc) <= 4096)))),
    CONSTRAINT person_pii_given_name_envelope CHECK (((substr(given_name_enc, 1, 4) = '\x49564501'::bytea) AND ((length(given_name_enc) >= 32) AND (length(given_name_enc) <= 4096)))),
    CONSTRAINT person_pii_key_version_positive CHECK ((hmac_key_version >= 1)),
    CONSTRAINT person_pii_nationality_format CHECK ((nationality_code ~ '^[A-Z]{2}$'::text)),
    CONSTRAINT person_pii_phone_envelope CHECK (((substr(phone_enc, 1, 4) = '\x49564501'::bytea) AND ((length(phone_enc) >= 32) AND (length(phone_enc) <= 4096)))),
    CONSTRAINT person_pii_phone_hmac_size CHECK ((length(phone_hmac) = 32)),
    CONSTRAINT person_pii_phone_pair CHECK (((phone_hmac IS NULL) OR (phone_enc IS NOT NULL))),
    CONSTRAINT person_pii_preferred_name_envelope CHECK (((substr(preferred_name_enc, 1, 4) = '\x49564501'::bytea) AND ((length(preferred_name_enc) >= 32) AND (length(preferred_name_enc) <= 4096)))),
    CONSTRAINT person_pii_row_version_positive CHECK ((row_version > 0)),
    CONSTRAINT person_pii_verified_needs_email CHECK (((email_verified_at IS NULL) OR (email_hmac IS NOT NULL)))
);

ALTER TABLE ONLY core.person_pii FORCE ROW LEVEL SECURITY;

ALTER TABLE core.person_pii OWNER TO app_migrator;

--
-- Name: TABLE person_pii; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.person_pii IS 'The one record of a person''s personal data, encrypted per person (D14).';

--
-- Name: COLUMN person_pii.person_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_pii.person_id IS 'class=internal';

--
-- Name: COLUMN person_pii.dek_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_pii.dek_id IS 'class=internal';

--
-- Name: COLUMN person_pii.given_name_enc; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_pii.given_name_enc IS 'class=pii; ciphertext under the person key';

--
-- Name: COLUMN person_pii.family_name_enc; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_pii.family_name_enc IS 'class=pii; ciphertext under the person key';

--
-- Name: COLUMN person_pii.preferred_name_enc; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_pii.preferred_name_enc IS 'class=pii; ciphertext under the person key';

--
-- Name: COLUMN person_pii.date_of_birth_enc; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_pii.date_of_birth_enc IS 'class=pii; ciphertext under the person key';

--
-- Name: COLUMN person_pii.email_enc; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_pii.email_enc IS 'class=pii; ciphertext under the person key';

--
-- Name: COLUMN person_pii.email_hmac; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_pii.email_hmac IS 'class=confidential; keyed HMAC blind index, key outside the database';

--
-- Name: COLUMN person_pii.email_verified_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_pii.email_verified_at IS 'class=internal';

--
-- Name: COLUMN person_pii.phone_enc; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_pii.phone_enc IS 'class=pii; ciphertext under the person key';

--
-- Name: COLUMN person_pii.phone_hmac; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_pii.phone_hmac IS 'class=confidential; keyed HMAC blind index, key outside the database';

--
-- Name: COLUMN person_pii.address_enc; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_pii.address_enc IS 'class=pii; ciphertext under the person key';

--
-- Name: COLUMN person_pii.emergency_contact_enc; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_pii.emergency_contact_enc IS 'class=pii; ciphertext under the person key';

--
-- Name: COLUMN person_pii.nationality_code; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_pii.nationality_code IS 'class=pii';

--
-- Name: COLUMN person_pii.hmac_key_version; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_pii.hmac_key_version IS 'class=internal';

--
-- Name: COLUMN person_pii.row_version; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_pii.row_version IS 'class=internal';

--
-- Name: COLUMN person_pii.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_pii.created_at IS 'class=internal';

--
-- Name: COLUMN person_pii.updated_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_pii.updated_at IS 'class=internal';

--
-- Name: person_tenant_links; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.person_tenant_links (
    tenant_id uuid NOT NULL,
    person_id uuid NOT NULL,
    reason text NOT NULL,
    source_ref_id uuid NOT NULL,
    source_event_id uuid,
    valid_from timestamp with time zone NOT NULL,
    valid_to timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT person_tenant_links_event_by_reason CHECK (((reason = 'staff'::text) = (source_event_id IS NULL))),
    CONSTRAINT person_tenant_links_reason_known CHECK ((reason = ANY (ARRAY['staff'::text, 'student'::text, 'applicant'::text, 'guardian'::text]))),
    CONSTRAINT person_tenant_links_valid_range CHECK (((valid_to IS NULL) OR (valid_to > valid_from)))
);

ALTER TABLE ONLY core.person_tenant_links FORCE ROW LEVEL SECURITY;

ALTER TABLE core.person_tenant_links OWNER TO app_migrator;

--
-- Name: TABLE person_tenant_links; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.person_tenant_links IS 'Personal-data scope (D14), a projection. Scope-defining: written only by core.apply_person_link().';

--
-- Name: COLUMN person_tenant_links.tenant_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_tenant_links.tenant_id IS 'class=internal';

--
-- Name: COLUMN person_tenant_links.person_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_tenant_links.person_id IS 'class=internal';

--
-- Name: COLUMN person_tenant_links.reason; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_tenant_links.reason IS 'class=internal';

--
-- Name: COLUMN person_tenant_links.source_ref_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_tenant_links.source_ref_id IS 'class=internal';

--
-- Name: COLUMN person_tenant_links.source_event_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_tenant_links.source_event_id IS 'class=internal';

--
-- Name: COLUMN person_tenant_links.valid_from; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_tenant_links.valid_from IS 'class=internal';

--
-- Name: COLUMN person_tenant_links.valid_to; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_tenant_links.valid_to IS 'class=internal';

--
-- Name: COLUMN person_tenant_links.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.person_tenant_links.created_at IS 'class=internal';

--
-- Name: persons; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.persons (
    id uuid DEFAULT app.uuidv7() NOT NULL,
    identity_hmac bytea,
    identity_hmac_key_version integer,
    status text DEFAULT 'active'::text NOT NULL,
    erased_at timestamp with time zone,
    row_version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT persons_erased CHECK ((((status = 'erased'::text) = (erased_at IS NOT NULL)) AND ((status <> 'erased'::text) OR (identity_hmac IS NULL)))),
    CONSTRAINT persons_identity_hmac_size CHECK ((length(identity_hmac) = 32)),
    CONSTRAINT persons_identity_key_version_positive CHECK ((identity_hmac_key_version >= 1)),
    CONSTRAINT persons_identity_pair CHECK (((identity_hmac IS NULL) = (identity_hmac_key_version IS NULL))),
    CONSTRAINT persons_row_version_positive CHECK ((row_version > 0)),
    CONSTRAINT persons_status_known CHECK ((status = ANY (ARRAY['active'::text, 'deceased'::text, 'erased'::text])))
);

ALTER TABLE ONLY core.persons FORCE ROW LEVEL SECURITY;

ALTER TABLE core.persons OWNER TO app_migrator;

--
-- Name: TABLE persons; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.persons IS 'One row per human being, no names (D14). Written only by fn_core_memberships functions.';

--
-- Name: COLUMN persons.id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.persons.id IS 'class=internal';

--
-- Name: COLUMN persons.identity_hmac; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.persons.identity_hmac IS 'class=confidential; keyed HMAC, key outside the database';

--
-- Name: COLUMN persons.identity_hmac_key_version; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.persons.identity_hmac_key_version IS 'class=internal';

--
-- Name: COLUMN persons.status; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.persons.status IS 'class=internal';

--
-- Name: COLUMN persons.erased_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.persons.erased_at IS 'class=internal';

--
-- Name: COLUMN persons.row_version; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.persons.row_version IS 'class=internal';

--
-- Name: COLUMN persons.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.persons.created_at IS 'class=internal';

--
-- Name: COLUMN persons.updated_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.persons.updated_at IS 'class=internal';

--
-- Name: privileged_removal_alerts; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.privileged_removal_alerts (
    id uuid DEFAULT app.uuidv7() NOT NULL,
    request_id uuid NOT NULL,
    recipient_person_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE core.privileged_removal_alerts OWNER TO app_migrator;

--
-- Name: TABLE privileged_removal_alerts; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.privileged_removal_alerts IS 'One alert per security auditor and removal request (Milestone 1 task 4); written only by fn_core_identity.';

--
-- Name: COLUMN privileged_removal_alerts.id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.privileged_removal_alerts.id IS 'class=internal';

--
-- Name: COLUMN privileged_removal_alerts.request_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.privileged_removal_alerts.request_id IS 'class=internal';

--
-- Name: COLUMN privileged_removal_alerts.recipient_person_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.privileged_removal_alerts.recipient_person_id IS 'class=internal';

--
-- Name: COLUMN privileged_removal_alerts.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.privileged_removal_alerts.created_at IS 'class=internal';

--
-- Name: refdata_sync_runs; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.refdata_sync_runs (
    id uuid DEFAULT app.uuidv7() NOT NULL,
    checksum text NOT NULL,
    status text NOT NULL,
    inserted bigint NOT NULL,
    updated bigint NOT NULL,
    deleted bigint NOT NULL,
    includes_fixtures boolean NOT NULL,
    started_at timestamp with time zone NOT NULL,
    finished_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT refdata_sync_runs_checksum_format CHECK ((checksum ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT refdata_sync_runs_deleted_range CHECK ((deleted >= 0)),
    CONSTRAINT refdata_sync_runs_inserted_range CHECK ((inserted >= 0)),
    CONSTRAINT refdata_sync_runs_status_known CHECK ((status = ANY (ARRAY['applied'::text, 'failed'::text]))),
    CONSTRAINT refdata_sync_runs_updated_range CHECK ((updated >= 0))
);

ALTER TABLE core.refdata_sync_runs OWNER TO app_migrator;

--
-- Name: TABLE refdata_sync_runs; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.refdata_sync_runs IS 'One row per reference-data apply (task 1, D23): the checksum of the files and the change counts.';

--
-- Name: COLUMN refdata_sync_runs.id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.refdata_sync_runs.id IS 'class=internal';

--
-- Name: COLUMN refdata_sync_runs.checksum; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.refdata_sync_runs.checksum IS 'class=internal';

--
-- Name: COLUMN refdata_sync_runs.status; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.refdata_sync_runs.status IS 'class=internal';

--
-- Name: COLUMN refdata_sync_runs.inserted; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.refdata_sync_runs.inserted IS 'class=internal';

--
-- Name: COLUMN refdata_sync_runs.updated; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.refdata_sync_runs.updated IS 'class=internal';

--
-- Name: COLUMN refdata_sync_runs.deleted; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.refdata_sync_runs.deleted IS 'class=internal';

--
-- Name: COLUMN refdata_sync_runs.includes_fixtures; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.refdata_sync_runs.includes_fixtures IS 'class=internal';

--
-- Name: COLUMN refdata_sync_runs.started_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.refdata_sync_runs.started_at IS 'class=internal';

--
-- Name: COLUMN refdata_sync_runs.finished_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.refdata_sync_runs.finished_at IS 'class=internal';

--
-- Name: COLUMN refdata_sync_runs.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.refdata_sync_runs.created_at IS 'class=internal';

--
-- Name: service_principals; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.service_principals (
    id uuid DEFAULT app.uuidv7() NOT NULL,
    code text NOT NULL,
    kind text NOT NULL,
    db_role text,
    owner_team text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    idp_client_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT service_principals_client_format CHECK ((idp_client_id ~ '^[a-z][a-z0-9_-]{0,63}$'::text)),
    CONSTRAINT service_principals_code_format CHECK ((code ~ '^[a-z][a-z0-9_-]{0,63}$'::text)),
    CONSTRAINT service_principals_db_role_format CHECK ((db_role ~ '^app_[a-z_]{1,60}$'::text)),
    CONSTRAINT service_principals_kind_known CHECK ((kind = ANY (ARRAY['service'::text, 'agent_runtime'::text, 'job'::text]))),
    CONSTRAINT service_principals_owner_format CHECK ((owner_team ~ '^[a-z][a-z0-9_-]{0,63}$'::text)),
    CONSTRAINT service_principals_status_known CHECK ((status = ANY (ARRAY['active'::text, 'disabled'::text])))
);

ALTER TABLE core.service_principals OWNER TO app_migrator;

--
-- Name: TABLE service_principals; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.service_principals IS 'Services, agent runtimes and jobs (4.1): the audit actor of non-person callers.';

--
-- Name: COLUMN service_principals.id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.service_principals.id IS 'class=internal';

--
-- Name: COLUMN service_principals.code; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.service_principals.code IS 'class=internal';

--
-- Name: COLUMN service_principals.kind; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.service_principals.kind IS 'class=internal';

--
-- Name: COLUMN service_principals.db_role; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.service_principals.db_role IS 'class=internal';

--
-- Name: COLUMN service_principals.owner_team; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.service_principals.owner_team IS 'class=internal';

--
-- Name: COLUMN service_principals.status; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.service_principals.status IS 'class=internal';

--
-- Name: COLUMN service_principals.idp_client_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.service_principals.idp_client_id IS 'class=internal';

--
-- Name: COLUMN service_principals.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.service_principals.created_at IS 'class=internal';

--
-- Name: COLUMN service_principals.updated_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.service_principals.updated_at IS 'class=internal';

--
-- Name: session_revocations; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.session_revocations (
    idp_issuer text NOT NULL,
    session_id text NOT NULL,
    revoked_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT session_revocations_expiry CHECK ((expires_at > revoked_at)),
    CONSTRAINT session_revocations_issuer_format CHECK ((idp_issuer ~ '^https?://[^[:space:][:cntrl:]]{1,250}$'::text)),
    CONSTRAINT session_revocations_session_format CHECK ((session_id ~ '^[A-Za-z0-9_.:-]{1,128}$'::text))
);

ALTER TABLE core.session_revocations OWNER TO app_migrator;

--
-- Name: TABLE session_revocations; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.session_revocations IS 'Revoked Keycloak sessions (sid denylist, IDN-4). Written only by fn_core_identity functions.';

--
-- Name: COLUMN session_revocations.idp_issuer; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.session_revocations.idp_issuer IS 'class=internal';

--
-- Name: COLUMN session_revocations.session_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.session_revocations.session_id IS 'class=internal';

--
-- Name: COLUMN session_revocations.revoked_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.session_revocations.revoked_at IS 'class=internal';

--
-- Name: COLUMN session_revocations.expires_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.session_revocations.expires_at IS 'class=internal';

--
-- Name: COLUMN session_revocations.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.session_revocations.created_at IS 'class=internal';

--
-- Name: status_history; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.status_history (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    entity_type text NOT NULL,
    entity_id uuid NOT NULL,
    from_status text,
    to_status text NOT NULL,
    effective_at timestamp with time zone NOT NULL,
    reason_code text,
    reason text,
    actor_type text NOT NULL,
    actor_id uuid,
    correlation_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT status_history_actor_id_present CHECK (((actor_type = 'system'::text) OR (actor_id IS NOT NULL))),
    CONSTRAINT status_history_actor_type_known CHECK ((actor_type = ANY (ARRAY['person'::text, 'service'::text, 'agent'::text, 'system'::text]))),
    CONSTRAINT status_history_effective_at_range CHECK ((isfinite(effective_at) AND ((effective_at >= '2000-01-01 00:00:00+00'::timestamp with time zone) AND (effective_at <= '2200-01-01 00:00:00+00'::timestamp with time zone)))),
    CONSTRAINT status_history_entity_type_format CHECK ((entity_type ~ '^[a-z][a-z0-9_.]{0,63}$'::text)),
    CONSTRAINT status_history_from_status_format CHECK ((from_status ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT status_history_reason_code_format CHECK ((reason_code ~ '^[a-z0-9][a-z0-9_.:-]{0,63}$'::text)),
    CONSTRAINT status_history_reason_shape CHECK ((((char_length(reason) >= 1) AND (char_length(reason) <= 1000)) AND (reason !~ '[[:cntrl:]]'::text))),
    CONSTRAINT status_history_status_changes CHECK ((from_status IS DISTINCT FROM to_status)),
    CONSTRAINT status_history_to_status_format CHECK ((to_status ~ '^[a-z][a-z0-9_]{0,63}$'::text))
);

ALTER TABLE ONLY core.status_history FORCE ROW LEVEL SECURITY;

ALTER TABLE core.status_history OWNER TO app_migrator;

--
-- Name: TABLE status_history; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.status_history IS 'Append-only business status timeline of core entities (D8); security events go to the audit log.';

--
-- Name: COLUMN status_history.tenant_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.status_history.tenant_id IS 'class=internal';

--
-- Name: COLUMN status_history.id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.status_history.id IS 'class=internal';

--
-- Name: COLUMN status_history.entity_type; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.status_history.entity_type IS 'class=internal';

--
-- Name: COLUMN status_history.entity_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.status_history.entity_id IS 'class=internal';

--
-- Name: COLUMN status_history.from_status; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.status_history.from_status IS 'class=internal';

--
-- Name: COLUMN status_history.to_status; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.status_history.to_status IS 'class=internal';

--
-- Name: COLUMN status_history.effective_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.status_history.effective_at IS 'class=internal';

--
-- Name: COLUMN status_history.reason_code; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.status_history.reason_code IS 'class=internal';

--
-- Name: COLUMN status_history.reason; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.status_history.reason IS 'class=confidential; free text written by staff';

--
-- Name: COLUMN status_history.actor_type; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.status_history.actor_type IS 'class=internal';

--
-- Name: COLUMN status_history.actor_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.status_history.actor_id IS 'class=internal';

--
-- Name: COLUMN status_history.correlation_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.status_history.correlation_id IS 'class=internal';

--
-- Name: COLUMN status_history.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.status_history.created_at IS 'class=internal';

--
-- Name: tenant_parents; Type: TABLE; Schema: core; Owner: app_migrator
--

CREATE TABLE core.tenant_parents (
    tenant_id uuid NOT NULL,
    valid_from timestamp with time zone NOT NULL,
    parent_id uuid NOT NULL,
    valid_to timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tenant_parents_not_self CHECK ((parent_id <> tenant_id)),
    CONSTRAINT tenant_parents_valid_range CHECK (((valid_to IS NULL) OR (valid_to > valid_from)))
);

ALTER TABLE core.tenant_parents OWNER TO app_migrator;

--
-- Name: TABLE tenant_parents; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON TABLE core.tenant_parents IS 'Effective-dated parent history (D7, D13). Scope-defining: written only by fn_core_tenancy.';

--
-- Name: COLUMN tenant_parents.tenant_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_parents.tenant_id IS 'class=internal';

--
-- Name: COLUMN tenant_parents.valid_from; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_parents.valid_from IS 'class=internal';

--
-- Name: COLUMN tenant_parents.parent_id; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_parents.parent_id IS 'class=internal';

--
-- Name: COLUMN tenant_parents.valid_to; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_parents.valid_to IS 'class=internal';

--
-- Name: COLUMN tenant_parents.created_at; Type: COMMENT; Schema: core; Owner: app_migrator
--

COMMENT ON COLUMN core.tenant_parents.created_at IS 'class=internal';

--
-- Name: academic_rules_versions; Type: TABLE; Schema: curriculum; Owner: app_migrator
--

CREATE TABLE curriculum.academic_rules_versions (
    id uuid NOT NULL,
    code text NOT NULL,
    version_no integer NOT NULL,
    gpa_method text NOT NULL,
    repeat_policy text NOT NULL,
    probation_below_gpa_x100 integer,
    max_course_attempts integer NOT NULL,
    progression_rules jsonb DEFAULT '{}'::jsonb NOT NULL,
    status text NOT NULL,
    approved_by text NOT NULL,
    approval_ref text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT academic_rules_approver_format CHECK ((approved_by ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT academic_rules_attempts_range CHECK (((max_course_attempts >= 1) AND (max_course_attempts <= 10))),
    CONSTRAINT academic_rules_code_format CHECK ((code ~ '^[A-Z0-9][A-Z0-9_-]{0,39}$'::text)),
    CONSTRAINT academic_rules_gpa_method_known CHECK ((gpa_method = ANY (ARRAY['credit_weighted'::text, 'unweighted'::text]))),
    CONSTRAINT academic_rules_no_positive CHECK ((version_no >= 1)),
    CONSTRAINT academic_rules_probation_range CHECK (((probation_below_gpa_x100 >= 0) AND (probation_below_gpa_x100 <= 1000))),
    CONSTRAINT academic_rules_progression_object CHECK ((jsonb_typeof(progression_rules) = 'object'::text)),
    CONSTRAINT academic_rules_ref_format CHECK ((approval_ref ~ '^[a-z0-9][a-z0-9_.:/#-]{0,127}$'::text)),
    CONSTRAINT academic_rules_repeat_known CHECK ((repeat_policy = ANY (ARRAY['best'::text, 'latest'::text, 'average'::text]))),
    CONSTRAINT academic_rules_status_known CHECK ((status = ANY (ARRAY['approved'::text, 'retired'::text])))
);

ALTER TABLE curriculum.academic_rules_versions OWNER TO app_migrator;

--
-- Name: TABLE academic_rules_versions; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON TABLE curriculum.academic_rules_versions IS 'Academic regulations per version: GPA, repeats, probation (CMS-SIS-04/05).';

--
-- Name: COLUMN academic_rules_versions.id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.academic_rules_versions.id IS 'class=public';

--
-- Name: COLUMN academic_rules_versions.code; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.academic_rules_versions.code IS 'class=public';

--
-- Name: COLUMN academic_rules_versions.version_no; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.academic_rules_versions.version_no IS 'class=public';

--
-- Name: COLUMN academic_rules_versions.gpa_method; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.academic_rules_versions.gpa_method IS 'class=public';

--
-- Name: COLUMN academic_rules_versions.repeat_policy; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.academic_rules_versions.repeat_policy IS 'class=public';

--
-- Name: COLUMN academic_rules_versions.probation_below_gpa_x100; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.academic_rules_versions.probation_below_gpa_x100 IS 'class=public';

--
-- Name: COLUMN academic_rules_versions.max_course_attempts; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.academic_rules_versions.max_course_attempts IS 'class=public';

--
-- Name: COLUMN academic_rules_versions.progression_rules; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.academic_rules_versions.progression_rules IS 'class=public';

--
-- Name: COLUMN academic_rules_versions.status; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.academic_rules_versions.status IS 'class=public';

--
-- Name: COLUMN academic_rules_versions.approved_by; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.academic_rules_versions.approved_by IS 'class=internal';

--
-- Name: COLUMN academic_rules_versions.approval_ref; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.academic_rules_versions.approval_ref IS 'class=internal';

--
-- Name: COLUMN academic_rules_versions.created_at; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.academic_rules_versions.created_at IS 'class=internal';

--
-- Name: course_versions; Type: TABLE; Schema: curriculum; Owner: app_migrator
--

CREATE TABLE curriculum.course_versions (
    id uuid NOT NULL,
    course_id uuid NOT NULL,
    version_no integer NOT NULL,
    credits_x100 integer NOT NULL,
    credit_type text NOT NULL,
    grade_scheme_version_id uuid,
    status text NOT NULL,
    approved_by text NOT NULL,
    approval_ref text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT course_versions_approver_format CHECK ((approved_by ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT course_versions_credits_range CHECK (((credits_x100 >= 0) AND (credits_x100 <= 100000))),
    CONSTRAINT course_versions_no_positive CHECK ((version_no >= 1)),
    CONSTRAINT course_versions_ref_format CHECK ((approval_ref ~ '^[a-z0-9][a-z0-9_.:/#-]{0,127}$'::text)),
    CONSTRAINT course_versions_status_known CHECK ((status = ANY (ARRAY['approved'::text, 'retired'::text])))
);

ALTER TABLE curriculum.course_versions OWNER TO app_migrator;

--
-- Name: TABLE course_versions; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON TABLE curriculum.course_versions IS 'Approved course versions, immutable (03 §2.5).';

--
-- Name: COLUMN course_versions.id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.course_versions.id IS 'class=public';

--
-- Name: COLUMN course_versions.course_id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.course_versions.course_id IS 'class=public';

--
-- Name: COLUMN course_versions.version_no; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.course_versions.version_no IS 'class=public';

--
-- Name: COLUMN course_versions.credits_x100; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.course_versions.credits_x100 IS 'class=public';

--
-- Name: COLUMN course_versions.credit_type; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.course_versions.credit_type IS 'class=public';

--
-- Name: COLUMN course_versions.grade_scheme_version_id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.course_versions.grade_scheme_version_id IS 'class=public';

--
-- Name: COLUMN course_versions.status; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.course_versions.status IS 'class=public';

--
-- Name: COLUMN course_versions.approved_by; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.course_versions.approved_by IS 'class=internal';

--
-- Name: COLUMN course_versions.approval_ref; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.course_versions.approval_ref IS 'class=internal';

--
-- Name: COLUMN course_versions.created_at; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.course_versions.created_at IS 'class=internal';

--
-- Name: courses; Type: TABLE; Schema: curriculum; Owner: app_migrator
--

CREATE TABLE curriculum.courses (
    id uuid NOT NULL,
    code text NOT NULL,
    title text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT courses_code_format CHECK ((code ~ '^[A-Z0-9][A-Z0-9_-]{0,39}$'::text)),
    CONSTRAINT courses_title_shape CHECK ((((char_length(title) >= 1) AND (char_length(title) <= 300)) AND (title !~ '[[:cntrl:]]'::text)))
);

ALTER TABLE curriculum.courses OWNER TO app_migrator;

--
-- Name: TABLE courses; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON TABLE curriculum.courses IS 'Courses; their content and credits live in versions (03 §2.5).';

--
-- Name: COLUMN courses.id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.courses.id IS 'class=public';

--
-- Name: COLUMN courses.code; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.courses.code IS 'class=public';

--
-- Name: COLUMN courses.title; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.courses.title IS 'class=public';

--
-- Name: COLUMN courses.created_at; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.courses.created_at IS 'class=internal';

--
-- Name: credit_types; Type: TABLE; Schema: curriculum; Owner: app_migrator
--

CREATE TABLE curriculum.credit_types (
    code text NOT NULL,
    label text NOT NULL,
    source_standard text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT credit_types_code_format CHECK ((code ~ '^(?:[a-z][a-z0-9_]{0,31}|ext:[a-z0-9_.-]{1,60})$'::text)),
    CONSTRAINT credit_types_label_shape CHECK ((((char_length(label) >= 1) AND (char_length(label) <= 200)) AND (label !~ '[[:cntrl:]]'::text))),
    CONSTRAINT credit_types_source_shape CHECK ((char_length(source_standard) <= 200))
);

ALTER TABLE curriculum.credit_types OWNER TO app_migrator;

--
-- Name: TABLE credit_types; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON TABLE curriculum.credit_types IS 'Credit types (Ed-Fi CreditType): ects, uk_cats, local, ext:... (03 §2.5).';

--
-- Name: COLUMN credit_types.code; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.credit_types.code IS 'class=public';

--
-- Name: COLUMN credit_types.label; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.credit_types.label IS 'class=public';

--
-- Name: COLUMN credit_types.source_standard; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.credit_types.source_standard IS 'class=public';

--
-- Name: COLUMN credit_types.created_at; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.credit_types.created_at IS 'class=internal';

--
-- Name: grade_scheme_bands; Type: TABLE; Schema: curriculum; Owner: app_migrator
--

CREATE TABLE curriculum.grade_scheme_bands (
    grade_scheme_version_id uuid NOT NULL,
    code text NOT NULL,
    min_percent_bp integer NOT NULL,
    grade_points_x100 integer NOT NULL,
    is_passing boolean NOT NULL,
    counts_in_gpa boolean NOT NULL,
    counts_as_attempted boolean NOT NULL,
    "position" integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT grade_scheme_bands_code_format CHECK ((code ~ '^[A-Z][A-Z0-9+-]{0,7}$'::text)),
    CONSTRAINT grade_scheme_bands_percent_range CHECK (((min_percent_bp >= 0) AND (min_percent_bp <= 10000))),
    CONSTRAINT grade_scheme_bands_points_range CHECK (((grade_points_x100 >= 0) AND (grade_points_x100 <= 1000))),
    CONSTRAINT grade_scheme_bands_position_range CHECK (("position" >= 1))
);

ALTER TABLE curriculum.grade_scheme_bands OWNER TO app_migrator;

--
-- Name: TABLE grade_scheme_bands; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON TABLE curriculum.grade_scheme_bands IS 'Percent to grade code to grade points, per scheme version (03 §2.5).';

--
-- Name: COLUMN grade_scheme_bands.grade_scheme_version_id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_scheme_bands.grade_scheme_version_id IS 'class=public';

--
-- Name: COLUMN grade_scheme_bands.code; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_scheme_bands.code IS 'class=public';

--
-- Name: COLUMN grade_scheme_bands.min_percent_bp; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_scheme_bands.min_percent_bp IS 'class=public';

--
-- Name: COLUMN grade_scheme_bands.grade_points_x100; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_scheme_bands.grade_points_x100 IS 'class=public';

--
-- Name: COLUMN grade_scheme_bands.is_passing; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_scheme_bands.is_passing IS 'class=public';

--
-- Name: COLUMN grade_scheme_bands.counts_in_gpa; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_scheme_bands.counts_in_gpa IS 'class=public';

--
-- Name: COLUMN grade_scheme_bands.counts_as_attempted; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_scheme_bands.counts_as_attempted IS 'class=public';

--
-- Name: COLUMN grade_scheme_bands."position"; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_scheme_bands."position" IS 'class=public';

--
-- Name: COLUMN grade_scheme_bands.created_at; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_scheme_bands.created_at IS 'class=internal';

--
-- Name: grade_scheme_versions; Type: TABLE; Schema: curriculum; Owner: app_migrator
--

CREATE TABLE curriculum.grade_scheme_versions (
    id uuid NOT NULL,
    grade_scheme_id uuid NOT NULL,
    version_no integer NOT NULL,
    status text NOT NULL,
    approved_by text NOT NULL,
    approval_ref text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT grade_scheme_versions_approver_format CHECK ((approved_by ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT grade_scheme_versions_no_positive CHECK ((version_no >= 1)),
    CONSTRAINT grade_scheme_versions_ref_format CHECK ((approval_ref ~ '^[a-z0-9][a-z0-9_.:/#-]{0,127}$'::text)),
    CONSTRAINT grade_scheme_versions_status_known CHECK ((status = ANY (ARRAY['approved'::text, 'retired'::text])))
);

ALTER TABLE curriculum.grade_scheme_versions OWNER TO app_migrator;

--
-- Name: TABLE grade_scheme_versions; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON TABLE curriculum.grade_scheme_versions IS 'Approved grade scheme versions, immutable (03 §2.5).';

--
-- Name: COLUMN grade_scheme_versions.id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_scheme_versions.id IS 'class=public';

--
-- Name: COLUMN grade_scheme_versions.grade_scheme_id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_scheme_versions.grade_scheme_id IS 'class=public';

--
-- Name: COLUMN grade_scheme_versions.version_no; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_scheme_versions.version_no IS 'class=public';

--
-- Name: COLUMN grade_scheme_versions.status; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_scheme_versions.status IS 'class=public';

--
-- Name: COLUMN grade_scheme_versions.approved_by; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_scheme_versions.approved_by IS 'class=internal';

--
-- Name: COLUMN grade_scheme_versions.approval_ref; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_scheme_versions.approval_ref IS 'class=internal';

--
-- Name: COLUMN grade_scheme_versions.created_at; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_scheme_versions.created_at IS 'class=internal';

--
-- Name: grade_schemes; Type: TABLE; Schema: curriculum; Owner: app_migrator
--

CREATE TABLE curriculum.grade_schemes (
    id uuid NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT grade_schemes_code_format CHECK ((code ~ '^[A-Z0-9][A-Z0-9_-]{0,39}$'::text)),
    CONSTRAINT grade_schemes_name_shape CHECK ((((char_length(name) >= 1) AND (char_length(name) <= 200)) AND (name !~ '[[:cntrl:]]'::text)))
);

ALTER TABLE curriculum.grade_schemes OWNER TO app_migrator;

--
-- Name: TABLE grade_schemes; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON TABLE curriculum.grade_schemes IS 'Grade schemes (03 §2.5).';

--
-- Name: COLUMN grade_schemes.id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_schemes.id IS 'class=public';

--
-- Name: COLUMN grade_schemes.code; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_schemes.code IS 'class=public';

--
-- Name: COLUMN grade_schemes.name; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_schemes.name IS 'class=public';

--
-- Name: COLUMN grade_schemes.created_at; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.grade_schemes.created_at IS 'class=internal';

--
-- Name: prerequisite_courses; Type: TABLE; Schema: curriculum; Owner: app_migrator
--

CREATE TABLE curriculum.prerequisite_courses (
    group_id uuid NOT NULL,
    course_id uuid NOT NULL,
    min_grade_code text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT prerequisite_courses_grade_format CHECK ((min_grade_code ~ '^[A-Z][A-Z0-9+-]{0,7}$'::text))
);

ALTER TABLE curriculum.prerequisite_courses OWNER TO app_migrator;

--
-- Name: TABLE prerequisite_courses; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON TABLE curriculum.prerequisite_courses IS 'Courses of a prerequisite group, OR-ed (03 §2.5).';

--
-- Name: COLUMN prerequisite_courses.group_id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.prerequisite_courses.group_id IS 'class=public';

--
-- Name: COLUMN prerequisite_courses.course_id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.prerequisite_courses.course_id IS 'class=public';

--
-- Name: COLUMN prerequisite_courses.min_grade_code; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.prerequisite_courses.min_grade_code IS 'class=public';

--
-- Name: COLUMN prerequisite_courses.created_at; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.prerequisite_courses.created_at IS 'class=internal';

--
-- Name: prerequisite_groups; Type: TABLE; Schema: curriculum; Owner: app_migrator
--

CREATE TABLE curriculum.prerequisite_groups (
    id uuid NOT NULL,
    course_version_id uuid NOT NULL,
    group_no integer NOT NULL,
    kind text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT prerequisite_groups_kind_known CHECK ((kind = ANY (ARRAY['prerequisite'::text, 'corequisite'::text, 'antirequisite'::text]))),
    CONSTRAINT prerequisite_groups_no_positive CHECK ((group_no >= 1))
);

ALTER TABLE curriculum.prerequisite_groups OWNER TO app_migrator;

--
-- Name: TABLE prerequisite_groups; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON TABLE curriculum.prerequisite_groups IS 'Prerequisite groups of a course version, AND-ed (03 §2.5).';

--
-- Name: COLUMN prerequisite_groups.id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.prerequisite_groups.id IS 'class=public';

--
-- Name: COLUMN prerequisite_groups.course_version_id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.prerequisite_groups.course_version_id IS 'class=public';

--
-- Name: COLUMN prerequisite_groups.group_no; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.prerequisite_groups.group_no IS 'class=public';

--
-- Name: COLUMN prerequisite_groups.kind; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.prerequisite_groups.kind IS 'class=public';

--
-- Name: COLUMN prerequisite_groups.created_at; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.prerequisite_groups.created_at IS 'class=internal';

--
-- Name: program_requirements; Type: TABLE; Schema: curriculum; Owner: app_migrator
--

CREATE TABLE curriculum.program_requirements (
    id uuid NOT NULL,
    program_version_id uuid NOT NULL,
    parent_id uuid,
    kind text NOT NULL,
    min_count integer,
    min_credits_x100 integer,
    min_grade_code text,
    "position" integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT program_requirements_count_range CHECK (((min_count >= 1) AND (min_count <= 100))),
    CONSTRAINT program_requirements_credits_range CHECK (((min_credits_x100 >= 0) AND (min_credits_x100 <= 1000000))),
    CONSTRAINT program_requirements_credits_set CHECK (((kind <> 'min_credits'::text) OR (min_credits_x100 IS NOT NULL))),
    CONSTRAINT program_requirements_grade_format CHECK ((min_grade_code ~ '^[A-Z][A-Z0-9+-]{0,7}$'::text)),
    CONSTRAINT program_requirements_kind_known CHECK ((kind = ANY (ARRAY['all_of'::text, 'n_of'::text, 'min_credits'::text, 'course_list'::text]))),
    CONSTRAINT program_requirements_n_of_count CHECK (((kind <> 'n_of'::text) OR (min_count IS NOT NULL))),
    CONSTRAINT program_requirements_position_range CHECK (("position" >= 1))
);

ALTER TABLE curriculum.program_requirements OWNER TO app_migrator;

--
-- Name: TABLE program_requirements; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON TABLE curriculum.program_requirements IS 'Degree-audit requirement tree of a program version (03 §2.5).';

--
-- Name: COLUMN program_requirements.id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_requirements.id IS 'class=public';

--
-- Name: COLUMN program_requirements.program_version_id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_requirements.program_version_id IS 'class=public';

--
-- Name: COLUMN program_requirements.parent_id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_requirements.parent_id IS 'class=public';

--
-- Name: COLUMN program_requirements.kind; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_requirements.kind IS 'class=public';

--
-- Name: COLUMN program_requirements.min_count; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_requirements.min_count IS 'class=public';

--
-- Name: COLUMN program_requirements.min_credits_x100; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_requirements.min_credits_x100 IS 'class=public';

--
-- Name: COLUMN program_requirements.min_grade_code; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_requirements.min_grade_code IS 'class=public';

--
-- Name: COLUMN program_requirements."position"; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_requirements."position" IS 'class=public';

--
-- Name: COLUMN program_requirements.created_at; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_requirements.created_at IS 'class=internal';

--
-- Name: program_version_courses; Type: TABLE; Schema: curriculum; Owner: app_migrator
--

CREATE TABLE curriculum.program_version_courses (
    program_version_id uuid NOT NULL,
    course_version_id uuid NOT NULL,
    kind text NOT NULL,
    recommended_session_no integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT program_version_courses_kind_known CHECK ((kind = ANY (ARRAY['core'::text, 'elective'::text]))),
    CONSTRAINT program_version_courses_session_range CHECK (((recommended_session_no >= 1) AND (recommended_session_no <= 40)))
);

ALTER TABLE curriculum.program_version_courses OWNER TO app_migrator;

--
-- Name: TABLE program_version_courses; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON TABLE curriculum.program_version_courses IS 'The course versions of a program version (03 §2.5).';

--
-- Name: COLUMN program_version_courses.program_version_id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_version_courses.program_version_id IS 'class=public';

--
-- Name: COLUMN program_version_courses.course_version_id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_version_courses.course_version_id IS 'class=public';

--
-- Name: COLUMN program_version_courses.kind; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_version_courses.kind IS 'class=public';

--
-- Name: COLUMN program_version_courses.recommended_session_no; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_version_courses.recommended_session_no IS 'class=public';

--
-- Name: COLUMN program_version_courses.created_at; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_version_courses.created_at IS 'class=internal';

--
-- Name: program_versions; Type: TABLE; Schema: curriculum; Owner: app_migrator
--

CREATE TABLE curriculum.program_versions (
    id uuid NOT NULL,
    program_id uuid NOT NULL,
    version_no integer NOT NULL,
    status text NOT NULL,
    total_credits_x100 integer NOT NULL,
    credit_type text NOT NULL,
    duration_months integer NOT NULL,
    grade_scheme_version_id uuid NOT NULL,
    academic_rules_version_id uuid NOT NULL,
    effective_from date NOT NULL,
    approved_by text NOT NULL,
    approval_ref text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT program_versions_approver_format CHECK ((approved_by ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT program_versions_credits_range CHECK (((total_credits_x100 >= 0) AND (total_credits_x100 <= 1000000))),
    CONSTRAINT program_versions_duration_range CHECK (((duration_months >= 1) AND (duration_months <= 120))),
    CONSTRAINT program_versions_no_positive CHECK ((version_no >= 1)),
    CONSTRAINT program_versions_ref_format CHECK ((approval_ref ~ '^[a-z0-9][a-z0-9_.:/#-]{0,127}$'::text)),
    CONSTRAINT program_versions_status_known CHECK ((status = ANY (ARRAY['approved'::text, 'retired'::text])))
);

ALTER TABLE curriculum.program_versions OWNER TO app_migrator;

--
-- Name: TABLE program_versions; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON TABLE curriculum.program_versions IS 'Approved program versions, immutable; a cohort keeps its version (CMS-SIS-02).';

--
-- Name: COLUMN program_versions.id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_versions.id IS 'class=public';

--
-- Name: COLUMN program_versions.program_id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_versions.program_id IS 'class=public';

--
-- Name: COLUMN program_versions.version_no; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_versions.version_no IS 'class=public';

--
-- Name: COLUMN program_versions.status; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_versions.status IS 'class=public';

--
-- Name: COLUMN program_versions.total_credits_x100; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_versions.total_credits_x100 IS 'class=public';

--
-- Name: COLUMN program_versions.credit_type; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_versions.credit_type IS 'class=public';

--
-- Name: COLUMN program_versions.duration_months; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_versions.duration_months IS 'class=public';

--
-- Name: COLUMN program_versions.grade_scheme_version_id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_versions.grade_scheme_version_id IS 'class=public';

--
-- Name: COLUMN program_versions.academic_rules_version_id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_versions.academic_rules_version_id IS 'class=public';

--
-- Name: COLUMN program_versions.effective_from; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_versions.effective_from IS 'class=public';

--
-- Name: COLUMN program_versions.approved_by; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_versions.approved_by IS 'class=internal';

--
-- Name: COLUMN program_versions.approval_ref; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_versions.approval_ref IS 'class=internal';

--
-- Name: COLUMN program_versions.created_at; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.program_versions.created_at IS 'class=internal';

--
-- Name: programs; Type: TABLE; Schema: curriculum; Owner: app_migrator
--

CREATE TABLE curriculum.programs (
    id uuid NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    level text NOT NULL,
    awarding_body text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT programs_awarding_body_shape CHECK ((((char_length(awarding_body) >= 1) AND (char_length(awarding_body) <= 300)) AND (awarding_body !~ '[[:cntrl:]]'::text))),
    CONSTRAINT programs_code_format CHECK ((code ~ '^[A-Z0-9][A-Z0-9_-]{0,39}$'::text)),
    CONSTRAINT programs_level_known CHECK ((level = ANY (ARRAY['ug'::text, 'pg'::text, 'ce'::text, 'micro'::text]))),
    CONSTRAINT programs_name_shape CHECK ((((char_length(name) >= 1) AND (char_length(name) <= 300)) AND (name !~ '[[:cntrl:]]'::text)))
);

ALTER TABLE curriculum.programs OWNER TO app_migrator;

--
-- Name: TABLE programs; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON TABLE curriculum.programs IS 'Programs; structure and rules live in versions (03 §2.5).';

--
-- Name: COLUMN programs.id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.programs.id IS 'class=public';

--
-- Name: COLUMN programs.code; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.programs.code IS 'class=public';

--
-- Name: COLUMN programs.name; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.programs.name IS 'class=public';

--
-- Name: COLUMN programs.level; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.programs.level IS 'class=public';

--
-- Name: COLUMN programs.awarding_body; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.programs.awarding_body IS 'class=public';

--
-- Name: COLUMN programs.created_at; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.programs.created_at IS 'class=internal';

--
-- Name: requirement_courses; Type: TABLE; Schema: curriculum; Owner: app_migrator
--

CREATE TABLE curriculum.requirement_courses (
    requirement_id uuid NOT NULL,
    course_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE curriculum.requirement_courses OWNER TO app_migrator;

--
-- Name: TABLE requirement_courses; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON TABLE curriculum.requirement_courses IS 'Courses a requirement counts, by course so it survives new versions (03 §2.5).';

--
-- Name: COLUMN requirement_courses.requirement_id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.requirement_courses.requirement_id IS 'class=public';

--
-- Name: COLUMN requirement_courses.course_id; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.requirement_courses.course_id IS 'class=public';

--
-- Name: COLUMN requirement_courses.created_at; Type: COMMENT; Schema: curriculum; Owner: app_migrator
--

COMMENT ON COLUMN curriculum.requirement_courses.created_at IS 'class=internal';

--
-- Name: account_balance_snapshots; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.account_balance_snapshots (
    tenant_id uuid NOT NULL,
    account_id uuid NOT NULL,
    period_id uuid NOT NULL,
    currency text NOT NULL,
    closing_minor bigint NOT NULL,
    computed_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY finance.account_balance_snapshots FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.account_balance_snapshots OWNER TO app_migrator;

--
-- Name: TABLE account_balance_snapshots; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.account_balance_snapshots IS 'Closing balances written when a period closes (D6); append-only.';

--
-- Name: COLUMN account_balance_snapshots.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.account_balance_snapshots.tenant_id IS 'class=internal';

--
-- Name: COLUMN account_balance_snapshots.account_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.account_balance_snapshots.account_id IS 'class=internal';

--
-- Name: COLUMN account_balance_snapshots.period_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.account_balance_snapshots.period_id IS 'class=internal';

--
-- Name: COLUMN account_balance_snapshots.currency; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.account_balance_snapshots.currency IS 'class=internal';

--
-- Name: COLUMN account_balance_snapshots.closing_minor; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.account_balance_snapshots.closing_minor IS 'class=confidential';

--
-- Name: COLUMN account_balance_snapshots.computed_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.account_balance_snapshots.computed_at IS 'class=internal';

--
-- Name: account_balances; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.account_balances (
    tenant_id uuid NOT NULL,
    account_id uuid NOT NULL,
    currency text NOT NULL,
    posted_minor bigint DEFAULT 0 NOT NULL,
    version bigint DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT account_balances_not_negative CHECK ((posted_minor >= 0)),
    CONSTRAINT account_balances_version_range CHECK ((version >= 0))
);

ALTER TABLE ONLY finance.account_balances FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.account_balances OWNER TO app_migrator;

--
-- Name: TABLE account_balances; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.account_balances IS 'Posted balance and version of enforce_balance accounts; written only by the posting function (D6).';

--
-- Name: COLUMN account_balances.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.account_balances.tenant_id IS 'class=internal';

--
-- Name: COLUMN account_balances.account_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.account_balances.account_id IS 'class=internal';

--
-- Name: COLUMN account_balances.currency; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.account_balances.currency IS 'class=internal';

--
-- Name: COLUMN account_balances.posted_minor; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.account_balances.posted_minor IS 'class=confidential';

--
-- Name: COLUMN account_balances.version; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.account_balances.version IS 'class=internal';

--
-- Name: COLUMN account_balances.updated_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.account_balances.updated_at IS 'class=internal';

--
-- Name: accounting_periods; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.accounting_periods (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    period_start date NOT NULL,
    period_end date NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    closed_by uuid,
    closed_at timestamp with time zone,
    row_version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT accounting_periods_closed_fields CHECK (((status = 'closed'::text) = (closed_at IS NOT NULL))),
    CONSTRAINT accounting_periods_dates CHECK (((period_end >= period_start) AND (period_end < (period_start + 366)) AND (period_start >= '2000-01-01'::date) AND (period_end < '2200-01-01'::date))),
    CONSTRAINT accounting_periods_row_version_positive CHECK ((row_version > 0)),
    CONSTRAINT accounting_periods_status_known CHECK ((status = ANY (ARRAY['open'::text, 'closing'::text, 'closed'::text])))
);

ALTER TABLE ONLY finance.accounting_periods FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.accounting_periods OWNER TO app_migrator;

--
-- Name: TABLE accounting_periods; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.accounting_periods IS 'Accounting periods per book: open, closing, closed. Posting needs an open period (D6).';

--
-- Name: COLUMN accounting_periods.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.accounting_periods.tenant_id IS 'class=internal';

--
-- Name: COLUMN accounting_periods.id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.accounting_periods.id IS 'class=internal';

--
-- Name: COLUMN accounting_periods.period_start; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.accounting_periods.period_start IS 'class=internal';

--
-- Name: COLUMN accounting_periods.period_end; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.accounting_periods.period_end IS 'class=internal';

--
-- Name: COLUMN accounting_periods.status; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.accounting_periods.status IS 'class=internal';

--
-- Name: COLUMN accounting_periods.closed_by; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.accounting_periods.closed_by IS 'class=internal';

--
-- Name: COLUMN accounting_periods.closed_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.accounting_periods.closed_at IS 'class=internal';

--
-- Name: COLUMN accounting_periods.row_version; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.accounting_periods.row_version IS 'class=internal';

--
-- Name: COLUMN accounting_periods.created_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.accounting_periods.created_at IS 'class=internal';

--
-- Name: COLUMN accounting_periods.updated_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.accounting_periods.updated_at IS 'class=internal';

--
-- Name: book_keys; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.book_keys (
    tenant_id uuid NOT NULL,
    dek_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY finance.book_keys FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.book_keys OWNER TO app_migrator;

--
-- Name: TABLE book_keys; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.book_keys IS 'The finance data key of each book, for bill-to copies (03 §2.11); never changes.';

--
-- Name: COLUMN book_keys.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.book_keys.tenant_id IS 'class=internal';

--
-- Name: COLUMN book_keys.dek_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.book_keys.dek_id IS 'class=internal';

--
-- Name: COLUMN book_keys.created_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.book_keys.created_at IS 'class=internal';

--
-- Name: credit_note_line_taxes; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.credit_note_line_taxes (
    tenant_id uuid NOT NULL,
    credit_note_id uuid NOT NULL,
    line_no integer NOT NULL,
    tax_rate_version_id uuid NOT NULL,
    base_minor bigint NOT NULL,
    tax_minor bigint NOT NULL,
    CONSTRAINT credit_note_line_taxes_base_range CHECK ((base_minor >= 0)),
    CONSTRAINT credit_note_line_taxes_tax_range CHECK ((tax_minor >= 0))
);

ALTER TABLE ONLY finance.credit_note_line_taxes FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.credit_note_line_taxes OWNER TO app_migrator;

--
-- Name: TABLE credit_note_line_taxes; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.credit_note_line_taxes IS 'Tax credited per credit note line and tax rate version (FINF-03).';

--
-- Name: COLUMN credit_note_line_taxes.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_note_line_taxes.tenant_id IS 'class=internal';

--
-- Name: COLUMN credit_note_line_taxes.credit_note_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_note_line_taxes.credit_note_id IS 'class=internal';

--
-- Name: COLUMN credit_note_line_taxes.line_no; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_note_line_taxes.line_no IS 'class=internal';

--
-- Name: COLUMN credit_note_line_taxes.tax_rate_version_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_note_line_taxes.tax_rate_version_id IS 'class=internal';

--
-- Name: COLUMN credit_note_line_taxes.base_minor; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_note_line_taxes.base_minor IS 'class=confidential';

--
-- Name: COLUMN credit_note_line_taxes.tax_minor; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_note_line_taxes.tax_minor IS 'class=confidential';

--
-- Name: credit_note_lines; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.credit_note_lines (
    tenant_id uuid NOT NULL,
    credit_note_id uuid NOT NULL,
    invoice_id uuid NOT NULL,
    line_no integer NOT NULL,
    invoice_line_no integer NOT NULL,
    amount_minor bigint NOT NULL,
    CONSTRAINT credit_note_lines_amount_range CHECK (((amount_minor > 0) AND (amount_minor < '1000000000000000'::bigint))),
    CONSTRAINT credit_note_lines_no_range CHECK (((line_no >= 1) AND (line_no <= 100)))
);

ALTER TABLE ONLY finance.credit_note_lines FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.credit_note_lines OWNER TO app_migrator;

--
-- Name: TABLE credit_note_lines; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.credit_note_lines IS 'Credit note lines: the net amount credited on one invoice line.';

--
-- Name: COLUMN credit_note_lines.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_note_lines.tenant_id IS 'class=internal';

--
-- Name: COLUMN credit_note_lines.credit_note_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_note_lines.credit_note_id IS 'class=internal';

--
-- Name: COLUMN credit_note_lines.invoice_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_note_lines.invoice_id IS 'class=internal';

--
-- Name: COLUMN credit_note_lines.line_no; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_note_lines.line_no IS 'class=internal';

--
-- Name: COLUMN credit_note_lines.invoice_line_no; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_note_lines.invoice_line_no IS 'class=internal';

--
-- Name: COLUMN credit_note_lines.amount_minor; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.credit_note_lines.amount_minor IS 'class=confidential';

--
-- Name: fee_items; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.fee_items (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    fee_schedule_version_id uuid NOT NULL,
    code text NOT NULL,
    description text NOT NULL,
    kind text NOT NULL,
    amount_minor bigint NOT NULL,
    tax_code_id uuid,
    intake_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT fee_items_amount_range CHECK (((amount_minor > 0) AND (amount_minor < '1000000000000000'::bigint))),
    CONSTRAINT fee_items_code_format CHECK ((code ~ '^[a-z][a-z0-9_.-]{0,63}$'::text)),
    CONSTRAINT fee_items_description_shape CHECK ((((char_length(description) >= 1) AND (char_length(description) <= 200)) AND (description !~ '[[:cntrl:]]'::text))),
    CONSTRAINT fee_items_kind_known CHECK ((kind = ANY (ARRAY['tuition'::text, 'application'::text, 'royalty'::text, 'marketing'::text, 'service'::text, 'initial'::text, 'renewal'::text, 'per_student'::text])))
);

ALTER TABLE ONLY finance.fee_items FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.fee_items OWNER TO app_migrator;

--
-- Name: TABLE fee_items; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.fee_items IS 'Fee items: the only source of a price (CMS-FIN-01); added only while their version is a draft.';

--
-- Name: COLUMN fee_items.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_items.tenant_id IS 'class=internal';

--
-- Name: COLUMN fee_items.id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_items.id IS 'class=internal';

--
-- Name: COLUMN fee_items.fee_schedule_version_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_items.fee_schedule_version_id IS 'class=internal';

--
-- Name: COLUMN fee_items.code; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_items.code IS 'class=internal';

--
-- Name: COLUMN fee_items.description; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_items.description IS 'class=internal';

--
-- Name: COLUMN fee_items.kind; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_items.kind IS 'class=internal';

--
-- Name: COLUMN fee_items.amount_minor; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_items.amount_minor IS 'class=internal';

--
-- Name: COLUMN fee_items.tax_code_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_items.tax_code_id IS 'class=internal';

--
-- Name: COLUMN fee_items.intake_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_items.intake_id IS 'class=internal';

--
-- Name: COLUMN fee_items.created_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_items.created_at IS 'class=internal';

--
-- Name: fee_schedule_versions; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.fee_schedule_versions (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    fee_schedule_id uuid NOT NULL,
    version_no integer NOT NULL,
    effective_from date NOT NULL,
    currency text NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    submitted_by uuid,
    submitted_at timestamp with time zone,
    decided_by uuid,
    decided_at timestamp with time zone,
    decision_reason_code text,
    row_version integer DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT fee_schedule_versions_currency_format CHECK ((currency ~ '^[A-Z]{3}$'::text)),
    CONSTRAINT fee_schedule_versions_decision_fields CHECK (((status = ANY (ARRAY['approved'::text, 'rejected'::text])) OR ((decided_by IS NULL) AND (decided_at IS NULL)))),
    CONSTRAINT fee_schedule_versions_effective_range CHECK (((effective_from >= '2000-01-01'::date) AND (effective_from < '2200-01-01'::date))),
    CONSTRAINT fee_schedule_versions_no_range CHECK (((version_no >= 1) AND (version_no <= 100000))),
    CONSTRAINT fee_schedule_versions_reason_known CHECK ((decision_reason_code = ANY (ARRAY['incomplete'::text, 'incorrect_amount'::text, 'not_eligible'::text, 'duplicate'::text, 'policy'::text, 'other'::text]))),
    CONSTRAINT fee_schedule_versions_row_version_positive CHECK ((row_version > 0)),
    CONSTRAINT fee_schedule_versions_status_known CHECK ((status = ANY (ARRAY['draft'::text, 'submitted'::text, 'approved'::text, 'rejected'::text]))),
    CONSTRAINT fee_schedule_versions_submitted_fields CHECK ((((status = 'draft'::text) = (submitted_by IS NULL)) AND ((submitted_by IS NULL) = (submitted_at IS NULL)))),
    CONSTRAINT fee_schedule_versions_two_people CHECK (((status = ANY (ARRAY['draft'::text, 'submitted'::text])) OR ((decided_by IS NOT NULL) AND (decided_at IS NOT NULL) AND (decided_by <> submitted_by) AND (decided_by <> created_by))))
);

ALTER TABLE ONLY finance.fee_schedule_versions FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.fee_schedule_versions OWNER TO app_migrator;

--
-- Name: TABLE fee_schedule_versions; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.fee_schedule_versions IS 'Fee schedule versions: draft, submitted, approved or rejected by a second person; immutable once submitted (D8, CMS-FIN-01, FINF-01).';

--
-- Name: COLUMN fee_schedule_versions.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedule_versions.tenant_id IS 'class=internal';

--
-- Name: COLUMN fee_schedule_versions.id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedule_versions.id IS 'class=internal';

--
-- Name: COLUMN fee_schedule_versions.fee_schedule_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedule_versions.fee_schedule_id IS 'class=internal';

--
-- Name: COLUMN fee_schedule_versions.version_no; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedule_versions.version_no IS 'class=internal';

--
-- Name: COLUMN fee_schedule_versions.effective_from; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedule_versions.effective_from IS 'class=internal';

--
-- Name: COLUMN fee_schedule_versions.currency; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedule_versions.currency IS 'class=internal';

--
-- Name: COLUMN fee_schedule_versions.status; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedule_versions.status IS 'class=internal';

--
-- Name: COLUMN fee_schedule_versions.created_by; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedule_versions.created_by IS 'class=internal';

--
-- Name: COLUMN fee_schedule_versions.created_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedule_versions.created_at IS 'class=internal';

--
-- Name: COLUMN fee_schedule_versions.submitted_by; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedule_versions.submitted_by IS 'class=internal';

--
-- Name: COLUMN fee_schedule_versions.submitted_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedule_versions.submitted_at IS 'class=internal';

--
-- Name: COLUMN fee_schedule_versions.decided_by; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedule_versions.decided_by IS 'class=internal';

--
-- Name: COLUMN fee_schedule_versions.decided_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedule_versions.decided_at IS 'class=internal';

--
-- Name: COLUMN fee_schedule_versions.decision_reason_code; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedule_versions.decision_reason_code IS 'class=internal';

--
-- Name: COLUMN fee_schedule_versions.row_version; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedule_versions.row_version IS 'class=internal';

--
-- Name: COLUMN fee_schedule_versions.updated_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedule_versions.updated_at IS 'class=internal';

--
-- Name: fee_schedules; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.fee_schedules (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    scope text NOT NULL,
    program_id uuid,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT fee_schedules_code_format CHECK ((code ~ '^[a-z][a-z0-9_.-]{0,63}$'::text)),
    CONSTRAINT fee_schedules_name_shape CHECK ((((char_length(name) >= 1) AND (char_length(name) <= 200)) AND (name !~ '[[:cntrl:]]'::text))),
    CONSTRAINT fee_schedules_scope_known CHECK ((scope = ANY (ARRAY['hq_default'::text, 'local'::text])))
);

ALTER TABLE ONLY finance.fee_schedules FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.fee_schedules OWNER TO app_migrator;

--
-- Name: TABLE fee_schedules; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.fee_schedules IS 'Fee schedules: HQ default or a franchise''s local tuition (DM-2, FINF-01); prices live in versioned items.';

--
-- Name: COLUMN fee_schedules.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedules.tenant_id IS 'class=internal';

--
-- Name: COLUMN fee_schedules.id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedules.id IS 'class=internal';

--
-- Name: COLUMN fee_schedules.code; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedules.code IS 'class=internal';

--
-- Name: COLUMN fee_schedules.name; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedules.name IS 'class=internal';

--
-- Name: COLUMN fee_schedules.scope; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedules.scope IS 'class=internal';

--
-- Name: COLUMN fee_schedules.program_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedules.program_id IS 'class=internal';

--
-- Name: COLUMN fee_schedules.created_by; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedules.created_by IS 'class=internal';

--
-- Name: COLUMN fee_schedules.created_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.fee_schedules.created_at IS 'class=internal';

--
-- Name: idempotency_keys; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.idempotency_keys (
    tenant_id uuid NOT NULL,
    principal_id uuid NOT NULL,
    key text NOT NULL,
    route text NOT NULL,
    request_hash bytea NOT NULL,
    status_code smallint NOT NULL,
    resource_type text,
    resource_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone DEFAULT (now() + '24:00:00'::interval) NOT NULL,
    CONSTRAINT idempotency_keys_hash_size CHECK ((length(request_hash) = 32)),
    CONSTRAINT idempotency_keys_key_format CHECK ((key ~ '^[A-Za-z0-9_.:-]{8,128}$'::text)),
    CONSTRAINT idempotency_keys_resource_pair CHECK (((resource_type IS NULL) = (resource_id IS NULL))),
    CONSTRAINT idempotency_keys_resource_type_format CHECK ((resource_type ~ '^[a-z][a-z0-9_.]{0,63}$'::text)),
    CONSTRAINT idempotency_keys_retention CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '7 days'::interval)))),
    CONSTRAINT idempotency_keys_route_format CHECK ((route ~ '^(POST|PUT|PATCH|DELETE) /[A-Za-z0-9_/:{}.-]{0,199}$'::text)),
    CONSTRAINT idempotency_keys_status_success CHECK (((status_code >= 200) AND (status_code <= 299)))
);

ALTER TABLE ONLY finance.idempotency_keys FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.idempotency_keys OWNER TO app_migrator;

--
-- Name: TABLE idempotency_keys; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.idempotency_keys IS 'Idempotency keys of finance routes, scoped by (tenant, principal, key), with the request hash and result; no response body (D13, SRS §19).';

--
-- Name: COLUMN idempotency_keys.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.idempotency_keys.tenant_id IS 'class=internal';

--
-- Name: COLUMN idempotency_keys.principal_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.idempotency_keys.principal_id IS 'class=internal';

--
-- Name: COLUMN idempotency_keys.key; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.idempotency_keys.key IS 'class=internal';

--
-- Name: COLUMN idempotency_keys.route; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.idempotency_keys.route IS 'class=internal';

--
-- Name: COLUMN idempotency_keys.request_hash; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.idempotency_keys.request_hash IS 'class=internal';

--
-- Name: COLUMN idempotency_keys.status_code; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.idempotency_keys.status_code IS 'class=internal';

--
-- Name: COLUMN idempotency_keys.resource_type; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.idempotency_keys.resource_type IS 'class=internal';

--
-- Name: COLUMN idempotency_keys.resource_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.idempotency_keys.resource_id IS 'class=internal';

--
-- Name: COLUMN idempotency_keys.created_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.idempotency_keys.created_at IS 'class=internal';

--
-- Name: COLUMN idempotency_keys.expires_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.idempotency_keys.expires_at IS 'class=internal';

--
-- Name: installment_plan_lines; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.installment_plan_lines (
    tenant_id uuid NOT NULL,
    plan_id uuid NOT NULL,
    line_no integer NOT NULL,
    due_offset_days integer,
    due_on date,
    share_bp integer NOT NULL,
    CONSTRAINT installment_plan_lines_due_range CHECK (((due_on >= '2000-01-01'::date) AND (due_on < '2200-01-01'::date))),
    CONSTRAINT installment_plan_lines_no_range CHECK (((line_no >= 1) AND (line_no <= 24))),
    CONSTRAINT installment_plan_lines_offset_range CHECK (((due_offset_days >= 0) AND (due_offset_days <= 730))),
    CONSTRAINT installment_plan_lines_one_due CHECK (((due_offset_days IS NULL) <> (due_on IS NULL))),
    CONSTRAINT installment_plan_lines_share_range CHECK (((share_bp >= 1) AND (share_bp <= 10000)))
);

ALTER TABLE ONLY finance.installment_plan_lines FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.installment_plan_lines OWNER TO app_migrator;

--
-- Name: TABLE installment_plan_lines; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.installment_plan_lines IS 'Installments of a plan: a share of the total in basis points and when it is due.';

--
-- Name: COLUMN installment_plan_lines.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.installment_plan_lines.tenant_id IS 'class=internal';

--
-- Name: COLUMN installment_plan_lines.plan_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.installment_plan_lines.plan_id IS 'class=internal';

--
-- Name: COLUMN installment_plan_lines.line_no; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.installment_plan_lines.line_no IS 'class=internal';

--
-- Name: COLUMN installment_plan_lines.due_offset_days; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.installment_plan_lines.due_offset_days IS 'class=internal';

--
-- Name: COLUMN installment_plan_lines.due_on; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.installment_plan_lines.due_on IS 'class=internal';

--
-- Name: COLUMN installment_plan_lines.share_bp; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.installment_plan_lines.share_bp IS 'class=internal';

--
-- Name: installment_plans; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.installment_plans (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    fee_schedule_version_id uuid NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT installment_plans_code_format CHECK ((code ~ '^[a-z][a-z0-9_.-]{0,63}$'::text)),
    CONSTRAINT installment_plans_name_shape CHECK ((((char_length(name) >= 1) AND (char_length(name) <= 200)) AND (name !~ '[[:cntrl:]]'::text)))
);

ALTER TABLE ONLY finance.installment_plans FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.installment_plans OWNER TO app_migrator;

--
-- Name: TABLE installment_plans; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.installment_plans IS 'Installment plans of a fee schedule version (CMS-FIN-01); added only while the version is a draft.';

--
-- Name: COLUMN installment_plans.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.installment_plans.tenant_id IS 'class=internal';

--
-- Name: COLUMN installment_plans.id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.installment_plans.id IS 'class=internal';

--
-- Name: COLUMN installment_plans.fee_schedule_version_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.installment_plans.fee_schedule_version_id IS 'class=internal';

--
-- Name: COLUMN installment_plans.code; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.installment_plans.code IS 'class=internal';

--
-- Name: COLUMN installment_plans.name; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.installment_plans.name IS 'class=internal';

--
-- Name: COLUMN installment_plans.created_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.installment_plans.created_at IS 'class=internal';

--
-- Name: invoice_bill_to; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.invoice_bill_to (
    tenant_id uuid NOT NULL,
    invoice_id uuid NOT NULL,
    dek_id uuid NOT NULL,
    legal_name_enc bytea NOT NULL,
    address_enc bytea,
    tax_id_enc bytea,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT invoice_bill_to_address_envelope CHECK ((("substring"(address_enc, 1, 4) = '\x49564501'::bytea) AND ((length(address_enc) >= 33) AND (length(address_enc) <= 4096)))),
    CONSTRAINT invoice_bill_to_name_envelope CHECK ((("substring"(legal_name_enc, 1, 4) = '\x49564501'::bytea) AND ((length(legal_name_enc) >= 33) AND (length(legal_name_enc) <= 4096)))),
    CONSTRAINT invoice_bill_to_tax_id_envelope CHECK ((("substring"(tax_id_enc, 1, 4) = '\x49564501'::bytea) AND ((length(tax_id_enc) >= 33) AND (length(tax_id_enc) <= 4096))))
);

ALTER TABLE ONLY finance.invoice_bill_to FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.invoice_bill_to OWNER TO app_migrator;

--
-- Name: TABLE invoice_bill_to; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.invoice_bill_to IS 'The bill-to details as issued: a legal-retention copy encrypted under the book''s finance key (03 §2.11, §3.2).';

--
-- Name: COLUMN invoice_bill_to.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_bill_to.tenant_id IS 'class=internal';

--
-- Name: COLUMN invoice_bill_to.invoice_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_bill_to.invoice_id IS 'class=internal';

--
-- Name: COLUMN invoice_bill_to.dek_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_bill_to.dek_id IS 'class=internal';

--
-- Name: COLUMN invoice_bill_to.legal_name_enc; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_bill_to.legal_name_enc IS 'class=confidential; encrypted';

--
-- Name: COLUMN invoice_bill_to.address_enc; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_bill_to.address_enc IS 'class=confidential; encrypted';

--
-- Name: COLUMN invoice_bill_to.tax_id_enc; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_bill_to.tax_id_enc IS 'class=confidential; encrypted';

--
-- Name: COLUMN invoice_bill_to.created_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_bill_to.created_at IS 'class=internal';

--
-- Name: invoice_installments; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.invoice_installments (
    tenant_id uuid NOT NULL,
    invoice_id uuid NOT NULL,
    installment_no integer NOT NULL,
    due_on date NOT NULL,
    amount_minor bigint NOT NULL,
    CONSTRAINT invoice_installments_amount_range CHECK ((amount_minor >= 0)),
    CONSTRAINT invoice_installments_due_range CHECK (((due_on >= '2000-01-01'::date) AND (due_on < '2200-01-01'::date))),
    CONSTRAINT invoice_installments_no_range CHECK (((installment_no >= 1) AND (installment_no <= 24)))
);

ALTER TABLE ONLY finance.invoice_installments FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.invoice_installments OWNER TO app_migrator;

--
-- Name: TABLE invoice_installments; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.invoice_installments IS 'The due schedule of an issued invoice, from its installment plan; adds up to the invoice total.';

--
-- Name: COLUMN invoice_installments.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_installments.tenant_id IS 'class=internal';

--
-- Name: COLUMN invoice_installments.invoice_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_installments.invoice_id IS 'class=internal';

--
-- Name: COLUMN invoice_installments.installment_no; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_installments.installment_no IS 'class=internal';

--
-- Name: COLUMN invoice_installments.due_on; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_installments.due_on IS 'class=confidential';

--
-- Name: COLUMN invoice_installments.amount_minor; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.invoice_installments.amount_minor IS 'class=confidential';

--
-- Name: journal_entries; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.journal_entries (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    period_id uuid NOT NULL,
    effective_on date NOT NULL,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    kind text NOT NULL,
    description text,
    reason_code text,
    source_module text,
    source_type text,
    source_id uuid,
    idempotency_key text NOT NULL,
    request_hash bytea NOT NULL,
    reverses_entry_id uuid,
    created_xid xid8 DEFAULT pg_current_xact_id() NOT NULL,
    posted_by_type text NOT NULL,
    posted_by uuid,
    CONSTRAINT journal_entries_description_shape CHECK ((((char_length(description) >= 1) AND (char_length(description) <= 500)) AND (description !~ '[[:cntrl:]]'::text))),
    CONSTRAINT journal_entries_effective_range CHECK (((effective_on >= '2000-01-01'::date) AND (effective_on < '2200-01-01'::date))),
    CONSTRAINT journal_entries_hash_size CHECK ((length(request_hash) = 32)),
    CONSTRAINT journal_entries_key_format CHECK ((idempotency_key ~ '^[A-Za-z0-9_.:-]{8,128}$'::text)),
    CONSTRAINT journal_entries_kind_known CHECK ((kind = ANY (ARRAY['invoice'::text, 'payment'::text, 'allocation'::text, 'refund'::text, 'dispute'::text, 'credit_note'::text, 'revenue_recognition'::text, 'settlement'::text, 'fx'::text, 'payout'::text, 'adjustment'::text, 'reversal'::text]))),
    CONSTRAINT journal_entries_posted_by_present CHECK (((posted_by_type = 'system'::text) = (posted_by IS NULL))),
    CONSTRAINT journal_entries_posted_by_type_known CHECK ((posted_by_type = ANY (ARRAY['person'::text, 'service'::text, 'system'::text]))),
    CONSTRAINT journal_entries_reason_code_format CHECK ((reason_code ~ '^[a-z0-9][a-z0-9_.:-]{0,63}$'::text)),
    CONSTRAINT journal_entries_reversal_fields CHECK ((((kind = 'reversal'::text) = (reverses_entry_id IS NOT NULL)) AND ((kind <> 'reversal'::text) OR (reason_code IS NOT NULL)))),
    CONSTRAINT journal_entries_source_fields CHECK ((((source_type IS NULL) = (source_id IS NULL)) AND ((source_type IS NULL) OR (source_module IS NOT NULL)))),
    CONSTRAINT journal_entries_source_module_format CHECK ((source_module ~ '^[a-z][a-z0-9_]{0,31}$'::text)),
    CONSTRAINT journal_entries_source_type_format CHECK ((source_type ~ '^[a-z][a-z0-9_.]{0,63}$'::text))
);

ALTER TABLE ONLY finance.journal_entries FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.journal_entries OWNER TO app_migrator;

--
-- Name: TABLE journal_entries; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.journal_entries IS 'Append-only journal entries; sealed at commit; corrections are reversal entries (D6, D8).';

--
-- Name: COLUMN journal_entries.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_entries.tenant_id IS 'class=internal';

--
-- Name: COLUMN journal_entries.id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_entries.id IS 'class=internal';

--
-- Name: COLUMN journal_entries.period_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_entries.period_id IS 'class=internal';

--
-- Name: COLUMN journal_entries.effective_on; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_entries.effective_on IS 'class=confidential';

--
-- Name: COLUMN journal_entries.recorded_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_entries.recorded_at IS 'class=internal';

--
-- Name: COLUMN journal_entries.kind; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_entries.kind IS 'class=confidential';

--
-- Name: COLUMN journal_entries.description; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_entries.description IS 'class=confidential';

--
-- Name: COLUMN journal_entries.reason_code; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_entries.reason_code IS 'class=confidential';

--
-- Name: COLUMN journal_entries.source_module; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_entries.source_module IS 'class=internal';

--
-- Name: COLUMN journal_entries.source_type; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_entries.source_type IS 'class=internal';

--
-- Name: COLUMN journal_entries.source_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_entries.source_id IS 'class=internal';

--
-- Name: COLUMN journal_entries.idempotency_key; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_entries.idempotency_key IS 'class=internal';

--
-- Name: COLUMN journal_entries.request_hash; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_entries.request_hash IS 'class=internal';

--
-- Name: COLUMN journal_entries.reverses_entry_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_entries.reverses_entry_id IS 'class=internal';

--
-- Name: COLUMN journal_entries.created_xid; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_entries.created_xid IS 'class=internal';

--
-- Name: COLUMN journal_entries.posted_by_type; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_entries.posted_by_type IS 'class=internal';

--
-- Name: COLUMN journal_entries.posted_by; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.journal_entries.posted_by IS 'class=internal';

--
-- Name: status_history; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.status_history (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    entity_type text NOT NULL,
    entity_id uuid NOT NULL,
    from_status text,
    to_status text NOT NULL,
    effective_at timestamp with time zone NOT NULL,
    reason_code text,
    reason text,
    actor_type text NOT NULL,
    actor_id uuid,
    correlation_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT status_history_actor_id_present CHECK (((actor_type = 'system'::text) OR (actor_id IS NOT NULL))),
    CONSTRAINT status_history_actor_type_known CHECK ((actor_type = ANY (ARRAY['person'::text, 'service'::text, 'agent'::text, 'system'::text]))),
    CONSTRAINT status_history_effective_at_range CHECK ((isfinite(effective_at) AND ((effective_at >= '2000-01-01 00:00:00+00'::timestamp with time zone) AND (effective_at <= '2200-01-01 00:00:00+00'::timestamp with time zone)))),
    CONSTRAINT status_history_entity_type_format CHECK ((entity_type ~ '^[a-z][a-z0-9_.]{0,63}$'::text)),
    CONSTRAINT status_history_from_status_format CHECK ((from_status ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT status_history_reason_code_format CHECK ((reason_code ~ '^[a-z0-9][a-z0-9_.:-]{0,63}$'::text)),
    CONSTRAINT status_history_reason_shape CHECK ((((char_length(reason) >= 1) AND (char_length(reason) <= 1000)) AND (reason !~ '[[:cntrl:]]'::text))),
    CONSTRAINT status_history_status_changes CHECK ((from_status IS DISTINCT FROM to_status)),
    CONSTRAINT status_history_to_status_format CHECK ((to_status ~ '^[a-z][a-z0-9_]{0,63}$'::text))
);

ALTER TABLE ONLY finance.status_history FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.status_history OWNER TO app_migrator;

--
-- Name: TABLE status_history; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.status_history IS 'Append-only business status timeline of finance entities (D8, D9); security events go to the audit log.';

--
-- Name: COLUMN status_history.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.status_history.tenant_id IS 'class=internal';

--
-- Name: COLUMN status_history.id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.status_history.id IS 'class=internal';

--
-- Name: COLUMN status_history.entity_type; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.status_history.entity_type IS 'class=internal';

--
-- Name: COLUMN status_history.entity_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.status_history.entity_id IS 'class=internal';

--
-- Name: COLUMN status_history.from_status; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.status_history.from_status IS 'class=internal';

--
-- Name: COLUMN status_history.to_status; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.status_history.to_status IS 'class=internal';

--
-- Name: COLUMN status_history.effective_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.status_history.effective_at IS 'class=internal';

--
-- Name: COLUMN status_history.reason_code; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.status_history.reason_code IS 'class=internal';

--
-- Name: COLUMN status_history.reason; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.status_history.reason IS 'class=confidential; free text written by staff';

--
-- Name: COLUMN status_history.actor_type; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.status_history.actor_type IS 'class=internal';

--
-- Name: COLUMN status_history.actor_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.status_history.actor_id IS 'class=internal';

--
-- Name: COLUMN status_history.correlation_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.status_history.correlation_id IS 'class=internal';

--
-- Name: COLUMN status_history.created_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.status_history.created_at IS 'class=internal';

--
-- Name: student_awards; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.student_awards (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    student_person_id uuid NOT NULL,
    fee_tenant_id uuid NOT NULL,
    fee_schedule_version_id uuid NOT NULL,
    kind text NOT NULL,
    applies_to_kind text DEFAULT 'tuition'::text NOT NULL,
    amount_minor bigint,
    currency text,
    percent_bp integer,
    reason_code text NOT NULL,
    status text DEFAULT 'requested'::text NOT NULL,
    requested_by uuid NOT NULL,
    requested_at timestamp with time zone DEFAULT now() NOT NULL,
    decided_by uuid,
    decided_at timestamp with time zone,
    decision_reason_code text,
    row_version integer DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT student_awards_amount_or_percent CHECK ((((amount_minor IS NOT NULL) AND (currency IS NOT NULL)) <> (percent_bp IS NOT NULL))),
    CONSTRAINT student_awards_amount_range CHECK (((amount_minor > 0) AND (amount_minor < '1000000000000000'::bigint))),
    CONSTRAINT student_awards_applies_to_known CHECK ((applies_to_kind = ANY (ARRAY['tuition'::text, 'application'::text, 'service'::text, 'per_student'::text]))),
    CONSTRAINT student_awards_currency_format CHECK ((currency ~ '^[A-Z]{3}$'::text)),
    CONSTRAINT student_awards_currency_with_amount CHECK (((amount_minor IS NULL) = (currency IS NULL))),
    CONSTRAINT student_awards_decision_fields CHECK (((status <> 'requested'::text) OR ((decided_by IS NULL) AND (decided_at IS NULL)))),
    CONSTRAINT student_awards_decision_reason_known CHECK ((decision_reason_code = ANY (ARRAY['incomplete'::text, 'incorrect_amount'::text, 'not_eligible'::text, 'duplicate'::text, 'policy'::text, 'other'::text]))),
    CONSTRAINT student_awards_kind_known CHECK ((kind = ANY (ARRAY['scholarship'::text, 'waiver'::text, 'discount'::text]))),
    CONSTRAINT student_awards_not_own CHECK ((requested_by <> student_person_id)),
    CONSTRAINT student_awards_percent_range CHECK (((percent_bp >= 1) AND (percent_bp <= 10000))),
    CONSTRAINT student_awards_reason_known CHECK ((reason_code = ANY (ARRAY['merit'::text, 'need'::text, 'sibling'::text, 'staff'::text, 'partner'::text, 'policy'::text, 'other'::text]))),
    CONSTRAINT student_awards_row_version_positive CHECK ((row_version > 0)),
    CONSTRAINT student_awards_status_known CHECK ((status = ANY (ARRAY['requested'::text, 'approved'::text, 'rejected'::text]))),
    CONSTRAINT student_awards_two_people CHECK (((status = 'requested'::text) OR ((decided_by IS NOT NULL) AND (decided_at IS NOT NULL) AND (decided_by <> requested_by) AND (decided_by <> student_person_id))))
);

ALTER TABLE ONLY finance.student_awards FORCE ROW LEVEL SECURITY;

ALTER TABLE finance.student_awards OWNER TO app_migrator;

--
-- Name: TABLE student_awards; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.student_awards IS 'Scholarships, waivers and discounts on a fee version, approved by a second person (CMS-FIN-01).';

--
-- Name: COLUMN student_awards.tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.tenant_id IS 'class=internal';

--
-- Name: COLUMN student_awards.id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.id IS 'class=internal';

--
-- Name: COLUMN student_awards.student_person_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.student_person_id IS 'class=confidential';

--
-- Name: COLUMN student_awards.fee_tenant_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.fee_tenant_id IS 'class=internal';

--
-- Name: COLUMN student_awards.fee_schedule_version_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.fee_schedule_version_id IS 'class=internal';

--
-- Name: COLUMN student_awards.kind; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.kind IS 'class=confidential';

--
-- Name: COLUMN student_awards.applies_to_kind; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.applies_to_kind IS 'class=internal';

--
-- Name: COLUMN student_awards.amount_minor; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.amount_minor IS 'class=confidential';

--
-- Name: COLUMN student_awards.currency; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.currency IS 'class=internal';

--
-- Name: COLUMN student_awards.percent_bp; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.percent_bp IS 'class=confidential';

--
-- Name: COLUMN student_awards.reason_code; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.reason_code IS 'class=confidential';

--
-- Name: COLUMN student_awards.status; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.status IS 'class=internal';

--
-- Name: COLUMN student_awards.requested_by; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.requested_by IS 'class=internal';

--
-- Name: COLUMN student_awards.requested_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.requested_at IS 'class=internal';

--
-- Name: COLUMN student_awards.decided_by; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.decided_by IS 'class=internal';

--
-- Name: COLUMN student_awards.decided_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.decided_at IS 'class=internal';

--
-- Name: COLUMN student_awards.decision_reason_code; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.decision_reason_code IS 'class=internal';

--
-- Name: COLUMN student_awards.row_version; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.row_version IS 'class=internal';

--
-- Name: COLUMN student_awards.updated_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.student_awards.updated_at IS 'class=internal';

--
-- Name: tax_codes; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.tax_codes (
    id uuid NOT NULL,
    jurisdiction text NOT NULL,
    code text NOT NULL,
    description text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tax_codes_code_format CHECK ((code ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT tax_codes_description_shape CHECK (((char_length(description) >= 1) AND (char_length(description) <= 2000))),
    CONSTRAINT tax_codes_jurisdiction_format CHECK ((jurisdiction ~ '^[A-Z]{2}(-[A-Z0-9]{1,3})?$'::text))
);

ALTER TABLE finance.tax_codes OWNER TO app_migrator;

--
-- Name: TABLE tax_codes; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.tax_codes IS 'Tax codes per jurisdiction (03 §2.11).';

--
-- Name: COLUMN tax_codes.id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.tax_codes.id IS 'class=public';

--
-- Name: COLUMN tax_codes.jurisdiction; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.tax_codes.jurisdiction IS 'class=public';

--
-- Name: COLUMN tax_codes.code; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.tax_codes.code IS 'class=public';

--
-- Name: COLUMN tax_codes.description; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.tax_codes.description IS 'class=public';

--
-- Name: COLUMN tax_codes.created_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.tax_codes.created_at IS 'class=internal';

--
-- Name: tax_rate_versions; Type: TABLE; Schema: finance; Owner: app_migrator
--

CREATE TABLE finance.tax_rate_versions (
    id uuid NOT NULL,
    tax_code_id uuid NOT NULL,
    rate_bp integer NOT NULL,
    rounding_scope text NOT NULL,
    rounding_mode text NOT NULL,
    valid_from date NOT NULL,
    valid_to date,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tax_rate_versions_mode_known CHECK ((rounding_mode = ANY (ARRAY['half_up'::text, 'half_even'::text]))),
    CONSTRAINT tax_rate_versions_rate_range CHECK (((rate_bp >= 0) AND (rate_bp <= 10000))),
    CONSTRAINT tax_rate_versions_scope_known CHECK ((rounding_scope = ANY (ARRAY['line'::text, 'invoice'::text]))),
    CONSTRAINT tax_rate_versions_valid_range CHECK (((valid_to IS NULL) OR (valid_to > valid_from)))
);

ALTER TABLE finance.tax_rate_versions OWNER TO app_migrator;

--
-- Name: TABLE tax_rate_versions; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON TABLE finance.tax_rate_versions IS 'Tax rates over time with their rounding rule; never edited (FINF-03).';

--
-- Name: COLUMN tax_rate_versions.id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.tax_rate_versions.id IS 'class=public';

--
-- Name: COLUMN tax_rate_versions.tax_code_id; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.tax_rate_versions.tax_code_id IS 'class=public';

--
-- Name: COLUMN tax_rate_versions.rate_bp; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.tax_rate_versions.rate_bp IS 'class=public';

--
-- Name: COLUMN tax_rate_versions.rounding_scope; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.tax_rate_versions.rounding_scope IS 'class=public';

--
-- Name: COLUMN tax_rate_versions.rounding_mode; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.tax_rate_versions.rounding_mode IS 'class=public';

--
-- Name: COLUMN tax_rate_versions.valid_from; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.tax_rate_versions.valid_from IS 'class=public';

--
-- Name: COLUMN tax_rate_versions.valid_to; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.tax_rate_versions.valid_to IS 'class=public';

--
-- Name: COLUMN tax_rate_versions.created_at; Type: COMMENT; Schema: finance; Owner: app_migrator
--

COMMENT ON COLUMN finance.tax_rate_versions.created_at IS 'class=internal';

--
-- Name: territories; Type: TABLE; Schema: franchise; Owner: app_migrator
--

CREATE TABLE franchise.territories (
    id uuid NOT NULL,
    country_code text NOT NULL,
    parent_id uuid,
    area_code text NOT NULL,
    level text NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT territories_area_format CHECK ((area_code ~ '^[A-Z0-9][A-Z0-9-]{0,15}$'::text)),
    CONSTRAINT territories_country_format CHECK ((country_code ~ '^[A-Z]{2}$'::text)),
    CONSTRAINT territories_level_known CHECK ((level = ANY (ARRAY['country'::text, 'region'::text, 'district'::text, 'city'::text]))),
    CONSTRAINT territories_name_shape CHECK ((((char_length(name) >= 1) AND (char_length(name) <= 200)) AND (name !~ '[[:cntrl:]]'::text))),
    CONSTRAINT territories_root_is_country CHECK (((level = 'country'::text) = (parent_id IS NULL)))
);

ALTER TABLE franchise.territories OWNER TO app_migrator;

--
-- Name: TABLE territories; Type: COMMENT; Schema: franchise; Owner: app_migrator
--

COMMENT ON TABLE franchise.territories IS 'Administrative-area tree for territory rights (DB-19, FMS-03).';

--
-- Name: COLUMN territories.id; Type: COMMENT; Schema: franchise; Owner: app_migrator
--

COMMENT ON COLUMN franchise.territories.id IS 'class=public';

--
-- Name: COLUMN territories.country_code; Type: COMMENT; Schema: franchise; Owner: app_migrator
--

COMMENT ON COLUMN franchise.territories.country_code IS 'class=public';

--
-- Name: COLUMN territories.parent_id; Type: COMMENT; Schema: franchise; Owner: app_migrator
--

COMMENT ON COLUMN franchise.territories.parent_id IS 'class=public';

--
-- Name: COLUMN territories.area_code; Type: COMMENT; Schema: franchise; Owner: app_migrator
--

COMMENT ON COLUMN franchise.territories.area_code IS 'class=public';

--
-- Name: COLUMN territories.level; Type: COMMENT; Schema: franchise; Owner: app_migrator
--

COMMENT ON COLUMN franchise.territories.level IS 'class=public';

--
-- Name: COLUMN territories.name; Type: COMMENT; Schema: franchise; Owner: app_migrator
--

COMMENT ON COLUMN franchise.territories.name IS 'class=public';

--
-- Name: COLUMN territories.created_at; Type: COMMENT; Schema: franchise; Owner: app_migrator
--

COMMENT ON COLUMN franchise.territories.created_at IS 'class=internal';

--
-- Name: territory_closure; Type: TABLE; Schema: franchise; Owner: app_migrator
--

CREATE TABLE franchise.territory_closure (
    ancestor_id uuid NOT NULL,
    descendant_id uuid NOT NULL,
    depth integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT territory_closure_depth_range CHECK (((depth >= 0) AND (depth <= 10))),
    CONSTRAINT territory_closure_self CHECK (((depth = 0) = (ancestor_id = descendant_id)))
);

ALTER TABLE franchise.territory_closure OWNER TO app_migrator;

--
-- Name: TABLE territory_closure; Type: COMMENT; Schema: franchise; Owner: app_migrator
--

COMMENT ON TABLE franchise.territory_closure IS 'Every ancestor of every territory, with the distance (03 §2.4).';

--
-- Name: COLUMN territory_closure.ancestor_id; Type: COMMENT; Schema: franchise; Owner: app_migrator
--

COMMENT ON COLUMN franchise.territory_closure.ancestor_id IS 'class=public';

--
-- Name: COLUMN territory_closure.descendant_id; Type: COMMENT; Schema: franchise; Owner: app_migrator
--

COMMENT ON COLUMN franchise.territory_closure.descendant_id IS 'class=public';

--
-- Name: COLUMN territory_closure.depth; Type: COMMENT; Schema: franchise; Owner: app_migrator
--

COMMENT ON COLUMN franchise.territory_closure.depth IS 'class=public';

--
-- Name: COLUMN territory_closure.created_at; Type: COMMENT; Schema: franchise; Owner: app_migrator
--

COMMENT ON COLUMN franchise.territory_closure.created_at IS 'class=internal';

--
-- Name: deliveries; Type: TABLE; Schema: notifications; Owner: app_migrator
--

CREATE TABLE notifications.deliveries (
    tenant_id uuid NOT NULL,
    id uuid DEFAULT app.uuidv7() NOT NULL,
    template_version_id uuid NOT NULL,
    channel text NOT NULL,
    subject_type text NOT NULL,
    subject_id uuid NOT NULL,
    person_id uuid,
    status text DEFAULT 'pending'::text NOT NULL,
    provider_code text,
    provider_ref text,
    attempts integer DEFAULT 0 NOT NULL,
    last_error_code text,
    lease_expires_at timestamp with time zone,
    sent_at timestamp with time zone,
    row_version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT deliveries_attempts_range CHECK (((attempts >= 0) AND (attempts <= 1000))),
    CONSTRAINT deliveries_channel_known CHECK ((channel = 'email'::text)),
    CONSTRAINT deliveries_error_code_format CHECK ((last_error_code ~ '^[a-z][a-z0-9_]*(\.[a-z0-9_]+){1,3}$'::text)),
    CONSTRAINT deliveries_lease_while_sending CHECK (((status = 'sending'::text) = (lease_expires_at IS NOT NULL))),
    CONSTRAINT deliveries_provider_known CHECK ((provider_code = ANY (ARRAY['ses'::text, 'local-sink'::text]))),
    CONSTRAINT deliveries_provider_ref_format CHECK ((provider_ref ~ '^[A-Za-z0-9_.:@+/=<>-]{1,255}$'::text)),
    CONSTRAINT deliveries_row_version_positive CHECK ((row_version > 0)),
    CONSTRAINT deliveries_sent_fields CHECK (((status = 'sent'::text) = (sent_at IS NOT NULL))),
    CONSTRAINT deliveries_status_known CHECK ((status = ANY (ARRAY['pending'::text, 'sending'::text, 'sent'::text, 'failed'::text, 'rejected'::text, 'skipped'::text]))),
    CONSTRAINT deliveries_subject_type_format CHECK ((subject_type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$'::text))
)
PARTITION BY RANGE (id);

ALTER TABLE ONLY notifications.deliveries FORCE ROW LEVEL SECURITY;

ALTER TABLE notifications.deliveries OWNER TO app_migrator;

--
-- Name: TABLE deliveries; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON TABLE notifications.deliveries IS 'One message to one recipient (data model 2.15). IDs and codes only: rendered and addressed at send time.';

--
-- Name: COLUMN deliveries.tenant_id; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.deliveries.tenant_id IS 'class=internal';

--
-- Name: COLUMN deliveries.id; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.deliveries.id IS 'class=internal';

--
-- Name: COLUMN deliveries.template_version_id; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.deliveries.template_version_id IS 'class=internal';

--
-- Name: COLUMN deliveries.channel; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.deliveries.channel IS 'class=internal';

--
-- Name: COLUMN deliveries.subject_type; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.deliveries.subject_type IS 'class=internal';

--
-- Name: COLUMN deliveries.subject_id; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.deliveries.subject_id IS 'class=internal';

--
-- Name: COLUMN deliveries.person_id; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.deliveries.person_id IS 'class=internal';

--
-- Name: COLUMN deliveries.status; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.deliveries.status IS 'class=internal';

--
-- Name: COLUMN deliveries.provider_code; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.deliveries.provider_code IS 'class=internal';

--
-- Name: COLUMN deliveries.provider_ref; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.deliveries.provider_ref IS 'class=internal';

--
-- Name: COLUMN deliveries.attempts; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.deliveries.attempts IS 'class=internal';

--
-- Name: COLUMN deliveries.last_error_code; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.deliveries.last_error_code IS 'class=internal';

--
-- Name: COLUMN deliveries.lease_expires_at; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.deliveries.lease_expires_at IS 'class=internal';

--
-- Name: COLUMN deliveries.sent_at; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.deliveries.sent_at IS 'class=internal';

--
-- Name: COLUMN deliveries.row_version; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.deliveries.row_version IS 'class=internal';

--
-- Name: COLUMN deliveries.created_at; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.deliveries.created_at IS 'class=internal';

--
-- Name: COLUMN deliveries.updated_at; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.deliveries.updated_at IS 'class=internal';

--
-- Name: delivery_keys; Type: TABLE; Schema: notifications; Owner: app_migrator
--

CREATE TABLE notifications.delivery_keys (
    tenant_id uuid NOT NULL,
    idempotency_key text NOT NULL,
    delivery_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT delivery_keys_key_format CHECK ((idempotency_key ~ '^[a-z0-9_.:-]{1,255}$'::text))
);

ALTER TABLE ONLY notifications.delivery_keys FORCE ROW LEVEL SECURITY;

ALTER TABLE notifications.delivery_keys OWNER TO app_migrator;

--
-- Name: TABLE delivery_keys; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON TABLE notifications.delivery_keys IS 'Exactly-once keys of deliveries (CMS-AWARD-05); not partitioned, purged after 30 days.';

--
-- Name: COLUMN delivery_keys.tenant_id; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.delivery_keys.tenant_id IS 'class=internal';

--
-- Name: COLUMN delivery_keys.idempotency_key; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.delivery_keys.idempotency_key IS 'class=internal';

--
-- Name: COLUMN delivery_keys.delivery_id; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.delivery_keys.delivery_id IS 'class=internal';

--
-- Name: COLUMN delivery_keys.created_at; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.delivery_keys.created_at IS 'class=internal';

--
-- Name: preferences; Type: TABLE; Schema: notifications; Owner: app_migrator
--

CREATE TABLE notifications.preferences (
    person_id uuid NOT NULL,
    channel text NOT NULL,
    topic text NOT NULL,
    enabled boolean NOT NULL,
    row_version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT preferences_channel_known CHECK ((channel = ANY (ARRAY['email'::text, 'in_app'::text, 'sms'::text]))),
    CONSTRAINT preferences_row_version_positive CHECK ((row_version > 0)),
    CONSTRAINT preferences_topic_format CHECK ((topic ~ '^[a-z][a-z0-9_]{0,63}$'::text))
);

ALTER TABLE ONLY notifications.preferences FORCE ROW LEVEL SECURITY;

ALTER TABLE notifications.preferences OWNER TO app_migrator;

--
-- Name: TABLE preferences; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON TABLE notifications.preferences IS 'A person''s notification opt-outs per channel and topic (data model 2.15). Mandatory messages ignore them.';

--
-- Name: COLUMN preferences.person_id; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.preferences.person_id IS 'class=internal';

--
-- Name: COLUMN preferences.channel; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.preferences.channel IS 'class=internal';

--
-- Name: COLUMN preferences.topic; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.preferences.topic IS 'class=internal';

--
-- Name: COLUMN preferences.enabled; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.preferences.enabled IS 'class=internal';

--
-- Name: COLUMN preferences.row_version; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.preferences.row_version IS 'class=internal';

--
-- Name: COLUMN preferences.created_at; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.preferences.created_at IS 'class=internal';

--
-- Name: COLUMN preferences.updated_at; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.preferences.updated_at IS 'class=internal';

--
-- Name: template_versions; Type: TABLE; Schema: notifications; Owner: app_migrator
--

CREATE TABLE notifications.template_versions (
    id uuid DEFAULT app.uuidv7() NOT NULL,
    template_id uuid NOT NULL,
    version_no integer NOT NULL,
    locale text NOT NULL,
    body_sha256 bytea NOT NULL,
    status text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT template_versions_hash_size CHECK ((length(body_sha256) = 32)),
    CONSTRAINT template_versions_locale_format CHECK ((locale ~ '^[a-z]{2}(-[A-Z]{2})?$'::text)),
    CONSTRAINT template_versions_status_known CHECK ((status = ANY (ARRAY['active'::text, 'retired'::text]))),
    CONSTRAINT template_versions_version_positive CHECK ((version_no >= 1))
);

ALTER TABLE notifications.template_versions OWNER TO app_migrator;

--
-- Name: TABLE template_versions; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON TABLE notifications.template_versions IS 'Template versions (data model 2.15). The content is in reviewed code; body_sha256 pins it.';

--
-- Name: COLUMN template_versions.id; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.template_versions.id IS 'class=internal';

--
-- Name: COLUMN template_versions.template_id; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.template_versions.template_id IS 'class=internal';

--
-- Name: COLUMN template_versions.version_no; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.template_versions.version_no IS 'class=internal';

--
-- Name: COLUMN template_versions.locale; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.template_versions.locale IS 'class=internal';

--
-- Name: COLUMN template_versions.body_sha256; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.template_versions.body_sha256 IS 'class=internal';

--
-- Name: COLUMN template_versions.status; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.template_versions.status IS 'class=internal';

--
-- Name: COLUMN template_versions.created_at; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.template_versions.created_at IS 'class=internal';

--
-- Name: templates; Type: TABLE; Schema: notifications; Owner: app_migrator
--

CREATE TABLE notifications.templates (
    id uuid DEFAULT app.uuidv7() NOT NULL,
    code text NOT NULL,
    channel text NOT NULL,
    topic text NOT NULL,
    mandatory boolean NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT templates_channel_known CHECK ((channel = 'email'::text)),
    CONSTRAINT templates_code_format CHECK ((code ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$'::text)),
    CONSTRAINT templates_topic_format CHECK ((topic ~ '^[a-z][a-z0-9_]{0,63}$'::text))
);

ALTER TABLE notifications.templates OWNER TO app_migrator;

--
-- Name: TABLE templates; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON TABLE notifications.templates IS 'Message types (data model 2.15). Written only by reviewed migrations.';

--
-- Name: COLUMN templates.id; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.templates.id IS 'class=internal';

--
-- Name: COLUMN templates.code; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.templates.code IS 'class=internal';

--
-- Name: COLUMN templates.channel; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.templates.channel IS 'class=internal';

--
-- Name: COLUMN templates.topic; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.templates.topic IS 'class=internal';

--
-- Name: COLUMN templates.mandatory; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.templates.mandatory IS 'class=internal';

--
-- Name: COLUMN templates.created_at; Type: COMMENT; Schema: notifications; Owner: app_migrator
--

COMMENT ON COLUMN notifications.templates.created_at IS 'class=internal';

--
-- Name: notice_version_purposes; Type: TABLE; Schema: privacy; Owner: app_migrator
--

CREATE TABLE privacy.notice_version_purposes (
    notice_version_id uuid NOT NULL,
    purpose_code text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE privacy.notice_version_purposes OWNER TO app_migrator;

--
-- Name: TABLE notice_version_purposes; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON TABLE privacy.notice_version_purposes IS 'The purposes a notice version explains (03 §2.3).';

--
-- Name: COLUMN notice_version_purposes.notice_version_id; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.notice_version_purposes.notice_version_id IS 'class=public';

--
-- Name: COLUMN notice_version_purposes.purpose_code; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.notice_version_purposes.purpose_code IS 'class=public';

--
-- Name: COLUMN notice_version_purposes.created_at; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.notice_version_purposes.created_at IS 'class=internal';

--
-- Name: notice_versions; Type: TABLE; Schema: privacy; Owner: app_migrator
--

CREATE TABLE privacy.notice_versions (
    id uuid NOT NULL,
    notice_id uuid NOT NULL,
    version_no integer NOT NULL,
    locale text NOT NULL,
    country_code text,
    file_id uuid,
    effective_from date NOT NULL,
    status text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT notice_versions_country_format CHECK ((country_code ~ '^[A-Z]{2}$'::text)),
    CONSTRAINT notice_versions_locale_format CHECK ((locale ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$'::text)),
    CONSTRAINT notice_versions_no_positive CHECK ((version_no >= 1)),
    CONSTRAINT notice_versions_published_text CHECK (((status <> 'published'::text) OR (file_id IS NOT NULL))),
    CONSTRAINT notice_versions_status_known CHECK ((status = ANY (ARRAY['published'::text, 'retired'::text])))
);

ALTER TABLE privacy.notice_versions OWNER TO app_migrator;

--
-- Name: TABLE notice_versions; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON TABLE privacy.notice_versions IS 'Published notice versions, immutable (ISO/IEC TS 27560).';

--
-- Name: COLUMN notice_versions.id; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.notice_versions.id IS 'class=public';

--
-- Name: COLUMN notice_versions.notice_id; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.notice_versions.notice_id IS 'class=public';

--
-- Name: COLUMN notice_versions.version_no; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.notice_versions.version_no IS 'class=public';

--
-- Name: COLUMN notice_versions.locale; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.notice_versions.locale IS 'class=public';

--
-- Name: COLUMN notice_versions.country_code; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.notice_versions.country_code IS 'class=public';

--
-- Name: COLUMN notice_versions.file_id; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.notice_versions.file_id IS 'class=internal';

--
-- Name: COLUMN notice_versions.effective_from; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.notice_versions.effective_from IS 'class=public';

--
-- Name: COLUMN notice_versions.status; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.notice_versions.status IS 'class=public';

--
-- Name: COLUMN notice_versions.created_at; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.notice_versions.created_at IS 'class=internal';

--
-- Name: notices; Type: TABLE; Schema: privacy; Owner: app_migrator
--

CREATE TABLE privacy.notices (
    id uuid NOT NULL,
    code text NOT NULL,
    title text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT notices_code_format CHECK ((code ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT notices_title_shape CHECK ((((char_length(title) >= 1) AND (char_length(title) <= 300)) AND (title !~ '[[:cntrl:]]'::text)))
);

ALTER TABLE privacy.notices OWNER TO app_migrator;

--
-- Name: TABLE notices; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON TABLE privacy.notices IS 'Privacy notices; the text shown lives in versions (03 §2.3).';

--
-- Name: COLUMN notices.id; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.notices.id IS 'class=public';

--
-- Name: COLUMN notices.code; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.notices.code IS 'class=public';

--
-- Name: COLUMN notices.title; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.notices.title IS 'class=public';

--
-- Name: COLUMN notices.created_at; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.notices.created_at IS 'class=internal';

--
-- Name: purposes; Type: TABLE; Schema: privacy; Owner: app_migrator
--

CREATE TABLE privacy.purposes (
    code text NOT NULL,
    description text NOT NULL,
    legal_basis text NOT NULL,
    requires_consent boolean NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT purposes_code_format CHECK ((code ~ '^[a-z][a-z0-9_]{0,63}$'::text)),
    CONSTRAINT purposes_consent_basis CHECK ((requires_consent = (legal_basis = 'consent'::text))),
    CONSTRAINT purposes_description_shape CHECK (((char_length(description) >= 1) AND (char_length(description) <= 2000))),
    CONSTRAINT purposes_legal_basis_known CHECK ((legal_basis = ANY (ARRAY['consent'::text, 'contract'::text, 'legal_obligation'::text, 'legitimate_interest'::text, 'vital_interest'::text, 'public_task'::text])))
);

ALTER TABLE privacy.purposes OWNER TO app_migrator;

--
-- Name: TABLE purposes; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON TABLE privacy.purposes IS 'Purposes of processing and their legal basis (03 §2.3).';

--
-- Name: COLUMN purposes.code; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.purposes.code IS 'class=public';

--
-- Name: COLUMN purposes.description; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.purposes.description IS 'class=public';

--
-- Name: COLUMN purposes.legal_basis; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.purposes.legal_basis IS 'class=public';

--
-- Name: COLUMN purposes.requires_consent; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.purposes.requires_consent IS 'class=public';

--
-- Name: COLUMN purposes.created_at; Type: COMMENT; Schema: privacy; Owner: app_migrator
--

COMMENT ON COLUMN privacy.purposes.created_at IS 'class=internal';

--
-- Name: countries; Type: TABLE; Schema: ref; Owner: app_migrator
--

CREATE TABLE ref.countries (
    code text NOT NULL,
    name text NOT NULL,
    default_currency text NOT NULL,
    default_timezone text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT countries_code_format CHECK ((code ~ '^[A-Z]{2}$'::text)),
    CONSTRAINT countries_name_present CHECK ((name <> ''::text)),
    CONSTRAINT countries_timezone_present CHECK ((default_timezone <> ''::text))
);

ALTER TABLE ref.countries OWNER TO app_migrator;

--
-- Name: TABLE countries; Type: COMMENT; Schema: ref; Owner: app_migrator
--

COMMENT ON TABLE ref.countries IS 'ISO 3166-1 countries (03 §2.1).';

--
-- Name: COLUMN countries.code; Type: COMMENT; Schema: ref; Owner: app_migrator
--

COMMENT ON COLUMN ref.countries.code IS 'class=public';

--
-- Name: COLUMN countries.name; Type: COMMENT; Schema: ref; Owner: app_migrator
--

COMMENT ON COLUMN ref.countries.name IS 'class=public';

--
-- Name: COLUMN countries.default_currency; Type: COMMENT; Schema: ref; Owner: app_migrator
--

COMMENT ON COLUMN ref.countries.default_currency IS 'class=public';

--
-- Name: COLUMN countries.default_timezone; Type: COMMENT; Schema: ref; Owner: app_migrator
--

COMMENT ON COLUMN ref.countries.default_timezone IS 'class=public';

--
-- Name: COLUMN countries.created_at; Type: COMMENT; Schema: ref; Owner: app_migrator
--

COMMENT ON COLUMN ref.countries.created_at IS 'class=internal';

--
-- Name: currencies; Type: TABLE; Schema: ref; Owner: app_migrator
--

CREATE TABLE ref.currencies (
    code text NOT NULL,
    name text NOT NULL,
    minor_unit_exponent smallint NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT currencies_code_format CHECK ((code ~ '^[A-Z]{3}$'::text)),
    CONSTRAINT currencies_exponent_range CHECK (((minor_unit_exponent >= 0) AND (minor_unit_exponent <= 4))),
    CONSTRAINT currencies_name_present CHECK ((name <> ''::text))
);

ALTER TABLE ref.currencies OWNER TO app_migrator;

--
-- Name: TABLE currencies; Type: COMMENT; Schema: ref; Owner: app_migrator
--

COMMENT ON TABLE ref.currencies IS 'ISO 4217 currencies and their minor units (D5).';

--
-- Name: COLUMN currencies.code; Type: COMMENT; Schema: ref; Owner: app_migrator
--

COMMENT ON COLUMN ref.currencies.code IS 'class=public';

--
-- Name: COLUMN currencies.name; Type: COMMENT; Schema: ref; Owner: app_migrator
--

COMMENT ON COLUMN ref.currencies.name IS 'class=public';

--
-- Name: COLUMN currencies.minor_unit_exponent; Type: COMMENT; Schema: ref; Owner: app_migrator
--

COMMENT ON COLUMN ref.currencies.minor_unit_exponent IS 'class=public';

--
-- Name: COLUMN currencies.created_at; Type: COMMENT; Schema: ref; Owner: app_migrator
--

COMMENT ON COLUMN ref.currencies.created_at IS 'class=internal';

--
-- Name: languages; Type: TABLE; Schema: ref; Owner: app_migrator
--

CREATE TABLE ref.languages (
    code text NOT NULL,
    name text NOT NULL,
    direction text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT languages_code_format CHECK ((code ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$'::text)),
    CONSTRAINT languages_direction_known CHECK ((direction = ANY (ARRAY['ltr'::text, 'rtl'::text]))),
    CONSTRAINT languages_name_shape CHECK ((((char_length(name) >= 1) AND (char_length(name) <= 200)) AND (name !~ '[[:cntrl:]]'::text)))
);

ALTER TABLE ref.languages OWNER TO app_migrator;

--
-- Name: TABLE languages; Type: COMMENT; Schema: ref; Owner: app_migrator
--

COMMENT ON TABLE ref.languages IS 'BCP 47 languages and their writing direction (03 §2.1, REG-03).';

--
-- Name: COLUMN languages.code; Type: COMMENT; Schema: ref; Owner: app_migrator
--

COMMENT ON COLUMN ref.languages.code IS 'class=public';

--
-- Name: COLUMN languages.name; Type: COMMENT; Schema: ref; Owner: app_migrator
--

COMMENT ON COLUMN ref.languages.name IS 'class=public';

--
-- Name: COLUMN languages.direction; Type: COMMENT; Schema: ref; Owner: app_migrator
--

COMMENT ON COLUMN ref.languages.direction IS 'class=public';

--
-- Name: COLUMN languages.created_at; Type: COMMENT; Schema: ref; Owner: app_migrator
--

COMMENT ON COLUMN ref.languages.created_at IS 'class=internal';

--
-- Name: applied; Type: TABLE; Schema: schema_migrations; Owner: app_migrator
--

CREATE TABLE schema_migrations.applied (
    version text NOT NULL,
    name text NOT NULL,
    folder text NOT NULL,
    phase text NOT NULL,
    checksum text NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL,
    applied_by text DEFAULT CURRENT_USER NOT NULL,
    CONSTRAINT applied_phase_check CHECK ((phase = ANY (ARRAY['pre'::text, 'post'::text])))
);

ALTER TABLE schema_migrations.applied OWNER TO app_migrator;

--
-- Name: chain_entries chain_entries_pkey; Type: CONSTRAINT; Schema: audit; Owner: app_migrator
--

ALTER TABLE ONLY audit.chain_entries
    ADD CONSTRAINT chain_entries_pkey PRIMARY KEY (tenant_id, event_id);

--
-- Name: detail_schemas detail_schemas_pkey; Type: CONSTRAINT; Schema: audit; Owner: app_migrator
--

ALTER TABLE ONLY audit.detail_schemas
    ADD CONSTRAINT detail_schemas_pkey PRIMARY KEY (action, schema_version);

--
-- Name: events events_pkey; Type: CONSTRAINT; Schema: audit; Owner: app_migrator
--

ALTER TABLE ONLY audit.events
    ADD CONSTRAINT events_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: sealer_state sealer_state_pkey; Type: CONSTRAINT; Schema: audit; Owner: app_migrator
--

ALTER TABLE ONLY audit.sealer_state
    ADD CONSTRAINT sealer_state_pkey PRIMARY KEY (tenant_id);

--
-- Name: seals seals_pkey; Type: CONSTRAINT; Schema: audit; Owner: app_migrator
--

ALTER TABLE ONLY audit.seals
    ADD CONSTRAINT seals_pkey PRIMARY KEY (tenant_id, seal_no);

--
-- Name: verifications verifications_pkey; Type: CONSTRAINT; Schema: audit; Owner: app_migrator
--

ALTER TABLE ONLY audit.verifications
    ADD CONSTRAINT verifications_pkey PRIMARY KEY (id);

--
-- Name: country_policies country_policies_no_unique; Type: CONSTRAINT; Schema: compliance; Owner: app_migrator
--

ALTER TABLE ONLY compliance.country_policies
    ADD CONSTRAINT country_policies_no_unique UNIQUE (country_code, version_no);

--
-- Name: country_policies country_policies_pkey; Type: CONSTRAINT; Schema: compliance; Owner: app_migrator
--

ALTER TABLE ONLY compliance.country_policies
    ADD CONSTRAINT country_policies_pkey PRIMARY KEY (id);

--
-- Name: program_authorization_locations program_authorization_locations_pkey; Type: CONSTRAINT; Schema: compliance; Owner: app_migrator
--

ALTER TABLE ONLY compliance.program_authorization_locations
    ADD CONSTRAINT program_authorization_locations_pkey PRIMARY KEY (program_authorization_id, location_type, location_ref);

--
-- Name: program_authorizations program_authorizations_no_overlap; Type: CONSTRAINT; Schema: compliance; Owner: app_migrator
--

ALTER TABLE ONLY compliance.program_authorizations
    ADD CONSTRAINT program_authorizations_no_overlap EXCLUDE USING gist (program_version_id WITH =, country_code WITH =, delivery_mode WITH =, tstzrange(valid_from, valid_to) WITH &&);

--
-- Name: program_authorizations program_authorizations_pkey; Type: CONSTRAINT; Schema: compliance; Owner: app_migrator
--

ALTER TABLE ONLY compliance.program_authorizations
    ADD CONSTRAINT program_authorizations_pkey PRIMARY KEY (id);

--
-- Name: refdata_new_parents refdata_new_parents_pkey; Type: CONSTRAINT; Schema: compliance; Owner: app_migrator
--

ALTER TABLE ONLY compliance.refdata_new_parents
    ADD CONSTRAINT refdata_new_parents_pkey PRIMARY KEY (txid, parent_table, parent_id);

--
-- Name: accounts accounts_identity; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.accounts
    ADD CONSTRAINT accounts_identity UNIQUE (idp_issuer, idp_subject);

--
-- Name: accounts accounts_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.accounts
    ADD CONSTRAINT accounts_pkey PRIMARY KEY (id);

--
-- Name: authz_sync_runs authz_sync_runs_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.authz_sync_runs
    ADD CONSTRAINT authz_sync_runs_pkey PRIMARY KEY (id);

--
-- Name: files files_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.files
    ADD CONSTRAINT files_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: idempotency_keys idempotency_keys_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.idempotency_keys
    ADD CONSTRAINT idempotency_keys_pkey PRIMARY KEY (tenant_id, principal_id, key);

--
-- Name: invitations invitations_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.invitations
    ADD CONSTRAINT invitations_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: invitations invitations_token_unique; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.invitations
    ADD CONSTRAINT invitations_token_unique UNIQUE (tenant_id, token_sha256);

--
-- Name: memberships memberships_no_overlap; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.memberships
    ADD CONSTRAINT memberships_no_overlap EXCLUDE USING gist (tenant_id WITH =, person_id WITH =, kind WITH =, tstzrange(valid_from, valid_to) WITH &&);

--
-- Name: memberships memberships_one_per_invitation; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.memberships
    ADD CONSTRAINT memberships_one_per_invitation UNIQUE (tenant_id, invitation_id);

--
-- Name: memberships memberships_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.memberships
    ADD CONSTRAINT memberships_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: offboarding_requests offboarding_requests_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.offboarding_requests
    ADD CONSTRAINT offboarding_requests_pkey PRIMARY KEY (id);

--
-- Name: outbox outbox_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.outbox
    ADD CONSTRAINT outbox_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: outbox_relay_state outbox_relay_state_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.outbox_relay_state
    ADD CONSTRAINT outbox_relay_state_pkey PRIMARY KEY (relay_name);

--
-- Name: permissions permissions_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.permissions
    ADD CONSTRAINT permissions_pkey PRIMARY KEY (code);

--
-- Name: person_pii person_pii_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.person_pii
    ADD CONSTRAINT person_pii_pkey PRIMARY KEY (person_id);

--
-- Name: person_tenant_links person_tenant_links_one_per_event; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.person_tenant_links
    ADD CONSTRAINT person_tenant_links_one_per_event UNIQUE (source_event_id);

--
-- Name: person_tenant_links person_tenant_links_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.person_tenant_links
    ADD CONSTRAINT person_tenant_links_pkey PRIMARY KEY (tenant_id, person_id, reason, valid_from);

--
-- Name: persons persons_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.persons
    ADD CONSTRAINT persons_pkey PRIMARY KEY (id);

--
-- Name: privileged_removal_alerts privileged_removal_alerts_once; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.privileged_removal_alerts
    ADD CONSTRAINT privileged_removal_alerts_once UNIQUE (request_id, recipient_person_id);

--
-- Name: privileged_removal_alerts privileged_removal_alerts_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.privileged_removal_alerts
    ADD CONSTRAINT privileged_removal_alerts_pkey PRIMARY KEY (id);

--
-- Name: privileged_removal_requests privileged_removal_requests_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.privileged_removal_requests
    ADD CONSTRAINT privileged_removal_requests_pkey PRIMARY KEY (id);

--
-- Name: refdata_sync_runs refdata_sync_runs_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.refdata_sync_runs
    ADD CONSTRAINT refdata_sync_runs_pkey PRIMARY KEY (id);

--
-- Name: role_conflicts role_conflicts_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_conflicts
    ADD CONSTRAINT role_conflicts_pkey PRIMARY KEY (role_a_id, role_b_id);

--
-- Name: role_grantability role_grantability_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_grantability
    ADD CONSTRAINT role_grantability_pkey PRIMARY KEY (grantor_role_id, grantable_role_id);

--
-- Name: role_grants role_grants_no_overlap; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_grants
    ADD CONSTRAINT role_grants_no_overlap EXCLUDE USING gist (tenant_id WITH =, membership_id WITH =, role_id WITH =, scope_key WITH =, tstzrange(valid_from, valid_to) WITH &&) WHERE ((status = ANY (ARRAY['requested'::text, 'approved'::text])));

--
-- Name: role_grants role_grants_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_grants
    ADD CONSTRAINT role_grants_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: role_permissions role_permissions_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_permissions
    ADD CONSTRAINT role_permissions_pkey PRIMARY KEY (role_id, permission_code);

--
-- Name: role_removability role_removability_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_removability
    ADD CONSTRAINT role_removability_pkey PRIMARY KEY (remover_role_id, removable_role_id);

--
-- Name: roles roles_code_unique; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.roles
    ADD CONSTRAINT roles_code_unique UNIQUE (code);

--
-- Name: roles roles_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.roles
    ADD CONSTRAINT roles_pkey PRIMARY KEY (id);

--
-- Name: service_principals service_principals_client_unique; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.service_principals
    ADD CONSTRAINT service_principals_client_unique UNIQUE (idp_client_id);

--
-- Name: service_principals service_principals_code_unique; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.service_principals
    ADD CONSTRAINT service_principals_code_unique UNIQUE (code);

--
-- Name: service_principals service_principals_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.service_principals
    ADD CONSTRAINT service_principals_pkey PRIMARY KEY (id);

--
-- Name: session_revocations session_revocations_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.session_revocations
    ADD CONSTRAINT session_revocations_pkey PRIMARY KEY (idp_issuer, session_id);

--
-- Name: status_history status_history_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.status_history
    ADD CONSTRAINT status_history_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: tenant_closure tenant_closure_one_ancestor_per_depth; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.tenant_closure
    ADD CONSTRAINT tenant_closure_one_ancestor_per_depth UNIQUE (descendant_id, depth);

--
-- Name: tenant_closure tenant_closure_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.tenant_closure
    ADD CONSTRAINT tenant_closure_pkey PRIMARY KEY (ancestor_id, descendant_id);

--
-- Name: tenant_parents tenant_parents_no_overlap; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.tenant_parents
    ADD CONSTRAINT tenant_parents_no_overlap EXCLUDE USING gist (tenant_id WITH =, tstzrange(valid_from, valid_to) WITH &&);

--
-- Name: tenant_parents tenant_parents_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.tenant_parents
    ADD CONSTRAINT tenant_parents_pkey PRIMARY KEY (tenant_id, valid_from);

--
-- Name: tenant_status_changes tenant_status_changes_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.tenant_status_changes
    ADD CONSTRAINT tenant_status_changes_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: tenants tenants_one_per_source; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.tenants
    ADD CONSTRAINT tenants_one_per_source UNIQUE (source_type, source_id);

--
-- Name: tenants tenants_pkey; Type: CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.tenants
    ADD CONSTRAINT tenants_pkey PRIMARY KEY (id);

--
-- Name: academic_rules_versions academic_rules_no_unique; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.academic_rules_versions
    ADD CONSTRAINT academic_rules_no_unique UNIQUE (code, version_no);

--
-- Name: academic_rules_versions academic_rules_versions_pkey; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.academic_rules_versions
    ADD CONSTRAINT academic_rules_versions_pkey PRIMARY KEY (id);

--
-- Name: course_versions course_versions_no_unique; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.course_versions
    ADD CONSTRAINT course_versions_no_unique UNIQUE (course_id, version_no);

--
-- Name: course_versions course_versions_pkey; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.course_versions
    ADD CONSTRAINT course_versions_pkey PRIMARY KEY (id);

--
-- Name: courses courses_code_unique; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.courses
    ADD CONSTRAINT courses_code_unique UNIQUE (code);

--
-- Name: courses courses_pkey; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.courses
    ADD CONSTRAINT courses_pkey PRIMARY KEY (id);

--
-- Name: credit_types credit_types_pkey; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.credit_types
    ADD CONSTRAINT credit_types_pkey PRIMARY KEY (code);

--
-- Name: grade_scheme_bands grade_scheme_bands_pkey; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.grade_scheme_bands
    ADD CONSTRAINT grade_scheme_bands_pkey PRIMARY KEY (grade_scheme_version_id, code);

--
-- Name: grade_scheme_bands grade_scheme_bands_position_unique; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.grade_scheme_bands
    ADD CONSTRAINT grade_scheme_bands_position_unique UNIQUE (grade_scheme_version_id, "position");

--
-- Name: grade_scheme_versions grade_scheme_versions_no_unique; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.grade_scheme_versions
    ADD CONSTRAINT grade_scheme_versions_no_unique UNIQUE (grade_scheme_id, version_no);

--
-- Name: grade_scheme_versions grade_scheme_versions_pkey; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.grade_scheme_versions
    ADD CONSTRAINT grade_scheme_versions_pkey PRIMARY KEY (id);

--
-- Name: grade_schemes grade_schemes_code_unique; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.grade_schemes
    ADD CONSTRAINT grade_schemes_code_unique UNIQUE (code);

--
-- Name: grade_schemes grade_schemes_pkey; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.grade_schemes
    ADD CONSTRAINT grade_schemes_pkey PRIMARY KEY (id);

--
-- Name: prerequisite_courses prerequisite_courses_pkey; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.prerequisite_courses
    ADD CONSTRAINT prerequisite_courses_pkey PRIMARY KEY (group_id, course_id);

--
-- Name: prerequisite_groups prerequisite_groups_no_unique; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.prerequisite_groups
    ADD CONSTRAINT prerequisite_groups_no_unique UNIQUE (course_version_id, group_no);

--
-- Name: prerequisite_groups prerequisite_groups_pkey; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.prerequisite_groups
    ADD CONSTRAINT prerequisite_groups_pkey PRIMARY KEY (id);

--
-- Name: program_requirements program_requirements_pkey; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.program_requirements
    ADD CONSTRAINT program_requirements_pkey PRIMARY KEY (id);

--
-- Name: program_version_courses program_version_courses_pkey; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.program_version_courses
    ADD CONSTRAINT program_version_courses_pkey PRIMARY KEY (program_version_id, course_version_id);

--
-- Name: program_versions program_versions_no_unique; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.program_versions
    ADD CONSTRAINT program_versions_no_unique UNIQUE (program_id, version_no);

--
-- Name: program_versions program_versions_pkey; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.program_versions
    ADD CONSTRAINT program_versions_pkey PRIMARY KEY (id);

--
-- Name: programs programs_code_unique; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.programs
    ADD CONSTRAINT programs_code_unique UNIQUE (code);

--
-- Name: programs programs_pkey; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.programs
    ADD CONSTRAINT programs_pkey PRIMARY KEY (id);

--
-- Name: refdata_new_parents refdata_new_parents_pkey; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.refdata_new_parents
    ADD CONSTRAINT refdata_new_parents_pkey PRIMARY KEY (txid, parent_table, parent_id);

--
-- Name: requirement_courses requirement_courses_pkey; Type: CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.requirement_courses
    ADD CONSTRAINT requirement_courses_pkey PRIMARY KEY (requirement_id, course_id);

--
-- Name: account_balance_snapshots account_balance_snapshots_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.account_balance_snapshots
    ADD CONSTRAINT account_balance_snapshots_pkey PRIMARY KEY (tenant_id, account_id, period_id);

--
-- Name: account_balances account_balances_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.account_balances
    ADD CONSTRAINT account_balances_pkey PRIMARY KEY (tenant_id, account_id);

--
-- Name: accounting_periods accounting_periods_no_overlap; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.accounting_periods
    ADD CONSTRAINT accounting_periods_no_overlap EXCLUDE USING gist (tenant_id WITH =, daterange(period_start, period_end, '[]'::text) WITH &&);

--
-- Name: accounting_periods accounting_periods_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.accounting_periods
    ADD CONSTRAINT accounting_periods_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: book_keys book_keys_dek_key; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.book_keys
    ADD CONSTRAINT book_keys_dek_key UNIQUE (tenant_id, dek_id);

--
-- Name: book_keys book_keys_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.book_keys
    ADD CONSTRAINT book_keys_pkey PRIMARY KEY (tenant_id);

--
-- Name: credit_note_line_taxes credit_note_line_taxes_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.credit_note_line_taxes
    ADD CONSTRAINT credit_note_line_taxes_pkey PRIMARY KEY (tenant_id, credit_note_id, line_no, tax_rate_version_id);

--
-- Name: credit_note_lines credit_note_lines_invoice_line_once; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.credit_note_lines
    ADD CONSTRAINT credit_note_lines_invoice_line_once UNIQUE (tenant_id, credit_note_id, invoice_line_no);

--
-- Name: credit_note_lines credit_note_lines_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.credit_note_lines
    ADD CONSTRAINT credit_note_lines_pkey PRIMARY KEY (tenant_id, credit_note_id, line_no);

--
-- Name: credit_notes credit_notes_invoice_key; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.credit_notes
    ADD CONSTRAINT credit_notes_invoice_key UNIQUE (tenant_id, id, invoice_id);

--
-- Name: credit_notes credit_notes_number_unique; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.credit_notes
    ADD CONSTRAINT credit_notes_number_unique UNIQUE (tenant_id, series_code, credit_note_number);

--
-- Name: credit_notes credit_notes_one_entry; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.credit_notes
    ADD CONSTRAINT credit_notes_one_entry UNIQUE (tenant_id, journal_entry_id);

--
-- Name: credit_notes credit_notes_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.credit_notes
    ADD CONSTRAINT credit_notes_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: document_series document_series_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.document_series
    ADD CONSTRAINT document_series_pkey PRIMARY KEY (tenant_id, series_code, period_year);

--
-- Name: fee_items fee_items_code_unique; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.fee_items
    ADD CONSTRAINT fee_items_code_unique UNIQUE (tenant_id, fee_schedule_version_id, code);

--
-- Name: fee_items fee_items_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.fee_items
    ADD CONSTRAINT fee_items_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: fee_items fee_items_version_key; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.fee_items
    ADD CONSTRAINT fee_items_version_key UNIQUE (tenant_id, id, fee_schedule_version_id);

--
-- Name: fee_schedule_versions fee_schedule_versions_currency_key; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.fee_schedule_versions
    ADD CONSTRAINT fee_schedule_versions_currency_key UNIQUE (tenant_id, id, currency);

--
-- Name: fee_schedule_versions fee_schedule_versions_no_unique; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.fee_schedule_versions
    ADD CONSTRAINT fee_schedule_versions_no_unique UNIQUE (tenant_id, fee_schedule_id, version_no);

--
-- Name: fee_schedule_versions fee_schedule_versions_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.fee_schedule_versions
    ADD CONSTRAINT fee_schedule_versions_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: fee_schedules fee_schedules_code_unique; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.fee_schedules
    ADD CONSTRAINT fee_schedules_code_unique UNIQUE (tenant_id, code);

--
-- Name: fee_schedules fee_schedules_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.fee_schedules
    ADD CONSTRAINT fee_schedules_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: idempotency_keys idempotency_keys_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.idempotency_keys
    ADD CONSTRAINT idempotency_keys_pkey PRIMARY KEY (tenant_id, principal_id, key);

--
-- Name: installment_plan_lines installment_plan_lines_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.installment_plan_lines
    ADD CONSTRAINT installment_plan_lines_pkey PRIMARY KEY (tenant_id, plan_id, line_no);

--
-- Name: installment_plans installment_plans_code_unique; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.installment_plans
    ADD CONSTRAINT installment_plans_code_unique UNIQUE (tenant_id, fee_schedule_version_id, code);

--
-- Name: installment_plans installment_plans_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.installment_plans
    ADD CONSTRAINT installment_plans_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: installment_plans installment_plans_version_key; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.installment_plans
    ADD CONSTRAINT installment_plans_version_key UNIQUE (tenant_id, id, fee_schedule_version_id);

--
-- Name: invoice_bill_to invoice_bill_to_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoice_bill_to
    ADD CONSTRAINT invoice_bill_to_pkey PRIMARY KEY (tenant_id, invoice_id);

--
-- Name: invoice_installments invoice_installments_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoice_installments
    ADD CONSTRAINT invoice_installments_pkey PRIMARY KEY (tenant_id, invoice_id, installment_no);

--
-- Name: invoice_line_taxes invoice_line_taxes_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoice_line_taxes
    ADD CONSTRAINT invoice_line_taxes_pkey PRIMARY KEY (tenant_id, invoice_id, line_no, tax_rate_version_id);

--
-- Name: invoice_lines invoice_lines_award_once; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoice_lines
    ADD CONSTRAINT invoice_lines_award_once UNIQUE (tenant_id, invoice_id, student_award_id);

--
-- Name: invoice_lines invoice_lines_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoice_lines
    ADD CONSTRAINT invoice_lines_pkey PRIMARY KEY (tenant_id, invoice_id, line_no);

--
-- Name: invoices invoices_number_unique; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoices
    ADD CONSTRAINT invoices_number_unique UNIQUE (tenant_id, series_code, invoice_number);

--
-- Name: invoices invoices_one_entry; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoices
    ADD CONSTRAINT invoices_one_entry UNIQUE (tenant_id, journal_entry_id);

--
-- Name: invoices invoices_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoices
    ADD CONSTRAINT invoices_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: invoices invoices_version_key; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoices
    ADD CONSTRAINT invoices_version_key UNIQUE (tenant_id, id, fee_tenant_id, fee_schedule_version_id);

--
-- Name: journal_entries journal_entries_key_unique; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.journal_entries
    ADD CONSTRAINT journal_entries_key_unique UNIQUE (tenant_id, idempotency_key);

--
-- Name: journal_entries journal_entries_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.journal_entries
    ADD CONSTRAINT journal_entries_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: journal_lines journal_lines_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.journal_lines
    ADD CONSTRAINT journal_lines_pkey PRIMARY KEY (tenant_id, entry_id, line_no);

--
-- Name: ledger_accounts ledger_accounts_code_unique; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.ledger_accounts
    ADD CONSTRAINT ledger_accounts_code_unique UNIQUE (tenant_id, code, currency);

--
-- Name: ledger_accounts ledger_accounts_currency_key; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.ledger_accounts
    ADD CONSTRAINT ledger_accounts_currency_key UNIQUE (tenant_id, id, currency);

--
-- Name: ledger_accounts ledger_accounts_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.ledger_accounts
    ADD CONSTRAINT ledger_accounts_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: status_history status_history_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.status_history
    ADD CONSTRAINT status_history_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: student_awards student_awards_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.student_awards
    ADD CONSTRAINT student_awards_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: tax_codes tax_codes_code_unique; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.tax_codes
    ADD CONSTRAINT tax_codes_code_unique UNIQUE (jurisdiction, code);

--
-- Name: tax_codes tax_codes_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.tax_codes
    ADD CONSTRAINT tax_codes_pkey PRIMARY KEY (id);

--
-- Name: tax_rate_versions tax_rate_versions_no_overlap; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.tax_rate_versions
    ADD CONSTRAINT tax_rate_versions_no_overlap EXCLUDE USING gist (tax_code_id WITH =, daterange(valid_from, valid_to) WITH &&);

--
-- Name: tax_rate_versions tax_rate_versions_pkey; Type: CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.tax_rate_versions
    ADD CONSTRAINT tax_rate_versions_pkey PRIMARY KEY (id);

--
-- Name: refdata_new_parents refdata_new_parents_pkey; Type: CONSTRAINT; Schema: franchise; Owner: app_migrator
--

ALTER TABLE ONLY franchise.refdata_new_parents
    ADD CONSTRAINT refdata_new_parents_pkey PRIMARY KEY (txid, parent_table, parent_id);

--
-- Name: territories territories_area_unique; Type: CONSTRAINT; Schema: franchise; Owner: app_migrator
--

ALTER TABLE ONLY franchise.territories
    ADD CONSTRAINT territories_area_unique UNIQUE (country_code, area_code);

--
-- Name: territories territories_pkey; Type: CONSTRAINT; Schema: franchise; Owner: app_migrator
--

ALTER TABLE ONLY franchise.territories
    ADD CONSTRAINT territories_pkey PRIMARY KEY (id);

--
-- Name: territory_closure territory_closure_pkey; Type: CONSTRAINT; Schema: franchise; Owner: app_migrator
--

ALTER TABLE ONLY franchise.territory_closure
    ADD CONSTRAINT territory_closure_pkey PRIMARY KEY (ancestor_id, descendant_id);

--
-- Name: deliveries deliveries_pkey; Type: CONSTRAINT; Schema: notifications; Owner: app_migrator
--

ALTER TABLE ONLY notifications.deliveries
    ADD CONSTRAINT deliveries_pkey PRIMARY KEY (tenant_id, id);

--
-- Name: delivery_keys delivery_keys_pkey; Type: CONSTRAINT; Schema: notifications; Owner: app_migrator
--

ALTER TABLE ONLY notifications.delivery_keys
    ADD CONSTRAINT delivery_keys_pkey PRIMARY KEY (tenant_id, idempotency_key);

--
-- Name: preferences preferences_pkey; Type: CONSTRAINT; Schema: notifications; Owner: app_migrator
--

ALTER TABLE ONLY notifications.preferences
    ADD CONSTRAINT preferences_pkey PRIMARY KEY (person_id, channel, topic);

--
-- Name: template_versions template_versions_pkey; Type: CONSTRAINT; Schema: notifications; Owner: app_migrator
--

ALTER TABLE ONLY notifications.template_versions
    ADD CONSTRAINT template_versions_pkey PRIMARY KEY (id);

--
-- Name: template_versions template_versions_unique; Type: CONSTRAINT; Schema: notifications; Owner: app_migrator
--

ALTER TABLE ONLY notifications.template_versions
    ADD CONSTRAINT template_versions_unique UNIQUE (template_id, locale, version_no);

--
-- Name: templates templates_code_unique; Type: CONSTRAINT; Schema: notifications; Owner: app_migrator
--

ALTER TABLE ONLY notifications.templates
    ADD CONSTRAINT templates_code_unique UNIQUE (code);

--
-- Name: templates templates_pkey; Type: CONSTRAINT; Schema: notifications; Owner: app_migrator
--

ALTER TABLE ONLY notifications.templates
    ADD CONSTRAINT templates_pkey PRIMARY KEY (id);

--
-- Name: notice_version_purposes notice_version_purposes_pkey; Type: CONSTRAINT; Schema: privacy; Owner: app_migrator
--

ALTER TABLE ONLY privacy.notice_version_purposes
    ADD CONSTRAINT notice_version_purposes_pkey PRIMARY KEY (notice_version_id, purpose_code);

--
-- Name: notice_versions notice_versions_no_unique; Type: CONSTRAINT; Schema: privacy; Owner: app_migrator
--

ALTER TABLE ONLY privacy.notice_versions
    ADD CONSTRAINT notice_versions_no_unique UNIQUE (notice_id, version_no, locale);

--
-- Name: notice_versions notice_versions_pkey; Type: CONSTRAINT; Schema: privacy; Owner: app_migrator
--

ALTER TABLE ONLY privacy.notice_versions
    ADD CONSTRAINT notice_versions_pkey PRIMARY KEY (id);

--
-- Name: notices notices_code_unique; Type: CONSTRAINT; Schema: privacy; Owner: app_migrator
--

ALTER TABLE ONLY privacy.notices
    ADD CONSTRAINT notices_code_unique UNIQUE (code);

--
-- Name: notices notices_pkey; Type: CONSTRAINT; Schema: privacy; Owner: app_migrator
--

ALTER TABLE ONLY privacy.notices
    ADD CONSTRAINT notices_pkey PRIMARY KEY (id);

--
-- Name: purposes purposes_pkey; Type: CONSTRAINT; Schema: privacy; Owner: app_migrator
--

ALTER TABLE ONLY privacy.purposes
    ADD CONSTRAINT purposes_pkey PRIMARY KEY (code);

--
-- Name: refdata_new_parents refdata_new_parents_pkey; Type: CONSTRAINT; Schema: privacy; Owner: app_migrator
--

ALTER TABLE ONLY privacy.refdata_new_parents
    ADD CONSTRAINT refdata_new_parents_pkey PRIMARY KEY (txid, parent_table, parent_id);

--
-- Name: countries countries_pkey; Type: CONSTRAINT; Schema: ref; Owner: app_migrator
--

ALTER TABLE ONLY ref.countries
    ADD CONSTRAINT countries_pkey PRIMARY KEY (code);

--
-- Name: currencies currencies_pkey; Type: CONSTRAINT; Schema: ref; Owner: app_migrator
--

ALTER TABLE ONLY ref.currencies
    ADD CONSTRAINT currencies_pkey PRIMARY KEY (code);

--
-- Name: languages languages_pkey; Type: CONSTRAINT; Schema: ref; Owner: app_migrator
--

ALTER TABLE ONLY ref.languages
    ADD CONSTRAINT languages_pkey PRIMARY KEY (code);

--
-- Name: applied applied_pkey; Type: CONSTRAINT; Schema: schema_migrations; Owner: app_migrator
--

ALTER TABLE ONLY schema_migrations.applied
    ADD CONSTRAINT applied_pkey PRIMARY KEY (version);

--
-- Name: chain_entries_stream_seq_idx; Type: INDEX; Schema: audit; Owner: app_migrator
--

CREATE INDEX chain_entries_stream_seq_idx ON ONLY audit.chain_entries USING btree (tenant_id, seq);

--
-- Name: events_stream_xid_idx; Type: INDEX; Schema: audit; Owner: app_migrator
--

CREATE INDEX events_stream_xid_idx ON ONLY audit.events USING btree (tenant_id, writer_xid, id);

--
-- Name: program_authorizations_lookup_idx; Type: INDEX; Schema: compliance; Owner: app_migrator
--

CREATE INDEX program_authorizations_lookup_idx ON compliance.program_authorizations USING btree (program_version_id, country_code);

--
-- Name: accounts_person_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX accounts_person_idx ON core.accounts USING btree (person_id);

--
-- Name: idempotency_keys_expiry_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX idempotency_keys_expiry_idx ON core.idempotency_keys USING btree (tenant_id, expires_at);

--
-- Name: offboarding_requests_actor_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX offboarding_requests_actor_idx ON core.offboarding_requests USING btree (actor_person_id);

--
-- Name: offboarding_requests_person_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX offboarding_requests_person_idx ON core.offboarding_requests USING btree (person_id, status);

--
-- Name: outbox_relay_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX outbox_relay_idx ON ONLY core.outbox USING btree (writer_xid, id);

--
-- Name: person_pii_email_hmac_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX person_pii_email_hmac_idx ON core.person_pii USING btree (email_hmac);

--
-- Name: person_pii_phone_hmac_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX person_pii_phone_hmac_idx ON core.person_pii USING btree (phone_hmac);

--
-- Name: person_tenant_links_person_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX person_tenant_links_person_idx ON core.person_tenant_links USING btree (person_id);

--
-- Name: person_tenant_links_source_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX person_tenant_links_source_idx ON core.person_tenant_links USING btree (source_ref_id);

--
-- Name: persons_identity_hmac_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX persons_identity_hmac_idx ON core.persons USING btree (identity_hmac);

--
-- Name: privileged_removal_alerts_recipient_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX privileged_removal_alerts_recipient_idx ON core.privileged_removal_alerts USING btree (recipient_person_id);

--
-- Name: privileged_removal_requests_confirmer_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX privileged_removal_requests_confirmer_idx ON core.privileged_removal_requests USING btree (suspension_confirmed_by);

--
-- Name: privileged_removal_requests_decider_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX privileged_removal_requests_decider_idx ON core.privileged_removal_requests USING btree (decided_by);

--
-- Name: privileged_removal_requests_one_pending; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE UNIQUE INDEX privileged_removal_requests_one_pending ON core.privileged_removal_requests USING btree (person_id) WHERE (status = 'pending'::text);

--
-- Name: privileged_removal_requests_pending_end_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX privileged_removal_requests_pending_end_idx ON core.privileged_removal_requests USING btree (expires_at) WHERE (status = 'pending'::text);

--
-- Name: privileged_removal_requests_person_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX privileged_removal_requests_person_idx ON core.privileged_removal_requests USING btree (person_id, created_at);

--
-- Name: privileged_removal_requests_requester_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX privileged_removal_requests_requester_idx ON core.privileged_removal_requests USING btree (requested_by, status);

--
-- Name: role_conflicts_b_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX role_conflicts_b_idx ON core.role_conflicts USING btree (role_b_id);

--
-- Name: role_grantability_grantable_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX role_grantability_grantable_idx ON core.role_grantability USING btree (grantable_role_id);

--
-- Name: role_permissions_permission_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX role_permissions_permission_idx ON core.role_permissions USING btree (permission_code);

--
-- Name: role_removability_removable_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX role_removability_removable_idx ON core.role_removability USING btree (removable_role_id);

--
-- Name: status_history_entity_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX status_history_entity_idx ON core.status_history USING btree (tenant_id, entity_type, entity_id, effective_at);

--
-- Name: tenant_parents_parent_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX tenant_parents_parent_idx ON core.tenant_parents USING btree (parent_id);

--
-- Name: tenant_status_changes_applied_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX tenant_status_changes_applied_idx ON core.tenant_status_changes USING btree (tenant_id, applied_xid) WHERE (state = 'applied'::text);

--
-- Name: tenant_status_changes_one_pending; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE UNIQUE INDEX tenant_status_changes_one_pending ON core.tenant_status_changes USING btree (tenant_id) WHERE (state = 'pending'::text);

--
-- Name: tenants_one_hq; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE UNIQUE INDEX tenants_one_hq ON core.tenants USING btree (type) WHERE (type = 'hq'::text);

--
-- Name: course_versions_credit_type_idx; Type: INDEX; Schema: curriculum; Owner: app_migrator
--

CREATE INDEX course_versions_credit_type_idx ON curriculum.course_versions USING btree (credit_type);

--
-- Name: course_versions_grade_scheme_idx; Type: INDEX; Schema: curriculum; Owner: app_migrator
--

CREATE INDEX course_versions_grade_scheme_idx ON curriculum.course_versions USING btree (grade_scheme_version_id);

--
-- Name: prerequisite_courses_course_idx; Type: INDEX; Schema: curriculum; Owner: app_migrator
--

CREATE INDEX prerequisite_courses_course_idx ON curriculum.prerequisite_courses USING btree (course_id);

--
-- Name: program_requirements_parent_idx; Type: INDEX; Schema: curriculum; Owner: app_migrator
--

CREATE INDEX program_requirements_parent_idx ON curriculum.program_requirements USING btree (parent_id);

--
-- Name: program_requirements_version_idx; Type: INDEX; Schema: curriculum; Owner: app_migrator
--

CREATE INDEX program_requirements_version_idx ON curriculum.program_requirements USING btree (program_version_id);

--
-- Name: program_version_courses_course_idx; Type: INDEX; Schema: curriculum; Owner: app_migrator
--

CREATE INDEX program_version_courses_course_idx ON curriculum.program_version_courses USING btree (course_version_id);

--
-- Name: program_versions_credit_type_idx; Type: INDEX; Schema: curriculum; Owner: app_migrator
--

CREATE INDEX program_versions_credit_type_idx ON curriculum.program_versions USING btree (credit_type);

--
-- Name: program_versions_grade_scheme_idx; Type: INDEX; Schema: curriculum; Owner: app_migrator
--

CREATE INDEX program_versions_grade_scheme_idx ON curriculum.program_versions USING btree (grade_scheme_version_id);

--
-- Name: program_versions_rules_idx; Type: INDEX; Schema: curriculum; Owner: app_migrator
--

CREATE INDEX program_versions_rules_idx ON curriculum.program_versions USING btree (academic_rules_version_id);

--
-- Name: requirement_courses_course_idx; Type: INDEX; Schema: curriculum; Owner: app_migrator
--

CREATE INDEX requirement_courses_course_idx ON curriculum.requirement_courses USING btree (course_id);

--
-- Name: account_balance_snapshots_period_idx; Type: INDEX; Schema: finance; Owner: app_migrator
--

CREATE INDEX account_balance_snapshots_period_idx ON finance.account_balance_snapshots USING btree (tenant_id, period_id);

--
-- Name: credit_note_lines_invoice_line_idx; Type: INDEX; Schema: finance; Owner: app_migrator
--

CREATE INDEX credit_note_lines_invoice_line_idx ON finance.credit_note_lines USING btree (tenant_id, invoice_id, invoice_line_no);

--
-- Name: credit_notes_invoice_idx; Type: INDEX; Schema: finance; Owner: app_migrator
--

CREATE INDEX credit_notes_invoice_idx ON finance.credit_notes USING btree (tenant_id, invoice_id);

--
-- Name: fee_schedule_versions_one_in_force; Type: INDEX; Schema: finance; Owner: app_migrator
--

CREATE UNIQUE INDEX fee_schedule_versions_one_in_force ON finance.fee_schedule_versions USING btree (tenant_id, fee_schedule_id, effective_from) WHERE (status = 'approved'::text);

--
-- Name: idempotency_keys_expiry_idx; Type: INDEX; Schema: finance; Owner: app_migrator
--

CREATE INDEX idempotency_keys_expiry_idx ON finance.idempotency_keys USING btree (tenant_id, expires_at);

--
-- Name: invoice_lines_award_idx; Type: INDEX; Schema: finance; Owner: app_migrator
--

CREATE INDEX invoice_lines_award_idx ON finance.invoice_lines USING btree (tenant_id, student_award_id) WHERE (student_award_id IS NOT NULL);

--
-- Name: invoices_person_idx; Type: INDEX; Schema: finance; Owner: app_migrator
--

CREATE INDEX invoices_person_idx ON finance.invoices USING btree (tenant_id, bill_to_person_id);

--
-- Name: invoices_version_idx; Type: INDEX; Schema: finance; Owner: app_migrator
--

CREATE INDEX invoices_version_idx ON finance.invoices USING btree (tenant_id, fee_tenant_id, fee_schedule_version_id);

--
-- Name: journal_entries_one_reversal; Type: INDEX; Schema: finance; Owner: app_migrator
--

CREATE UNIQUE INDEX journal_entries_one_reversal ON finance.journal_entries USING btree (tenant_id, reverses_entry_id) WHERE (reverses_entry_id IS NOT NULL);

--
-- Name: journal_entries_period_idx; Type: INDEX; Schema: finance; Owner: app_migrator
--

CREATE INDEX journal_entries_period_idx ON finance.journal_entries USING btree (tenant_id, period_id);

--
-- Name: journal_lines_account_idx; Type: INDEX; Schema: finance; Owner: app_migrator
--

CREATE INDEX journal_lines_account_idx ON finance.journal_lines USING btree (tenant_id, account_id, entry_id);

--
-- Name: status_history_entity_idx; Type: INDEX; Schema: finance; Owner: app_migrator
--

CREATE INDEX status_history_entity_idx ON finance.status_history USING btree (tenant_id, entity_type, entity_id, effective_at);

--
-- Name: student_awards_student_idx; Type: INDEX; Schema: finance; Owner: app_migrator
--

CREATE INDEX student_awards_student_idx ON finance.student_awards USING btree (tenant_id, student_person_id);

--
-- Name: territories_parent_idx; Type: INDEX; Schema: franchise; Owner: app_migrator
--

CREATE INDEX territories_parent_idx ON franchise.territories USING btree (parent_id);

--
-- Name: territory_closure_descendant_idx; Type: INDEX; Schema: franchise; Owner: app_migrator
--

CREATE INDEX territory_closure_descendant_idx ON franchise.territory_closure USING btree (descendant_id);

--
-- Name: template_versions_one_active; Type: INDEX; Schema: notifications; Owner: app_migrator
--

CREATE UNIQUE INDEX template_versions_one_active ON notifications.template_versions USING btree (template_id, locale) WHERE (status = 'active'::text);

--
-- Name: notice_version_purposes_purpose_idx; Type: INDEX; Schema: privacy; Owner: app_migrator
--

CREATE INDEX notice_version_purposes_purpose_idx ON privacy.notice_version_purposes USING btree (purpose_code);

--
-- Name: countries_default_currency_idx; Type: INDEX; Schema: ref; Owner: app_migrator
--

CREATE INDEX countries_default_currency_idx ON ref.countries USING btree (default_currency);

--
-- Name: chain_entries append_only_row; Type: TRIGGER; Schema: audit; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON audit.chain_entries FOR EACH ROW EXECUTE FUNCTION audit.refuse_change();

--
-- Name: detail_schemas append_only_row; Type: TRIGGER; Schema: audit; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON audit.detail_schemas FOR EACH ROW EXECUTE FUNCTION audit.refuse_change();

--
-- Name: events append_only_row; Type: TRIGGER; Schema: audit; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON audit.events FOR EACH ROW EXECUTE FUNCTION audit.refuse_change();

--
-- Name: seals append_only_row; Type: TRIGGER; Schema: audit; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON audit.seals FOR EACH ROW EXECUTE FUNCTION audit.refuse_change();

--
-- Name: verifications append_only_row; Type: TRIGGER; Schema: audit; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON audit.verifications FOR EACH ROW EXECUTE FUNCTION audit.refuse_change();

--
-- Name: chain_entries append_only_truncate; Type: TRIGGER; Schema: audit; Owner: app_migrator
--

CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON audit.chain_entries FOR EACH STATEMENT EXECUTE FUNCTION audit.refuse_change();

--
-- Name: detail_schemas append_only_truncate; Type: TRIGGER; Schema: audit; Owner: app_migrator
--

CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON audit.detail_schemas FOR EACH STATEMENT EXECUTE FUNCTION audit.refuse_change();

--
-- Name: events append_only_truncate; Type: TRIGGER; Schema: audit; Owner: app_migrator
--

CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON audit.events FOR EACH STATEMENT EXECUTE FUNCTION audit.refuse_change();

--
-- Name: seals append_only_truncate; Type: TRIGGER; Schema: audit; Owner: app_migrator
--

CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON audit.seals FOR EACH STATEMENT EXECUTE FUNCTION audit.refuse_change();

--
-- Name: verifications append_only_truncate; Type: TRIGGER; Schema: audit; Owner: app_migrator
--

CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON audit.verifications FOR EACH STATEMENT EXECUTE FUNCTION audit.refuse_change();

--
-- Name: events events_insert_guard; Type: TRIGGER; Schema: audit; Owner: app_migrator
--

CREATE TRIGGER events_insert_guard BEFORE INSERT ON audit.events FOR EACH ROW EXECUTE FUNCTION audit.events_insert_guard();

--
-- Name: program_authorization_locations refdata_child_with_parent; Type: TRIGGER; Schema: compliance; Owner: app_migrator
--

CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON compliance.program_authorization_locations FOR EACH ROW EXECUTE FUNCTION compliance.refuse_late_child_row();

--
-- Name: country_policies refdata_immutable; Type: TRIGGER; Schema: compliance; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON compliance.country_policies FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: program_authorization_locations refdata_immutable; Type: TRIGGER; Schema: compliance; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON compliance.program_authorization_locations FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: program_authorizations refdata_immutable; Type: TRIGGER; Schema: compliance; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON compliance.program_authorizations FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('valid_to:once');

--
-- Name: country_policies refdata_no_truncate; Type: TRIGGER; Schema: compliance; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON compliance.country_policies FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: program_authorization_locations refdata_no_truncate; Type: TRIGGER; Schema: compliance; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON compliance.program_authorization_locations FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: program_authorizations refdata_no_truncate; Type: TRIGGER; Schema: compliance; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON compliance.program_authorizations FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: program_authorizations refdata_register_parent; Type: TRIGGER; Schema: compliance; Owner: app_migrator
--

CREATE TRIGGER refdata_register_parent AFTER INSERT ON compliance.program_authorizations FOR EACH ROW EXECUTE FUNCTION compliance.refdata_register_parent();

--
-- Name: accounts accounts_keep_token_cutoff; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER accounts_keep_token_cutoff BEFORE UPDATE ON core.accounts FOR EACH ROW EXECUTE FUNCTION core.keep_token_cutoff();

--
-- Name: outbox append_only_row; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON core.outbox FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: refdata_sync_runs append_only_row; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON core.refdata_sync_runs FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: status_history append_only_row; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON core.status_history FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: outbox append_only_truncate; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON core.outbox FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: refdata_sync_runs append_only_truncate; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON core.refdata_sync_runs FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: status_history append_only_truncate; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON core.status_history FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: tenant_parents audit_tree_change; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER audit_tree_change AFTER INSERT ON core.tenant_parents FOR EACH ROW EXECUTE FUNCTION core.audit_tenant_tree_change();

--
-- Name: files check_file_change; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER check_file_change BEFORE INSERT OR UPDATE ON core.files FOR EACH ROW EXECUTE FUNCTION core.check_file_change();

--
-- Name: files keep_tenant_key; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON core.files FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

--
-- Name: invitations keep_tenant_key; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON core.invitations FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

--
-- Name: memberships keep_tenant_key; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON core.memberships FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

--
-- Name: role_grants keep_tenant_key; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON core.role_grants FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

--
-- Name: tenant_status_changes keep_tenant_key; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON core.tenant_status_changes FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

--
-- Name: accounts offboarding_write_guard; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER offboarding_write_guard BEFORE UPDATE ON core.accounts FOR EACH ROW EXECUTE FUNCTION core.offboarding_write_guard();

--
-- Name: memberships offboarding_write_guard; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER offboarding_write_guard BEFORE UPDATE ON core.memberships FOR EACH ROW EXECUTE FUNCTION core.offboarding_write_guard();

--
-- Name: accounts outbox_account_change; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER outbox_account_change AFTER UPDATE ON core.accounts FOR EACH ROW EXECUTE FUNCTION core.outbox_identity_change();

--
-- Name: outbox outbox_insert_guard; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER outbox_insert_guard BEFORE INSERT ON core.outbox FOR EACH ROW EXECUTE FUNCTION app.outbox_insert_guard();

--
-- Name: memberships outbox_membership_change; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER outbox_membership_change AFTER INSERT OR UPDATE ON core.memberships FOR EACH ROW EXECUTE FUNCTION core.outbox_identity_change();

--
-- Name: roles outbox_role_change; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER outbox_role_change AFTER UPDATE ON core.roles REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION core.outbox_role_catalog_change();

--
-- Name: role_grants outbox_role_grant_change; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER outbox_role_grant_change AFTER UPDATE ON core.role_grants FOR EACH ROW EXECUTE FUNCTION core.outbox_identity_change();

--
-- Name: role_permissions outbox_role_permissions_delete; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER outbox_role_permissions_delete AFTER DELETE ON core.role_permissions REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION core.outbox_role_catalog_change();

--
-- Name: role_permissions outbox_role_permissions_insert; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER outbox_role_permissions_insert AFTER INSERT ON core.role_permissions REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION core.outbox_role_catalog_change();

--
-- Name: role_permissions outbox_role_permissions_update; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER outbox_role_permissions_update AFTER UPDATE ON core.role_permissions REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION core.outbox_role_catalog_change();

--
-- Name: tenant_parents outbox_tree_change; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER outbox_tree_change AFTER INSERT ON core.tenant_parents FOR EACH ROW EXECUTE FUNCTION core.outbox_tenant_tree_change();

--
-- Name: privileged_removal_requests privileged_removal_requests_expiry; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER privileged_removal_requests_expiry BEFORE UPDATE ON core.privileged_removal_requests FOR EACH ROW EXECUTE FUNCTION core.privileged_removal_expiry_guard();

--
-- Name: permissions refdata_immutable; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON core.permissions FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('description', 'is_sensitive');

--
-- Name: roles refdata_immutable; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON core.roles FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('name', 'description', 'inherits_down', 'allows_global_scope', 'requires_mfa', 'is_privileged', 'requires_approval', 'grant_needs_second_approver', 'max_grant_days', 'status');

--
-- Name: permissions refdata_no_truncate; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON core.permissions FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: roles refdata_no_truncate; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON core.roles FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: role_grants role_grants_catalog_guard; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER role_grants_catalog_guard BEFORE INSERT OR UPDATE ON core.role_grants FOR EACH ROW EXECUTE FUNCTION core.role_grants_catalog_guard();

--
-- Name: role_grants role_grants_guard; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER role_grants_guard BEFORE INSERT OR UPDATE ON core.role_grants FOR EACH ROW EXECUTE FUNCTION core.role_grants_guard();

--
-- Name: tenants tenant_birth_status; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER tenant_birth_status BEFORE INSERT ON core.tenants FOR EACH ROW WHEN ((new.type = ANY (ARRAY['franchise'::text, 'master_franchise'::text]))) EXECUTE FUNCTION core.tenant_birth_status_guard();

--
-- Name: tenants tenant_status_guard; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER tenant_status_guard BEFORE UPDATE OF status ON core.tenants FOR EACH ROW WHEN ((old.status IS DISTINCT FROM new.status)) EXECUTE FUNCTION core.tenant_status_guard();

--
-- Name: grade_scheme_bands refdata_child_with_parent; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.grade_scheme_bands FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_child_row();

--
-- Name: prerequisite_courses refdata_child_with_parent; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.prerequisite_courses FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_child_row();

--
-- Name: prerequisite_groups refdata_child_with_parent; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.prerequisite_groups FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_child_row();

--
-- Name: program_requirements refdata_child_with_parent; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.program_requirements FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_child_row();

--
-- Name: program_version_courses refdata_child_with_parent; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.program_version_courses FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_child_row();

--
-- Name: requirement_courses refdata_child_with_parent; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.requirement_courses FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_child_row();

--
-- Name: academic_rules_versions refdata_immutable; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON curriculum.academic_rules_versions FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('status:retire');

--
-- Name: course_versions refdata_immutable; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON curriculum.course_versions FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('status:retire');

--
-- Name: courses refdata_immutable; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON curriculum.courses FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('title');

--
-- Name: credit_types refdata_immutable; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON curriculum.credit_types FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('label', 'source_standard');

--
-- Name: grade_scheme_bands refdata_immutable; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON curriculum.grade_scheme_bands FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: grade_scheme_versions refdata_immutable; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON curriculum.grade_scheme_versions FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('status:retire');

--
-- Name: grade_schemes refdata_immutable; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON curriculum.grade_schemes FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('name');

--
-- Name: prerequisite_courses refdata_immutable; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON curriculum.prerequisite_courses FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: prerequisite_groups refdata_immutable; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON curriculum.prerequisite_groups FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: program_requirements refdata_immutable; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON curriculum.program_requirements FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: program_version_courses refdata_immutable; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON curriculum.program_version_courses FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: program_versions refdata_immutable; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON curriculum.program_versions FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('status:retire');

--
-- Name: programs refdata_immutable; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON curriculum.programs FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('name');

--
-- Name: requirement_courses refdata_immutable; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON curriculum.requirement_courses FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: academic_rules_versions refdata_no_truncate; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.academic_rules_versions FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: course_versions refdata_no_truncate; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.course_versions FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: courses refdata_no_truncate; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.courses FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: credit_types refdata_no_truncate; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.credit_types FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: grade_scheme_bands refdata_no_truncate; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.grade_scheme_bands FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: grade_scheme_versions refdata_no_truncate; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.grade_scheme_versions FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: grade_schemes refdata_no_truncate; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.grade_schemes FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: prerequisite_courses refdata_no_truncate; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.prerequisite_courses FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: prerequisite_groups refdata_no_truncate; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.prerequisite_groups FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: program_requirements refdata_no_truncate; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.program_requirements FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: program_version_courses refdata_no_truncate; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.program_version_courses FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: program_versions refdata_no_truncate; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.program_versions FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: programs refdata_no_truncate; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.programs FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: requirement_courses refdata_no_truncate; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.requirement_courses FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: course_versions refdata_register_parent; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_register_parent AFTER INSERT ON curriculum.course_versions FOR EACH ROW EXECUTE FUNCTION curriculum.refdata_register_parent();

--
-- Name: grade_scheme_versions refdata_register_parent; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_register_parent AFTER INSERT ON curriculum.grade_scheme_versions FOR EACH ROW EXECUTE FUNCTION curriculum.refdata_register_parent();

--
-- Name: prerequisite_groups refdata_register_parent; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_register_parent AFTER INSERT ON curriculum.prerequisite_groups FOR EACH ROW EXECUTE FUNCTION curriculum.refdata_register_parent();

--
-- Name: program_requirements refdata_register_parent; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_register_parent AFTER INSERT ON curriculum.program_requirements FOR EACH ROW EXECUTE FUNCTION curriculum.refdata_register_parent();

--
-- Name: program_versions refdata_register_parent; Type: TRIGGER; Schema: curriculum; Owner: app_migrator
--

CREATE TRIGGER refdata_register_parent AFTER INSERT ON curriculum.program_versions FOR EACH ROW EXECUTE FUNCTION curriculum.refdata_register_parent();

--
-- Name: account_balance_snapshots append_only_row; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON finance.account_balance_snapshots FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: book_keys append_only_row; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON finance.book_keys FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: credit_note_line_taxes append_only_row; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON finance.credit_note_line_taxes FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: credit_note_lines append_only_row; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON finance.credit_note_lines FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: fee_items append_only_row; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON finance.fee_items FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: fee_schedules append_only_row; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON finance.fee_schedules FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: installment_plan_lines append_only_row; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON finance.installment_plan_lines FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: installment_plans append_only_row; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON finance.installment_plans FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: invoice_bill_to append_only_row; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON finance.invoice_bill_to FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: invoice_installments append_only_row; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON finance.invoice_installments FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: invoice_line_taxes append_only_row; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON finance.invoice_line_taxes FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: invoice_lines append_only_row; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON finance.invoice_lines FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: journal_entries append_only_row; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON finance.journal_entries FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: journal_lines append_only_row; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON finance.journal_lines FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: status_history append_only_row; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER append_only_row BEFORE DELETE OR UPDATE ON finance.status_history FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: journal_entries check_insert; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER check_insert BEFORE INSERT ON finance.journal_entries FOR EACH ROW EXECUTE FUNCTION finance.check_journal_entry_insert();

--
-- Name: journal_lines entry_balanced; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE CONSTRAINT TRIGGER entry_balanced AFTER INSERT ON finance.journal_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION finance.entry_balanced();

--
-- Name: journal_entries entry_has_lines; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE CONSTRAINT TRIGGER entry_has_lines AFTER INSERT ON finance.journal_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION finance.entry_has_lines();

--
-- Name: account_balances guard_change; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER guard_change BEFORE DELETE OR UPDATE ON finance.account_balances FOR EACH ROW EXECUTE FUNCTION finance.guard_account_balance_change();

--
-- Name: accounting_periods guard_change; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER guard_change BEFORE DELETE OR UPDATE ON finance.accounting_periods FOR EACH ROW EXECUTE FUNCTION finance.guard_accounting_period_change();

--
-- Name: credit_notes guard_change; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER guard_change BEFORE INSERT OR DELETE OR UPDATE ON finance.credit_notes FOR EACH ROW EXECUTE FUNCTION finance.guard_credit_note_change();

--
-- Name: document_series guard_change; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER guard_change BEFORE INSERT OR DELETE OR UPDATE ON finance.document_series FOR EACH ROW EXECUTE FUNCTION finance.guard_document_series_change();

--
-- Name: fee_schedule_versions guard_change; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER guard_change BEFORE INSERT OR DELETE OR UPDATE ON finance.fee_schedule_versions FOR EACH ROW EXECUTE FUNCTION finance.guard_fee_version_change();

--
-- Name: invoices guard_change; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER guard_change BEFORE INSERT OR DELETE OR UPDATE ON finance.invoices FOR EACH ROW EXECUTE FUNCTION finance.guard_invoice_change();

--
-- Name: ledger_accounts guard_change; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER guard_change BEFORE DELETE OR UPDATE ON finance.ledger_accounts FOR EACH ROW EXECUTE FUNCTION finance.guard_ledger_account_change();

--
-- Name: student_awards guard_change; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER guard_change BEFORE INSERT OR DELETE OR UPDATE ON finance.student_awards FOR EACH ROW EXECUTE FUNCTION finance.guard_student_award_change();

--
-- Name: credit_note_line_taxes guard_content; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER guard_content BEFORE INSERT ON finance.credit_note_line_taxes FOR EACH ROW EXECUTE FUNCTION finance.guard_credit_note_content();

--
-- Name: credit_note_lines guard_content; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER guard_content BEFORE INSERT ON finance.credit_note_lines FOR EACH ROW EXECUTE FUNCTION finance.guard_credit_note_content();

--
-- Name: fee_items guard_content; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER guard_content BEFORE INSERT ON finance.fee_items FOR EACH ROW EXECUTE FUNCTION finance.guard_fee_version_content();

--
-- Name: installment_plan_lines guard_content; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER guard_content BEFORE INSERT ON finance.installment_plan_lines FOR EACH ROW EXECUTE FUNCTION finance.guard_fee_version_content();

--
-- Name: installment_plans guard_content; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER guard_content BEFORE INSERT ON finance.installment_plans FOR EACH ROW EXECUTE FUNCTION finance.guard_fee_version_content();

--
-- Name: invoice_bill_to guard_content; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER guard_content BEFORE INSERT ON finance.invoice_bill_to FOR EACH ROW EXECUTE FUNCTION finance.guard_invoice_content();

--
-- Name: invoice_installments guard_content; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER guard_content BEFORE INSERT ON finance.invoice_installments FOR EACH ROW EXECUTE FUNCTION finance.guard_invoice_content();

--
-- Name: invoice_line_taxes guard_content; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER guard_content BEFORE INSERT ON finance.invoice_line_taxes FOR EACH ROW EXECUTE FUNCTION finance.guard_invoice_content();

--
-- Name: invoice_lines guard_content; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER guard_content BEFORE INSERT ON finance.invoice_lines FOR EACH ROW EXECUTE FUNCTION finance.guard_invoice_content();

--
-- Name: fee_schedules guard_insert; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER guard_insert BEFORE INSERT ON finance.fee_schedules FOR EACH ROW EXECUTE FUNCTION finance.guard_fee_schedule_insert();

--
-- Name: journal_lines lines_same_tx; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER lines_same_tx BEFORE INSERT ON finance.journal_lines FOR EACH ROW EXECUTE FUNCTION finance.lines_same_tx();

--
-- Name: account_balance_snapshots no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.account_balance_snapshots FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: account_balances no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.account_balances FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: accounting_periods no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.accounting_periods FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: book_keys no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.book_keys FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: credit_note_line_taxes no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.credit_note_line_taxes FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: credit_note_lines no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.credit_note_lines FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: credit_notes no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.credit_notes FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: document_series no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.document_series FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: fee_items no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.fee_items FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: fee_schedule_versions no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.fee_schedule_versions FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: fee_schedules no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.fee_schedules FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: installment_plan_lines no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.installment_plan_lines FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: installment_plans no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.installment_plans FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: invoice_bill_to no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.invoice_bill_to FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: invoice_installments no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.invoice_installments FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: invoice_line_taxes no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.invoice_line_taxes FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: invoice_lines no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.invoice_lines FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: invoices no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.invoices FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: journal_entries no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.journal_entries FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: journal_lines no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.journal_lines FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: ledger_accounts no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.ledger_accounts FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: status_history no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.status_history FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: student_awards no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.student_awards FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

--
-- Name: credit_notes record_status; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER record_status AFTER INSERT OR UPDATE ON finance.credit_notes FOR EACH ROW EXECUTE FUNCTION finance.record_document_status('finance.credit_note');

--
-- Name: fee_schedule_versions record_status; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER record_status AFTER INSERT OR UPDATE ON finance.fee_schedule_versions FOR EACH ROW EXECUTE FUNCTION finance.record_document_status('finance.fee_schedule_version');

--
-- Name: invoices record_status; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER record_status AFTER INSERT OR UPDATE ON finance.invoices FOR EACH ROW EXECUTE FUNCTION finance.record_document_status('finance.invoice');

--
-- Name: student_awards record_status; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER record_status AFTER INSERT OR UPDATE ON finance.student_awards FOR EACH ROW EXECUTE FUNCTION finance.record_document_status('finance.student_award');

--
-- Name: tax_codes refdata_immutable; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON finance.tax_codes FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('description');

--
-- Name: tax_rate_versions refdata_immutable; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON finance.tax_rate_versions FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('valid_to:once');

--
-- Name: tax_codes refdata_no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON finance.tax_codes FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: tax_rate_versions refdata_no_truncate; Type: TRIGGER; Schema: finance; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON finance.tax_rate_versions FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: territory_closure refdata_child_with_parent; Type: TRIGGER; Schema: franchise; Owner: app_migrator
--

CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON franchise.territory_closure FOR EACH ROW EXECUTE FUNCTION franchise.refuse_late_child_row();

--
-- Name: territories refdata_immutable; Type: TRIGGER; Schema: franchise; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON franchise.territories FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('name');

--
-- Name: territory_closure refdata_immutable; Type: TRIGGER; Schema: franchise; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON franchise.territory_closure FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: territories refdata_no_truncate; Type: TRIGGER; Schema: franchise; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON franchise.territories FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: territory_closure refdata_no_truncate; Type: TRIGGER; Schema: franchise; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON franchise.territory_closure FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: territories refdata_register_parent; Type: TRIGGER; Schema: franchise; Owner: app_migrator
--

CREATE TRIGGER refdata_register_parent AFTER INSERT ON franchise.territories FOR EACH ROW EXECUTE FUNCTION franchise.refdata_register_parent();

--
-- Name: deliveries check_delivery_change; Type: TRIGGER; Schema: notifications; Owner: app_migrator
--

CREATE TRIGGER check_delivery_change BEFORE INSERT OR UPDATE ON notifications.deliveries FOR EACH ROW EXECUTE FUNCTION notifications.check_delivery_change();

--
-- Name: deliveries keep_tenant_key; Type: TRIGGER; Schema: notifications; Owner: app_migrator
--

CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON notifications.deliveries FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

--
-- Name: notice_version_purposes refdata_child_with_parent; Type: TRIGGER; Schema: privacy; Owner: app_migrator
--

CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON privacy.notice_version_purposes FOR EACH ROW EXECUTE FUNCTION privacy.refuse_late_child_row();

--
-- Name: notice_version_purposes refdata_immutable; Type: TRIGGER; Schema: privacy; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON privacy.notice_version_purposes FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: notice_versions refdata_immutable; Type: TRIGGER; Schema: privacy; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON privacy.notice_versions FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('status:retire');

--
-- Name: notices refdata_immutable; Type: TRIGGER; Schema: privacy; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON privacy.notices FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('title');

--
-- Name: purposes refdata_immutable; Type: TRIGGER; Schema: privacy; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON privacy.purposes FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('description');

--
-- Name: notice_version_purposes refdata_no_truncate; Type: TRIGGER; Schema: privacy; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON privacy.notice_version_purposes FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: notice_versions refdata_no_truncate; Type: TRIGGER; Schema: privacy; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON privacy.notice_versions FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: notices refdata_no_truncate; Type: TRIGGER; Schema: privacy; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON privacy.notices FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: purposes refdata_no_truncate; Type: TRIGGER; Schema: privacy; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON privacy.purposes FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: notice_versions refdata_register_parent; Type: TRIGGER; Schema: privacy; Owner: app_migrator
--

CREATE TRIGGER refdata_register_parent AFTER INSERT ON privacy.notice_versions FOR EACH ROW EXECUTE FUNCTION privacy.refdata_register_parent();

--
-- Name: countries refdata_immutable; Type: TRIGGER; Schema: ref; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON ref.countries FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('name', 'default_timezone');

--
-- Name: currencies refdata_immutable; Type: TRIGGER; Schema: ref; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON ref.currencies FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('name');

--
-- Name: languages refdata_immutable; Type: TRIGGER; Schema: ref; Owner: app_migrator
--

CREATE TRIGGER refdata_immutable BEFORE DELETE OR UPDATE ON ref.languages FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('name');

--
-- Name: countries refdata_no_truncate; Type: TRIGGER; Schema: ref; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON ref.countries FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: currencies refdata_no_truncate; Type: TRIGGER; Schema: ref; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON ref.currencies FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: languages refdata_no_truncate; Type: TRIGGER; Schema: ref; Owner: app_migrator
--

CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON ref.languages FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

--
-- Name: program_authorization_locations program_authorization_locations_program_authorization_id_fkey; Type: FK CONSTRAINT; Schema: compliance; Owner: app_migrator
--

ALTER TABLE ONLY compliance.program_authorization_locations
    ADD CONSTRAINT program_authorization_locations_program_authorization_id_fkey FOREIGN KEY (program_authorization_id) REFERENCES compliance.program_authorizations(id);

--
-- Name: accounts accounts_person_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.accounts
    ADD CONSTRAINT accounts_person_id_fkey FOREIGN KEY (person_id) REFERENCES core.persons(id);

--
-- Name: invitations invitations_accepted_person_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.invitations
    ADD CONSTRAINT invitations_accepted_person_id_fkey FOREIGN KEY (accepted_person_id) REFERENCES core.persons(id);

--
-- Name: invitations invitations_invited_by_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.invitations
    ADD CONSTRAINT invitations_invited_by_fkey FOREIGN KEY (invited_by) REFERENCES core.persons(id);

--
-- Name: invitations invitations_tenant_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.invitations
    ADD CONSTRAINT invitations_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES core.tenants(id);

--
-- Name: memberships memberships_person_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.memberships
    ADD CONSTRAINT memberships_person_id_fkey FOREIGN KEY (person_id) REFERENCES core.persons(id);

--
-- Name: memberships memberships_tenant_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.memberships
    ADD CONSTRAINT memberships_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES core.tenants(id);

--
-- Name: memberships memberships_tenant_id_invitation_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.memberships
    ADD CONSTRAINT memberships_tenant_id_invitation_id_fkey FOREIGN KEY (tenant_id, invitation_id) REFERENCES core.invitations(tenant_id, id);

--
-- Name: offboarding_requests offboarding_requests_actor_person_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.offboarding_requests
    ADD CONSTRAINT offboarding_requests_actor_person_id_fkey FOREIGN KEY (actor_person_id) REFERENCES core.persons(id);

--
-- Name: offboarding_requests offboarding_requests_person_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.offboarding_requests
    ADD CONSTRAINT offboarding_requests_person_id_fkey FOREIGN KEY (person_id) REFERENCES core.persons(id);

--
-- Name: person_pii person_pii_person_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.person_pii
    ADD CONSTRAINT person_pii_person_id_fkey FOREIGN KEY (person_id) REFERENCES core.persons(id);

--
-- Name: person_tenant_links person_tenant_links_person_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.person_tenant_links
    ADD CONSTRAINT person_tenant_links_person_id_fkey FOREIGN KEY (person_id) REFERENCES core.persons(id);

--
-- Name: person_tenant_links person_tenant_links_tenant_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.person_tenant_links
    ADD CONSTRAINT person_tenant_links_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES core.tenants(id);

--
-- Name: privileged_removal_alerts privileged_removal_alerts_recipient_person_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.privileged_removal_alerts
    ADD CONSTRAINT privileged_removal_alerts_recipient_person_id_fkey FOREIGN KEY (recipient_person_id) REFERENCES core.persons(id);

--
-- Name: privileged_removal_alerts privileged_removal_alerts_request_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.privileged_removal_alerts
    ADD CONSTRAINT privileged_removal_alerts_request_id_fkey FOREIGN KEY (request_id) REFERENCES core.privileged_removal_requests(id);

--
-- Name: privileged_removal_requests privileged_removal_requests_decided_by_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.privileged_removal_requests
    ADD CONSTRAINT privileged_removal_requests_decided_by_fkey FOREIGN KEY (decided_by) REFERENCES core.persons(id);

--
-- Name: privileged_removal_requests privileged_removal_requests_person_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.privileged_removal_requests
    ADD CONSTRAINT privileged_removal_requests_person_id_fkey FOREIGN KEY (person_id) REFERENCES core.persons(id);

--
-- Name: privileged_removal_requests privileged_removal_requests_requested_by_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.privileged_removal_requests
    ADD CONSTRAINT privileged_removal_requests_requested_by_fkey FOREIGN KEY (requested_by) REFERENCES core.persons(id);

--
-- Name: privileged_removal_requests privileged_removal_requests_suspension_confirmed_by_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.privileged_removal_requests
    ADD CONSTRAINT privileged_removal_requests_suspension_confirmed_by_fkey FOREIGN KEY (suspension_confirmed_by) REFERENCES core.persons(id);

--
-- Name: role_conflicts role_conflicts_role_a_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_conflicts
    ADD CONSTRAINT role_conflicts_role_a_id_fkey FOREIGN KEY (role_a_id) REFERENCES core.roles(id);

--
-- Name: role_conflicts role_conflicts_role_b_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_conflicts
    ADD CONSTRAINT role_conflicts_role_b_id_fkey FOREIGN KEY (role_b_id) REFERENCES core.roles(id);

--
-- Name: role_grantability role_grantability_grantable_role_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_grantability
    ADD CONSTRAINT role_grantability_grantable_role_id_fkey FOREIGN KEY (grantable_role_id) REFERENCES core.roles(id);

--
-- Name: role_grantability role_grantability_grantor_role_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_grantability
    ADD CONSTRAINT role_grantability_grantor_role_id_fkey FOREIGN KEY (grantor_role_id) REFERENCES core.roles(id);

--
-- Name: role_grants role_grants_approved_by_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_grants
    ADD CONSTRAINT role_grants_approved_by_fkey FOREIGN KEY (approved_by) REFERENCES core.persons(id);

--
-- Name: role_grants role_grants_requested_by_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_grants
    ADD CONSTRAINT role_grants_requested_by_fkey FOREIGN KEY (requested_by) REFERENCES core.persons(id);

--
-- Name: role_grants role_grants_revoked_by_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_grants
    ADD CONSTRAINT role_grants_revoked_by_fkey FOREIGN KEY (revoked_by) REFERENCES core.persons(id);

--
-- Name: role_grants role_grants_role_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_grants
    ADD CONSTRAINT role_grants_role_id_fkey FOREIGN KEY (role_id) REFERENCES core.roles(id);

--
-- Name: role_grants role_grants_second_approver_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_grants
    ADD CONSTRAINT role_grants_second_approver_id_fkey FOREIGN KEY (second_approver_id) REFERENCES core.persons(id);

--
-- Name: role_grants role_grants_tenant_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_grants
    ADD CONSTRAINT role_grants_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES core.tenants(id);

--
-- Name: role_grants role_grants_tenant_id_membership_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_grants
    ADD CONSTRAINT role_grants_tenant_id_membership_id_fkey FOREIGN KEY (tenant_id, membership_id) REFERENCES core.memberships(tenant_id, id);

--
-- Name: role_permissions role_permissions_permission_code_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_permissions
    ADD CONSTRAINT role_permissions_permission_code_fkey FOREIGN KEY (permission_code) REFERENCES core.permissions(code);

--
-- Name: role_permissions role_permissions_role_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_permissions
    ADD CONSTRAINT role_permissions_role_id_fkey FOREIGN KEY (role_id) REFERENCES core.roles(id);

--
-- Name: role_removability role_removability_removable_role_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_removability
    ADD CONSTRAINT role_removability_removable_role_id_fkey FOREIGN KEY (removable_role_id) REFERENCES core.roles(id);

--
-- Name: role_removability role_removability_remover_role_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.role_removability
    ADD CONSTRAINT role_removability_remover_role_id_fkey FOREIGN KEY (remover_role_id) REFERENCES core.roles(id);

--
-- Name: tenant_closure tenant_closure_ancestor_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.tenant_closure
    ADD CONSTRAINT tenant_closure_ancestor_id_fkey FOREIGN KEY (ancestor_id) REFERENCES core.tenants(id);

--
-- Name: tenant_closure tenant_closure_descendant_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.tenant_closure
    ADD CONSTRAINT tenant_closure_descendant_id_fkey FOREIGN KEY (descendant_id) REFERENCES core.tenants(id);

--
-- Name: tenant_parents tenant_parents_parent_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.tenant_parents
    ADD CONSTRAINT tenant_parents_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES core.tenants(id);

--
-- Name: tenant_parents tenant_parents_tenant_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.tenant_parents
    ADD CONSTRAINT tenant_parents_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES core.tenants(id);

--
-- Name: tenant_status_changes tenant_status_changes_decided_by_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.tenant_status_changes
    ADD CONSTRAINT tenant_status_changes_decided_by_fkey FOREIGN KEY (decided_by) REFERENCES core.persons(id);

--
-- Name: tenant_status_changes tenant_status_changes_requested_by_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.tenant_status_changes
    ADD CONSTRAINT tenant_status_changes_requested_by_fkey FOREIGN KEY (requested_by) REFERENCES core.persons(id);

--
-- Name: tenant_status_changes tenant_status_changes_reviewed_by_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.tenant_status_changes
    ADD CONSTRAINT tenant_status_changes_reviewed_by_fkey FOREIGN KEY (reviewed_by) REFERENCES core.persons(id);

--
-- Name: tenant_status_changes tenant_status_changes_tenant_id_fkey; Type: FK CONSTRAINT; Schema: core; Owner: app_migrator
--

ALTER TABLE ONLY core.tenant_status_changes
    ADD CONSTRAINT tenant_status_changes_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES core.tenants(id);

--
-- Name: course_versions course_versions_course_id_fkey; Type: FK CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.course_versions
    ADD CONSTRAINT course_versions_course_id_fkey FOREIGN KEY (course_id) REFERENCES curriculum.courses(id);

--
-- Name: course_versions course_versions_credit_type_fkey; Type: FK CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.course_versions
    ADD CONSTRAINT course_versions_credit_type_fkey FOREIGN KEY (credit_type) REFERENCES curriculum.credit_types(code);

--
-- Name: course_versions course_versions_grade_scheme_version_id_fkey; Type: FK CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.course_versions
    ADD CONSTRAINT course_versions_grade_scheme_version_id_fkey FOREIGN KEY (grade_scheme_version_id) REFERENCES curriculum.grade_scheme_versions(id);

--
-- Name: grade_scheme_bands grade_scheme_bands_grade_scheme_version_id_fkey; Type: FK CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.grade_scheme_bands
    ADD CONSTRAINT grade_scheme_bands_grade_scheme_version_id_fkey FOREIGN KEY (grade_scheme_version_id) REFERENCES curriculum.grade_scheme_versions(id);

--
-- Name: grade_scheme_versions grade_scheme_versions_grade_scheme_id_fkey; Type: FK CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.grade_scheme_versions
    ADD CONSTRAINT grade_scheme_versions_grade_scheme_id_fkey FOREIGN KEY (grade_scheme_id) REFERENCES curriculum.grade_schemes(id);

--
-- Name: prerequisite_courses prerequisite_courses_course_id_fkey; Type: FK CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.prerequisite_courses
    ADD CONSTRAINT prerequisite_courses_course_id_fkey FOREIGN KEY (course_id) REFERENCES curriculum.courses(id);

--
-- Name: prerequisite_courses prerequisite_courses_group_id_fkey; Type: FK CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.prerequisite_courses
    ADD CONSTRAINT prerequisite_courses_group_id_fkey FOREIGN KEY (group_id) REFERENCES curriculum.prerequisite_groups(id);

--
-- Name: prerequisite_groups prerequisite_groups_course_version_id_fkey; Type: FK CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.prerequisite_groups
    ADD CONSTRAINT prerequisite_groups_course_version_id_fkey FOREIGN KEY (course_version_id) REFERENCES curriculum.course_versions(id);

--
-- Name: program_requirements program_requirements_parent_id_fkey; Type: FK CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.program_requirements
    ADD CONSTRAINT program_requirements_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES curriculum.program_requirements(id);

--
-- Name: program_requirements program_requirements_program_version_id_fkey; Type: FK CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.program_requirements
    ADD CONSTRAINT program_requirements_program_version_id_fkey FOREIGN KEY (program_version_id) REFERENCES curriculum.program_versions(id);

--
-- Name: program_version_courses program_version_courses_course_version_id_fkey; Type: FK CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.program_version_courses
    ADD CONSTRAINT program_version_courses_course_version_id_fkey FOREIGN KEY (course_version_id) REFERENCES curriculum.course_versions(id);

--
-- Name: program_version_courses program_version_courses_program_version_id_fkey; Type: FK CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.program_version_courses
    ADD CONSTRAINT program_version_courses_program_version_id_fkey FOREIGN KEY (program_version_id) REFERENCES curriculum.program_versions(id);

--
-- Name: program_versions program_versions_academic_rules_version_id_fkey; Type: FK CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.program_versions
    ADD CONSTRAINT program_versions_academic_rules_version_id_fkey FOREIGN KEY (academic_rules_version_id) REFERENCES curriculum.academic_rules_versions(id);

--
-- Name: program_versions program_versions_credit_type_fkey; Type: FK CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.program_versions
    ADD CONSTRAINT program_versions_credit_type_fkey FOREIGN KEY (credit_type) REFERENCES curriculum.credit_types(code);

--
-- Name: program_versions program_versions_grade_scheme_version_id_fkey; Type: FK CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.program_versions
    ADD CONSTRAINT program_versions_grade_scheme_version_id_fkey FOREIGN KEY (grade_scheme_version_id) REFERENCES curriculum.grade_scheme_versions(id);

--
-- Name: program_versions program_versions_program_id_fkey; Type: FK CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.program_versions
    ADD CONSTRAINT program_versions_program_id_fkey FOREIGN KEY (program_id) REFERENCES curriculum.programs(id);

--
-- Name: requirement_courses requirement_courses_course_id_fkey; Type: FK CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.requirement_courses
    ADD CONSTRAINT requirement_courses_course_id_fkey FOREIGN KEY (course_id) REFERENCES curriculum.courses(id);

--
-- Name: requirement_courses requirement_courses_requirement_id_fkey; Type: FK CONSTRAINT; Schema: curriculum; Owner: app_migrator
--

ALTER TABLE ONLY curriculum.requirement_courses
    ADD CONSTRAINT requirement_courses_requirement_id_fkey FOREIGN KEY (requirement_id) REFERENCES curriculum.program_requirements(id);

--
-- Name: account_balance_snapshots account_balance_snapshots_tenant_id_account_id_currency_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.account_balance_snapshots
    ADD CONSTRAINT account_balance_snapshots_tenant_id_account_id_currency_fkey FOREIGN KEY (tenant_id, account_id, currency) REFERENCES finance.ledger_accounts(tenant_id, id, currency);

--
-- Name: account_balance_snapshots account_balance_snapshots_tenant_id_period_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.account_balance_snapshots
    ADD CONSTRAINT account_balance_snapshots_tenant_id_period_id_fkey FOREIGN KEY (tenant_id, period_id) REFERENCES finance.accounting_periods(tenant_id, id);

--
-- Name: account_balances account_balances_tenant_id_account_id_currency_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.account_balances
    ADD CONSTRAINT account_balances_tenant_id_account_id_currency_fkey FOREIGN KEY (tenant_id, account_id, currency) REFERENCES finance.ledger_accounts(tenant_id, id, currency);

--
-- Name: credit_note_line_taxes credit_note_line_taxes_tax_rate_version_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.credit_note_line_taxes
    ADD CONSTRAINT credit_note_line_taxes_tax_rate_version_id_fkey FOREIGN KEY (tax_rate_version_id) REFERENCES finance.tax_rate_versions(id);

--
-- Name: credit_note_line_taxes credit_note_line_taxes_tenant_id_credit_note_id_line_no_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.credit_note_line_taxes
    ADD CONSTRAINT credit_note_line_taxes_tenant_id_credit_note_id_line_no_fkey FOREIGN KEY (tenant_id, credit_note_id, line_no) REFERENCES finance.credit_note_lines(tenant_id, credit_note_id, line_no);

--
-- Name: credit_note_lines credit_note_lines_tenant_id_credit_note_id_invoice_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.credit_note_lines
    ADD CONSTRAINT credit_note_lines_tenant_id_credit_note_id_invoice_id_fkey FOREIGN KEY (tenant_id, credit_note_id, invoice_id) REFERENCES finance.credit_notes(tenant_id, id, invoice_id);

--
-- Name: credit_note_lines credit_note_lines_tenant_id_invoice_id_invoice_line_no_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.credit_note_lines
    ADD CONSTRAINT credit_note_lines_tenant_id_invoice_id_invoice_line_no_fkey FOREIGN KEY (tenant_id, invoice_id, invoice_line_no) REFERENCES finance.invoice_lines(tenant_id, invoice_id, line_no);

--
-- Name: credit_notes credit_notes_tenant_id_invoice_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.credit_notes
    ADD CONSTRAINT credit_notes_tenant_id_invoice_id_fkey FOREIGN KEY (tenant_id, invoice_id) REFERENCES finance.invoices(tenant_id, id);

--
-- Name: credit_notes credit_notes_tenant_id_journal_entry_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.credit_notes
    ADD CONSTRAINT credit_notes_tenant_id_journal_entry_id_fkey FOREIGN KEY (tenant_id, journal_entry_id) REFERENCES finance.journal_entries(tenant_id, id);

--
-- Name: fee_items fee_items_tax_code_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.fee_items
    ADD CONSTRAINT fee_items_tax_code_id_fkey FOREIGN KEY (tax_code_id) REFERENCES finance.tax_codes(id);

--
-- Name: fee_items fee_items_tenant_id_fee_schedule_version_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.fee_items
    ADD CONSTRAINT fee_items_tenant_id_fee_schedule_version_id_fkey FOREIGN KEY (tenant_id, fee_schedule_version_id) REFERENCES finance.fee_schedule_versions(tenant_id, id);

--
-- Name: fee_schedule_versions fee_schedule_versions_tenant_id_fee_schedule_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.fee_schedule_versions
    ADD CONSTRAINT fee_schedule_versions_tenant_id_fee_schedule_id_fkey FOREIGN KEY (tenant_id, fee_schedule_id) REFERENCES finance.fee_schedules(tenant_id, id);

--
-- Name: installment_plan_lines installment_plan_lines_tenant_id_plan_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.installment_plan_lines
    ADD CONSTRAINT installment_plan_lines_tenant_id_plan_id_fkey FOREIGN KEY (tenant_id, plan_id) REFERENCES finance.installment_plans(tenant_id, id);

--
-- Name: installment_plans installment_plans_tenant_id_fee_schedule_version_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.installment_plans
    ADD CONSTRAINT installment_plans_tenant_id_fee_schedule_version_id_fkey FOREIGN KEY (tenant_id, fee_schedule_version_id) REFERENCES finance.fee_schedule_versions(tenant_id, id);

--
-- Name: invoice_bill_to invoice_bill_to_tenant_id_dek_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoice_bill_to
    ADD CONSTRAINT invoice_bill_to_tenant_id_dek_id_fkey FOREIGN KEY (tenant_id, dek_id) REFERENCES finance.book_keys(tenant_id, dek_id);

--
-- Name: invoice_bill_to invoice_bill_to_tenant_id_invoice_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoice_bill_to
    ADD CONSTRAINT invoice_bill_to_tenant_id_invoice_id_fkey FOREIGN KEY (tenant_id, invoice_id) REFERENCES finance.invoices(tenant_id, id);

--
-- Name: invoice_installments invoice_installments_tenant_id_invoice_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoice_installments
    ADD CONSTRAINT invoice_installments_tenant_id_invoice_id_fkey FOREIGN KEY (tenant_id, invoice_id) REFERENCES finance.invoices(tenant_id, id);

--
-- Name: invoice_line_taxes invoice_line_taxes_tax_rate_version_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoice_line_taxes
    ADD CONSTRAINT invoice_line_taxes_tax_rate_version_id_fkey FOREIGN KEY (tax_rate_version_id) REFERENCES finance.tax_rate_versions(id);

--
-- Name: invoice_line_taxes invoice_line_taxes_tenant_id_invoice_id_line_no_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoice_line_taxes
    ADD CONSTRAINT invoice_line_taxes_tenant_id_invoice_id_line_no_fkey FOREIGN KEY (tenant_id, invoice_id, line_no) REFERENCES finance.invoice_lines(tenant_id, invoice_id, line_no);

--
-- Name: invoice_lines invoice_lines_fee_tenant_id_fee_item_id_fee_schedule_versi_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoice_lines
    ADD CONSTRAINT invoice_lines_fee_tenant_id_fee_item_id_fee_schedule_versi_fkey FOREIGN KEY (fee_tenant_id, fee_item_id, fee_schedule_version_id) REFERENCES finance.fee_items(tenant_id, id, fee_schedule_version_id);

--
-- Name: invoice_lines invoice_lines_tax_code_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoice_lines
    ADD CONSTRAINT invoice_lines_tax_code_id_fkey FOREIGN KEY (tax_code_id) REFERENCES finance.tax_codes(id);

--
-- Name: invoice_lines invoice_lines_tenant_id_invoice_id_fee_tenant_id_fee_sched_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoice_lines
    ADD CONSTRAINT invoice_lines_tenant_id_invoice_id_fee_tenant_id_fee_sched_fkey FOREIGN KEY (tenant_id, invoice_id, fee_tenant_id, fee_schedule_version_id) REFERENCES finance.invoices(tenant_id, id, fee_tenant_id, fee_schedule_version_id);

--
-- Name: invoice_lines invoice_lines_tenant_id_student_award_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoice_lines
    ADD CONSTRAINT invoice_lines_tenant_id_student_award_id_fkey FOREIGN KEY (tenant_id, student_award_id) REFERENCES finance.student_awards(tenant_id, id);

--
-- Name: invoices invoices_fee_tenant_id_fee_schedule_version_id_currency_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoices
    ADD CONSTRAINT invoices_fee_tenant_id_fee_schedule_version_id_currency_fkey FOREIGN KEY (fee_tenant_id, fee_schedule_version_id, currency) REFERENCES finance.fee_schedule_versions(tenant_id, id, currency);

--
-- Name: invoices invoices_fee_tenant_id_installment_plan_id_fee_schedule_ve_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoices
    ADD CONSTRAINT invoices_fee_tenant_id_installment_plan_id_fee_schedule_ve_fkey FOREIGN KEY (fee_tenant_id, installment_plan_id, fee_schedule_version_id) REFERENCES finance.installment_plans(tenant_id, id, fee_schedule_version_id);

--
-- Name: invoices invoices_tenant_id_journal_entry_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.invoices
    ADD CONSTRAINT invoices_tenant_id_journal_entry_id_fkey FOREIGN KEY (tenant_id, journal_entry_id) REFERENCES finance.journal_entries(tenant_id, id);

--
-- Name: journal_entries journal_entries_tenant_id_period_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.journal_entries
    ADD CONSTRAINT journal_entries_tenant_id_period_id_fkey FOREIGN KEY (tenant_id, period_id) REFERENCES finance.accounting_periods(tenant_id, id);

--
-- Name: journal_entries journal_entries_tenant_id_reverses_entry_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.journal_entries
    ADD CONSTRAINT journal_entries_tenant_id_reverses_entry_id_fkey FOREIGN KEY (tenant_id, reverses_entry_id) REFERENCES finance.journal_entries(tenant_id, id);

--
-- Name: journal_lines journal_lines_tenant_id_account_id_currency_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.journal_lines
    ADD CONSTRAINT journal_lines_tenant_id_account_id_currency_fkey FOREIGN KEY (tenant_id, account_id, currency) REFERENCES finance.ledger_accounts(tenant_id, id, currency);

--
-- Name: journal_lines journal_lines_tenant_id_entry_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.journal_lines
    ADD CONSTRAINT journal_lines_tenant_id_entry_id_fkey FOREIGN KEY (tenant_id, entry_id) REFERENCES finance.journal_entries(tenant_id, id);

--
-- Name: student_awards student_awards_fee_tenant_id_fee_schedule_version_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.student_awards
    ADD CONSTRAINT student_awards_fee_tenant_id_fee_schedule_version_id_fkey FOREIGN KEY (fee_tenant_id, fee_schedule_version_id) REFERENCES finance.fee_schedule_versions(tenant_id, id);

--
-- Name: tax_rate_versions tax_rate_versions_tax_code_id_fkey; Type: FK CONSTRAINT; Schema: finance; Owner: app_migrator
--

ALTER TABLE ONLY finance.tax_rate_versions
    ADD CONSTRAINT tax_rate_versions_tax_code_id_fkey FOREIGN KEY (tax_code_id) REFERENCES finance.tax_codes(id);

--
-- Name: territories territories_parent_id_fkey; Type: FK CONSTRAINT; Schema: franchise; Owner: app_migrator
--

ALTER TABLE ONLY franchise.territories
    ADD CONSTRAINT territories_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES franchise.territories(id);

--
-- Name: territory_closure territory_closure_ancestor_id_fkey; Type: FK CONSTRAINT; Schema: franchise; Owner: app_migrator
--

ALTER TABLE ONLY franchise.territory_closure
    ADD CONSTRAINT territory_closure_ancestor_id_fkey FOREIGN KEY (ancestor_id) REFERENCES franchise.territories(id);

--
-- Name: territory_closure territory_closure_descendant_id_fkey; Type: FK CONSTRAINT; Schema: franchise; Owner: app_migrator
--

ALTER TABLE ONLY franchise.territory_closure
    ADD CONSTRAINT territory_closure_descendant_id_fkey FOREIGN KEY (descendant_id) REFERENCES franchise.territories(id);

--
-- Name: deliveries deliveries_template_version_id_fkey; Type: FK CONSTRAINT; Schema: notifications; Owner: app_migrator
--

ALTER TABLE notifications.deliveries
    ADD CONSTRAINT deliveries_template_version_id_fkey FOREIGN KEY (template_version_id) REFERENCES notifications.template_versions(id);

--
-- Name: template_versions template_versions_template_id_fkey; Type: FK CONSTRAINT; Schema: notifications; Owner: app_migrator
--

ALTER TABLE ONLY notifications.template_versions
    ADD CONSTRAINT template_versions_template_id_fkey FOREIGN KEY (template_id) REFERENCES notifications.templates(id);

--
-- Name: notice_version_purposes notice_version_purposes_notice_version_id_fkey; Type: FK CONSTRAINT; Schema: privacy; Owner: app_migrator
--

ALTER TABLE ONLY privacy.notice_version_purposes
    ADD CONSTRAINT notice_version_purposes_notice_version_id_fkey FOREIGN KEY (notice_version_id) REFERENCES privacy.notice_versions(id);

--
-- Name: notice_version_purposes notice_version_purposes_purpose_code_fkey; Type: FK CONSTRAINT; Schema: privacy; Owner: app_migrator
--

ALTER TABLE ONLY privacy.notice_version_purposes
    ADD CONSTRAINT notice_version_purposes_purpose_code_fkey FOREIGN KEY (purpose_code) REFERENCES privacy.purposes(code);

--
-- Name: notice_versions notice_versions_notice_id_fkey; Type: FK CONSTRAINT; Schema: privacy; Owner: app_migrator
--

ALTER TABLE ONLY privacy.notice_versions
    ADD CONSTRAINT notice_versions_notice_id_fkey FOREIGN KEY (notice_id) REFERENCES privacy.notices(id);

--
-- Name: countries countries_default_currency_fkey; Type: FK CONSTRAINT; Schema: ref; Owner: app_migrator
--

ALTER TABLE ONLY ref.countries
    ADD CONSTRAINT countries_default_currency_fkey FOREIGN KEY (default_currency) REFERENCES ref.currencies(code);

--
-- Name: chain_entries; Type: ROW SECURITY; Schema: audit; Owner: app_migrator
--

ALTER TABLE audit.chain_entries ENABLE ROW LEVEL SECURITY;

--
-- Name: chain_entries chain_entries_insert_sealer; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY chain_entries_insert_sealer ON audit.chain_entries FOR INSERT TO app_audit_sealer WITH CHECK (true);

--
-- Name: chain_entries chain_entries_select_reader; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY chain_entries_select_reader ON audit.chain_entries FOR SELECT TO app_audit_reader USING (((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) OR ( SELECT app.scope_all() AS scope_all)));

--
-- Name: chain_entries chain_entries_select_sealer; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY chain_entries_select_sealer ON audit.chain_entries FOR SELECT TO app_audit_sealer USING (true);

--
-- Name: detail_schemas; Type: ROW SECURITY; Schema: audit; Owner: app_migrator
--

ALTER TABLE audit.detail_schemas ENABLE ROW LEVEL SECURITY;

--
-- Name: detail_schemas detail_schemas_insert_owner; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY detail_schemas_insert_owner ON audit.detail_schemas FOR INSERT TO app_migrator WITH CHECK (true);

--
-- Name: detail_schemas detail_schemas_select; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY detail_schemas_select ON audit.detail_schemas FOR SELECT TO app_api, app_api_hq, app_worker, app_audit_reader, app_audit_sealer USING (true);

--
-- Name: detail_schemas detail_schemas_select_owner; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY detail_schemas_select_owner ON audit.detail_schemas FOR SELECT TO app_migrator USING (true);

--
-- Name: detail_schemas detail_schemas_select_tenancy; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY detail_schemas_select_tenancy ON audit.detail_schemas FOR SELECT TO fn_core_tenancy USING (true);

--
-- Name: events; Type: ROW SECURITY; Schema: audit; Owner: app_migrator
--

ALTER TABLE audit.events ENABLE ROW LEVEL SECURITY;

--
-- Name: events events_insert_finance_ledger; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_finance_ledger ON audit.events FOR INSERT TO fn_finance_ledger WITH CHECK (((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) AND (category = 'finance'::text) AND (action = ANY (ARRAY['finance.ledger_account.opened'::text, 'finance.accounting_period.opened'::text, 'finance.accounting_period.status_changed'::text, 'finance.journal_entry.posted'::text, 'finance.journal_entry.reversed'::text]))));

--
-- Name: events events_insert_grants; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_grants ON audit.events FOR INSERT TO fn_core_grants WITH CHECK (((category = 'authorization'::text) AND (action = ANY (ARRAY['core.role_grant.requested'::text, 'core.role_grant.approved'::text, 'core.role_grant.rejected'::text, 'core.role_grant.revoked'::text]))));

--
-- Name: events events_insert_hq; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_hq ON audit.events FOR INSERT TO app_api_hq WITH CHECK (( SELECT app.scope_all() AS scope_all));

--
-- Name: events events_insert_identity; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_identity ON audit.events FOR INSERT TO fn_core_identity WITH CHECK (((tenant_id = app.hq_tenant_id()) AND (category = ANY (ARRAY['authentication'::text, 'account_change'::text])) AND (action = ANY (ARRAY['core.session.revoked'::text, 'core.account.tokens_revoked'::text, 'core.account.locked'::text]))));

--
-- Name: events events_insert_memberships; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_memberships ON audit.events FOR INSERT TO fn_core_memberships WITH CHECK (((category = ANY (ARRAY['admin'::text, 'account_change'::text])) AND (action = ANY (ARRAY['core.person.registered'::text, 'core.invitation.created'::text, 'core.invitation.refused'::text, 'core.invitation.revoked'::text, 'core.membership.created'::text, 'core.membership.ended'::text]))));

--
-- Name: events events_insert_offboarding; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_offboarding ON audit.events FOR INSERT TO fn_core_identity WITH CHECK (((tenant_id = app.hq_tenant_id()) AND (category = 'account_change'::text) AND (action = ANY (ARRAY['core.offboarding.requested'::text, 'core.offboarding.finished'::text]))));

--
-- Name: events events_insert_person_links; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_person_links ON audit.events FOR INSERT TO fn_core_person_links WITH CHECK (((category = 'authorization'::text) AND (action = ANY (ARRAY['core.person_link.opened'::text, 'core.person_link.closed'::text]))));

--
-- Name: events events_insert_privileged_removal; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_privileged_removal ON audit.events FOR INSERT TO fn_core_identity WITH CHECK (((tenant_id = app.hq_tenant_id()) AND (category = 'account_change'::text) AND (action = ANY (ARRAY['core.privileged_removal.requested'::text, 'core.privileged_removal.repeated'::text, 'core.privileged_removal.approver_named'::text, 'core.privileged_removal.suspension_confirmed'::text, 'core.privileged_removal.approved'::text, 'core.privileged_removal.rejected'::text, 'core.privileged_removal.expired'::text]))));

--
-- Name: events events_insert_provisioning; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_provisioning ON audit.events FOR INSERT TO fn_core_identity WITH CHECK (((tenant_id = app.hq_tenant_id()) AND (category = 'account_change'::text) AND (action = ANY (ARRAY['core.account.provisioned'::text, 'core.account.provisioning_refused'::text]))));

--
-- Name: events events_insert_refdata; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_refdata ON audit.events FOR INSERT TO fn_core_refdata WITH CHECK (((tenant_id = app.hq_tenant_id()) AND (category = 'admin'::text) AND (action = ANY (ARRAY['core.refdata.applied'::text, 'core.refdata.failed'::text])) AND (actor_type = 'system'::text) AND (actor_id IS NULL)));

--
-- Name: events events_insert_scoped; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_scoped ON audit.events FOR INSERT TO app_api, app_worker WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: events events_insert_self; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_self ON audit.events FOR INSERT TO app_api WITH CHECK (((tenant_id = app.hq_tenant_id()) AND (actor_type = 'person'::text) AND (actor_id = ( SELECT app.person_id() AS person_id))));

--
-- Name: events events_insert_setup_link; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_setup_link ON audit.events FOR INSERT TO fn_core_identity WITH CHECK (((category = 'admin'::text) AND (action = 'core.staff.setup_link_requested'::text)));

--
-- Name: events events_insert_tenancy; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_tenancy ON audit.events FOR INSERT TO fn_core_tenancy WITH CHECK (((tenant_id = app.hq_tenant_id()) AND (category = 'admin'::text) AND (action = ANY (ARRAY['core.tenant.created'::text, 'core.tenant.reparented'::text]))));

--
-- Name: events events_insert_tenancy_status; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_tenancy_status ON audit.events FOR INSERT TO fn_core_tenancy WITH CHECK (((tenant_id = app.hq_tenant_id()) AND (category = 'admin'::text) AND (action = ANY (ARRAY['core.tenant.status_changed'::text, 'core.tenant.status_change_requested'::text, 'core.tenant.status_change_rejected'::text, 'core.tenant.suspension_reviewed'::text]))));

--
-- Name: events events_select_reader; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_select_reader ON audit.events FOR SELECT TO app_audit_reader USING (((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) OR ( SELECT app.scope_all() AS scope_all)));

--
-- Name: events events_select_sealer; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_select_sealer ON audit.events FOR SELECT TO app_audit_sealer USING (true);

--
-- Name: sealer_state; Type: ROW SECURITY; Schema: audit; Owner: app_migrator
--

ALTER TABLE audit.sealer_state ENABLE ROW LEVEL SECURITY;

--
-- Name: sealer_state sealer_state_insert_sealer; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY sealer_state_insert_sealer ON audit.sealer_state FOR INSERT TO app_audit_sealer WITH CHECK (true);

--
-- Name: sealer_state sealer_state_select_sealer; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY sealer_state_select_sealer ON audit.sealer_state FOR SELECT TO app_audit_sealer USING (true);

--
-- Name: sealer_state sealer_state_update_sealer; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY sealer_state_update_sealer ON audit.sealer_state FOR UPDATE TO app_audit_sealer USING (true) WITH CHECK (true);

--
-- Name: seals; Type: ROW SECURITY; Schema: audit; Owner: app_migrator
--

ALTER TABLE audit.seals ENABLE ROW LEVEL SECURITY;

--
-- Name: seals seals_insert_sealer; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY seals_insert_sealer ON audit.seals FOR INSERT TO app_audit_sealer WITH CHECK (true);

--
-- Name: seals seals_select_reader; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY seals_select_reader ON audit.seals FOR SELECT TO app_audit_reader USING (((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) OR ( SELECT app.scope_all() AS scope_all)));

--
-- Name: seals seals_select_sealer; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY seals_select_sealer ON audit.seals FOR SELECT TO app_audit_sealer USING (true);

--
-- Name: verifications; Type: ROW SECURITY; Schema: audit; Owner: app_migrator
--

ALTER TABLE audit.verifications ENABLE ROW LEVEL SECURITY;

--
-- Name: verifications verifications_insert_sealer; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY verifications_insert_sealer ON audit.verifications FOR INSERT TO app_audit_sealer WITH CHECK (true);

--
-- Name: verifications verifications_select_reader; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY verifications_select_reader ON audit.verifications FOR SELECT TO app_audit_reader USING (( SELECT app.scope_all() AS scope_all));

--
-- Name: verifications verifications_select_sealer; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY verifications_select_sealer ON audit.verifications FOR SELECT TO app_audit_sealer USING (true);

--
-- Name: accounts; Type: ROW SECURITY; Schema: core; Owner: app_migrator
--

ALTER TABLE core.accounts ENABLE ROW LEVEL SECURITY;

--
-- Name: accounts accounts_fn_identity_insert; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY accounts_fn_identity_insert ON core.accounts FOR INSERT TO fn_core_identity WITH CHECK (true);

--
-- Name: accounts accounts_fn_identity_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY accounts_fn_identity_select ON core.accounts FOR SELECT TO fn_core_identity USING (true);

--
-- Name: accounts accounts_fn_identity_update; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY accounts_fn_identity_update ON core.accounts FOR UPDATE TO fn_core_identity USING (true) WITH CHECK (true);

--
-- Name: accounts accounts_fn_insert; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY accounts_fn_insert ON core.accounts FOR INSERT TO fn_core_memberships WITH CHECK (true);

--
-- Name: accounts accounts_hq_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY accounts_hq_select ON core.accounts FOR SELECT TO app_api_hq USING (( SELECT app.scope_all() AS scope_all));

--
-- Name: accounts accounts_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY accounts_select ON core.accounts FOR SELECT TO app_api USING ((person_id = ( SELECT app.person_id() AS person_id)));

--
-- Name: authz_sync_runs; Type: ROW SECURITY; Schema: core; Owner: app_migrator
--

ALTER TABLE core.authz_sync_runs ENABLE ROW LEVEL SECURITY;

--
-- Name: files; Type: ROW SECURITY; Schema: core; Owner: app_migrator
--

ALTER TABLE core.files ENABLE ROW LEVEL SECURITY;

--
-- Name: files files_insert; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY files_insert ON core.files FOR INSERT TO app_api WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: files files_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY files_select ON core.files FOR SELECT TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: files files_update; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY files_update ON core.files FOR UPDATE TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[]))) WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: files files_worker_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY files_worker_select ON core.files FOR SELECT TO app_worker USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: files files_worker_update; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY files_worker_update ON core.files FOR UPDATE TO app_worker USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[]))) WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: memberships fn_grants_lock; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY fn_grants_lock ON core.memberships FOR UPDATE TO fn_core_grants USING (true) WITH CHECK (false);

--
-- Name: invitations fn_insert; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY fn_insert ON core.invitations FOR INSERT TO fn_core_memberships WITH CHECK (true);

--
-- Name: memberships fn_insert; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY fn_insert ON core.memberships FOR INSERT TO fn_core_memberships WITH CHECK (true);

--
-- Name: role_grants fn_insert; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY fn_insert ON core.role_grants FOR INSERT TO fn_core_grants WITH CHECK (true);

--
-- Name: tenant_status_changes fn_insert; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY fn_insert ON core.tenant_status_changes FOR INSERT TO fn_core_tenancy WITH CHECK (true);

--
-- Name: invitations fn_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY fn_select ON core.invitations FOR SELECT TO fn_core_memberships, fn_core_person_links USING (true);

--
-- Name: memberships fn_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY fn_select ON core.memberships FOR SELECT TO fn_core_memberships, fn_core_person_links, fn_core_grants, fn_core_identity USING (true);

--
-- Name: role_grants fn_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY fn_select ON core.role_grants FOR SELECT TO fn_core_memberships, fn_core_grants, fn_core_identity USING (true);

--
-- Name: tenant_status_changes fn_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY fn_select ON core.tenant_status_changes FOR SELECT TO fn_core_tenancy USING (true);

--
-- Name: invitations fn_update; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY fn_update ON core.invitations FOR UPDATE TO fn_core_memberships USING (true) WITH CHECK (true);

--
-- Name: memberships fn_update; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY fn_update ON core.memberships FOR UPDATE TO fn_core_memberships USING (true) WITH CHECK (true);

--
-- Name: role_grants fn_update; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY fn_update ON core.role_grants FOR UPDATE TO fn_core_grants USING (true) WITH CHECK (true);

--
-- Name: tenant_status_changes fn_update; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY fn_update ON core.tenant_status_changes FOR UPDATE TO fn_core_tenancy USING (true) WITH CHECK (true);

--
-- Name: invitations hq_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY hq_select ON core.invitations FOR SELECT TO app_api_hq USING (( SELECT app.scope_all() AS scope_all));

--
-- Name: memberships hq_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY hq_select ON core.memberships FOR SELECT TO app_api_hq USING (( SELECT app.scope_all() AS scope_all));

--
-- Name: role_grants hq_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY hq_select ON core.role_grants FOR SELECT TO app_api_hq USING (( SELECT app.scope_all() AS scope_all));

--
-- Name: tenant_status_changes hq_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY hq_select ON core.tenant_status_changes FOR SELECT TO app_api_hq USING (( SELECT app.scope_all() AS scope_all));

--
-- Name: memberships hq_update; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY hq_update ON core.memberships FOR UPDATE TO app_api_hq USING (( SELECT app.scope_all() AS scope_all)) WITH CHECK (( SELECT app.scope_all() AS scope_all));

--
-- Name: idempotency_keys; Type: ROW SECURITY; Schema: core; Owner: app_migrator
--

ALTER TABLE core.idempotency_keys ENABLE ROW LEVEL SECURITY;

--
-- Name: idempotency_keys idempotency_keys_hq_insert; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY idempotency_keys_hq_insert ON core.idempotency_keys FOR INSERT TO app_api_hq WITH CHECK ((( SELECT app.scope_all() AS scope_all) AND (principal_id = ( SELECT app.person_id() AS person_id))));

--
-- Name: idempotency_keys idempotency_keys_hq_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY idempotency_keys_hq_select ON core.idempotency_keys FOR SELECT TO app_api_hq USING ((( SELECT app.scope_all() AS scope_all) AND (principal_id = ( SELECT app.person_id() AS person_id))));

--
-- Name: idempotency_keys idempotency_keys_insert; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY idempotency_keys_insert ON core.idempotency_keys FOR INSERT TO app_api WITH CHECK (((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) AND (principal_id = ( SELECT app.person_id() AS person_id))));

--
-- Name: idempotency_keys idempotency_keys_insert_self; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY idempotency_keys_insert_self ON core.idempotency_keys FOR INSERT TO app_api WITH CHECK (((tenant_id = app.hq_tenant_id()) AND (principal_id = ( SELECT app.person_id() AS person_id))));

--
-- Name: idempotency_keys idempotency_keys_insert_service; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY idempotency_keys_insert_service ON core.idempotency_keys FOR INSERT TO app_api WITH CHECK (((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) AND (( SELECT app.person_id() AS person_id) IS NULL) AND (principal_id = ( SELECT app.service_principal_id() AS service_principal_id))));

--
-- Name: idempotency_keys idempotency_keys_purge_delete; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY idempotency_keys_purge_delete ON core.idempotency_keys FOR DELETE TO fn_core_idempotency USING ((expires_at < now()));

--
-- Name: idempotency_keys idempotency_keys_purge_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY idempotency_keys_purge_select ON core.idempotency_keys FOR SELECT TO fn_core_idempotency USING ((expires_at < now()));

--
-- Name: idempotency_keys idempotency_keys_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY idempotency_keys_select ON core.idempotency_keys FOR SELECT TO app_api USING (((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) AND (principal_id = ( SELECT app.person_id() AS person_id))));

--
-- Name: idempotency_keys idempotency_keys_select_self; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY idempotency_keys_select_self ON core.idempotency_keys FOR SELECT TO app_api USING (((tenant_id = app.hq_tenant_id()) AND (principal_id = ( SELECT app.person_id() AS person_id))));

--
-- Name: idempotency_keys idempotency_keys_select_service; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY idempotency_keys_select_service ON core.idempotency_keys FOR SELECT TO app_api USING (((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) AND (( SELECT app.person_id() AS person_id) IS NULL) AND (principal_id = ( SELECT app.service_principal_id() AS service_principal_id))));

--
-- Name: invitations; Type: ROW SECURITY; Schema: core; Owner: app_migrator
--

ALTER TABLE core.invitations ENABLE ROW LEVEL SECURITY;

--
-- Name: memberships; Type: ROW SECURITY; Schema: core; Owner: app_migrator
--

ALTER TABLE core.memberships ENABLE ROW LEVEL SECURITY;

--
-- Name: outbox; Type: ROW SECURITY; Schema: core; Owner: app_migrator
--

ALTER TABLE core.outbox ENABLE ROW LEVEL SECURITY;

--
-- Name: outbox outbox_insert_grants; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY outbox_insert_grants ON core.outbox FOR INSERT TO fn_core_grants WITH CHECK (((aggregate_type = 'core.role_grant'::text) AND (event_type = ANY (ARRAY['core.role_grant.approved'::text, 'core.role_grant.revoked'::text]))));

--
-- Name: outbox outbox_insert_hq; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY outbox_insert_hq ON core.outbox FOR INSERT TO app_api_hq WITH CHECK ((( SELECT app.scope_all() AS scope_all) AND (actor_type = 'person'::text) AND (actor_id = ( SELECT app.person_id() AS person_id))));

--
-- Name: outbox outbox_insert_identity; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY outbox_insert_identity ON core.outbox FOR INSERT TO fn_core_identity WITH CHECK (((tenant_id = app.hq_tenant_id()) AND (aggregate_type = 'core.account'::text) AND (event_type = ANY (ARRAY['core.account.status_changed'::text, 'core.account.tokens_revoked'::text]))));

--
-- Name: outbox outbox_insert_memberships; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY outbox_insert_memberships ON core.outbox FOR INSERT TO fn_core_memberships WITH CHECK (((aggregate_type = 'core.membership'::text) AND (event_type = ANY (ARRAY['core.membership.created'::text, 'core.membership.changed'::text]))));

--
-- Name: outbox outbox_insert_offboarding; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY outbox_insert_offboarding ON core.outbox FOR INSERT TO fn_core_identity WITH CHECK (((tenant_id = app.hq_tenant_id()) AND (aggregate_type = 'core.offboarding_request'::text) AND (event_type = 'core.offboarding.requested'::text)));

--
-- Name: outbox outbox_insert_privileged_removal; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY outbox_insert_privileged_removal ON core.outbox FOR INSERT TO fn_core_identity WITH CHECK (((tenant_id = app.hq_tenant_id()) AND (((aggregate_type = 'core.privileged_removal_alert'::text) AND (event_type = 'core.privileged_removal.alert'::text)) OR ((aggregate_type = 'core.privileged_removal_request'::text) AND (event_type = 'core.privileged_removal.expired_unanswered'::text)))));

--
-- Name: outbox outbox_insert_role_catalog; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY outbox_insert_role_catalog ON core.outbox FOR INSERT TO fn_core_identity WITH CHECK (((tenant_id = app.hq_tenant_id()) AND (aggregate_type = 'core.role'::text) AND (event_type = 'core.role.access_changed'::text) AND (actor_type = 'system'::text) AND (actor_id IS NULL)));

--
-- Name: outbox outbox_insert_scoped; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY outbox_insert_scoped ON core.outbox FOR INSERT TO app_api WITH CHECK (((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) AND (actor_type = 'person'::text) AND (actor_id = ( SELECT app.person_id() AS person_id))));

--
-- Name: outbox outbox_insert_self; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY outbox_insert_self ON core.outbox FOR INSERT TO app_api WITH CHECK (((tenant_id = app.hq_tenant_id()) AND (actor_type = 'person'::text) AND (actor_id = ( SELECT app.person_id() AS person_id))));

--
-- Name: outbox outbox_insert_service; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY outbox_insert_service ON core.outbox FOR INSERT TO app_api WITH CHECK (((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) AND (( SELECT app.person_id() AS person_id) IS NULL) AND (actor_type = 'service'::text) AND (actor_id = ( SELECT app.service_principal_id() AS service_principal_id))));

--
-- Name: outbox outbox_insert_setup_link; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY outbox_insert_setup_link ON core.outbox FOR INSERT TO fn_core_identity WITH CHECK (((aggregate_type = 'core.membership'::text) AND (event_type = 'core.staff.setup_link_requested'::text)));

--
-- Name: outbox outbox_insert_tenancy; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY outbox_insert_tenancy ON core.outbox FOR INSERT TO fn_core_tenancy WITH CHECK (((tenant_id = app.hq_tenant_id()) AND (aggregate_type = 'core.tenant'::text) AND (event_type = ANY (ARRAY['core.tenant.created'::text, 'core.tenant.reparented'::text]))));

--
-- Name: outbox outbox_insert_tenancy_status; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY outbox_insert_tenancy_status ON core.outbox FOR INSERT TO fn_core_tenancy WITH CHECK (((aggregate_type = 'core.tenant'::text) AND (aggregate_id = tenant_id) AND (actor_type = 'person'::text) AND (actor_id = app.person_id()) AND (event_type = ANY (ARRAY['core.tenant.status_changed'::text, 'core.tenant.activated'::text, 'core.tenant.reinstated'::text, 'core.tenant.suspended'::text, 'core.tenant.status_change_requested'::text, 'core.tenant.status_change_rejected'::text, 'core.tenant.suspension_reviewed'::text]))));

--
-- Name: outbox outbox_insert_worker; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY outbox_insert_worker ON core.outbox FOR INSERT TO app_worker WITH CHECK (((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) AND (actor_type = 'system'::text) AND (actor_id IS NULL)));

--
-- Name: outbox outbox_no_tree_events; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY outbox_no_tree_events ON core.outbox AS RESTRICTIVE FOR INSERT TO app_api, app_api_hq, app_worker WITH CHECK ((event_type !~ '^core\.tenant\.'::text));

--
-- Name: outbox outbox_select_relay; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY outbox_select_relay ON core.outbox FOR SELECT TO app_outbox_relay USING (true);

--
-- Name: person_pii; Type: ROW SECURITY; Schema: core; Owner: app_migrator
--

ALTER TABLE core.person_pii ENABLE ROW LEVEL SECURITY;

--
-- Name: person_pii person_pii_fn_identity_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY person_pii_fn_identity_select ON core.person_pii FOR SELECT TO fn_core_identity USING (true);

--
-- Name: person_pii person_pii_fn_insert; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY person_pii_fn_insert ON core.person_pii FOR INSERT TO fn_core_memberships WITH CHECK (true);

--
-- Name: person_pii person_pii_fn_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY person_pii_fn_select ON core.person_pii FOR SELECT TO fn_core_memberships USING (true);

--
-- Name: person_pii person_pii_hq_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY person_pii_hq_select ON core.person_pii FOR SELECT TO app_api_hq USING (( SELECT app.scope_all() AS scope_all));

--
-- Name: person_pii person_pii_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY person_pii_select ON core.person_pii FOR SELECT TO app_api USING (((person_id = ( SELECT app.person_id() AS person_id)) OR (person_id IN ( SELECT l.person_id
   FROM core.person_tenant_links l
  WHERE ((l.tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) AND (l.valid_from <= now()) AND ((l.valid_to IS NULL) OR (l.valid_to > now())))))));

--
-- Name: person_pii person_pii_worker_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY person_pii_worker_select ON core.person_pii FOR SELECT TO app_worker USING ((person_id IN ( SELECT l.person_id
   FROM core.person_tenant_links l
  WHERE ((l.tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) AND (l.valid_from <= now()) AND ((l.valid_to IS NULL) OR (l.valid_to > now()))))));

--
-- Name: person_tenant_links; Type: ROW SECURITY; Schema: core; Owner: app_migrator
--

ALTER TABLE core.person_tenant_links ENABLE ROW LEVEL SECURITY;

--
-- Name: person_tenant_links person_tenant_links_fn_insert; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY person_tenant_links_fn_insert ON core.person_tenant_links FOR INSERT TO fn_core_person_links WITH CHECK (true);

--
-- Name: person_tenant_links person_tenant_links_fn_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY person_tenant_links_fn_select ON core.person_tenant_links FOR SELECT TO fn_core_person_links, fn_core_identity USING (true);

--
-- Name: person_tenant_links person_tenant_links_fn_update; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY person_tenant_links_fn_update ON core.person_tenant_links FOR UPDATE TO fn_core_person_links USING (true) WITH CHECK (true);

--
-- Name: person_tenant_links person_tenant_links_hq_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY person_tenant_links_hq_select ON core.person_tenant_links FOR SELECT TO app_api_hq USING (( SELECT app.scope_all() AS scope_all));

--
-- Name: person_tenant_links person_tenant_links_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY person_tenant_links_select ON core.person_tenant_links FOR SELECT TO app_api USING (((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) OR (person_id = ( SELECT app.person_id() AS person_id))));

--
-- Name: person_tenant_links person_tenant_links_worker_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY person_tenant_links_worker_select ON core.person_tenant_links FOR SELECT TO app_worker USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: persons; Type: ROW SECURITY; Schema: core; Owner: app_migrator
--

ALTER TABLE core.persons ENABLE ROW LEVEL SECURITY;

--
-- Name: persons persons_fn_insert; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY persons_fn_insert ON core.persons FOR INSERT TO fn_core_memberships WITH CHECK (true);

--
-- Name: persons persons_hq_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY persons_hq_select ON core.persons FOR SELECT TO app_api_hq USING (( SELECT app.scope_all() AS scope_all));

--
-- Name: persons persons_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY persons_select ON core.persons FOR SELECT TO app_api USING (((id = ( SELECT app.person_id() AS person_id)) OR (id IN ( SELECT l.person_id
   FROM core.person_tenant_links l
  WHERE ((l.tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) AND (l.valid_from <= now()) AND ((l.valid_to IS NULL) OR (l.valid_to > now())))))));

--
-- Name: role_grants; Type: ROW SECURITY; Schema: core; Owner: app_migrator
--

ALTER TABLE core.role_grants ENABLE ROW LEVEL SECURITY;

--
-- Name: status_history; Type: ROW SECURITY; Schema: core; Owner: app_migrator
--

ALTER TABLE core.status_history ENABLE ROW LEVEL SECURITY;

--
-- Name: status_history status_history_fn_tenancy_insert; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY status_history_fn_tenancy_insert ON core.status_history FOR INSERT TO fn_core_tenancy WITH CHECK (((entity_type = 'core.tenant'::text) AND (entity_id = tenant_id)));

--
-- Name: status_history status_history_hq_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY status_history_hq_select ON core.status_history FOR SELECT TO app_api_hq USING (( SELECT app.scope_all() AS scope_all));

--
-- Name: status_history status_history_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY status_history_select ON core.status_history FOR SELECT TO app_api, app_worker USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: invitations t_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY t_select ON core.invitations FOR SELECT TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: memberships t_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY t_select ON core.memberships FOR SELECT TO app_api USING (((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) OR (person_id = ( SELECT app.person_id() AS person_id))));

--
-- Name: role_grants t_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY t_select ON core.role_grants FOR SELECT TO app_api USING (((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) OR ((tenant_id, membership_id) IN ( SELECT m.tenant_id,
    m.id
   FROM core.memberships m
  WHERE (m.person_id = ( SELECT app.person_id() AS person_id))))));

--
-- Name: tenant_status_changes t_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY t_select ON core.tenant_status_changes FOR SELECT TO app_api USING (((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) AND (app.hq_tenant_id() = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[]))));

--
-- Name: memberships t_update; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY t_update ON core.memberships FOR UPDATE TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[]))) WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: tenant_status_changes; Type: ROW SECURITY; Schema: core; Owner: app_migrator
--

ALTER TABLE core.tenant_status_changes ENABLE ROW LEVEL SECURITY;

--
-- Name: tenants; Type: ROW SECURITY; Schema: core; Owner: app_migrator
--

ALTER TABLE core.tenants ENABLE ROW LEVEL SECURITY;

--
-- Name: tenants tenants_fn_grants_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY tenants_fn_grants_select ON core.tenants FOR SELECT TO fn_core_grants USING (true);

--
-- Name: tenants tenants_fn_insert; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY tenants_fn_insert ON core.tenants FOR INSERT TO fn_core_tenancy WITH CHECK (true);

--
-- Name: tenants tenants_fn_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY tenants_fn_select ON core.tenants FOR SELECT TO fn_core_tenancy USING (true);

--
-- Name: tenants tenants_fn_update; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY tenants_fn_update ON core.tenants FOR UPDATE TO fn_core_tenancy USING (true) WITH CHECK (true);

--
-- Name: tenants tenants_hq_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY tenants_hq_select ON core.tenants FOR SELECT TO app_api_hq USING (( SELECT app.scope_all() AS scope_all));

--
-- Name: tenants tenants_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY tenants_select ON core.tenants FOR SELECT TO app_api USING ((id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: authz_sync_runs worker_insert; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY worker_insert ON core.authz_sync_runs FOR INSERT TO app_worker WITH CHECK (true);

--
-- Name: authz_sync_runs worker_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY worker_select ON core.authz_sync_runs FOR SELECT TO app_worker USING (true);

--
-- Name: memberships worker_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY worker_select ON core.memberships FOR SELECT TO app_worker USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: role_grants worker_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY worker_select ON core.role_grants FOR SELECT TO app_worker USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: account_balance_snapshots; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.account_balance_snapshots ENABLE ROW LEVEL SECURITY;

--
-- Name: account_balance_snapshots account_balance_snapshots_owner_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY account_balance_snapshots_owner_insert ON finance.account_balance_snapshots FOR INSERT TO fn_finance_ledger WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: account_balance_snapshots account_balance_snapshots_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY account_balance_snapshots_select ON finance.account_balance_snapshots FOR SELECT TO app_api, app_worker USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: account_balances; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.account_balances ENABLE ROW LEVEL SECURITY;

--
-- Name: account_balances account_balances_owner_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY account_balances_owner_insert ON finance.account_balances FOR INSERT TO fn_finance_ledger WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: account_balances account_balances_owner_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY account_balances_owner_select ON finance.account_balances FOR SELECT TO fn_finance_ledger USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: account_balances account_balances_owner_update; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY account_balances_owner_update ON finance.account_balances FOR UPDATE TO fn_finance_ledger USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[]))) WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: account_balances account_balances_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY account_balances_select ON finance.account_balances FOR SELECT TO app_api, app_worker USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: accounting_periods; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.accounting_periods ENABLE ROW LEVEL SECURITY;

--
-- Name: accounting_periods accounting_periods_owner_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY accounting_periods_owner_insert ON finance.accounting_periods FOR INSERT TO fn_finance_ledger WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: accounting_periods accounting_periods_owner_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY accounting_periods_owner_select ON finance.accounting_periods FOR SELECT TO fn_finance_ledger USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: accounting_periods accounting_periods_owner_update; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY accounting_periods_owner_update ON finance.accounting_periods FOR UPDATE TO fn_finance_ledger USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[]))) WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: accounting_periods accounting_periods_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY accounting_periods_select ON finance.accounting_periods FOR SELECT TO app_api, app_worker USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: book_keys; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.book_keys ENABLE ROW LEVEL SECURITY;

--
-- Name: book_keys book_keys_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY book_keys_insert ON finance.book_keys FOR INSERT TO app_api WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: book_keys book_keys_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY book_keys_select ON finance.book_keys FOR SELECT TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: credit_note_line_taxes; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.credit_note_line_taxes ENABLE ROW LEVEL SECURITY;

--
-- Name: credit_note_line_taxes credit_note_line_taxes_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY credit_note_line_taxes_insert ON finance.credit_note_line_taxes FOR INSERT TO app_api WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: credit_note_line_taxes credit_note_line_taxes_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY credit_note_line_taxes_select ON finance.credit_note_line_taxes FOR SELECT TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: credit_note_lines; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.credit_note_lines ENABLE ROW LEVEL SECURITY;

--
-- Name: credit_note_lines credit_note_lines_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY credit_note_lines_insert ON finance.credit_note_lines FOR INSERT TO app_api WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: credit_note_lines credit_note_lines_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY credit_note_lines_select ON finance.credit_note_lines FOR SELECT TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: credit_notes; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.credit_notes ENABLE ROW LEVEL SECURITY;

--
-- Name: credit_notes credit_notes_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY credit_notes_insert ON finance.credit_notes FOR INSERT TO app_api WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: credit_notes credit_notes_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY credit_notes_select ON finance.credit_notes FOR SELECT TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: credit_notes credit_notes_update; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY credit_notes_update ON finance.credit_notes FOR UPDATE TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[]))) WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: document_series; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.document_series ENABLE ROW LEVEL SECURITY;

--
-- Name: document_series document_series_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY document_series_insert ON finance.document_series FOR INSERT TO app_api, app_worker WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: document_series document_series_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY document_series_select ON finance.document_series FOR SELECT TO app_api, app_worker USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: document_series document_series_update; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY document_series_update ON finance.document_series FOR UPDATE TO app_api, app_worker USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[]))) WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: fee_items; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.fee_items ENABLE ROW LEVEL SECURITY;

--
-- Name: fee_items fee_items_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY fee_items_insert ON finance.fee_items FOR INSERT TO app_api WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: fee_items fee_items_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY fee_items_select ON finance.fee_items FOR SELECT TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: fee_schedule_versions; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.fee_schedule_versions ENABLE ROW LEVEL SECURITY;

--
-- Name: fee_schedule_versions fee_schedule_versions_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY fee_schedule_versions_insert ON finance.fee_schedule_versions FOR INSERT TO app_api WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: fee_schedule_versions fee_schedule_versions_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY fee_schedule_versions_select ON finance.fee_schedule_versions FOR SELECT TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: fee_schedule_versions fee_schedule_versions_update; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY fee_schedule_versions_update ON finance.fee_schedule_versions FOR UPDATE TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[]))) WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: fee_schedules; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.fee_schedules ENABLE ROW LEVEL SECURITY;

--
-- Name: fee_schedules fee_schedules_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY fee_schedules_insert ON finance.fee_schedules FOR INSERT TO app_api WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: fee_schedules fee_schedules_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY fee_schedules_select ON finance.fee_schedules FOR SELECT TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: idempotency_keys; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.idempotency_keys ENABLE ROW LEVEL SECURITY;

--
-- Name: idempotency_keys idempotency_keys_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY idempotency_keys_insert ON finance.idempotency_keys FOR INSERT TO app_api WITH CHECK (((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) AND (principal_id = ( SELECT app.person_id() AS person_id))));

--
-- Name: idempotency_keys idempotency_keys_purge_delete; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY idempotency_keys_purge_delete ON finance.idempotency_keys FOR DELETE TO fn_finance_retention USING ((expires_at < now()));

--
-- Name: idempotency_keys idempotency_keys_purge_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY idempotency_keys_purge_select ON finance.idempotency_keys FOR SELECT TO fn_finance_retention USING ((expires_at < now()));

--
-- Name: idempotency_keys idempotency_keys_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY idempotency_keys_select ON finance.idempotency_keys FOR SELECT TO app_api USING (((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) AND (principal_id = ( SELECT app.person_id() AS person_id))));

--
-- Name: installment_plan_lines; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.installment_plan_lines ENABLE ROW LEVEL SECURITY;

--
-- Name: installment_plan_lines installment_plan_lines_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY installment_plan_lines_insert ON finance.installment_plan_lines FOR INSERT TO app_api WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: installment_plan_lines installment_plan_lines_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY installment_plan_lines_select ON finance.installment_plan_lines FOR SELECT TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: installment_plans; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.installment_plans ENABLE ROW LEVEL SECURITY;

--
-- Name: installment_plans installment_plans_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY installment_plans_insert ON finance.installment_plans FOR INSERT TO app_api WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: installment_plans installment_plans_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY installment_plans_select ON finance.installment_plans FOR SELECT TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: invoice_bill_to; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.invoice_bill_to ENABLE ROW LEVEL SECURITY;

--
-- Name: invoice_bill_to invoice_bill_to_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY invoice_bill_to_insert ON finance.invoice_bill_to FOR INSERT TO app_api WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: invoice_installments; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.invoice_installments ENABLE ROW LEVEL SECURITY;

--
-- Name: invoice_installments invoice_installments_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY invoice_installments_insert ON finance.invoice_installments FOR INSERT TO app_api WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: invoice_installments invoice_installments_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY invoice_installments_select ON finance.invoice_installments FOR SELECT TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: invoice_line_taxes; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.invoice_line_taxes ENABLE ROW LEVEL SECURITY;

--
-- Name: invoice_line_taxes invoice_line_taxes_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY invoice_line_taxes_insert ON finance.invoice_line_taxes FOR INSERT TO app_api WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: invoice_line_taxes invoice_line_taxes_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY invoice_line_taxes_select ON finance.invoice_line_taxes FOR SELECT TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: invoice_lines; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.invoice_lines ENABLE ROW LEVEL SECURITY;

--
-- Name: invoice_lines invoice_lines_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY invoice_lines_insert ON finance.invoice_lines FOR INSERT TO app_api WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: invoice_lines invoice_lines_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY invoice_lines_select ON finance.invoice_lines FOR SELECT TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: invoices; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.invoices ENABLE ROW LEVEL SECURITY;

--
-- Name: invoices invoices_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY invoices_insert ON finance.invoices FOR INSERT TO app_api WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: invoices invoices_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY invoices_select ON finance.invoices FOR SELECT TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: invoices invoices_update; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY invoices_update ON finance.invoices FOR UPDATE TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[]))) WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: journal_entries; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.journal_entries ENABLE ROW LEVEL SECURITY;

--
-- Name: journal_entries journal_entries_owner_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY journal_entries_owner_insert ON finance.journal_entries FOR INSERT TO fn_finance_ledger WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: journal_entries journal_entries_owner_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY journal_entries_owner_select ON finance.journal_entries FOR SELECT TO fn_finance_ledger USING (true);

--
-- Name: journal_entries journal_entries_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY journal_entries_select ON finance.journal_entries FOR SELECT TO app_api, app_worker USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: journal_lines; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.journal_lines ENABLE ROW LEVEL SECURITY;

--
-- Name: journal_lines journal_lines_owner_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY journal_lines_owner_insert ON finance.journal_lines FOR INSERT TO fn_finance_ledger WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: journal_lines journal_lines_owner_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY journal_lines_owner_select ON finance.journal_lines FOR SELECT TO fn_finance_ledger USING (true);

--
-- Name: journal_lines journal_lines_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY journal_lines_select ON finance.journal_lines FOR SELECT TO app_api, app_worker USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: ledger_accounts; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.ledger_accounts ENABLE ROW LEVEL SECURITY;

--
-- Name: ledger_accounts ledger_accounts_owner_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY ledger_accounts_owner_insert ON finance.ledger_accounts FOR INSERT TO fn_finance_ledger WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: ledger_accounts ledger_accounts_owner_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY ledger_accounts_owner_select ON finance.ledger_accounts FOR SELECT TO fn_finance_ledger USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: ledger_accounts ledger_accounts_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY ledger_accounts_select ON finance.ledger_accounts FOR SELECT TO app_api, app_worker USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: status_history; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.status_history ENABLE ROW LEVEL SECURITY;

--
-- Name: status_history status_history_owner_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY status_history_owner_insert ON finance.status_history FOR INSERT TO fn_finance_ledger WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: status_history status_history_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY status_history_select ON finance.status_history FOR SELECT TO app_api, app_worker USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: student_awards; Type: ROW SECURITY; Schema: finance; Owner: app_migrator
--

ALTER TABLE finance.student_awards ENABLE ROW LEVEL SECURITY;

--
-- Name: student_awards student_awards_insert; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY student_awards_insert ON finance.student_awards FOR INSERT TO app_api WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: student_awards student_awards_select; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY student_awards_select ON finance.student_awards FOR SELECT TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: student_awards student_awards_update; Type: POLICY; Schema: finance; Owner: app_migrator
--

CREATE POLICY student_awards_update ON finance.student_awards FOR UPDATE TO app_api USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[]))) WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: deliveries; Type: ROW SECURITY; Schema: notifications; Owner: app_migrator
--

ALTER TABLE notifications.deliveries ENABLE ROW LEVEL SECURITY;

--
-- Name: deliveries deliveries_worker_insert; Type: POLICY; Schema: notifications; Owner: app_migrator
--

CREATE POLICY deliveries_worker_insert ON notifications.deliveries FOR INSERT TO app_worker WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: deliveries deliveries_worker_select; Type: POLICY; Schema: notifications; Owner: app_migrator
--

CREATE POLICY deliveries_worker_select ON notifications.deliveries FOR SELECT TO app_worker USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: deliveries deliveries_worker_update; Type: POLICY; Schema: notifications; Owner: app_migrator
--

CREATE POLICY deliveries_worker_update ON notifications.deliveries FOR UPDATE TO app_worker USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[]))) WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: delivery_keys; Type: ROW SECURITY; Schema: notifications; Owner: app_migrator
--

ALTER TABLE notifications.delivery_keys ENABLE ROW LEVEL SECURITY;

--
-- Name: delivery_keys delivery_keys_purge_delete; Type: POLICY; Schema: notifications; Owner: app_migrator
--

CREATE POLICY delivery_keys_purge_delete ON notifications.delivery_keys FOR DELETE TO fn_notifications_retention USING ((created_at < (now() - '30 days'::interval)));

--
-- Name: delivery_keys delivery_keys_purge_select; Type: POLICY; Schema: notifications; Owner: app_migrator
--

CREATE POLICY delivery_keys_purge_select ON notifications.delivery_keys FOR SELECT TO fn_notifications_retention USING ((created_at < (now() - '30 days'::interval)));

--
-- Name: delivery_keys delivery_keys_worker_insert; Type: POLICY; Schema: notifications; Owner: app_migrator
--

CREATE POLICY delivery_keys_worker_insert ON notifications.delivery_keys FOR INSERT TO app_worker WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: delivery_keys delivery_keys_worker_select; Type: POLICY; Schema: notifications; Owner: app_migrator
--

CREATE POLICY delivery_keys_worker_select ON notifications.delivery_keys FOR SELECT TO app_worker USING ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: preferences; Type: ROW SECURITY; Schema: notifications; Owner: app_migrator
--

ALTER TABLE notifications.preferences ENABLE ROW LEVEL SECURITY;

--
-- Name: preferences preferences_self_insert; Type: POLICY; Schema: notifications; Owner: app_migrator
--

CREATE POLICY preferences_self_insert ON notifications.preferences FOR INSERT TO app_api WITH CHECK ((person_id = ( SELECT app.person_id() AS person_id)));

--
-- Name: preferences preferences_self_select; Type: POLICY; Schema: notifications; Owner: app_migrator
--

CREATE POLICY preferences_self_select ON notifications.preferences FOR SELECT TO app_api USING ((person_id = ( SELECT app.person_id() AS person_id)));

--
-- Name: preferences preferences_self_update; Type: POLICY; Schema: notifications; Owner: app_migrator
--

CREATE POLICY preferences_self_update ON notifications.preferences FOR UPDATE TO app_api USING ((person_id = ( SELECT app.person_id() AS person_id))) WITH CHECK ((person_id = ( SELECT app.person_id() AS person_id)));

--
-- Name: preferences preferences_worker_select; Type: POLICY; Schema: notifications; Owner: app_migrator
--

CREATE POLICY preferences_worker_select ON notifications.preferences FOR SELECT TO app_worker USING ((person_id IN ( SELECT l.person_id
   FROM core.person_tenant_links l
  WHERE ((l.tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])) AND (l.valid_from <= now()) AND ((l.valid_to IS NULL) OR (l.valid_to > now()))))));

--
-- Name: SCHEMA app; Type: ACL; Schema: -; Owner: app_migrator
--

GRANT USAGE ON SCHEMA app TO app_api;
GRANT USAGE ON SCHEMA app TO app_api_hq;
GRANT USAGE ON SCHEMA app TO app_worker;
GRANT USAGE ON SCHEMA app TO app_ai_gateway;
GRANT USAGE ON SCHEMA app TO app_ai_tutor;
GRANT USAGE ON SCHEMA app TO app_ai_grader;
GRANT USAGE ON SCHEMA app TO app_scoring;
GRANT USAGE ON SCHEMA app TO app_ai_ingest;
GRANT USAGE ON SCHEMA app TO app_outbox_relay;
GRANT USAGE ON SCHEMA app TO app_audit_sealer;
GRANT USAGE ON SCHEMA app TO app_audit_reader;
GRANT USAGE ON SCHEMA app TO app_reporting;
GRANT USAGE ON SCHEMA app TO app_consistency;
GRANT USAGE ON SCHEMA app TO app_refdata_sync;
GRANT USAGE ON SCHEMA app TO fn_core_tenancy;
GRANT USAGE ON SCHEMA app TO fn_core_memberships;
GRANT USAGE ON SCHEMA app TO fn_core_person_links;
GRANT USAGE ON SCHEMA app TO fn_core_grants;
GRANT USAGE ON SCHEMA app TO fn_core_identity;
GRANT USAGE ON SCHEMA app TO fn_core_refdata;
GRANT USAGE ON SCHEMA app TO fn_finance_ledger;

--
-- Name: SCHEMA audit; Type: ACL; Schema: -; Owner: app_migrator
--

GRANT USAGE ON SCHEMA audit TO app_api;
GRANT USAGE ON SCHEMA audit TO app_api_hq;
GRANT USAGE ON SCHEMA audit TO app_worker;
GRANT USAGE ON SCHEMA audit TO app_audit_sealer;
GRANT USAGE ON SCHEMA audit TO app_audit_reader;
GRANT USAGE ON SCHEMA audit TO fn_core_tenancy;
GRANT USAGE ON SCHEMA audit TO fn_core_memberships;
GRANT USAGE ON SCHEMA audit TO fn_core_person_links;
GRANT USAGE ON SCHEMA audit TO fn_core_grants;
GRANT USAGE ON SCHEMA audit TO fn_core_identity;
GRANT USAGE ON SCHEMA audit TO fn_core_refdata;
GRANT USAGE ON SCHEMA audit TO fn_finance_ledger;

--
-- Name: SCHEMA compliance; Type: ACL; Schema: -; Owner: app_migrator
--

GRANT USAGE ON SCHEMA compliance TO app_api;
GRANT USAGE ON SCHEMA compliance TO app_api_hq;
GRANT USAGE ON SCHEMA compliance TO app_worker;
GRANT USAGE ON SCHEMA compliance TO app_refdata_sync;
GRANT USAGE ON SCHEMA compliance TO fn_core_refdata;

--
-- Name: SCHEMA core; Type: ACL; Schema: -; Owner: app_migrator
--

GRANT USAGE ON SCHEMA core TO app_api;
GRANT USAGE ON SCHEMA core TO app_api_hq;
GRANT USAGE ON SCHEMA core TO fn_core_tenancy;
GRANT USAGE ON SCHEMA core TO app_worker;
GRANT USAGE ON SCHEMA core TO app_outbox_relay;
GRANT USAGE ON SCHEMA core TO fn_core_idempotency;
GRANT USAGE ON SCHEMA core TO fn_core_memberships;
GRANT USAGE ON SCHEMA core TO fn_core_person_links;
GRANT USAGE ON SCHEMA core TO fn_core_grants;
GRANT USAGE ON SCHEMA core TO fn_core_identity;
GRANT USAGE ON SCHEMA core TO app_refdata_sync;
GRANT USAGE ON SCHEMA core TO fn_core_refdata;

--
-- Name: SCHEMA curriculum; Type: ACL; Schema: -; Owner: app_migrator
--

GRANT USAGE ON SCHEMA curriculum TO app_api;
GRANT USAGE ON SCHEMA curriculum TO app_api_hq;
GRANT USAGE ON SCHEMA curriculum TO app_worker;
GRANT USAGE ON SCHEMA curriculum TO app_refdata_sync;
GRANT USAGE ON SCHEMA curriculum TO fn_core_refdata;

--
-- Name: SCHEMA finance; Type: ACL; Schema: -; Owner: app_migrator
--

GRANT USAGE ON SCHEMA finance TO app_api;
GRANT USAGE ON SCHEMA finance TO app_api_hq;
GRANT USAGE ON SCHEMA finance TO app_worker;
GRANT USAGE ON SCHEMA finance TO app_refdata_sync;
GRANT USAGE ON SCHEMA finance TO fn_finance_ledger;
GRANT USAGE ON SCHEMA finance TO fn_finance_retention;

--
-- Name: SCHEMA franchise; Type: ACL; Schema: -; Owner: app_migrator
--

GRANT USAGE ON SCHEMA franchise TO app_api;
GRANT USAGE ON SCHEMA franchise TO app_api_hq;
GRANT USAGE ON SCHEMA franchise TO app_worker;
GRANT USAGE ON SCHEMA franchise TO app_refdata_sync;
GRANT USAGE ON SCHEMA franchise TO fn_core_refdata;

--
-- Name: SCHEMA notifications; Type: ACL; Schema: -; Owner: app_migrator
--

GRANT USAGE ON SCHEMA notifications TO app_api;
GRANT USAGE ON SCHEMA notifications TO app_worker;
GRANT USAGE ON SCHEMA notifications TO fn_notifications_retention;

--
-- Name: SCHEMA privacy; Type: ACL; Schema: -; Owner: app_migrator
--

GRANT USAGE ON SCHEMA privacy TO app_api;
GRANT USAGE ON SCHEMA privacy TO app_api_hq;
GRANT USAGE ON SCHEMA privacy TO app_worker;
GRANT USAGE ON SCHEMA privacy TO app_refdata_sync;
GRANT USAGE ON SCHEMA privacy TO fn_core_refdata;

--
-- Name: SCHEMA ref; Type: ACL; Schema: -; Owner: app_migrator
--

GRANT USAGE ON SCHEMA ref TO app_api;
GRANT USAGE ON SCHEMA ref TO app_api_hq;
GRANT USAGE ON SCHEMA ref TO app_worker;
GRANT USAGE ON SCHEMA ref TO app_refdata_sync;
GRANT USAGE ON SCHEMA ref TO fn_core_tenancy;
GRANT USAGE ON SCHEMA ref TO fn_finance_ledger;

--
-- Name: FUNCTION hq_tenant_id(); Type: ACL; Schema: app; Owner: app_migrator
--

REVOKE ALL ON FUNCTION app.hq_tenant_id() FROM PUBLIC;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO app_api;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO app_api_hq;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO app_worker;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO app_ai_gateway;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO app_ai_tutor;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO app_ai_grader;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO app_scoring;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO app_ai_ingest;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO app_outbox_relay;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO app_audit_sealer;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO app_audit_reader;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO app_reporting;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO app_consistency;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO app_refdata_sync;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO fn_core_tenancy;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO fn_core_memberships;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO fn_core_person_links;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO fn_core_grants;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO fn_core_identity;
GRANT ALL ON FUNCTION app.hq_tenant_id() TO fn_core_refdata;

--
-- Name: FUNCTION outbox_insert_guard(); Type: ACL; Schema: app; Owner: app_migrator
--

REVOKE ALL ON FUNCTION app.outbox_insert_guard() FROM PUBLIC;

--
-- Name: FUNCTION person_id(); Type: ACL; Schema: app; Owner: app_migrator
--

REVOKE ALL ON FUNCTION app.person_id() FROM PUBLIC;
GRANT ALL ON FUNCTION app.person_id() TO app_api;
GRANT ALL ON FUNCTION app.person_id() TO app_api_hq;
GRANT ALL ON FUNCTION app.person_id() TO app_worker;
GRANT ALL ON FUNCTION app.person_id() TO app_ai_gateway;
GRANT ALL ON FUNCTION app.person_id() TO app_ai_tutor;
GRANT ALL ON FUNCTION app.person_id() TO app_ai_grader;
GRANT ALL ON FUNCTION app.person_id() TO app_scoring;
GRANT ALL ON FUNCTION app.person_id() TO app_ai_ingest;
GRANT ALL ON FUNCTION app.person_id() TO app_outbox_relay;
GRANT ALL ON FUNCTION app.person_id() TO app_audit_sealer;
GRANT ALL ON FUNCTION app.person_id() TO app_audit_reader;
GRANT ALL ON FUNCTION app.person_id() TO app_reporting;
GRANT ALL ON FUNCTION app.person_id() TO app_consistency;
GRANT ALL ON FUNCTION app.person_id() TO app_refdata_sync;
GRANT ALL ON FUNCTION app.person_id() TO fn_core_tenancy;
GRANT ALL ON FUNCTION app.person_id() TO fn_core_memberships;
GRANT ALL ON FUNCTION app.person_id() TO fn_core_person_links;
GRANT ALL ON FUNCTION app.person_id() TO fn_core_grants;
GRANT ALL ON FUNCTION app.person_id() TO fn_core_identity;
GRANT ALL ON FUNCTION app.person_id() TO fn_finance_ledger;

--
-- Name: FUNCTION refuse_append_only_change(); Type: ACL; Schema: app; Owner: app_migrator
--

REVOKE ALL ON FUNCTION app.refuse_append_only_change() FROM PUBLIC;

--
-- Name: FUNCTION refuse_refdata_change(); Type: ACL; Schema: app; Owner: app_migrator
--

REVOKE ALL ON FUNCTION app.refuse_refdata_change() FROM PUBLIC;

--
-- Name: FUNCTION refuse_tenant_key_change(); Type: ACL; Schema: app; Owner: app_migrator
--

REVOKE ALL ON FUNCTION app.refuse_tenant_key_change() FROM PUBLIC;

--
-- Name: FUNCTION scope_all(); Type: ACL; Schema: app; Owner: app_migrator
--

REVOKE ALL ON FUNCTION app.scope_all() FROM PUBLIC;
GRANT ALL ON FUNCTION app.scope_all() TO app_api;
GRANT ALL ON FUNCTION app.scope_all() TO app_api_hq;
GRANT ALL ON FUNCTION app.scope_all() TO app_worker;
GRANT ALL ON FUNCTION app.scope_all() TO app_ai_gateway;
GRANT ALL ON FUNCTION app.scope_all() TO app_ai_tutor;
GRANT ALL ON FUNCTION app.scope_all() TO app_ai_grader;
GRANT ALL ON FUNCTION app.scope_all() TO app_scoring;
GRANT ALL ON FUNCTION app.scope_all() TO app_ai_ingest;
GRANT ALL ON FUNCTION app.scope_all() TO app_outbox_relay;
GRANT ALL ON FUNCTION app.scope_all() TO app_audit_sealer;
GRANT ALL ON FUNCTION app.scope_all() TO app_audit_reader;
GRANT ALL ON FUNCTION app.scope_all() TO app_reporting;
GRANT ALL ON FUNCTION app.scope_all() TO app_consistency;
GRANT ALL ON FUNCTION app.scope_all() TO app_refdata_sync;
GRANT ALL ON FUNCTION app.scope_all() TO fn_core_tenancy;
GRANT ALL ON FUNCTION app.scope_all() TO fn_core_memberships;
GRANT ALL ON FUNCTION app.scope_all() TO fn_core_person_links;
GRANT ALL ON FUNCTION app.scope_all() TO fn_core_grants;
GRANT ALL ON FUNCTION app.scope_all() TO fn_core_identity;

--
-- Name: FUNCTION service_principal_id(); Type: ACL; Schema: app; Owner: app_migrator
--

REVOKE ALL ON FUNCTION app.service_principal_id() FROM PUBLIC;
GRANT ALL ON FUNCTION app.service_principal_id() TO app_api;
GRANT ALL ON FUNCTION app.service_principal_id() TO app_api_hq;
GRANT ALL ON FUNCTION app.service_principal_id() TO app_worker;
GRANT ALL ON FUNCTION app.service_principal_id() TO app_ai_gateway;
GRANT ALL ON FUNCTION app.service_principal_id() TO app_ai_tutor;
GRANT ALL ON FUNCTION app.service_principal_id() TO app_ai_grader;
GRANT ALL ON FUNCTION app.service_principal_id() TO app_scoring;
GRANT ALL ON FUNCTION app.service_principal_id() TO app_ai_ingest;
GRANT ALL ON FUNCTION app.service_principal_id() TO app_outbox_relay;
GRANT ALL ON FUNCTION app.service_principal_id() TO app_audit_sealer;
GRANT ALL ON FUNCTION app.service_principal_id() TO app_audit_reader;
GRANT ALL ON FUNCTION app.service_principal_id() TO app_reporting;
GRANT ALL ON FUNCTION app.service_principal_id() TO app_consistency;
GRANT ALL ON FUNCTION app.service_principal_id() TO app_refdata_sync;
GRANT ALL ON FUNCTION app.service_principal_id() TO fn_finance_ledger;

--
-- Name: FUNCTION tenant_ids(); Type: ACL; Schema: app; Owner: app_migrator
--

REVOKE ALL ON FUNCTION app.tenant_ids() FROM PUBLIC;
GRANT ALL ON FUNCTION app.tenant_ids() TO app_api;
GRANT ALL ON FUNCTION app.tenant_ids() TO app_api_hq;
GRANT ALL ON FUNCTION app.tenant_ids() TO app_worker;
GRANT ALL ON FUNCTION app.tenant_ids() TO app_ai_gateway;
GRANT ALL ON FUNCTION app.tenant_ids() TO app_ai_tutor;
GRANT ALL ON FUNCTION app.tenant_ids() TO app_ai_grader;
GRANT ALL ON FUNCTION app.tenant_ids() TO app_scoring;
GRANT ALL ON FUNCTION app.tenant_ids() TO app_ai_ingest;
GRANT ALL ON FUNCTION app.tenant_ids() TO app_outbox_relay;
GRANT ALL ON FUNCTION app.tenant_ids() TO app_audit_sealer;
GRANT ALL ON FUNCTION app.tenant_ids() TO app_audit_reader;
GRANT ALL ON FUNCTION app.tenant_ids() TO app_reporting;
GRANT ALL ON FUNCTION app.tenant_ids() TO app_consistency;
GRANT ALL ON FUNCTION app.tenant_ids() TO app_refdata_sync;
GRANT ALL ON FUNCTION app.tenant_ids() TO fn_core_tenancy;
GRANT ALL ON FUNCTION app.tenant_ids() TO fn_core_memberships;
GRANT ALL ON FUNCTION app.tenant_ids() TO fn_core_person_links;
GRANT ALL ON FUNCTION app.tenant_ids() TO fn_core_grants;
GRANT ALL ON FUNCTION app.tenant_ids() TO fn_core_identity;
GRANT ALL ON FUNCTION app.tenant_ids() TO fn_finance_ledger;

--
-- Name: FUNCTION uuidv7(); Type: ACL; Schema: app; Owner: app_migrator
--

REVOKE ALL ON FUNCTION app.uuidv7() FROM PUBLIC;
GRANT ALL ON FUNCTION app.uuidv7() TO app_api;
GRANT ALL ON FUNCTION app.uuidv7() TO app_api_hq;
GRANT ALL ON FUNCTION app.uuidv7() TO app_worker;
GRANT ALL ON FUNCTION app.uuidv7() TO app_ai_gateway;
GRANT ALL ON FUNCTION app.uuidv7() TO app_ai_tutor;
GRANT ALL ON FUNCTION app.uuidv7() TO app_ai_grader;
GRANT ALL ON FUNCTION app.uuidv7() TO app_scoring;
GRANT ALL ON FUNCTION app.uuidv7() TO app_ai_ingest;
GRANT ALL ON FUNCTION app.uuidv7() TO app_outbox_relay;
GRANT ALL ON FUNCTION app.uuidv7() TO app_audit_sealer;
GRANT ALL ON FUNCTION app.uuidv7() TO app_audit_reader;
GRANT ALL ON FUNCTION app.uuidv7() TO app_reporting;
GRANT ALL ON FUNCTION app.uuidv7() TO app_consistency;
GRANT ALL ON FUNCTION app.uuidv7() TO app_refdata_sync;
GRANT ALL ON FUNCTION app.uuidv7() TO fn_core_tenancy;
GRANT ALL ON FUNCTION app.uuidv7() TO fn_core_memberships;
GRANT ALL ON FUNCTION app.uuidv7() TO fn_core_person_links;
GRANT ALL ON FUNCTION app.uuidv7() TO fn_core_grants;
GRANT ALL ON FUNCTION app.uuidv7() TO fn_core_identity;
GRANT ALL ON FUNCTION app.uuidv7() TO fn_core_refdata;
GRANT ALL ON FUNCTION app.uuidv7() TO fn_finance_ledger;

--
-- Name: FUNCTION add_truncate_guards(); Type: ACL; Schema: audit; Owner: app_migrator
--

REVOKE ALL ON FUNCTION audit.add_truncate_guards() FROM PUBLIC;

--
-- Name: FUNCTION events_insert_guard(); Type: ACL; Schema: audit; Owner: app_migrator
--

REVOKE ALL ON FUNCTION audit.events_insert_guard() FROM PUBLIC;

--
-- Name: FUNCTION maintain_partitions(); Type: ACL; Schema: audit; Owner: app_migrator
--

REVOKE ALL ON FUNCTION audit.maintain_partitions() FROM PUBLIC;

--
-- Name: FUNCTION refuse_change(); Type: ACL; Schema: audit; Owner: app_migrator
--

REVOKE ALL ON FUNCTION audit.refuse_change() FROM PUBLIC;

--
-- Name: TABLE refdata_new_parents; Type: ACL; Schema: compliance; Owner: app_migrator
--

GRANT SELECT,INSERT,DELETE ON TABLE compliance.refdata_new_parents TO fn_core_refdata;

--
-- Name: FUNCTION refdata_parent_is_new(p_table text, p_id uuid); Type: ACL; Schema: compliance; Owner: fn_core_refdata
--

REVOKE ALL ON FUNCTION compliance.refdata_parent_is_new(p_table text, p_id uuid) FROM PUBLIC;

--
-- Name: FUNCTION refdata_register_parent(); Type: ACL; Schema: compliance; Owner: fn_core_refdata
--

REVOKE ALL ON FUNCTION compliance.refdata_register_parent() FROM PUBLIC;

--
-- Name: FUNCTION refuse_late_child_row(); Type: ACL; Schema: compliance; Owner: fn_core_refdata
--

REVOKE ALL ON FUNCTION compliance.refuse_late_child_row() FROM PUBLIC;

--
-- Name: FUNCTION accept_invitation(p_token text); Type: ACL; Schema: core; Owner: fn_core_memberships
--

REVOKE ALL ON FUNCTION core.accept_invitation(p_token text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.accept_invitation(p_token text) TO app_api;

--
-- Name: FUNCTION account_session_target(p_account_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.account_session_target(p_account_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.account_session_target(p_account_id uuid) TO app_worker;

--
-- Name: FUNCTION add_outbox_truncate_guards(); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.add_outbox_truncate_guards() FROM PUBLIC;

--
-- Name: FUNCTION apply_person_link(p_tenant_id uuid, p_person_id uuid, p_reason text, p_source_ref_id uuid, p_source_event_id uuid, p_valid_from timestamp with time zone, p_valid_to timestamp with time zone); Type: ACL; Schema: core; Owner: fn_core_person_links
--

REVOKE ALL ON FUNCTION core.apply_person_link(p_tenant_id uuid, p_person_id uuid, p_reason text, p_source_ref_id uuid, p_source_event_id uuid, p_valid_from timestamp with time zone, p_valid_to timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION core.apply_person_link(p_tenant_id uuid, p_person_id uuid, p_reason text, p_source_ref_id uuid, p_source_event_id uuid, p_valid_from timestamp with time zone, p_valid_to timestamp with time zone) TO fn_core_memberships;
GRANT ALL ON FUNCTION core.apply_person_link(p_tenant_id uuid, p_person_id uuid, p_reason text, p_source_ref_id uuid, p_source_event_id uuid, p_valid_from timestamp with time zone, p_valid_to timestamp with time zone) TO app_worker;

--
-- Name: FUNCTION apply_tenant_status_change(p_tenant_id uuid, p_change_id uuid); Type: ACL; Schema: core; Owner: fn_core_tenancy
--

REVOKE ALL ON FUNCTION core.apply_tenant_status_change(p_tenant_id uuid, p_change_id uuid) FROM PUBLIC;

--
-- Name: FUNCTION approve_privileged_removal(p_request_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.approve_privileged_removal(p_request_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.approve_privileged_removal(p_request_id uuid) TO app_api;

--
-- Name: FUNCTION approve_role_grant(p_tenant_id uuid, p_grant_id uuid); Type: ACL; Schema: core; Owner: fn_core_grants
--

REVOKE ALL ON FUNCTION core.approve_role_grant(p_tenant_id uuid, p_grant_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.approve_role_grant(p_tenant_id uuid, p_grant_id uuid) TO app_api;
GRANT ALL ON FUNCTION core.approve_role_grant(p_tenant_id uuid, p_grant_id uuid) TO app_api_hq;

--
-- Name: FUNCTION approve_tenant_status_change(p_change_id uuid); Type: ACL; Schema: core; Owner: fn_core_tenancy
--

REVOKE ALL ON FUNCTION core.approve_tenant_status_change(p_change_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.approve_tenant_status_change(p_change_id uuid) TO app_api;
GRANT ALL ON FUNCTION core.approve_tenant_status_change(p_change_id uuid) TO app_api_hq;

--
-- Name: FUNCTION audit_tenant_tree_change(); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.audit_tenant_tree_change() FROM PUBLIC;

--
-- Name: TABLE memberships; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.memberships TO app_api;
GRANT SELECT ON TABLE core.memberships TO app_api_hq;
GRANT SELECT,INSERT ON TABLE core.memberships TO fn_core_memberships;

--
-- Name: COLUMN memberships.tenant_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(tenant_id) ON TABLE core.memberships TO fn_core_person_links;
GRANT SELECT(tenant_id) ON TABLE core.memberships TO fn_core_grants;
GRANT SELECT(tenant_id) ON TABLE core.memberships TO fn_core_identity;
GRANT SELECT(tenant_id) ON TABLE core.memberships TO app_worker;

--
-- Name: COLUMN memberships.id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(id) ON TABLE core.memberships TO fn_core_person_links;
GRANT SELECT(id) ON TABLE core.memberships TO fn_core_grants;
GRANT SELECT(id) ON TABLE core.memberships TO fn_core_identity;
GRANT SELECT(id) ON TABLE core.memberships TO app_worker;

--
-- Name: COLUMN memberships.person_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(person_id) ON TABLE core.memberships TO fn_core_person_links;
GRANT SELECT(person_id) ON TABLE core.memberships TO fn_core_grants;
GRANT SELECT(person_id) ON TABLE core.memberships TO fn_core_identity;
GRANT SELECT(person_id) ON TABLE core.memberships TO app_worker;

--
-- Name: COLUMN memberships.kind; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(kind) ON TABLE core.memberships TO fn_core_person_links;
GRANT SELECT(kind) ON TABLE core.memberships TO fn_core_grants;
GRANT SELECT(kind) ON TABLE core.memberships TO fn_core_identity;

--
-- Name: COLUMN memberships.title; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(title) ON TABLE core.memberships TO app_api;
GRANT UPDATE(title) ON TABLE core.memberships TO app_api_hq;

--
-- Name: COLUMN memberships.origin; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(origin) ON TABLE core.memberships TO fn_core_person_links;
GRANT SELECT(origin) ON TABLE core.memberships TO fn_core_grants;
GRANT SELECT(origin) ON TABLE core.memberships TO fn_core_identity;

--
-- Name: COLUMN memberships.invitation_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(invitation_id) ON TABLE core.memberships TO fn_core_person_links;
GRANT SELECT(invitation_id) ON TABLE core.memberships TO fn_core_grants;
GRANT SELECT(invitation_id) ON TABLE core.memberships TO fn_core_identity;

--
-- Name: COLUMN memberships.valid_from; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(valid_from) ON TABLE core.memberships TO fn_core_person_links;
GRANT SELECT(valid_from) ON TABLE core.memberships TO fn_core_grants;
GRANT SELECT(valid_from) ON TABLE core.memberships TO fn_core_identity;

--
-- Name: COLUMN memberships.valid_to; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(valid_to) ON TABLE core.memberships TO fn_core_memberships;
GRANT SELECT(valid_to) ON TABLE core.memberships TO fn_core_person_links;
GRANT SELECT(valid_to) ON TABLE core.memberships TO fn_core_grants;
GRANT SELECT(valid_to) ON TABLE core.memberships TO fn_core_identity;

--
-- Name: COLUMN memberships.status; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(status) ON TABLE core.memberships TO fn_core_memberships;
GRANT SELECT(status) ON TABLE core.memberships TO fn_core_person_links;
GRANT SELECT(status) ON TABLE core.memberships TO fn_core_grants;
GRANT SELECT(status) ON TABLE core.memberships TO fn_core_identity;

--
-- Name: COLUMN memberships.ended_reason; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(ended_reason) ON TABLE core.memberships TO fn_core_memberships;

--
-- Name: COLUMN memberships.row_version; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(row_version) ON TABLE core.memberships TO app_api;
GRANT UPDATE(row_version) ON TABLE core.memberships TO app_api_hq;
GRANT UPDATE(row_version) ON TABLE core.memberships TO fn_core_memberships;
GRANT UPDATE(row_version) ON TABLE core.memberships TO fn_core_grants;

--
-- Name: COLUMN memberships.updated_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(updated_at) ON TABLE core.memberships TO app_api;
GRANT UPDATE(updated_at) ON TABLE core.memberships TO app_api_hq;
GRANT UPDATE(updated_at) ON TABLE core.memberships TO fn_core_memberships;

--
-- Name: TABLE role_grants; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.role_grants TO app_api;
GRANT SELECT ON TABLE core.role_grants TO app_api_hq;
GRANT SELECT,INSERT ON TABLE core.role_grants TO fn_core_grants;
GRANT SELECT ON TABLE core.role_grants TO fn_core_identity;
GRANT SELECT ON TABLE core.role_grants TO fn_core_memberships;

--
-- Name: COLUMN role_grants.tenant_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(tenant_id) ON TABLE core.role_grants TO app_worker;

--
-- Name: COLUMN role_grants.id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(id) ON TABLE core.role_grants TO app_worker;

--
-- Name: COLUMN role_grants.membership_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(membership_id) ON TABLE core.role_grants TO app_worker;

--
-- Name: COLUMN role_grants.role_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(role_id) ON TABLE core.role_grants TO app_worker;

--
-- Name: COLUMN role_grants.status; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(status) ON TABLE core.role_grants TO fn_core_grants;
GRANT SELECT(status) ON TABLE core.role_grants TO app_worker;

--
-- Name: COLUMN role_grants.valid_to; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(valid_to) ON TABLE core.role_grants TO app_worker;

--
-- Name: COLUMN role_grants.approved_by; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(approved_by) ON TABLE core.role_grants TO fn_core_grants;

--
-- Name: COLUMN role_grants.approved_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(approved_at) ON TABLE core.role_grants TO fn_core_grants;

--
-- Name: COLUMN role_grants.second_approver_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(second_approver_id) ON TABLE core.role_grants TO fn_core_grants;

--
-- Name: COLUMN role_grants.revoked_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(revoked_at) ON TABLE core.role_grants TO fn_core_grants;
GRANT SELECT(revoked_at) ON TABLE core.role_grants TO app_worker;

--
-- Name: COLUMN role_grants.revoked_by; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(revoked_by) ON TABLE core.role_grants TO fn_core_grants;

--
-- Name: COLUMN role_grants.revoke_reason; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(revoke_reason) ON TABLE core.role_grants TO fn_core_grants;

--
-- Name: COLUMN role_grants.row_version; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(row_version) ON TABLE core.role_grants TO fn_core_grants;

--
-- Name: COLUMN role_grants.updated_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(updated_at) ON TABLE core.role_grants TO fn_core_grants;

--
-- Name: TABLE roles; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.roles TO app_api;
GRANT SELECT ON TABLE core.roles TO app_api_hq;
GRANT SELECT ON TABLE core.roles TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE core.roles TO app_refdata_sync;
GRANT SELECT ON TABLE core.roles TO fn_core_grants;
GRANT SELECT ON TABLE core.roles TO fn_core_identity;
GRANT SELECT ON TABLE core.roles TO fn_core_memberships;

--
-- Name: FUNCTION authentication_level_for(p_person_id uuid); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.authentication_level_for(p_person_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.authentication_level_for(p_person_id uuid) TO fn_core_grants;
GRANT ALL ON FUNCTION core.authentication_level_for(p_person_id uuid) TO fn_core_identity;

--
-- Name: FUNCTION authz_grant_facts(p_person_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.authz_grant_facts(p_person_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.authz_grant_facts(p_person_id uuid) TO app_worker;

--
-- Name: FUNCTION authz_role_holders(p_role_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.authz_role_holders(p_role_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.authz_role_holders(p_role_id uuid) TO app_worker;

--
-- Name: FUNCTION authz_tenant_edges(p_tenant_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.authz_tenant_edges(p_tenant_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.authz_tenant_edges(p_tenant_id uuid) TO app_worker;

--
-- Name: TABLE privileged_removal_requests; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT,INSERT ON TABLE core.privileged_removal_requests TO fn_core_identity;

--
-- Name: COLUMN privileged_removal_requests.id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(id) ON TABLE core.privileged_removal_requests TO fn_core_grants;
GRANT SELECT(id) ON TABLE core.privileged_removal_requests TO fn_core_memberships;

--
-- Name: COLUMN privileged_removal_requests.person_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(person_id) ON TABLE core.privileged_removal_requests TO fn_core_grants;
GRANT SELECT(person_id) ON TABLE core.privileged_removal_requests TO fn_core_memberships;

--
-- Name: COLUMN privileged_removal_requests.reason_code; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(reason_code) ON TABLE core.privileged_removal_requests TO fn_core_grants;
GRANT SELECT(reason_code) ON TABLE core.privileged_removal_requests TO fn_core_memberships;

--
-- Name: COLUMN privileged_removal_requests.status; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(status) ON TABLE core.privileged_removal_requests TO fn_core_identity;
GRANT SELECT(status) ON TABLE core.privileged_removal_requests TO fn_core_grants;
GRANT SELECT(status) ON TABLE core.privileged_removal_requests TO fn_core_memberships;

--
-- Name: COLUMN privileged_removal_requests.decided_by; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(decided_by) ON TABLE core.privileged_removal_requests TO fn_core_identity;

--
-- Name: COLUMN privileged_removal_requests.decided_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(decided_at) ON TABLE core.privileged_removal_requests TO fn_core_identity;

--
-- Name: COLUMN privileged_removal_requests.decision_reason; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(decision_reason) ON TABLE core.privileged_removal_requests TO fn_core_identity;

--
-- Name: COLUMN privileged_removal_requests.decided_xid; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(decided_xid) ON TABLE core.privileged_removal_requests TO fn_core_identity;
GRANT SELECT(decided_xid) ON TABLE core.privileged_removal_requests TO fn_core_grants;
GRANT SELECT(decided_xid) ON TABLE core.privileged_removal_requests TO fn_core_memberships;

--
-- Name: COLUMN privileged_removal_requests.suspension_confirmed_by; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(suspension_confirmed_by) ON TABLE core.privileged_removal_requests TO fn_core_identity;

--
-- Name: COLUMN privileged_removal_requests.suspension_confirmed_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(suspension_confirmed_at) ON TABLE core.privileged_removal_requests TO fn_core_identity;

--
-- Name: FUNCTION privileged_grants_suspended(p_person_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.privileged_grants_suspended(p_person_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.privileged_grants_suspended(p_person_id uuid) TO fn_core_memberships;
GRANT ALL ON FUNCTION core.privileged_grants_suspended(p_person_id uuid) TO fn_core_grants;
GRANT ALL ON FUNCTION core.privileged_grants_suspended(p_person_id uuid) TO app_api;

--
-- Name: TABLE role_grantability; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.role_grantability TO app_api;
GRANT SELECT ON TABLE core.role_grantability TO app_api_hq;
GRANT SELECT ON TABLE core.role_grantability TO app_worker;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.role_grantability TO app_refdata_sync;
GRANT SELECT ON TABLE core.role_grantability TO fn_core_grants;

--
-- Name: TABLE tenant_closure; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.tenant_closure TO app_api;
GRANT SELECT ON TABLE core.tenant_closure TO app_api_hq;
GRANT SELECT,INSERT,DELETE ON TABLE core.tenant_closure TO fn_core_tenancy;
GRANT SELECT ON TABLE core.tenant_closure TO fn_core_grants;
GRANT SELECT ON TABLE core.tenant_closure TO fn_core_memberships;
GRANT SELECT ON TABLE core.tenant_closure TO fn_core_identity;

--
-- Name: FUNCTION can_grant_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.can_grant_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.can_grant_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid) TO fn_core_grants;

--
-- Name: TABLE role_removability; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.role_removability TO app_api;
GRANT SELECT ON TABLE core.role_removability TO app_api_hq;
GRANT SELECT ON TABLE core.role_removability TO app_worker;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.role_removability TO app_refdata_sync;
GRANT SELECT ON TABLE core.role_removability TO fn_core_memberships;
GRANT SELECT ON TABLE core.role_removability TO fn_core_identity;
GRANT SELECT ON TABLE core.role_removability TO fn_core_grants;

--
-- Name: FUNCTION can_remove_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.can_remove_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.can_remove_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid) TO fn_core_grants;
GRANT ALL ON FUNCTION core.can_remove_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid) TO fn_core_memberships;
GRANT ALL ON FUNCTION core.can_remove_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid) TO fn_core_identity;

--
-- Name: FUNCTION check_file_change(); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.check_file_change() FROM PUBLIC;

--
-- Name: FUNCTION confirm_privileged_removal_suspension(p_request_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.confirm_privileged_removal_suspension(p_request_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.confirm_privileged_removal_suspension(p_request_id uuid) TO app_api;

--
-- Name: FUNCTION consume_offboarding_request(p_request_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.consume_offboarding_request(p_request_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.consume_offboarding_request(p_request_id uuid) TO app_worker;

--
-- Name: FUNCTION create_staff_person(p_tenant_id uuid, p_kind text, p_title text, p_identity_hmac bytea, p_identity_hmac_key_version integer, p_dek_id uuid, p_given_name_enc bytea, p_family_name_enc bytea, p_email_enc bytea, p_email_hmac bytea, p_phone_enc bytea, p_phone_hmac bytea, p_hmac_key_version integer, p_valid_to timestamp with time zone); Type: ACL; Schema: core; Owner: fn_core_memberships
--

REVOKE ALL ON FUNCTION core.create_staff_person(p_tenant_id uuid, p_kind text, p_title text, p_identity_hmac bytea, p_identity_hmac_key_version integer, p_dek_id uuid, p_given_name_enc bytea, p_family_name_enc bytea, p_email_enc bytea, p_email_hmac bytea, p_phone_enc bytea, p_phone_hmac bytea, p_hmac_key_version integer, p_valid_to timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION core.create_staff_person(p_tenant_id uuid, p_kind text, p_title text, p_identity_hmac bytea, p_identity_hmac_key_version integer, p_dek_id uuid, p_given_name_enc bytea, p_family_name_enc bytea, p_email_enc bytea, p_email_hmac bytea, p_phone_enc bytea, p_phone_hmac bytea, p_hmac_key_version integer, p_valid_to timestamp with time zone) TO app_api;
GRANT ALL ON FUNCTION core.create_staff_person(p_tenant_id uuid, p_kind text, p_title text, p_identity_hmac bytea, p_identity_hmac_key_version integer, p_dek_id uuid, p_given_name_enc bytea, p_family_name_enc bytea, p_email_enc bytea, p_email_hmac bytea, p_phone_enc bytea, p_phone_hmac bytea, p_hmac_key_version integer, p_valid_to timestamp with time zone) TO app_api_hq;

--
-- Name: FUNCTION create_tenant(p_type text, p_parent_id uuid, p_name text, p_source_type text, p_source_id uuid, p_legal_name text, p_country_code text, p_timezone text); Type: ACL; Schema: core; Owner: fn_core_tenancy
--

REVOKE ALL ON FUNCTION core.create_tenant(p_type text, p_parent_id uuid, p_name text, p_source_type text, p_source_id uuid, p_legal_name text, p_country_code text, p_timezone text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.create_tenant(p_type text, p_parent_id uuid, p_name text, p_source_type text, p_source_id uuid, p_legal_name text, p_country_code text, p_timezone text) TO app_api_hq;

--
-- Name: FUNCTION drop_published_outbox_partitions(p_keep interval, p_limit integer); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.drop_published_outbox_partitions(p_keep interval, p_limit integer) FROM PUBLIC;

--
-- Name: FUNCTION end_membership(p_tenant_id uuid, p_membership_id uuid, p_reason_code text); Type: ACL; Schema: core; Owner: fn_core_memberships
--

REVOKE ALL ON FUNCTION core.end_membership(p_tenant_id uuid, p_membership_id uuid, p_reason_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.end_membership(p_tenant_id uuid, p_membership_id uuid, p_reason_code text) TO app_api;
GRANT ALL ON FUNCTION core.end_membership(p_tenant_id uuid, p_membership_id uuid, p_reason_code text) TO app_api_hq;
GRANT ALL ON FUNCTION core.end_membership(p_tenant_id uuid, p_membership_id uuid, p_reason_code text) TO fn_core_identity;

--
-- Name: FUNCTION expire_privileged_removals(p_limit integer); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.expire_privileged_removals(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION core.expire_privileged_removals(p_limit integer) TO app_worker;

--
-- Name: FUNCTION find_account(p_idp_issuer text, p_idp_subject text); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.find_account(p_idp_issuer text, p_idp_subject text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.find_account(p_idp_issuer text, p_idp_subject text) TO app_api;
GRANT ALL ON FUNCTION core.find_account(p_idp_issuer text, p_idp_subject text) TO app_api_hq;

--
-- Name: FUNCTION find_service_principal(p_idp_issuer text, p_client_id text); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.find_service_principal(p_idp_issuer text, p_client_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.find_service_principal(p_idp_issuer text, p_client_id text) TO app_api;
GRANT ALL ON FUNCTION core.find_service_principal(p_idp_issuer text, p_client_id text) TO app_api_hq;

--
-- Name: FUNCTION grant_job_target(p_tenant_id uuid, p_grant_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.grant_job_target(p_tenant_id uuid, p_grant_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.grant_job_target(p_tenant_id uuid, p_grant_id uuid) TO app_worker;

--
-- Name: FUNCTION grant_needs_enrolment(p_tenant_id uuid, p_grant_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.grant_needs_enrolment(p_tenant_id uuid, p_grant_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.grant_needs_enrolment(p_tenant_id uuid, p_grant_id uuid) TO app_worker;

--
-- Name: TABLE role_permissions; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.role_permissions TO app_api;
GRANT SELECT ON TABLE core.role_permissions TO app_api_hq;
GRANT SELECT ON TABLE core.role_permissions TO app_worker;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.role_permissions TO app_refdata_sync;
GRANT SELECT ON TABLE core.role_permissions TO fn_core_memberships;
GRANT SELECT ON TABLE core.role_permissions TO fn_core_identity;

--
-- Name: FUNCTION has_permission(p_person_id uuid, p_tenant_id uuid, p_permission_code text); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.has_permission(p_person_id uuid, p_tenant_id uuid, p_permission_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.has_permission(p_person_id uuid, p_tenant_id uuid, p_permission_code text) TO fn_core_memberships;
GRANT ALL ON FUNCTION core.has_permission(p_person_id uuid, p_tenant_id uuid, p_permission_code text) TO fn_core_identity;

--
-- Name: FUNCTION holds_hq_permission(p_person_id uuid, p_permission_code text); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.holds_hq_permission(p_person_id uuid, p_permission_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.holds_hq_permission(p_person_id uuid, p_permission_code text) TO fn_core_tenancy;

--
-- Name: FUNCTION holds_hq_privileged_role(p_person_id uuid); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.holds_hq_privileged_role(p_person_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.holds_hq_privileged_role(p_person_id uuid) TO fn_core_identity;

--
-- Name: FUNCTION holds_unremovable_role(p_actor_id uuid, p_target_id uuid); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.holds_unremovable_role(p_actor_id uuid, p_target_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.holds_unremovable_role(p_actor_id uuid, p_target_id uuid) TO fn_core_memberships;
GRANT ALL ON FUNCTION core.holds_unremovable_role(p_actor_id uuid, p_target_id uuid) TO fn_core_identity;

--
-- Name: FUNCTION invite_member(p_tenant_id uuid, p_kind text, p_title text, p_email_hmac bytea, p_email_hmac_key_version integer, p_token_sha256 bytea); Type: ACL; Schema: core; Owner: fn_core_memberships
--

REVOKE ALL ON FUNCTION core.invite_member(p_tenant_id uuid, p_kind text, p_title text, p_email_hmac bytea, p_email_hmac_key_version integer, p_token_sha256 bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION core.invite_member(p_tenant_id uuid, p_kind text, p_title text, p_email_hmac bytea, p_email_hmac_key_version integer, p_token_sha256 bytea) TO app_api;
GRANT ALL ON FUNCTION core.invite_member(p_tenant_id uuid, p_kind text, p_title text, p_email_hmac bytea, p_email_hmac_key_version integer, p_token_sha256 bytea) TO app_api_hq;

--
-- Name: FUNCTION is_eligible_removal_approver(p_person_id uuid); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.is_eligible_removal_approver(p_person_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.is_eligible_removal_approver(p_person_id uuid) TO fn_core_identity;

--
-- Name: FUNCTION is_session_denylisted(p_idp_issuer text, p_session_id text); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.is_session_denylisted(p_idp_issuer text, p_session_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.is_session_denylisted(p_idp_issuer text, p_session_id text) TO app_api;

--
-- Name: FUNCTION is_session_revoked(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.is_session_revoked(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION core.is_session_revoked(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone) TO app_api;
GRANT ALL ON FUNCTION core.is_session_revoked(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone) TO app_api_hq;

--
-- Name: FUNCTION is_session_revoked_at(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone, p_authenticated_at timestamp with time zone); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.is_session_revoked_at(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone, p_authenticated_at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION core.is_session_revoked_at(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone, p_authenticated_at timestamp with time zone) TO app_api;
GRANT ALL ON FUNCTION core.is_session_revoked_at(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone, p_authenticated_at timestamp with time zone) TO app_api_hq;

--
-- Name: FUNCTION keep_token_cutoff(); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.keep_token_cutoff() FROM PUBLIC;

--
-- Name: FUNCTION tenant_status_approval(p_from text, p_to text); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.tenant_status_approval(p_from text, p_to text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.tenant_status_approval(p_from text, p_to text) TO fn_core_tenancy;

--
-- Name: FUNCTION tenant_status_permission(p_from text, p_to text); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.tenant_status_permission(p_from text, p_to text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.tenant_status_permission(p_from text, p_to text) TO fn_core_tenancy;

--
-- Name: TABLE tenant_status_changes; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.tenant_status_changes TO app_api_hq;
GRANT SELECT,INSERT ON TABLE core.tenant_status_changes TO fn_core_tenancy;

--
-- Name: COLUMN tenant_status_changes.tenant_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(tenant_id) ON TABLE core.tenant_status_changes TO app_api;

--
-- Name: COLUMN tenant_status_changes.id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(id) ON TABLE core.tenant_status_changes TO app_api;

--
-- Name: COLUMN tenant_status_changes.from_status; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(from_status) ON TABLE core.tenant_status_changes TO app_api;

--
-- Name: COLUMN tenant_status_changes.to_status; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(to_status) ON TABLE core.tenant_status_changes TO app_api;

--
-- Name: COLUMN tenant_status_changes.approval; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(approval) ON TABLE core.tenant_status_changes TO app_api;

--
-- Name: COLUMN tenant_status_changes.permission_code; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(permission_code) ON TABLE core.tenant_status_changes TO app_api;

--
-- Name: COLUMN tenant_status_changes.reason_code; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(reason_code) ON TABLE core.tenant_status_changes TO app_api;

--
-- Name: COLUMN tenant_status_changes.requested_by; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(requested_by) ON TABLE core.tenant_status_changes TO app_api;

--
-- Name: COLUMN tenant_status_changes.requested_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(requested_at) ON TABLE core.tenant_status_changes TO app_api;

--
-- Name: COLUMN tenant_status_changes.expires_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(expires_at) ON TABLE core.tenant_status_changes TO app_api;

--
-- Name: COLUMN tenant_status_changes.state; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(state) ON TABLE core.tenant_status_changes TO app_api;
GRANT UPDATE(state) ON TABLE core.tenant_status_changes TO fn_core_tenancy;

--
-- Name: COLUMN tenant_status_changes.decided_by; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(decided_by) ON TABLE core.tenant_status_changes TO app_api;
GRANT UPDATE(decided_by) ON TABLE core.tenant_status_changes TO fn_core_tenancy;

--
-- Name: COLUMN tenant_status_changes.decided_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(decided_at) ON TABLE core.tenant_status_changes TO app_api;
GRANT UPDATE(decided_at) ON TABLE core.tenant_status_changes TO fn_core_tenancy;

--
-- Name: COLUMN tenant_status_changes.decision_reason_code; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(decision_reason_code) ON TABLE core.tenant_status_changes TO app_api;
GRANT UPDATE(decision_reason_code) ON TABLE core.tenant_status_changes TO fn_core_tenancy;

--
-- Name: COLUMN tenant_status_changes.applied_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(applied_at) ON TABLE core.tenant_status_changes TO app_api;
GRANT UPDATE(applied_at) ON TABLE core.tenant_status_changes TO fn_core_tenancy;

--
-- Name: COLUMN tenant_status_changes.applied_xid; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(applied_xid) ON TABLE core.tenant_status_changes TO app_api;
GRANT UPDATE(applied_xid) ON TABLE core.tenant_status_changes TO fn_core_tenancy;

--
-- Name: COLUMN tenant_status_changes.review_state; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(review_state) ON TABLE core.tenant_status_changes TO app_api;
GRANT UPDATE(review_state) ON TABLE core.tenant_status_changes TO fn_core_tenancy;

--
-- Name: COLUMN tenant_status_changes.reviewed_by; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(reviewed_by) ON TABLE core.tenant_status_changes TO app_api;
GRANT UPDATE(reviewed_by) ON TABLE core.tenant_status_changes TO fn_core_tenancy;

--
-- Name: COLUMN tenant_status_changes.reviewed_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(reviewed_at) ON TABLE core.tenant_status_changes TO app_api;
GRANT UPDATE(reviewed_at) ON TABLE core.tenant_status_changes TO fn_core_tenancy;

--
-- Name: COLUMN tenant_status_changes.review_reason_code; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(review_reason_code) ON TABLE core.tenant_status_changes TO app_api;
GRANT UPDATE(review_reason_code) ON TABLE core.tenant_status_changes TO fn_core_tenancy;

--
-- Name: COLUMN tenant_status_changes.row_version; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(row_version) ON TABLE core.tenant_status_changes TO app_api;
GRANT UPDATE(row_version) ON TABLE core.tenant_status_changes TO fn_core_tenancy;

--
-- Name: COLUMN tenant_status_changes.updated_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(updated_at) ON TABLE core.tenant_status_changes TO app_api;
GRANT UPDATE(updated_at) ON TABLE core.tenant_status_changes TO fn_core_tenancy;

--
-- Name: FUNCTION lifecycle_change_tenant(p_change_id uuid); Type: ACL; Schema: core; Owner: fn_core_tenancy
--

REVOKE ALL ON FUNCTION core.lifecycle_change_tenant(p_change_id uuid) FROM PUBLIC;

--
-- Name: TABLE tenants; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.tenants TO app_api;
GRANT SELECT ON TABLE core.tenants TO app_api_hq;
GRANT SELECT,INSERT ON TABLE core.tenants TO fn_core_tenancy;

--
-- Name: COLUMN tenants.id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(id) ON TABLE core.tenants TO fn_core_grants;

--
-- Name: COLUMN tenants.type; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(type) ON TABLE core.tenants TO fn_core_grants;

--
-- Name: COLUMN tenants.status; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(status) ON TABLE core.tenants TO fn_core_tenancy;

--
-- Name: COLUMN tenants.row_version; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(row_version) ON TABLE core.tenants TO fn_core_tenancy;

--
-- Name: COLUMN tenants.updated_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(updated_at) ON TABLE core.tenants TO fn_core_tenancy;

--
-- Name: FUNCTION lock_lifecycle_tenant(p_tenant_id uuid); Type: ACL; Schema: core; Owner: fn_core_tenancy
--

REVOKE ALL ON FUNCTION core.lock_lifecycle_tenant(p_tenant_id uuid) FROM PUBLIC;

--
-- Name: FUNCTION maintain_outbox(p_keep interval); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.maintain_outbox(p_keep interval) FROM PUBLIC;

--
-- Name: FUNCTION offboard_person(p_person_id uuid, p_reason_code text); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.offboard_person(p_person_id uuid, p_reason_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.offboard_person(p_person_id uuid, p_reason_code text) TO app_worker;

--
-- Name: FUNCTION offboarding_request(p_request_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.offboarding_request(p_request_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.offboarding_request(p_request_id uuid) TO app_worker;

--
-- Name: FUNCTION offboarding_request_identities(p_request_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.offboarding_request_identities(p_request_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.offboarding_request_identities(p_request_id uuid) TO app_worker;

--
-- Name: FUNCTION offboarding_write_guard(); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.offboarding_write_guard() FROM PUBLIC;

--
-- Name: FUNCTION outbox_identity_change(); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.outbox_identity_change() FROM PUBLIC;

--
-- Name: FUNCTION outbox_role_catalog_change(); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.outbox_role_catalog_change() FROM PUBLIC;

--
-- Name: FUNCTION outbox_tenant_tree_change(); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.outbox_tenant_tree_change() FROM PUBLIC;

--
-- Name: FUNCTION privileged_removal_alert(p_alert_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.privileged_removal_alert(p_alert_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.privileged_removal_alert(p_alert_id uuid) TO app_worker;

--
-- Name: FUNCTION privileged_removal_alert_address(p_alert_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.privileged_removal_alert_address(p_alert_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.privileged_removal_alert_address(p_alert_id uuid) TO app_worker;

--
-- Name: FUNCTION privileged_removal_expiry_guard(); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.privileged_removal_expiry_guard() FROM PUBLIC;

--
-- Name: FUNCTION privileged_removal_grants(p_request_id uuid); Type: ACL; Schema: core; Owner: fn_core_grants
--

REVOKE ALL ON FUNCTION core.privileged_removal_grants(p_request_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.privileged_removal_grants(p_request_id uuid) TO fn_core_identity;

--
-- Name: FUNCTION privileged_removal_memberships(p_request_id uuid, p_end boolean); Type: ACL; Schema: core; Owner: fn_core_memberships
--

REVOKE ALL ON FUNCTION core.privileged_removal_memberships(p_request_id uuid, p_end boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION core.privileged_removal_memberships(p_request_id uuid, p_end boolean) TO fn_core_identity;

--
-- Name: FUNCTION privileged_removal_refusal(p_person_id uuid, p_request_id uuid); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.privileged_removal_refusal(p_person_id uuid, p_request_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.privileged_removal_refusal(p_person_id uuid, p_request_id uuid) TO fn_core_identity;

--
-- Name: FUNCTION privileged_removal_requests_view(p_request_id uuid, p_after_id uuid, p_limit integer); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.privileged_removal_requests_view(p_request_id uuid, p_after_id uuid, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION core.privileged_removal_requests_view(p_request_id uuid, p_after_id uuid, p_limit integer) TO app_api;

--
-- Name: FUNCTION privileged_removal_unanswered(p_request_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.privileged_removal_unanswered(p_request_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.privileged_removal_unanswered(p_request_id uuid) TO app_worker;

--
-- Name: FUNCTION purge_expired_idempotency_keys(p_limit integer); Type: ACL; Schema: core; Owner: fn_core_idempotency
--

REVOKE ALL ON FUNCTION core.purge_expired_idempotency_keys(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION core.purge_expired_idempotency_keys(p_limit integer) TO app_worker;

--
-- Name: FUNCTION purge_expired_session_revocations(p_limit integer); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.purge_expired_session_revocations(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION core.purge_expired_session_revocations(p_limit integer) TO app_worker;

--
-- Name: FUNCTION record_idp_logout(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.record_idp_logout(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION core.record_idp_logout(p_idp_issuer text, p_idp_subject text, p_session_id text, p_issued_at timestamp with time zone) TO app_api;

--
-- Name: FUNCTION record_offboarding_finished(p_request_id uuid, p_succeeded boolean); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.record_offboarding_finished(p_request_id uuid, p_succeeded boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION core.record_offboarding_finished(p_request_id uuid, p_succeeded boolean) TO app_worker;

--
-- Name: FUNCTION record_provisioned_account(p_tenant_id uuid, p_membership_id uuid, p_idp_issuer text, p_idp_subject text); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.record_provisioned_account(p_tenant_id uuid, p_membership_id uuid, p_idp_issuer text, p_idp_subject text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.record_provisioned_account(p_tenant_id uuid, p_membership_id uuid, p_idp_issuer text, p_idp_subject text) TO app_worker;

--
-- Name: FUNCTION record_refdata_run(p_checksum text, p_status text, p_inserted bigint, p_updated bigint, p_deleted bigint, p_started_at timestamp with time zone, p_includes_fixtures boolean); Type: ACL; Schema: core; Owner: fn_core_refdata
--

REVOKE ALL ON FUNCTION core.record_refdata_run(p_checksum text, p_status text, p_inserted bigint, p_updated bigint, p_deleted bigint, p_started_at timestamp with time zone, p_includes_fixtures boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION core.record_refdata_run(p_checksum text, p_status text, p_inserted bigint, p_updated bigint, p_deleted bigint, p_started_at timestamp with time zone, p_includes_fixtures boolean) TO app_refdata_sync;

--
-- Name: FUNCTION record_staff_provisioning_refused(p_tenant_id uuid, p_membership_id uuid, p_reason_code text); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.record_staff_provisioning_refused(p_tenant_id uuid, p_membership_id uuid, p_reason_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.record_staff_provisioning_refused(p_tenant_id uuid, p_membership_id uuid, p_reason_code text) TO app_worker;

--
-- Name: FUNCTION register_person(p_idp_issuer text, p_idp_subject text, p_identity_hmac bytea, p_identity_hmac_key_version integer, p_dek_id uuid, p_given_name_enc bytea, p_family_name_enc bytea, p_email_enc bytea, p_email_hmac bytea, p_hmac_key_version integer); Type: ACL; Schema: core; Owner: fn_core_memberships
--

REVOKE ALL ON FUNCTION core.register_person(p_idp_issuer text, p_idp_subject text, p_identity_hmac bytea, p_identity_hmac_key_version integer, p_dek_id uuid, p_given_name_enc bytea, p_family_name_enc bytea, p_email_enc bytea, p_email_hmac bytea, p_hmac_key_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION core.register_person(p_idp_issuer text, p_idp_subject text, p_identity_hmac bytea, p_identity_hmac_key_version integer, p_dek_id uuid, p_given_name_enc bytea, p_family_name_enc bytea, p_email_enc bytea, p_email_hmac bytea, p_hmac_key_version integer) TO app_api;

--
-- Name: FUNCTION reject_privileged_removal(p_request_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.reject_privileged_removal(p_request_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.reject_privileged_removal(p_request_id uuid) TO app_api;

--
-- Name: FUNCTION reject_role_grant(p_tenant_id uuid, p_grant_id uuid); Type: ACL; Schema: core; Owner: fn_core_grants
--

REVOKE ALL ON FUNCTION core.reject_role_grant(p_tenant_id uuid, p_grant_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.reject_role_grant(p_tenant_id uuid, p_grant_id uuid) TO app_api;
GRANT ALL ON FUNCTION core.reject_role_grant(p_tenant_id uuid, p_grant_id uuid) TO app_api_hq;

--
-- Name: FUNCTION reject_tenant_status_change(p_change_id uuid, p_reason_code text); Type: ACL; Schema: core; Owner: fn_core_tenancy
--

REVOKE ALL ON FUNCTION core.reject_tenant_status_change(p_change_id uuid, p_reason_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.reject_tenant_status_change(p_change_id uuid, p_reason_code text) TO app_api;
GRANT ALL ON FUNCTION core.reject_tenant_status_change(p_change_id uuid, p_reason_code text) TO app_api_hq;

--
-- Name: TABLE role_conflicts; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.role_conflicts TO app_api;
GRANT SELECT ON TABLE core.role_conflicts TO app_api_hq;
GRANT SELECT ON TABLE core.role_conflicts TO app_worker;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.role_conflicts TO app_refdata_sync;
GRANT SELECT ON TABLE core.role_conflicts TO fn_core_grants;
GRANT SELECT ON TABLE core.role_conflicts TO fn_core_identity;

--
-- Name: FUNCTION removal_approver_conflicted(p_person_id uuid); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.removal_approver_conflicted(p_person_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.removal_approver_conflicted(p_person_id uuid) TO fn_core_identity;

--
-- Name: FUNCTION reparent_tenant(p_tenant_id uuid, p_new_parent_id uuid, p_valid_from timestamp with time zone); Type: ACL; Schema: core; Owner: fn_core_tenancy
--

REVOKE ALL ON FUNCTION core.reparent_tenant(p_tenant_id uuid, p_new_parent_id uuid, p_valid_from timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION core.reparent_tenant(p_tenant_id uuid, p_new_parent_id uuid, p_valid_from timestamp with time zone) TO app_api_hq;

--
-- Name: FUNCTION request_offboarding(p_person_id uuid, p_reason_code text); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.request_offboarding(p_person_id uuid, p_reason_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.request_offboarding(p_person_id uuid, p_reason_code text) TO app_api;
GRANT ALL ON FUNCTION core.request_offboarding(p_person_id uuid, p_reason_code text) TO app_api_hq;

--
-- Name: FUNCTION request_privileged_removal(p_person_id uuid, p_reason_code text); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.request_privileged_removal(p_person_id uuid, p_reason_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.request_privileged_removal(p_person_id uuid, p_reason_code text) TO app_api;

--
-- Name: FUNCTION request_role_grant(p_tenant_id uuid, p_membership_id uuid, p_role_code text, p_scope_object_type text, p_scope_object_id uuid, p_kind text, p_purpose text, p_reason text, p_valid_from timestamp with time zone, p_valid_to timestamp with time zone); Type: ACL; Schema: core; Owner: fn_core_grants
--

REVOKE ALL ON FUNCTION core.request_role_grant(p_tenant_id uuid, p_membership_id uuid, p_role_code text, p_scope_object_type text, p_scope_object_id uuid, p_kind text, p_purpose text, p_reason text, p_valid_from timestamp with time zone, p_valid_to timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION core.request_role_grant(p_tenant_id uuid, p_membership_id uuid, p_role_code text, p_scope_object_type text, p_scope_object_id uuid, p_kind text, p_purpose text, p_reason text, p_valid_from timestamp with time zone, p_valid_to timestamp with time zone) TO app_api;
GRANT ALL ON FUNCTION core.request_role_grant(p_tenant_id uuid, p_membership_id uuid, p_role_code text, p_scope_object_type text, p_scope_object_id uuid, p_kind text, p_purpose text, p_reason text, p_valid_from timestamp with time zone, p_valid_to timestamp with time zone) TO app_api_hq;

--
-- Name: FUNCTION request_staff_setup_link(p_tenant_id uuid, p_membership_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.request_staff_setup_link(p_tenant_id uuid, p_membership_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.request_staff_setup_link(p_tenant_id uuid, p_membership_id uuid) TO app_api;
GRANT ALL ON FUNCTION core.request_staff_setup_link(p_tenant_id uuid, p_membership_id uuid) TO app_api_hq;

--
-- Name: FUNCTION review_tenant_suspension(p_change_id uuid, p_outcome text, p_reason_code text); Type: ACL; Schema: core; Owner: fn_core_tenancy
--

REVOKE ALL ON FUNCTION core.review_tenant_suspension(p_change_id uuid, p_outcome text, p_reason_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.review_tenant_suspension(p_change_id uuid, p_outcome text, p_reason_code text) TO app_api;
GRANT ALL ON FUNCTION core.review_tenant_suspension(p_change_id uuid, p_outcome text, p_reason_code text) TO app_api_hq;

--
-- Name: FUNCTION revoke_account_tokens(p_person_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.revoke_account_tokens(p_person_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.revoke_account_tokens(p_person_id uuid) TO app_api;

--
-- Name: FUNCTION revoke_grantee_tokens(p_tenant_id uuid, p_grant_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.revoke_grantee_tokens(p_tenant_id uuid, p_grant_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.revoke_grantee_tokens(p_tenant_id uuid, p_grant_id uuid) TO app_worker;

--
-- Name: FUNCTION revoke_invitation(p_tenant_id uuid, p_invitation_id uuid); Type: ACL; Schema: core; Owner: fn_core_memberships
--

REVOKE ALL ON FUNCTION core.revoke_invitation(p_tenant_id uuid, p_invitation_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION core.revoke_invitation(p_tenant_id uuid, p_invitation_id uuid) TO app_api;
GRANT ALL ON FUNCTION core.revoke_invitation(p_tenant_id uuid, p_invitation_id uuid) TO app_api_hq;

--
-- Name: FUNCTION revoke_role_grant(p_tenant_id uuid, p_grant_id uuid, p_reason_code text); Type: ACL; Schema: core; Owner: fn_core_grants
--

REVOKE ALL ON FUNCTION core.revoke_role_grant(p_tenant_id uuid, p_grant_id uuid, p_reason_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.revoke_role_grant(p_tenant_id uuid, p_grant_id uuid, p_reason_code text) TO app_api;
GRANT ALL ON FUNCTION core.revoke_role_grant(p_tenant_id uuid, p_grant_id uuid, p_reason_code text) TO app_api_hq;

--
-- Name: FUNCTION role_grants_catalog_guard(); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.role_grants_catalog_guard() FROM PUBLIC;

--
-- Name: FUNCTION role_grants_guard(); Type: ACL; Schema: core; Owner: fn_core_grants
--

REVOKE ALL ON FUNCTION core.role_grants_guard() FROM PUBLIC;

--
-- Name: FUNCTION set_tenant_status(p_tenant_id uuid, p_status text, p_reason_code text, p_reason text); Type: ACL; Schema: core; Owner: fn_core_tenancy
--

REVOKE ALL ON FUNCTION core.set_tenant_status(p_tenant_id uuid, p_status text, p_reason_code text, p_reason text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.set_tenant_status(p_tenant_id uuid, p_status text, p_reason_code text, p_reason text) TO app_api;
GRANT ALL ON FUNCTION core.set_tenant_status(p_tenant_id uuid, p_status text, p_reason_code text, p_reason text) TO app_api_hq;

--
-- Name: FUNCTION staff_provisioning_target(p_tenant_id uuid, p_membership_id uuid, p_idp_issuer text); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.staff_provisioning_target(p_tenant_id uuid, p_membership_id uuid, p_idp_issuer text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.staff_provisioning_target(p_tenant_id uuid, p_membership_id uuid, p_idp_issuer text) TO app_worker;

--
-- Name: FUNCTION tenant_birth_status_guard(); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.tenant_birth_status_guard() FROM PUBLIC;

--
-- Name: FUNCTION tenant_lifecycle_refusal(p_tenant_id uuid, p_activity text); Type: ACL; Schema: core; Owner: fn_core_tenancy
--

REVOKE ALL ON FUNCTION core.tenant_lifecycle_refusal(p_tenant_id uuid, p_activity text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.tenant_lifecycle_refusal(p_tenant_id uuid, p_activity text) TO app_api;
GRANT ALL ON FUNCTION core.tenant_lifecycle_refusal(p_tenant_id uuid, p_activity text) TO app_api_hq;
GRANT ALL ON FUNCTION core.tenant_lifecycle_refusal(p_tenant_id uuid, p_activity text) TO app_worker;

--
-- Name: FUNCTION tenant_parent_type_allowed(p_child_type text, p_parent_type text); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.tenant_parent_type_allowed(p_child_type text, p_parent_type text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.tenant_parent_type_allowed(p_child_type text, p_parent_type text) TO fn_core_tenancy;

--
-- Name: FUNCTION tenant_status_guard(); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.tenant_status_guard() FROM PUBLIC;

--
-- Name: FUNCTION write_identity_audit(p_tenant_id uuid, p_category text, p_action text, p_target_type text, p_target_id uuid, p_subject_person_id uuid, p_reason_code text, p_outcome text); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.write_identity_audit(p_tenant_id uuid, p_category text, p_action text, p_target_type text, p_target_id uuid, p_subject_person_id uuid, p_reason_code text, p_outcome text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.write_identity_audit(p_tenant_id uuid, p_category text, p_action text, p_target_type text, p_target_id uuid, p_subject_person_id uuid, p_reason_code text, p_outcome text) TO fn_core_memberships;
GRANT ALL ON FUNCTION core.write_identity_audit(p_tenant_id uuid, p_category text, p_action text, p_target_type text, p_target_id uuid, p_subject_person_id uuid, p_reason_code text, p_outcome text) TO fn_core_person_links;
GRANT ALL ON FUNCTION core.write_identity_audit(p_tenant_id uuid, p_category text, p_action text, p_target_type text, p_target_id uuid, p_subject_person_id uuid, p_reason_code text, p_outcome text) TO fn_core_grants;
GRANT ALL ON FUNCTION core.write_identity_audit(p_tenant_id uuid, p_category text, p_action text, p_target_type text, p_target_id uuid, p_subject_person_id uuid, p_reason_code text, p_outcome text) TO fn_core_identity;

--
-- Name: FUNCTION write_role_access_changed(p_role_id uuid); Type: ACL; Schema: core; Owner: fn_core_identity
--

REVOKE ALL ON FUNCTION core.write_role_access_changed(p_role_id uuid) FROM PUBLIC;

--
-- Name: TABLE refdata_new_parents; Type: ACL; Schema: curriculum; Owner: app_migrator
--

GRANT SELECT,INSERT,DELETE ON TABLE curriculum.refdata_new_parents TO fn_core_refdata;

--
-- Name: FUNCTION refdata_parent_is_new(p_table text, p_id uuid); Type: ACL; Schema: curriculum; Owner: fn_core_refdata
--

REVOKE ALL ON FUNCTION curriculum.refdata_parent_is_new(p_table text, p_id uuid) FROM PUBLIC;

--
-- Name: FUNCTION refdata_register_parent(); Type: ACL; Schema: curriculum; Owner: fn_core_refdata
--

REVOKE ALL ON FUNCTION curriculum.refdata_register_parent() FROM PUBLIC;

--
-- Name: FUNCTION refuse_late_child_row(); Type: ACL; Schema: curriculum; Owner: fn_core_refdata
--

REVOKE ALL ON FUNCTION curriculum.refuse_late_child_row() FROM PUBLIC;

--
-- Name: TABLE journal_lines; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.journal_lines TO app_api;
GRANT SELECT ON TABLE finance.journal_lines TO app_worker;
GRANT SELECT ON TABLE finance.journal_lines TO fn_finance_ledger;

--
-- Name: COLUMN journal_lines.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.journal_lines TO fn_finance_ledger;

--
-- Name: COLUMN journal_lines.entry_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(entry_id) ON TABLE finance.journal_lines TO fn_finance_ledger;

--
-- Name: COLUMN journal_lines.line_no; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(line_no) ON TABLE finance.journal_lines TO fn_finance_ledger;

--
-- Name: COLUMN journal_lines.account_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(account_id) ON TABLE finance.journal_lines TO fn_finance_ledger;

--
-- Name: COLUMN journal_lines.currency; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(currency) ON TABLE finance.journal_lines TO fn_finance_ledger;

--
-- Name: COLUMN journal_lines.amount_minor; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(amount_minor) ON TABLE finance.journal_lines TO fn_finance_ledger;

--
-- Name: COLUMN journal_lines.account_version; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(account_version) ON TABLE finance.journal_lines TO fn_finance_ledger;

--
-- Name: COLUMN journal_lines.memo_code; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(memo_code) ON TABLE finance.journal_lines TO fn_finance_ledger;

--
-- Name: TABLE ledger_accounts; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.ledger_accounts TO app_api;
GRANT SELECT ON TABLE finance.ledger_accounts TO app_worker;
GRANT SELECT ON TABLE finance.ledger_accounts TO fn_finance_ledger;

--
-- Name: COLUMN ledger_accounts.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.ledger_accounts TO fn_finance_ledger;

--
-- Name: COLUMN ledger_accounts.code; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(code) ON TABLE finance.ledger_accounts TO fn_finance_ledger;

--
-- Name: COLUMN ledger_accounts.name; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(name) ON TABLE finance.ledger_accounts TO fn_finance_ledger;

--
-- Name: COLUMN ledger_accounts.type; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(type) ON TABLE finance.ledger_accounts TO fn_finance_ledger;

--
-- Name: COLUMN ledger_accounts.currency; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(currency) ON TABLE finance.ledger_accounts TO fn_finance_ledger;

--
-- Name: COLUMN ledger_accounts.holder_type; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(holder_type) ON TABLE finance.ledger_accounts TO fn_finance_ledger;

--
-- Name: COLUMN ledger_accounts.holder_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(holder_id) ON TABLE finance.ledger_accounts TO fn_finance_ledger;

--
-- Name: COLUMN ledger_accounts.normal_side; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(normal_side) ON TABLE finance.ledger_accounts TO fn_finance_ledger;

--
-- Name: COLUMN ledger_accounts.enforce_balance; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(enforce_balance) ON TABLE finance.ledger_accounts TO fn_finance_ledger;

--
-- Name: FUNCTION billing_entry_accounts_valid(p_tenant_id uuid, p_entry_id uuid, p_student uuid, p_receivable_sign integer); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.billing_entry_accounts_valid(p_tenant_id uuid, p_entry_id uuid, p_student uuid, p_receivable_sign integer) FROM PUBLIC;
GRANT ALL ON FUNCTION finance.billing_entry_accounts_valid(p_tenant_id uuid, p_entry_id uuid, p_student uuid, p_receivable_sign integer) TO app_api;

--
-- Name: TABLE credit_notes; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.credit_notes TO app_api;

--
-- Name: COLUMN credit_notes.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.credit_notes TO app_api;

--
-- Name: COLUMN credit_notes.invoice_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(invoice_id) ON TABLE finance.credit_notes TO app_api;

--
-- Name: COLUMN credit_notes.credit_note_number; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(credit_note_number) ON TABLE finance.credit_notes TO app_api;

--
-- Name: COLUMN credit_notes.reason_code; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(reason_code) ON TABLE finance.credit_notes TO app_api;

--
-- Name: COLUMN credit_notes.status; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(status) ON TABLE finance.credit_notes TO app_api;

--
-- Name: COLUMN credit_notes.issued_on; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(issued_on) ON TABLE finance.credit_notes TO app_api;

--
-- Name: COLUMN credit_notes.journal_entry_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(journal_entry_id) ON TABLE finance.credit_notes TO app_api;

--
-- Name: FUNCTION check_credit_note_issue(p_new finance.credit_notes); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.check_credit_note_issue(p_new finance.credit_notes) FROM PUBLIC;
GRANT ALL ON FUNCTION finance.check_credit_note_issue(p_new finance.credit_notes) TO app_api;

--
-- Name: TABLE invoices; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.invoices TO app_api;

--
-- Name: COLUMN invoices.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.invoices TO app_api;

--
-- Name: COLUMN invoices.invoice_number; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(invoice_number) ON TABLE finance.invoices TO app_api;

--
-- Name: COLUMN invoices.bill_to_person_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(bill_to_person_id) ON TABLE finance.invoices TO app_api;

--
-- Name: COLUMN invoices.fee_tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(fee_tenant_id) ON TABLE finance.invoices TO app_api;

--
-- Name: COLUMN invoices.fee_schedule_version_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(fee_schedule_version_id) ON TABLE finance.invoices TO app_api;

--
-- Name: COLUMN invoices.currency; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(currency) ON TABLE finance.invoices TO app_api;

--
-- Name: COLUMN invoices.installment_plan_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(installment_plan_id) ON TABLE finance.invoices TO app_api;

--
-- Name: COLUMN invoices.due_on; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(due_on),UPDATE(due_on) ON TABLE finance.invoices TO app_api;

--
-- Name: COLUMN invoices.status; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(status) ON TABLE finance.invoices TO app_api;

--
-- Name: COLUMN invoices.tax_rounding_scope; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(tax_rounding_scope) ON TABLE finance.invoices TO app_api;

--
-- Name: COLUMN invoices.tax_rounding_mode; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(tax_rounding_mode) ON TABLE finance.invoices TO app_api;

--
-- Name: COLUMN invoices.issued_on; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(issued_on) ON TABLE finance.invoices TO app_api;

--
-- Name: COLUMN invoices.journal_entry_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(journal_entry_id) ON TABLE finance.invoices TO app_api;

--
-- Name: FUNCTION check_invoice_issue(p_new finance.invoices); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.check_invoice_issue(p_new finance.invoices) FROM PUBLIC;
GRANT ALL ON FUNCTION finance.check_invoice_issue(p_new finance.invoices) TO app_api;

--
-- Name: FUNCTION check_journal_entry_insert(); Type: ACL; Schema: finance; Owner: fn_finance_ledger
--

REVOKE ALL ON FUNCTION finance.check_journal_entry_insert() FROM PUBLIC;

--
-- Name: FUNCTION divide_rounded(p_numerator numeric, p_denominator numeric, p_mode text); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.divide_rounded(p_numerator numeric, p_denominator numeric, p_mode text) FROM PUBLIC;
GRANT ALL ON FUNCTION finance.divide_rounded(p_numerator numeric, p_denominator numeric, p_mode text) TO app_api;

--
-- Name: FUNCTION document_actor(); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.document_actor() FROM PUBLIC;
GRANT ALL ON FUNCTION finance.document_actor() TO app_api;

--
-- Name: FUNCTION entry_balanced(); Type: ACL; Schema: finance; Owner: fn_finance_ledger
--

REVOKE ALL ON FUNCTION finance.entry_balanced() FROM PUBLIC;

--
-- Name: FUNCTION entry_has_lines(); Type: ACL; Schema: finance; Owner: fn_finance_ledger
--

REVOKE ALL ON FUNCTION finance.entry_has_lines() FROM PUBLIC;

--
-- Name: FUNCTION guard_account_balance_change(); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.guard_account_balance_change() FROM PUBLIC;

--
-- Name: FUNCTION guard_accounting_period_change(); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.guard_accounting_period_change() FROM PUBLIC;

--
-- Name: FUNCTION guard_credit_note_change(); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.guard_credit_note_change() FROM PUBLIC;

--
-- Name: FUNCTION guard_credit_note_content(); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.guard_credit_note_content() FROM PUBLIC;

--
-- Name: FUNCTION guard_document_series_change(); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.guard_document_series_change() FROM PUBLIC;

--
-- Name: FUNCTION guard_fee_schedule_insert(); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.guard_fee_schedule_insert() FROM PUBLIC;

--
-- Name: FUNCTION guard_fee_version_change(); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.guard_fee_version_change() FROM PUBLIC;

--
-- Name: FUNCTION guard_fee_version_content(); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.guard_fee_version_content() FROM PUBLIC;

--
-- Name: FUNCTION guard_invoice_change(); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.guard_invoice_change() FROM PUBLIC;

--
-- Name: FUNCTION guard_invoice_content(); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.guard_invoice_content() FROM PUBLIC;

--
-- Name: FUNCTION guard_ledger_account_change(); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.guard_ledger_account_change() FROM PUBLIC;

--
-- Name: FUNCTION guard_student_award_change(); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.guard_student_award_change() FROM PUBLIC;

--
-- Name: TABLE invoice_line_taxes; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.invoice_line_taxes TO app_api;

--
-- Name: COLUMN invoice_line_taxes.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.invoice_line_taxes TO app_api;

--
-- Name: COLUMN invoice_line_taxes.invoice_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(invoice_id) ON TABLE finance.invoice_line_taxes TO app_api;

--
-- Name: COLUMN invoice_line_taxes.line_no; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(line_no) ON TABLE finance.invoice_line_taxes TO app_api;

--
-- Name: COLUMN invoice_line_taxes.tax_rate_version_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tax_rate_version_id) ON TABLE finance.invoice_line_taxes TO app_api;

--
-- Name: COLUMN invoice_line_taxes.rate_bp; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(rate_bp) ON TABLE finance.invoice_line_taxes TO app_api;

--
-- Name: COLUMN invoice_line_taxes.rounding_scope; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(rounding_scope) ON TABLE finance.invoice_line_taxes TO app_api;

--
-- Name: COLUMN invoice_line_taxes.rounding_mode; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(rounding_mode) ON TABLE finance.invoice_line_taxes TO app_api;

--
-- Name: COLUMN invoice_line_taxes.base_minor; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(base_minor) ON TABLE finance.invoice_line_taxes TO app_api;

--
-- Name: COLUMN invoice_line_taxes.tax_minor; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tax_minor) ON TABLE finance.invoice_line_taxes TO app_api;

--
-- Name: TABLE invoice_lines; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.invoice_lines TO app_api;

--
-- Name: COLUMN invoice_lines.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.invoice_lines TO app_api;

--
-- Name: COLUMN invoice_lines.invoice_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(invoice_id) ON TABLE finance.invoice_lines TO app_api;

--
-- Name: COLUMN invoice_lines.line_no; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(line_no) ON TABLE finance.invoice_lines TO app_api;

--
-- Name: COLUMN invoice_lines.fee_tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(fee_tenant_id) ON TABLE finance.invoice_lines TO app_api;

--
-- Name: COLUMN invoice_lines.fee_schedule_version_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(fee_schedule_version_id) ON TABLE finance.invoice_lines TO app_api;

--
-- Name: COLUMN invoice_lines.fee_item_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(fee_item_id) ON TABLE finance.invoice_lines TO app_api;

--
-- Name: COLUMN invoice_lines.fee_kind; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(fee_kind) ON TABLE finance.invoice_lines TO app_api;

--
-- Name: COLUMN invoice_lines.description; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(description) ON TABLE finance.invoice_lines TO app_api;

--
-- Name: COLUMN invoice_lines.quantity; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(quantity) ON TABLE finance.invoice_lines TO app_api;

--
-- Name: COLUMN invoice_lines.unit_amount_minor; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(unit_amount_minor) ON TABLE finance.invoice_lines TO app_api;

--
-- Name: COLUMN invoice_lines.discount_minor; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(discount_minor) ON TABLE finance.invoice_lines TO app_api;

--
-- Name: COLUMN invoice_lines.student_award_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(student_award_id) ON TABLE finance.invoice_lines TO app_api;

--
-- Name: COLUMN invoice_lines.amount_minor; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(amount_minor) ON TABLE finance.invoice_lines TO app_api;

--
-- Name: COLUMN invoice_lines.tax_code_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tax_code_id) ON TABLE finance.invoice_lines TO app_api;

--
-- Name: FUNCTION invoice_total_minor(p_tenant_id uuid, p_invoice_id uuid); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.invoice_total_minor(p_tenant_id uuid, p_invoice_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION finance.invoice_total_minor(p_tenant_id uuid, p_invoice_id uuid) TO app_api;

--
-- Name: FUNCTION ledger_actor(OUT actor_type text, OUT actor_id uuid); Type: ACL; Schema: finance; Owner: fn_finance_ledger
--

REVOKE ALL ON FUNCTION finance.ledger_actor(OUT actor_type text, OUT actor_id uuid) FROM PUBLIC;

--
-- Name: FUNCTION lines_same_tx(); Type: ACL; Schema: finance; Owner: fn_finance_ledger
--

REVOKE ALL ON FUNCTION finance.lines_same_tx() FROM PUBLIC;

--
-- Name: FUNCTION lock_book_periods(p_tenant_id uuid); Type: ACL; Schema: finance; Owner: fn_finance_ledger
--

REVOKE ALL ON FUNCTION finance.lock_book_periods(p_tenant_id uuid) FROM PUBLIC;

--
-- Name: TABLE document_series; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.document_series TO app_api;
GRANT SELECT ON TABLE finance.document_series TO app_worker;

--
-- Name: COLUMN document_series.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.document_series TO app_api;
GRANT INSERT(tenant_id) ON TABLE finance.document_series TO app_worker;

--
-- Name: COLUMN document_series.series_code; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(series_code) ON TABLE finance.document_series TO app_api;
GRANT INSERT(series_code) ON TABLE finance.document_series TO app_worker;

--
-- Name: COLUMN document_series.period_year; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(period_year) ON TABLE finance.document_series TO app_api;
GRANT INSERT(period_year) ON TABLE finance.document_series TO app_worker;

--
-- Name: COLUMN document_series.next_value; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(next_value),UPDATE(next_value) ON TABLE finance.document_series TO app_api;
GRANT INSERT(next_value),UPDATE(next_value) ON TABLE finance.document_series TO app_worker;

--
-- Name: COLUMN document_series.updated_at; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(updated_at) ON TABLE finance.document_series TO app_api;
GRANT UPDATE(updated_at) ON TABLE finance.document_series TO app_worker;

--
-- Name: FUNCTION number_is_allocated(p_tenant_id uuid, p_series_code text, p_prefix text, p_number text, p_issued_on date); Type: ACL; Schema: finance; Owner: app_migrator
--

REVOKE ALL ON FUNCTION finance.number_is_allocated(p_tenant_id uuid, p_series_code text, p_prefix text, p_number text, p_issued_on date) FROM PUBLIC;
GRANT ALL ON FUNCTION finance.number_is_allocated(p_tenant_id uuid, p_series_code text, p_prefix text, p_number text, p_issued_on date) TO app_api;

--
-- Name: FUNCTION open_accounting_period(p_tenant_id uuid, p_period_start date, p_period_end date, p_correlation_id uuid); Type: ACL; Schema: finance; Owner: fn_finance_ledger
--

REVOKE ALL ON FUNCTION finance.open_accounting_period(p_tenant_id uuid, p_period_start date, p_period_end date, p_correlation_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION finance.open_accounting_period(p_tenant_id uuid, p_period_start date, p_period_end date, p_correlation_id uuid) TO app_api;
GRANT ALL ON FUNCTION finance.open_accounting_period(p_tenant_id uuid, p_period_start date, p_period_end date, p_correlation_id uuid) TO app_worker;

--
-- Name: FUNCTION open_ledger_account(p_tenant_id uuid, p_code text, p_name text, p_type text, p_currency text, p_normal_side text, p_holder_type text, p_holder_id uuid, p_enforce_balance boolean, p_correlation_id uuid); Type: ACL; Schema: finance; Owner: fn_finance_ledger
--

REVOKE ALL ON FUNCTION finance.open_ledger_account(p_tenant_id uuid, p_code text, p_name text, p_type text, p_currency text, p_normal_side text, p_holder_type text, p_holder_id uuid, p_enforce_balance boolean, p_correlation_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION finance.open_ledger_account(p_tenant_id uuid, p_code text, p_name text, p_type text, p_currency text, p_normal_side text, p_holder_type text, p_holder_id uuid, p_enforce_balance boolean, p_correlation_id uuid) TO app_api;
GRANT ALL ON FUNCTION finance.open_ledger_account(p_tenant_id uuid, p_code text, p_name text, p_type text, p_currency text, p_normal_side text, p_holder_type text, p_holder_id uuid, p_enforce_balance boolean, p_correlation_id uuid) TO app_worker;

--
-- Name: FUNCTION post_journal_entry(p_tenant_id uuid, p_idempotency_key text, p_effective_on date, p_kind text, p_description text, p_source_module text, p_source_type text, p_source_id uuid, p_line_accounts uuid[], p_line_currencies text[], p_line_amounts bigint[], p_line_memo_codes text[], p_correlation_id uuid); Type: ACL; Schema: finance; Owner: fn_finance_ledger
--

REVOKE ALL ON FUNCTION finance.post_journal_entry(p_tenant_id uuid, p_idempotency_key text, p_effective_on date, p_kind text, p_description text, p_source_module text, p_source_type text, p_source_id uuid, p_line_accounts uuid[], p_line_currencies text[], p_line_amounts bigint[], p_line_memo_codes text[], p_correlation_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION finance.post_journal_entry(p_tenant_id uuid, p_idempotency_key text, p_effective_on date, p_kind text, p_description text, p_source_module text, p_source_type text, p_source_id uuid, p_line_accounts uuid[], p_line_currencies text[], p_line_amounts bigint[], p_line_memo_codes text[], p_correlation_id uuid) TO app_api;
GRANT ALL ON FUNCTION finance.post_journal_entry(p_tenant_id uuid, p_idempotency_key text, p_effective_on date, p_kind text, p_description text, p_source_module text, p_source_type text, p_source_id uuid, p_line_accounts uuid[], p_line_currencies text[], p_line_amounts bigint[], p_line_memo_codes text[], p_correlation_id uuid) TO app_worker;

--
-- Name: FUNCTION purge_expired_idempotency_keys(p_limit integer); Type: ACL; Schema: finance; Owner: fn_finance_retention
--

REVOKE ALL ON FUNCTION finance.purge_expired_idempotency_keys(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION finance.purge_expired_idempotency_keys(p_limit integer) TO app_worker;

--
-- Name: FUNCTION record_document_status(); Type: ACL; Schema: finance; Owner: fn_finance_ledger
--

REVOKE ALL ON FUNCTION finance.record_document_status() FROM PUBLIC;

--
-- Name: FUNCTION require_book_in_scope(p_tenant_id uuid); Type: ACL; Schema: finance; Owner: fn_finance_ledger
--

REVOKE ALL ON FUNCTION finance.require_book_in_scope(p_tenant_id uuid) FROM PUBLIC;

--
-- Name: FUNCTION reverse_journal_entry(p_tenant_id uuid, p_entry_id uuid, p_idempotency_key text, p_effective_on date, p_reason_code text, p_correlation_id uuid); Type: ACL; Schema: finance; Owner: fn_finance_ledger
--

REVOKE ALL ON FUNCTION finance.reverse_journal_entry(p_tenant_id uuid, p_entry_id uuid, p_idempotency_key text, p_effective_on date, p_reason_code text, p_correlation_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION finance.reverse_journal_entry(p_tenant_id uuid, p_entry_id uuid, p_idempotency_key text, p_effective_on date, p_reason_code text, p_correlation_id uuid) TO app_api;
GRANT ALL ON FUNCTION finance.reverse_journal_entry(p_tenant_id uuid, p_entry_id uuid, p_idempotency_key text, p_effective_on date, p_reason_code text, p_correlation_id uuid) TO app_worker;

--
-- Name: FUNCTION set_accounting_period_status(p_tenant_id uuid, p_period_id uuid, p_status text, p_reason_code text, p_correlation_id uuid); Type: ACL; Schema: finance; Owner: fn_finance_ledger
--

REVOKE ALL ON FUNCTION finance.set_accounting_period_status(p_tenant_id uuid, p_period_id uuid, p_status text, p_reason_code text, p_correlation_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION finance.set_accounting_period_status(p_tenant_id uuid, p_period_id uuid, p_status text, p_reason_code text, p_correlation_id uuid) TO app_api;
GRANT ALL ON FUNCTION finance.set_accounting_period_status(p_tenant_id uuid, p_period_id uuid, p_status text, p_reason_code text, p_correlation_id uuid) TO app_worker;

--
-- Name: FUNCTION write_journal_entry(p_tenant_id uuid, p_idempotency_key text, p_effective_on date, p_kind text, p_description text, p_reason_code text, p_source_module text, p_source_type text, p_source_id uuid, p_reverses_entry_id uuid, p_line_accounts uuid[], p_line_currencies text[], p_line_amounts bigint[], p_line_memo_codes text[], p_correlation_id uuid); Type: ACL; Schema: finance; Owner: fn_finance_ledger
--

REVOKE ALL ON FUNCTION finance.write_journal_entry(p_tenant_id uuid, p_idempotency_key text, p_effective_on date, p_kind text, p_description text, p_reason_code text, p_source_module text, p_source_type text, p_source_id uuid, p_reverses_entry_id uuid, p_line_accounts uuid[], p_line_currencies text[], p_line_amounts bigint[], p_line_memo_codes text[], p_correlation_id uuid) FROM PUBLIC;

--
-- Name: FUNCTION write_ledger_audit(p_tenant_id uuid, p_action text, p_reason_code text, p_target_type text, p_target_id uuid, p_correlation_id uuid); Type: ACL; Schema: finance; Owner: fn_finance_ledger
--

REVOKE ALL ON FUNCTION finance.write_ledger_audit(p_tenant_id uuid, p_action text, p_reason_code text, p_target_type text, p_target_id uuid, p_correlation_id uuid) FROM PUBLIC;

--
-- Name: TABLE refdata_new_parents; Type: ACL; Schema: franchise; Owner: app_migrator
--

GRANT SELECT,INSERT,DELETE ON TABLE franchise.refdata_new_parents TO fn_core_refdata;

--
-- Name: FUNCTION refdata_parent_is_new(p_table text, p_id uuid); Type: ACL; Schema: franchise; Owner: fn_core_refdata
--

REVOKE ALL ON FUNCTION franchise.refdata_parent_is_new(p_table text, p_id uuid) FROM PUBLIC;

--
-- Name: FUNCTION refdata_register_parent(); Type: ACL; Schema: franchise; Owner: fn_core_refdata
--

REVOKE ALL ON FUNCTION franchise.refdata_register_parent() FROM PUBLIC;

--
-- Name: FUNCTION refuse_late_child_row(); Type: ACL; Schema: franchise; Owner: fn_core_refdata
--

REVOKE ALL ON FUNCTION franchise.refuse_late_child_row() FROM PUBLIC;

--
-- Name: FUNCTION check_delivery_change(); Type: ACL; Schema: notifications; Owner: app_migrator
--

REVOKE ALL ON FUNCTION notifications.check_delivery_change() FROM PUBLIC;

--
-- Name: FUNCTION maintain_partitions(); Type: ACL; Schema: notifications; Owner: app_migrator
--

REVOKE ALL ON FUNCTION notifications.maintain_partitions() FROM PUBLIC;

--
-- Name: FUNCTION purge_expired_delivery_keys(p_limit integer); Type: ACL; Schema: notifications; Owner: fn_notifications_retention
--

REVOKE ALL ON FUNCTION notifications.purge_expired_delivery_keys(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION notifications.purge_expired_delivery_keys(p_limit integer) TO app_worker;

--
-- Name: TABLE refdata_new_parents; Type: ACL; Schema: privacy; Owner: app_migrator
--

GRANT SELECT,INSERT,DELETE ON TABLE privacy.refdata_new_parents TO fn_core_refdata;

--
-- Name: FUNCTION refdata_parent_is_new(p_table text, p_id uuid); Type: ACL; Schema: privacy; Owner: fn_core_refdata
--

REVOKE ALL ON FUNCTION privacy.refdata_parent_is_new(p_table text, p_id uuid) FROM PUBLIC;

--
-- Name: FUNCTION refdata_register_parent(); Type: ACL; Schema: privacy; Owner: fn_core_refdata
--

REVOKE ALL ON FUNCTION privacy.refdata_register_parent() FROM PUBLIC;

--
-- Name: FUNCTION refuse_late_child_row(); Type: ACL; Schema: privacy; Owner: fn_core_refdata
--

REVOKE ALL ON FUNCTION privacy.refuse_late_child_row() FROM PUBLIC;

--
-- Name: TABLE chain_entries; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT SELECT,INSERT ON TABLE audit.chain_entries TO app_audit_sealer;
GRANT SELECT ON TABLE audit.chain_entries TO app_audit_reader;

--
-- Name: TABLE detail_schemas; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT SELECT ON TABLE audit.detail_schemas TO app_api;
GRANT SELECT ON TABLE audit.detail_schemas TO app_api_hq;
GRANT SELECT ON TABLE audit.detail_schemas TO app_worker;
GRANT SELECT ON TABLE audit.detail_schemas TO app_audit_sealer;
GRANT SELECT ON TABLE audit.detail_schemas TO app_audit_reader;
GRANT SELECT ON TABLE audit.detail_schemas TO fn_core_tenancy;

--
-- Name: TABLE events; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT SELECT ON TABLE audit.events TO app_audit_sealer;
GRANT SELECT ON TABLE audit.events TO app_audit_reader;

--
-- Name: COLUMN events.tenant_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE audit.events TO app_api;
GRANT INSERT(tenant_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(tenant_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(tenant_id) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(tenant_id) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(tenant_id) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(tenant_id) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(tenant_id) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(tenant_id) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(tenant_id) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.occurred_at; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(occurred_at) ON TABLE audit.events TO app_api;
GRANT INSERT(occurred_at) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(occurred_at) ON TABLE audit.events TO app_worker;
GRANT INSERT(occurred_at) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(occurred_at) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(occurred_at) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(occurred_at) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(occurred_at) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(occurred_at) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(occurred_at) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.schema_version; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(schema_version) ON TABLE audit.events TO app_api;
GRANT INSERT(schema_version) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(schema_version) ON TABLE audit.events TO app_worker;
GRANT INSERT(schema_version) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(schema_version) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(schema_version) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(schema_version) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(schema_version) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(schema_version) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(schema_version) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.category; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(category) ON TABLE audit.events TO app_api;
GRANT INSERT(category) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(category) ON TABLE audit.events TO app_worker;
GRANT INSERT(category) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(category) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(category) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(category) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(category) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(category) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(category) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.action; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(action) ON TABLE audit.events TO app_api;
GRANT INSERT(action) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(action) ON TABLE audit.events TO app_worker;
GRANT INSERT(action) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(action) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(action) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(action) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(action) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(action) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(action) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.outcome; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(outcome) ON TABLE audit.events TO app_api;
GRANT INSERT(outcome) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(outcome) ON TABLE audit.events TO app_worker;
GRANT INSERT(outcome) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(outcome) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(outcome) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(outcome) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(outcome) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(outcome) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(outcome) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.reason_code; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(reason_code) ON TABLE audit.events TO app_api;
GRANT INSERT(reason_code) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(reason_code) ON TABLE audit.events TO app_worker;
GRANT INSERT(reason_code) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(reason_code) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(reason_code) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(reason_code) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(reason_code) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(reason_code) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(reason_code) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.severity; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(severity) ON TABLE audit.events TO app_api;
GRANT INSERT(severity) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(severity) ON TABLE audit.events TO app_worker;
GRANT INSERT(severity) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(severity) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(severity) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(severity) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(severity) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(severity) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(severity) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.actor_type; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(actor_type) ON TABLE audit.events TO app_api;
GRANT INSERT(actor_type) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(actor_type) ON TABLE audit.events TO app_worker;
GRANT INSERT(actor_type) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(actor_type) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(actor_type) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(actor_type) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(actor_type) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(actor_type) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(actor_type) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.actor_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(actor_id) ON TABLE audit.events TO app_api;
GRANT INSERT(actor_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(actor_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(actor_id) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(actor_id) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(actor_id) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(actor_id) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(actor_id) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(actor_id) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(actor_id) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.actor_session_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(actor_session_id) ON TABLE audit.events TO app_api;
GRANT INSERT(actor_session_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(actor_session_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(actor_session_id) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(actor_session_id) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(actor_session_id) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(actor_session_id) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(actor_session_id) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(actor_session_id) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(actor_session_id) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.auth_method; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(auth_method) ON TABLE audit.events TO app_api;
GRANT INSERT(auth_method) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(auth_method) ON TABLE audit.events TO app_worker;
GRANT INSERT(auth_method) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(auth_method) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(auth_method) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(auth_method) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(auth_method) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(auth_method) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(auth_method) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.mfa_level; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(mfa_level) ON TABLE audit.events TO app_api;
GRANT INSERT(mfa_level) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(mfa_level) ON TABLE audit.events TO app_worker;
GRANT INSERT(mfa_level) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(mfa_level) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(mfa_level) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(mfa_level) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(mfa_level) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(mfa_level) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(mfa_level) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.role_grant_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(role_grant_id) ON TABLE audit.events TO app_api;
GRANT INSERT(role_grant_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(role_grant_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(role_grant_id) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(role_grant_id) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(role_grant_id) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(role_grant_id) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(role_grant_id) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(role_grant_id) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(role_grant_id) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.on_behalf_of_actor_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(on_behalf_of_actor_id) ON TABLE audit.events TO app_api;
GRANT INSERT(on_behalf_of_actor_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(on_behalf_of_actor_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(on_behalf_of_actor_id) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(on_behalf_of_actor_id) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(on_behalf_of_actor_id) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(on_behalf_of_actor_id) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(on_behalf_of_actor_id) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(on_behalf_of_actor_id) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(on_behalf_of_actor_id) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.agent_config_version_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(agent_config_version_id) ON TABLE audit.events TO app_api;
GRANT INSERT(agent_config_version_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(agent_config_version_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(agent_config_version_id) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(agent_config_version_id) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(agent_config_version_id) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(agent_config_version_id) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(agent_config_version_id) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(agent_config_version_id) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(agent_config_version_id) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.agent_run_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(agent_run_id) ON TABLE audit.events TO app_api;
GRANT INSERT(agent_run_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(agent_run_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(agent_run_id) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(agent_run_id) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(agent_run_id) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(agent_run_id) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(agent_run_id) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(agent_run_id) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(agent_run_id) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.target_type; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(target_type) ON TABLE audit.events TO app_api;
GRANT INSERT(target_type) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(target_type) ON TABLE audit.events TO app_worker;
GRANT INSERT(target_type) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(target_type) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(target_type) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(target_type) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(target_type) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(target_type) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(target_type) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.target_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(target_id) ON TABLE audit.events TO app_api;
GRANT INSERT(target_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(target_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(target_id) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(target_id) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(target_id) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(target_id) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(target_id) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(target_id) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(target_id) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.target_tenant_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(target_tenant_id) ON TABLE audit.events TO app_api;
GRANT INSERT(target_tenant_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(target_tenant_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(target_tenant_id) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(target_tenant_id) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(target_tenant_id) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(target_tenant_id) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(target_tenant_id) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(target_tenant_id) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(target_tenant_id) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.acting_scope_tenant_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(acting_scope_tenant_id) ON TABLE audit.events TO app_api;
GRANT INSERT(acting_scope_tenant_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(acting_scope_tenant_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(acting_scope_tenant_id) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(acting_scope_tenant_id) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(acting_scope_tenant_id) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(acting_scope_tenant_id) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(acting_scope_tenant_id) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(acting_scope_tenant_id) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(acting_scope_tenant_id) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.request_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(request_id) ON TABLE audit.events TO app_api;
GRANT INSERT(request_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(request_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(request_id) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(request_id) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(request_id) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(request_id) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(request_id) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(request_id) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(request_id) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.correlation_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(correlation_id) ON TABLE audit.events TO app_api;
GRANT INSERT(correlation_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(correlation_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(correlation_id) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(correlation_id) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(correlation_id) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(correlation_id) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(correlation_id) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(correlation_id) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(correlation_id) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.route; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(route) ON TABLE audit.events TO app_api;
GRANT INSERT(route) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(route) ON TABLE audit.events TO app_worker;
GRANT INSERT(route) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(route) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(route) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(route) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(route) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(route) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(route) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.context_key_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(context_key_id) ON TABLE audit.events TO app_api;
GRANT INSERT(context_key_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(context_key_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(context_key_id) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(context_key_id) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(context_key_id) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(context_key_id) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(context_key_id) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(context_key_id) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(context_key_id) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.src_ip_enc; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(src_ip_enc) ON TABLE audit.events TO app_api;
GRANT INSERT(src_ip_enc) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(src_ip_enc) ON TABLE audit.events TO app_worker;
GRANT INSERT(src_ip_enc) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(src_ip_enc) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(src_ip_enc) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(src_ip_enc) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(src_ip_enc) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(src_ip_enc) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(src_ip_enc) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.user_agent_enc; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(user_agent_enc) ON TABLE audit.events TO app_api;
GRANT INSERT(user_agent_enc) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(user_agent_enc) ON TABLE audit.events TO app_worker;
GRANT INSERT(user_agent_enc) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(user_agent_enc) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(user_agent_enc) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(user_agent_enc) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(user_agent_enc) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(user_agent_enc) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(user_agent_enc) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.subject_person_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(subject_person_id) ON TABLE audit.events TO app_api;
GRANT INSERT(subject_person_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(subject_person_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(subject_person_id) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(subject_person_id) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(subject_person_id) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(subject_person_id) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(subject_person_id) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(subject_person_id) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(subject_person_id) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.details_dek_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(details_dek_id) ON TABLE audit.events TO app_api;
GRANT INSERT(details_dek_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(details_dek_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(details_dek_id) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(details_dek_id) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(details_dek_id) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(details_dek_id) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(details_dek_id) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(details_dek_id) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(details_dek_id) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: COLUMN events.details; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(details) ON TABLE audit.events TO app_api;
GRANT INSERT(details) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(details) ON TABLE audit.events TO app_worker;
GRANT INSERT(details) ON TABLE audit.events TO fn_core_tenancy;
GRANT INSERT(details) ON TABLE audit.events TO fn_core_memberships;
GRANT INSERT(details) ON TABLE audit.events TO fn_core_person_links;
GRANT INSERT(details) ON TABLE audit.events TO fn_core_grants;
GRANT INSERT(details) ON TABLE audit.events TO fn_core_identity;
GRANT INSERT(details) ON TABLE audit.events TO fn_core_refdata;
GRANT INSERT(details) ON TABLE audit.events TO fn_finance_ledger;

--
-- Name: TABLE sealer_state; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT SELECT,INSERT,UPDATE ON TABLE audit.sealer_state TO app_audit_sealer;

--
-- Name: TABLE seals; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT SELECT,INSERT ON TABLE audit.seals TO app_audit_sealer;
GRANT SELECT ON TABLE audit.seals TO app_audit_reader;

--
-- Name: TABLE verifications; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT SELECT,INSERT ON TABLE audit.verifications TO app_audit_sealer;
GRANT SELECT ON TABLE audit.verifications TO app_audit_reader;

--
-- Name: TABLE country_policies; Type: ACL; Schema: compliance; Owner: app_migrator
--

GRANT SELECT ON TABLE compliance.country_policies TO app_api;
GRANT SELECT ON TABLE compliance.country_policies TO app_api_hq;
GRANT SELECT ON TABLE compliance.country_policies TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE compliance.country_policies TO app_refdata_sync;

--
-- Name: TABLE program_authorization_locations; Type: ACL; Schema: compliance; Owner: app_migrator
--

GRANT SELECT ON TABLE compliance.program_authorization_locations TO app_api;
GRANT SELECT ON TABLE compliance.program_authorization_locations TO app_api_hq;
GRANT SELECT ON TABLE compliance.program_authorization_locations TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE compliance.program_authorization_locations TO app_refdata_sync;

--
-- Name: TABLE program_authorizations; Type: ACL; Schema: compliance; Owner: app_migrator
--

GRANT SELECT ON TABLE compliance.program_authorizations TO app_api;
GRANT SELECT ON TABLE compliance.program_authorizations TO app_api_hq;
GRANT SELECT ON TABLE compliance.program_authorizations TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE compliance.program_authorizations TO app_refdata_sync;

--
-- Name: TABLE accounts; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.accounts TO app_api;
GRANT SELECT ON TABLE core.accounts TO app_api_hq;
GRANT INSERT ON TABLE core.accounts TO fn_core_memberships;
GRANT SELECT,INSERT ON TABLE core.accounts TO fn_core_identity;

--
-- Name: COLUMN accounts.status; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(status) ON TABLE core.accounts TO fn_core_identity;

--
-- Name: COLUMN accounts.tokens_revoked_before; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(tokens_revoked_before) ON TABLE core.accounts TO fn_core_identity;

--
-- Name: COLUMN accounts.row_version; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(row_version) ON TABLE core.accounts TO fn_core_identity;

--
-- Name: COLUMN accounts.updated_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(updated_at) ON TABLE core.accounts TO fn_core_identity;

--
-- Name: TABLE authz_sync_runs; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT,INSERT ON TABLE core.authz_sync_runs TO app_worker;

--
-- Name: TABLE files; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.files TO app_api;
GRANT SELECT ON TABLE core.files TO app_worker;

--
-- Name: COLUMN files.tenant_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE core.files TO app_api;

--
-- Name: COLUMN files.purpose; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(purpose) ON TABLE core.files TO app_api;

--
-- Name: COLUMN files.module; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(module) ON TABLE core.files TO app_api;

--
-- Name: COLUMN files.owner_person_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(owner_person_id) ON TABLE core.files TO app_api;

--
-- Name: COLUMN files.s3_version_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(s3_version_id) ON TABLE core.files TO app_worker;

--
-- Name: COLUMN files.sha256; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(sha256) ON TABLE core.files TO app_api;

--
-- Name: COLUMN files.size_bytes; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(size_bytes) ON TABLE core.files TO app_api;

--
-- Name: COLUMN files.content_type; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(content_type) ON TABLE core.files TO app_api;

--
-- Name: COLUMN files.classification; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(classification) ON TABLE core.files TO app_api;

--
-- Name: COLUMN files.retention_category; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(retention_category) ON TABLE core.files TO app_api;

--
-- Name: COLUMN files.status; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(status) ON TABLE core.files TO app_api;
GRANT UPDATE(status) ON TABLE core.files TO app_worker;

--
-- Name: COLUMN files.scan_status; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(scan_status) ON TABLE core.files TO app_worker;

--
-- Name: COLUMN files.rejection_reason; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(rejection_reason) ON TABLE core.files TO app_worker;

--
-- Name: COLUMN files.uploaded_by; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(uploaded_by) ON TABLE core.files TO app_api;

--
-- Name: COLUMN files.upload_expires_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(upload_expires_at) ON TABLE core.files TO app_api;

--
-- Name: COLUMN files.uploaded_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(uploaded_at) ON TABLE core.files TO app_api;

--
-- Name: COLUMN files.scanned_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(scanned_at) ON TABLE core.files TO app_worker;

--
-- Name: COLUMN files.row_version; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(row_version) ON TABLE core.files TO app_api;
GRANT UPDATE(row_version) ON TABLE core.files TO app_worker;

--
-- Name: COLUMN files.updated_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(updated_at) ON TABLE core.files TO app_api;
GRANT UPDATE(updated_at) ON TABLE core.files TO app_worker;

--
-- Name: TABLE idempotency_keys; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.idempotency_keys TO app_api;
GRANT SELECT ON TABLE core.idempotency_keys TO app_api_hq;
GRANT SELECT,DELETE ON TABLE core.idempotency_keys TO fn_core_idempotency;

--
-- Name: COLUMN idempotency_keys.tenant_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE core.idempotency_keys TO app_api;
GRANT INSERT(tenant_id) ON TABLE core.idempotency_keys TO app_api_hq;

--
-- Name: COLUMN idempotency_keys.principal_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(principal_id) ON TABLE core.idempotency_keys TO app_api;
GRANT INSERT(principal_id) ON TABLE core.idempotency_keys TO app_api_hq;

--
-- Name: COLUMN idempotency_keys.key; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(key) ON TABLE core.idempotency_keys TO app_api;
GRANT INSERT(key) ON TABLE core.idempotency_keys TO app_api_hq;

--
-- Name: COLUMN idempotency_keys.route; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(route) ON TABLE core.idempotency_keys TO app_api;
GRANT INSERT(route) ON TABLE core.idempotency_keys TO app_api_hq;

--
-- Name: COLUMN idempotency_keys.request_hash; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(request_hash) ON TABLE core.idempotency_keys TO app_api;
GRANT INSERT(request_hash) ON TABLE core.idempotency_keys TO app_api_hq;

--
-- Name: COLUMN idempotency_keys.status_code; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(status_code) ON TABLE core.idempotency_keys TO app_api;
GRANT INSERT(status_code) ON TABLE core.idempotency_keys TO app_api_hq;

--
-- Name: COLUMN idempotency_keys.resource_type; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(resource_type) ON TABLE core.idempotency_keys TO app_api;
GRANT INSERT(resource_type) ON TABLE core.idempotency_keys TO app_api_hq;

--
-- Name: COLUMN idempotency_keys.resource_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(resource_id) ON TABLE core.idempotency_keys TO app_api;
GRANT INSERT(resource_id) ON TABLE core.idempotency_keys TO app_api_hq;

--
-- Name: TABLE invitations; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.invitations TO app_api;
GRANT SELECT ON TABLE core.invitations TO app_api_hq;
GRANT SELECT,INSERT ON TABLE core.invitations TO fn_core_memberships;

--
-- Name: COLUMN invitations.tenant_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(tenant_id) ON TABLE core.invitations TO fn_core_person_links;

--
-- Name: COLUMN invitations.id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(id) ON TABLE core.invitations TO fn_core_person_links;

--
-- Name: COLUMN invitations.status; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(status) ON TABLE core.invitations TO fn_core_memberships;

--
-- Name: COLUMN invitations.accepted_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(accepted_at) ON TABLE core.invitations TO fn_core_memberships;

--
-- Name: COLUMN invitations.accepted_person_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(accepted_person_id) ON TABLE core.invitations TO fn_core_memberships;
GRANT SELECT(accepted_person_id) ON TABLE core.invitations TO fn_core_person_links;

--
-- Name: COLUMN invitations.row_version; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(row_version) ON TABLE core.invitations TO fn_core_memberships;

--
-- Name: COLUMN invitations.updated_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(updated_at) ON TABLE core.invitations TO fn_core_memberships;

--
-- Name: TABLE offboarding_requests; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT,INSERT ON TABLE core.offboarding_requests TO fn_core_identity;

--
-- Name: COLUMN offboarding_requests.status; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(status) ON TABLE core.offboarding_requests TO fn_core_identity;

--
-- Name: COLUMN offboarding_requests.consumed_xid; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(consumed_xid) ON TABLE core.offboarding_requests TO fn_core_identity;

--
-- Name: COLUMN offboarding_requests.consumed_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(consumed_at) ON TABLE core.offboarding_requests TO fn_core_identity;

--
-- Name: COLUMN offboarding_requests.published_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(published_at) ON TABLE core.offboarding_requests TO fn_core_identity;

--
-- Name: TABLE outbox; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.outbox TO app_outbox_relay;

--
-- Name: COLUMN outbox.tenant_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE core.outbox TO app_api;
GRANT INSERT(tenant_id) ON TABLE core.outbox TO app_api_hq;
GRANT INSERT(tenant_id) ON TABLE core.outbox TO app_worker;
GRANT INSERT(tenant_id) ON TABLE core.outbox TO fn_core_tenancy;
GRANT INSERT(tenant_id) ON TABLE core.outbox TO fn_core_memberships;
GRANT INSERT(tenant_id) ON TABLE core.outbox TO fn_core_grants;
GRANT INSERT(tenant_id) ON TABLE core.outbox TO fn_core_identity;

--
-- Name: COLUMN outbox.actor_type; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(actor_type) ON TABLE core.outbox TO app_api;
GRANT INSERT(actor_type) ON TABLE core.outbox TO app_api_hq;
GRANT INSERT(actor_type) ON TABLE core.outbox TO app_worker;
GRANT INSERT(actor_type) ON TABLE core.outbox TO fn_core_tenancy;
GRANT INSERT(actor_type) ON TABLE core.outbox TO fn_core_memberships;
GRANT INSERT(actor_type) ON TABLE core.outbox TO fn_core_grants;
GRANT INSERT(actor_type) ON TABLE core.outbox TO fn_core_identity;

--
-- Name: COLUMN outbox.actor_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(actor_id) ON TABLE core.outbox TO app_api;
GRANT INSERT(actor_id) ON TABLE core.outbox TO app_api_hq;
GRANT INSERT(actor_id) ON TABLE core.outbox TO app_worker;
GRANT INSERT(actor_id) ON TABLE core.outbox TO fn_core_tenancy;
GRANT INSERT(actor_id) ON TABLE core.outbox TO fn_core_memberships;
GRANT INSERT(actor_id) ON TABLE core.outbox TO fn_core_grants;
GRANT INSERT(actor_id) ON TABLE core.outbox TO fn_core_identity;

--
-- Name: COLUMN outbox.event_type; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(event_type) ON TABLE core.outbox TO app_api;
GRANT INSERT(event_type) ON TABLE core.outbox TO app_api_hq;
GRANT INSERT(event_type) ON TABLE core.outbox TO app_worker;
GRANT INSERT(event_type) ON TABLE core.outbox TO fn_core_tenancy;
GRANT INSERT(event_type) ON TABLE core.outbox TO fn_core_memberships;
GRANT INSERT(event_type) ON TABLE core.outbox TO fn_core_grants;
GRANT INSERT(event_type) ON TABLE core.outbox TO fn_core_identity;

--
-- Name: COLUMN outbox.schema_version; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(schema_version) ON TABLE core.outbox TO app_api;
GRANT INSERT(schema_version) ON TABLE core.outbox TO app_api_hq;
GRANT INSERT(schema_version) ON TABLE core.outbox TO app_worker;
GRANT INSERT(schema_version) ON TABLE core.outbox TO fn_core_tenancy;
GRANT INSERT(schema_version) ON TABLE core.outbox TO fn_core_memberships;
GRANT INSERT(schema_version) ON TABLE core.outbox TO fn_core_grants;
GRANT INSERT(schema_version) ON TABLE core.outbox TO fn_core_identity;

--
-- Name: COLUMN outbox.aggregate_type; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(aggregate_type) ON TABLE core.outbox TO app_api;
GRANT INSERT(aggregate_type) ON TABLE core.outbox TO app_api_hq;
GRANT INSERT(aggregate_type) ON TABLE core.outbox TO app_worker;
GRANT INSERT(aggregate_type) ON TABLE core.outbox TO fn_core_tenancy;
GRANT INSERT(aggregate_type) ON TABLE core.outbox TO fn_core_memberships;
GRANT INSERT(aggregate_type) ON TABLE core.outbox TO fn_core_grants;
GRANT INSERT(aggregate_type) ON TABLE core.outbox TO fn_core_identity;

--
-- Name: COLUMN outbox.aggregate_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(aggregate_id) ON TABLE core.outbox TO app_api;
GRANT INSERT(aggregate_id) ON TABLE core.outbox TO app_api_hq;
GRANT INSERT(aggregate_id) ON TABLE core.outbox TO app_worker;
GRANT INSERT(aggregate_id) ON TABLE core.outbox TO fn_core_tenancy;
GRANT INSERT(aggregate_id) ON TABLE core.outbox TO fn_core_memberships;
GRANT INSERT(aggregate_id) ON TABLE core.outbox TO fn_core_grants;
GRANT INSERT(aggregate_id) ON TABLE core.outbox TO fn_core_identity;

--
-- Name: COLUMN outbox.payload; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(payload) ON TABLE core.outbox TO app_api;
GRANT INSERT(payload) ON TABLE core.outbox TO app_api_hq;
GRANT INSERT(payload) ON TABLE core.outbox TO app_worker;
GRANT INSERT(payload) ON TABLE core.outbox TO fn_core_tenancy;
GRANT INSERT(payload) ON TABLE core.outbox TO fn_core_memberships;
GRANT INSERT(payload) ON TABLE core.outbox TO fn_core_grants;
GRANT INSERT(payload) ON TABLE core.outbox TO fn_core_identity;

--
-- Name: COLUMN outbox.correlation_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(correlation_id) ON TABLE core.outbox TO app_api;
GRANT INSERT(correlation_id) ON TABLE core.outbox TO app_api_hq;
GRANT INSERT(correlation_id) ON TABLE core.outbox TO app_worker;
GRANT INSERT(correlation_id) ON TABLE core.outbox TO fn_core_tenancy;
GRANT INSERT(correlation_id) ON TABLE core.outbox TO fn_core_memberships;
GRANT INSERT(correlation_id) ON TABLE core.outbox TO fn_core_grants;
GRANT INSERT(correlation_id) ON TABLE core.outbox TO fn_core_identity;

--
-- Name: TABLE outbox_relay_state; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT,INSERT,UPDATE ON TABLE core.outbox_relay_state TO app_outbox_relay;

--
-- Name: TABLE permissions; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.permissions TO app_api;
GRANT SELECT ON TABLE core.permissions TO app_api_hq;
GRANT SELECT ON TABLE core.permissions TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE core.permissions TO app_refdata_sync;

--
-- Name: TABLE person_pii; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.person_pii TO app_api;
GRANT SELECT ON TABLE core.person_pii TO app_api_hq;
GRANT INSERT ON TABLE core.person_pii TO fn_core_memberships;

--
-- Name: COLUMN person_pii.person_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(person_id) ON TABLE core.person_pii TO fn_core_memberships;
GRANT SELECT(person_id) ON TABLE core.person_pii TO fn_core_identity;
GRANT SELECT(person_id) ON TABLE core.person_pii TO app_worker;

--
-- Name: COLUMN person_pii.dek_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(dek_id) ON TABLE core.person_pii TO fn_core_identity;
GRANT SELECT(dek_id) ON TABLE core.person_pii TO app_worker;

--
-- Name: COLUMN person_pii.given_name_enc; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(given_name_enc) ON TABLE core.person_pii TO fn_core_identity;

--
-- Name: COLUMN person_pii.family_name_enc; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(family_name_enc) ON TABLE core.person_pii TO fn_core_identity;

--
-- Name: COLUMN person_pii.email_enc; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(email_enc) ON TABLE core.person_pii TO fn_core_identity;
GRANT SELECT(email_enc) ON TABLE core.person_pii TO app_worker;

--
-- Name: COLUMN person_pii.email_hmac; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(email_hmac) ON TABLE core.person_pii TO fn_core_memberships;

--
-- Name: COLUMN person_pii.email_verified_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(email_verified_at) ON TABLE core.person_pii TO fn_core_memberships;

--
-- Name: COLUMN person_pii.hmac_key_version; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(hmac_key_version) ON TABLE core.person_pii TO fn_core_memberships;

--
-- Name: TABLE person_tenant_links; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.person_tenant_links TO app_api;
GRANT SELECT ON TABLE core.person_tenant_links TO app_api_hq;
GRANT SELECT,INSERT ON TABLE core.person_tenant_links TO fn_core_person_links;
GRANT SELECT ON TABLE core.person_tenant_links TO fn_core_identity;

--
-- Name: COLUMN person_tenant_links.tenant_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(tenant_id) ON TABLE core.person_tenant_links TO app_worker;

--
-- Name: COLUMN person_tenant_links.person_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(person_id) ON TABLE core.person_tenant_links TO app_worker;

--
-- Name: COLUMN person_tenant_links.valid_from; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT(valid_from) ON TABLE core.person_tenant_links TO app_worker;

--
-- Name: COLUMN person_tenant_links.valid_to; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(valid_to) ON TABLE core.person_tenant_links TO fn_core_person_links;
GRANT SELECT(valid_to) ON TABLE core.person_tenant_links TO app_worker;

--
-- Name: TABLE persons; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.persons TO app_api;
GRANT SELECT ON TABLE core.persons TO app_api_hq;
GRANT INSERT ON TABLE core.persons TO fn_core_memberships;

--
-- Name: TABLE privileged_removal_alerts; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT,INSERT ON TABLE core.privileged_removal_alerts TO fn_core_identity;

--
-- Name: TABLE refdata_sync_runs; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT,INSERT ON TABLE core.refdata_sync_runs TO fn_core_refdata;

--
-- Name: TABLE service_principals; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.service_principals TO fn_core_identity;

--
-- Name: TABLE session_revocations; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT,INSERT,DELETE ON TABLE core.session_revocations TO fn_core_identity;

--
-- Name: TABLE status_history; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.status_history TO app_api;
GRANT SELECT ON TABLE core.status_history TO app_api_hq;
GRANT SELECT ON TABLE core.status_history TO app_worker;

--
-- Name: COLUMN status_history.tenant_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE core.status_history TO fn_core_tenancy;

--
-- Name: COLUMN status_history.entity_type; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(entity_type) ON TABLE core.status_history TO fn_core_tenancy;

--
-- Name: COLUMN status_history.entity_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(entity_id) ON TABLE core.status_history TO fn_core_tenancy;

--
-- Name: COLUMN status_history.from_status; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(from_status) ON TABLE core.status_history TO fn_core_tenancy;

--
-- Name: COLUMN status_history.to_status; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(to_status) ON TABLE core.status_history TO fn_core_tenancy;

--
-- Name: COLUMN status_history.effective_at; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(effective_at) ON TABLE core.status_history TO fn_core_tenancy;

--
-- Name: COLUMN status_history.reason_code; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(reason_code) ON TABLE core.status_history TO fn_core_tenancy;

--
-- Name: COLUMN status_history.actor_type; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(actor_type) ON TABLE core.status_history TO fn_core_tenancy;

--
-- Name: COLUMN status_history.actor_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(actor_id) ON TABLE core.status_history TO fn_core_tenancy;

--
-- Name: COLUMN status_history.correlation_id; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT INSERT(correlation_id) ON TABLE core.status_history TO fn_core_tenancy;

--
-- Name: TABLE tenant_parents; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.tenant_parents TO app_api;
GRANT SELECT ON TABLE core.tenant_parents TO app_api_hq;
GRANT SELECT,INSERT ON TABLE core.tenant_parents TO fn_core_tenancy;

--
-- Name: COLUMN tenant_parents.valid_to; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT UPDATE(valid_to) ON TABLE core.tenant_parents TO fn_core_tenancy;

--
-- Name: TABLE academic_rules_versions; Type: ACL; Schema: curriculum; Owner: app_migrator
--

GRANT SELECT ON TABLE curriculum.academic_rules_versions TO app_api;
GRANT SELECT ON TABLE curriculum.academic_rules_versions TO app_api_hq;
GRANT SELECT ON TABLE curriculum.academic_rules_versions TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE curriculum.academic_rules_versions TO app_refdata_sync;

--
-- Name: TABLE course_versions; Type: ACL; Schema: curriculum; Owner: app_migrator
--

GRANT SELECT ON TABLE curriculum.course_versions TO app_api;
GRANT SELECT ON TABLE curriculum.course_versions TO app_api_hq;
GRANT SELECT ON TABLE curriculum.course_versions TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE curriculum.course_versions TO app_refdata_sync;

--
-- Name: TABLE courses; Type: ACL; Schema: curriculum; Owner: app_migrator
--

GRANT SELECT ON TABLE curriculum.courses TO app_api;
GRANT SELECT ON TABLE curriculum.courses TO app_api_hq;
GRANT SELECT ON TABLE curriculum.courses TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE curriculum.courses TO app_refdata_sync;

--
-- Name: TABLE credit_types; Type: ACL; Schema: curriculum; Owner: app_migrator
--

GRANT SELECT ON TABLE curriculum.credit_types TO app_api;
GRANT SELECT ON TABLE curriculum.credit_types TO app_api_hq;
GRANT SELECT ON TABLE curriculum.credit_types TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE curriculum.credit_types TO app_refdata_sync;

--
-- Name: TABLE grade_scheme_bands; Type: ACL; Schema: curriculum; Owner: app_migrator
--

GRANT SELECT ON TABLE curriculum.grade_scheme_bands TO app_api;
GRANT SELECT ON TABLE curriculum.grade_scheme_bands TO app_api_hq;
GRANT SELECT ON TABLE curriculum.grade_scheme_bands TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE curriculum.grade_scheme_bands TO app_refdata_sync;

--
-- Name: TABLE grade_scheme_versions; Type: ACL; Schema: curriculum; Owner: app_migrator
--

GRANT SELECT ON TABLE curriculum.grade_scheme_versions TO app_api;
GRANT SELECT ON TABLE curriculum.grade_scheme_versions TO app_api_hq;
GRANT SELECT ON TABLE curriculum.grade_scheme_versions TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE curriculum.grade_scheme_versions TO app_refdata_sync;

--
-- Name: TABLE grade_schemes; Type: ACL; Schema: curriculum; Owner: app_migrator
--

GRANT SELECT ON TABLE curriculum.grade_schemes TO app_api;
GRANT SELECT ON TABLE curriculum.grade_schemes TO app_api_hq;
GRANT SELECT ON TABLE curriculum.grade_schemes TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE curriculum.grade_schemes TO app_refdata_sync;

--
-- Name: TABLE prerequisite_courses; Type: ACL; Schema: curriculum; Owner: app_migrator
--

GRANT SELECT ON TABLE curriculum.prerequisite_courses TO app_api;
GRANT SELECT ON TABLE curriculum.prerequisite_courses TO app_api_hq;
GRANT SELECT ON TABLE curriculum.prerequisite_courses TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE curriculum.prerequisite_courses TO app_refdata_sync;

--
-- Name: TABLE prerequisite_groups; Type: ACL; Schema: curriculum; Owner: app_migrator
--

GRANT SELECT ON TABLE curriculum.prerequisite_groups TO app_api;
GRANT SELECT ON TABLE curriculum.prerequisite_groups TO app_api_hq;
GRANT SELECT ON TABLE curriculum.prerequisite_groups TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE curriculum.prerequisite_groups TO app_refdata_sync;

--
-- Name: TABLE program_requirements; Type: ACL; Schema: curriculum; Owner: app_migrator
--

GRANT SELECT ON TABLE curriculum.program_requirements TO app_api;
GRANT SELECT ON TABLE curriculum.program_requirements TO app_api_hq;
GRANT SELECT ON TABLE curriculum.program_requirements TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE curriculum.program_requirements TO app_refdata_sync;

--
-- Name: TABLE program_version_courses; Type: ACL; Schema: curriculum; Owner: app_migrator
--

GRANT SELECT ON TABLE curriculum.program_version_courses TO app_api;
GRANT SELECT ON TABLE curriculum.program_version_courses TO app_api_hq;
GRANT SELECT ON TABLE curriculum.program_version_courses TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE curriculum.program_version_courses TO app_refdata_sync;

--
-- Name: TABLE program_versions; Type: ACL; Schema: curriculum; Owner: app_migrator
--

GRANT SELECT ON TABLE curriculum.program_versions TO app_api;
GRANT SELECT ON TABLE curriculum.program_versions TO app_api_hq;
GRANT SELECT ON TABLE curriculum.program_versions TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE curriculum.program_versions TO app_refdata_sync;

--
-- Name: TABLE programs; Type: ACL; Schema: curriculum; Owner: app_migrator
--

GRANT SELECT ON TABLE curriculum.programs TO app_api;
GRANT SELECT ON TABLE curriculum.programs TO app_api_hq;
GRANT SELECT ON TABLE curriculum.programs TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE curriculum.programs TO app_refdata_sync;

--
-- Name: TABLE requirement_courses; Type: ACL; Schema: curriculum; Owner: app_migrator
--

GRANT SELECT ON TABLE curriculum.requirement_courses TO app_api;
GRANT SELECT ON TABLE curriculum.requirement_courses TO app_api_hq;
GRANT SELECT ON TABLE curriculum.requirement_courses TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE curriculum.requirement_courses TO app_refdata_sync;

--
-- Name: TABLE account_balance_snapshots; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.account_balance_snapshots TO app_api;
GRANT SELECT ON TABLE finance.account_balance_snapshots TO app_worker;

--
-- Name: COLUMN account_balance_snapshots.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.account_balance_snapshots TO fn_finance_ledger;

--
-- Name: COLUMN account_balance_snapshots.account_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(account_id) ON TABLE finance.account_balance_snapshots TO fn_finance_ledger;

--
-- Name: COLUMN account_balance_snapshots.period_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(period_id) ON TABLE finance.account_balance_snapshots TO fn_finance_ledger;

--
-- Name: COLUMN account_balance_snapshots.currency; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(currency) ON TABLE finance.account_balance_snapshots TO fn_finance_ledger;

--
-- Name: COLUMN account_balance_snapshots.closing_minor; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(closing_minor) ON TABLE finance.account_balance_snapshots TO fn_finance_ledger;

--
-- Name: TABLE account_balances; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.account_balances TO app_api;
GRANT SELECT ON TABLE finance.account_balances TO app_worker;
GRANT SELECT ON TABLE finance.account_balances TO fn_finance_ledger;

--
-- Name: COLUMN account_balances.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.account_balances TO fn_finance_ledger;

--
-- Name: COLUMN account_balances.account_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(account_id) ON TABLE finance.account_balances TO fn_finance_ledger;

--
-- Name: COLUMN account_balances.currency; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(currency) ON TABLE finance.account_balances TO fn_finance_ledger;

--
-- Name: COLUMN account_balances.posted_minor; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(posted_minor) ON TABLE finance.account_balances TO fn_finance_ledger;

--
-- Name: COLUMN account_balances.version; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(version) ON TABLE finance.account_balances TO fn_finance_ledger;

--
-- Name: COLUMN account_balances.updated_at; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(updated_at) ON TABLE finance.account_balances TO fn_finance_ledger;

--
-- Name: TABLE accounting_periods; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.accounting_periods TO app_api;
GRANT SELECT ON TABLE finance.accounting_periods TO app_worker;
GRANT SELECT ON TABLE finance.accounting_periods TO fn_finance_ledger;

--
-- Name: COLUMN accounting_periods.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.accounting_periods TO fn_finance_ledger;

--
-- Name: COLUMN accounting_periods.period_start; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(period_start) ON TABLE finance.accounting_periods TO fn_finance_ledger;

--
-- Name: COLUMN accounting_periods.period_end; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(period_end) ON TABLE finance.accounting_periods TO fn_finance_ledger;

--
-- Name: COLUMN accounting_periods.status; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(status) ON TABLE finance.accounting_periods TO fn_finance_ledger;

--
-- Name: COLUMN accounting_periods.closed_by; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(closed_by) ON TABLE finance.accounting_periods TO fn_finance_ledger;

--
-- Name: COLUMN accounting_periods.closed_at; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(closed_at) ON TABLE finance.accounting_periods TO fn_finance_ledger;

--
-- Name: COLUMN accounting_periods.row_version; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(row_version) ON TABLE finance.accounting_periods TO fn_finance_ledger;

--
-- Name: COLUMN accounting_periods.updated_at; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(updated_at) ON TABLE finance.accounting_periods TO fn_finance_ledger;

--
-- Name: TABLE book_keys; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.book_keys TO app_api;

--
-- Name: COLUMN book_keys.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.book_keys TO app_api;

--
-- Name: COLUMN book_keys.dek_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(dek_id) ON TABLE finance.book_keys TO app_api;

--
-- Name: TABLE credit_note_line_taxes; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.credit_note_line_taxes TO app_api;

--
-- Name: COLUMN credit_note_line_taxes.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.credit_note_line_taxes TO app_api;

--
-- Name: COLUMN credit_note_line_taxes.credit_note_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(credit_note_id) ON TABLE finance.credit_note_line_taxes TO app_api;

--
-- Name: COLUMN credit_note_line_taxes.line_no; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(line_no) ON TABLE finance.credit_note_line_taxes TO app_api;

--
-- Name: COLUMN credit_note_line_taxes.tax_rate_version_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tax_rate_version_id) ON TABLE finance.credit_note_line_taxes TO app_api;

--
-- Name: COLUMN credit_note_line_taxes.base_minor; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(base_minor) ON TABLE finance.credit_note_line_taxes TO app_api;

--
-- Name: COLUMN credit_note_line_taxes.tax_minor; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tax_minor) ON TABLE finance.credit_note_line_taxes TO app_api;

--
-- Name: TABLE credit_note_lines; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.credit_note_lines TO app_api;

--
-- Name: COLUMN credit_note_lines.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.credit_note_lines TO app_api;

--
-- Name: COLUMN credit_note_lines.credit_note_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(credit_note_id) ON TABLE finance.credit_note_lines TO app_api;

--
-- Name: COLUMN credit_note_lines.invoice_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(invoice_id) ON TABLE finance.credit_note_lines TO app_api;

--
-- Name: COLUMN credit_note_lines.line_no; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(line_no) ON TABLE finance.credit_note_lines TO app_api;

--
-- Name: COLUMN credit_note_lines.invoice_line_no; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(invoice_line_no) ON TABLE finance.credit_note_lines TO app_api;

--
-- Name: COLUMN credit_note_lines.amount_minor; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(amount_minor) ON TABLE finance.credit_note_lines TO app_api;

--
-- Name: TABLE fee_items; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.fee_items TO app_api;

--
-- Name: COLUMN fee_items.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.fee_items TO app_api;

--
-- Name: COLUMN fee_items.fee_schedule_version_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(fee_schedule_version_id) ON TABLE finance.fee_items TO app_api;

--
-- Name: COLUMN fee_items.code; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(code) ON TABLE finance.fee_items TO app_api;

--
-- Name: COLUMN fee_items.description; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(description) ON TABLE finance.fee_items TO app_api;

--
-- Name: COLUMN fee_items.kind; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(kind) ON TABLE finance.fee_items TO app_api;

--
-- Name: COLUMN fee_items.amount_minor; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(amount_minor) ON TABLE finance.fee_items TO app_api;

--
-- Name: COLUMN fee_items.tax_code_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tax_code_id) ON TABLE finance.fee_items TO app_api;

--
-- Name: COLUMN fee_items.intake_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(intake_id) ON TABLE finance.fee_items TO app_api;

--
-- Name: TABLE fee_schedule_versions; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.fee_schedule_versions TO app_api;

--
-- Name: COLUMN fee_schedule_versions.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.fee_schedule_versions TO app_api;

--
-- Name: COLUMN fee_schedule_versions.fee_schedule_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(fee_schedule_id) ON TABLE finance.fee_schedule_versions TO app_api;

--
-- Name: COLUMN fee_schedule_versions.version_no; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(version_no) ON TABLE finance.fee_schedule_versions TO app_api;

--
-- Name: COLUMN fee_schedule_versions.effective_from; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(effective_from) ON TABLE finance.fee_schedule_versions TO app_api;

--
-- Name: COLUMN fee_schedule_versions.currency; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(currency) ON TABLE finance.fee_schedule_versions TO app_api;

--
-- Name: COLUMN fee_schedule_versions.status; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(status) ON TABLE finance.fee_schedule_versions TO app_api;

--
-- Name: COLUMN fee_schedule_versions.decision_reason_code; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(decision_reason_code) ON TABLE finance.fee_schedule_versions TO app_api;

--
-- Name: TABLE fee_schedules; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.fee_schedules TO app_api;

--
-- Name: COLUMN fee_schedules.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.fee_schedules TO app_api;

--
-- Name: COLUMN fee_schedules.code; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(code) ON TABLE finance.fee_schedules TO app_api;

--
-- Name: COLUMN fee_schedules.name; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(name) ON TABLE finance.fee_schedules TO app_api;

--
-- Name: COLUMN fee_schedules.program_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(program_id) ON TABLE finance.fee_schedules TO app_api;

--
-- Name: TABLE idempotency_keys; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.idempotency_keys TO app_api;
GRANT SELECT,DELETE ON TABLE finance.idempotency_keys TO fn_finance_retention;

--
-- Name: COLUMN idempotency_keys.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.idempotency_keys TO app_api;

--
-- Name: COLUMN idempotency_keys.principal_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(principal_id) ON TABLE finance.idempotency_keys TO app_api;

--
-- Name: COLUMN idempotency_keys.key; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(key) ON TABLE finance.idempotency_keys TO app_api;

--
-- Name: COLUMN idempotency_keys.route; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(route) ON TABLE finance.idempotency_keys TO app_api;

--
-- Name: COLUMN idempotency_keys.request_hash; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(request_hash) ON TABLE finance.idempotency_keys TO app_api;

--
-- Name: COLUMN idempotency_keys.status_code; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(status_code) ON TABLE finance.idempotency_keys TO app_api;

--
-- Name: COLUMN idempotency_keys.resource_type; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(resource_type) ON TABLE finance.idempotency_keys TO app_api;

--
-- Name: COLUMN idempotency_keys.resource_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(resource_id) ON TABLE finance.idempotency_keys TO app_api;

--
-- Name: TABLE installment_plan_lines; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.installment_plan_lines TO app_api;

--
-- Name: COLUMN installment_plan_lines.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.installment_plan_lines TO app_api;

--
-- Name: COLUMN installment_plan_lines.plan_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(plan_id) ON TABLE finance.installment_plan_lines TO app_api;

--
-- Name: COLUMN installment_plan_lines.line_no; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(line_no) ON TABLE finance.installment_plan_lines TO app_api;

--
-- Name: COLUMN installment_plan_lines.due_offset_days; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(due_offset_days) ON TABLE finance.installment_plan_lines TO app_api;

--
-- Name: COLUMN installment_plan_lines.due_on; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(due_on) ON TABLE finance.installment_plan_lines TO app_api;

--
-- Name: COLUMN installment_plan_lines.share_bp; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(share_bp) ON TABLE finance.installment_plan_lines TO app_api;

--
-- Name: TABLE installment_plans; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.installment_plans TO app_api;

--
-- Name: COLUMN installment_plans.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.installment_plans TO app_api;

--
-- Name: COLUMN installment_plans.fee_schedule_version_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(fee_schedule_version_id) ON TABLE finance.installment_plans TO app_api;

--
-- Name: COLUMN installment_plans.code; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(code) ON TABLE finance.installment_plans TO app_api;

--
-- Name: COLUMN installment_plans.name; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(name) ON TABLE finance.installment_plans TO app_api;

--
-- Name: COLUMN invoice_bill_to.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.invoice_bill_to TO app_api;

--
-- Name: COLUMN invoice_bill_to.invoice_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(invoice_id) ON TABLE finance.invoice_bill_to TO app_api;

--
-- Name: COLUMN invoice_bill_to.dek_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(dek_id) ON TABLE finance.invoice_bill_to TO app_api;

--
-- Name: COLUMN invoice_bill_to.legal_name_enc; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(legal_name_enc) ON TABLE finance.invoice_bill_to TO app_api;

--
-- Name: COLUMN invoice_bill_to.address_enc; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(address_enc) ON TABLE finance.invoice_bill_to TO app_api;

--
-- Name: COLUMN invoice_bill_to.tax_id_enc; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tax_id_enc) ON TABLE finance.invoice_bill_to TO app_api;

--
-- Name: TABLE invoice_installments; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.invoice_installments TO app_api;

--
-- Name: COLUMN invoice_installments.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.invoice_installments TO app_api;

--
-- Name: COLUMN invoice_installments.invoice_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(invoice_id) ON TABLE finance.invoice_installments TO app_api;

--
-- Name: COLUMN invoice_installments.installment_no; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(installment_no) ON TABLE finance.invoice_installments TO app_api;

--
-- Name: COLUMN invoice_installments.due_on; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(due_on) ON TABLE finance.invoice_installments TO app_api;

--
-- Name: COLUMN invoice_installments.amount_minor; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(amount_minor) ON TABLE finance.invoice_installments TO app_api;

--
-- Name: TABLE journal_entries; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.journal_entries TO app_api;
GRANT SELECT ON TABLE finance.journal_entries TO app_worker;
GRANT SELECT ON TABLE finance.journal_entries TO fn_finance_ledger;

--
-- Name: COLUMN journal_entries.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.journal_entries TO fn_finance_ledger;

--
-- Name: COLUMN journal_entries.period_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(period_id) ON TABLE finance.journal_entries TO fn_finance_ledger;

--
-- Name: COLUMN journal_entries.effective_on; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(effective_on) ON TABLE finance.journal_entries TO fn_finance_ledger;

--
-- Name: COLUMN journal_entries.kind; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(kind) ON TABLE finance.journal_entries TO fn_finance_ledger;

--
-- Name: COLUMN journal_entries.description; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(description) ON TABLE finance.journal_entries TO fn_finance_ledger;

--
-- Name: COLUMN journal_entries.reason_code; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(reason_code) ON TABLE finance.journal_entries TO fn_finance_ledger;

--
-- Name: COLUMN journal_entries.source_module; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(source_module) ON TABLE finance.journal_entries TO fn_finance_ledger;

--
-- Name: COLUMN journal_entries.source_type; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(source_type) ON TABLE finance.journal_entries TO fn_finance_ledger;

--
-- Name: COLUMN journal_entries.source_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(source_id) ON TABLE finance.journal_entries TO fn_finance_ledger;

--
-- Name: COLUMN journal_entries.idempotency_key; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(idempotency_key) ON TABLE finance.journal_entries TO fn_finance_ledger;

--
-- Name: COLUMN journal_entries.request_hash; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(request_hash) ON TABLE finance.journal_entries TO fn_finance_ledger;

--
-- Name: COLUMN journal_entries.reverses_entry_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(reverses_entry_id) ON TABLE finance.journal_entries TO fn_finance_ledger;

--
-- Name: COLUMN journal_entries.posted_by_type; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(posted_by_type) ON TABLE finance.journal_entries TO fn_finance_ledger;

--
-- Name: COLUMN journal_entries.posted_by; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(posted_by) ON TABLE finance.journal_entries TO fn_finance_ledger;

--
-- Name: TABLE status_history; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.status_history TO app_api;
GRANT SELECT ON TABLE finance.status_history TO app_worker;

--
-- Name: COLUMN status_history.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.status_history TO fn_finance_ledger;

--
-- Name: COLUMN status_history.entity_type; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(entity_type) ON TABLE finance.status_history TO fn_finance_ledger;

--
-- Name: COLUMN status_history.entity_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(entity_id) ON TABLE finance.status_history TO fn_finance_ledger;

--
-- Name: COLUMN status_history.from_status; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(from_status) ON TABLE finance.status_history TO fn_finance_ledger;

--
-- Name: COLUMN status_history.to_status; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(to_status) ON TABLE finance.status_history TO fn_finance_ledger;

--
-- Name: COLUMN status_history.effective_at; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(effective_at) ON TABLE finance.status_history TO fn_finance_ledger;

--
-- Name: COLUMN status_history.reason_code; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(reason_code) ON TABLE finance.status_history TO fn_finance_ledger;

--
-- Name: COLUMN status_history.reason; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(reason) ON TABLE finance.status_history TO fn_finance_ledger;

--
-- Name: COLUMN status_history.actor_type; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(actor_type) ON TABLE finance.status_history TO fn_finance_ledger;

--
-- Name: COLUMN status_history.actor_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(actor_id) ON TABLE finance.status_history TO fn_finance_ledger;

--
-- Name: COLUMN status_history.correlation_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(correlation_id) ON TABLE finance.status_history TO fn_finance_ledger;

--
-- Name: TABLE student_awards; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.student_awards TO app_api;

--
-- Name: COLUMN student_awards.tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE finance.student_awards TO app_api;

--
-- Name: COLUMN student_awards.student_person_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(student_person_id) ON TABLE finance.student_awards TO app_api;

--
-- Name: COLUMN student_awards.fee_tenant_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(fee_tenant_id) ON TABLE finance.student_awards TO app_api;

--
-- Name: COLUMN student_awards.fee_schedule_version_id; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(fee_schedule_version_id) ON TABLE finance.student_awards TO app_api;

--
-- Name: COLUMN student_awards.kind; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(kind) ON TABLE finance.student_awards TO app_api;

--
-- Name: COLUMN student_awards.applies_to_kind; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(applies_to_kind) ON TABLE finance.student_awards TO app_api;

--
-- Name: COLUMN student_awards.amount_minor; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(amount_minor) ON TABLE finance.student_awards TO app_api;

--
-- Name: COLUMN student_awards.currency; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(currency) ON TABLE finance.student_awards TO app_api;

--
-- Name: COLUMN student_awards.percent_bp; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(percent_bp) ON TABLE finance.student_awards TO app_api;

--
-- Name: COLUMN student_awards.reason_code; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT INSERT(reason_code) ON TABLE finance.student_awards TO app_api;

--
-- Name: COLUMN student_awards.status; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(status) ON TABLE finance.student_awards TO app_api;

--
-- Name: COLUMN student_awards.decision_reason_code; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT UPDATE(decision_reason_code) ON TABLE finance.student_awards TO app_api;

--
-- Name: TABLE tax_codes; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.tax_codes TO app_api;
GRANT SELECT ON TABLE finance.tax_codes TO app_api_hq;
GRANT SELECT ON TABLE finance.tax_codes TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE finance.tax_codes TO app_refdata_sync;

--
-- Name: TABLE tax_rate_versions; Type: ACL; Schema: finance; Owner: app_migrator
--

GRANT SELECT ON TABLE finance.tax_rate_versions TO app_api;
GRANT SELECT ON TABLE finance.tax_rate_versions TO app_api_hq;
GRANT SELECT ON TABLE finance.tax_rate_versions TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE finance.tax_rate_versions TO app_refdata_sync;

--
-- Name: TABLE territories; Type: ACL; Schema: franchise; Owner: app_migrator
--

GRANT SELECT ON TABLE franchise.territories TO app_api;
GRANT SELECT ON TABLE franchise.territories TO app_api_hq;
GRANT SELECT ON TABLE franchise.territories TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE franchise.territories TO app_refdata_sync;

--
-- Name: TABLE territory_closure; Type: ACL; Schema: franchise; Owner: app_migrator
--

GRANT SELECT ON TABLE franchise.territory_closure TO app_api;
GRANT SELECT ON TABLE franchise.territory_closure TO app_api_hq;
GRANT SELECT ON TABLE franchise.territory_closure TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE franchise.territory_closure TO app_refdata_sync;

--
-- Name: TABLE deliveries; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT SELECT ON TABLE notifications.deliveries TO app_worker;

--
-- Name: COLUMN deliveries.tenant_id; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE notifications.deliveries TO app_worker;

--
-- Name: COLUMN deliveries.id; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT INSERT(id) ON TABLE notifications.deliveries TO app_worker;

--
-- Name: COLUMN deliveries.template_version_id; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT INSERT(template_version_id) ON TABLE notifications.deliveries TO app_worker;

--
-- Name: COLUMN deliveries.channel; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT INSERT(channel) ON TABLE notifications.deliveries TO app_worker;

--
-- Name: COLUMN deliveries.subject_type; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT INSERT(subject_type) ON TABLE notifications.deliveries TO app_worker;

--
-- Name: COLUMN deliveries.subject_id; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT INSERT(subject_id) ON TABLE notifications.deliveries TO app_worker;

--
-- Name: COLUMN deliveries.person_id; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT INSERT(person_id) ON TABLE notifications.deliveries TO app_worker;

--
-- Name: COLUMN deliveries.status; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT INSERT(status),UPDATE(status) ON TABLE notifications.deliveries TO app_worker;

--
-- Name: COLUMN deliveries.provider_code; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT UPDATE(provider_code) ON TABLE notifications.deliveries TO app_worker;

--
-- Name: COLUMN deliveries.provider_ref; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT UPDATE(provider_ref) ON TABLE notifications.deliveries TO app_worker;

--
-- Name: COLUMN deliveries.attempts; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT UPDATE(attempts) ON TABLE notifications.deliveries TO app_worker;

--
-- Name: COLUMN deliveries.last_error_code; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT INSERT(last_error_code),UPDATE(last_error_code) ON TABLE notifications.deliveries TO app_worker;

--
-- Name: COLUMN deliveries.lease_expires_at; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT UPDATE(lease_expires_at) ON TABLE notifications.deliveries TO app_worker;

--
-- Name: COLUMN deliveries.sent_at; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT UPDATE(sent_at) ON TABLE notifications.deliveries TO app_worker;

--
-- Name: COLUMN deliveries.row_version; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT UPDATE(row_version) ON TABLE notifications.deliveries TO app_worker;

--
-- Name: COLUMN deliveries.updated_at; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT UPDATE(updated_at) ON TABLE notifications.deliveries TO app_worker;

--
-- Name: TABLE delivery_keys; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT SELECT ON TABLE notifications.delivery_keys TO app_worker;
GRANT SELECT,DELETE ON TABLE notifications.delivery_keys TO fn_notifications_retention;

--
-- Name: COLUMN delivery_keys.tenant_id; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT INSERT(tenant_id) ON TABLE notifications.delivery_keys TO app_worker;

--
-- Name: COLUMN delivery_keys.idempotency_key; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT INSERT(idempotency_key) ON TABLE notifications.delivery_keys TO app_worker;

--
-- Name: COLUMN delivery_keys.delivery_id; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT INSERT(delivery_id) ON TABLE notifications.delivery_keys TO app_worker;

--
-- Name: TABLE preferences; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT SELECT ON TABLE notifications.preferences TO app_api;
GRANT SELECT ON TABLE notifications.preferences TO app_worker;

--
-- Name: COLUMN preferences.person_id; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT INSERT(person_id) ON TABLE notifications.preferences TO app_api;

--
-- Name: COLUMN preferences.channel; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT INSERT(channel) ON TABLE notifications.preferences TO app_api;

--
-- Name: COLUMN preferences.topic; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT INSERT(topic) ON TABLE notifications.preferences TO app_api;

--
-- Name: COLUMN preferences.enabled; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT INSERT(enabled),UPDATE(enabled) ON TABLE notifications.preferences TO app_api;

--
-- Name: COLUMN preferences.row_version; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT UPDATE(row_version) ON TABLE notifications.preferences TO app_api;

--
-- Name: COLUMN preferences.updated_at; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT UPDATE(updated_at) ON TABLE notifications.preferences TO app_api;

--
-- Name: TABLE template_versions; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT SELECT ON TABLE notifications.template_versions TO app_worker;

--
-- Name: TABLE templates; Type: ACL; Schema: notifications; Owner: app_migrator
--

GRANT SELECT ON TABLE notifications.templates TO app_worker;

--
-- Name: TABLE notice_version_purposes; Type: ACL; Schema: privacy; Owner: app_migrator
--

GRANT SELECT ON TABLE privacy.notice_version_purposes TO app_api;
GRANT SELECT ON TABLE privacy.notice_version_purposes TO app_api_hq;
GRANT SELECT ON TABLE privacy.notice_version_purposes TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE privacy.notice_version_purposes TO app_refdata_sync;

--
-- Name: TABLE notice_versions; Type: ACL; Schema: privacy; Owner: app_migrator
--

GRANT SELECT ON TABLE privacy.notice_versions TO app_api;
GRANT SELECT ON TABLE privacy.notice_versions TO app_api_hq;
GRANT SELECT ON TABLE privacy.notice_versions TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE privacy.notice_versions TO app_refdata_sync;

--
-- Name: TABLE notices; Type: ACL; Schema: privacy; Owner: app_migrator
--

GRANT SELECT ON TABLE privacy.notices TO app_api;
GRANT SELECT ON TABLE privacy.notices TO app_api_hq;
GRANT SELECT ON TABLE privacy.notices TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE privacy.notices TO app_refdata_sync;

--
-- Name: TABLE purposes; Type: ACL; Schema: privacy; Owner: app_migrator
--

GRANT SELECT ON TABLE privacy.purposes TO app_api;
GRANT SELECT ON TABLE privacy.purposes TO app_api_hq;
GRANT SELECT ON TABLE privacy.purposes TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE privacy.purposes TO app_refdata_sync;

--
-- Name: TABLE countries; Type: ACL; Schema: ref; Owner: app_migrator
--

GRANT SELECT ON TABLE ref.countries TO app_api;
GRANT SELECT ON TABLE ref.countries TO app_api_hq;
GRANT SELECT ON TABLE ref.countries TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE ref.countries TO app_refdata_sync;
GRANT SELECT ON TABLE ref.countries TO fn_core_tenancy;

--
-- Name: TABLE currencies; Type: ACL; Schema: ref; Owner: app_migrator
--

GRANT SELECT ON TABLE ref.currencies TO app_api;
GRANT SELECT ON TABLE ref.currencies TO app_api_hq;
GRANT SELECT ON TABLE ref.currencies TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE ref.currencies TO app_refdata_sync;
GRANT SELECT ON TABLE ref.currencies TO fn_finance_ledger;

--
-- Name: TABLE languages; Type: ACL; Schema: ref; Owner: app_migrator
--

GRANT SELECT ON TABLE ref.languages TO app_api;
GRANT SELECT ON TABLE ref.languages TO app_api_hq;
GRANT SELECT ON TABLE ref.languages TO app_worker;
GRANT SELECT,INSERT,UPDATE ON TABLE ref.languages TO app_refdata_sync;

--
-- PostgreSQL database dump complete
--

--
-- Cluster roles (not part of pg_dump), app_* and fn_* only
--

-- app_ai_gateway LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=15s, transaction_timeout=60s
-- app_ai_grader LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=60s, transaction_timeout=300s
-- app_ai_ingest LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=60s, transaction_timeout=300s
-- app_ai_tutor LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=15s, transaction_timeout=60s
-- app_api LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=15s, transaction_timeout=60s
-- app_api_hq LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=15s, transaction_timeout=60s
-- app_audit_reader LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=60s, transaction_timeout=300s
-- app_audit_sealer LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=60s, transaction_timeout=300s
-- app_consistency LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=300s, transaction_timeout=900s
-- app_migrator LOGIN CREATEROLE MEMBER OF app_ai_gateway [admin], app_ai_grader [admin], app_ai_ingest [admin], app_ai_tutor [admin], app_api [admin], app_api_hq [admin], app_audit_reader [admin], app_audit_sealer [admin], app_consistency [admin], app_outbox_relay [admin], app_refdata_sync [admin], app_reporting [admin], app_scoring [admin], app_worker [admin], fn_core_grants [admin], fn_core_grants [set], fn_core_idempotency [admin], fn_core_idempotency [set], fn_core_identity [admin], fn_core_identity [set], fn_core_memberships [admin], fn_core_memberships [set], fn_core_person_links [admin], fn_core_person_links [set], fn_core_refdata [admin], fn_core_refdata [set], fn_core_tenancy [admin], fn_core_tenancy [set], fn_finance_ledger [admin], fn_finance_ledger [set], fn_finance_retention [admin], fn_finance_retention [set], fn_notifications_retention [admin], fn_notifications_retention [set]
-- app_outbox_relay LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=60s, transaction_timeout=300s
-- app_refdata_sync LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=300s, transaction_timeout=900s
-- app_reporting LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=300s, transaction_timeout=900s
-- app_scoring LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=60s, transaction_timeout=300s
-- app_worker LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=60s, transaction_timeout=300s
-- fn_core_grants NOLOGIN NOINHERIT
-- fn_core_idempotency NOLOGIN NOINHERIT
-- fn_core_identity NOLOGIN NOINHERIT
-- fn_core_memberships NOLOGIN NOINHERIT
-- fn_core_person_links NOLOGIN NOINHERIT
-- fn_core_refdata NOLOGIN NOINHERIT
-- fn_core_tenancy NOLOGIN NOINHERIT
-- fn_finance_ledger NOLOGIN NOINHERIT
-- fn_finance_retention NOLOGIN NOINHERIT
-- fn_notifications_retention NOLOGIN NOINHERIT
