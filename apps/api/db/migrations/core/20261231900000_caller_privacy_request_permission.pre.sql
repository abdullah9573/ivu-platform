-- The caller's privacy request permission, for privacy's answers to the
-- accommodation erasure and export steps (Milestone 1 task 67c; SRS SEC-08;
-- database design D3 "SECURITY DEFINER rules", D15; security review of task
-- 67c).
--
-- The privacy officer's routes check `privacy.dsr.manage` on HQ; core's own
-- record export checks it again in the database. The accommodation steps
-- must too, or any app_api path with a request id could read or destroy a
-- student's special-category data. core.caller_holds_hq_privacy_permission()
-- is granted to app_api only and its owner cannot be given a new grant by a
-- migration, so this NEW definer, owned by fn_core_identity like the other
-- caller checks, answers one boolean about the signed-in caller
-- (app.person_id(), never a parameter) for that one code, counting a
-- standard grant only, never break-glass (TEN-05; as sis.accommodation.read
-- in core.caller_holds_record_permission(); security review of task 67c).
-- Only fn_privacy_requests may execute it.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_core_identity (D3), executable only by fn_privacy_requests as FUNCTION_GRANTS lists; it answers one boolean about the caller's own privacy.dsr.manage permission on HQ

CREATE FUNCTION core.caller_holds_privacy_request_permission() RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN app.person_id() IS NOT NULL
    AND core.holds_standard_permission(app.person_id(), app.hq_tenant_id(),
                                       'privacy.dsr.manage');
COMMENT ON FUNCTION core.caller_holds_privacy_request_permission() IS
  'The signed-in caller holds a standard grant of privacy.dsr.manage on the HQ tenant (Milestone 1 task 67c).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.caller_holds_privacy_request_permission() FROM PUBLIC;
GRANT USAGE ON SCHEMA core TO fn_privacy_requests;
GRANT EXECUTE ON FUNCTION core.caller_holds_privacy_request_permission() TO fn_privacy_requests;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.caller_holds_privacy_request_permission() OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
