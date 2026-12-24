-- Course enrollments, section memberships, waitlist entries, enrollment
-- overrides and holds (Milestone 1 task 29; SRS CMS-SIS-03 "enroll,
-- add, remove, withdraw, defer, repeat ... under configurable deadlines; reject
-- unmet prerequisite and preserve approved override", OPS-06, FINF-07,
-- FMS-08, REG-06; data model 2.7; database design D2 kind S, D4, D8;
-- decision log 2026-12-24, task 29).
--
-- HQ owns the academic record (FMS-09, OPS-06, HEF-04): every table here but
-- the hold types is kind S, keyed by the student. App roles only read; every
-- row is written by the definers of 20261230400300 (owner fn_sis_courses),
-- which check the caller's registrar permission again, the session
-- deadlines, the curriculum rules and the capacities.
--
-- - sis.course_enrollments: a student's attempt at a course offering within
--   one program enrollment. delivering_tenant_id is history (D4: the tenant
--   that delivered it, never updated). At most one active enrollment per
--   offering and per course of a program enrollment; attempts are numbered
--   per course, and only attempts that count (enrolled, withdrawn,
--   completed) take a number: a removal or a deferral is no attempt.
-- - sis.section_memberships: the section of a course enrollment over time;
--   a section change is not a new attempt.
-- - sis.waitlist_entries: a place in the queue of a full offering; the
--   position is the order of requested_at, never stored.
-- - sis.enrollment_overrides: an approved exception for one offering
--   (unmet requisites, or an add after the add deadline), with its approver
--   and reason code, kept for good (CMS-SIS-03 "preserve approved
--   override"); append-only.
-- - sis.external_credits: approved transfer credit and prior learning of
--   task 56, copied into the record (CMS-ADM-06, HEF-02); append-only.
-- - sis.hold_types (kind G) and sis.holds: holds never block access to
--   earned records, an unofficial transcript, results or learning (FINF-07,
--   owner decision 2026-12-21). Only a manual registrar type may withhold an
--   official transcript or an award, with a reason code and audit; nothing
--   here reads a hold to refuse a step.
--
-- Squawk: attempt numbers and row versions are small bounded integers, not
-- keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow GRANT, AUDIT_SCHEMA -- reason: nothing here names the audit schema (the text gate reads the guard triggers' BEFORE UPDATE OR DELETE and TRUNCATE clauses as unqualified DML in a file whose functions set search_path; every table is schema-qualified); exact grants of the RLS manifest entries (app roles read under the academic policy; the NOLOGIN fn_sis_courses writes through its definers)

-- ---------------------------------------------------------------------------
-- hold_types (kind G lookup)
-- ---------------------------------------------------------------------------

CREATE TABLE sis.hold_types (
  code text PRIMARY KEY CONSTRAINT hold_types_code_format CHECK (code ~ '^[a-z][a-z0-9_]{0,39}$'),
  label text NOT NULL CONSTRAINT hold_types_label_shape
    CHECK (char_length(label) BETWEEN 1 AND 200 AND label !~ '[[:cntrl:]]'),
  -- Placed only by hand by the HQ registrar, with a reason code and audit.
  manual_only boolean NOT NULL,
  -- Withholds the official transcript (never the unofficial one) or the
  -- award, and only on a manual registrar type (owner decision 2026-12-21).
  withholds_official_transcript boolean NOT NULL DEFAULT false,
  withholds_award boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT hold_types_withholding_manual
    CHECK (manual_only OR NOT (withholds_official_transcript OR withholds_award))
);
COMMENT ON TABLE sis.hold_types IS
  'Hold types: no hold blocks earned records, results or learning; only a manual registrar type withholds an official transcript or award (FINF-07; task 29).';
COMMENT ON COLUMN sis.hold_types.code IS 'class=public';
COMMENT ON COLUMN sis.hold_types.label IS 'class=public';
COMMENT ON COLUMN sis.hold_types.manual_only IS 'class=public';
COMMENT ON COLUMN sis.hold_types.withholds_official_transcript IS 'class=public';
COMMENT ON COLUMN sis.hold_types.withholds_award IS 'class=public';
COMMENT ON COLUMN sis.hold_types.created_at IS 'class=internal';

INSERT INTO sis.hold_types (code, label, manual_only, withholds_official_transcript, withholds_award)
VALUES
  ('registrar_transcript_withholding', 'Registrar withholding of the official transcript', true,
   true, false),
  ('registrar_award_withholding', 'Registrar withholding of the award', true, false, true),
  ('finance_overdue', 'Overdue balance (information only)', false, false, false),
  ('documents_outstanding', 'Documents outstanding (information only)', false, false, false);

-- ---------------------------------------------------------------------------
-- enrollment_overrides (kind S, append-only)
-- ---------------------------------------------------------------------------

CREATE TABLE sis.enrollment_overrides (
  id uuid NOT NULL DEFAULT app.uuidv7(),
  student_id uuid NOT NULL,
  program_enrollment_id uuid NOT NULL,
  course_offering_id uuid NOT NULL REFERENCES sis.course_offerings (id),
  -- requisites: unmet prerequisite, corequisite or antirequisite rules;
  -- late_add: an add after the add deadline, before drop_deadline.
  kind text NOT NULL CONSTRAINT enrollment_overrides_kind_known
    CHECK (kind IN ('requisites', 'late_add')),
  -- A code, never free text: it sits next to a student id in the audit log.
  reason_code text NOT NULL CONSTRAINT enrollment_overrides_reason_known CHECK (reason_code IN (
    'prior_learning_evidenced', 'equivalent_study_completed', 'academic_board_approval',
    'late_admission', 'administrative_error', 'extenuating_circumstances')),
  approved_by uuid NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (id),
  CONSTRAINT enrollment_overrides_student_id_unique UNIQUE (student_id, id),
  -- One approval per offering and kind: the enrollment names it.
  CONSTRAINT enrollment_overrides_once UNIQUE (program_enrollment_id, course_offering_id, kind),
  CONSTRAINT enrollment_overrides_program_enrollment_fk FOREIGN KEY (student_id, program_enrollment_id)
    REFERENCES sis.program_enrollments (student_id, id)
);
COMMENT ON TABLE sis.enrollment_overrides IS
  'Approved exceptions to the requisite rules or the add deadline for one offering, with approver and reason (CMS-SIS-03; task 29); append-only.';
COMMENT ON COLUMN sis.enrollment_overrides.id IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_overrides.student_id IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_overrides.program_enrollment_id IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_overrides.course_offering_id IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_overrides.kind IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_overrides.reason_code IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_overrides.approved_by IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_overrides.approved_at IS 'class=internal';
COMMENT ON COLUMN sis.enrollment_overrides.created_at IS 'class=internal';
CREATE INDEX enrollment_overrides_offering_idx ON sis.enrollment_overrides (course_offering_id);

-- ---------------------------------------------------------------------------
-- course_enrollments (kind S)
-- ---------------------------------------------------------------------------

CREATE TABLE sis.course_enrollments (
  id uuid NOT NULL DEFAULT app.uuidv7(),
  student_id uuid NOT NULL,
  program_enrollment_id uuid NOT NULL,
  course_offering_id uuid NOT NULL REFERENCES sis.course_offerings (id),
  -- Copied from the offering at insert (loose, kind R curriculum, D9): the
  -- course the attempt counts for and the version whose rules applied.
  course_id uuid NOT NULL,
  course_version_id uuid NOT NULL,
  session_id uuid NOT NULL REFERENCES sis.academic_sessions (id),
  -- The tenant that delivered it: history, set at insert, never updated (D4).
  delivering_tenant_id uuid NOT NULL,
  -- Counted attempts of the course in this program enrollment, from 1.
  attempt_no integer NOT NULL CONSTRAINT course_enrollments_attempt_range
    CHECK (attempt_no BETWEEN 1 AND 10),
  -- Other bases come with the curriculum's grading bases.
  grading_basis text NOT NULL DEFAULT 'graded' CONSTRAINT course_enrollments_basis_known
    CHECK (grading_basis IN ('graded', 'pass_fail', 'audit', 'non_credit')),
  repeat_code text NOT NULL CONSTRAINT course_enrollments_repeat_known
    CHECK (repeat_code IN ('first', 'repeat', 'resit')),
  status text NOT NULL DEFAULT 'enrolled' CONSTRAINT course_enrollments_status_known
    CHECK (status IN ('enrolled', 'dropped', 'withdrawn', 'deferred', 'completed')),
  enrolled_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  ended_at timestamptz,
  -- The enrollment a deferral moved to (same course, a later session).
  deferred_to_id uuid,
  -- The approved overrides it was added under (CMS-SIS-03).
  requisites_override_id uuid,
  late_add_override_id uuid,
  -- The waitlist place it came from.
  waitlist_entry_id uuid,
  created_by uuid NOT NULL,
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT course_enrollments_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (id),
  CONSTRAINT course_enrollments_student_id_unique UNIQUE (student_id, id),
  CONSTRAINT course_enrollments_program_enrollment_fk FOREIGN KEY (student_id, program_enrollment_id)
    REFERENCES sis.program_enrollments (student_id, id),
  CONSTRAINT course_enrollments_requisites_override_fk FOREIGN KEY (student_id, requisites_override_id)
    REFERENCES sis.enrollment_overrides (student_id, id),
  CONSTRAINT course_enrollments_late_add_override_fk FOREIGN KEY (student_id, late_add_override_id)
    REFERENCES sis.enrollment_overrides (student_id, id),
  -- Checked at commit: a deferral ends the old attempt before it inserts
  -- the new one (one active enrollment per course), naming its id first.
  CONSTRAINT course_enrollments_deferred_to_fk FOREIGN KEY (student_id, deferred_to_id)
    REFERENCES sis.course_enrollments (student_id, id) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT course_enrollments_ended_pair CHECK ((status = 'enrolled') = (ended_at IS NULL)),
  CONSTRAINT course_enrollments_deferred_pair CHECK ((status = 'deferred') = (deferred_to_id IS NOT NULL)),
  CONSTRAINT course_enrollments_first_attempt CHECK ((repeat_code = 'first') = (attempt_no = 1))
);
COMMENT ON TABLE sis.course_enrollments IS
  'A student''s attempt at a course offering within a program enrollment (CMS-SIS-03; task 29); delivering_tenant_id is history.';
COMMENT ON COLUMN sis.course_enrollments.id IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.student_id IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.program_enrollment_id IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.course_offering_id IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.course_id IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.course_version_id IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.session_id IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.delivering_tenant_id IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.attempt_no IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.grading_basis IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.repeat_code IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.status IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.enrolled_at IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.ended_at IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.deferred_to_id IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.requisites_override_id IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.late_add_override_id IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.waitlist_entry_id IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.created_by IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.row_version IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.created_at IS 'class=internal';
COMMENT ON COLUMN sis.course_enrollments.updated_at IS 'class=internal';
-- No second active enrollment in one offering (milestone task 29, OPS-06).
CREATE UNIQUE INDEX course_enrollments_one_active_per_offering
  ON sis.course_enrollments (student_id, course_offering_id) WHERE status = 'enrolled';
-- Nor two active attempts at one course of a program enrollment.
CREATE UNIQUE INDEX course_enrollments_one_active_per_course
  ON sis.course_enrollments (program_enrollment_id, course_id) WHERE status = 'enrolled';
-- Attempts that count are numbered once per course.
CREATE UNIQUE INDEX course_enrollments_attempt_once
  ON sis.course_enrollments (program_enrollment_id, course_id, attempt_no)
  WHERE status IN ('enrolled', 'withdrawn', 'completed');
-- Seats of an offering (the capacity count under advisory key 70).
CREATE INDEX course_enrollments_offering_idx ON sis.course_enrollments (course_offering_id, status);
-- The per-enrollment policy reads by delivering tenant (D4).
CREATE INDEX course_enrollments_delivering_idx
  ON sis.course_enrollments (delivering_tenant_id, student_id);

-- ---------------------------------------------------------------------------
-- section_memberships (kind S)
-- ---------------------------------------------------------------------------

CREATE TABLE sis.section_memberships (
  id uuid NOT NULL DEFAULT app.uuidv7(),
  student_id uuid NOT NULL,
  course_enrollment_id uuid NOT NULL,
  section_id uuid NOT NULL REFERENCES sis.sections (id),
  valid_from timestamptz NOT NULL DEFAULT pg_catalog.now(),
  valid_to timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (id),
  CONSTRAINT section_memberships_student_id_unique UNIQUE (student_id, id),
  CONSTRAINT section_memberships_course_enrollment_fk FOREIGN KEY (student_id, course_enrollment_id)
    REFERENCES sis.course_enrollments (student_id, id),
  CONSTRAINT section_memberships_valid_range CHECK (valid_to IS NULL OR valid_to >= valid_from),
  -- One section at a time per course enrollment (D7, btree_gist).
  CONSTRAINT section_memberships_no_overlap EXCLUDE USING gist (
    course_enrollment_id WITH =, pg_catalog.tstzrange(valid_from, valid_to) WITH &&)
);
COMMENT ON TABLE sis.section_memberships IS
  'The section of a course enrollment over time; a section change is not a new attempt (task 29).';
COMMENT ON COLUMN sis.section_memberships.id IS 'class=internal';
COMMENT ON COLUMN sis.section_memberships.student_id IS 'class=internal';
COMMENT ON COLUMN sis.section_memberships.course_enrollment_id IS 'class=internal';
COMMENT ON COLUMN sis.section_memberships.section_id IS 'class=internal';
COMMENT ON COLUMN sis.section_memberships.valid_from IS 'class=internal';
COMMENT ON COLUMN sis.section_memberships.valid_to IS 'class=internal';
COMMENT ON COLUMN sis.section_memberships.created_at IS 'class=internal';
-- Seats of a section (the capacity count).
CREATE INDEX section_memberships_section_idx ON sis.section_memberships (section_id)
  WHERE valid_to IS NULL;

-- ---------------------------------------------------------------------------
-- waitlist_entries (kind S)
-- ---------------------------------------------------------------------------

CREATE TABLE sis.waitlist_entries (
  id uuid NOT NULL DEFAULT app.uuidv7(),
  student_id uuid NOT NULL,
  program_enrollment_id uuid NOT NULL,
  course_offering_id uuid NOT NULL REFERENCES sis.course_offerings (id),
  -- A preferred section, or none.
  section_id uuid REFERENCES sis.sections (id),
  requested_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  status text NOT NULL DEFAULT 'waiting' CONSTRAINT waitlist_entries_status_known
    CHECK (status IN ('waiting', 'offered', 'accepted', 'expired', 'withdrawn')),
  -- A freed seat held for this entry until offer_expires_at.
  offered_at timestamptz,
  offer_expires_at timestamptz,
  decided_at timestamptz,
  course_enrollment_id uuid,
  created_by uuid NOT NULL,
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT waitlist_entries_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (id),
  CONSTRAINT waitlist_entries_student_id_unique UNIQUE (student_id, id),
  CONSTRAINT waitlist_entries_program_enrollment_fk FOREIGN KEY (student_id, program_enrollment_id)
    REFERENCES sis.program_enrollments (student_id, id),
  CONSTRAINT waitlist_entries_course_enrollment_fk FOREIGN KEY (student_id, course_enrollment_id)
    REFERENCES sis.course_enrollments (student_id, id),
  CONSTRAINT waitlist_entries_offer_pair
    CHECK ((offered_at IS NULL) = (offer_expires_at IS NULL)
           AND (status <> 'offered' OR offered_at IS NOT NULL)),
  CONSTRAINT waitlist_entries_decided_pair
    CHECK ((status IN ('waiting', 'offered')) = (decided_at IS NULL)),
  CONSTRAINT waitlist_entries_accepted_pair
    CHECK ((status = 'accepted') = (course_enrollment_id IS NOT NULL))
);
COMMENT ON TABLE sis.waitlist_entries IS
  'Places in the queue of a full offering; the position is the order of requested_at (task 29).';
COMMENT ON COLUMN sis.waitlist_entries.id IS 'class=internal';
COMMENT ON COLUMN sis.waitlist_entries.student_id IS 'class=internal';
COMMENT ON COLUMN sis.waitlist_entries.program_enrollment_id IS 'class=internal';
COMMENT ON COLUMN sis.waitlist_entries.course_offering_id IS 'class=internal';
COMMENT ON COLUMN sis.waitlist_entries.section_id IS 'class=internal';
COMMENT ON COLUMN sis.waitlist_entries.requested_at IS 'class=internal';
COMMENT ON COLUMN sis.waitlist_entries.status IS 'class=internal';
COMMENT ON COLUMN sis.waitlist_entries.offered_at IS 'class=internal';
COMMENT ON COLUMN sis.waitlist_entries.offer_expires_at IS 'class=internal';
COMMENT ON COLUMN sis.waitlist_entries.decided_at IS 'class=internal';
COMMENT ON COLUMN sis.waitlist_entries.course_enrollment_id IS 'class=internal';
COMMENT ON COLUMN sis.waitlist_entries.created_by IS 'class=internal';
COMMENT ON COLUMN sis.waitlist_entries.row_version IS 'class=internal';
COMMENT ON COLUMN sis.waitlist_entries.created_at IS 'class=internal';
COMMENT ON COLUMN sis.waitlist_entries.updated_at IS 'class=internal';
-- One live place per student and offering.
CREATE UNIQUE INDEX waitlist_entries_one_live
  ON sis.waitlist_entries (student_id, course_offering_id) WHERE status IN ('waiting', 'offered');
-- The queue of an offering, oldest first.
CREATE INDEX waitlist_entries_queue_idx
  ON sis.waitlist_entries (course_offering_id, requested_at) WHERE status IN ('waiting', 'offered');
-- The worker's expiry run.
CREATE INDEX waitlist_entries_offer_expiry_idx
  ON sis.waitlist_entries (offer_expires_at) WHERE status = 'offered';

-- ---------------------------------------------------------------------------
-- holds (kind S)
-- ---------------------------------------------------------------------------

CREATE TABLE sis.holds (
  id uuid NOT NULL DEFAULT app.uuidv7(),
  student_id uuid NOT NULL REFERENCES sis.students (student_id),
  hold_type text NOT NULL REFERENCES sis.hold_types (code),
  -- The module that placed it (sis for the registrar's own holds).
  source_module text NOT NULL CONSTRAINT holds_source_module_format
    CHECK (source_module ~ '^[a-z][a-z_]{0,31}$'),
  source_ref_type text CONSTRAINT holds_source_ref_type_format
    CHECK (source_ref_type ~ '^[a-z][a-z0-9_.]{0,63}$'),
  source_ref_id uuid,
  reason_code text NOT NULL CONSTRAINT holds_reason_known CHECK (reason_code IN (
    'official_transcript_withheld', 'award_withheld', 'balance_overdue', 'documents_missing',
    'conduct_review', 'other_registrar_reason')),
  placed_by uuid NOT NULL,
  placed_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  released_at timestamptz,
  released_by uuid,
  release_reason_code text CONSTRAINT holds_release_reason_known CHECK (release_reason_code IN (
    'resolved', 'placed_in_error', 'policy_exception')),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (id),
  CONSTRAINT holds_student_id_unique UNIQUE (student_id, id),
  CONSTRAINT holds_source_pair CHECK ((source_ref_type IS NULL) = (source_ref_id IS NULL)),
  -- The reason fits the type: a withholding names what it withholds and why
  -- (owner decision 2026-12-21), an information hold its own reason.
  CONSTRAINT holds_reason_fits_type CHECK (
    (hold_type = 'registrar_transcript_withholding'
     AND reason_code IN ('official_transcript_withheld', 'conduct_review', 'other_registrar_reason'))
    OR (hold_type = 'registrar_award_withholding'
        AND reason_code IN ('award_withheld', 'conduct_review', 'other_registrar_reason'))
    OR (hold_type = 'finance_overdue' AND reason_code = 'balance_overdue')
    OR (hold_type = 'documents_outstanding' AND reason_code = 'documents_missing')),
  CONSTRAINT holds_release_triple CHECK (
    (released_at IS NULL) = (released_by IS NULL)
    AND (released_at IS NULL) = (release_reason_code IS NULL))
);
COMMENT ON TABLE sis.holds IS
  'Holds on a student record; never a block on earned records, results or learning (FINF-07; task 29).';
COMMENT ON COLUMN sis.holds.id IS 'class=internal';
COMMENT ON COLUMN sis.holds.student_id IS 'class=internal';
COMMENT ON COLUMN sis.holds.hold_type IS 'class=internal';
COMMENT ON COLUMN sis.holds.source_module IS 'class=internal';
COMMENT ON COLUMN sis.holds.source_ref_type IS 'class=internal';
COMMENT ON COLUMN sis.holds.source_ref_id IS 'class=internal';
COMMENT ON COLUMN sis.holds.reason_code IS 'class=internal';
COMMENT ON COLUMN sis.holds.placed_by IS 'class=internal';
COMMENT ON COLUMN sis.holds.placed_at IS 'class=internal';
COMMENT ON COLUMN sis.holds.released_at IS 'class=internal';
COMMENT ON COLUMN sis.holds.released_by IS 'class=internal';
COMMENT ON COLUMN sis.holds.release_reason_code IS 'class=internal';
COMMENT ON COLUMN sis.holds.created_at IS 'class=internal';
-- One open hold of a type per student.
CREATE UNIQUE INDEX holds_one_open_per_type ON sis.holds (student_id, hold_type)
  WHERE released_at IS NULL;

-- ---------------------------------------------------------------------------
-- external_credits (kind S, append-only)
-- ---------------------------------------------------------------------------

-- Approved transfer credit and recognised prior learning are part of the
-- academic record (CMS-ADM-06, HEF-02): copied once per approved request of
-- task 56 into the program enrollment the application became, by the
-- definers of 20261230400500 only; the values are the approval's, never
-- typed by a person here.
CREATE TABLE sis.external_credits (
  id uuid NOT NULL DEFAULT app.uuidv7(),
  student_id uuid NOT NULL,
  program_enrollment_id uuid NOT NULL,
  -- Another institution or where the learning took place: an organisation,
  -- never a person (task 56).
  source_institution text NOT NULL CONSTRAINT external_credits_institution_shape
    CHECK (char_length(source_institution) BETWEEN 1 AND 300 AND source_institution !~ '[[:cntrl:]]'),
  source_course_code text CONSTRAINT external_credits_code_shape
    CHECK (char_length(source_course_code) BETWEEN 1 AND 100 AND source_course_code !~ '[[:cntrl:]]'),
  source_course_title text CONSTRAINT external_credits_title_shape
    CHECK (char_length(source_course_title) BETWEEN 1 AND 300 AND source_course_title !~ '[[:cntrl:]]'),
  -- Hundredths of a credit (no floating point), the target course's.
  credits_x100 integer NOT NULL CONSTRAINT external_credits_credits_range
    CHECK (credits_x100 BETWEEN 0 AND 100000),
  credit_type text NOT NULL CONSTRAINT external_credits_credit_type_format
    CHECK (credit_type ~ '^(?:[a-z][a-z0-9_]{0,31}|ext:[a-z0-9_.-]{1,60})$'),
  -- The IVU course it stands for (loose, kind R), and the version approved.
  equivalent_course_id uuid NOT NULL,
  equivalent_course_version_id uuid NOT NULL,
  credit_basis text NOT NULL CONSTRAINT external_credits_basis_known
    CHECK (credit_basis IN ('transfer', 'rpl', 'exemption')),
  -- No grade: transfer credit carries none into the IVU scheme (HEF-02).
  grade_code text CONSTRAINT external_credits_grade_format CHECK (grade_code ~ '^[A-Z][A-Z0-9+-]{0,7}$'),
  -- The approver who completed the two-person approval, and when.
  approved_by uuid NOT NULL,
  approved_at timestamptz NOT NULL,
  -- The task 56 request (admissions, loose): copied once.
  credit_transfer_request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (id),
  CONSTRAINT external_credits_student_id_unique UNIQUE (student_id, id),
  CONSTRAINT external_credits_request_unique UNIQUE (credit_transfer_request_id),
  CONSTRAINT external_credits_program_enrollment_fk FOREIGN KEY (student_id, program_enrollment_id)
    REFERENCES sis.program_enrollments (student_id, id)
);
COMMENT ON TABLE sis.external_credits IS
  'Approved transfer credit and prior learning on the academic record, one row per approved task 56 request (CMS-ADM-06, HEF-02; task 29); append-only.';
COMMENT ON COLUMN sis.external_credits.id IS 'class=internal';
COMMENT ON COLUMN sis.external_credits.student_id IS 'class=internal';
COMMENT ON COLUMN sis.external_credits.program_enrollment_id IS 'class=internal';
COMMENT ON COLUMN sis.external_credits.source_institution IS 'class=confidential';
COMMENT ON COLUMN sis.external_credits.source_course_code IS 'class=confidential';
COMMENT ON COLUMN sis.external_credits.source_course_title IS 'class=confidential';
COMMENT ON COLUMN sis.external_credits.credits_x100 IS 'class=confidential';
COMMENT ON COLUMN sis.external_credits.credit_type IS 'class=internal';
COMMENT ON COLUMN sis.external_credits.equivalent_course_id IS 'class=internal';
COMMENT ON COLUMN sis.external_credits.equivalent_course_version_id IS 'class=internal';
COMMENT ON COLUMN sis.external_credits.credit_basis IS 'class=internal';
COMMENT ON COLUMN sis.external_credits.grade_code IS 'class=internal';
COMMENT ON COLUMN sis.external_credits.approved_by IS 'class=internal';
COMMENT ON COLUMN sis.external_credits.approved_at IS 'class=internal';
COMMENT ON COLUMN sis.external_credits.credit_transfer_request_id IS 'class=internal';
COMMENT ON COLUMN sis.external_credits.created_at IS 'class=internal';
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON sis.external_credits
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sis.external_credits
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- The shared timeline gains the new entities (D8)
-- ---------------------------------------------------------------------------

-- NOT VALID first; 20261230400400 drops the narrower check and validates
-- (D20). Until that post-deploy step both checks hold, so the new entities'
-- timeline rows (and with them every course enrollment write) are refused
-- between the deploy and the post phase, which follows it at once; no
-- earlier release writes them.
ALTER TABLE sis.status_history
  ADD CONSTRAINT status_history_entity_known_v2 CHECK (entity_type IN (
    'sis.program_enrollment', 'sis.course_enrollment', 'sis.waitlist_entry', 'sis.hold'))
    NOT VALID;

-- ---------------------------------------------------------------------------
-- Guards: history is never rewritten (D4, D8)
-- ---------------------------------------------------------------------------

-- Overrides are append-only, for every role and the owner too.
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON sis.enrollment_overrides
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sis.enrollment_overrides
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- A course enrollment keeps its keys, its course, its delivering tenant and
-- its attempt for life and is never deleted. Only an active enrollment
-- changes, once, to an end status (dropped, withdrawn, deferred, completed),
-- and nothing changes after that.
CREATE FUNCTION sis.guard_course_enrollment_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'sis.course_enrollment_immutable: a course enrollment is never deleted'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.student_id IS DISTINCT FROM OLD.student_id
     OR NEW.program_enrollment_id IS DISTINCT FROM OLD.program_enrollment_id
     OR NEW.course_offering_id IS DISTINCT FROM OLD.course_offering_id
     OR NEW.course_id IS DISTINCT FROM OLD.course_id
     OR NEW.course_version_id IS DISTINCT FROM OLD.course_version_id
     OR NEW.session_id IS DISTINCT FROM OLD.session_id
     OR NEW.delivering_tenant_id IS DISTINCT FROM OLD.delivering_tenant_id
     OR NEW.attempt_no IS DISTINCT FROM OLD.attempt_no
     OR NEW.grading_basis IS DISTINCT FROM OLD.grading_basis
     OR NEW.repeat_code IS DISTINCT FROM OLD.repeat_code
     OR NEW.enrolled_at IS DISTINCT FROM OLD.enrolled_at
     OR NEW.requisites_override_id IS DISTINCT FROM OLD.requisites_override_id
     OR NEW.late_add_override_id IS DISTINCT FROM OLD.late_add_override_id
     OR NEW.waitlist_entry_id IS DISTINCT FROM OLD.waitlist_entry_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'sis.course_enrollment_immutable: the course, attempt and delivering tenant never change'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status <> 'enrolled' OR NEW.status = 'enrolled' THEN
    RAISE EXCEPTION 'sis.course_enrollment_transition_invalid: only an active enrollment ends, once'
      USING ERRCODE = 'restrict_violation';
  END IF;
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION sis.guard_course_enrollment_change() IS
  'A course enrollment keeps its course, attempt and delivering tenant, ends once and is never deleted (D4; task 29).';
REVOKE ALL ON FUNCTION sis.guard_course_enrollment_change() FROM PUBLIC;
CREATE TRIGGER guard_change BEFORE UPDATE OR DELETE ON sis.course_enrollments
  FOR EACH ROW EXECUTE FUNCTION sis.guard_course_enrollment_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sis.course_enrollments
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- A section membership only closes, once; it is never reopened or deleted.
CREATE FUNCTION sis.guard_section_membership_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'sis.membership_immutable: a section membership is never deleted'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.student_id IS DISTINCT FROM OLD.student_id
     OR NEW.course_enrollment_id IS DISTINCT FROM OLD.course_enrollment_id
     OR NEW.section_id IS DISTINCT FROM OLD.section_id
     OR NEW.valid_from IS DISTINCT FROM OLD.valid_from
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR OLD.valid_to IS NOT NULL
     OR NEW.valid_to IS NULL THEN
    RAISE EXCEPTION 'sis.membership_immutable: a section membership only closes, once'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION sis.guard_section_membership_change() IS
  'A section membership only closes, once; never reopened, changed or deleted (task 29).';
REVOKE ALL ON FUNCTION sis.guard_section_membership_change() FROM PUBLIC;
CREATE TRIGGER guard_change BEFORE UPDATE OR DELETE ON sis.section_memberships
  FOR EACH ROW EXECUTE FUNCTION sis.guard_section_membership_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sis.section_memberships
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- A waitlist entry moves waiting -> offered -> accepted / expired /
-- withdrawn (waiting may also end directly); its keys and request time
-- never change and it is never deleted.
CREATE FUNCTION sis.guard_waitlist_entry_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'sis.waitlist_entry_immutable: a waitlist entry is never deleted'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.student_id IS DISTINCT FROM OLD.student_id
     OR NEW.program_enrollment_id IS DISTINCT FROM OLD.program_enrollment_id
     OR NEW.course_offering_id IS DISTINCT FROM OLD.course_offering_id
     OR NEW.section_id IS DISTINCT FROM OLD.section_id
     OR NEW.requested_at IS DISTINCT FROM OLD.requested_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'sis.waitlist_entry_immutable: the place and its request never change'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT ((OLD.status = 'waiting' AND NEW.status IN ('offered', 'expired', 'withdrawn', 'accepted'))
          OR (OLD.status = 'offered' AND NEW.status IN ('accepted', 'expired', 'withdrawn'))) THEN
    RAISE EXCEPTION 'sis.waitlist_transition_invalid: a waitlist entry moves forward only'
      USING ERRCODE = 'restrict_violation';
  END IF;
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION sis.guard_waitlist_entry_change() IS
  'A waitlist entry moves forward only and is never deleted (task 29).';
REVOKE ALL ON FUNCTION sis.guard_waitlist_entry_change() FROM PUBLIC;
CREATE TRIGGER guard_change BEFORE UPDATE OR DELETE ON sis.waitlist_entries
  FOR EACH ROW EXECUTE FUNCTION sis.guard_waitlist_entry_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sis.waitlist_entries
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- A hold is only released, once; nothing else changes and it is never
-- deleted, so the history of what was placed stays (D8).
CREATE FUNCTION sis.guard_hold_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'sis.hold_immutable: a hold is never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.student_id IS DISTINCT FROM OLD.student_id
     OR NEW.hold_type IS DISTINCT FROM OLD.hold_type
     OR NEW.source_module IS DISTINCT FROM OLD.source_module
     OR NEW.source_ref_type IS DISTINCT FROM OLD.source_ref_type
     OR NEW.source_ref_id IS DISTINCT FROM OLD.source_ref_id
     OR NEW.reason_code IS DISTINCT FROM OLD.reason_code
     OR NEW.placed_by IS DISTINCT FROM OLD.placed_by
     OR NEW.placed_at IS DISTINCT FROM OLD.placed_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR OLD.released_at IS NOT NULL
     OR NEW.released_at IS NULL THEN
    RAISE EXCEPTION 'sis.hold_immutable: a hold is only released, once'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION sis.guard_hold_change() IS
  'A hold is only released, once; never changed otherwise or deleted (task 29).';
REVOKE ALL ON FUNCTION sis.guard_hold_change() FROM PUBLIC;
CREATE TRIGGER guard_change BEFORE UPDATE OR DELETE ON sis.holds
  FOR EACH ROW EXECUTE FUNCTION sis.guard_hold_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sis.holds
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------

ALTER TABLE sis.enrollment_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE sis.enrollment_overrides FORCE ROW LEVEL SECURITY;
ALTER TABLE sis.course_enrollments ENABLE ROW LEVEL SECURITY;
ALTER TABLE sis.course_enrollments FORCE ROW LEVEL SECURITY;
ALTER TABLE sis.section_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE sis.section_memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE sis.waitlist_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE sis.waitlist_entries FORCE ROW LEVEL SECURITY;
ALTER TABLE sis.holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE sis.holds FORCE ROW LEVEL SECURITY;
ALTER TABLE sis.external_credits ENABLE ROW LEVEL SECURITY;
ALTER TABLE sis.external_credits FORCE ROW LEVEL SECURITY;

-- A course enrollment is seen like the program enrollment it belongs to
-- (owner decision 2026-12-24): the student themself, or a franchise in whose
-- academic scope the student is, that delivered it and that holds a current
-- link of its own to the student; never one delivered by another franchise.
CREATE POLICY academic_select ON sis.course_enrollments FOR SELECT TO app_api
  USING (student_id = (SELECT app.person_id())
         OR (delivering_tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
             AND student_id = ANY ((SELECT pg_catalog.array_agg(s.student_id)
                                      FROM app.scope_students s)::uuid[])
             AND EXISTS (SELECT 1 FROM sis.student_tenant_links l
                          WHERE l.student_id = course_enrollments.student_id
                            AND l.tenant_id = course_enrollments.delivering_tenant_id
                            AND l.valid_from <= pg_catalog.now()
                            AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now()))));
CREATE POLICY hq_select ON sis.course_enrollments FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
-- A membership follows the course enrollment's visibility.
CREATE POLICY academic_select ON sis.section_memberships FOR SELECT TO app_api
  USING (student_id = (SELECT app.person_id())
         OR (student_id = ANY ((SELECT pg_catalog.array_agg(s.student_id)
                                  FROM app.scope_students s)::uuid[])
             AND course_enrollment_id IN (SELECT e.id FROM sis.course_enrollments e
                                           WHERE e.student_id = section_memberships.student_id)));
CREATE POLICY hq_select ON sis.section_memberships FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
-- Waitlist places, overrides, holds and external credit: the student and
-- HQ only. A hold or
-- an override can come from another franchise's study (an overdue balance,
-- an earlier attempt), which a franchise never learns (task 25, TEN-01).
CREATE POLICY self_select ON sis.waitlist_entries FOR SELECT TO app_api
  USING (student_id = (SELECT app.person_id()));
CREATE POLICY hq_select ON sis.waitlist_entries FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY self_select ON sis.enrollment_overrides FOR SELECT TO app_api
  USING (student_id = (SELECT app.person_id()));
CREATE POLICY hq_select ON sis.enrollment_overrides FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY self_select ON sis.holds FOR SELECT TO app_api
  USING (student_id = (SELECT app.person_id()));
CREATE POLICY hq_select ON sis.holds FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY self_select ON sis.external_credits FOR SELECT TO app_api
  USING (student_id = (SELECT app.person_id()));
CREATE POLICY hq_select ON sis.external_credits FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));

