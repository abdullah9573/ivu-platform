-- A student's own help ticket (Milestone 2 task 2, carry-over of Milestone 1
-- task 28; SRS CMS-SVC-02, NFR-06, REG-06; the rules of Milestone 1 task 55;
-- database design D3, D9, D15).
--
-- A signed-in student opens a ticket through the same self route as an
-- applicant (`POST /v1/me/tickets`) and reads, answers and withdraws it
-- under /v1/me/tickets as before. The ticket's tenant is decided in the
-- database, never from the request: for a student
-- (sis.caller_case_tenant()), their one current franchise while it is still
-- active, and HQ when they are mid-transfer, their franchise is no longer
-- active or they have no current link; this while the catalog's student
-- role holds `services.ticket.create` (core.student_may_open_ticket()). For
-- anyone else the applicant rule of task 55
-- (services.applicant_ticket_tenant(): the live application's franchise,
-- or HQ). Everything else of task 55 stays: a
-- complaint about the requester's own franchise and every appeal are raised
-- on HQ, so the student stays hidden from the franchise complained about;
-- the per-person limits, field caps and encrypted description.
--
-- The task 55 definers are owned by the NOINHERIT fn_services_helpdesk and
-- cannot be replaced (admissions/20261222141100), so these v2 copies sit
-- beside them; they differ only in the self tenant rule. The API calls the
-- new ones; the older ones stay executable but unused.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_services_helpdesk (D3, D15), executable only by app_api as FUNCTION_GRANTS lists

-- A student's current franchise while the catalog lets students open
-- tickets; otherwise the task 55 applicant tenant (or HQ). Its owner only.
CREATE FUNCTION services.self_ticket_tenant()
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN COALESCE(
    CASE WHEN app.person_id() IS NOT NULL AND core.student_may_open_ticket()
         THEN sis.caller_case_tenant() END,
    services.applicant_ticket_tenant());
COMMENT ON FUNCTION services.self_ticket_tenant() IS
  'The tenant of a signed-in student''s (current franchise) or applicant''s (task 55 rule) new ticket (Milestone 2 task 2); its owner only.';
REVOKE ALL ON FUNCTION services.self_ticket_tenant() FROM PUBLIC;

-- The self route's tenant for the API, in self scope: never a client value.
CREATE FUNCTION services.my_ticket_tenant_v2()
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN services.self_ticket_tenant();
COMMENT ON FUNCTION services.my_ticket_tenant_v2() IS
  'The tenant a signed-in student''s or applicant''s new ticket goes to (Milestone 2 task 2).';

CREATE FUNCTION services.helpdesk_open_plan_v2(p_tenant_id uuid, p_self boolean, p_kind text,
                                            p_topic text, p_priority text,
                                            p_sensitive boolean, p_about_franchise boolean,
                                            p_related_ticket_id uuid,
                                            OUT tenant_out uuid, OUT handling_out uuid,
                                            OUT about_out uuid, OUT sensitive_out boolean,
                                            OUT related_tenant_out uuid,
                                            OUT related_ticket_out uuid)
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_franchise uuid;
  v_tenant uuid;
  v_handling uuid;
  v_about uuid;
  v_sensitive boolean;
  v_related services.tickets;
