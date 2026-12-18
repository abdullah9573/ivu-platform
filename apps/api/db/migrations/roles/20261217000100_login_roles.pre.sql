-- Per-service login roles (database design D17, D21; Milestone 0 task 7).
-- One login role and one pool per service. None owns a table, none is a
-- superuser, none has CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS, and none
-- is a member of app_migrator (the table owner) or rds_superuser. CI checks
-- all of this for every login role (platform/db/checks).
--
-- Roles are cluster-wide, so the block is idempotent: an existing role is
-- accepted only when its attributes are already safe and it is a member of no
-- other role; otherwise the migration fails instead of trying to repair it. No password is set here: the deploy
-- sets credentials (Secrets Manager or IAM authentication); local tests set
-- throwaway passwords. The list must match apps/api/src/platform/db/roles.ts.
--
-- migration-safety: allow DO_BLOCK, CREATE_ROLE, ALTER_ROLE, GRANT -- reason: creates the D17 login roles with safe attributes, per-role timeouts (threat model PG-11) and CONNECT on this database only
DO $roles$
DECLARE
  spec record;
BEGIN
  FOR spec IN
    SELECT *
    FROM (VALUES
      ('app_api', '15s', '60s'),
      ('app_api_hq', '15s', '60s'),
      ('app_worker', '60s', '300s'),
      ('app_ai_gateway', '15s', '60s'),
      ('app_ai_tutor', '15s', '60s'),
      ('app_ai_grader', '60s', '300s'),
      ('app_scoring', '60s', '300s'),
      ('app_ai_ingest', '60s', '300s'),
      ('app_outbox_relay', '60s', '300s'),
      ('app_audit_sealer', '60s', '300s'),
      ('app_audit_reader', '60s', '300s'),
      ('app_reporting', '300s', '900s'),
      ('app_consistency', '300s', '900s'),
      ('app_refdata_sync', '300s', '900s')
    ) AS roles (role_name, statement_timeout, transaction_timeout)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = spec.role_name) THEN
      EXECUTE pg_catalog.format(
        'CREATE ROLE %I LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
        spec.role_name
      );
    ELSIF EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles
      WHERE rolname = spec.role_name
        AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication
             OR NOT rolcanlogin)
    ) OR EXISTS (
      -- A membership in any role (a table owner, a pg_* built-in role) would
      -- hand the login role rights past RLS. Only rds_iam (Aurora IAM
      -- database login) is allowed, as in the database checks.
      SELECT 1
        FROM pg_catalog.pg_auth_members m
        JOIN pg_catalog.pg_roles r ON r.oid = m.member
        JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
       WHERE r.rolname = spec.role_name
         AND g.rolname <> 'rds_iam'
    ) THEN
      RAISE EXCEPTION 'login role % already exists with unsafe attributes or memberships',
        spec.role_name;
    END IF;

    -- Server-side limits: a stuck transaction must not hold the xid8 horizon
    -- that the audit sealer and outbox relays read (threat model PG-11).
    EXECUTE pg_catalog.format(
      'ALTER ROLE %I SET idle_in_transaction_session_timeout = %L',
      spec.role_name, '60s'
    );
    EXECUTE pg_catalog.format(
      'ALTER ROLE %I SET statement_timeout = %L',
      spec.role_name, spec.statement_timeout
    );
    -- PostgreSQL 17+: ends a whole transaction that runs too long, even when
    -- each of its statements is short.
    EXECUTE pg_catalog.format(
      'ALTER ROLE %I SET transaction_timeout = %L',
      spec.role_name, spec.transaction_timeout
    );
    -- The database was created with no PUBLIC access (docker/postgres/init).
    EXECUTE pg_catalog.format(
      'GRANT CONNECT ON DATABASE %I TO %I',
      pg_catalog.current_database(), spec.role_name
    );
  END LOOP;
END
$roles$;
