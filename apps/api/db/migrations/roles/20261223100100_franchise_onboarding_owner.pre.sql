-- The NOLOGIN owner of the franchise onboarding definers (database design
-- D3 "SECURITY DEFINER rules"; Milestone 1 task 21; FMS-07, HEF-12): the
-- activation readiness read, which the lifecycle trigger on
-- core.tenant_status_changes calls for any franchise, the teach-out
-- funding read of the enrollment gate, and the funding re-check job's
-- reads and writes. No login role reads other tenants' onboarding data;
-- only these functions do, as this role.
--
-- Same idempotent pattern as fn_franchise_agreements (20261222150000).
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the franchise onboarding definers (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_franchise_onboarding') THEN
    CREATE ROLE fn_franchise_onboarding NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_franchise_onboarding'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_franchise_onboarding'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_franchise_onboarding'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_franchise_onboarding already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