BEGIN
  IF v_me IS NULL OR p_tenant_id IS NULL
     OR NOT (p_tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
     OR NOT (CASE WHEN p_self THEN p_tenant_id IS NOT DISTINCT FROM services.self_ticket_tenant()
                  ELSE core.caller_holds_ticket_permission(p_tenant_id, 'services.ticket.create')
             END) THEN
    RAISE EXCEPTION 'services.permission_denied: the caller may not do this'
      USING ERRCODE = '42501';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('support', 'accessibility', 'complaint', 'appeal',
                                      'counselling_referral')
     OR NOT services.helpdesk_topic_valid(p_kind, p_topic)
     OR p_priority IS NULL OR p_priority NOT IN ('critical', 'high', 'standard')
     OR (p_about_franchise AND p_kind <> 'complaint')
     OR ((p_kind = 'appeal') <> (p_related_ticket_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'services.ticket_invalid: the request does not fit the kind'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- Counted and recorded one at a time per person (advisory key 50): at
  -- most 10 new tickets in 24 hours across all tenants.
  PERFORM services.helpdesk_lock_person(v_me);
  IF (SELECT pg_catalog.count(*) FROM services.helpdesk_activity a
       WHERE a.tenant_id = app.hq_tenant_id() AND a.person_id = v_me AND a.activity = 'ticket'
         AND a.created_at > pg_catalog.now() - interval '24 hours') >= 10 THEN
    RAISE EXCEPTION 'services.ticket_limit: too many new tickets today'
      USING ERRCODE = 'check_violation';
  END IF;
  v_franchise := core.ticket_handling_tenant(p_tenant_id);
  v_sensitive := p_kind IN ('accessibility', 'counselling_referral') OR COALESCE(p_sensitive, false);
  IF p_kind = 'appeal' THEN
    -- The requester's own closed complaint, decided within 30 days, not
    -- withdrawn and not appealed yet (checked under the person lock).
    SELECT t.* INTO v_related
      FROM services.helpdesk_activity a
      JOIN services.tickets t ON t.tenant_id = a.ticket_tenant_id AND t.id = a.ticket_id
     WHERE a.tenant_id = app.hq_tenant_id() AND a.person_id = v_me AND a.activity = 'ticket'
       AND a.ticket_id = p_related_ticket_id AND t.person_id = v_me AND t.kind = 'complaint'
       AND t.status = 'closed' AND t.outcome <> 'withdrawn'
       AND t.closed_at > pg_catalog.now() - interval '30 days';
    -- Appeals are raised on HQ only, so the second look stays on one tenant.
    IF NOT FOUND OR EXISTS (SELECT 1 FROM services.tickets a
                             WHERE a.tenant_id = app.hq_tenant_id() AND a.kind = 'appeal'
                               AND a.person_id = v_me
                               AND a.related_ticket_id = p_related_ticket_id) THEN
      RAISE EXCEPTION 'services.appeal_invalid: no complaint to appeal'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_tenant := app.hq_tenant_id();
    v_handling := app.hq_tenant_id();
    v_about := COALESCE(v_related.about_tenant_id,
                        NULLIF(v_related.handling_tenant_id, app.hq_tenant_id()));
    v_sensitive := v_sensitive OR v_related.sensitive;
  ELSIF p_about_franchise
        OR (p_kind = 'complaint' AND p_topic IN ('staff_conduct', 'discrimination')
            AND v_franchise <> app.hq_tenant_id()) THEN
    -- About the franchise the requester belongs to: HQ's alone (REG-06).
    IF v_franchise = app.hq_tenant_id() THEN
      RAISE EXCEPTION 'services.ticket_invalid: no franchise to complain about'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_tenant := app.hq_tenant_id();
    v_handling := app.hq_tenant_id();
    v_about := v_franchise;
  ELSE
    v_tenant := p_tenant_id;
    v_handling := CASE WHEN p_priority = 'critical' THEN app.hq_tenant_id() ELSE v_franchise END;
    v_about := NULL;
  END IF;
  tenant_out := v_tenant;
  handling_out := v_handling;
  about_out := v_about;
  sensitive_out := v_sensitive;
  related_tenant_out := v_related.tenant_id;
  related_ticket_out := v_related.id;
END
$fn$;
COMMENT ON FUNCTION services.helpdesk_open_plan_v2(uuid, boolean, text, text, text, boolean, boolean, uuid) IS
  'Where a new ticket goes, with the student and applicant self tenant rule (Milestone 2 task 2); its owner only.';

CREATE FUNCTION services.check_open_ticket_v2(p_tenant_id uuid, p_self boolean, p_kind text,
                                           p_topic text, p_priority text, p_sensitive boolean,
                                           p_about_franchise boolean, p_related_ticket_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  PERFORM services.helpdesk_open_plan_v2(p_tenant_id, p_self, p_kind, p_topic, p_priority,
                                      p_sensitive, p_about_franchise, p_related_ticket_id);
  -- Still under the person lock the plan took: at most 20 passed attempts
  -- in 24 hours, so even parallel requests below the ticket limit make at
  -- most 20 data keys a day (task 55 security review).
  IF (SELECT pg_catalog.count(*) FROM services.helpdesk_activity a
       WHERE a.tenant_id = app.hq_tenant_id() AND a.person_id = app.person_id()
         AND a.activity = 'attempt'
         AND a.created_at > pg_catalog.now() - interval '24 hours') >= 20 THEN
    RAISE EXCEPTION 'services.ticket_limit: too many new tickets today'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO services.helpdesk_activity (tenant_id, person_id, activity)
  VALUES (app.hq_tenant_id(), app.person_id(), 'attempt');
END
$fn$;
COMMENT ON FUNCTION services.check_open_ticket_v2(uuid, boolean, text, text, text, boolean, boolean,
                                                  uuid) IS
  'The checks of a new helpdesk ticket, before its data key is made, with the student and applicant self tenant rule (Milestone 2 task 2).';

CREATE FUNCTION services.open_ticket_v2(p_tenant_id uuid, p_self boolean, p_kind text,
                                     p_topic text, p_priority text, p_sensitive boolean,
                                     p_about_franchise boolean, p_related_ticket_id uuid,
                                     p_dek_id uuid, p_body_enc bytea, p_correlation_id uuid)
  RETURNS TABLE (ticket_id_out uuid, tenant_id_out uuid, sensitive_out boolean,
                 routed_out boolean)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_plan record;
  v_ticket services.tickets;
  v_routed uuid;
BEGIN
  SELECT * INTO v_plan
    FROM services.helpdesk_open_plan_v2(p_tenant_id, p_self, p_kind, p_topic, p_priority,
                                     p_sensitive, p_about_franchise, p_related_ticket_id);
  INSERT INTO services.tickets (tenant_id, kind, priority, dek_id, person_id, handling_tenant_id,
                                sensitive, topic, about_tenant_id, related_tenant_id,
                                related_ticket_id)
  VALUES (v_plan.tenant_out, p_kind, p_priority, p_dek_id, v_me, v_plan.handling_out,
          v_plan.sensitive_out, p_topic, v_plan.about_out, v_plan.related_tenant_out,
          v_plan.related_ticket_out)
  RETURNING * INTO v_ticket;
  INSERT INTO services.helpdesk_activity (tenant_id, person_id, activity, ticket_tenant_id,
                                          ticket_id)
  VALUES (app.hq_tenant_id(), v_me, 'ticket', v_ticket.tenant_id, v_ticket.id);
  INSERT INTO services.helpdesk_events (tenant_id, ticket_id, event, actor_type, actor_id,
                                        reason_code)
  VALUES (v_ticket.tenant_id, v_ticket.id, 'opened', 'person', v_me, p_kind);
  INSERT INTO sensitive.ticket_messages (tenant_id, ticket_id, author_person_id, author_role,
                                         body_enc)
  VALUES (v_ticket.tenant_id, v_ticket.id, v_me, 'requester', p_body_enc);
  -- A sensitive case's kind never sits next to its requester in a clear
  -- audit column (D15, SEC-07): audit readers are not on the need-to-know
  -- list of a counselling referral or an accessibility request.
  PERFORM services.audit_helpdesk(
    'admin', 'services.ticket.opened',
    CASE WHEN v_ticket.sensitive THEN 'sensitive' ELSE p_kind END, 'info', v_me, v_ticket.id,
    v_ticket.tenant_id, p_correlation_id);
  IF v_ticket.sensitive THEN
    v_routed := services.helpdesk_route(v_ticket, p_correlation_id, true);
  END IF;
  RETURN QUERY SELECT v_ticket.id, v_ticket.tenant_id, v_ticket.sensitive, v_routed IS NOT NULL;
END
$fn$;
COMMENT ON FUNCTION services.open_ticket_v2(uuid, boolean, text, text, text, boolean, boolean, uuid, uuid, bytea, uuid) IS
  'A new helpdesk ticket, with the student and applicant self tenant rule (Milestone 2 task 2).';

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION services.helpdesk_open_plan_v2(uuid, boolean, text, text, text, boolean, boolean, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION services.my_ticket_tenant_v2(),
  services.check_open_ticket_v2(uuid, boolean, text, text, text, boolean, boolean, uuid),
  services.open_ticket_v2(uuid, boolean, text, text, text, boolean, boolean, uuid, uuid, bytea, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION services.my_ticket_tenant_v2(),
  services.check_open_ticket_v2(uuid, boolean, text, text, text, boolean, boolean, uuid),
  services.open_ticket_v2(uuid, boolean, text, text, text, boolean, boolean, uuid, uuid, bytea, uuid)
  TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA services TO fn_services_helpdesk;
ALTER FUNCTION services.self_ticket_tenant() OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.my_ticket_tenant_v2() OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.helpdesk_open_plan_v2(uuid, boolean, text, text, text, boolean, boolean, uuid)
  OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.check_open_ticket_v2(uuid, boolean, text, text, text, boolean, boolean, uuid) OWNER TO fn_services_helpdesk;
ALTER FUNCTION services.open_ticket_v2(uuid, boolean, text, text, text, boolean, boolean, uuid, uuid, bytea, uuid)
  OWNER TO fn_services_helpdesk;
REVOKE CREATE ON SCHEMA services FROM fn_services_helpdesk;
