-- Franchise tenants from approved applications (Milestone 1 task 19; FMS-01,
-- FMS-05, FMS-08; database design D3 "Protected write paths" and "Source
-- reads across schemas inside definer functions", D13; database review
-- V-N5; decision log 2026-12-22).
--
-- How a definer function is extended (the question task 19 settles):
-- core.create_tenant() is owned by the NOLOGIN fn_core_tenancy, and
-- app_migrator holds that role only with SET, not INHERIT; role switching is
-- forbidden in migrations. So no migration can replace its body (CREATE OR
-- REPLACE), revoke its EXECUTE grants or drop it. A definer function is
-- therefore extended by a NEW definer function with its own name, owned by
-- the same role and handed over in the same reviewed way; the old function
-- keeps doing what it did. Here core.create_tenant() keeps creating regions
-- and countries only and keeps refusing franchise types, and
-- core.create_franchise_tenant() is the only way a franchise or master
-- franchise tenant is born.
--
-- core.create_franchise_tenant(p_application_id, p_timezone) takes the
-- source row, not a caller's description of it: the type, the parent, the
-- name and the country all come from the approved franchise.applications row
-- (its approval already checked every due-diligence check and approver !=
-- reviewer, 20261222110200). It
-- - needs a signed-in person holding franchise.application.decide on the
--   HQ tenant (core.holds_hq_permission(), Milestone 1 task 15), checked
--   before it takes any lock;
-- - runs only in READ COMMITTED, under the tree advisory lock (738685, 1);
-- - reads the application under its owner's policy, which shows approved
--   rows only, so a draft, a rejected or a pending application creates
--   nothing;
-- - returns the tenant already made from this application instead of a
--   second one (UNIQUE (source_type, source_id) on core.tenants backs it),
--   so a retried approval never creates two tenants;
-- - checks the parent is in the caller's scope, active and of an allowed
--   type, the country and the time zone;
-- - inserts the tenant in status `approved` (the birth status of task 15),
--   its parent row (the tree triggers write the audit event
--   core.tenant.created and the outbox event), its closure rows and the
--   first row of its status timeline.
--
-- EXECUTE goes to app_api (HQ deciders act in their own scope, where HQ, the
-- parent, is) and app_api_hq.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: the franchise-tenant write path, a definer owned by the NOLOGIN fn_core_tenancy and executable only by app_api and app_api_hq (D3, D13, V-N5); its status-history row uses fn_core_tenancy's existing grants

CREATE FUNCTION core.create_franchise_tenant(p_application_id uuid, p_timezone text)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_type text;
  v_parent_id uuid;
  v_name text;
  v_country text;
  v_parent core.tenants%ROWTYPE;
  v_id uuid;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'core.create_franchise_tenant() runs only in READ COMMITTED'
      USING ERRCODE = '25001';
  END IF;
  -- The permission first, so an unauthorised caller never holds the tree
  -- lock (review of task 19).
  IF v_me IS NULL OR NOT core.holds_hq_permission(v_me, 'franchise.application.decide') THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not create a franchise tenant'
      USING ERRCODE = '42501';
  END IF;

  -- Two-key form: the IVU namespace and the tree key (apps/api/AGENTS.md,
  -- platform/db/advisory-locks.ts), the same lock as every tree write.
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 1);

  -- The owner's policy shows approved applications only.
  SELECT a.proposed_type, a.proposed_parent_tenant_id, a.legal_entity_name, a.country_code
    INTO v_type, v_parent_id, v_name, v_country
    FROM franchise.applications a
   WHERE a.id = p_application_id AND a.status = 'approved';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.tenant_source_not_approved: no approved franchise application'
      USING ERRCODE = '42501';
  END IF;

  -- One approved application creates one tenant only (D13).
  SELECT t.id INTO v_id FROM core.tenants t
   WHERE t.source_type = 'franchise_application' AND t.source_id = p_application_id;
  IF FOUND THEN
    RETURN v_id;
  END IF;

  -- Scope first, so an out-of-scope parent and a missing one look the same
  -- (threat model PG-8).
  IF NOT (v_parent_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the parent tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_parent FROM core.tenants t WHERE t.id = v_parent_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the parent tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  IF v_parent.status <> 'active' THEN
    RAISE EXCEPTION 'core.tenant_parent_inactive: the parent tenant is not active'
      USING ERRCODE = '22023';
  END IF;
  IF v_type NOT IN ('franchise', 'master_franchise')
     OR NOT core.tenant_parent_type_allowed(v_type, v_parent.type) THEN
    RAISE EXCEPTION 'core.tenant_parent_type: a % tenant cannot sit under a % tenant', v_type,
      v_parent.type
      USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ref.countries c WHERE c.code = v_country) THEN
    RAISE EXCEPTION 'core.tenant_country_unknown: unknown country code' USING ERRCODE = '22023';
  END IF;
  IF p_timezone IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = p_timezone
  ) THEN
    RAISE EXCEPTION 'core.tenant_timezone_unknown: unknown time zone' USING ERRCODE = '22023';
  END IF;

  -- Born `approved` (task 15, core.tenant_birth_status_guard()); a new
  -- tenant lives in its parent's cell (D23).
  INSERT INTO core.tenants (type, name, legal_name, country_code, home_cell, timezone, status,
                            source_type, source_id)
  VALUES (v_type, v_name, v_name, v_country, v_parent.home_cell, p_timezone, 'approved',
          'franchise_application', p_application_id)
  RETURNING id INTO v_id;

  INSERT INTO core.tenant_parents (tenant_id, valid_from, parent_id)
  VALUES (v_id, pg_catalog.now(), v_parent_id);

  INSERT INTO core.tenant_closure (ancestor_id, descendant_id, depth)
  SELECT v_id, v_id, 0
  UNION ALL
  SELECT c.ancestor_id, v_id, c.depth + 1
    FROM core.tenant_closure c
   WHERE c.descendant_id = v_parent_id;

  -- The first row of the franchise's lifecycle timeline (FMS-08): codes only.
  INSERT INTO core.status_history (tenant_id, entity_type, entity_id, from_status, to_status,
                                   effective_at, reason_code, actor_type, actor_id)
  VALUES (v_id, 'core.tenant', v_id, NULL, 'approved', pg_catalog.now(),
          'franchise_application_approved', 'person', v_me);

  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION core.create_franchise_tenant(uuid, text) IS
  'The only way to create a franchise tenant (D13, V-N5): from an approved franchise application, once.';

-- Privileges first: the ACL moves with the ownership, and after the
-- hand-over app_migrator could no longer change it.
REVOKE ALL ON FUNCTION core.create_franchise_tenant(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.create_franchise_tenant(uuid, text) TO app_api, app_api_hq;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; it is
-- granted only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_tenancy;
ALTER FUNCTION core.create_franchise_tenant(uuid, text) OWNER TO fn_core_tenancy;
REVOKE CREATE ON SCHEMA core FROM fn_core_tenancy;
