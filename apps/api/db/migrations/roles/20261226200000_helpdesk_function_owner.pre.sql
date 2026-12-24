-- The NOLOGIN owner of the helpdesk definers (Milestone 1 task 55; SRS
-- CMS-SVC-02, NFR-06, OPS-09, REG-06; database design D3 "SECURITY DEFINER
-- rules", D15):
--
-- fn_services_helpdesk owns the helpdesk definers: the only path to the
-- helpdesk rows of services.tickets (every kind but `safeguarding`), their
-- timeline services.helpdesk_events, their messages sensitive.ticket_messages
-- and the sensitive.case_access rows of the helpdesk's sensitive cases. It is
-- a role of its own, apart from fn_services_safeguarding: the policies of
-- each role see only its own kinds, so neither path can read or write the
-- other's cases (task 45's protections stay as they are).
--
-- Same idempotent pattern as fn_services_safeguarding (20261224300000): an
-- existing role is accepted only when it cannot log in, has no dangerous
-- attribute and is a member of no role; createrole_self_grant gives
-- app_migrator SET (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the helpdesk definers (D3, D15)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_services_helpdesk') THEN
    CREATE ROLE fn_services_helpdesk NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_services_helpdesk'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_services_helpdesk'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_services_helpdesk'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_services_helpdesk already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
