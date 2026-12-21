-- The NOLOGIN owner of the ledger write functions (database design D3
-- "SECURITY DEFINER rules", D6; Milestone 1 task 17). The ledger is written
-- only through definer functions owned by this role: posting, reversal,
-- account and period opening, and period status changes. No app role holds
-- INSERT, UPDATE or DELETE on a ledger table, so a bug in module code cannot
-- write a journal line, a balance or a period outside these functions.
--
-- Same idempotent pattern as fn_notifications_retention (20261220004000): an
-- existing role is accepted only when it cannot log in, has no dangerous
-- attribute and is a member of no role; createrole_self_grant gives
-- app_migrator SET (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the ledger write functions (D3, D6)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_finance_ledger') THEN
    CREATE ROLE fn_finance_ledger NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_finance_ledger'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_finance_ledger'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_finance_ledger'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_finance_ledger already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
