-- Consent events and the current-consent view (database design D14; data
-- model 2.3 `consent_events`; SRS OPS-02, CMS-ADM-02, REG-04; ISO/IEC TS
-- 27560 structure; Milestone 1 task 23). A consent record is an append-only
-- fact: who agreed (the subject: a person, or a franchise lead before any
-- person exists), to which purpose, after which notice version was shown,
-- how (web, paper, API, recorded verbally), when, and which staff member
-- captured it. A withdrawal is a new event, never an edit; the current
-- state is the latest event per subject, purpose and subject reference
-- (privacy.current_consents).
--
-- Task 23 writes the first events: a franchise lead's consent to be
-- contacted (subject_type = 'lead'), in the same transaction as the lead,
-- because a lead without its consent record must never exist (OPS-02;
-- decision log 2026-12-22, the admissions-privacy transaction). Guardian
-- consent, evidence files and receipts are columns now and are used by the
-- tasks that need them (REG-04, LMS-CLASS-02).
--
-- The insert guard checks what the database can check: the notice version
-- is published, already in effect, and lists the purpose; the purpose
-- needs consent; the capturing person is the signed-in person. The table
-- is kind T: each event belongs to the tenant that captured it.
--
-- Squawk: no integer columns here; nothing to ignore.
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: nothing here names the audit schema; the text gate reads the BEFORE UPDATE OR DELETE and TRUNCATE trigger clauses and the trigger function's assignments as unqualified DML in a file whose functions set search_path; every table is schema-qualified
-- migration-safety: allow GRANT -- reason: exact grants of the RLS manifest entry: app_api reads in its tenant scope and inserts the declared columns; app_api_hq reads with all-tenant scope; no UPDATE or DELETE for anyone (append-only, D8)

CREATE TABLE privacy.consent_events (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  subject_type text NOT NULL,
  -- Loose references (D9): a core.persons id or an admissions.leads id.
  subject_id uuid NOT NULL,
  purpose_code text NOT NULL REFERENCES privacy.purposes (code),
  notice_version_id uuid NOT NULL REFERENCES privacy.notice_versions (id),
  action text NOT NULL,
  method text NOT NULL,
  -- A guardian who agreed for a minor (REG-04), and the guardianship row
  -- (core.guardianships, loose); both NULL when the subject agreed.
  given_by_person_id uuid,
  guardianship_id uuid,
  -- The signed-in person who recorded the event; set by the insert guard.
  captured_by uuid NOT NULL,
  -- A scanned paper form or a recording (core.files, loose).
  evidence_file_id uuid,
  -- What the consent is about, when narrower than the subject (for
  -- example one recording); NULL means the subject as a whole.
  subject_ref_type text,
  subject_ref_id uuid,
  -- The copy given to the person (core.files, loose).
  receipt_file_id uuid,
  occurred_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT consent_events_subject_type_known CHECK (subject_type IN ('person', 'lead')),
  -- A franchise lead consents only to being contacted (OPS-02; security
  -- review of task 23): no caller records a lead's consent under another
  -- purpose.
  CONSTRAINT consent_events_lead_purpose
    CHECK (subject_type <> 'lead' OR purpose_code = 'recruitment_contact'),
  CONSTRAINT consent_events_action_known
    CHECK (action IN ('given', 'withdrawn', 'renewed', 'refused', 'expired')),
  CONSTRAINT consent_events_method_known
    CHECK (method IN ('web', 'paper', 'api', 'recorded_verbal')),
  CONSTRAINT consent_events_guardian_pair
    CHECK (given_by_person_id IS NOT NULL OR guardianship_id IS NULL),
  CONSTRAINT consent_events_subject_ref_pair CHECK ((subject_ref_type IS NULL) = (subject_ref_id IS NULL)),
  CONSTRAINT consent_events_subject_ref_type_format
    CHECK (subject_ref_type ~ '^[a-z][a-z0-9_.]{0,63}$'),
  CONSTRAINT consent_events_occurred_at_range CHECK (
    pg_catalog.isfinite(occurred_at)
    AND occurred_at BETWEEN '2000-01-01T00:00:00Z' AND '2200-01-01T00:00:00Z')
);
COMMENT ON TABLE privacy.consent_events IS
  'Append-only consent events per subject, purpose and notice version (ISO/IEC TS 27560; D14, OPS-02).';
