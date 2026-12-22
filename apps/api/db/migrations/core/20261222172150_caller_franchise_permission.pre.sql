-- The caller's permission on a franchise, for the franchise module's
-- onboarding triggers and policies (Milestone 1 task 21, security review;
-- SRS FMS-07, OPS-05; database design D3 "SECURITY DEFINER rules"; decision
-- log 2026-12-22).
--
-- The onboarding routes check `franchise.lifecycle.activate` and the staff
-- check routes `core.membership.manage`; the database checks the same codes
-- again, so a route bug or a future read path cannot widen them. As for
-- core.caller_holds_hq_admissions_permission() (20261222141000), a NEW
-- definer owned by fn_core_identity answers one boolean about the signed-in
-- caller (app.person_id(), never a person from a parameter) and one tenant,
-- for exactly these two codes; any other code is false, so the franchise
-- triggers cannot ask about other permissions.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: three definers owned by the NOLOGIN fn_core_identity (D3), executable only as FUNCTION_GRANTS lists: two booleans about the caller (app_api) and one id list for the NOLOGIN onboarding definer owner

CREATE FUNCTION core.caller_holds_franchise_permission(p_tenant_id uuid, p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL
    AND p_permission_code IN ('franchise.lifecycle.activate', 'core.membership.manage')
    AND app.person_id() IS NOT NULL
    AND core.has_permission(app.person_id(), p_tenant_id, p_permission_code);
COMMENT ON FUNCTION core.caller_holds_franchise_permission(uuid, text) IS
  'The signed-in caller holds franchise.lifecycle.activate or core.membership.manage on the tenant (onboarding, Milestone 1 task 21).';

-- Whether a membership of the tenant is the signed-in caller's own,
-- whatever its status (commit security review of task 21): the staff-check
-- trigger refuses a check of one's own membership. A boolean about the
-- caller only.
CREATE FUNCTION core.membership_is_callers(p_tenant_id uuid, p_membership_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN app.person_id() IS NOT NULL
    AND EXISTS (SELECT 1 FROM core.memberships m
                 WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id
                   AND m.person_id = app.person_id());
COMMENT ON FUNCTION core.membership_is_callers(uuid, uuid) IS
  'The membership belongs to the signed-in caller (staff checks, Milestone 1 task 21).';

-- The tenant's current staff memberships (active, started, not ended),
-- ids only, for the activation readiness read: every one needs a current
-- passed training check (OPS-05; commit security review of task 21). Only
-- the franchise onboarding definer owner may run it.
CREATE FUNCTION core.current_staff_membership_ids(p_tenant_id uuid)
  RETURNS uuid[]
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT COALESCE(pg_catalog.array_agg(m.id), ARRAY[]::uuid[])
            FROM core.memberships m
           WHERE m.tenant_id = p_tenant_id AND m.status = 'active'
             AND m.valid_from <= pg_catalog.now()
             AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now()));
COMMENT ON FUNCTION core.current_staff_membership_ids(uuid) IS
  'Ids of the tenant''s current staff memberships (activation readiness, Milestone 1 task 21).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_franchise_permission(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION core.membership_is_callers(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION core.current_staff_membership_ids(uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA core TO fn_franchise_onboarding;
GRANT EXECUTE ON FUNCTION core.current_staff_membership_ids(uuid) TO fn_franchise_onboarding;
GRANT EXECUTE ON FUNCTION core.caller_holds_franchise_permission(uuid, text),
  core.membership_is_callers(uuid, uuid)
  TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_franchise_permission(uuid, text) OWNER TO fn_core_identity;
ALTER FUNCTION core.membership_is_callers(uuid, uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.current_staff_membership_ids(uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
