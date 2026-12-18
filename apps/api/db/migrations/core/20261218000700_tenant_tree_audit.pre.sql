-- The tenant-tree write paths audit themselves (database design D3 "SECURITY
-- DEFINER rules" rule 5, D12; data model 2.19.3, 2.19.5; threat model AUD-4;
-- decision log 2026-12-18, task 8 review SF-1; Milestone 0 task 9).
--
-- core.create_tenant() and core.reparent_tenant() are owned by the NOLOGIN
-- fn_core_tenancy role, and app_migrator holds that role only with SET, not
-- INHERIT, so no migration can replace their bodies (CREATE OR REPLACE needs
-- the owner's rights, and role switching is forbidden in migrations). Both
-- functions insert exactly one core.tenant_parents row per change, so an
-- AFTER INSERT trigger on that table writes the audit event instead: it runs
-- inside the definer function, as fn_core_tenancy, in the same transaction.
-- A rolled-back create or re-parent therefore leaves no event, and any
-- future write path into the tree is audited too.
--
-- Events go to the HQ stream (app.hq_tenant_id()) with fixed codes:
-- `core.tenant.created` and `core.tenant.reparented`, category `admin`,
-- target `core.tenant`. Details are plain canonical JSON of registered
-- schemas holding only IDs and the tenant type code. The actor is the
-- person in the transaction context, or `system` when there is none.
--
-- migration-safety: allow AUDIT_SCHEMA, GRANT -- reason: fn_core_tenancy gets the audit writer column grants and an HQ-stream insert policy (data model 2.19.5), and the two tenant-tree detail schemas are registered

-- The owner of the tree functions writes tenant-tree events, on the HQ
-- stream only, with the same column grants as every audit writer.
GRANT USAGE ON SCHEMA audit TO fn_core_tenancy;
GRANT INSERT (tenant_id, occurred_at, schema_version, category, action, outcome, reason_code,
              severity, actor_type, actor_id, actor_session_id, auth_method, mfa_level,
              role_grant_id, on_behalf_of_actor_id, agent_config_version_id, agent_run_id,
              target_type, target_id, target_tenant_id, acting_scope_tenant_id, request_id,
              correlation_id, route, context_key_id, src_ip_enc, user_agent_enc,
              subject_person_id, details_dek_id, details)
  ON audit.events TO fn_core_tenancy;
CREATE POLICY events_insert_tenancy ON audit.events FOR INSERT TO fn_core_tenancy
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND category = 'admin'
              AND action IN ('core.tenant.created', 'core.tenant.reparented'));
-- The insert guard reads the registered schemas as the inserting role.
GRANT SELECT ON audit.detail_schemas TO fn_core_tenancy;
CREATE POLICY detail_schemas_select_tenancy ON audit.detail_schemas FOR SELECT
  TO fn_core_tenancy
  USING (true);

-- The two detail schemas, also in AUDIT_DETAIL_SCHEMAS (a test compares
-- them). approved_by is the HQ tenant: no person rows exist yet (task 12);
-- the approval is this reviewed migration.
INSERT INTO audit.detail_schemas (action, schema_version, allowed_keys, json_schema, approved_by,
                                  approved_at)
VALUES
  ('core.tenant.created', 1, ARRAY['parent_tenant_id', 'tenant_type'],
   '{"type": "object", "additionalProperties": false,
     "required": ["parent_tenant_id", "tenant_type"],
     "properties": {
       "parent_tenant_id": {"type": "string", "format": "uuid"},
       "tenant_type": {"enum": ["region", "country", "master_franchise", "franchise", "centre"]}}}',
   app.hq_tenant_id(), '2026-12-18T00:00:00Z'),
  ('core.tenant.reparented', 1, ARRAY['new_parent_tenant_id', 'old_parent_tenant_id'],
   '{"type": "object", "additionalProperties": false,
     "required": ["new_parent_tenant_id", "old_parent_tenant_id"],
     "properties": {
       "new_parent_tenant_id": {"type": "string", "format": "uuid"},
       "old_parent_tenant_id": {"type": "string", "format": "uuid"}}}',
   app.hq_tenant_id(), '2026-12-18T00:00:00Z');

-- Runs as the inserting role (fn_core_tenancy inside the tree functions).
-- A new parent row with a predecessor closed at its valid_from is a
-- re-parent; one without is a new tenant. Details are built in canonical
-- (RFC 8785) form: sorted keys, no spaces, values are UUIDs and a type code.
CREATE FUNCTION core.audit_tenant_tree_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_previous_parent uuid;
  v_type text;
  v_person uuid := app.person_id();
  v_action text;
  v_details text;
BEGIN
  -- Only the tree functions are application actions. A direct write by the
  -- table owner (a migration or a repair) is not one; database activity
  -- logging covers it (Milestone 1), and the owner could remove the trigger.
  -- Any other role fails closed: a future INSERT grant can never write the
  -- tree without an audit event.
  IF CURRENT_USER <> 'fn_core_tenancy'::name THEN
    IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'audit.tenant_tree_unaudited_writer: only the tenant-tree functions write the tree'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.parent_id INTO v_previous_parent
    FROM core.tenant_parents p
   WHERE p.tenant_id = NEW.tenant_id
     AND p.valid_to = NEW.valid_from
     AND p.valid_from < NEW.valid_from;
  IF FOUND THEN
    v_action := 'core.tenant.reparented';
    v_details := '{"new_parent_tenant_id":"' || NEW.parent_id::text
                 || '","old_parent_tenant_id":"' || v_previous_parent::text || '"}';
  ELSE
    SELECT t.type INTO v_type FROM core.tenants t WHERE t.id = NEW.tenant_id;
    v_action := 'core.tenant.created';
    v_details := '{"parent_tenant_id":"' || NEW.parent_id::text
                 || '","tenant_type":"' || v_type || '"}';
  END IF;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            actor_type, actor_id, target_type, target_id, target_tenant_id,
                            details)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin', v_action, 'success',
          CASE WHEN v_person IS NULL THEN 'system' ELSE 'person' END, v_person,
          'core.tenant', NEW.tenant_id, NEW.tenant_id,
          pg_catalog.convert_to(v_details, 'UTF8'));
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION core.audit_tenant_tree_change() IS
  'Writes the audit event of a tenant-tree change in the same transaction (D3 rule 5, D12).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION core.audit_tenant_tree_change() FROM PUBLIC;

CREATE TRIGGER audit_tree_change AFTER INSERT ON core.tenant_parents
  FOR EACH ROW EXECUTE FUNCTION core.audit_tenant_tree_change();
