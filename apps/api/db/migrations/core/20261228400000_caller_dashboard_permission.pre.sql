-- The caller's dashboard permission on a franchise, for the helpdesk's
-- ticket counts of the franchise dashboard (Milestone 1 task 34; SRS OPS-01,
-- §27 `GET /v1/franchises/{id}/dashboard`; database design D3 "SECURITY
-- DEFINER rules"; decision log 2026-12-24).
--
-- The dashboard route checks `franchise.dashboard.read` through OpenFGA;
-- the helpdesk's count definer (owner fn_services_helpdesk, next migration)
-- checks the same code again in the database, so a route bug cannot let a
-- caller count another franchise's tickets. As for
-- core.caller_holds_ticket_permission() (20261226200100), a NEW definer
-- owned by fn_core_identity answers one boolean about the signed-in caller
-- (app.person_id(), never a person from a parameter) and one tenant, for
-- exactly this one code.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: one definer owned by the NOLOGIN fn_core_identity (D3), executable only by fn_services_helpdesk, as FUNCTION_GRANTS lists

CREATE FUNCTION core.caller_holds_dashboard_permission(p_tenant_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL
    AND app.person_id() IS NOT NULL
    AND core.has_permission(app.person_id(), p_tenant_id, 'franchise.dashboard.read');
COMMENT ON FUNCTION core.caller_holds_dashboard_permission(uuid) IS
  'The signed-in caller holds franchise.dashboard.read on the tenant (franchise dashboard, Milestone 1 task 34).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_dashboard_permission(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.caller_holds_dashboard_permission(uuid) TO fn_services_helpdesk;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_dashboard_permission(uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
