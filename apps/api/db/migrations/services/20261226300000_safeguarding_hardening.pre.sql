-- Safeguarding hardening (Milestone 1 task 45 follow-up; security review of
-- the merged route; SRS OPS-09; database design D3, D13, D15; decision log
-- 2026-12-26).
--
-- 1. Opaque receipts: the report routes' idempotency row named the case id
--    beside the reporter's principal id for 24 hours. The API now stores a
--    random receipt token as the row's resource instead; the token maps to
--    the case only in sensitive.report_receipts, behind the reporter's HMAC,
--    and only the definer services.report_receipt_case() resolves it.
-- 2. No subject probe: past the daily limit a high-priority report is never
--    refused for its subject. The new pre-check
--    services.safeguarding_report_precheck() writes the over-limit audit
--    event before any subject check, and answers `ok_unverified` for a
--    subject that is not related to the tenant: the report is stored without
--    a routed subject and the officer sees the person as unverified
--    (sensitive.case_unverified_subjects). An unrelated subject is never a
--    current HQ officer (HQ staff are related to every tenant), so routing
--    away from the subject is unaffected. Unrelated-subject attempts are
--    counted in their own committed rows; after 20 a day (per reporter and
--    tenant, only reachable past the limit, where the answer is the same
--    201 either way) no further such row is written, which only bounds that
--    table: a related subject is still routed away from, an unrelated one
--    kept unverified, and nothing is refused (the owner's "never refused"
--    rule of 2026-12-24 holds; security review).
--    An unverified subject never gets access to their case, nor routes it:
--    a guard on sensitive.case_access refuses access granted to, or by,
--    them, and the v2 lead definers leave such cases out.
--
-- The merged definers are owned by the NOINHERIT fn_services_safeguarding,
-- so no migration can replace them or move their grants (as explained in
-- admissions/20261222141100). These NEW definers sit beside them and the API
-- calls the new ones; the older pre-check and lead definers stay executable
-- but unused.
-- All of this runs under the reporter's advisory key 35.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: definers owned by the NOLOGIN fn_services_safeguarding (D3, D15), executable only by app_api as FUNCTION_GRANTS lists; exact grants of the RLS manifest entries; the audit inserts go through the existing services.audit_safeguarding() under the existing HQ-stream policy

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

-- The new case records go only after their case, like the case notes (the
-- merged guard's EXECUTE belongs to its owner alone, so this is its twin).
CREATE FUNCTION services.guard_hardening_record_delete() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM services.tickets t
              WHERE t.tenant_id = OLD.tenant_id AND t.id = OLD.ticket_id) THEN
    RAISE EXCEPTION 'services.case_not_deletable: a case record goes only after its case'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END
$fn$;
COMMENT ON FUNCTION services.guard_hardening_record_delete() IS
  'Refuses deleting a receipt or unverified subject while its case exists (task 45 hardening, SEC-08).';
REVOKE ALL ON FUNCTION services.guard_hardening_record_delete() FROM PUBLIC;

-- Report attempts naming a subject unrelated to the tenant (T): their own
-- rows, committed by the pre-check, so the hard cap survives a refusal.
CREATE TABLE services.invalid_subject_attempts (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  reporter_index bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT invalid_subject_attempts_index_size CHECK (pg_catalog.length(reporter_index) = 32)
);
COMMENT ON TABLE services.invalid_subject_attempts IS
  'Report attempts naming an unrelated subject, for their hard cap of 20 a day (task 45 hardening); written only by fn_services_safeguarding.';
COMMENT ON COLUMN services.invalid_subject_attempts.tenant_id IS 'class=internal';
COMMENT ON COLUMN services.invalid_subject_attempts.id IS 'class=internal';
COMMENT ON COLUMN services.invalid_subject_attempts.reporter_index IS 'class=sensitive';
COMMENT ON COLUMN services.invalid_subject_attempts.created_at IS 'class=internal';
CREATE INDEX invalid_subject_attempts_reporter_idx
  ON services.invalid_subject_attempts (tenant_id, reporter_index, created_at);
CREATE TRIGGER append_only_row BEFORE UPDATE ON services.invalid_subject_attempts
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
ALTER TABLE services.invalid_subject_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE services.invalid_subject_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY safeguarding_select ON services.invalid_subject_attempts FOR SELECT
  TO fn_services_safeguarding
  USING (true);
