-- The NOLOGIN owner of the tenant offboarding source reads and writes
-- (Milestone 1 task 52, go-live gate (e); SRS TEN-09 "revoke identities,
-- keys, integrations and domains; preserve authoritative student records
-- and legally required audit evidence; securely delete eligible local
-- copies"; database design D3 "SECURITY DEFINER rules"):
--
-- fn_tenant_offboarding owns the definers that each module gives the
-- offboarding of an exited franchise: disabling the franchise's payment
-- provider accounts (finance), listing its leads for key destruction
-- (admissions), and the rows of its operational export (admissions, sis,
-- finance). Each asks core.caller_may_offboard_tenant() first. The role
-- holds only the column grants those definers need.
--
-- Same idempotent pattern as fn_franchise_exit (20261230500000): an
-- existing role is accepted only when it cannot log in, has no dangerous
-- attribute and is a member of no role; createrole_self_grant gives
-- app_migrator SET (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the tenant offboarding definers (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_tenant_offboarding') THEN
    CREATE ROLE fn_tenant_offboarding NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_tenant_offboarding'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_tenant_offboarding'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_tenant_offboarding'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_tenant_offboarding already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
