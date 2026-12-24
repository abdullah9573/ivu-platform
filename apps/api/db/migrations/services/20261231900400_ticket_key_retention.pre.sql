-- Retention of helpdesk ticket keys (Milestone 1 task 67c; SRS SEC-08,
-- CMS-SVC-02; owner decision 2026-12-24; database design D3, D8, D12, D14;
-- decision log 2026-12-24, task 67c).
--
-- Every helpdesk ticket of task 55 has its own data key (services.tickets
-- .dek_id); its messages are envelopes under it. A closed helpdesk ticket
-- past the published default retention rule `helpdesk_ticket`
-- (privacy.retention_cutoff()) has its key destroyed in the key store, so
-- its messages can no longer be read; the ticket's codes and history stay.
-- Safeguarding cases (task 45) are not touched: they follow their own rule.
-- A ticket is kept while an open appeal names it or a legal hold covers it:
-- services.helpdesk_ticket_held() holds task 55's rule (its tenant and
-- requester, the franchise it is about, the franchise that handles it and
-- an appeal's complaint tenant; privacy.ticket_on_hold() under the privacy
-- holds lock) in one place, used by the key destruction and by the deletion
-- guard, whose trigger moves to the new guard function here (the old
-- trigger goes in the post-deploy file 20261231900410; never CREATE OR
-- REPLACE an existing function).
--
-- services.ticket_key_destructions records each destroyed key (append-only,
-- the owner fn_services_helpdesk only). The worker (app_worker) lists due
-- tickets with services.retention_ticket_keys() and takes them one per
-- transaction with services.destroy_ticket_key_for_retention(), which
-- records the destruction and returns the key id; the worker destroys the
-- key and commits (a failed destruction rolls the record back).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: exact grants of the RLS manifest entry; definers owned by the NOLOGIN fn_services_helpdesk (D3), executable only by app_worker as FUNCTION_GRANTS lists; their audit event needs the owner's insert policy on audit.events limited to one new action on HQ's stream (D12)

CREATE TABLE services.ticket_key_destructions (
  tenant_id uuid NOT NULL,
  ticket_id uuid NOT NULL,
  destroyed_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, ticket_id),
  FOREIGN KEY (tenant_id, ticket_id) REFERENCES services.tickets (tenant_id, id)
);
COMMENT ON TABLE services.ticket_key_destructions IS
  'Helpdesk tickets whose data key was destroyed under the retention rule (D14; task 67c), append-only.';
COMMENT ON COLUMN services.ticket_key_destructions.tenant_id IS 'class=internal';
COMMENT ON COLUMN services.ticket_key_destructions.ticket_id IS 'class=internal';
COMMENT ON COLUMN services.ticket_key_destructions.destroyed_at IS 'class=internal';
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON services.ticket_key_destructions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON services.ticket_key_destructions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
ALTER TABLE services.ticket_key_destructions ENABLE ROW LEVEL SECURITY;
ALTER TABLE services.ticket_key_destructions FORCE ROW LEVEL SECURITY;
CREATE POLICY helpdesk_select ON services.ticket_key_destructions FOR SELECT
  TO fn_services_helpdesk USING (true);
CREATE POLICY helpdesk_insert ON services.ticket_key_destructions FOR INSERT
  TO fn_services_helpdesk WITH CHECK (true);
GRANT SELECT, INSERT ON services.ticket_key_destructions TO fn_services_helpdesk;