COMMENT ON COLUMN privacy.consent_events.tenant_id IS 'class=internal';
COMMENT ON COLUMN privacy.consent_events.id IS 'class=internal';
COMMENT ON COLUMN privacy.consent_events.subject_type IS 'class=internal';
COMMENT ON COLUMN privacy.consent_events.subject_id IS 'class=internal';
COMMENT ON COLUMN privacy.consent_events.purpose_code IS 'class=internal';
COMMENT ON COLUMN privacy.consent_events.notice_version_id IS 'class=internal';
COMMENT ON COLUMN privacy.consent_events.action IS 'class=internal';
COMMENT ON COLUMN privacy.consent_events.method IS 'class=internal';
COMMENT ON COLUMN privacy.consent_events.given_by_person_id IS 'class=internal';
COMMENT ON COLUMN privacy.consent_events.guardianship_id IS 'class=internal';
COMMENT ON COLUMN privacy.consent_events.captured_by IS 'class=internal';
COMMENT ON COLUMN privacy.consent_events.evidence_file_id IS 'class=internal';
COMMENT ON COLUMN privacy.consent_events.subject_ref_type IS 'class=internal';
COMMENT ON COLUMN privacy.consent_events.subject_ref_id IS 'class=internal';
COMMENT ON COLUMN privacy.consent_events.receipt_file_id IS 'class=internal';
COMMENT ON COLUMN privacy.consent_events.occurred_at IS 'class=internal';

-- The current state of one subject's consents (data model 2.3).
CREATE INDEX consent_events_subject_idx
  ON privacy.consent_events (tenant_id, subject_id, purpose_code, occurred_at DESC);

-- What the database can check on insert (OPS-02, CMS-ADM-02): the notice
-- version shown is published, in effect today and explains this purpose;
-- the purpose is one that needs consent; the capturing person is the
-- signed-in person, never a value from the caller.
CREATE FUNCTION privacy.check_consent_event_insert() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'privacy.consent_needs_person: a consent event is recorded by a signed-in person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.captured_by := v_me;
  NEW.occurred_at := pg_catalog.now();
  IF NOT EXISTS (
    SELECT 1
      FROM privacy.notice_versions v
      JOIN privacy.notice_version_purposes p ON p.notice_version_id = v.id
      JOIN privacy.purposes u ON u.code = p.purpose_code
     WHERE v.id = NEW.notice_version_id
       AND p.purpose_code = NEW.purpose_code
       AND v.status = 'published'
       AND v.effective_from <= CURRENT_DATE
       AND u.requires_consent
  ) THEN
    RAISE EXCEPTION 'privacy.notice_not_valid: the notice version is not published, not in effect or does not cover the purpose'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION privacy.check_consent_event_insert() IS
  'Consent insert guard: published notice in effect for the purpose; captured by the signed-in person (task 23).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION privacy.check_consent_event_insert() FROM PUBLIC;
CREATE TRIGGER check_insert BEFORE INSERT ON privacy.consent_events
  FOR EACH ROW EXECUTE FUNCTION privacy.check_consent_event_insert();

-- Append-only (D8): a correction or withdrawal is a new event.
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON privacy.consent_events
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON privacy.consent_events
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

ALTER TABLE privacy.consent_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE privacy.consent_events FORCE ROW LEVEL SECURITY;
CREATE POLICY t_select ON privacy.consent_events FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY t_insert ON privacy.consent_events FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_select ON privacy.consent_events FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));

GRANT SELECT ON privacy.consent_events TO app_api, app_api_hq;
-- Column-level INSERT of what the lead path writes only (least privilege,
-- security review of task 23); the guardian, evidence, receipt and
-- subject-reference columns get their grant with the task that writes them.
-- id, captured_by and occurred_at are set by the defaults and the guard.
GRANT INSERT (tenant_id, subject_type, subject_id, purpose_code, notice_version_id, action,
              method)
  ON privacy.consent_events TO app_api;

-- The current consent per subject, purpose and subject reference: the
-- latest event (data model 2.3). security_invoker, so the caller's RLS
-- applies (D3).
CREATE VIEW privacy.current_consents WITH (security_invoker = true) AS
  SELECT DISTINCT ON (e.tenant_id, e.subject_type, e.subject_id, e.purpose_code,
                      e.subject_ref_type, e.subject_ref_id)
         e.tenant_id, e.subject_type, e.subject_id, e.purpose_code, e.subject_ref_type,
         e.subject_ref_id, e.action, e.method, e.notice_version_id, e.id AS event_id,
         e.occurred_at
    FROM privacy.consent_events e
   ORDER BY e.tenant_id, e.subject_type, e.subject_id, e.purpose_code, e.subject_ref_type,
            e.subject_ref_id, e.occurred_at DESC, e.id DESC;
COMMENT ON VIEW privacy.current_consents IS
  'The latest consent event per subject, purpose and subject reference (data model 2.3).';
GRANT SELECT ON privacy.current_consents TO app_api, app_api_hq;
