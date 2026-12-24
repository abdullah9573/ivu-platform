-- HQ admissions hears before an intake's enrollment window closes on an
-- accepted applicant who is still held (Milestone 1 task 28c; owner
-- decision 2026-12-24 on duplicates, the alert the task 28 decision log
-- proposed; CMS-ADM-05; task 59 notifications; D9, D13).
--
-- An accepted application that stays held (a check not passed, a
-- duplicate-person review, or a refusal of the enrollment gate: every held
-- accepted applicant, standing-authority default pending the owner) may
-- miss its intake. The window closes at the intake session's add deadline
-- (task 29 key dates, sis.session_dates; the standing-authority default
-- pending the owner), or at the end of the session's last day when none is
-- set. HQ's admissions officers get one alert per application when the
-- window closes within the alert days of the setting in force (default 14),
-- naming the application number and the days left, never the reason.
--
-- - sis.enrollment_window_settings (kind G): the alert days, versioned by
--   effective date; a new value is a new row (reviewed migration).
-- - sis.enrollment_window_alerts (kind T on the HQ tenant): one row per
--   application and recipient, so each is told once; only fn_sis_enrollment
--   reads and writes it, through these definers:
--   - sis.raise_enrollment_window_alert(p_application_id) (app_worker
--     only): re-reads the admissions facts (admissions.enrollment_facts(),
--     key 33) and raises alerts only while the application is accepted with
--     every condition met, has no enrollment, and its window closes within
--     the alert days but has not closed;
--   - sis.pending_enrollment_window_alerts(p_limit) and
--     sis.mark_enrollment_window_alert_published(p_alert_id) (app_worker):
--     the worker publishes each as a core outbox event on HQ (D9);
--   - sis.enrollment_window_alert(p_alert_id) (app_worker): the
--     notification job's re-read: the recipient still holds the code, the
--     application is still accepted, held and not enrolled, and its window
--     still closes when the alert said and has not closed.
--
-- Squawk: days are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: nothing here names the audit schema (the text gate reads the setting's BEFORE UPDATE OR DELETE and TRUNCATE guard clauses as unqualified DML; every table is schema-qualified); definers owned by the NOLOGIN fn_sis_enrollment (D3), executable only as FUNCTION_GRANTS lists; the alert table's only grants are its owner's; app roles read the setting

CREATE TABLE sis.enrollment_window_settings (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  -- Days before an intake's enrollment window closes (its add deadline,
  -- else its session's end) that HQ admissions is told.
  alert_days integer NOT NULL CONSTRAINT enrollment_window_settings_days_range
    CHECK (alert_days BETWEEN 1 AND 120),
  effective_from timestamptz NOT NULL CONSTRAINT enrollment_window_settings_effective_range CHECK (
    pg_catalog.isfinite(effective_from)
    AND effective_from BETWEEN '2000-01-01T00:00:00Z' AND '2200-01-01T00:00:00Z'),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT enrollment_window_settings_effective_unique UNIQUE (effective_from)
);
COMMENT ON TABLE sis.enrollment_window_settings IS
  'Versioned days before an intake''s enrollment window closes (its add deadline, else its session''s end) that HQ admissions hears of held accepted applicants (task 28c).';
COMMENT ON COLUMN sis.enrollment_window_settings.id IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_window_settings.alert_days IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_window_settings.effective_from IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_window_settings.created_at IS 'class=internal';
-- The owner's default (decision 2026-12-24).
INSERT INTO sis.enrollment_window_settings (alert_days, effective_from)
VALUES (14, '2026-01-01T00:00:00Z');
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON sis.enrollment_window_settings
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sis.enrollment_window_settings
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

CREATE TABLE sis.enrollment_window_alerts (
  -- Always HQ: only HQ's admissions officers are told.
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  application_id uuid NOT NULL,
  handling_tenant_id uuid NOT NULL,
  application_number text NOT NULL CONSTRAINT enrollment_window_alerts_number_format
    CHECK (application_number ~ '^A[0-9]{4}-[0-9]{7,}$'),
  -- When the window closes (the add deadline, else the session's end), for
  -- the days left and the pre-send re-check.
  window_closes_at timestamptz NOT NULL,
  recipient_person_id uuid NOT NULL,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT enrollment_window_alerts_hq_only CHECK (tenant_id = app.hq_tenant_id()),
  -- Once per application, officer and window: a window moved later is a
  -- new window and alerts again.
  CONSTRAINT enrollment_window_alerts_once
    UNIQUE (tenant_id, application_id, recipient_person_id, window_closes_at)
);
COMMENT ON TABLE sis.enrollment_window_alerts IS
  'HQ admissions told once per application and officer that a held accepted applicant''s intake closes soon (task 28c).';
COMMENT ON COLUMN sis.enrollment_window_alerts.tenant_id IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_window_alerts.id IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_window_alerts.application_id IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_window_alerts.handling_tenant_id IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_window_alerts.application_number IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_window_alerts.window_closes_at IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_window_alerts.recipient_person_id IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_window_alerts.published_at IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_window_alerts.created_at IS 'class=internal';
CREATE INDEX enrollment_window_alerts_pending_idx ON sis.enrollment_window_alerts
  (tenant_id, created_at) WHERE published_at IS NULL;

ALTER TABLE sis.enrollment_window_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE sis.enrollment_window_alerts FORCE ROW LEVEL SECURITY;
CREATE POLICY enrollment_select ON sis.enrollment_window_alerts FOR SELECT
  TO fn_sis_enrollment USING (true);
CREATE POLICY enrollment_insert ON sis.enrollment_window_alerts FOR INSERT
  TO fn_sis_enrollment WITH CHECK (published_at IS NULL);
CREATE POLICY enrollment_update ON sis.enrollment_window_alerts FOR UPDATE
  TO fn_sis_enrollment USING (published_at IS NULL) WITH CHECK (published_at IS NOT NULL);
GRANT SELECT ON sis.enrollment_window_settings TO app_api, app_api_hq, fn_sis_enrollment;
GRANT SELECT (session_id, kind, at) ON sis.session_dates TO fn_sis_enrollment;

-- When an intake's enrollment window closes: its session's add deadline,
-- else the end of the session's last day in the session's zone.
CREATE FUNCTION sis.enrollment_window_closes_at(p_intake_id uuid) RETURNS timestamptz
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT COALESCE(
                   (SELECT d.at FROM sis.session_dates d
                     WHERE d.session_id = s.id AND d.kind = 'add_deadline'),
                   (s.ends_on + 1)::timestamp AT TIME ZONE s.timezone)
            FROM sis.intakes i JOIN sis.academic_sessions s ON s.id = i.session_id
           WHERE i.id = p_intake_id);
COMMENT ON FUNCTION sis.enrollment_window_closes_at(uuid) IS
  'When an intake''s enrollment window closes: its add deadline, else its session''s end (task 28c); for fn_sis_enrollment only.';

-- Whether an application is still held, accepted and not enrolled (the
-- admissions facts, key 33), for the raise and the pre-send re-check.
CREATE FUNCTION sis.enrollment_still_held(p_application_id uuid)
  RETURNS TABLE (person_id uuid, handling_tenant_id uuid, intake_id uuid,
                 application_number text, linked_person_ids uuid[])
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_facts record;
BEGIN
  SELECT f.* INTO v_facts FROM admissions.enrollment_facts(p_application_id) f;
  -- Not accepted any more, or a condition pending: nobody is told. A ready
  -- application (no waiting code) passes: the gate refused it (the sweep
  -- calls this only for a held outcome).
  IF NOT FOUND OR v_facts.application_number IS NULL
     OR v_facts.waiting_code IN ('not_accepted', 'conditions_not_met') THEN
    RETURN;
  END IF;
  PERFORM 1 FROM sis.program_enrollments e WHERE e.application_id = p_application_id;
  IF FOUND THEN
    RETURN;
  END IF;
  RETURN QUERY SELECT v_facts.person_id, v_facts.handling_tenant_id, v_facts.intake_id,
                      v_facts.application_number,
                      COALESCE(v_facts.linked_person_ids, '{}'::uuid[]);
END
$fn$;
COMMENT ON FUNCTION sis.enrollment_still_held(uuid) IS
  'An accepted application still held and not enrolled, with its facts (task 28c); for fn_sis_enrollment only.';
GRANT SELECT, INSERT, UPDATE (published_at) ON sis.enrollment_window_alerts TO fn_sis_enrollment;

CREATE FUNCTION sis.raise_enrollment_window_alert(p_application_id uuid) RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_held record;
  v_closes timestamptz;
  v_days integer;
  v_count integer;
BEGIN
  -- The worker only: the sweep that would enroll it is the worker's.
  IF NOT COALESCE(app.person_id() IS NULL AND SESSION_USER = 'app_worker', false) THEN
    RETURN 0;
  END IF;
  SELECT h.* INTO v_held FROM sis.enrollment_still_held(p_application_id) h;
  IF NOT FOUND THEN
    RETURN 0;
  END IF;
  v_closes := sis.enrollment_window_closes_at(v_held.intake_id);
  SELECT w.alert_days INTO v_days FROM sis.enrollment_window_settings w
   WHERE w.effective_from <= pg_catalog.now() ORDER BY w.effective_from DESC LIMIT 1;
  IF v_closes IS NULL OR v_days IS NULL OR v_closes <= pg_catalog.now()
     OR v_closes > pg_catalog.now() + pg_catalog.make_interval(days => v_days) THEN
    RETURN 0;
  END IF;
  -- HQ's admissions officers only; never the applicant or a person HQ
  -- linked to them.
  INSERT INTO sis.enrollment_window_alerts (tenant_id, application_id, handling_tenant_id,
                                            application_number, window_closes_at,
                                            recipient_person_id)
  SELECT app.hq_tenant_id(), p_application_id, v_held.handling_tenant_id,
         v_held.application_number, v_closes, r.person_id
    FROM core.enrollment_alert_recipients(v_held.handling_tenant_id) r
   WHERE r.tenant_id = app.hq_tenant_id()
     AND r.person_id <> v_held.person_id
     AND NOT r.person_id = ANY (v_held.linked_person_ids)
  ON CONFLICT ON CONSTRAINT enrollment_window_alerts_once DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END
$fn$;
COMMENT ON FUNCTION sis.raise_enrollment_window_alert(uuid) IS
  'Tells HQ''s admissions officers once that a held accepted applicant''s intake closes within the alert days (task 28c); for the worker.';

CREATE FUNCTION sis.pending_enrollment_window_alerts(p_limit integer)
  RETURNS TABLE (alert_id uuid)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT a.id FROM sis.enrollment_window_alerts a
   WHERE a.published_at IS NULL
   ORDER BY a.created_at, a.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 0), 0), 500)