CREATE POLICY safeguarding_insert ON services.invalid_subject_attempts FOR INSERT
  TO fn_services_safeguarding
  WITH CHECK (true);

-- The receipt tokens of reports (T, the case tenant, append-only): the
-- idempotency row holds the token, never the case id.
-- The token itself is never stored: only its keyed HMAC (purpose
-- `safeguarding_receipt`, key outside the database), so linking the
-- idempotency row to the case needs the key store (security review).
CREATE TABLE sensitive.report_receipts (
  tenant_id uuid NOT NULL,
  receipt_index bytea NOT NULL,
  ticket_id uuid NOT NULL,
  reporter_index bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, receipt_index),
  CONSTRAINT report_receipts_receipt_size CHECK (pg_catalog.length(receipt_index) = 32),
  CONSTRAINT report_receipts_index_size CHECK (pg_catalog.length(reporter_index) = 32)
);
COMMENT ON TABLE sensitive.report_receipts IS
  'Opaque receipt token of each safeguarding report (task 45 hardening, D15): owned by services; resolved only with the reporter''s HMAC.';
COMMENT ON COLUMN sensitive.report_receipts.tenant_id IS 'class=internal';
COMMENT ON COLUMN sensitive.report_receipts.receipt_index IS 'class=internal';
COMMENT ON COLUMN sensitive.report_receipts.ticket_id IS 'class=internal';
COMMENT ON COLUMN sensitive.report_receipts.reporter_index IS 'class=sensitive';
COMMENT ON COLUMN sensitive.report_receipts.created_at IS 'class=internal';
CREATE UNIQUE INDEX report_receipts_one_per_case ON sensitive.report_receipts (tenant_id, ticket_id);
CREATE TRIGGER append_only_row BEFORE UPDATE ON sensitive.report_receipts
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
-- Deleted only after its case (as case notes), so retention can remove it.
CREATE TRIGGER guard_delete BEFORE DELETE ON sensitive.report_receipts
  FOR EACH ROW EXECUTE FUNCTION services.guard_hardening_record_delete();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sensitive.report_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
ALTER TABLE sensitive.report_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE sensitive.report_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY safeguarding_select ON sensitive.report_receipts FOR SELECT
  TO fn_services_safeguarding
  USING (true);
CREATE POLICY safeguarding_insert ON sensitive.report_receipts FOR INSERT
  TO fn_services_safeguarding
  WITH CHECK (true);

-- A named subject the database could not relate to the tenant (T, the case
-- tenant, append-only): shown to the assigned officer as unverified.
CREATE TABLE sensitive.case_unverified_subjects (
  tenant_id uuid NOT NULL,
  ticket_id uuid NOT NULL,
  subject_person_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, ticket_id)
);
COMMENT ON TABLE sensitive.case_unverified_subjects IS
  'The unverified subject of a high-priority report past the limit (task 45 hardening, D15): owned by services; read only by the assigned officer.';
COMMENT ON COLUMN sensitive.case_unverified_subjects.tenant_id IS 'class=internal';
COMMENT ON COLUMN sensitive.case_unverified_subjects.ticket_id IS 'class=internal';
COMMENT ON COLUMN sensitive.case_unverified_subjects.subject_person_id IS 'class=sensitive';
COMMENT ON COLUMN sensitive.case_unverified_subjects.created_at IS 'class=internal';
CREATE TRIGGER append_only_row BEFORE UPDATE ON sensitive.case_unverified_subjects
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER guard_delete BEFORE DELETE ON sensitive.case_unverified_subjects
  FOR EACH ROW EXECUTE FUNCTION services.guard_hardening_record_delete();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sensitive.case_unverified_subjects
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
ALTER TABLE sensitive.case_unverified_subjects ENABLE ROW LEVEL SECURITY;
ALTER TABLE sensitive.case_unverified_subjects FORCE ROW LEVEL SECURITY;
CREATE POLICY safeguarding_select ON sensitive.case_unverified_subjects FOR SELECT
  TO fn_services_safeguarding
  USING (true);
CREATE POLICY safeguarding_insert ON sensitive.case_unverified_subjects FOR INSERT
  TO fn_services_safeguarding
  WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- Definers (owner fn_services_safeguarding)
-- ---------------------------------------------------------------------------

