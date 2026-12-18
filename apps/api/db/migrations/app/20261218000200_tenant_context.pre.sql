-- Tenant context functions (database design D3, D21; Milestone 0 task 8).
-- Policies read the caller's scope only through these functions, which read
-- transaction-local settings set by withTransactionContext()
-- (platform/db/context). They never read client input.
--
-- Every function FAILS CLOSED (decision log 2026-12-18, task 7 review): an
-- unset or empty setting means "no tenants", "no person" and "no all-tenant
-- scope"; a malformed value raises an error instead of widening access.
--
-- Bodies use the SQL-standard RETURN form, so they are parsed and bound at
-- creation time; a later search_path cannot change what they call.

-- The tenants in the caller's scope: their subtree from core.tenant_closure,
-- computed on the server from memberships (TEN-01). Unset or empty: '{}'.
CREATE FUNCTION app.tenant_ids() RETURNS uuid[]
  LANGUAGE sql
  STABLE
  PARALLEL SAFE
  RETURN coalesce(nullif(pg_catalog.current_setting('app.tenant_ids', true), ''), '{}')::uuid[];
COMMENT ON FUNCTION app.tenant_ids() IS
  'Tenants in the caller scope (D3), from app.tenant_ids; empty when unset (fails closed).';

-- The acting person, for self scope (D4). Unset or empty: NULL.
CREATE FUNCTION app.person_id() RETURNS uuid
  LANGUAGE sql
  STABLE
  PARALLEL SAFE
  RETURN nullif(pg_catalog.current_setting('app.person_id', true), '')::uuid;
COMMENT ON FUNCTION app.person_id() IS
  'The acting person (D4), from app.person_id; NULL when unset (fails closed).';

-- All-tenant scope (D3). True only when the setting is exactly 'on' AND the
-- session logged in as app_api_hq. session_user is the login role even
-- inside a SECURITY DEFINER function, and a login role cannot change it, so
-- a session of any other role that sets app.scope_all = 'on' by hand still
-- gets false (the ESLint ban is only a hint).
CREATE FUNCTION app.scope_all() RETURNS boolean
  LANGUAGE sql
  STABLE
  PARALLEL SAFE
  RETURN coalesce(pg_catalog.current_setting('app.scope_all', true), '') = 'on'
         AND SESSION_USER = 'app_api_hq'::name;
COMMENT ON FUNCTION app.scope_all() IS
  'All-tenant scope (D3): app.scope_all = on, and only in an app_api_hq session; false otherwise.';

-- The cell's HQ tenant (D2: HQ is a real tenant row). The HQ row never
-- changes id, so the function is IMMUTABLE and usable in CHECK constraints.
-- The same literal is HQ_TENANT_ID in platform/db/hq-tenant.ts.
CREATE FUNCTION app.hq_tenant_id() RETURNS uuid
  LANGUAGE sql
  IMMUTABLE
  PARALLEL SAFE
  RETURN '019b2a00-0000-7000-8000-000000000001'::uuid;
COMMENT ON FUNCTION app.hq_tenant_id() IS 'The HQ tenant id of this cell (D2, D3).';

REVOKE ALL ON FUNCTION app.tenant_ids(), app.person_id(), app.scope_all(), app.hq_tenant_id()
  FROM PUBLIC;

-- Policies run their expressions with the rights of the querying role, so
-- every login role needs EXECUTE; fn_core_tenancy needs them inside the
-- tenant-tree functions (D3 rule 4: scope from the context, never a parameter).
-- migration-safety: allow GRANT -- reason: every D17 login role and the tenancy function owner read the context through these functions
GRANT USAGE ON SCHEMA app TO fn_core_tenancy;
GRANT EXECUTE ON FUNCTION app.tenant_ids(), app.person_id(), app.scope_all(), app.hq_tenant_id()
  TO app_api, app_api_hq, app_worker, app_ai_gateway, app_ai_tutor, app_ai_grader, app_scoring,
     app_ai_ingest, app_outbox_relay, app_audit_sealer, app_audit_reader, app_reporting,
     app_consistency, app_refdata_sync, fn_core_tenancy;
GRANT EXECUTE ON FUNCTION app.uuidv7() TO fn_core_tenancy;

-- Key guard for tenant-owned tables (template db/templates/tenant-owned-table.sql;
-- review SEC-2). A row never moves to another tenant and never changes its
-- id: a BEFORE UPDATE trigger refuses it even for a role with full UPDATE
-- rights. Column grants already leave tenant_id and id out for app roles.
-- Trigger functions run without an EXECUTE check, so nobody gets EXECUTE.
CREATE FUNCTION app.refuse_tenant_key_change() RETURNS trigger
  LANGUAGE plpgsql
AS $fn$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'tenant_id and id never change on %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION app.refuse_tenant_key_change() IS
  'BEFORE UPDATE trigger for tenant-owned tables: tenant_id and id never change (SEC-2).';
REVOKE ALL ON FUNCTION app.refuse_tenant_key_change() FROM PUBLIC;