$fn$;
COMMENT ON FUNCTION sis.pending_enrollment_window_alerts(integer) IS
  'The window alerts still to publish, oldest first (task 28c worker).';

CREATE FUNCTION sis.mark_enrollment_window_alert_published(p_alert_id uuid) RETURNS void
  LANGUAGE sql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  UPDATE sis.enrollment_window_alerts a SET published_at = pg_catalog.now()
   WHERE a.id = p_alert_id AND a.published_at IS NULL
$fn$;
COMMENT ON FUNCTION sis.mark_enrollment_window_alert_published(uuid) IS
  'Marks a window alert published after its core outbox event (task 28c worker).';

CREATE FUNCTION sis.enrollment_window_alert(p_alert_id uuid)
  RETURNS TABLE (alert_id uuid, tenant_id uuid, recipient_person_id uuid,
                 application_number text, days_left integer, recipient_current boolean)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_alert record;
  v_held record;
  v_current boolean;
BEGIN
  SELECT a.* INTO v_alert FROM sis.enrollment_window_alerts a
   WHERE a.id = p_alert_id AND a.tenant_id = ANY (app.tenant_ids());
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- The pre-send re-check: the recipient still holds the code and is not
  -- the applicant or linked to them, the
  -- application is still accepted, held and not enrolled, and its window
  -- still closes when the alert said and has not closed.
  SELECT h.* INTO v_held FROM sis.enrollment_still_held(v_alert.application_id) h;
  v_current := FOUND
    -- Never the applicant or a person linked to them since the raise.
    AND v_alert.recipient_person_id <> v_held.person_id
    AND NOT v_alert.recipient_person_id = ANY (v_held.linked_person_ids)
    AND EXISTS (SELECT 1 FROM core.enrollment_alert_recipients(v_alert.handling_tenant_id) r
                 WHERE r.tenant_id = v_alert.tenant_id AND r.person_id = v_alert.recipient_person_id)
    AND sis.enrollment_window_closes_at(v_held.intake_id) IS NOT DISTINCT FROM v_alert.window_closes_at
    AND v_alert.window_closes_at > pg_catalog.now();
  RETURN QUERY SELECT v_alert.id, v_alert.tenant_id, v_alert.recipient_person_id,
                      v_alert.application_number,
                      GREATEST(pg_catalog.ceil(pg_catalog.date_part(
                        'epoch', v_alert.window_closes_at - pg_catalog.now()) / 86400), 0)::integer,
                      COALESCE(v_current, false);
