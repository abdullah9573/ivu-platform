-- The franchise a signed-in student's safeguarding reports and help tickets
-- go to (Milestone 2 task 2, carry-over of Milestone 1 task 28; SRS OPS-09,
-- REG-04, CMS-SVC-02; database design D3, D9).
--
-- The services definers decide a student's case tenant in the database,
-- never from the request: the franchise of the student's current
-- delivering, successor or teach-out link (sis.student_tenant_links), the
-- latest one when there are several. This NEW definer, owned by
-- fn_sis_links (which reads every link), answers that one tenant id for the
-- signed-in caller only (app.person_id(), never a person from a
-- parameter), or NULL. Only the two services owners may execute it.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: one definer owned by the NOLOGIN fn_sis_links (D3), executable only by fn_services_safeguarding and fn_services_helpdesk as FUNCTION_GRANTS lists; it answers one tenant id for the caller's own student record

CREATE FUNCTION sis.caller_case_tenant()
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT l.tenant_id FROM sis.student_tenant_links l
           WHERE app.person_id() IS NOT NULL AND l.student_id = app.person_id()
             AND l.reason IN ('delivering', 'successor', 'teach_out')
             AND l.valid_from <= pg_catalog.now()
             AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now())
           ORDER BY l.valid_from DESC, l.id DESC
           LIMIT 1);
COMMENT ON FUNCTION sis.caller_case_tenant() IS
  'The tenant of the signed-in student''s current delivering, successor or teach-out link, or NULL (Milestone 2 task 2).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.caller_case_tenant() FROM PUBLIC;
GRANT USAGE ON SCHEMA sis TO fn_services_safeguarding, fn_services_helpdesk;
GRANT EXECUTE ON FUNCTION sis.caller_case_tenant() TO fn_services_safeguarding, fn_services_helpdesk;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_links;
ALTER FUNCTION sis.caller_case_tenant() OWNER TO fn_sis_links;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_links;