-- The definers' owner (20261230400300) sees and writes only what its
-- functions need; the status steps are the guard triggers above.
CREATE POLICY courses_select ON sis.students FOR SELECT TO fn_sis_courses USING (true);
CREATE POLICY courses_select ON sis.program_enrollments FOR SELECT TO fn_sis_courses
  USING (true);
CREATE POLICY courses_insert ON sis.status_history FOR INSERT TO fn_sis_courses
  WITH CHECK (entity_type IN ('sis.course_enrollment', 'sis.waitlist_entry', 'sis.hold')
              AND ((actor_type = 'person' AND actor_id = (SELECT app.person_id()))
                   OR (actor_type = 'system' AND actor_id IS NULL
                       AND (SELECT app.person_id()) IS NULL)));
CREATE POLICY courses_select ON sis.enrollment_overrides FOR SELECT TO fn_sis_courses USING (true);
-- Never an override, an enrollment or a hold of the acting person's own
-- record (no self-approval; security review).
CREATE POLICY courses_insert ON sis.enrollment_overrides FOR INSERT TO fn_sis_courses
  WITH CHECK (approved_by = (SELECT app.person_id()) AND student_id <> (SELECT app.person_id()));
CREATE POLICY courses_select ON sis.course_enrollments FOR SELECT TO fn_sis_courses USING (true);
CREATE POLICY courses_insert ON sis.course_enrollments FOR INSERT TO fn_sis_courses
  WITH CHECK (status = 'enrolled' AND row_version = 1 AND created_by = (SELECT app.person_id())
              AND student_id <> (SELECT app.person_id()));
