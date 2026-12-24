-- The caller's HQ lifecycle permission, for the list of pending franchise
-- lifecycle changes (Milestone 1 task 15 follow-up 15b; SRS FMS-08;
-- milestone Decisions 9 and 12; database design D3 "SECURITY DEFINER
-- rules").
--
-- The list (`GET /v1/franchise-lifecycle-changes?status=pending`) shows an
-- HQ caller only the changes they could approve or review: each change row
-- carries the permission its transition needs (`permission_code`, checked
-- against core.tenant_status_permission()), and the approval functions
-- check that code on HQ through core.holds_hq_permission(). This NEW
-- definer, owned by fn_core_identity like that helper, answers the same
-- question for the signed-in caller only (app.person_id(), never a person
-- from a parameter) and only for the four lifecycle codes of two-person
-- changes and suspension reviews; any other code is false. app_api executes
-- it in the list's WHERE clause.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: one definer owned by the NOLOGIN fn_core_identity (D3), executable only by app_api as FUNCTION_GRANTS lists; it answers one boolean about the caller's own HQ permission for four fixed codes

CREATE FUNCTION core.caller_holds_lifecycle_permission(p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_permission_code IN ('franchise.lifecycle.activate', 'franchise.lifecycle.suspend',
                               'franchise.lifecycle.reinstate', 'franchise.lifecycle.terminate')
    AND app.person_id() IS NOT NULL
    AND core.holds_hq_permission(app.person_id(), p_permission_code);
COMMENT ON FUNCTION core.caller_holds_lifecycle_permission(text) IS
  'The signed-in caller holds one of the four franchise lifecycle codes on HQ (pending change list, Milestone 1 task 15b).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_lifecycle_permission(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.caller_holds_lifecycle_permission(text) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_lifecycle_permission(text) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