-- Whether a legal hold covers a helpdesk ticket (task 55's rule, SEC-08).
CREATE FUNCTION services.helpdesk_ticket_held(p_ticket services.tickets) RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN privacy.ticket_on_hold(p_ticket.tenant_id, p_ticket.person_id)
    OR (p_ticket.about_tenant_id IS NOT NULL
        AND privacy.ticket_on_hold(p_ticket.about_tenant_id, NULL))
    OR (p_ticket.handling_tenant_id IS NOT NULL
        AND privacy.ticket_on_hold(p_ticket.handling_tenant_id, NULL))
    OR (p_ticket.related_tenant_id IS NOT NULL
        AND privacy.ticket_on_hold(p_ticket.related_tenant_id, NULL));
END
$fn$;
COMMENT ON FUNCTION services.helpdesk_ticket_held(services.tickets) IS
  'Whether a legal hold covers a helpdesk ticket: its tenant, requester, about, handling or related tenant (tasks 55, 67c).';

-- The deletion guard of task 55 on the shared rule (same refusal).
CREATE FUNCTION services.guard_helpdesk_ticket_delete_v2() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF OLD.kind = 'safeguarding' THEN
    RETURN OLD;
  END IF;
  IF OLD.status <> 'closed' OR services.helpdesk_ticket_held(OLD) THEN
    RAISE EXCEPTION 'services.ticket_not_deletable: the ticket cannot be deleted now'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END
$fn$;
COMMENT ON FUNCTION services.guard_helpdesk_ticket_delete_v2() IS
  'Refuses deleting a helpdesk ticket while it is open or under a legal hold (tasks 55, 67c; SEC-08).';
CREATE TRIGGER guard_helpdesk_delete_v2 BEFORE DELETE ON services.tickets
  FOR EACH ROW EXECUTE FUNCTION services.guard_helpdesk_ticket_delete_v2();

-- A closed helpdesk ticket past the rule, not destroyed, not named by an open
-- appeal (the helpdesk policies hide safeguarding cases from the owner).
CREATE FUNCTION services.ticket_key_due(p_ticket services.tickets, p_cutoff timestamptz)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_cutoff IS NOT NULL AND p_ticket.kind <> 'safeguarding'
    AND p_ticket.status = 'closed' AND p_ticket.closed_at < p_cutoff
    AND NOT EXISTS (SELECT 1 FROM services.ticket_key_destructions d
                     WHERE d.tenant_id = p_ticket.tenant_id AND d.ticket_id = p_ticket.id)
    AND NOT EXISTS (SELECT 1 FROM services.tickets o
                     WHERE o.related_ticket_id = p_ticket.id AND o.status <> 'closed');
COMMENT ON FUNCTION services.ticket_key_due(services.tickets, timestamp with time zone) IS
  'Whether a helpdesk ticket''s key is due for destruction under its retention rule (task 67c).';

CREATE FUNCTION services.retention_ticket_keys(p_after_tenant uuid, p_after_id uuid,
                                               p_limit integer)
  RETURNS TABLE (tenant_id uuid, ticket_id uuid)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_cutoff timestamptz := privacy.retention_cutoff('helpdesk_ticket');
BEGIN
  IF v_cutoff IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT t.tenant_id, t.id FROM services.tickets t
     WHERE (p_after_tenant IS NULL OR (t.tenant_id, t.id) > (p_after_tenant, p_after_id))
       AND services.ticket_key_due(t, v_cutoff)
     ORDER BY t.tenant_id, t.id
     LIMIT p_limit;
END
$fn$;
COMMENT ON FUNCTION services.retention_ticket_keys(uuid, uuid, integer) IS
  'Helpdesk tickets whose key is due under the retention rule `helpdesk_ticket` (task 67c).';

CREATE FUNCTION services.destroy_ticket_key_for_retention(p_tenant_id uuid, p_ticket_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  SELECT t.* INTO v_ticket FROM services.tickets t
   WHERE t.tenant_id = p_tenant_id AND t.id = p_ticket_id;
  -- Not due (or no rule), or a legal hold covers the requester or tenant
  -- now: nothing is destroyed; a hold waits for its release.
  IF NOT FOUND
     OR NOT services.ticket_key_due(v_ticket, privacy.retention_cutoff('helpdesk_ticket'))
     OR services.helpdesk_ticket_held(v_ticket) THEN
    RETURN NULL;
  END IF;
  INSERT INTO services.ticket_key_destructions (tenant_id, ticket_id)
  VALUES (p_tenant_id, p_ticket_id);
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, severity, actor_type, actor_id, target_type, target_id,
                            target_tenant_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin', 'services.ticket.key_destroyed',
          'success', 'retention', 'medium', 'system', NULL, 'services.ticket', p_ticket_id,
          p_tenant_id);
  RETURN v_ticket.dek_id;
END
$fn$;
COMMENT ON FUNCTION services.destroy_ticket_key_for_retention(uuid, uuid) IS
  'Records the retention destruction of one helpdesk ticket key and returns it, or NULL (task 67c; D14).';

CREATE POLICY events_insert_helpdesk_retention ON audit.events FOR INSERT
  TO fn_services_helpdesk
  WITH CHECK (tenant_id = app.hq_tenant_id() AND category = 'admin'
              AND action = 'services.ticket.key_destroyed');

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION services.ticket_key_due(services.tickets, timestamp with time zone)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION services.retention_ticket_keys(uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION services.helpdesk_ticket_held(services.tickets) FROM PUBLIC;
REVOKE ALL ON FUNCTION services.guard_helpdesk_ticket_delete_v2() FROM PUBLIC;
REVOKE ALL ON FUNCTION services.destroy_ticket_key_for_retention(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION services.retention_ticket_keys(uuid, uuid, integer),
  services.destroy_ticket_key_for_retention(uuid, uuid) TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA services TO fn_services_helpdesk;
ALTER FUNCTION services.ticket_key_due(services.tickets, timestamp with time zone)
  OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.retention_ticket_keys(uuid, uuid, integer) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.helpdesk_ticket_held(services.tickets) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.guard_helpdesk_ticket_delete_v2() OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.destroy_ticket_key_for_retention(uuid, uuid)
  OWNER TO fn_services_helpdesk;
REVOKE CREATE ON SCHEMA services FROM fn_services_helpdesk;
