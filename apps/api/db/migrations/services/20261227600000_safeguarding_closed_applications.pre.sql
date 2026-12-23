-- Safeguarding reports after an application closes (Milestone 1 task 45b;
-- owner decision 2026-12-24, Decisions 56; SRS OPS-09, REG-04; database
-- design D3, D9, D15; decision log 2026-12-27).
--
-- Task 45 lets an applicant report only while they have a live application.
-- An applicant whose application was rejected, withdrawn or declined may now
-- report for 90 days after it closed: the report goes to that application's
-- handling franchise, read by the database from the application and its
-- status timeline, never from the request; a live application wins when the
-- person has both. Everything else of task 45 stays: the per-person limit,
-- the high-priority rule, field caps, the encrypted reporter and the audit.
-- No role-catalog change: the catalog's applicant role already holds
-- `safeguarding.report.create` (owner decision 2026-12-24).
--
-- The merged definers are owned by the NOINHERIT fn_services_safeguarding
-- and cannot be replaced (admissions/20261222141100), so these v2 copies sit
-- beside them; they differ from the originals only in the applicant tenant
-- rule. The API calls the v2 ones; the originals stay executable but unused.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_services_safeguarding (D3, D15), executable only by app_api as FUNCTION_GRANTS lists; an exact column grant and an own-rows policy on admissions.status_history for the closing time of the caller's own applications; the audit inserts go through the existing services.audit_safeguarding() and services.audit_reporter_event() under the existing HQ-stream policy

-- ---------------------------------------------------------------------------
-- The applicant's reporting tenant
-- ---------------------------------------------------------------------------

-- The tenant a signed-in applicant reports to: the handling franchise of
-- their latest live application; without one, of their latest application
-- closed (rejected, withdrawn or declined) within the last 90 days, the
-- closing time taken from the application's status timeline; NULL
-- otherwise, and always NULL while the catalog's applicant role does not
-- hold `safeguarding.report.create`. Its owner only.
CREATE FUNCTION services.applicant_report_tenant_v2()
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN CASE WHEN app.person_id() IS NULL OR NOT core.applicant_may_report() THEN NULL
         ELSE COALESCE(
           (SELECT a.handling_tenant_id FROM admissions.applications a
             WHERE a.person_id = app.person_id() AND a.handling_tenant_id IS NOT NULL
               AND a.status IN ('submitted', 'under_review', 'waitlisted', 'offer_made',
                                'accepted')
             ORDER BY a.submitted_at DESC NULLS LAST, a.id DESC
             LIMIT 1),
           (SELECT c.handling_tenant_id
              FROM (SELECT a.handling_tenant_id, a.id,
                           (SELECT pg_catalog.max(h.effective_at)
                              FROM admissions.status_history h
                             WHERE h.tenant_id = app.hq_tenant_id()
                               AND h.entity_type = 'admissions.application'
                               AND h.entity_id = a.id AND h.to_status = a.status) AS closed_at
                      FROM admissions.applications a
                     WHERE a.person_id = app.person_id() AND a.handling_tenant_id IS NOT NULL
                       AND a.status IN ('rejected', 'withdrawn', 'declined')) c
             WHERE c.closed_at > pg_catalog.now() - interval '90 days'
             ORDER BY c.closed_at DESC, c.id DESC
             LIMIT 1))
         END;
COMMENT ON FUNCTION services.applicant_report_tenant_v2() IS
  'The handling tenant of the applicant''s live application, or of one closed within 90 days (task 45b); its owner only.';
REVOKE ALL ON FUNCTION services.applicant_report_tenant_v2() FROM PUBLIC;

-- The same answer for the API, in self scope (no tenant in the context yet).
CREATE FUNCTION services.my_report_tenant_v2()
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN services.applicant_report_tenant_v2();
COMMENT ON FUNCTION services.my_report_tenant_v2() IS
  'The tenant a signed-in applicant reports to, live or closed within 90 days, or NULL (task 45b).';

-- ---------------------------------------------------------------------------
-- v2 copies that use the new applicant tenant rule
-- ---------------------------------------------------------------------------

