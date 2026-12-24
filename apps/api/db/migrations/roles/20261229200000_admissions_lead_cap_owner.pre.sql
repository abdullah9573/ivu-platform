-- The NOLOGIN owner of the per-tenant daily lead limit (Milestone 1 task
-- 23b; owner decision 2026-12-23; database design D3 "SECURITY DEFINER
-- rules", D8; SRS OPS-02):
--
-- - fn_admissions_lead_cap owns admissions.set_lead_daily_cap(), the only
--   writer of admissions.lead_daily_caps, which checks in the database that
--   the signed-in caller is HQ staff allowed to change the franchise
--   (core.caller_may_set_lead_cap()).
--
-- Same idempotent pattern as fn_admissions_submit (20261223130000): an
-- existing role is accepted only when it cannot log in, has no dangerous
-- attribute and is a member of no role; createrole_self_grant gives
-- app_migrator SET (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the lead-limit definer (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_admissions_lead_cap') THEN
    CREATE ROLE fn_admissions_lead_cap NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_admissions_lead_cap'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_admissions_lead_cap'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_admissions_lead_cap'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_admissions_lead_cap already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