CREATE POLICY courses_update ON sis.course_enrollments FOR UPDATE TO fn_sis_courses
  USING (status = 'enrolled')
  WITH CHECK (status <> 'enrolled' AND student_id IS DISTINCT FROM (SELECT app.person_id()));
CREATE POLICY courses_select ON sis.section_memberships FOR SELECT TO fn_sis_courses USING (true);
CREATE POLICY courses_insert ON sis.section_memberships FOR INSERT TO fn_sis_courses
  WITH CHECK (valid_to IS NULL);
CREATE POLICY courses_update ON sis.section_memberships FOR UPDATE TO fn_sis_courses
  USING (valid_to IS NULL) WITH CHECK (valid_to IS NOT NULL);
CREATE POLICY courses_select ON sis.waitlist_entries FOR SELECT TO fn_sis_courses USING (true);
CREATE POLICY courses_insert ON sis.waitlist_entries FOR INSERT TO fn_sis_courses
  WITH CHECK (status = 'waiting' AND row_version = 1 AND created_by = (SELECT app.person_id())
              AND student_id <> (SELECT app.person_id()));
CREATE POLICY courses_update ON sis.waitlist_entries FOR UPDATE TO fn_sis_courses
  USING (status IN ('waiting', 'offered'))
  WITH CHECK (status IN ('offered', 'accepted', 'expired', 'withdrawn')
              AND student_id IS DISTINCT FROM (SELECT app.person_id()));
