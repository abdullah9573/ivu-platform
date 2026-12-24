-- The NOLOGIN owner of the enrolment letter definers (Milestone 1 task 58;
-- SRS CMS-SIS-06 "Generate ... enrollment letters ... with approval and
-- audit", CMS-AWARD-03; database design D3 "SECURITY DEFINER rules", D4):
--
-- fn_sis_letters owns the definers that are the only path to
-- sis.enrolment_letters: the student's request, the registrar's queue,
-- approval, rejection and revocation, the student's own download and the
-- public verification. It reads the student record and the reference data
-- a letter states (program, awarding body word for word from the program
-- authorization) and nothing else; a role of its own, apart from
-- fn_sis_enrollment, so the enrollment writer gains no letter rights and
-- the letter path cannot write the record.
--
-- Same idempotent pattern as fn_services_helpdesk (20261226200000): an
-- existing role is accepted only when it cannot log in, has no dangerous
-- attribute and is a member of no role; createrole_self_grant gives
-- app_migrator SET (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the enrolment letter definers (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_sis_letters') THEN
    CREATE ROLE fn_sis_letters NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_sis_letters'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_sis_letters'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_sis_letters'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_sis_letters already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