END
$fn$;
COMMENT ON FUNCTION sis.enrollment_window_alert(uuid) IS
  'One window alert for its notification job, on HQ only (task 28c).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION sis.enrollment_window_closes_at(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.enrollment_still_held(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.raise_enrollment_window_alert(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.pending_enrollment_window_alerts(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.mark_enrollment_window_alert_published(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION sis.enrollment_window_alert(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sis.raise_enrollment_window_alert(uuid),
  sis.pending_enrollment_window_alerts(integer), sis.mark_enrollment_window_alert_published(uuid),
  sis.enrollment_window_alert(uuid) TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_enrollment;
ALTER FUNCTION sis.enrollment_window_closes_at(uuid) OWNER TO fn_sis_enrollment;
ALTER FUNCTION sis.enrollment_still_held(uuid) OWNER TO fn_sis_enrollment;
ALTER FUNCTION sis.raise_enrollment_window_alert(uuid) OWNER TO fn_sis_enrollment;
ALTER FUNCTION sis.pending_enrollment_window_alerts(integer) OWNER TO fn_sis_enrollment;
ALTER FUNCTION sis.mark_enrollment_window_alert_published(uuid) OWNER TO fn_sis_enrollment;
ALTER FUNCTION sis.enrollment_window_alert(uuid) OWNER TO fn_sis_enrollment;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_enrollment;
