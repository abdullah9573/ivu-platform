-- The NOLOGIN owner of the refund notice definers of Milestone 2 task 6
-- (database design D3 "SECURITY DEFINER rules"; SRS CMS-FIN-03, REG-06;
-- decision log 2026-12-24, task 54 follow-ups):
--
-- - fn_finance_notices: the only writer of finance.refund_notices (one
--   notice per succeeded refund, queued by a trigger on finance.refunds)
--   and the owner of the worker's read and publish definers.
--
-- Same idempotent pattern as fn_sis_courses (20261230400000).
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the refund notice definers (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_finance_notices') THEN
    CREATE ROLE fn_finance_notices NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_finance_notices'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_finance_notices'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_finance_notices'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_finance_notices already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
