-- The caller's funding-check permission on a franchise, for the franchise
-- module's funding-check trigger (owner decision 2026-12-23 "A": HQ finance,
-- not the franchise director, checks a franchise's teach-out funding
-- evidence; SRS HEF-12, FINF-01; milestone Decisions 37; database design D3
-- "SECURITY DEFINER rules"; decision log 2026-12-23).
--
-- core.caller_holds_franchise_permission() (20261223100150) answers only
-- for `franchise.lifecycle.activate` and `core.membership.manage`, and no
-- migration can replace it: its owner fn_core_identity is NOINHERIT,
-- app_migrator holds it with SET but not INHERIT, and role switching is
-- forbidden here (rule forbidden-set-role). So, as in 20261222141000, a NEW
-- definer with its own name, owned by the same fn_core_identity and handed
-- over in the same reviewed way, answers one boolean: whether the signed-in
-- caller (app.person_id(), never a person from a parameter) holds
-- `franchise.funding.check` on one tenant. It takes no permission code, so
-- the franchise trigger cannot ask about any other permission.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_core_identity (D3), executable only by app_api as FUNCTION_GRANTS lists; it answers one boolean about the caller's own funding-check permission on one tenant

CREATE FUNCTION core.caller_holds_funding_check_permission(p_tenant_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL
    AND app.person_id() IS NOT NULL
    AND core.has_permission(app.person_id(), p_tenant_id, 'franchise.funding.check');
COMMENT ON FUNCTION core.caller_holds_funding_check_permission(uuid) IS
  'The signed-in caller holds franchise.funding.check on the tenant (teach-out funding checks, owner decision 2026-12-23).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_funding_check_permission(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.caller_holds_funding_check_permission(uuid) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_funding_check_permission(uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