CREATE FUNCTION services.assert_safeguarding_caller_v2(p_tenant_id uuid, p_code text)
  RETURNS uuid
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF v_me IS NULL OR p_tenant_id IS NULL
     OR NOT (p_tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
     OR NOT (core.caller_holds_safeguarding_permission(p_tenant_id, p_code)
             OR (p_code = 'safeguarding.report.create'
                 AND p_tenant_id IS NOT DISTINCT FROM services.applicant_report_tenant_v2())) THEN
    RAISE EXCEPTION 'services.permission_denied: the caller may not do this'
      USING ERRCODE = '42501';
  END IF;
  RETURN v_me;
END
$fn$;
COMMENT ON FUNCTION services.assert_safeguarding_caller_v2(uuid, text) IS
  'The signed-in caller holds a safeguarding code on a tenant in scope, or reports as an applicant of a live or recently closed application (task 45b); its owner only.';
REVOKE ALL ON FUNCTION services.assert_safeguarding_caller_v2(uuid, text) FROM PUBLIC;

CREATE FUNCTION services.safeguarding_report_precheck_v2(p_tenant_id uuid, p_reporter_index bytea,
                                                      p_subject_person_id uuid,
                                                      p_priority text, p_correlation_id uuid)
  RETURNS text
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_over boolean := false;
BEGIN
  PERFORM services.assert_safeguarding_caller_v2(p_tenant_id, 'safeguarding.report.create');
  IF p_reporter_index IS NULL OR pg_catalog.length(p_reporter_index) <> 32
     OR p_priority IS NULL OR p_priority NOT IN ('high', 'standard') THEN
    RETURN 'invalid';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    73868535, pg_catalog.hashtext(pg_catalog.encode(p_reporter_index, 'hex')));
  IF services.recent_report_attempts(p_tenant_id, p_reporter_index) >= 5 THEN
    IF p_priority <> 'high' THEN
      RETURN 'limit';
    END IF;
    v_over := true;
    PERFORM services.audit_safeguarding(
      'admin', 'services.safeguarding_report.over_limit', 'high_priority', 'high', 'system',
      NULL, NULL, NULL, p_tenant_id, p_correlation_id);
  END IF;
  -- Past 20 unrelated-subject attempts today (only reachable past the
  -- daily limit, where the answer is the same 201 either way), no further
  -- unrelated-subject row is written: this only bounds the growth of
  -- services.invalid_subject_attempts. The attempt itself still counts. A
  -- related subject is still routed away from; an unrelated one is kept
  -- unverified.
  IF p_subject_person_id IS NOT NULL
     AND (SELECT pg_catalog.count(*) FROM services.invalid_subject_attempts a
           WHERE a.tenant_id = p_tenant_id AND a.reporter_index = p_reporter_index
             AND a.created_at > pg_catalog.now() - interval '24 hours') >= 20 THEN
    INSERT INTO services.report_attempts (tenant_id, reporter_index)
    VALUES (p_tenant_id, p_reporter_index);
    RETURN CASE WHEN core.person_related_to_tenant(p_subject_person_id, p_tenant_id)
                THEN 'ok' ELSE 'ok_unverified' END;
  END IF;
  IF p_subject_person_id IS NOT NULL
     AND NOT core.person_related_to_tenant(p_subject_person_id, p_tenant_id) THEN
    INSERT INTO services.invalid_subject_attempts (tenant_id, reporter_index)
    VALUES (p_tenant_id, p_reporter_index);
    INSERT INTO services.report_attempts (tenant_id, reporter_index)
    VALUES (p_tenant_id, p_reporter_index);
    RETURN CASE WHEN v_over THEN 'ok_unverified' ELSE 'invalid' END;
  END IF;
  INSERT INTO services.report_attempts (tenant_id, reporter_index)
  VALUES (p_tenant_id, p_reporter_index);
  RETURN 'ok';
END
$fn$;
COMMENT ON FUNCTION services.safeguarding_report_precheck_v2(uuid, bytea, uuid, text, uuid) IS
  'The report pre-check with the task 45b applicant tenant rule: records the attempt; ok, ok_unverified, limit or invalid.';

CREATE FUNCTION services.report_safeguarding_concern_v2(p_tenant_id uuid, p_priority text,
                                                     p_subject_person_id uuid,
                                                     p_reporter_index bytea,
                                                     p_reporter_index_key_version integer,
                                                     p_reporter_enc bytea, p_body_enc bytea,
                                                     p_dek_id uuid, p_correlation_id uuid)
  RETURNS TABLE (ticket_id_out uuid, assigned_out boolean, over_limit_out boolean,
                 first_over_limit_out boolean, unassigned_alert_out boolean)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid;
  v_ticket uuid;
  v_officer uuid;
  v_alternate uuid;
  v_recipient uuid;
  v_reason text;
  v_over boolean;
  v_first boolean;
  v_alert boolean;
