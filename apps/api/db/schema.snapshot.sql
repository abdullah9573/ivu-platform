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

SET default_table_access_method = heap;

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
