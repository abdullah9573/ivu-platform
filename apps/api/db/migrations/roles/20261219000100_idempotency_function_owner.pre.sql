-- The NOLOGIN owner of core.purge_expired_idempotency_keys() (database design
-- D3 "SECURITY DEFINER rules", D13; threat model OBX-6; Milestone 0 task 10).
-- The purge is a cross-tenant retention job: a definer function owned by this
-- role deletes only expired rows, so app_worker never needs a policy that
-- reads idempotency keys across tenants.
--
-- Same idempotent pattern as fn_core_tenancy (20261218000100): an existing
-- role is accepted only when it cannot log in, has no dangerous attribute and
-- is a member of no role; createrole_self_grant gives app_migrator SET
-- (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the idempotency retention purge (D3, OBX-6)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_core_idempotency') THEN
    CREATE ROLE fn_core_idempotency NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_core_idempotency'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_core_idempotency'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_core_idempotency'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_core_idempotency already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
