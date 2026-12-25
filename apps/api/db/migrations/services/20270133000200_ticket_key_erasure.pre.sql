-- Helpdesk ticket keys under a person's erasure, and accessibility cases
-- kept while their accommodation applies (Milestone 1 task 67c follow-ups;
-- SRS SEC-08, CMS-SVC-02, NFR-06; owner decision 2026-12-25 on task 67c's
-- open items; database design D3, D9, D12, D14).
--
-- 1. Erasure: a person's erasure also destroys the keys of the person's own
--    helpdesk tickets (services.tickets.person_id; safeguarding cases are
--    never touched: they follow their own rule, task 45). The privacy module
--    lists them with services.erasure_ticket_keys() and takes them one per
--    transaction with services.destroy_ticket_key_for_erasure(), which
--    records the destruction (services.ticket_key_destructions) and returns
--    the key id; the caller destroys the key and commits. Both ask privacy
--    whether a privacy officer's approved erasure without a hold allows it
--    (privacy.erasure_allows_services(), 20270133000100). A ticket that is
--    still open, or that an open appeal names, keeps the erasure's key step
--    pending (`privacy.ticket_open`), as does a ticket a legal hold covers
--    (services.helpdesk_ticket_held(), `privacy.legal_hold_active`) or an
--    accessibility case whose accommodation still applies (the erasure
--    destroys accommodation keys first, `privacy.erasure_incomplete`). An
--    insert guard refuses a new ticket from a person whose erasure runs
--    (privacy.person_erasure_started()), so no key is missed.
-- 2. Retention: an accessibility case is the evidence behind the
--    accommodations recorded from it, so its key is kept while one of them
--    still applies (sis.case_accommodation_applies(), 20270133000000). The
--    retention steps get v2 copies with that one extra condition; the worker
--    calls the v2 pair. Task 67c's functions stay (the migrator cannot
--    revoke on a function another role owns) and no code calls them.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: definers owned by the NOLOGIN fn_services_helpdesk (D3), executable only by app_api (erasure) and app_worker (retention) as FUNCTION_GRANTS lists; AUDIT_SCHEMA because two definers only insert one audit event each (services.ticket.key_destroyed) through the owner's existing insert policy events_insert_helpdesk_retention (20261231900400); nothing changes the audit schema

-- Task 67c's due rule plus the accessibility case kept while its
-- accommodation applies.
CREATE FUNCTION services.ticket_key_due_v2(p_ticket services.tickets, p_cutoff timestamptz)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN services.ticket_key_due(p_ticket, p_cutoff)
    AND NOT (p_ticket.kind = 'accessibility'
             AND sis.case_accommodation_applies(p_ticket.tenant_id, p_ticket.id));
COMMENT ON FUNCTION services.ticket_key_due_v2(services.tickets, timestamp with time zone) IS
  'Whether a helpdesk ticket''s key is due under its retention rule, keeping a case whose accommodation applies (task 67c follow-up).';

