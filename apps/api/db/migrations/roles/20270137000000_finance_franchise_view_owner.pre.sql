-- The NOLOGIN owner of the franchise view of the HQ book (Milestone 2 task
-- 8b; SRS CMS-FIN-06, OPS-01; decision log 2026-12-27, Milestone 1 task 66
-- open question 1; database design D3 "SECURITY DEFINER rules"):
--
-- - fn_finance_franchise_view: owns finance.franchise_hq_invoices(), the
--   one definer that shows a franchise's finance staff the HQ book's
--   invoices of the franchise's own linked students. It reads HQ-book rows
--   only through its own policies and writes nothing.
--
-- Same idempotent pattern as fn_finance_notices (20270107000000).
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the franchise view definer (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_finance_franchise_view') THEN
    CREATE ROLE fn_finance_franchise_view NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_finance_franchise_view'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_finance_franchise_view'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_finance_franchise_view'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_finance_franchise_view already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
