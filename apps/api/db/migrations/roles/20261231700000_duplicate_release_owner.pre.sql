-- The NOLOGIN owner of the duplicate-person link release definers of
-- Milestone 1 task 28c (database design D3 "SECURITY DEFINER rules"; owner
-- decision 2026-12-24 on duplicates; task 25):
--
-- - fn_admissions_release: the only writer of
--   admissions.duplicate_link_releases, the two-officer release of a
--   `linked` duplicate-person flag, and the owner of the guard that refuses
--   any other reopening of a linked flag.
--
-- Same idempotent pattern as fn_sis_courses (20261230400000).
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the link release definers (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_admissions_release') THEN
    CREATE ROLE fn_admissions_release NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_admissions_release'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_admissions_release'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_admissions_release'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_admissions_release already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
