-- The NOLOGIN owner of the deposit payment reader of Milestone 2 task 5
-- (database design D3 "SECURITY DEFINER rules"; Q-8, Decisions 55):
--
-- - fn_finance_deposits: the owner of finance.intake_deposit() and
--   finance.paid_deposit_conditions(), whose only policies see HQ default
--   deposit fees, applicant deposit invoices, their allocations and
--   hosted-checkout payments: admissions learns whether an intake asks for a
--   deposit and which deposit conditions are paid, without any other
--   finance read.
--
-- Same idempotent pattern as fn_admissions_release (20261231700000).
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the deposit payment reader (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_finance_deposits') THEN
    CREATE ROLE fn_finance_deposits NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_finance_deposits'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_finance_deposits'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_finance_deposits'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_finance_deposits already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
