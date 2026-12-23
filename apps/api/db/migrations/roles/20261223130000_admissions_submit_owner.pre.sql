-- The NOLOGIN owner of the application definers of Milestone 1 task 24
-- (database design D3 "SECURITY DEFINER rules", D14; data model 2.6, 2.19):
--
-- - fn_admissions_submit owns admissions.submit_application() (the only
--   path from draft to submitted: the handling tenant from the published
--   catalog entry, never from the caller, the server-made application
--   number and the conversion of the person's open lead in that tenant) and
--   admissions.shred_converted_leads() (the erasure step that clears the
--   blind indexes of leads converted into the person's applications, D14).
--
-- Same idempotent pattern as fn_admissions_dedupe (20261222120000): an
-- existing role is accepted only when it cannot log in, has no dangerous
-- attribute and is a member of no role; createrole_self_grant gives
-- app_migrator SET (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the application submission and converted-lead erasure definers (D3, D14)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_admissions_submit') THEN
    CREATE ROLE fn_admissions_submit NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_admissions_submit'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_admissions_submit'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_admissions_submit'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_admissions_submit already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
