-- The NOLOGIN owner of the course enrollment definers of Milestone 1 task
-- 29 (database design D3 "SECURITY DEFINER rules", D4; data model 2.7; SRS
-- CMS-SIS-03, FINF-07):
--
-- - fn_sis_courses: the only writer of course enrollments, section
--   memberships, waitlist entries, enrollment overrides and holds, and of
--   their rows in the sis status history; it reads the curriculum rules
--   (prerequisites, attempt limits) and the session deadlines it enforces.
--
-- Same idempotent pattern as fn_sis_enrollment (20261225000000): an
-- existing role is accepted only when it cannot log in, has no dangerous
-- attribute and is a member of no role; createrole_self_grant gives
-- app_migrator SET (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the course enrollment definers (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_sis_courses') THEN
    CREATE ROLE fn_sis_courses NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_sis_courses'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_sis_courses'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_sis_courses'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_sis_courses already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
