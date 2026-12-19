-- Outbox events of membership, role-grant and account changes (database
-- design D3 rule 5, D13, D16; threat model OBX-1, FGA-3, TOP-5; Milestone 0
-- task 13). Resolves the `TODO(M0-10)` note in the applied migration
-- 20261219001400_identity_functions.pre.sql, which task 10 re-homed to task
-- 13 (decision log 2026-12-19): an applied file never changes, so the note
-- stays there and this migration does the work.
--
-- The identity write functions cannot be replaced by a migration (their
-- fn_core_* owners are NOINHERIT and app_migrator holds them only with SET;
-- role switching is forbidden in migrations). As for the tenant tree
-- (20261219000400), AFTER triggers on the written tables emit the events:
-- they run inside the definer functions, as their owner, in the same
-- transaction, so a rolled-back change leaves no event and any future write
-- path emits one too.
--
--   core.memberships   (fn_core_memberships)  core.membership.created
--                                             core.membership.changed
--   core.role_grants   (fn_core_grants)       core.role_grant.approved
--                                             core.role_grant.revoked
--   core.accounts      (fn_core_identity)     core.account.status_changed
--                                             core.account.tokens_revoked
--
-- Payloads hold IDs and codes only (D13, TOP-8); the same event types are
-- registered in platform/outbox (OUTBOX_EVENT_SCHEMAS). Membership and grant
-- events go to the row's tenant; account events, like the person, to the HQ
-- tenant. Consumers re-read the source row and never trust the payload alone
-- (the OpenFGA tuple sync rebuilds a person's tuples from core).
--
-- migration-safety: allow GRANT -- reason: the identity function owners get the outbox writer column grants and insert policies limited to their own aggregate and event types
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads the trigger's `INSERT OR UPDATE ON` and the function's `TG_OP = 'INSERT'` as unqualified DML in a file whose function sets search_path (as in 20261219001300); every table here is schema-qualified and no statement touches the audit schema

GRANT INSERT (tenant_id, actor_type, actor_id, event_type, schema_version, aggregate_type,
              aggregate_id, payload, correlation_id)
  ON core.outbox TO fn_core_memberships, fn_core_grants, fn_core_identity;
CREATE POLICY outbox_insert_memberships ON core.outbox FOR INSERT TO fn_core_memberships
  WITH CHECK (aggregate_type = 'core.membership'
              AND event_type IN ('core.membership.created', 'core.membership.changed'));
CREATE POLICY outbox_insert_grants ON core.outbox FOR INSERT TO fn_core_grants
  WITH CHECK (aggregate_type = 'core.role_grant'
              AND event_type IN ('core.role_grant.approved', 'core.role_grant.revoked'));
CREATE POLICY outbox_insert_identity ON core.outbox FOR INSERT TO fn_core_identity
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND aggregate_type = 'core.account'
              AND event_type IN ('core.account.status_changed', 'core.account.tokens_revoked'));

-- Runs as the writing role. Only the expected function owner is an
-- application action; a direct write by the table owner (a migration or a
-- repair) emits nothing, and any other writer fails closed, as in
-- core.outbox_tenant_tree_change().
CREATE FUNCTION core.outbox_identity_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_person uuid := app.person_id();
  v_actor text;
  v_writer name;
  v_tenant uuid;
  v_event text;
  v_aggregate text;
  v_payload jsonb;
  v_grantee uuid;
  v_role text;
