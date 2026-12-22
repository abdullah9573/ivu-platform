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
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_core_identity (D3), executable only by app_api as FUNCTION_GRANTS lists; it answers one boolean about the caller's own permission on one tenant, for two fixed codes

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

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_franchise_permission(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.caller_holds_franchise_permission(uuid, text) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_franchise_permission(uuid, text) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
