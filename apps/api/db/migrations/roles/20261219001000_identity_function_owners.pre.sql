-- The NOLOGIN owners of the identity write and read paths (database design
-- D3 "Protected write paths" and "SECURITY DEFINER rules", D14, D16; data
-- model 2.19.3, 2.19.8; Milestone 0 task 12):
--
--   fn_core_memberships  memberships, invitations, new staff persons and
--                        self-registered persons (with their accounts)
--   fn_core_person_links core.person_tenant_links (scope-defining)
--   fn_core_grants       core.role_grants and its approval and
--                        separation-of-duties guards
--   fn_core_identity     account, session and service lookups for the
--                        sign-in guard, account status and token cut-offs
--
-- Same pattern as fn_core_tenancy (20261218000100): idempotent; an existing
-- role is accepted only when it cannot log in, has no dangerous attribute,
-- is a member of nothing, and only app_migrator is a member of it.
-- createrole_self_grant = 'set' gives app_migrator SET (not INHERIT) on each
-- new role, so later migrations can hand function ownership to it.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner roles of the identity SECURITY DEFINER functions (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['fn_core_memberships', 'fn_core_person_links', 'fn_core_grants',
                                'fn_core_identity']
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
      EXECUTE pg_catalog.format(
        'CREATE ROLE %I NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS', v_role);
    ELSIF EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles
       WHERE rolname = v_role
         AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
              OR rolreplication)
    ) OR EXISTS (
      SELECT 1
        FROM pg_catalog.pg_auth_members m
        JOIN pg_catalog.pg_roles r ON r.oid = m.member
       WHERE r.rolname = v_role
    ) OR EXISTS (
      SELECT 1
        FROM pg_catalog.pg_auth_members m
        JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
        JOIN pg_catalog.pg_roles r ON r.oid = m.member
       WHERE g.rolname = v_role
         AND r.rolname <> 'app_migrator'
    ) THEN
      RAISE EXCEPTION 'role % already exists with unsafe attributes or memberships', v_role;
    END IF;
  END LOOP;
END
$roles$;
