-- The enrolment letter permission checks (Milestone 1 task 58; SRS
-- CMS-SIS-06; codes of task 65, approved on PR #61: `sis.letter.request`
-- of the self-scope `student` role, `sis.letter.approve` of the HQ
-- `registrar`; database design D3 "SECURITY DEFINER rules", D16; decision
-- log 2026-12-24).
--
-- The letter routes check their code (the request route a self rule, the
-- registrar routes through OpenFGA); the letter definers (owner
-- fn_sis_letters) check it again in the database, so a route bug cannot
-- let a student approve a letter or anyone request one for somebody else.
-- As for core.applicant_may_open_ticket() and
-- core.caller_holds_ticket_permission() (20261226200100), NEW definers owned
-- by fn_core_identity answer one boolean each:
--
--   core.student_may_request_letter(): whether the catalog's self-scope
--     `student` role holds `sis.letter.request`, so the request follows the
--     owner-approved catalog (the definer checks separately that the caller
--     is the student of the enrollment).
--   core.caller_may_approve_letters(): the signed-in caller (app.person_id(),
--     never a parameter) holds `sis.letter.approve` on the HQ tenant through
--     a standard grant: never break-glass, never while a suspected-takeover
--     removal is pending (core.holds_standard_permission(), TEN-05), because
--     approving issues an official document in IVU's name.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: two definers owned by the NOLOGIN fn_core_identity (D3), executable only by fn_sis_letters, as FUNCTION_GRANTS lists

CREATE FUNCTION core.student_may_request_letter()
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM core.roles r
                   JOIN core.role_permissions rp ON rp.role_id = r.id
                  WHERE r.code = 'student' AND r.scope_level = 'self' AND r.status = 'active'
                    AND rp.permission_code = 'sis.letter.request');
COMMENT ON FUNCTION core.student_may_request_letter() IS
  'Whether the self-scope student role holds sis.letter.request in the catalog (Milestone 1 task 58).';

CREATE FUNCTION core.caller_may_approve_letters()
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN app.person_id() IS NOT NULL
    AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[])
    AND core.holds_standard_permission(app.person_id(), app.hq_tenant_id(),
                                       'sis.letter.approve');
COMMENT ON FUNCTION core.caller_may_approve_letters() IS
  'The signed-in caller holds sis.letter.approve on HQ through a standard grant (Milestone 1 task 58).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.student_may_request_letter(), core.caller_may_approve_letters()
  FROM PUBLIC;
GRANT USAGE ON SCHEMA core TO fn_sis_letters;
GRANT EXECUTE ON FUNCTION core.student_may_request_letter(), core.caller_may_approve_letters()
  TO fn_sis_letters;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.student_may_request_letter() OWNER TO fn_core_identity;
ALTER FUNCTION core.caller_may_approve_letters() OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
