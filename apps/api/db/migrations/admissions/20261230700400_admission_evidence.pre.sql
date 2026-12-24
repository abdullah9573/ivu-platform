-- The admission evidence of an enrolled application, for the student's
-- academic history (Milestone 1 task 67; SRS CMS-SIS-01 "academic
-- history", CMS-ADM-02; database design D3, D9, D14).
--
-- admissions.admission_evidence(p_application_id) (owner
-- fn_admissions_eligibility, which reads applications and their documents
-- for the eligibility steps; executable only by fn_sis_record) answers the
-- application number, the submission time, the answers' envelope and its
-- key id (the person's key, D14: only the API's key store decrypts it, and
-- the history shows the highest qualification only) and the documents'
-- kinds and verification state, never a file id. fn_sis_record calls it
-- only for an application behind a program enrollment the caller may read.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_admissions_eligibility (D3), executable only by fn_sis_record as FUNCTION_GRANTS lists; it answers an enrolled application's evidence summary

CREATE FUNCTION admissions.admission_evidence(p_application_id uuid)
  RETURNS TABLE (application_number text, submitted_at timestamptz, answers_dek_id uuid,
                 form_answers_enc bytea, documents jsonb)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT a.application_number, a.submitted_at, a.answers_dek_id, a.form_answers_enc,
         COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                            'kind', d.kind, 'attachedAt', d.created_at,
                            'verified', d.verified_at IS NOT NULL)
                          ORDER BY d.created_at, d.id)
                     FROM admissions.application_documents d
                    WHERE d.application_id = a.id), '[]'::jsonb)
    FROM admissions.applications a
   WHERE a.id = p_application_id AND a.submitted_at IS NOT NULL
$fn$;
COMMENT ON FUNCTION admissions.admission_evidence(uuid) IS
  'An enrolled application''s number, submission, encrypted answers and document summary, for the academic history (task 67); for fn_sis_record only.';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION admissions.admission_evidence(uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA admissions TO fn_sis_record;
GRANT EXECUTE ON FUNCTION admissions.admission_evidence(uuid) TO fn_sis_record;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_eligibility;
ALTER FUNCTION admissions.admission_evidence(uuid) OWNER TO fn_admissions_eligibility;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_eligibility;