BEGIN
  v_me := services.assert_safeguarding_caller_v2(p_tenant_id, 'safeguarding.report.create');
  IF p_priority IS NULL OR p_priority NOT IN ('high', 'standard') THEN
    RAISE EXCEPTION 'services.report_invalid: unknown priority'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_reporter_index IS NULL OR pg_catalog.length(p_reporter_index) <> 32 THEN
    RAISE EXCEPTION 'services.report_invalid: the reporter index is a 32-byte HMAC'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    73868535, pg_catalog.hashtext(pg_catalog.encode(p_reporter_index, 'hex')));
  -- Every report uses up an attempt of its own: fewer reports than recorded
  -- attempts in the window, at most 5 attempts.
  IF services.recent_report_attempts(p_tenant_id, p_reporter_index) < 1
     OR (p_priority <> 'high'
         AND services.recent_report_attempts(p_tenant_id, p_reporter_index) > 5)
     OR (SELECT pg_catalog.count(*) FROM sensitive.case_notes n
          WHERE n.tenant_id = p_tenant_id AND n.kind = 'report'
            AND n.reporter_index = p_reporter_index
            AND n.created_at > pg_catalog.now() - interval '24 hours')
        >= services.recent_report_attempts(p_tenant_id, p_reporter_index) THEN
    RAISE EXCEPTION 'services.report_limit: too many reports from one person'
      USING ERRCODE = 'check_violation';
  END IF;
  -- D9: the named subject must be a person related to the tenant (a
  -- mistyped id would route the case to its real subject and miss their
  -- legal hold).
  IF p_subject_person_id IS NOT NULL
     AND NOT core.person_related_to_tenant(p_subject_person_id, p_tenant_id) THEN
    RAISE EXCEPTION 'services.report_invalid: unknown subject'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- Past the limit (only a high-priority report gets here): stored and
  -- routed and flagged; the alert is decided below, once the recipient is
  -- known, all under advisory key 35.
  v_over := services.recent_report_attempts(p_tenant_id, p_reporter_index) > 5;
  -- The reporter's first over-limit case of the 24 hours: the API raises one
  -- operational alert per reporter a day, not one per report.
  v_first := v_over AND NOT EXISTS (
    SELECT 1 FROM services.tickets t
      JOIN sensitive.case_notes n
        ON n.tenant_id = t.tenant_id AND n.ticket_id = t.id AND n.kind = 'report'
     WHERE t.tenant_id = p_tenant_id AND t.over_limit
       AND n.reporter_index = p_reporter_index
       AND t.created_at > pg_catalog.now() - interval '24 hours');
  INSERT INTO services.tickets (tenant_id, kind, priority, dek_id, over_limit)
  VALUES (p_tenant_id, 'safeguarding', p_priority, p_dek_id, v_over)
  RETURNING id INTO v_ticket;
  INSERT INTO sensitive.case_notes (tenant_id, ticket_id, kind, subject_person_id,
                                    reporter_index, reporter_index_key_version, reporter_enc,
                                    body_enc)
  VALUES (p_tenant_id, v_ticket, 'report', p_subject_person_id, p_reporter_index,
          p_reporter_index_key_version, p_reporter_enc, p_body_enc);
  INSERT INTO services.ticket_events (tenant_id, ticket_id, event, actor_type, reason_code)
  VALUES (p_tenant_id, v_ticket, 'reported', 'reporter', p_priority);
  PERFORM services.audit_reporter_event(
    'admin', 'services.safeguarding_case.reported', p_priority,
    CASE WHEN p_priority = 'high' THEN 'high' ELSE 'medium' END, v_ticket, p_tenant_id,
    p_dek_id, p_reporter_enc, p_correlation_id);

  SELECT d.officer_person_id, d.alternate_person_id INTO v_officer, v_alternate
    FROM services.safeguarding_designations d
   WHERE d.tenant_id = app.hq_tenant_id()
   ORDER BY d.created_at DESC, d.id DESC
   LIMIT 1;
  IF v_officer IS NOT NULL AND v_officer <> v_me
     AND v_officer IS DISTINCT FROM p_subject_person_id
     AND core.person_holds_safeguarding_handle(v_officer) THEN
    v_recipient := v_officer;
    v_reason := 'designated_officer';
  ELSIF v_alternate IS NOT NULL AND v_alternate <> v_me
        AND v_alternate IS DISTINCT FROM p_subject_person_id
        AND core.person_holds_safeguarding_handle(v_alternate) THEN
    v_recipient := v_alternate;
    v_reason := 'designated_alternate';
  END IF;

  -- One combined alert per recipient: an over-limit case alerts its
  -- recipient unless that same person was already alerted for an earlier
  -- over-limit case of this reporter in the 24 hours (so a case routed to
  -- the alternate, or after an unassigned one, still reaches someone).
  v_alert := NOT v_over OR NOT EXISTS (
    SELECT 1 FROM services.tickets t
      JOIN sensitive.case_notes n
        ON n.tenant_id = t.tenant_id AND n.ticket_id = t.id AND n.kind = 'report'
      JOIN services.case_alerts ca
        ON ca.tenant_id = app.hq_tenant_id() AND ca.ticket_tenant_id = t.tenant_id
       AND ca.ticket_id = t.id AND ca.recipient_person_id = v_recipient
     WHERE t.tenant_id = p_tenant_id AND t.over_limit AND t.id <> v_ticket
       AND n.reporter_index = p_reporter_index
       AND t.created_at > pg_catalog.now() - interval '24 hours');

  -- The unassigned operational alert: every case under the limit, but only
  -- the reporter's first unassigned over-limit case of the 24 hours, so a
  -- scripted run cannot flood operations (security review, final round).
  unassigned_alert_out := v_recipient IS NULL AND (NOT v_over OR NOT EXISTS (
    SELECT 1 FROM services.tickets t
      JOIN sensitive.case_notes n
        ON n.tenant_id = t.tenant_id AND n.ticket_id = t.id AND n.kind = 'report'
      JOIN services.ticket_events e
        ON e.tenant_id = t.tenant_id AND e.ticket_id = t.id AND e.event = 'unassigned'
     WHERE t.tenant_id = p_tenant_id AND t.over_limit AND t.id <> v_ticket
       AND n.reporter_index = p_reporter_index
       AND t.created_at > pg_catalog.now() - interval '24 hours'));

  IF v_recipient IS NULL THEN
    INSERT INTO services.ticket_events (tenant_id, ticket_id, event, actor_type, reason_code)
    VALUES (p_tenant_id, v_ticket, 'unassigned', 'system', 'no_designated_officer');
    PERFORM services.audit_safeguarding(
      'admin', 'services.safeguarding_case.unassigned', 'no_designated_officer', 'high',
      'system', NULL, 'services.ticket', v_ticket, p_tenant_id, p_correlation_id);
  ELSE
    PERFORM services.grant_case_access(p_tenant_id, v_ticket, v_recipient, 'automatic',
                                       v_reason, v_alert, p_correlation_id);
  END IF;
  ticket_id_out := v_ticket;
  assigned_out := v_recipient IS NOT NULL;
  over_limit_out := v_over;
  first_over_limit_out := v_first;
  RETURN NEXT;
