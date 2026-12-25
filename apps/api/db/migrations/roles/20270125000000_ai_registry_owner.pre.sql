-- The NOLOGIN owner of the AI agent registry definers (Milestone 2 task 18a;
-- SRS 18 agent lifecycle, AI-TEACH-01, OPS-07; database design D3
-- "SECURITY DEFINER rules"):
--
-- fn_ai_registry owns ai.callable_agent_version(), the only way the AI
-- gateway (app_ai_gateway) reads the registry: it answers for one version
-- whether it may be called for one purpose and tenant, and with which
-- provider and model, and nothing else. The gateway role has no grant on
-- any registry table.
--
-- Same idempotent pattern as fn_services_helpdesk (20261226200000): an
-- existing role is accepted only when it cannot log in, has no dangerous
-- attribute and is a member of no role; createrole_self_grant gives
-- app_migrator SET (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the AI agent registry definer (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_ai_registry') THEN
    CREATE ROLE fn_ai_registry NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_ai_registry'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_ai_registry'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_ai_registry'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_ai_registry already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
