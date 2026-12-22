-- The admissions permission check on the HQ tenant (Milestone 1 task 23,
-- security review finding on admissions.decide_lead_dispute(); SRS OPS-02;
-- database design D3 "SECURITY DEFINER rules"; decision log 2026-12-22).
--
-- core.holds_hq_permission() (20261221150000) is owned by fn_core_identity
-- and executable by fn_core_tenancy only. No migration can add a grant on
-- it: its owner is NOINHERIT and app_migrator holds it with SET but not
-- INHERIT, and role switching is forbidden here (rule forbidden-set-role).
-- So, as for other definer extensions (20261222110300), a NEW definer with
-- its own name, owned by the same fn_core_identity and handed over in the
-- same reviewed way, gives the admissions function owner the check:
--
-- core.caller_holds_hq_admissions_permission(p_permission_code) answers
-- one boolean: whether the signed-in caller (app.person_id(), never a
-- person from a parameter) holds an `admissions.*` permission on the HQ
-- tenant through a current grant. Any other permission code is false, so
-- the admissions owner cannot ask about other modules' permissions.
-- Only fn_admissions_dedupe may execute it (the dispute decision guard,
-- 20261222141100).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_core_identity (D3), executable only by fn_admissions_dedupe as FUNCTION_GRANTS lists; it answers one boolean about the caller's own admissions permission on HQ

CREATE FUNCTION core.caller_holds_hq_admissions_permission(p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_permission_code IS NOT NULL
    AND pg_catalog.starts_with(p_permission_code, 'admissions.')
    AND core.holds_hq_permission(app.person_id(), p_permission_code);
COMMENT ON FUNCTION core.caller_holds_hq_admissions_permission(text) IS
  'The signed-in caller holds the admissions permission on the HQ tenant (lead dispute decisions, Milestone 1 task 23).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_hq_admissions_permission(text) FROM PUBLIC;
GRANT USAGE ON SCHEMA core TO fn_admissions_dedupe;
GRANT EXECUTE ON FUNCTION core.caller_holds_hq_admissions_permission(text) TO fn_admissions_dedupe;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_hq_admissions_permission(text) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
