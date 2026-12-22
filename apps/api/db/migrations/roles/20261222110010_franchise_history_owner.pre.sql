-- The NOLOGIN owner of franchise.record_application_status() (database
-- design D3 "SECURITY DEFINER rules", D8; Milestone 1 task 19, review of the
-- franchise timeline). The trigger function that writes an application's
-- status timeline runs as this role, which alone may insert into
-- franchise.status_history; app_api has no insert there, so no caller can
-- write a timeline row that no status change explains (append-only history
-- that matters, AGENTS.md section 4).
--
-- Same idempotent pattern as fn_franchise_retention (20261222110000).
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner role of the franchise status-timeline trigger (D3, D8)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_franchise_history') THEN
    CREATE ROLE fn_franchise_history NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_franchise_history'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_franchise_history'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_franchise_history'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_franchise_history already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