-- The report pre-check, in its own committed transaction before any case
-- key: the caller may report; fewer than 5 attempts a day, except that a
-- high-priority report is never refused for the limit (audited first, before
-- any subject check); the attempt is recorded; then the subject. Answers:
--   ok             report as asked
--   ok_unverified  past the limit, high priority, the subject unrelated:
--                  report without a routed subject; the officer sees it as
--                  unverified (no answer tells the reporter it was unrelated)
--   limit          a standard report past the limit
--   invalid        under the limit, the subject unrelated
--   (after 20 attempts naming an unrelated subject today, nothing is
--   refused for its subject: ok for a related one, routed away from them;
--   ok_unverified for an unrelated one)
CREATE FUNCTION services.safeguarding_report_precheck(p_tenant_id uuid, p_reporter_index bytea,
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
  PERFORM services.assert_safeguarding_caller(p_tenant_id, 'safeguarding.report.create');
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
COMMENT ON FUNCTION services.safeguarding_report_precheck(uuid, bytea, uuid, text, uuid) IS
  'The report pre-check (task 45 hardening): records the attempt; ok, ok_unverified, limit or invalid.';

-- A case created in this transaction by the calling reporter (matched by
-- their HMAC), or not found. Its owner only.
CREATE FUNCTION services.own_new_case(p_tenant_id uuid, p_ticket_id uuid,
                                      p_reporter_index bytea)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM services.tickets t
                   JOIN sensitive.case_notes n
                     ON n.tenant_id = t.tenant_id AND n.ticket_id = t.id AND n.kind = 'report'
                  WHERE t.tenant_id = p_tenant_id AND t.id = p_ticket_id
                    AND n.reporter_index = p_reporter_index
                    AND t.created_at = pg_catalog.now());
COMMENT ON FUNCTION services.own_new_case(uuid, uuid, bytea) IS
  'Whether a case was created in this transaction by the reporter with this HMAC (task 45 hardening); its owner only.';
REVOKE ALL ON FUNCTION services.own_new_case(uuid, uuid, bytea) FROM PUBLIC;

-- The receipt of a report just made, in the report's own transaction: a
-- random token for the idempotency row instead of the case id.
CREATE FUNCTION services.issue_report_receipt(p_tenant_id uuid, p_ticket_id uuid,
                                              p_reporter_index bytea, p_receipt_index bytea)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF app.person_id() IS NULL OR NOT services.own_new_case(p_tenant_id, p_ticket_id,
                                                          p_reporter_index) THEN
    RAISE EXCEPTION 'services.case_not_found: no such report'
      USING ERRCODE = 'no_data_found';
  END IF;
  INSERT INTO sensitive.report_receipts (tenant_id, receipt_index, ticket_id, reporter_index)
  VALUES (p_tenant_id, p_receipt_index, p_ticket_id, p_reporter_index);
END
$fn$;
COMMENT ON FUNCTION services.issue_report_receipt(uuid, uuid, bytea, bytea) IS
  'Stores the keyed HMAC of the receipt token of a report just made by the caller (task 45 hardening).';

-- The case behind a receipt token, for a replay: only with the reporter's
-- HMAC; NULL otherwise.
CREATE FUNCTION services.report_receipt_case(p_tenant_id uuid, p_receipt_index bytea,
                                             p_reporter_index bytea)
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT r.ticket_id FROM sensitive.report_receipts r
           WHERE app.person_id() IS NOT NULL AND r.tenant_id = p_tenant_id
             AND r.receipt_index = p_receipt_index
             AND r.reporter_index = p_reporter_index
           LIMIT 1);
COMMENT ON FUNCTION services.report_receipt_case(uuid, bytea, bytea) IS
  'The case of a receipt token, for the reporter with this HMAC only (task 45 hardening).';

