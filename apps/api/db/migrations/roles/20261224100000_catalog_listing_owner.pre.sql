-- The NOLOGIN owner of the public catalog read model of Milestone 1 task
-- 22c (database design D3 "SECURITY DEFINER rules", D19; decision log
-- 2026-12-23, option A of PR #87):
--
-- - fn_admissions_listing owns admissions.sync_public_catalog_listing()
--   (the trigger that keeps admissions.public_catalog_listings in step with
--   admissions.catalog_entries in the same transaction),
--   admissions.refresh_public_catalog_listing() (the one copy step, under
--   the listing's advisory lock) and
--   admissions.reconcile_public_catalog_listings() (the worker's idempotent
--   repair and backfill). It alone writes the read model; its only policy
--   on admissions.catalog_entries sees published rows.
--
-- A role of its own, not fn_admissions_catalog: the public readers' owner
-- stays read-only, so no reader can ever write the read model.
--
-- Same idempotent pattern as fn_admissions_submit (20261223130000): an
-- existing role is accepted only when it cannot log in, has no dangerous
-- attribute and is a member of no role; createrole_self_grant gives
-- app_migrator SET (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the public catalog read model's sync trigger and repair (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_admissions_listing') THEN
    CREATE ROLE fn_admissions_listing NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_admissions_listing'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_admissions_listing'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_admissions_listing'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_admissions_listing already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
