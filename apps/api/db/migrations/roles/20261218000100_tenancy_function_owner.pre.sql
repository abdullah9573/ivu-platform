-- The NOLOGIN owner of the tenant-tree write functions (database design D3
-- "Protected write paths", 03 §2.19.3; Milestone 0 task 8). Only
-- fn_core_tenancy writes core.tenants, core.tenant_parents and
-- core.tenant_closure, and only from inside core.create_tenant() and
-- core.reparent_tenant(). The other fn_core_* owners come with their
-- functions (task 12).
--
-- Roles are cluster-wide, so the block is idempotent like the login roles
-- migration: an existing role is accepted only when it cannot log in, has no
-- dangerous attribute and is a member of no role; otherwise it fails.
--
-- createrole_self_grant = 'set' makes PostgreSQL give app_migrator (the
-- creator) the SET option on the new role, without INHERIT, so the next
-- migrations can hand function ownership to it (ALTER FUNCTION ... OWNER TO
-- needs SET on the new owner). app_migrator never inherits its rights.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the tenant-tree SECURITY DEFINER functions (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_core_tenancy') THEN
    CREATE ROLE fn_core_tenancy NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_core_tenancy'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    -- fn_core_tenancy is a member of nothing ...
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_core_tenancy'
  ) OR EXISTS (
    -- ... and nobody is a member of it, except app_migrator, which holds it
    -- from createrole_self_grant to hand over function ownership.
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_core_tenancy'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_core_tenancy already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
