-- The NOLOGIN owner of the franchise exit follow-ups in admissions
-- (Milestone 2 task 10; database design D3 "SECURITY DEFINER rules"; SRS
-- FMS-10, REG-06; decision log 2026-12-24, tasks 51 and 52 follow-ups):
--
-- - fn_admissions_exit: the trigger that refuses a submission or a lead
--   conversion under an ended franchise, and the definer the exit calls to
--   withdraw the franchise's catalog entries and move its live
--   applications to HQ.
--
-- Same idempotent pattern as fn_sis_courses (20261230400000).
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the admissions exit follow-ups (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_admissions_exit') THEN
    CREATE ROLE fn_admissions_exit NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_admissions_exit'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_admissions_exit'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_admissions_exit'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_admissions_exit already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
