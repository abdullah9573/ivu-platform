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
-- Name: core; Type: SCHEMA; Schema: -; Owner: app_migrator
--

CREATE SCHEMA core;

ALTER SCHEMA core OWNER TO app_migrator;

--
-- Name: SCHEMA core; Type: COMMENT; Schema: -; Owner: app_migrator
--

COMMENT ON SCHEMA core IS 'Tenancy, identity and authorization (module core, D9).';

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

SET default_table_access_method = heap;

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
-- Name: tenant_parents_parent_idx; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE INDEX tenant_parents_parent_idx ON core.tenant_parents USING btree (parent_id);

--
-- Name: tenants_one_hq; Type: INDEX; Schema: core; Owner: app_migrator
--

CREATE UNIQUE INDEX tenants_one_hq ON core.tenants USING btree (type) WHERE (type = 'hq'::text);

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
-- Name: tenant_parents audit_tree_change; Type: TRIGGER; Schema: core; Owner: app_migrator
--

CREATE TRIGGER audit_tree_change AFTER INSERT ON core.tenant_parents FOR EACH ROW EXECUTE FUNCTION core.audit_tenant_tree_change();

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

CREATE POLICY detail_schemas_select ON audit.detail_schemas FOR SELECT TO app_api, app_api_hq, app_worker, app_audit_sealer, app_audit_reader USING (true);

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
-- Name: events events_insert_hq; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_hq ON audit.events FOR INSERT TO app_api_hq WITH CHECK (( SELECT app.scope_all() AS scope_all));

