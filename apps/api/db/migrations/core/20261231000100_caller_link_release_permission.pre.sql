-- The caller's duplicate-person review permission, for the link release
-- definers (Milestone 1 task 28c; owner decision 2026-12-24 on duplicates;
-- task 25; database design D3 "SECURITY DEFINER rules").
--
-- The release routes check `admissions.duplicate_person.review` on the HQ
-- object through OpenFGA; the definers (owner fn_admissions_release) check
-- it again in the database. This NEW definer, owned by fn_core_identity like
-- the other caller checks, answers one boolean about the signed-in caller
-- (app.person_id(), never a person from a parameter) for that one code on
-- HQ. Only fn_admissions_release may execute it.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_core_identity (D3), executable only by fn_admissions_release as FUNCTION_GRANTS lists; it answers one boolean about the caller's own permission for one fixed code

CREATE FUNCTION core.caller_holds_link_release_permission()
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN app.person_id() IS NOT NULL
    AND core.holds_hq_permission(app.person_id(), 'admissions.duplicate_person.review');
COMMENT ON FUNCTION core.caller_holds_link_release_permission() IS
  'The signed-in caller holds admissions.duplicate_person.review on HQ (Milestone 1 task 28c).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_link_release_permission() FROM PUBLIC;
GRANT USAGE ON SCHEMA core TO fn_admissions_release;
GRANT EXECUTE ON FUNCTION core.caller_holds_link_release_permission() TO fn_admissions_release;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_link_release_permission() OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
