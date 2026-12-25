-- The student's own course change permission, for the course enrollment
-- definers (Milestone 1 task 29b; SRS CMS-SIS-03; owner decision
-- 2026-12-24, role catalog approval m1-owner-role-additions: the
-- self-scope `student` role holds `sis.enrolment.change_own`; database
-- design D3 "SECURITY DEFINER rules", D16).
--
-- The self-service add and drop routes check the code as a self rule; the
-- self definers (owner fn_sis_courses, next migrations) check it again in
-- the database, so the routes follow the owner-approved catalog. As for
-- core.student_may_request_letter() (20261230300100), a NEW definer owned
-- by fn_core_identity answers one boolean: whether the catalog's
-- self-scope `student` role holds the code (the definers check separately
-- that the caller is the student of the program enrollment).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: one definer owned by the NOLOGIN fn_core_identity (D3), executable only by fn_sis_courses, as FUNCTION_GRANTS lists

CREATE FUNCTION core.student_may_change_own_enrolment()
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM core.roles r
                   JOIN core.role_permissions rp ON rp.role_id = r.id
                  WHERE r.code = 'student' AND r.scope_level = 'self' AND r.status = 'active'
                    AND rp.permission_code = 'sis.enrolment.change_own');
COMMENT ON FUNCTION core.student_may_change_own_enrolment() IS
  'Whether the self-scope student role holds sis.enrolment.change_own in the catalog (Milestone 1 task 29b).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.student_may_change_own_enrolment() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.student_may_change_own_enrolment() TO fn_sis_courses;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.student_may_change_own_enrolment() OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