--
-- Name: events events_insert_scoped; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_scoped ON audit.events FOR INSERT TO app_api, app_worker WITH CHECK ((tenant_id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

--
-- Name: events events_insert_self; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_self ON audit.events FOR INSERT TO app_api WITH CHECK (((tenant_id = app.hq_tenant_id()) AND (actor_type = 'person'::text) AND (actor_id = ( SELECT app.person_id() AS person_id))));

--
-- Name: events events_insert_tenancy; Type: POLICY; Schema: audit; Owner: app_migrator
--

CREATE POLICY events_insert_tenancy ON audit.events FOR INSERT TO fn_core_tenancy WITH CHECK (((tenant_id = app.hq_tenant_id()) AND (category = 'admin'::text) AND (action = ANY (ARRAY['core.tenant.created'::text, 'core.tenant.reparented'::text]))));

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
-- Name: tenants; Type: ROW SECURITY; Schema: core; Owner: app_migrator
--

ALTER TABLE core.tenants ENABLE ROW LEVEL SECURITY;

--
-- Name: tenants tenants_fn_insert; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY tenants_fn_insert ON core.tenants FOR INSERT TO fn_core_tenancy WITH CHECK (true);

--
-- Name: tenants tenants_fn_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY tenants_fn_select ON core.tenants FOR SELECT TO fn_core_tenancy USING (true);

--
-- Name: tenants tenants_hq_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY tenants_hq_select ON core.tenants FOR SELECT TO app_api_hq USING (( SELECT app.scope_all() AS scope_all));

--
-- Name: tenants tenants_select; Type: POLICY; Schema: core; Owner: app_migrator
--

CREATE POLICY tenants_select ON core.tenants FOR SELECT TO app_api USING ((id = ANY (( SELECT app.tenant_ids() AS tenant_ids)::uuid[])));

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

--
-- Name: SCHEMA audit; Type: ACL; Schema: -; Owner: app_migrator
--

GRANT USAGE ON SCHEMA audit TO app_api;
GRANT USAGE ON SCHEMA audit TO app_api_hq;
GRANT USAGE ON SCHEMA audit TO app_worker;
GRANT USAGE ON SCHEMA audit TO app_audit_sealer;
GRANT USAGE ON SCHEMA audit TO app_audit_reader;
GRANT USAGE ON SCHEMA audit TO fn_core_tenancy;

--
-- Name: SCHEMA core; Type: ACL; Schema: -; Owner: app_migrator
--

GRANT USAGE ON SCHEMA core TO app_api;
GRANT USAGE ON SCHEMA core TO app_api_hq;
GRANT USAGE ON SCHEMA core TO fn_core_tenancy;

--
-- Name: SCHEMA ref; Type: ACL; Schema: -; Owner: app_migrator
--

GRANT USAGE ON SCHEMA ref TO app_api;
GRANT USAGE ON SCHEMA ref TO app_api_hq;
GRANT USAGE ON SCHEMA ref TO app_worker;
GRANT USAGE ON SCHEMA ref TO app_refdata_sync;
GRANT USAGE ON SCHEMA ref TO fn_core_tenancy;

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
-- Name: FUNCTION audit_tenant_tree_change(); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.audit_tenant_tree_change() FROM PUBLIC;

--
-- Name: FUNCTION create_tenant(p_type text, p_parent_id uuid, p_name text, p_source_type text, p_source_id uuid, p_legal_name text, p_country_code text, p_timezone text); Type: ACL; Schema: core; Owner: fn_core_tenancy
--

REVOKE ALL ON FUNCTION core.create_tenant(p_type text, p_parent_id uuid, p_name text, p_source_type text, p_source_id uuid, p_legal_name text, p_country_code text, p_timezone text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.create_tenant(p_type text, p_parent_id uuid, p_name text, p_source_type text, p_source_id uuid, p_legal_name text, p_country_code text, p_timezone text) TO app_api_hq;

--
-- Name: FUNCTION reparent_tenant(p_tenant_id uuid, p_new_parent_id uuid, p_valid_from timestamp with time zone); Type: ACL; Schema: core; Owner: fn_core_tenancy
--

REVOKE ALL ON FUNCTION core.reparent_tenant(p_tenant_id uuid, p_new_parent_id uuid, p_valid_from timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION core.reparent_tenant(p_tenant_id uuid, p_new_parent_id uuid, p_valid_from timestamp with time zone) TO app_api_hq;

--
-- Name: FUNCTION tenant_parent_type_allowed(p_child_type text, p_parent_type text); Type: ACL; Schema: core; Owner: app_migrator
--

REVOKE ALL ON FUNCTION core.tenant_parent_type_allowed(p_child_type text, p_parent_type text) FROM PUBLIC;
GRANT ALL ON FUNCTION core.tenant_parent_type_allowed(p_child_type text, p_parent_type text) TO fn_core_tenancy;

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

--
-- Name: COLUMN events.occurred_at; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(occurred_at) ON TABLE audit.events TO app_api;
GRANT INSERT(occurred_at) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(occurred_at) ON TABLE audit.events TO app_worker;
GRANT INSERT(occurred_at) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.schema_version; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(schema_version) ON TABLE audit.events TO app_api;
GRANT INSERT(schema_version) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(schema_version) ON TABLE audit.events TO app_worker;
GRANT INSERT(schema_version) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.category; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(category) ON TABLE audit.events TO app_api;
GRANT INSERT(category) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(category) ON TABLE audit.events TO app_worker;
GRANT INSERT(category) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.action; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(action) ON TABLE audit.events TO app_api;
GRANT INSERT(action) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(action) ON TABLE audit.events TO app_worker;
GRANT INSERT(action) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.outcome; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(outcome) ON TABLE audit.events TO app_api;
GRANT INSERT(outcome) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(outcome) ON TABLE audit.events TO app_worker;
GRANT INSERT(outcome) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.reason_code; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(reason_code) ON TABLE audit.events TO app_api;
GRANT INSERT(reason_code) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(reason_code) ON TABLE audit.events TO app_worker;
GRANT INSERT(reason_code) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.severity; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(severity) ON TABLE audit.events TO app_api;
GRANT INSERT(severity) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(severity) ON TABLE audit.events TO app_worker;
GRANT INSERT(severity) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.actor_type; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(actor_type) ON TABLE audit.events TO app_api;
GRANT INSERT(actor_type) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(actor_type) ON TABLE audit.events TO app_worker;
GRANT INSERT(actor_type) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.actor_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(actor_id) ON TABLE audit.events TO app_api;
GRANT INSERT(actor_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(actor_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(actor_id) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.actor_session_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(actor_session_id) ON TABLE audit.events TO app_api;
GRANT INSERT(actor_session_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(actor_session_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(actor_session_id) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.auth_method; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(auth_method) ON TABLE audit.events TO app_api;
GRANT INSERT(auth_method) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(auth_method) ON TABLE audit.events TO app_worker;
GRANT INSERT(auth_method) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.mfa_level; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(mfa_level) ON TABLE audit.events TO app_api;
GRANT INSERT(mfa_level) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(mfa_level) ON TABLE audit.events TO app_worker;
GRANT INSERT(mfa_level) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.role_grant_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(role_grant_id) ON TABLE audit.events TO app_api;
GRANT INSERT(role_grant_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(role_grant_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(role_grant_id) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.on_behalf_of_actor_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(on_behalf_of_actor_id) ON TABLE audit.events TO app_api;
GRANT INSERT(on_behalf_of_actor_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(on_behalf_of_actor_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(on_behalf_of_actor_id) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.agent_config_version_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(agent_config_version_id) ON TABLE audit.events TO app_api;
GRANT INSERT(agent_config_version_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(agent_config_version_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(agent_config_version_id) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.agent_run_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(agent_run_id) ON TABLE audit.events TO app_api;
GRANT INSERT(agent_run_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(agent_run_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(agent_run_id) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.target_type; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(target_type) ON TABLE audit.events TO app_api;
GRANT INSERT(target_type) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(target_type) ON TABLE audit.events TO app_worker;
GRANT INSERT(target_type) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.target_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(target_id) ON TABLE audit.events TO app_api;
GRANT INSERT(target_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(target_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(target_id) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.target_tenant_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(target_tenant_id) ON TABLE audit.events TO app_api;
GRANT INSERT(target_tenant_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(target_tenant_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(target_tenant_id) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.acting_scope_tenant_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(acting_scope_tenant_id) ON TABLE audit.events TO app_api;
GRANT INSERT(acting_scope_tenant_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(acting_scope_tenant_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(acting_scope_tenant_id) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.request_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(request_id) ON TABLE audit.events TO app_api;
GRANT INSERT(request_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(request_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(request_id) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.correlation_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(correlation_id) ON TABLE audit.events TO app_api;
GRANT INSERT(correlation_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(correlation_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(correlation_id) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.route; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(route) ON TABLE audit.events TO app_api;
GRANT INSERT(route) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(route) ON TABLE audit.events TO app_worker;
GRANT INSERT(route) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.context_key_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(context_key_id) ON TABLE audit.events TO app_api;
GRANT INSERT(context_key_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(context_key_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(context_key_id) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.src_ip_enc; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(src_ip_enc) ON TABLE audit.events TO app_api;
GRANT INSERT(src_ip_enc) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(src_ip_enc) ON TABLE audit.events TO app_worker;
GRANT INSERT(src_ip_enc) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.user_agent_enc; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(user_agent_enc) ON TABLE audit.events TO app_api;
GRANT INSERT(user_agent_enc) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(user_agent_enc) ON TABLE audit.events TO app_worker;
GRANT INSERT(user_agent_enc) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.subject_person_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(subject_person_id) ON TABLE audit.events TO app_api;
GRANT INSERT(subject_person_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(subject_person_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(subject_person_id) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.details_dek_id; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(details_dek_id) ON TABLE audit.events TO app_api;
GRANT INSERT(details_dek_id) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(details_dek_id) ON TABLE audit.events TO app_worker;
GRANT INSERT(details_dek_id) ON TABLE audit.events TO fn_core_tenancy;

--
-- Name: COLUMN events.details; Type: ACL; Schema: audit; Owner: app_migrator
--

GRANT INSERT(details) ON TABLE audit.events TO app_api;
GRANT INSERT(details) ON TABLE audit.events TO app_api_hq;
GRANT INSERT(details) ON TABLE audit.events TO app_worker;
GRANT INSERT(details) ON TABLE audit.events TO fn_core_tenancy;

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
-- Name: TABLE tenant_closure; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.tenant_closure TO app_api;
GRANT SELECT ON TABLE core.tenant_closure TO app_api_hq;
GRANT SELECT,INSERT,DELETE ON TABLE core.tenant_closure TO fn_core_tenancy;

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
-- Name: TABLE tenants; Type: ACL; Schema: core; Owner: app_migrator
--

GRANT SELECT ON TABLE core.tenants TO app_api;
GRANT SELECT ON TABLE core.tenants TO app_api_hq;
GRANT SELECT,INSERT ON TABLE core.tenants TO fn_core_tenancy;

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
-- app_migrator LOGIN CREATEROLE MEMBER OF app_ai_gateway [admin], app_ai_grader [admin], app_ai_ingest [admin], app_ai_tutor [admin], app_api [admin], app_api_hq [admin], app_audit_reader [admin], app_audit_sealer [admin], app_consistency [admin], app_outbox_relay [admin], app_refdata_sync [admin], app_reporting [admin], app_scoring [admin], app_worker [admin], fn_core_tenancy [set], fn_core_tenancy [admin]
-- app_outbox_relay LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=60s, transaction_timeout=300s
-- app_refdata_sync LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=300s, transaction_timeout=900s
-- app_reporting LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=300s, transaction_timeout=900s
-- app_scoring LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=60s, transaction_timeout=300s
-- app_worker LOGIN SET idle_in_transaction_session_timeout=60s, statement_timeout=60s, transaction_timeout=300s
-- fn_core_tenancy NOLOGIN NOINHERIT
