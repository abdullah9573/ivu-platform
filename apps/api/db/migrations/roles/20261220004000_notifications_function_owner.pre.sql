-- The NOLOGIN owner of notifications.purge_expired_delivery_keys() (database
-- design D3 "SECURITY DEFINER rules", D13; data model 2.15: delivery keys are
-- purged after 30 days; Milestone 1 task 7). The purge is a cross-tenant
-- retention job: a definer function owned by this role deletes only keys
-- past their retention, so app_worker never needs a policy that reads
-- delivery keys across tenants.
--
-- Same idempotent pattern as fn_core_idempotency (20261219000100): an existing
-- role is accepted only when it cannot log in, has no dangerous attribute and
-- is a member of no role; createrole_self_grant gives app_migrator SET
-- (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the delivery-key retention purge (D3, data model 2.15)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_notifications_retention') THEN
    CREATE ROLE fn_notifications_retention NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_notifications_retention'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_notifications_retention'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_notifications_retention'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_notifications_retention already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