CREATE FUNCTION services.retention_ticket_keys_v2(p_after_tenant uuid, p_after_id uuid,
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
       AND services.ticket_key_due_v2(t, v_cutoff)
     ORDER BY t.tenant_id, t.id
     LIMIT p_limit;
END
$fn$;
COMMENT ON FUNCTION services.retention_ticket_keys_v2(uuid, uuid, integer) IS
  'Helpdesk tickets whose key is due under the retention rule `helpdesk_ticket` (task 67c follow-up).';

CREATE FUNCTION services.destroy_ticket_key_for_retention_v2(p_tenant_id uuid, p_ticket_id uuid)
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
  -- Not due (or no rule, or an accommodation from the case applies), or a
  -- legal hold covers it now: nothing is destroyed.
  IF NOT FOUND
     OR NOT services.ticket_key_due_v2(v_ticket, privacy.retention_cutoff('helpdesk_ticket'))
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
COMMENT ON FUNCTION services.destroy_ticket_key_for_retention_v2(uuid, uuid) IS
  'Records the retention destruction of one helpdesk ticket key and returns it, or NULL (task 67c follow-up; D14).';

CREATE FUNCTION services.erasure_ticket_keys(p_person_id uuid, p_request_id uuid)
  RETURNS TABLE (tenant_id uuid, ticket_id uuid)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NOT privacy.erasure_allows_services(p_person_id, p_request_id) THEN
    RAISE EXCEPTION 'privacy.permission_denied: no approved erasure allows this'
      USING ERRCODE = '42501';
  END IF;
  -- The owner's policies hide safeguarding cases; the kind is named too.
  RETURN QUERY
    SELECT t.tenant_id, t.id FROM services.tickets t
     WHERE t.person_id = p_person_id AND t.kind <> 'safeguarding'
       AND NOT EXISTS (SELECT 1 FROM services.ticket_key_destructions d
                        WHERE d.tenant_id = t.tenant_id AND d.ticket_id = t.id)
     ORDER BY t.tenant_id, t.id;
END
$fn$;
COMMENT ON FUNCTION services.erasure_ticket_keys(uuid, uuid) IS
  'The person''s own helpdesk tickets whose key is not destroyed yet, for an approved erasure (task 67c follow-up; D14).';

CREATE FUNCTION services.destroy_ticket_key_for_erasure(p_tenant_id uuid, p_ticket_id uuid,
                                                        p_person_id uuid, p_request_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  IF NOT privacy.erasure_allows_services(p_person_id, p_request_id) THEN
    RAISE EXCEPTION 'privacy.permission_denied: no approved erasure allows this'
      USING ERRCODE = '42501';
  END IF;
  SELECT t.* INTO v_ticket FROM services.tickets t
   WHERE t.tenant_id = p_tenant_id AND t.id = p_ticket_id AND t.person_id = p_person_id
     AND t.kind <> 'safeguarding';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'privacy.request_not_found: no such ticket' USING ERRCODE = 'P0002';
  END IF;
  IF v_ticket.status <> 'closed'
     OR EXISTS (SELECT 1 FROM services.tickets o
                 WHERE o.related_ticket_id = v_ticket.id AND o.status <> 'closed') THEN
    RAISE EXCEPTION 'privacy.ticket_open: an open ticket or appeal keeps this ticket'
      USING ERRCODE = 'check_violation';
  END IF;
  IF services.helpdesk_ticket_held(v_ticket) THEN
    RAISE EXCEPTION 'privacy.legal_hold_active: a legal hold keeps this ticket'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_ticket.kind = 'accessibility'
     AND sis.case_accommodation_applies(v_ticket.tenant_id, v_ticket.id) THEN
    RAISE EXCEPTION 'privacy.erasure_incomplete: an accommodation from this case still has its key'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO services.ticket_key_destructions (tenant_id, ticket_id)
  VALUES (p_tenant_id, p_ticket_id)
  ON CONFLICT (tenant_id, ticket_id) DO NOTHING;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, severity, actor_type, actor_id, target_type, target_id,
                            target_tenant_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin', 'services.ticket.key_destroyed',
          'success', 'erasure', 'medium', 'person', app.person_id(), 'services.ticket',
          p_ticket_id, p_tenant_id);
  RETURN v_ticket.dek_id;
END
$fn$;
COMMENT ON FUNCTION services.destroy_ticket_key_for_erasure(uuid, uuid, uuid, uuid) IS
  'Records the erasure of one helpdesk ticket key and returns it, or NULL when done before (task 67c follow-up; D14).';

-- No new ticket from a person whose erasure is approved or completed (its
-- key would be missed; security review); safeguarding reports are never
-- refused (they follow their own rule, task 45).
CREATE FUNCTION services.guard_ticket_requester_erasure() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NEW.kind <> 'safeguarding' AND NEW.person_id IS NOT NULL
     AND privacy.person_erasure_started(NEW.person_id) THEN
    RAISE EXCEPTION 'services.requester_erased: the requester''s erasure is approved'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION services.guard_ticket_requester_erasure() IS
  'Refuses a new helpdesk ticket from a person whose erasure is approved or completed (task 67c follow-up; D14).';
CREATE TRIGGER guard_requester_erasure BEFORE INSERT ON services.tickets
  FOR EACH ROW EXECUTE FUNCTION services.guard_ticket_requester_erasure();

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION services.ticket_key_due_v2(services.tickets, timestamp with time zone)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION services.retention_ticket_keys_v2(uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION services.destroy_ticket_key_for_retention_v2(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION services.erasure_ticket_keys(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION services.guard_ticket_requester_erasure() FROM PUBLIC;
REVOKE ALL ON FUNCTION services.destroy_ticket_key_for_erasure(uuid, uuid, uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION services.retention_ticket_keys_v2(uuid, uuid, integer),
  services.destroy_ticket_key_for_retention_v2(uuid, uuid) TO app_worker;
GRANT EXECUTE ON FUNCTION services.erasure_ticket_keys(uuid, uuid),
  services.destroy_ticket_key_for_erasure(uuid, uuid, uuid, uuid) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA services TO fn_services_helpdesk;
ALTER FUNCTION services.ticket_key_due_v2(services.tickets, timestamp with time zone)
  OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.retention_ticket_keys_v2(uuid, uuid, integer)
  OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.destroy_ticket_key_for_retention_v2(uuid, uuid)
  OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.erasure_ticket_keys(uuid, uuid) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.guard_ticket_requester_erasure() OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.destroy_ticket_key_for_erasure(uuid, uuid, uuid, uuid)
  OWNER TO fn_services_helpdesk;
REVOKE CREATE ON SCHEMA services FROM fn_services_helpdesk;
