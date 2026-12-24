-- The caller's HQ permission to decide an offer condition waiver, for the
-- waiver definers (Milestone 1 task 27b; SRS CMS-ADM-03 "route exceptions
-- to authorized officer", CMS-ADM-04, §18 "agents shall not ... approve
-- admissions exceptions", OPS-03; milestone Decisions 55; owner decision
-- 2026-12-24; database design D3 "SECURITY DEFINER rules").
--
-- A condition waiver is an admissions exception: it is decided by HQ
-- admissions officers with the code that decides eligibility exceptions
-- (`admissions.eligibility_exception.decide`, task 26), so no role-catalog
-- change is needed. The waiver definers (owner fn_admissions_offers) check
-- the code again in the database. core.caller_holds_admissions_permission()
-- (20261224110200) answers that code but only to fn_admissions_eligibility,
-- and core.caller_holds_offer_permission() (20261224200100) answers two other
-- codes; neither can be replaced (20261222110300). This NEW definer, owned by
-- fn_core_identity like them, answers one boolean about the signed-in caller
-- (app.person_id(), never a person from a parameter) and one tenant, for
-- exactly one code; any other code is false. Only fn_admissions_offers may
-- execute it.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_core_identity (D3), executable only by fn_admissions_offers as FUNCTION_GRANTS lists; it answers one boolean about the caller's own admissions permission on one tenant

CREATE FUNCTION core.caller_holds_waiver_permission(p_tenant_id uuid, p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL
    AND p_permission_code = 'admissions.eligibility_exception.decide'
    AND app.person_id() IS NOT NULL
    AND core.has_permission(app.person_id(), p_tenant_id, p_permission_code);
COMMENT ON FUNCTION core.caller_holds_waiver_permission(uuid, text) IS
  'The signed-in caller holds admissions.eligibility_exception.decide on the tenant, for offer condition waivers (Milestone 1 task 27b).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_waiver_permission(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.caller_holds_waiver_permission(uuid, text) TO fn_admissions_offers;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_waiver_permission(uuid, text) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
