-- The tenant-tree write paths write their outbox event in the same
-- transaction (database design D3 rule 5, D13; data model 2.19.3; decision
-- log 2026-12-18, task 8 review SF-1; Milestone 0 task 10).
--
-- core.create_tenant() and core.reparent_tenant() cannot be replaced by a
-- migration (their owner fn_core_tenancy is NOINHERIT and app_migrator holds
-- it only with SET; role switching is forbidden in migrations), so, as for
-- the audit event (20261218000700), an AFTER INSERT trigger on
-- core.tenant_parents writes the event. Both functions insert exactly one
-- parent row per change; the trigger runs inside them as fn_core_tenancy, so
-- a rolled-back create or re-parent leaves no event, and any future write
-- path into the tree emits one too.
--
-- Events go to the HQ tenant (the tree is HQ-owned, like its audit stream)
-- with IDs and a type code only: `core.tenant.created` {tenant_id,
-- parent_tenant_id, tenant_type} and `core.tenant.reparented` {tenant_id,
-- old_parent_tenant_id, new_parent_tenant_id}, aggregate `core.tenant`. The
-- same event types are registered in platform/outbox (OUTBOX_EVENT_SCHEMAS).
--
-- migration-safety: allow GRANT -- reason: fn_core_tenancy gets the outbox writer column grants and an insert policy limited to the HQ tenant and the two tree events

GRANT INSERT (tenant_id, actor_type, actor_id, event_type, schema_version, aggregate_type,
              aggregate_id, payload, correlation_id)
  ON core.outbox TO fn_core_tenancy;
CREATE POLICY outbox_insert_tenancy ON core.outbox FOR INSERT TO fn_core_tenancy
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND aggregate_type = 'core.tenant'
              AND event_type IN ('core.tenant.created', 'core.tenant.reparented'));

-- Runs as the inserting role (fn_core_tenancy inside the tree functions). A
-- new parent row with a predecessor closed at its valid_from is a re-parent;
-- one without is a new tenant (the same rule as the audit trigger).
CREATE FUNCTION core.outbox_tenant_tree_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_previous_parent uuid;
  v_type text;
  v_person uuid := app.person_id();
  v_event text;
  v_payload jsonb;
BEGIN
  -- Only the tree functions are application actions; a direct write by the
  -- table owner (a migration or a repair) is not, and any other role fails
  -- closed, as in core.audit_tenant_tree_change().
  IF CURRENT_USER <> 'fn_core_tenancy'::name THEN
    IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'outbox.tenant_tree_unrecorded_writer: only the tenant-tree functions write the tree'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.parent_id INTO v_previous_parent
    FROM core.tenant_parents p
   WHERE p.tenant_id = NEW.tenant_id
     AND p.valid_to = NEW.valid_from
     AND p.valid_from < NEW.valid_from;
  IF FOUND THEN
    v_event := 'core.tenant.reparented';
    v_payload := pg_catalog.jsonb_build_object(
      'tenant_id', NEW.tenant_id,
      'old_parent_tenant_id', v_previous_parent,
      'new_parent_tenant_id', NEW.parent_id);
  ELSE
    SELECT t.type INTO v_type FROM core.tenants t WHERE t.id = NEW.tenant_id;
    v_event := 'core.tenant.created';
    v_payload := pg_catalog.jsonb_build_object(
      'tenant_id', NEW.tenant_id,
      'parent_tenant_id', NEW.parent_id,
      'tenant_type', v_type);
  END IF;
  INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                           aggregate_type, aggregate_id, payload)
  VALUES (app.hq_tenant_id(), CASE WHEN v_person IS NULL THEN 'system' ELSE 'person' END,
          v_person, v_event, 1, 'core.tenant', NEW.tenant_id, v_payload);
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION core.outbox_tenant_tree_change() IS
  'Writes the outbox event of a tenant-tree change in the same transaction (D3 rule 5, D13).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION core.outbox_tenant_tree_change() FROM PUBLIC;

CREATE TRIGGER outbox_tree_change AFTER INSERT ON core.tenant_parents
  FOR EACH ROW EXECUTE FUNCTION core.outbox_tenant_tree_change();
