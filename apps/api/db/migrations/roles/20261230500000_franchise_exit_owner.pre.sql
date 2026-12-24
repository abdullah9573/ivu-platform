-- The NOLOGIN owner of the franchise exit definers (Milestone 1 task 51,
-- go-live gate (e); SRS FMS-10 "revoke local access on termination,
-- reconcile funds and transfer students to HQ or approved successor",
-- REG-06, §27 ExitPlan; database design D3 "SECURITY DEFINER rules"):
--
-- fn_franchise_exit owns two read definers of the exit: whether a step of
-- the exit case is done (franchise.exit_step_ready()) and what still stops
-- the exit (franchise.exit_blockers(), which the `-> exited` trigger asks).
-- They read the live staff count and the open student links through core
-- and sis read functions and the refund states of the franchise's book
-- directly; the role writes nothing. app_api writes franchise.exit_cases
-- under its guard trigger.
--
-- Same idempotent pattern as fn_services_helpdesk (20261226200000): an
-- existing role is accepted only when it cannot log in, has no dangerous
-- attribute and is a member of no role; createrole_self_grant gives
-- app_migrator SET (without INHERIT) only, to hand over function ownership.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the franchise exit definers (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_franchise_exit') THEN
    CREATE ROLE fn_franchise_exit NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_franchise_exit'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_franchise_exit'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_franchise_exit'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_franchise_exit already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