BEGIN
  v_writer := CASE TG_TABLE_NAME
                WHEN 'memberships' THEN 'fn_core_memberships'::name
                WHEN 'role_grants' THEN 'fn_core_grants'::name
                WHEN 'accounts' THEN 'fn_core_identity'::name
              END;
  IF v_writer IS NULL OR TG_TABLE_SCHEMA <> 'core' THEN
    RAISE EXCEPTION 'outbox.identity_trigger_misplaced: unexpected table'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Changes that do not give or take access emit nothing, whoever makes
  -- them (app roles may update a membership's title, D3).
  -- Each branch reads only its own table's columns (a PL/pgSQL expression
  -- naming a column the row lacks fails).
  IF TG_OP = 'UPDATE' THEN
    IF TG_TABLE_NAME = 'memberships' THEN
      IF NEW.status IS NOT DISTINCT FROM OLD.status
         AND NEW.valid_to IS NOT DISTINCT FROM OLD.valid_to THEN
        RETURN NULL;
      END IF;
    ELSIF TG_TABLE_NAME = 'role_grants' THEN
      IF NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.status NOT IN ('approved', 'revoked') THEN
        RETURN NULL;
      END IF;
    ELSIF NEW.status IS NOT DISTINCT FROM OLD.status
          AND NEW.tokens_revoked_before IS NOT DISTINCT FROM OLD.tokens_revoked_before THEN
      RETURN NULL;
    END IF;
  END IF;
  IF CURRENT_USER <> v_writer THEN
    IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                         FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'outbox.identity_unrecorded_writer: only the identity functions change access'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := CASE WHEN v_person IS NULL THEN 'system' ELSE 'person' END;

  IF TG_TABLE_NAME = 'memberships' THEN
    v_tenant := NEW.tenant_id;
    v_aggregate := 'core.membership';
    v_event := CASE TG_OP WHEN 'INSERT' THEN 'core.membership.created'
                          ELSE 'core.membership.changed' END;
    v_payload := pg_catalog.jsonb_build_object(
      'membership_id', NEW.id, 'person_id', NEW.person_id, 'status', NEW.status);
  ELSIF TG_TABLE_NAME = 'role_grants' THEN
    SELECT m.person_id INTO v_grantee
      FROM core.memberships m
     WHERE m.tenant_id = NEW.tenant_id AND m.id = NEW.membership_id;
    SELECT r.code INTO v_role FROM core.roles r WHERE r.id = NEW.role_id;
    v_tenant := NEW.tenant_id;
    v_aggregate := 'core.role_grant';
    v_event := 'core.role_grant.' || NEW.status;
    v_payload := pg_catalog.jsonb_build_object(
      'grant_id', NEW.id, 'membership_id', NEW.membership_id, 'person_id', v_grantee,
      'role_code', v_role, 'status', NEW.status);
  ELSE
    v_tenant := app.hq_tenant_id();
    v_aggregate := 'core.account';
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                               aggregate_type, aggregate_id, payload)
      VALUES (v_tenant, v_actor, v_person, 'core.account.status_changed', 1, v_aggregate,
              NEW.id, pg_catalog.jsonb_build_object(
                'account_id', NEW.id, 'person_id', NEW.person_id, 'status', NEW.status));
    END IF;
    IF NEW.tokens_revoked_before IS DISTINCT FROM OLD.tokens_revoked_before THEN
      INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                               aggregate_type, aggregate_id, payload)
      VALUES (v_tenant, v_actor, v_person, 'core.account.tokens_revoked', 1, v_aggregate,
              NEW.id, pg_catalog.jsonb_build_object(
                'account_id', NEW.id, 'person_id', NEW.person_id));
    END IF;
    RETURN NULL;
  END IF;

  INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                           aggregate_type, aggregate_id, payload)
  VALUES (v_tenant, v_actor, v_person, v_event, 1, v_aggregate, NEW.id, v_payload);
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION core.outbox_identity_change() IS
  'Writes the outbox event of a membership, role-grant or account change in the same transaction (D13, task 13).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION core.outbox_identity_change() FROM PUBLIC;

CREATE TRIGGER outbox_membership_change AFTER INSERT OR UPDATE ON core.memberships
  FOR EACH ROW EXECUTE FUNCTION core.outbox_identity_change();
CREATE TRIGGER outbox_role_grant_change AFTER UPDATE ON core.role_grants
  FOR EACH ROW EXECUTE FUNCTION core.outbox_identity_change();
CREATE TRIGGER outbox_account_change AFTER UPDATE ON core.accounts
  FOR EACH ROW EXECUTE FUNCTION core.outbox_identity_change();
