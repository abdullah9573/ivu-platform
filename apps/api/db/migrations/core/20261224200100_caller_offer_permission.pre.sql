-- The caller's admissions permission on one tenant, for the offer and appeal
-- definers (Milestone 1 task 27; SRS CMS-ADM-04; milestone Q-16, Decisions
-- 50; database design D3 "SECURITY DEFINER rules").
--
-- The offer routes check their permission through OpenFGA; the definers
-- (owner fn_admissions_offers) check the same code again in the database, so
-- a route bug cannot let a franchise decide an appeal or a stranger issue an
-- offer. core.caller_holds_admissions_permission() (20261224110200) is
-- owned by fn_core_identity and answers only the three eligibility codes; it
-- is not replaced. This NEW definer, owned by fn_core_identity like it,
-- answers one boolean about the signed-in caller (app.person_id(), never a
-- person from a parameter) and one tenant, for exactly two codes; any other
-- code is false:
--   admissions.application.review  the counsellor of the handling tenant
--                                  (review, waitlist, rejection, offers and
--                                  their conditions)
--   admissions.appeal.decide       the HQ admissions officer (appeals)
-- Only fn_admissions_offers may execute it.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_core_identity (D3), executable only by fn_admissions_offers as FUNCTION_GRANTS lists; it answers one boolean about the caller's own admissions permission on one tenant

CREATE FUNCTION core.caller_holds_offer_permission(p_tenant_id uuid, p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL
    AND p_permission_code IN ('admissions.application.review', 'admissions.appeal.decide')
    AND app.person_id() IS NOT NULL
    AND core.has_permission(app.person_id(), p_tenant_id, p_permission_code);
COMMENT ON FUNCTION core.caller_holds_offer_permission(uuid, text) IS
  'The signed-in caller holds one of the two offer and appeal permissions on the tenant (Milestone 1 task 27).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_offer_permission(uuid, text) FROM PUBLIC;
GRANT USAGE ON SCHEMA core TO fn_admissions_offers;
GRANT EXECUTE ON FUNCTION core.caller_holds_offer_permission(uuid, text) TO fn_admissions_offers;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_offer_permission(uuid, text) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