CREATE POLICY courses_select ON sis.external_credits FOR SELECT TO fn_sis_courses USING (true);
CREATE POLICY courses_insert ON sis.external_credits FOR INSERT TO fn_sis_courses WITH CHECK (true);
CREATE POLICY courses_select ON sis.holds FOR SELECT TO fn_sis_courses USING (true);
CREATE POLICY courses_insert ON sis.holds FOR INSERT TO fn_sis_courses
  WITH CHECK (placed_by = (SELECT app.person_id()) AND released_at IS NULL
              AND student_id <> (SELECT app.person_id()));
CREATE POLICY courses_update ON sis.holds FOR UPDATE TO fn_sis_courses
  USING (released_at IS NULL)
  WITH CHECK (released_at IS NOT NULL AND released_by = (SELECT app.person_id())
              AND student_id <> (SELECT app.person_id()));

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON sis.hold_types TO app_api, app_api_hq, fn_sis_courses;
GRANT SELECT ON sis.course_enrollments, sis.section_memberships, sis.waitlist_entries,
  sis.enrollment_overrides, sis.holds, sis.external_credits TO app_api, app_api_hq;

GRANT USAGE ON SCHEMA sis TO fn_sis_courses;
GRANT SELECT ON sis.students, sis.program_enrollments, sis.academic_sessions, sis.session_dates,
  sis.course_offerings, sis.sections TO fn_sis_courses;
GRANT INSERT ON sis.status_history TO fn_sis_courses;
GRANT SELECT, INSERT ON sis.enrollment_overrides TO fn_sis_courses;
GRANT SELECT, INSERT ON sis.course_enrollments TO fn_sis_courses;
GRANT UPDATE (status, ended_at, deferred_to_id) ON sis.course_enrollments TO fn_sis_courses;
GRANT SELECT, INSERT ON sis.section_memberships TO fn_sis_courses;
GRANT UPDATE (valid_to) ON sis.section_memberships TO fn_sis_courses;
GRANT SELECT, INSERT ON sis.waitlist_entries TO fn_sis_courses;
GRANT UPDATE (status, offered_at, offer_expires_at, decided_at, course_enrollment_id)
  ON sis.waitlist_entries TO fn_sis_courses;
GRANT SELECT, INSERT ON sis.holds TO fn_sis_courses;
GRANT SELECT, INSERT ON sis.external_credits TO fn_sis_courses;
GRANT UPDATE (released_at, released_by, release_reason_code) ON sis.holds TO fn_sis_courses;
