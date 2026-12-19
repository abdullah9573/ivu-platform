-- Role catalog changes reach OpenFGA through the outbox (database design
-- D13, D16; threat model FGA-3, TOP-5; Milestone 0 task 13 review S1 and
-- D-S1). The binding tuples persist each role's permission codes and its
-- inheritance, so a change to core.role_permissions, or to the
-- access-relevant columns of core.roles (inherits_down, status,
-- object_scope_type), must re-sync every holder of the role. The policy
-- guard already stops a removed permission within the 60 s context
-- lifetime (it sends only grants whose current role holds the route's
-- permission); this event makes the tuples converge without waiting for
-- the hourly drift check.
--
-- Only app_refdata_sync writes the catalog (kind R, D2), and D2 gives it no
-- grant on any other kind of table, so the trigger function is a SECURITY
-- DEFINER owned by fn_core_identity (which already writes the account
-- events): it emits `core.role.access_changed` {role_id} on the HQ tenant
-- as `system`, under an insert policy limited to that event. It acts only
-- for an app_refdata_sync session or a reviewed migration (the table
-- owner); any other session fails closed. Statement-level: one event per
-- changed role per statement.
-- core.authz_role_holders() gives the sync job the persons to rebuild, IDs
-- only.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: functions owned by the NOLOGIN fn_core_identity (D3): the catalog trigger (definer) and its insert helper, under an outbox insert policy limited to the HQ tenant and the role event, and a read-only definer function executable only by app_worker
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads the triggers' `AFTER INSERT ON` / `AFTER DELETE ON` and `TG_OP = 'DELETE'` as unqualified DML in a file whose functions set search_path; every table here is schema-qualified and no statement touches the audit schema

-- fn_core_identity already has the outbox writer column grants (20261219002200).
CREATE POLICY outbox_insert_role_catalog ON core.outbox FOR INSERT TO fn_core_identity
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND aggregate_type = 'core.role'
              AND event_type = 'core.role.access_changed'
              AND actor_type = 'system' AND actor_id IS NULL);

CREATE FUNCTION core.outbox_role_catalog_change() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_role uuid;
BEGIN
  IF TG_TABLE_SCHEMA <> 'core' OR TG_TABLE_NAME NOT IN ('roles', 'role_permissions')
     OR TG_LEVEL <> 'STATEMENT' THEN
    RAISE EXCEPTION 'outbox.role_trigger_misplaced: unexpected table or level'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- SESSION_USER is the login role even inside this definer function. The
  -- control-plane sync and reviewed migrations (the table owner) are the
  -- only catalog writers; both emit, so a migration that changes a role
  -- re-syncs its holders at once (review R2-N3). Anyone else fails closed.
  IF SESSION_USER <> 'app_refdata_sync'::name
     AND SESSION_USER <> (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                            FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RAISE EXCEPTION 'outbox.role_catalog_unrecorded_writer: only app_refdata_sync and migrations write the catalog'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- One event per changed role per statement (review R2-DN3). Each branch
  -- reads only the transition tables its trigger defines.
  IF TG_TABLE_NAME = 'roles' THEN
    FOR v_role IN
      SELECT n.id FROM new_rows n JOIN old_rows o ON o.id = n.id
       WHERE n.inherits_down IS DISTINCT FROM o.inherits_down
          OR n.status IS DISTINCT FROM o.status
          OR n.object_scope_type IS DISTINCT FROM o.object_scope_type
       ORDER BY n.id
    LOOP
      PERFORM core.write_role_access_changed(v_role);
    END LOOP;
  ELSIF TG_OP = 'INSERT' THEN
    FOR v_role IN SELECT DISTINCT n.role_id FROM new_rows n ORDER BY n.role_id LOOP
      PERFORM core.write_role_access_changed(v_role);
    END LOOP;
  ELSIF TG_OP = 'DELETE' THEN
    FOR v_role IN SELECT DISTINCT o.role_id FROM old_rows o ORDER BY o.role_id LOOP
      PERFORM core.write_role_access_changed(v_role);
    END LOOP;
  ELSE
    FOR v_role IN
      SELECT DISTINCT r.role_id
        FROM (SELECT n.role_id FROM new_rows n UNION SELECT o.role_id FROM old_rows o) r
       ORDER BY r.role_id
    LOOP
      PERFORM core.write_role_access_changed(v_role);
    END LOOP;
  END IF;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION core.outbox_role_catalog_change() IS
  'Writes core.role.access_changed, once per changed role and statement, when a role''s permissions or inheritance change (D16, task 13).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION core.outbox_role_catalog_change() FROM PUBLIC;

-- The insert itself, run with the trigger function's (definer) rights.
CREATE FUNCTION core.write_role_access_changed(p_role_id uuid) RETURNS void
  LANGUAGE sql
  SET search_path = pg_catalog, pg_temp
AS $fn$
  INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                           aggregate_type, aggregate_id, payload)
  VALUES (app.hq_tenant_id(), 'system', NULL, 'core.role.access_changed', 1, 'core.role',
          p_role_id, pg_catalog.jsonb_build_object('role_id', p_role_id));
$fn$;
COMMENT ON FUNCTION core.write_role_access_changed(uuid) IS
  'Helper of core.outbox_role_catalog_change(): one core.role.access_changed event (task 13).';
REVOKE ALL ON FUNCTION core.write_role_access_changed(uuid) FROM PUBLIC;

-- The triggers are created while app_migrator still owns the function
-- (CREATE TRIGGER needs EXECUTE on it); the ownership moves after, with
-- the privileges set first, because the ACL moves with the ownership.
-- Statement-level with transition tables (one trigger per event, as
-- PostgreSQL requires for transition tables).
CREATE TRIGGER outbox_role_change AFTER UPDATE ON core.roles
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION core.outbox_role_catalog_change();
CREATE TRIGGER outbox_role_permissions_insert AFTER INSERT ON core.role_permissions
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION core.outbox_role_catalog_change();
CREATE TRIGGER outbox_role_permissions_update AFTER UPDATE ON core.role_permissions
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION core.outbox_role_catalog_change();
CREATE TRIGGER outbox_role_permissions_delete AFTER DELETE ON core.role_permissions
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION core.outbox_role_catalog_change();
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.outbox_role_catalog_change() OWNER TO fn_core_identity;
ALTER FUNCTION core.write_role_access_changed(uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;

-- The persons holding a role through a grant that still gives or may give
-- access (approved, not revoked, not ended), whatever the role's status:
-- a retired role's tuples must be removed too.
CREATE FUNCTION core.authz_role_holders(p_role_id uuid)
  RETURNS TABLE (person_id uuid)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT DISTINCT m.person_id
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
     WHERE g.role_id = p_role_id
       AND g.status = 'approved'
       AND g.revoked_at IS NULL
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
     ORDER BY m.person_id;
END
$fn$;
COMMENT ON FUNCTION core.authz_role_holders(uuid) IS
  'Persons holding a role, for the OpenFGA re-sync after a catalog change (D16, task 13). IDs only.';

REVOKE ALL ON FUNCTION core.authz_role_holders(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.authz_role_holders(uuid) TO app_worker;
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.authz_role_holders(uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
