-- The caller's admissions permission on one tenant, for the eligibility
-- definers (Milestone 1 task 26; SRS CMS-ADM-03, OPS-03, Q-16; database
-- design D3 "SECURITY DEFINER rules"; decision log 2026-12-24).
--
-- The eligibility routes check their permission through OpenFGA; the
-- eligibility definers (owner fn_admissions_eligibility) check the same code
-- again in the database, so a route bug cannot let a franchise decide an
-- exception or confirm an identity (OPS-03: no local override). As for
-- core.caller_holds_franchise_permission() (20261223100150), a NEW definer
-- owned by fn_core_identity answers one boolean about the signed-in caller
-- (app.person_id(), never a person from a parameter) and one tenant, for
-- exactly the three eligibility codes; any other code is false, so the
-- admissions owner cannot ask about other permissions:
--   admissions.application.review           the counsellor of the handling
--                                           tenant (checks, the rule, the
--                                           exception request, documents)
--   admissions.eligibility_exception.decide the HQ admissions officer
--   admissions.identity.confirm             the HQ admissions officer
-- Only fn_admissions_eligibility may execute it.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_core_identity (D3), executable only by fn_admissions_eligibility as FUNCTION_GRANTS lists; it answers one boolean about the caller's own admissions permission on one tenant

CREATE FUNCTION core.caller_holds_admissions_permission(p_tenant_id uuid,
                                                        p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL
    AND p_permission_code IN ('admissions.application.review',
                              'admissions.eligibility_exception.decide',
                              'admissions.identity.confirm')
    AND app.person_id() IS NOT NULL
    AND core.has_permission(app.person_id(), p_tenant_id, p_permission_code);
COMMENT ON FUNCTION core.caller_holds_admissions_permission(uuid, text) IS
  'The signed-in caller holds one of the three eligibility permissions on the tenant (Milestone 1 task 26).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_admissions_permission(uuid, text) FROM PUBLIC;
GRANT USAGE ON SCHEMA core TO fn_admissions_eligibility;
GRANT EXECUTE ON FUNCTION core.caller_holds_admissions_permission(uuid, text)
  TO fn_admissions_eligibility;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_admissions_permission(uuid, text) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
