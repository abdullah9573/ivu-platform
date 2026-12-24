-- The NOLOGIN owner of the renewal definers of Milestone 1 task 50 (go-live
-- gate (e); SRS FMS-10 "notify owners before expiry, track remediation and
-- renewal", FMS-08; database design D3 "SECURITY DEFINER rules", D8, D9):
--
-- - fn_franchise_renewal owns the worker's renewal reminders, the overdue
--   remediation escalation, the renewal notices and their publication, and
--   the agreement-lapse read of the expiry trigger. It reads every
--   franchise's agreements and renewal rows inside those definers and is
--   the only writer of reminders and notices.
--
-- Same idempotent pattern as fn_admissions_offers (20261224200000): an
-- existing role is accepted only when it cannot log in, has no dangerous
-- attribute and is a member of no role; createrole_self_grant gives
-- app_migrator SET (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the renewal definers (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_franchise_renewal') THEN
    CREATE ROLE fn_franchise_renewal NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_franchise_renewal'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_franchise_renewal'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_franchise_renewal'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_franchise_renewal already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
