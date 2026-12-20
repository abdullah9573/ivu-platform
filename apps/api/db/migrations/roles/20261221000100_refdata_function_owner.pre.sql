-- The NOLOGIN owner of core.record_refdata_run() (database design D2, D3
-- "SECURITY DEFINER rules", D23; Milestone 1 task 1). The reference-data
-- sync logs in as app_refdata_sync, which may write kind R tables only
-- (D2); its run record (kind G) and the run's audit event are written by a
-- definer function owned by this role, so app_refdata_sync never holds a
-- grant on a G table or on audit.events.
--
-- Same idempotent pattern as fn_core_tenancy (20261218000100): an existing
-- role is accepted only when it cannot log in, has no dangerous attribute and
-- is a member of no role; createrole_self_grant gives app_migrator SET
-- (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the reference-data run record (D2, D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_core_refdata') THEN
    CREATE ROLE fn_core_refdata NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_core_refdata'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_core_refdata'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_core_refdata'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_core_refdata already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
