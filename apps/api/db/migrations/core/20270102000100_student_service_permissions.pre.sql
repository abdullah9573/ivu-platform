-- The student's catalog codes for their own safeguarding reports and help
-- tickets (Milestone 2 task 2; SRS OPS-09, REG-04, CMS-SVC-02; role catalog:
-- the self-scope `student` role holds `safeguarding.report.create` and
-- `services.ticket.create`, Milestone 1 task 65; database design D3, D16).
--
-- As for core.applicant_may_report() and core.applicant_may_open_ticket(),
-- two NEW definers owned by fn_core_identity answer one boolean each:
-- whether the catalog's self-scope `student` role holds the code, so the
-- student routes follow the owner-approved catalog. Only the matching
-- services owner may execute each.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: two definers owned by the NOLOGIN fn_core_identity (D3), executable only by fn_services_safeguarding and fn_services_helpdesk as FUNCTION_GRANTS lists

CREATE FUNCTION core.student_may_report()
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM core.roles r
                   JOIN core.role_permissions rp ON rp.role_id = r.id
                  WHERE r.code = 'student' AND r.scope_level = 'self' AND r.status = 'active'
                    AND rp.permission_code = 'safeguarding.report.create');
COMMENT ON FUNCTION core.student_may_report() IS
  'Whether the self-scope student role holds safeguarding.report.create in the catalog (Milestone 2 task 2).';

CREATE FUNCTION core.student_may_open_ticket()
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM core.roles r
                   JOIN core.role_permissions rp ON rp.role_id = r.id
                  WHERE r.code = 'student' AND r.scope_level = 'self' AND r.status = 'active'
                    AND rp.permission_code = 'services.ticket.create');
COMMENT ON FUNCTION core.student_may_open_ticket() IS
  'Whether the self-scope student role holds services.ticket.create in the catalog (Milestone 2 task 2).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.student_may_report(), core.student_may_open_ticket() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.student_may_report() TO fn_services_safeguarding;
GRANT EXECUTE ON FUNCTION core.student_may_open_ticket() TO fn_services_helpdesk;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.student_may_report() OWNER TO fn_core_identity;
ALTER FUNCTION core.student_may_open_ticket() OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
