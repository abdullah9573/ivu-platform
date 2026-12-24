-- The NOLOGIN owner of the student transfer definers of Milestone 1 task 30
-- (database design D3 "SECURITY DEFINER rules", D4; data model 2.7; SRS
-- OPS-06, FMS-08, REG-06; owner decision 2026-12-19):
--
-- - fn_sis_transfers: the only writer of sis.transfers and its timeline
--   sis.transfer_events; it asks fn_sis_links (the only writer of the
--   scope-defining student links) to move the links when HQ approves a
--   transfer, and sets the delivering tenant of later course enrollments.
--
-- Same idempotent pattern as fn_sis_courses (20261230400000).
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the student transfer definers (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_sis_transfers') THEN
    CREATE ROLE fn_sis_transfers NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_sis_transfers'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_sis_transfers'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_sis_transfers'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_sis_transfers already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
