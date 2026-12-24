-- The NOLOGIN owners of the privacy module's definers (database design D3
-- "SECURITY DEFINER rules", D14; Milestone 1 task 46; SRS SEC-08, TEN-06):
--
-- - fn_privacy_requests: the status-timeline trigger of data-subject
--   requests and legal holds (no app role writes a timeline row that no
--   status change explains), and privacy.request_allows(), the one check
--   core's privacy functions ask before they erase or read a person for an
--   export (an approved erasure with a second approver and no legal hold,
--   or an access request in progress).
-- - fn_privacy_retention: the retention purges of the privacy schema (the
--   module's idempotency keys and expired export packages); its policies
--   see expired or purgeable rows only.
--
-- Same idempotent pattern as fn_franchise_agreements (20261222150000).
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE -- reason: creates the NOLOGIN owner roles of the privacy request and retention definers (D3)
SET LOCAL createrole_self_grant = 'set';

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_privacy_requests') THEN
    CREATE ROLE fn_privacy_requests NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_privacy_requests'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_privacy_requests'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_privacy_requests'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_privacy_requests already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fn_privacy_retention') THEN
    CREATE ROLE fn_privacy_retention NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = 'fn_privacy_retention'
       AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb
            OR rolreplication)
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE r.rolname = 'fn_privacy_retention'
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
      JOIN pg_catalog.pg_roles r ON r.oid = m.member
     WHERE g.rolname = 'fn_privacy_retention'
       AND r.rolname <> 'app_migrator'
  ) THEN
    RAISE EXCEPTION 'role fn_privacy_retention already exists with unsafe attributes or memberships';
  END IF;
END
$roles$;