END
$fn$;
COMMENT ON FUNCTION services.report_safeguarding_concern_v2(uuid, text, uuid, bytea, integer,
                                                            bytea, bytea, uuid, uuid) IS
  'A safeguarding report with the task 45b applicant tenant rule; routed at once to the designated HQ officer or the alternate (OPS-09).';

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

-- The closing time of the caller's own applications only.
GRANT SELECT (tenant_id, entity_type, entity_id, to_status, effective_at)
  ON admissions.status_history TO fn_services_safeguarding;
CREATE POLICY safeguarding_applicant_history_select ON admissions.status_history FOR SELECT
  TO fn_services_safeguarding
  USING (entity_type = 'admissions.application'
         AND entity_id IN (SELECT a.id FROM admissions.applications a
                            WHERE a.person_id = app.person_id()));

REVOKE ALL ON FUNCTION services.my_report_tenant_v2(),
  services.safeguarding_report_precheck_v2(uuid, bytea, uuid, text, uuid),
  services.report_safeguarding_concern_v2(uuid, text, uuid, bytea, integer, bytea, bytea, uuid,
                                          uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION services.my_report_tenant_v2(),
  services.safeguarding_report_precheck_v2(uuid, bytea, uuid, text, uuid),
  services.report_safeguarding_concern_v2(uuid, text, uuid, bytea, integer, bytea, bytea, uuid,
                                          uuid)
  TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA services TO fn_services_safeguarding;
ALTER FUNCTION services.applicant_report_tenant_v2() OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.my_report_tenant_v2() OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.assert_safeguarding_caller_v2(uuid, text) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.safeguarding_report_precheck_v2(uuid, bytea, uuid, text, uuid)
  OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.report_safeguarding_concern_v2(uuid, text, uuid, bytea, integer, bytea,
                                                       bytea, uuid, uuid)
  OWNER TO fn_services_safeguarding;
REVOKE CREATE ON SCHEMA services FROM fn_services_safeguarding;
