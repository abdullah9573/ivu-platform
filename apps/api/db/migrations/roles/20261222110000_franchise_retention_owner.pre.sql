-- The NOLOGIN owner of franchise.purge_expired_idempotency_keys() (database
-- design D3 "SECURITY DEFINER rules", D13; data model 2.18: idempotency
-- keys are kept 24 hours, then purged; Milestone 1 task 19). The purge is a
-- cross-tenant retention job: a definer function owned by this role deletes
-- only keys past their retention, so app_worker never needs a policy that
-- reads idempotency keys across tenants.
--
-- Same idempotent pattern as fn_notifications_retention (20261220004000): an
-- existing role is accepted only when it cannot log in, has no dangerous
-- attribute and is a member of no role; createrole_self_grant gives
-- app_migrator SET (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the franchise idempotency-key retention purge (D3, data model 2.18)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_franchise_retention') THEN
    CREATE ROLE fn_franchise_retention NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_franchise_retention'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_franchise_retention'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_franchise_retention'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_franchise_retention already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
