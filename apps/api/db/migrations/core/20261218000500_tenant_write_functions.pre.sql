-- The only write paths of the tenant tree (database design D3 "Protected
-- write paths" and "SECURITY DEFINER rules", D13; 03 §2.19.3; FMS-01;
-- threat model PG-5, PG-6, TOP-3; Milestone 0 task 8).
--
-- Both functions follow the five D3 definer rules: owner fn_core_tenancy
-- (NOLOGIN, no BYPASSRLS, owns no table); SET search_path = pg_catalog,
-- pg_temp and schema-qualified names; EXECUTE revoked from PUBLIC and
-- granted to app_api_hq only; the caller's scope comes from app.tenant_ids()
-- and app.scope_all(), never from a parameter. Rule 5 (an audit event and
-- an outbox event in the same transaction) needs audit.events (task 9) and
-- core.outbox (task 10); those tasks add the writes to these functions.
--
-- Both take the tree advisory lock (namespace 738685, key 1) before any check, and refuse to run
-- outside READ COMMITTED: under the lock each statement then sees every
-- re-parent committed before it, so two concurrent re-parents cannot build
-- a cycle (D13).
--
-- franchise, master_franchise and centre tenants need an approved
-- franchise.applications or franchise.centre_requests row (D13, V-N5). The
-- franchise module is not built yet, so these types are refused until it
-- adds the source checks.

-- Which parent type each tenant type may have (FMS-01). HQ has no parent.
CREATE FUNCTION core.tenant_parent_type_allowed(p_child_type text, p_parent_type text)
  RETURNS boolean
  LANGUAGE sql
  IMMUTABLE
  PARALLEL SAFE
  RETURN CASE p_child_type
    WHEN 'region' THEN p_parent_type = 'hq'
    WHEN 'country' THEN p_parent_type IN ('hq', 'region')
    WHEN 'master_franchise' THEN p_parent_type IN ('hq', 'region', 'country')
    WHEN 'franchise' THEN p_parent_type IN ('hq', 'region', 'country', 'master_franchise')
    WHEN 'centre' THEN p_parent_type IN ('master_franchise', 'franchise')
    ELSE false
  END;
COMMENT ON FUNCTION core.tenant_parent_type_allowed(text, text) IS
  'Allowed parent type per tenant type (FMS-01); used by the tenant-tree functions.';
REVOKE ALL ON FUNCTION core.tenant_parent_type_allowed(text, text) FROM PUBLIC;

CREATE FUNCTION core.create_tenant(
  p_type text,
  p_parent_id uuid,
  p_name text,
  p_source_type text,
  p_source_id uuid,
  p_legal_name text,
  p_country_code text,
  p_timezone text
) RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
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
$fn$;
COMMENT ON FUNCTION core.create_tenant(text, uuid, text, text, uuid, text, text, text) IS
  'The only way to create a tenant (D13): scope, type and parent checks under the tree lock.';

CREATE FUNCTION core.reparent_tenant(
  p_tenant_id uuid,
  p_new_parent_id uuid,
  p_valid_from timestamptz
) RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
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
$fn$;
COMMENT ON FUNCTION core.reparent_tenant(uuid, uuid, timestamptz) IS
  'The only way to move a tenant (D13): HQ scope, type and cycle checks under the tree lock.';

-- Privileges first: the ACL moves with the ownership, and after the
-- hand-over app_migrator could no longer change it.
-- migration-safety: allow SECURITY_DEFINER, OWNER_TO, GRANT -- reason: the tenant-tree write functions, owned by the NOLOGIN fn_core_tenancy and executable only by app_api_hq (D3, 03 §2.19.3)
REVOKE ALL ON FUNCTION core.create_tenant(text, uuid, text, text, uuid, text, text, text),
  core.reparent_tenant(uuid, uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.tenant_parent_type_allowed(text, text) TO fn_core_tenancy;
-- app_api gets create_tenant() with the franchise module, for centres with
-- an approved centre request (03 §2.19.3); until then only HQ creates tenants.
GRANT EXECUTE ON FUNCTION core.create_tenant(text, uuid, text, text, uuid, text, text, text),
  core.reparent_tenant(uuid, uuid, timestamptz) TO app_api_hq;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; it is
-- granted only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_tenancy;
ALTER FUNCTION core.create_tenant(text, uuid, text, text, uuid, text, text, text)
  OWNER TO fn_core_tenancy;
ALTER FUNCTION core.reparent_tenant(uuid, uuid, timestamptz) OWNER TO fn_core_tenancy;
REVOKE CREATE ON SCHEMA core FROM fn_core_tenancy;
