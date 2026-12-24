-- The franchise a signed-in student's safeguarding reports and help tickets
-- go to (Milestone 2 task 2, carry-over of Milestone 1 task 28; SRS OPS-09,
-- REG-04, CMS-SVC-02; database design D3, D9).
--
-- The services definers decide a student's case tenant in the database,
-- never from the request. For a person with a student record (a student
-- has a link from their first program enrollment on, so any link of the
-- person, current or ended, marks them as one):
--   * their one current delivering, successor or teach-out link's franchise
--     (sis.student_tenant_links), while that franchise is still active;
--   * HQ when they have two or more current links (mid-transfer), when the
--     franchise is no longer active (suspended, expired, terminated, exited;
--     core.tenant_no_longer_active()), or when they have no current link.
-- (Decisions 2026-12-25 under standing authority: students are protected
-- and a safeguarding report is never refused.) NULL for a person without a
-- student record, whose applicant rules then apply. This NEW definer, owned
-- by fn_sis_links (which reads every link), answers for the
-- signed-in caller only (app.person_id(), never a person from a parameter).
-- Only the two services owners may execute it.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: one definer owned by the NOLOGIN fn_sis_links (D3), executable only by fn_services_safeguarding and fn_services_helpdesk as FUNCTION_GRANTS lists; it answers one tenant id for the caller's own student record

CREATE FUNCTION sis.caller_case_tenant()
  RETURNS uuid
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_tenants uuid[];
BEGIN
  IF v_me IS NULL
     OR NOT EXISTS (SELECT 1 FROM sis.student_tenant_links l WHERE l.student_id = v_me) THEN
    RETURN NULL;
  END IF;
  SELECT pg_catalog.array_agg(DISTINCT l.tenant_id) INTO v_tenants
    FROM sis.student_tenant_links l
   WHERE l.student_id = v_me AND l.reason IN ('delivering', 'successor', 'teach_out')
     AND l.valid_from <= pg_catalog.now()
     AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now());
  -- One current franchise that is still active; HQ otherwise.
  IF pg_catalog.cardinality(v_tenants) = 1
     AND NOT core.tenant_no_longer_active(v_tenants[1]) THEN
    RETURN v_tenants[1];
  END IF;
  RETURN app.hq_tenant_id();
END
$fn$;
COMMENT ON FUNCTION sis.caller_case_tenant() IS
  'A signed-in student''s case tenant: their one current, still active franchise, else HQ; NULL without a student record (Milestone 2 task 2).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.caller_case_tenant() FROM PUBLIC;
GRANT USAGE ON SCHEMA sis TO fn_services_safeguarding, fn_services_helpdesk;
GRANT EXECUTE ON FUNCTION sis.caller_case_tenant() TO fn_services_safeguarding, fn_services_helpdesk;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_links;
ALTER FUNCTION sis.caller_case_tenant() OWNER TO fn_sis_links;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_links;
