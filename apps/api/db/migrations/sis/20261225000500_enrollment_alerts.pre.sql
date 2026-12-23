-- Telling staff that an accepted applicant could not be enrolled yet
-- (Milestone 1 task 28; owner decision 2026-12-24: "the handling
-- franchise's counsellor and HQ admissions get an in-app notice, without
-- the reason"; task 59 notifications; D9, D13).
--
-- sis.enrollment_alerts (kind T, on the recipient's tenant): one row per
-- application and recipient, so each is told once. Only fn_sis_enrollment
-- reads and writes it, through these definers:
-- - sis.raise_enrollment_alert(p_application_id) (app_api, app_worker),
--   for a caller related to the application only (the worker, the
--   applicant, staff of the handling tenant, all-tenant HQ): re-reads the
--   admissions facts (admissions.enrollment_facts(), key 33)
--   and raises alerts only while the application is accepted, has every
--   condition met and no enrollment: waiting on a check or a
--   duplicate-person review, or refused by the enrollment gate. A normal
--   wait (not accepted, a condition pending) raises nothing. The recipients
--   come from core.enrollment_alert_recipients() (20261225000450), never
--   the applicant or a person HQ linked to them. Codes and ids only: the
--   row keeps no reason.
-- - sis.pending_enrollment_alerts(p_limit) and
--   sis.mark_enrollment_alert_published(p_alert_id) (app_worker): the
--   worker publishes each alert as a core outbox event on its tenant in a
--   core transaction (D9; sis has no outbox), as admissions publishes its
--   applicant notices.
-- - sis.enrollment_alert(p_alert_id) (app_worker): the notification job's
--   re-read, in the alert's tenant only, with whether the recipient still
--   holds the code.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_sis_enrollment (D3), executable only as FUNCTION_GRANTS lists; the table's only grants are its owner's

CREATE TABLE sis.enrollment_alerts (
  -- The recipient's tenant: the handling franchise for a counsellor, HQ for
  -- an admissions officer.
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- The accepted application (admissions.applications, loose) and its
  -- handling tenant and number (for the message), copied at raising.
  application_id uuid NOT NULL,
  handling_tenant_id uuid NOT NULL,
  application_number text NOT NULL
    CONSTRAINT enrollment_alerts_number_format CHECK (application_number ~ '^A[0-9]{4}-[0-9]{7,}$'),
  recipient_person_id uuid NOT NULL,
  audience text NOT NULL CONSTRAINT enrollment_alerts_audience_known
    CHECK (audience IN ('franchise', 'hq')),
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT enrollment_alerts_once UNIQUE (tenant_id, application_id, recipient_person_id)
);
COMMENT ON TABLE sis.enrollment_alerts IS
  'Staff told that an accepted applicant is not enrolled yet, once per application and recipient, without the reason (task 28).';
COMMENT ON COLUMN sis.enrollment_alerts.tenant_id IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_alerts.id IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_alerts.application_id IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_alerts.handling_tenant_id IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_alerts.application_number IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_alerts.recipient_person_id IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_alerts.audience IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_alerts.published_at IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_alerts.created_at IS 'class=internal';
CREATE INDEX enrollment_alerts_pending_idx ON sis.enrollment_alerts (tenant_id, created_at)
  WHERE published_at IS NULL;

ALTER TABLE sis.enrollment_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE sis.enrollment_alerts FORCE ROW LEVEL SECURITY;
CREATE POLICY enrollment_select ON sis.enrollment_alerts FOR SELECT TO fn_sis_enrollment
  USING (true);
CREATE POLICY enrollment_insert ON sis.enrollment_alerts FOR INSERT TO fn_sis_enrollment
  WITH CHECK (published_at IS NULL);
CREATE POLICY enrollment_update ON sis.enrollment_alerts FOR UPDATE TO fn_sis_enrollment
  USING (published_at IS NULL) WITH CHECK (published_at IS NOT NULL);
GRANT SELECT, INSERT, UPDATE (published_at) ON sis.enrollment_alerts TO fn_sis_enrollment;

CREATE FUNCTION sis.raise_enrollment_alert(p_application_id uuid) RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_facts record;
  v_me uuid := app.person_id();
BEGIN
  SELECT f.* INTO v_facts FROM admissions.enrollment_facts(p_application_id) f;
  IF NOT FOUND OR v_facts.application_number IS NULL THEN
    RETURN;
  END IF;
  -- Only a caller related to the application raises its alerts: the
  -- worker, the applicant, staff of the handling tenant, or HQ with
  -- all-tenant scope (security review of the owner decision).
  -- Each term is true or false, never NULL (a NULL would skip the RETURN).
  IF NOT COALESCE((v_me IS NULL AND SESSION_USER = 'app_worker')
                  OR (v_me IS NOT NULL AND v_me = v_facts.person_id)
                  OR v_facts.handling_tenant_id = ANY (COALESCE(app.tenant_ids(), '{}'::uuid[]))
                  OR app.scope_all(), false) THEN
    RETURN;
  END IF;
  -- A normal wait tells nobody. A ready application (no waiting code)
  -- passes: the definer cannot see a gate refusal, which the API reports
  -- after the gate refused (an alert says only "not enrolled yet").
  IF v_facts.waiting_code IS NOT NULL
     AND v_facts.waiting_code IN ('not_accepted', 'conditions_not_met') THEN
    RETURN;
  END IF;
  PERFORM 1 FROM sis.program_enrollments e WHERE e.application_id = p_application_id;
  IF FOUND THEN
    RETURN;
  END IF;
  -- Never the applicant themself, or a person HQ linked to them, as a
  -- recipient: staff who applied learn nothing about their own hold.
  INSERT INTO sis.enrollment_alerts (tenant_id, application_id, handling_tenant_id,
                                     application_number, recipient_person_id, audience)
  SELECT r.tenant_id, p_application_id, v_facts.handling_tenant_id, v_facts.application_number,
         r.person_id, CASE WHEN r.tenant_id = app.hq_tenant_id() THEN 'hq' ELSE 'franchise' END
    FROM core.enrollment_alert_recipients(v_facts.handling_tenant_id) r
   WHERE r.person_id <> v_facts.person_id
     AND NOT r.person_id = ANY (v_facts.linked_person_ids)
  ON CONFLICT ON CONSTRAINT enrollment_alerts_once DO NOTHING;
END
$fn$;
COMMENT ON FUNCTION sis.raise_enrollment_alert(uuid) IS
  'Tells the handling franchise''s counsellors and HQ''s admissions officers, once each, that an accepted applicant is not enrolled yet (task 28).';

CREATE FUNCTION sis.pending_enrollment_alerts(p_limit integer)
  RETURNS TABLE (alert_id uuid, tenant_id uuid, audience text)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT a.id, a.tenant_id, a.audience FROM sis.enrollment_alerts a
   WHERE a.published_at IS NULL
   ORDER BY a.created_at, a.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 0), 0), 500)
