-- Approved transfer credit for the student record (Milestone 1 task 29;
-- SRS CMS-ADM-06, HEF-02 "transfer credit only after authorized academic
-- approval"; task 56's hand-over, decision log 2026-12-24; database design
-- D3 "SECURITY DEFINER rules", D9).
--
-- admissions.approved_transfer_credits(p_application_id, p_after_decision_id,
-- p_limit) (owner fn_admissions_equivalence, the reader of the equivalence
-- tables; executable only by fn_sis_courses) answers the completed
-- approvals (outcome `approved`, the second approver's decision) of transfer
-- credit and prior learning: for one application, or, without one, a page of
-- every application's approvals after a decision id, oldest first, for the
-- worker's repair. The values are the approval's: the target course version
-- and the awarded credits, never typed by a person (task 56). Foreign
-- credentials are eligibility findings, not credit, and are never answered.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_admissions_equivalence (D3), executable only by fn_sis_courses as FUNCTION_GRANTS lists; it answers approved credit rows (ids, codes, credits and the source course) for the student record

CREATE FUNCTION admissions.approved_transfer_credits(p_application_id uuid,
                                                     p_after_decision_id uuid, p_limit integer)
  RETURNS TABLE (decision_id uuid, request_id uuid, application_id uuid, kind text,
                 target_course_version_id uuid, source_institution text,
                 source_course_code text, source_course_title text,
                 awarded_credits_x100 integer, awarded_credit_type text, decided_by uuid,
                 decided_at timestamptz)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT d.id, r.id, r.application_id, r.kind, r.target_course_version_id, r.source_institution,
         r.source_course_code, r.source_course_title, d.awarded_credits_x100,
         d.awarded_credit_type, d.decided_by, d.created_at
    FROM admissions.credit_transfer_decisions d
    JOIN admissions.credit_transfer_requests r ON r.id = d.request_id
   WHERE d.outcome = 'approved'
     AND r.kind IN ('transfer_credit', 'prior_learning')
     AND (p_application_id IS NULL OR r.application_id = p_application_id)
     AND (p_after_decision_id IS NULL OR d.id > p_after_decision_id)
   ORDER BY d.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 1), 1), 1000)
$fn$;
COMMENT ON FUNCTION admissions.approved_transfer_credits(uuid, uuid, integer) IS
  'Completed approvals of transfer credit and prior learning, for the student record (CMS-ADM-06, HEF-02; task 29); for fn_sis_courses only.';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION admissions.approved_transfer_credits(uuid, uuid, integer) FROM PUBLIC;
GRANT USAGE ON SCHEMA admissions TO fn_sis_courses;
GRANT EXECUTE ON FUNCTION admissions.approved_transfer_credits(uuid, uuid, integer)
  TO fn_sis_courses;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_equivalence;
ALTER FUNCTION admissions.approved_transfer_credits(uuid, uuid, integer)
  OWNER TO fn_admissions_equivalence;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_equivalence;
