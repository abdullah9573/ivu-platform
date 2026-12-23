-- The NOLOGIN owner of the eligibility definers of Milestone 1 task 26
-- (database design D3 "SECURITY DEFINER rules", D8; data model 2.6, 2.19;
-- SRS CMS-ADM-02, CMS-ADM-03, OPS-03):
--
-- - fn_admissions_eligibility owns the only writers of the append-only
--   eligibility checks, eligibility decisions and identity confirmations
--   (admissions.record_eligibility_check(), evaluate_eligibility(),
--   request_eligibility_exception(), decide_eligibility_exception(),
--   confirm_applicant_identity()) and the staff document reader
--   (admissions.staff_document_file()), each checking the caller's
--   permission in the database.
--
-- Same idempotent pattern as fn_admissions_submit (20261223130000): an
-- existing role is accepted only when it cannot log in, has no dangerous
-- attribute and is a member of no role; createrole_self_grant gives
-- app_migrator SET (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the eligibility definers (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_admissions_eligibility') THEN
    CREATE ROLE fn_admissions_eligibility NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_admissions_eligibility'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_admissions_eligibility'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_admissions_eligibility'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_admissions_eligibility already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
