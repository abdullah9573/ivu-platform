-- The NOLOGIN owners of the admissions definer functions (database design
-- D3 "SECURITY DEFINER rules", D14; data model 2.6, 2.18, 2.19; Milestone 1
-- task 23):
--
-- - fn_admissions_dedupe owns admissions.check_duplicate_lead() and
--   admissions.decide_lead_dispute(): the only paths that compare a lead's
--   blind indexes with other tenants' leads, write duplicate checks and
--   disputes, and move a lead into or out of `disputed` (OPS-02, PG-12).
-- - fn_admissions_retention owns admissions.purge_expired_idempotency_keys(),
--   the 24-hour retention purge of the module's idempotency keys (OBX-6).
--
-- Same idempotent pattern as fn_finance_ledger (20261221001700): an existing
-- role is accepted only when it cannot log in, has no dangerous attribute
-- and is a member of no role; createrole_self_grant gives app_migrator SET
-- (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner roles of the admissions definer functions (D3, D14)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_admissions_dedupe') THEN
    CREATE ROLE fn_admissions_dedupe NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_admissions_dedupe'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_admissions_dedupe'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_admissions_dedupe'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_admissions_dedupe already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_admissions_retention') THEN
    CREATE ROLE fn_admissions_retention NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_admissions_retention'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_admissions_retention'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_admissions_retention'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_admissions_retention already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
