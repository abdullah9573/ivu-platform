-- NOLOGIN owners of the payment definer functions (Milestone 1 task 31;
-- database design D3 "SECURITY DEFINER rules", D6 "Webhooks"; data model
-- 2.11, 2.19.3; CMS-FIN-02, FINF-04):
--
-- - fn_finance_webhooks: owns finance.lookup_provider_account(), the one
--   cross-tenant read that maps a verified webhook's provider account to its
--   tenant, and finance.open_provider_account(), the only writer of the
--   provider account registry.
-- - fn_finance_payments: owns the payer's own checkout functions: open a
--   hosted checkout session for the caller's own issued invoice, record the
--   provider's session, and read the caller's own session. A student has no
--   tenant scope on the book, so these definers read only rows billed to
--   the calling person.
--
-- Same idempotent pattern as fn_finance_ledger (20261221001700): an
-- existing role is accepted only when it cannot log in, has no dangerous
-- attribute and is a member of no role; createrole_self_grant gives
-- app_migrator SET (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner roles of the payment definer functions (D3, D6)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_finance_webhooks') THEN
    CREATE ROLE fn_finance_webhooks NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_finance_webhooks'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_finance_webhooks'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_finance_webhooks'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_finance_webhooks already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_finance_payments') THEN
    CREATE ROLE fn_finance_payments NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_finance_payments'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_finance_payments'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_finance_payments'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_finance_payments already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