$fn$;
COMMENT ON FUNCTION sis.pending_enrollment_alerts(integer) IS
  'The enrollment alerts still to publish, oldest first (task 28 worker).';

CREATE FUNCTION sis.mark_enrollment_alert_published(p_alert_id uuid) RETURNS void
  LANGUAGE sql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  UPDATE sis.enrollment_alerts a SET published_at = pg_catalog.now()
   WHERE a.id = p_alert_id AND a.published_at IS NULL
$fn$;
COMMENT ON FUNCTION sis.mark_enrollment_alert_published(uuid) IS
  'Marks an enrollment alert published after its core outbox event (task 28 worker).';

CREATE FUNCTION sis.enrollment_alert(p_alert_id uuid)
  RETURNS TABLE (alert_id uuid, tenant_id uuid, recipient_person_id uuid, audience text,
                 application_number text, recipient_current boolean)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT a.id, a.tenant_id, a.recipient_person_id, a.audience, a.application_number,
         EXISTS (SELECT 1 FROM core.enrollment_alert_recipients(a.handling_tenant_id) r
                  WHERE r.tenant_id = a.tenant_id AND r.person_id = a.recipient_person_id)
         -- An alert published after the enrollment happened is no longer true.
         AND NOT EXISTS (SELECT 1 FROM sis.program_enrollments e
                          WHERE e.application_id = a.application_id)
    FROM sis.enrollment_alerts a
   WHERE a.id = p_alert_id AND a.tenant_id = ANY (app.tenant_ids())
$fn$;
COMMENT ON FUNCTION sis.enrollment_alert(uuid) IS
  'One enrollment alert for its notification job, on the alert''s tenant only (task 28).';

REVOKE ALL ON FUNCTION sis.raise_enrollment_alert(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.pending_enrollment_alerts(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.mark_enrollment_alert_published(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.enrollment_alert(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.raise_enrollment_alert(uuid) TO app_api, app_worker;
GRANT EXECUTE ON FUNCTION sis.pending_enrollment_alerts(integer),
  sis.mark_enrollment_alert_published(uuid), sis.enrollment_alert(uuid) TO app_worker;

GRANT CREATE ON SCHEMA sis TO fn_sis_enrollment;
ALTER FUNCTION sis.raise_enrollment_alert(uuid) OWNER TO fn_sis_enrollment;
ALTER FUNCTION sis.pending_enrollment_alerts(integer) OWNER TO fn_sis_enrollment;
ALTER FUNCTION sis.mark_enrollment_alert_published(uuid) OWNER TO fn_sis_enrollment;
ALTER FUNCTION sis.enrollment_alert(uuid) OWNER TO fn_sis_enrollment;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_enrollment;