-- The unverified subject of a report just made, in its own transaction.
CREATE FUNCTION services.record_unverified_subject(p_tenant_id uuid, p_ticket_id uuid,
                                                   p_reporter_index bytea,
                                                   p_subject_person_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF app.person_id() IS NULL OR p_subject_person_id IS NULL
     OR NOT services.own_new_case(p_tenant_id, p_ticket_id, p_reporter_index) THEN
    RAISE EXCEPTION 'services.case_not_found: no such report'
      USING ERRCODE = 'no_data_found';
  END IF;
  INSERT INTO sensitive.case_unverified_subjects (tenant_id, ticket_id, subject_person_id)
  VALUES (p_tenant_id, p_ticket_id, p_subject_person_id);
END
$fn$;
COMMENT ON FUNCTION services.record_unverified_subject(uuid, uuid, bytea, uuid) IS
  'Stores the unverified subject of a report just made by the caller (task 45 hardening).';

-- The unverified subject of a case assigned to the caller (never the
-- caller themself), or NULL; audited.
CREATE FUNCTION services.officer_case_unverified_subject(p_ticket_id uuid,
                                                         p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
  v_subject uuid;
BEGIN
  v_ticket := services.assigned_case(p_ticket_id);
  SELECT u.subject_person_id INTO v_subject FROM sensitive.case_unverified_subjects u
   WHERE u.tenant_id = v_ticket.tenant_id AND u.ticket_id = v_ticket.id
     AND u.subject_person_id IS DISTINCT FROM app.person_id();
  -- A sensitive read of its own (D15): audited, whatever the caller does next.
  PERFORM services.audit_safeguarding(
    'data_access', 'services.safeguarding_case.read', 'unverified_subject', 'medium', 'person',
    app.person_id(), 'services.ticket', v_ticket.id, v_ticket.tenant_id, p_correlation_id);
  RETURN v_subject;
END
$fn$;
COMMENT ON FUNCTION services.officer_case_unverified_subject(uuid, uuid) IS
  'The unverified subject of a case assigned to the caller (task 45 hardening).';

-- ---------------------------------------------------------------------------
-- No timestamp link between the reporter's key and the case
-- ---------------------------------------------------------------------------

-- The report's idempotency row and its case are written in one transaction,
-- so equal times would link the reporter to the case in a logical export
-- (security review). A report key's times are rounded down to the hour (the
-- retention still covers 24 hours from the request). Residual, accepted: a
-- reader of system columns or the WAL can still link the key to its case
-- through the shared transaction id for the key's life (24 to 25 hours);
-- the wall against that reader is that no login role reads the case tables.
CREATE FUNCTION services.blur_report_key_times() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NEW.resource_type = 'services.report_receipt' THEN
    NEW.created_at := pg_catalog.date_trunc('hour', pg_catalog.now());
    NEW.expires_at := pg_catalog.date_trunc('hour', pg_catalog.now()) + interval '25 hours';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION services.blur_report_key_times() IS
  'Rounds a safeguarding report key''s times to the hour, so they never match its case (task 45 hardening).';
REVOKE ALL ON FUNCTION services.blur_report_key_times() FROM PUBLIC;
CREATE TRIGGER blur_report_times BEFORE INSERT ON services.idempotency_keys
  FOR EACH ROW EXECUTE FUNCTION services.blur_report_key_times();

-- ---------------------------------------------------------------------------
-- The lead paths, aware of the unverified subject
-- ---------------------------------------------------------------------------

-- The merged lead definers know only the routed subject. These copies add
-- the unverified one (security review): a lead never sees, routes or is
-- told about a case whose unverified subject they are (a lead appointed
-- after the report included), and the eligible-officer list and the grant
-- agree that the unverified subject can never take the case. The API calls
-- these; the merged ones stay executable but unused.

CREATE FUNCTION services.lead_case_v2(p_ticket_id uuid)
  RETURNS services.tickets
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  PERFORM services.assert_safeguarding_caller(app.hq_tenant_id(), 'safeguarding.case.assign');
  SELECT t.* INTO v_ticket
    FROM services.tickets t
   WHERE t.id = p_ticket_id
     AND NOT EXISTS (SELECT 1 FROM sensitive.case_notes n
                      WHERE n.tenant_id = t.tenant_id AND n.ticket_id = t.id
                        AND n.kind = 'report' AND n.subject_person_id = app.person_id())
     AND NOT EXISTS (SELECT 1 FROM sensitive.case_unverified_subjects u
                      WHERE u.tenant_id = t.tenant_id AND u.ticket_id = t.id
                        AND u.subject_person_id = app.person_id());
  IF NOT FOUND THEN
    RAISE EXCEPTION 'services.case_not_found: no such case'
      USING ERRCODE = 'no_data_found';
  END IF;
  RETURN v_ticket;
END
$fn$;

CREATE FUNCTION services.officer_eligible_v2(p_ticket services.tickets, p_person_id uuid,
                                          p_assignee_index bytea,
                                          p_assignee_key_version integer)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN p_person_id IS NOT NULL AND p_person_id IS DISTINCT FROM app.person_id()
    AND p_assignee_index IS NOT NULL
    AND EXISTS (SELECT 1 FROM core.current_safeguarding_officers() AS o (person_id)
                 WHERE o.person_id = p_person_id)
    AND NOT EXISTS (SELECT 1 FROM sensitive.case_access a
                     WHERE a.tenant_id = p_ticket.tenant_id AND a.ticket_id = p_ticket.id
                       AND a.person_id = p_person_id AND a.ended_at IS NULL)
    AND EXISTS (SELECT 1 FROM sensitive.case_notes n
                 WHERE n.tenant_id = p_ticket.tenant_id AND n.ticket_id = p_ticket.id
                   AND n.kind = 'report'
                   AND n.subject_person_id IS DISTINCT FROM p_person_id
                   AND n.reporter_index_key_version = p_assignee_key_version
                   AND n.reporter_index <> p_assignee_index)
    AND NOT EXISTS (SELECT 1 FROM sensitive.case_unverified_subjects u
                     WHERE u.tenant_id = p_ticket.tenant_id AND u.ticket_id = p_ticket.id
                       AND u.subject_person_id = p_person_id);

CREATE FUNCTION services.case_officer_candidates_v2(p_ticket_id uuid)
  RETURNS SETOF uuid
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  v_ticket := services.lead_case_v2(p_ticket_id);
  RETURN QUERY
    SELECT o.person_id FROM core.current_safeguarding_officers() AS o (person_id)
     WHERE o.person_id IS DISTINCT FROM app.person_id()
       AND NOT EXISTS (SELECT 1 FROM sensitive.case_access a
                        WHERE a.tenant_id = v_ticket.tenant_id AND a.ticket_id = v_ticket.id
                          AND a.person_id = o.person_id AND a.ended_at IS NULL)
     ORDER BY o.person_id
     LIMIT 100;
END
$fn$;

CREATE FUNCTION services.eligible_case_officers_v2(p_ticket_id uuid, p_person_ids uuid[],
                                                p_assignee_indexes bytea[],
                                                p_key_version integer, p_correlation_id uuid)
  RETURNS SETOF uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_ticket services.tickets;
BEGIN
  v_ticket := services.lead_case_v2(p_ticket_id);
  IF pg_catalog.cardinality(p_person_ids) IS DISTINCT FROM pg_catalog.cardinality(p_assignee_indexes)
     OR pg_catalog.cardinality(p_person_ids) > 100 THEN
    RAISE EXCEPTION 'services.grant_invalid: one HMAC per candidate, at most 100'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- One read of one lead at a time (advisory key 36, keyed by the lead), so
  -- parallel requests cannot all pass the count before any inserts; the
  -- count is a new statement after the lock (a fresh snapshot).
  PERFORM pg_catalog.pg_advisory_xact_lock(
    73868536, pg_catalog.hashtext(app.person_id()::text));
  IF (SELECT pg_catalog.count(*) FROM services.eligible_officer_reads r
       WHERE r.tenant_id = app.hq_tenant_id() AND r.lead_person_id = app.person_id()
         AND r.created_at > pg_catalog.now() - interval '1 hour') >= 30 THEN
    RAISE EXCEPTION 'services.eligibility_read_limit: too many reads of eligible officers'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO services.eligible_officer_reads (tenant_id, lead_person_id, ticket_id)
  VALUES (app.hq_tenant_id(), app.person_id(), v_ticket.id);
  PERFORM services.audit_safeguarding(
    'data_access', 'services.safeguarding_case.eligible_officers_read', 'lead', 'medium',
    'person', app.person_id(), 'services.ticket', v_ticket.id, v_ticket.tenant_id,
    p_correlation_id);
  RETURN QUERY
    SELECT c.person_id
      FROM ROWS FROM (pg_catalog.unnest(p_person_ids), pg_catalog.unnest(p_assignee_indexes))
             AS c (person_id, assignee_index)
     WHERE services.officer_eligible_v2(v_ticket, c.person_id, c.assignee_index, p_key_version)
     ORDER BY c.person_id;
END
$fn$;

CREATE FUNCTION services.grant_safeguarding_case_v2(p_ticket_id uuid, p_person_id uuid,
                                                 p_mode text, p_assignee_index bytea,
                                                 p_assignee_key_version integer,
                                                 p_correlation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_ticket services.tickets;
  v_ended record;
BEGIN
  IF p_mode IS NULL OR p_mode NOT IN ('reassign', 'add') THEN
    RAISE EXCEPTION 'services.grant_invalid: unknown mode'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_ticket := services.lead_case_v2(p_ticket_id);
  PERFORM 1 FROM services.tickets t
   WHERE t.tenant_id = v_ticket.tenant_id AND t.id = v_ticket.id FOR UPDATE;
  -- Again under the row lock, as a new statement (a fresh snapshot).
  v_ticket := services.lead_case_v2(p_ticket_id);
  IF v_ticket.status <> 'open' THEN
    RAISE EXCEPTION 'services.case_closed: the case is closed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_person_id IS NULL OR p_person_id = v_me THEN
    RAISE EXCEPTION 'services.self_grant: nobody grants case access to themself'
      USING ERRCODE = '42501';
  END IF;
  IF NOT services.officer_eligible_v2(v_ticket, p_person_id, p_assignee_index,
                                   p_assignee_key_version) THEN
    RAISE EXCEPTION 'services.assignee_invalid: the person cannot take this case'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_mode = 'reassign' THEN
    FOR v_ended IN
      UPDATE sensitive.case_access a
         SET ended_at = pg_catalog.now(), ended_by = v_me, end_reason = 'reassigned'
       WHERE a.tenant_id = v_ticket.tenant_id AND a.ticket_id = v_ticket.id
         AND a.ended_at IS NULL
      RETURNING a.id, a.person_id
    LOOP
      INSERT INTO services.ticket_events (tenant_id, ticket_id, event, person_id, actor_type,
                                          actor_id, reason_code)
      VALUES (v_ticket.tenant_id, v_ticket.id, 'access_ended', v_ended.person_id, 'person', v_me,
              'reassigned');
      PERFORM services.audit_safeguarding(
        'admin', 'services.safeguarding_case.access_ended', 'reassigned', 'medium', 'person',
        v_me, 'services.case_access', v_ended.id, v_ticket.tenant_id, p_correlation_id);
    END LOOP;
  END IF;
  RETURN services.grant_case_access(v_ticket.tenant_id, v_ticket.id, p_person_id, 'assigned',
                                    CASE WHEN p_mode = 'reassign' THEN 'reassigned'
                                         ELSE 'additional' END,
                                    true, p_correlation_id);
END
$fn$;

CREATE FUNCTION services.record_refused_assignment_v2(p_ticket_id uuid, p_correlation_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid;
  v_ticket uuid;
  v_tenant uuid;
BEGIN
  v_me := services.assert_safeguarding_caller(app.hq_tenant_id(), 'safeguarding.case.assign');
  SELECT t.id, t.tenant_id INTO v_ticket, v_tenant
    FROM services.tickets t
   WHERE t.id = p_ticket_id
     AND NOT EXISTS (SELECT 1 FROM sensitive.case_notes n
                      WHERE n.tenant_id = t.tenant_id AND n.ticket_id = t.id
                        AND n.kind = 'report' AND n.subject_person_id = v_me)
     AND NOT EXISTS (SELECT 1 FROM sensitive.case_unverified_subjects u
                      WHERE u.tenant_id = t.tenant_id AND u.ticket_id = t.id
                        AND u.subject_person_id = v_me);
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, severity, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, correlation_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin',
          'services.safeguarding_case.assignment_refused', 'denied', 'assignee_ineligible',
          'medium', 'person', v_me,
          CASE WHEN v_ticket IS NULL THEN NULL ELSE 'services.ticket' END, v_ticket, v_tenant,
          p_correlation_id);
END
$fn$;

CREATE FUNCTION services.lead_safeguarding_cases_v2(p_limit integer, p_before_id uuid,
                                                 p_correlation_id uuid)
  RETURNS TABLE (tenant_id_out uuid, ticket_id_out uuid, priority_out text, status_out text,
                 created_at_out timestamptz, assignees_out uuid[])
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid;
BEGIN
  v_me := services.assert_safeguarding_caller(app.hq_tenant_id(), 'safeguarding.case.assign');
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 101 THEN
    RAISE EXCEPTION 'services.page_invalid: the page size is 1 to 101'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM services.audit_safeguarding(
    'data_access', 'services.safeguarding_case.listed', 'lead', 'info', 'person', v_me,
    NULL, NULL, NULL, p_correlation_id);
  RETURN QUERY
    SELECT t.tenant_id, t.id, t.priority, t.status, t.created_at,
           COALESCE((SELECT pg_catalog.array_agg(a.person_id ORDER BY a.person_id)
                       FROM sensitive.case_access a
                      WHERE a.tenant_id = t.tenant_id AND a.ticket_id = t.id
                        AND a.ended_at IS NULL), ARRAY[]::uuid[])
      FROM services.tickets t
     WHERE (p_before_id IS NULL OR t.id < p_before_id)
       -- A case about the lead is left out; another lead routes it.
       AND NOT EXISTS (SELECT 1 FROM sensitive.case_notes n
                        WHERE n.tenant_id = t.tenant_id AND n.ticket_id = t.id
                          AND n.kind = 'report' AND n.subject_person_id = v_me)
       AND NOT EXISTS (SELECT 1 FROM sensitive.case_unverified_subjects u
                        WHERE u.tenant_id = t.tenant_id AND u.ticket_id = t.id
                          AND u.subject_person_id = v_me)
     ORDER BY t.id DESC
     LIMIT p_limit;
END
$fn$;
COMMENT ON FUNCTION services.lead_case_v2(uuid) IS
  'A case a lead may route: not about the lead, routed or unverified subject (task 45 hardening); its owner only.';
COMMENT ON FUNCTION services.officer_eligible_v2(services.tickets, uuid, bytea, integer) IS
  'Whether an officer may take a case, never its unverified subject either (task 45 hardening); its owner only.';
COMMENT ON FUNCTION services.case_officer_candidates_v2(uuid) IS
  'The current officers a lead might give a case to, never on a case about the lead (task 45 hardening).';
COMMENT ON FUNCTION services.eligible_case_officers_v2(uuid, uuid[], bytea[], integer, uuid) IS
  'The officers who may take a case, the unverified subject left out too; rate-limited and audited (task 45 hardening).';
COMMENT ON FUNCTION services.grant_safeguarding_case_v2(uuid, uuid, text, bytea, integer, uuid) IS
  'A lead reassigns a case or adds an eligible officer; never a case about the lead or to its unverified subject (task 45 hardening).';
COMMENT ON FUNCTION services.record_refused_assignment_v2(uuid, uuid) IS
  'Audits a refused assignment; a case about the lead, routed or unverified, has no target (task 45 hardening).';
COMMENT ON FUNCTION services.lead_safeguarding_cases_v2(integer, uuid, uuid) IS
  'The lead''s routing queue, without cases about the lead, routed or unverified (task 45 hardening); audited.';

-- ---------------------------------------------------------------------------
-- Guards for the unverified subject
-- ---------------------------------------------------------------------------

-- Conflict of interest (security review): the unverified subject of a case
-- never gets access to it, even if they later become an HQ officer; a
-- grant to them gets the one generic refusal (the API audits it).
CREATE FUNCTION services.guard_unverified_subject_access() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  -- Neither the grantee nor the caller (a lead granting or ending access)
  -- may be the case's unverified subject.
  IF EXISTS (SELECT 1 FROM sensitive.case_unverified_subjects u
              WHERE u.tenant_id = NEW.tenant_id AND u.ticket_id = NEW.ticket_id
                AND (u.subject_person_id = NEW.person_id
                     OR u.subject_person_id = app.person_id())) THEN
    RAISE EXCEPTION 'services.assignee_invalid: the person cannot take this case'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION services.guard_unverified_subject_access() IS
  'Refuses case access for the unverified subject of the case (task 45 hardening).';
REVOKE ALL ON FUNCTION services.guard_unverified_subject_access() FROM PUBLIC;
CREATE TRIGGER guard_unverified_subject BEFORE INSERT OR UPDATE ON sensitive.case_access
  FOR EACH ROW EXECUTE FUNCTION services.guard_unverified_subject_access();

-- A case is never deleted while a legal hold covers its unverified subject
-- either (SEC-08; the merged guard checks the routed subject only).
CREATE FUNCTION services.guard_ticket_delete_unverified() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_subject uuid;
BEGIN
  SELECT u.subject_person_id INTO v_subject FROM sensitive.case_unverified_subjects u
   WHERE u.tenant_id = OLD.tenant_id AND u.ticket_id = OLD.id;
  IF v_subject IS NOT NULL AND privacy.case_on_hold(OLD.tenant_id, v_subject) THEN
    RAISE EXCEPTION 'services.case_not_deletable: the case cannot be deleted now'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END
$fn$;
COMMENT ON FUNCTION services.guard_ticket_delete_unverified() IS
  'Refuses deleting a safeguarding case while a legal hold covers its unverified subject (task 45 hardening, SEC-08).';
REVOKE ALL ON FUNCTION services.guard_ticket_delete_unverified() FROM PUBLIC;
CREATE TRIGGER guard_delete_unverified BEFORE DELETE ON services.tickets
  FOR EACH ROW EXECUTE FUNCTION services.guard_ticket_delete_unverified();

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON services.invalid_subject_attempts, sensitive.report_receipts,
  sensitive.case_unverified_subjects TO fn_services_safeguarding;
GRANT INSERT (tenant_id, reporter_index) ON services.invalid_subject_attempts
  TO fn_services_safeguarding;
GRANT INSERT (tenant_id, receipt_index, ticket_id, reporter_index) ON sensitive.report_receipts
  TO fn_services_safeguarding;
GRANT INSERT (tenant_id, ticket_id, subject_person_id) ON sensitive.case_unverified_subjects
  TO fn_services_safeguarding;

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION services.safeguarding_report_precheck(uuid, bytea, uuid, text, uuid),
  services.issue_report_receipt(uuid, uuid, bytea, bytea),
  services.report_receipt_case(uuid, bytea, bytea),
  services.record_unverified_subject(uuid, uuid, bytea, uuid),
  services.officer_case_unverified_subject(uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION services.safeguarding_report_precheck(uuid, bytea, uuid, text, uuid),
  services.issue_report_receipt(uuid, uuid, bytea, bytea),
  services.report_receipt_case(uuid, bytea, bytea),
  services.record_unverified_subject(uuid, uuid, bytea, uuid),
  services.officer_case_unverified_subject(uuid, uuid)
  TO app_api;

REVOKE ALL ON FUNCTION
  services.lead_case_v2(uuid),
  services.officer_eligible_v2(services.tickets, uuid, bytea, integer),
  services.case_officer_candidates_v2(uuid),
  services.eligible_case_officers_v2(uuid, uuid[], bytea[], integer, uuid),
  services.grant_safeguarding_case_v2(uuid, uuid, text, bytea, integer, uuid),
  services.record_refused_assignment_v2(uuid, uuid),
  services.lead_safeguarding_cases_v2(integer, uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  services.case_officer_candidates_v2(uuid),
  services.eligible_case_officers_v2(uuid, uuid[], bytea[], integer, uuid),
  services.grant_safeguarding_case_v2(uuid, uuid, text, bytea, integer, uuid),
  services.record_refused_assignment_v2(uuid, uuid),
  services.lead_safeguarding_cases_v2(integer, uuid, uuid)
  TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA services TO fn_services_safeguarding;
ALTER FUNCTION services.safeguarding_report_precheck(uuid, bytea, uuid, text, uuid)
  OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.own_new_case(uuid, uuid, bytea) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.issue_report_receipt(uuid, uuid, bytea, bytea)
  OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.report_receipt_case(uuid, bytea, bytea) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.record_unverified_subject(uuid, uuid, bytea, uuid)
  OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.officer_case_unverified_subject(uuid, uuid) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.lead_case_v2(uuid) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.officer_eligible_v2(services.tickets, uuid, bytea, integer) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.case_officer_candidates_v2(uuid) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.eligible_case_officers_v2(uuid, uuid[], bytea[], integer, uuid) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.grant_safeguarding_case_v2(uuid, uuid, text, bytea, integer, uuid) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.record_refused_assignment_v2(uuid, uuid) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.lead_safeguarding_cases_v2(integer, uuid, uuid) OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.guard_unverified_subject_access() OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.guard_hardening_record_delete() OWNER TO fn_services_safeguarding;
ALTER FUNCTION services.guard_ticket_delete_unverified() OWNER TO fn_services_safeguarding;
REVOKE CREATE ON SCHEMA services FROM fn_services_safeguarding;
