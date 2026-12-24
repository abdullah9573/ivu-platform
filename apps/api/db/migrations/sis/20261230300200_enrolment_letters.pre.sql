-- Enrolment letters (Milestone 1 task 58; SRS CMS-SIS-06: enrollment
-- letters generated with approval and a record of every issue;
-- CMS-AWARD-03 "public credential verification with
-- minimal disclosure and rate limits" as the model of the verification;
-- database design D2, D3, D4, D8, D13; decision log 2026-12-24).
--
-- A student asks for a letter about one of their own active program
-- enrollments; a registrar (HQ, `sis.letter.approve`, standard grant) who is
-- not that student approves it. The API then generates the letter from the
-- record, stores it as a file (task 6, generated purpose
-- `sis.enrolment_letter`) and issues the row here with the facts it states,
-- frozen. A letter states verified facts only: the student number, the
-- program, its version and length, the qualification level, the delivery
-- mode and the awarding body exactly as the program authorization the
-- student enrolled under words it (task 16), the start date and that the
-- enrollment is active on the issue date. No accreditation, recognition or
-- grade is ever stated (CMS-SIS-04 and transcripts come with the grade
-- ledger, Phase 3).
--
-- Every letter carries a verification reference, a random token printed on
-- the letter; only its SHA-256 is stored, so the table never holds a usable
-- reference. A third party checks it on a public route that answers valid,
-- revoked or unknown and nothing else (minimal disclosure).
--
-- Every read and write is a definer of the NOLOGIN fn_sis_letters (roles
-- migration 20261230300000), which checks the caller again: the student
-- through the self scope and the catalog's student role
-- (core.student_may_request_letter()), the registrar through
-- core.caller_may_approve_letters() (migration 20261230300100). No login role
-- has a grant on the table. The API records the security event of each step in
-- the same transaction as the definer call (SEC-07).
--
-- Requests of one student are counted under the student-record lock class
-- (advisory key 37, keyed by the person): one open request per enrollment,
-- at most 10 requests in 30 days.
--
-- Squawk: row versions and small counts are bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: nothing here names the audit schema (the text gate reads the guard trigger's BEFORE UPDATE OR DELETE and TRUNCATE clauses and the column grants as unqualified DML in a file whose functions set search_path; every table is schema-qualified)
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_sis_letters (D3), executable only by app_api as FUNCTION_GRANTS lists; exact grants of the RLS manifest entries: the letter table, read grants on the student record, the program reference data and the letter files; self idempotency keys on the HQ tenant like the applicant's (task 24)

-- ---------------------------------------------------------------------------
-- 1. The letters (kind S)
-- ---------------------------------------------------------------------------

CREATE TABLE sis.enrolment_letters (
  id uuid NOT NULL DEFAULT app.uuidv7(),
  student_id uuid NOT NULL,
  program_enrollment_id uuid NOT NULL,
  -- What the student needs it for: a code, never free text.
  purpose text NOT NULL CONSTRAINT enrolment_letters_purpose_known
    CHECK (purpose IN ('visa', 'employment', 'banking', 'education', 'other')),
  status text NOT NULL DEFAULT 'requested' CONSTRAINT enrolment_letters_status_known
    CHECK (status IN ('requested', 'issued', 'rejected', 'revoked')),
  requested_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  decided_by uuid,
  decided_at timestamptz,
  reject_reason_code text CONSTRAINT enrolment_letters_reject_reason_known
    CHECK (reject_reason_code IN ('not_enrolled', 'record_mismatch', 'duplicate_request',
                                  'other')),
  -- The facts the letter states, frozen at issue (CMS-SIS-06).
  issued_on date,
  student_number text CONSTRAINT enrolment_letters_number_format
    CHECK (student_number ~ '^S[0-9]{9}$'),
  program_code text,
  program_name text,
  program_version_no integer,
  qualification_level text,
  awarding_body text,
  delivery_mode text,
  started_on date,
  duration_months integer,
  facts_sha256 bytea CONSTRAINT enrolment_letters_facts_size
    CHECK (pg_catalog.length(facts_sha256) = 32),
  -- The generated letter (core.files on the HQ tenant, loose, D9).
  file_id uuid,
  -- SHA-256 of the verification reference printed on the letter; the
  -- reference itself is never stored.
  reference_sha256 bytea CONSTRAINT enrolment_letters_reference_size
    CHECK (pg_catalog.length(reference_sha256) = 32),
  revoked_by uuid,
  revoked_at timestamptz,
  revoke_reason_code text CONSTRAINT enrolment_letters_revoke_reason_known
    CHECK (revoke_reason_code IN ('issued_in_error', 'record_changed', 'student_request',
                                  'other')),
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT enrolment_letters_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (id),
  CONSTRAINT enrolment_letters_student_id_unique UNIQUE (student_id, id),
  CONSTRAINT enrolment_letters_reference_unique UNIQUE (reference_sha256),
  FOREIGN KEY (student_id, program_enrollment_id)
    REFERENCES sis.program_enrollments (student_id, id),
  -- Nobody decides about their own letter (CMS-SIS-06 approval, D16).
  CONSTRAINT enrolment_letters_not_own CHECK (decided_by <> student_id
                                              AND revoked_by <> student_id),
  CONSTRAINT enrolment_letters_shape CHECK (
    (status = 'requested'
     AND decided_by IS NULL AND decided_at IS NULL AND reject_reason_code IS NULL
     AND issued_on IS NULL AND facts_sha256 IS NULL AND file_id IS NULL
     AND reference_sha256 IS NULL AND revoked_by IS NULL)
    OR (status = 'rejected'
        AND decided_by IS NOT NULL AND decided_at IS NOT NULL
        AND reject_reason_code IS NOT NULL AND issued_on IS NULL AND file_id IS NULL
        AND reference_sha256 IS NULL AND revoked_by IS NULL)
    OR (status IN ('issued', 'revoked')
        AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND reject_reason_code IS NULL
        AND issued_on IS NOT NULL AND student_number IS NOT NULL AND program_code IS NOT NULL
        AND program_name IS NOT NULL AND program_version_no IS NOT NULL
        AND qualification_level IS NOT NULL AND awarding_body IS NOT NULL
        AND delivery_mode IS NOT NULL AND started_on IS NOT NULL
        AND duration_months IS NOT NULL AND facts_sha256 IS NOT NULL
        AND file_id IS NOT NULL AND reference_sha256 IS NOT NULL
        AND (status = 'revoked') = (revoked_by IS NOT NULL AND revoked_at IS NOT NULL
                                    AND revoke_reason_code IS NOT NULL)))
);
COMMENT ON TABLE sis.enrolment_letters IS
  'Enrolment letters: requested by the student, approved by a registrar, issued with frozen facts and a hashed verification reference (CMS-SIS-06; task 58).';
COMMENT ON COLUMN sis.enrolment_letters.id IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.student_id IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.program_enrollment_id IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.purpose IS 'class=confidential';
COMMENT ON COLUMN sis.enrolment_letters.status IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.requested_at IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.decided_by IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.decided_at IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.reject_reason_code IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.issued_on IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.student_number IS 'class=confidential';
COMMENT ON COLUMN sis.enrolment_letters.program_code IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.program_name IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.program_version_no IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.qualification_level IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.awarding_body IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.delivery_mode IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.started_on IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.duration_months IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.facts_sha256 IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.file_id IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.reference_sha256 IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.revoked_by IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.revoked_at IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.revoke_reason_code IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.row_version IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.created_at IS 'class=internal';
COMMENT ON COLUMN sis.enrolment_letters.updated_at IS 'class=internal';
-- Student-keyed (D4): every read is keyed by the student or the letter.
CREATE INDEX enrolment_letters_student_idx ON sis.enrolment_letters (student_id, requested_at);
-- One open request per enrollment.
CREATE UNIQUE INDEX enrolment_letters_one_open_idx ON sis.enrolment_letters (program_enrollment_id)
  WHERE status = 'requested';
-- The registrar's queue.
CREATE INDEX enrolment_letters_queue_idx ON sis.enrolment_letters (status, id);

ALTER TABLE sis.enrolment_letters ENABLE ROW LEVEL SECURITY;
ALTER TABLE sis.enrolment_letters FORCE ROW LEVEL SECURITY;

-- An issued letter keeps its facts, file and reference for life; the steps
-- are requested -> issued | rejected and issued -> revoked, each by one
-- version; no letter is deleted (D8). The trigger fires for every writer,
-- the table owner included.
CREATE FUNCTION sis.guard_enrolment_letter_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'sis.letter_immutable: a letter is never deleted'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.student_id IS DISTINCT FROM OLD.student_id
     OR NEW.program_enrollment_id IS DISTINCT FROM OLD.program_enrollment_id
     OR NEW.purpose IS DISTINCT FROM OLD.purpose
     OR NEW.requested_at IS DISTINCT FROM OLD.requested_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.row_version <> OLD.row_version + 1
     OR NOT ((OLD.status = 'requested' AND NEW.status IN ('issued', 'rejected'))
             OR (OLD.status = 'issued' AND NEW.status = 'revoked')) THEN
    RAISE EXCEPTION 'sis.letter_transition_invalid: this step is not allowed'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'issued'
     AND (NEW.decided_by IS DISTINCT FROM OLD.decided_by
          OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
          OR NEW.issued_on IS DISTINCT FROM OLD.issued_on
          OR NEW.student_number IS DISTINCT FROM OLD.student_number
          OR NEW.program_code IS DISTINCT FROM OLD.program_code
          OR NEW.program_name IS DISTINCT FROM OLD.program_name
          OR NEW.program_version_no IS DISTINCT FROM OLD.program_version_no
          OR NEW.qualification_level IS DISTINCT FROM OLD.qualification_level
          OR NEW.awarding_body IS DISTINCT FROM OLD.awarding_body
          OR NEW.delivery_mode IS DISTINCT FROM OLD.delivery_mode
          OR NEW.started_on IS DISTINCT FROM OLD.started_on
          OR NEW.duration_months IS DISTINCT FROM OLD.duration_months
          OR NEW.facts_sha256 IS DISTINCT FROM OLD.facts_sha256
          OR NEW.file_id IS DISTINCT FROM OLD.file_id
          OR NEW.reference_sha256 IS DISTINCT FROM OLD.reference_sha256) THEN
    RAISE EXCEPTION 'sis.letter_immutable: an issued letter keeps what it states'
      USING ERRCODE = 'restrict_violation';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION sis.guard_enrolment_letter_change() IS
  'Enrolment letter steps: requested -> issued | rejected, issued -> revoked; issued facts never change; never deleted (task 58).';
REVOKE ALL ON FUNCTION sis.guard_enrolment_letter_change() FROM PUBLIC;
CREATE TRIGGER guard_change BEFORE UPDATE OR DELETE ON sis.enrolment_letters
  FOR EACH ROW EXECUTE FUNCTION sis.guard_enrolment_letter_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sis.enrolment_letters
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- 2. What the definers' owner may read and write
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA app, sis, curriculum, compliance TO fn_sis_letters;
GRANT EXECUTE ON FUNCTION app.person_id(), app.tenant_ids(), app.hq_tenant_id(), app.uuidv7()
  TO fn_sis_letters;
GRANT SELECT, INSERT ON sis.enrolment_letters TO fn_sis_letters;
GRANT UPDATE (status, decided_by, decided_at, reject_reason_code, issued_on, student_number,
              program_code, program_name, program_version_no, qualification_level,
              awarding_body, delivery_mode, started_on, duration_months, facts_sha256,
              file_id, reference_sha256, revoked_by, revoked_at, revoke_reason_code,
              row_version)
  ON sis.enrolment_letters TO fn_sis_letters;
CREATE POLICY letters_select ON sis.enrolment_letters FOR SELECT TO fn_sis_letters
  USING (true);
CREATE POLICY letters_insert ON sis.enrolment_letters FOR INSERT TO fn_sis_letters
  WITH CHECK (status = 'requested' AND student_id = (SELECT app.person_id()));
CREATE POLICY letters_update ON sis.enrolment_letters FOR UPDATE TO fn_sis_letters
  USING (true) WITH CHECK (true);
-- The record a letter states (kind S): read in the definers, which check
-- the caller first.
GRANT SELECT (student_id, student_number) ON sis.students TO fn_sis_letters;
CREATE POLICY letters_select ON sis.students FOR SELECT TO fn_sis_letters USING (true);
GRANT SELECT (id, student_id, program_version_id, program_authorization_id, status, started_on)
  ON sis.program_enrollments TO fn_sis_letters;
CREATE POLICY letters_select ON sis.program_enrollments FOR SELECT TO fn_sis_letters
  USING (true);
-- The program and the awarding body word for word (kind R).
GRANT SELECT (id, code, name) ON curriculum.programs TO fn_sis_letters;
GRANT SELECT (id, program_id, version_no, duration_months)
  ON curriculum.program_versions TO fn_sis_letters;
GRANT SELECT (id, awarding_body, qualification_level, delivery_mode)
  ON compliance.program_authorizations TO fn_sis_letters;
-- The letter files only (generated purpose, HQ tenant).
GRANT SELECT (tenant_id, id, purpose, owner_person_id, uploaded_by, status, scan_status,
              s3_key, s3_version_id, content_type)
  ON core.files TO fn_sis_letters;
CREATE POLICY sis_letters_select ON core.files FOR SELECT TO fn_sis_letters
  USING (tenant_id = app.hq_tenant_id() AND purpose = 'sis.enrolment_letter');

-- A student's own idempotency keys on the HQ tenant (self scope has no
-- tenant), like the applicant's (task 24).
CREATE POLICY idempotency_keys_select_self ON sis.idempotency_keys FOR SELECT TO app_api
  USING (tenant_id = app.hq_tenant_id() AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_insert_self ON sis.idempotency_keys FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id() AND principal_id = (SELECT app.person_id()));

-- ---------------------------------------------------------------------------
-- 3. Helpers (owner only)
-- ---------------------------------------------------------------------------

-- The facts a letter would state today, from the record and the reference
-- data; no row when the enrollment is not active.
CREATE FUNCTION sis.letter_live_facts(p_student_id uuid, p_program_enrollment_id uuid)
  RETURNS TABLE (student_number text, program_code text, program_name text,
                 program_version_no integer, qualification_level text, awarding_body text,
                 delivery_mode text, started_on date, duration_months integer)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT s.student_number, p.code, p.name, v.version_no, a.qualification_level,
         a.awarding_body, a.delivery_mode, e.started_on, v.duration_months
    FROM sis.program_enrollments e
    JOIN sis.students s ON s.student_id = e.student_id
    JOIN curriculum.program_versions v ON v.id = e.program_version_id
    JOIN curriculum.programs p ON p.id = v.program_id
    JOIN compliance.program_authorizations a ON a.id = e.program_authorization_id
   WHERE e.student_id = p_student_id AND e.id = p_program_enrollment_id
     AND e.status = 'active'
$fn$;
COMMENT ON FUNCTION sis.letter_live_facts(uuid, uuid) IS
  'The verified facts an enrolment letter states for an active enrollment (task 58).';

-- The canonical digest of the facts, the same text the API hashes
-- (letterFactsDigest() in modules/sis/letters/domain), so an issue proves
-- the letter was built from the facts the database holds now.
CREATE FUNCTION sis.letter_facts_sha256(p_letter_id uuid, p_student_number text,
                                        p_program_code text, p_program_name text,
                                        p_program_version_no integer,
                                        p_qualification_level text, p_awarding_body text,
                                        p_delivery_mode text, p_started_on date,
                                        p_duration_months integer, p_issued_on date)
  RETURNS bytea
  LANGUAGE sql
  IMMUTABLE
  SET search_path = pg_catalog, pg_temp
  RETURN pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.concat_ws(E'\n',
    'ivu-enrolment-letter-v1', p_letter_id::text, p_student_number, p_program_code,
    p_program_name, p_program_version_no::text, p_qualification_level, p_awarding_body,
    p_delivery_mode, pg_catalog.to_char(p_started_on, 'YYYY-MM-DD'),
    p_duration_months::text, pg_catalog.to_char(p_issued_on, 'YYYY-MM-DD')), 'UTF8'));
COMMENT ON FUNCTION sis.letter_facts_sha256(uuid, text, text, text, integer, text, text, text,
                                           date, integer, date) IS
  'SHA-256 of the canonical text of an enrolment letter''s facts (task 58).';

-- The issue date of a letter: the civil date at HQ in UTC (D7), the same
-- day the API prints.
CREATE FUNCTION sis.letter_issue_date()
  RETURNS date
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN (pg_catalog.now() AT TIME ZONE 'UTC')::date;
COMMENT ON FUNCTION sis.letter_issue_date() IS
  'The issue date of an enrolment letter: today in UTC (D7; task 58).';

-- The state of a letter's generated file: `checking` until the worker's
-- checks end, then `available` (clean) or `rejected`; NULL without a file.
CREATE FUNCTION sis.letter_file_state(p_file_id uuid)
  RETURNS text
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT CASE WHEN f.status = 'available' AND f.scan_status = 'clean'
                        AND f.s3_version_id IS NOT NULL THEN 'available'
                      WHEN f.status = 'rejected' THEN 'rejected'
                      ELSE 'checking' END
            FROM core.files f
           WHERE p_file_id IS NOT NULL AND f.tenant_id = app.hq_tenant_id()
             AND f.id = p_file_id);
COMMENT ON FUNCTION sis.letter_file_state(uuid) IS
  'checking, available or rejected for a letter''s generated file (task 58).';

-- A letter the calling registrar may decide, locked: refuses unless the
-- caller holds the approval code (standard grant on HQ) and is not the
-- letter's student.
CREATE FUNCTION sis.letter_for_registrar(p_letter_id uuid, p_lock boolean)
  RETURNS sis.enrolment_letters
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_letter sis.enrolment_letters;
BEGIN
  IF NOT core.caller_may_approve_letters() THEN
    RAISE EXCEPTION 'sis.permission_denied: the caller may not do this'
      USING ERRCODE = '42501';
  END IF;
  IF p_lock THEN
    SELECT l.* INTO v_letter FROM sis.enrolment_letters l WHERE l.id = p_letter_id FOR UPDATE;
  ELSE
    SELECT l.* INTO v_letter FROM sis.enrolment_letters l WHERE l.id = p_letter_id;
  END IF;
  IF v_letter.id IS NULL THEN
    RAISE EXCEPTION 'sis.letter_not_found: no such letter' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_letter.student_id = app.person_id() THEN
    RAISE EXCEPTION 'sis.letter_own: nobody decides about their own letter'
      USING ERRCODE = '42501';
  END IF;
  RETURN v_letter;
END
$fn$;
COMMENT ON FUNCTION sis.letter_for_registrar(uuid, boolean) IS
  'An enrolment letter the calling registrar may decide, optionally locked (task 58).';

-- ---------------------------------------------------------------------------
-- 4. The student's steps (self scope)
-- ---------------------------------------------------------------------------

-- Asks for a letter about one of the caller's own active enrollments;
-- returns the open request of that enrollment if there is one.
CREATE FUNCTION sis.request_enrolment_letter(p_program_enrollment_id uuid, p_purpose text)
  RETURNS TABLE (letter_id uuid, created boolean)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_open uuid;
  v_id uuid;
BEGIN
  IF v_me IS NULL OR NOT core.student_may_request_letter() THEN
    RAISE EXCEPTION 'sis.permission_denied: the caller may not do this'
      USING ERRCODE = '42501';
  END IF;
  -- The student-record lock class (key 37) of the caller: requests of one
  -- person are counted one at a time.
  PERFORM pg_catalog.pg_advisory_xact_lock(73868537, pg_catalog.hashtext(v_me::text));
  IF NOT EXISTS (SELECT 1 FROM sis.letter_live_facts(v_me, p_program_enrollment_id)) THEN
    RAISE EXCEPTION 'sis.letter_enrollment_invalid: no active enrollment of the caller'
      USING ERRCODE = 'no_data_found';
  END IF;
  SELECT l.id INTO v_open FROM sis.enrolment_letters l
   WHERE l.student_id = v_me AND l.program_enrollment_id = p_program_enrollment_id
     AND l.status = 'requested';
  IF v_open IS NOT NULL THEN
    RETURN QUERY SELECT v_open, false;
    RETURN;
  END IF;
  IF (SELECT pg_catalog.count(*) FROM sis.enrolment_letters l
       WHERE l.student_id = v_me
         AND l.requested_at > pg_catalog.now() - interval '30 days') >= 10 THEN
    RAISE EXCEPTION 'sis.letter_limit: at most 10 letter requests in 30 days'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO sis.enrolment_letters (student_id, program_enrollment_id, purpose)
  VALUES (v_me, p_program_enrollment_id, p_purpose)
  RETURNING id INTO v_id;
  RETURN QUERY SELECT v_id, true;
END
$fn$;
COMMENT ON FUNCTION sis.request_enrolment_letter(uuid, text) IS
  'A student asks for an enrolment letter about one of their own active enrollments (task 58).';

-- The caller's own letters, newest first.
CREATE FUNCTION sis.my_enrolment_letters()
  RETURNS TABLE (id uuid, program_enrollment_id uuid, purpose text, status text,
                 requested_at timestamptz, decided_at timestamptz, issued_on date,
                 reject_reason_code text, revoked_at timestamptz, file_state text)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT l.id, l.program_enrollment_id, l.purpose, l.status, l.requested_at, l.decided_at,
         l.issued_on, l.reject_reason_code, l.revoked_at,
         CASE WHEN l.status = 'issued' THEN sis.letter_file_state(l.file_id) END
    FROM sis.enrolment_letters l
   WHERE app.person_id() IS NOT NULL AND l.student_id = app.person_id()
   ORDER BY l.requested_at DESC, l.id DESC
   LIMIT 100
$fn$;
COMMENT ON FUNCTION sis.my_enrolment_letters() IS
  'The calling student''s own enrolment letters, newest first (task 58).';

-- The checked file of one of the caller's own issued letters: refuses a
-- letter that is not the caller's (404), not issued or revoked (404), or
-- whose file is not available yet (409).
CREATE FUNCTION sis.own_enrolment_letter_file(p_letter_id uuid)
  RETURNS TABLE (file_id uuid, object_key text, version_id text, content_type text)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_letter sis.enrolment_letters;
BEGIN
  SELECT l.* INTO v_letter FROM sis.enrolment_letters l
   WHERE l.id = p_letter_id AND l.student_id = app.person_id() AND l.status = 'issued';
  IF v_letter.id IS NULL THEN
    RAISE EXCEPTION 'sis.letter_not_found: no such letter' USING ERRCODE = 'no_data_found';
  END IF;
  RETURN QUERY
    SELECT f.id, f.s3_key, f.s3_version_id, f.content_type
      FROM core.files f
     WHERE f.tenant_id = app.hq_tenant_id() AND f.id = v_letter.file_id
       AND f.owner_person_id = v_letter.student_id
       AND f.status = 'available' AND f.scan_status = 'clean' AND f.s3_version_id IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.letter_file_not_ready: the letter file is not available yet'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END
$fn$;
COMMENT ON FUNCTION sis.own_enrolment_letter_file(uuid) IS
  'The checked file of the calling student''s own issued enrolment letter (task 58).';

-- ---------------------------------------------------------------------------
-- 5. The registrar's steps
-- ---------------------------------------------------------------------------

-- The queue: letters of one status, newest first, keyset pages.
CREATE FUNCTION sis.enrolment_letter_queue(p_status text, p_limit integer, p_before_id uuid)
  RETURNS TABLE (id uuid, student_id uuid, student_number text, program_enrollment_id uuid,
                 purpose text, status text, requested_at timestamptz, decided_at timestamptz,
                 issued_on date, row_version integer)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NOT core.caller_may_approve_letters() THEN
    RAISE EXCEPTION 'sis.permission_denied: the caller may not do this'
      USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 101 THEN
    RAISE EXCEPTION 'sis.page_invalid: the page size is 1 to 101'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
    SELECT l.id, l.student_id, s.student_number, l.program_enrollment_id, l.purpose, l.status,
           l.requested_at, l.decided_at, l.issued_on, l.row_version
      FROM sis.enrolment_letters l
      JOIN sis.students s ON s.student_id = l.student_id
     WHERE l.status = p_status AND (p_before_id IS NULL OR l.id < p_before_id)
     ORDER BY l.id DESC
     LIMIT p_limit;
END
$fn$;
COMMENT ON FUNCTION sis.enrolment_letter_queue(text, integer, uuid) IS
  'The registrar''s enrolment letter queue of one status, newest first (task 58).';

-- One letter for the registrar with the facts it states: the frozen facts
-- of an issued or revoked letter, the record's facts today for a request
-- (no facts when its enrollment is no longer active).
CREATE FUNCTION sis.enrolment_letter_for_registrar(p_letter_id uuid)
  RETURNS TABLE (id uuid, student_id uuid, program_enrollment_id uuid, purpose text,
                 status text, requested_at timestamptz, decided_by uuid,
                 decided_at timestamptz, reject_reason_code text, revoked_at timestamptz,
                 revoke_reason_code text, row_version integer, issued_on date,
                 student_number text, program_code text, program_name text,
                 program_version_no integer, qualification_level text, awarding_body text,
                 delivery_mode text, started_on date, duration_months integer,
                 file_state text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_letter sis.enrolment_letters := sis.letter_for_registrar(p_letter_id, false);
BEGIN
  IF v_letter.status IN ('issued', 'revoked') THEN
    RETURN QUERY SELECT v_letter.id, v_letter.student_id, v_letter.program_enrollment_id,
      v_letter.purpose, v_letter.status, v_letter.requested_at, v_letter.decided_by,
      v_letter.decided_at, v_letter.reject_reason_code, v_letter.revoked_at,
      v_letter.revoke_reason_code, v_letter.row_version, v_letter.issued_on,
      v_letter.student_number, v_letter.program_code, v_letter.program_name,
      v_letter.program_version_no, v_letter.qualification_level, v_letter.awarding_body,
      v_letter.delivery_mode, v_letter.started_on, v_letter.duration_months,
      sis.letter_file_state(v_letter.file_id);
    RETURN;
  END IF;
  RETURN QUERY SELECT v_letter.id, v_letter.student_id, v_letter.program_enrollment_id,
    v_letter.purpose, v_letter.status, v_letter.requested_at, v_letter.decided_by,
    v_letter.decided_at, v_letter.reject_reason_code, v_letter.revoked_at,
    v_letter.revoke_reason_code, v_letter.row_version,
    CASE WHEN v_letter.status = 'requested' AND f.student_number IS NOT NULL
         THEN sis.letter_issue_date() END,
    f.student_number, f.program_code, f.program_name, f.program_version_no,
    f.qualification_level, f.awarding_body, f.delivery_mode, f.started_on, f.duration_months,
    NULL::text
    FROM (SELECT 1) one
    LEFT JOIN LATERAL (
      SELECT * FROM sis.letter_live_facts(v_letter.student_id, v_letter.program_enrollment_id)
       WHERE v_letter.status = 'requested') f ON true;
END
$fn$;
COMMENT ON FUNCTION sis.enrolment_letter_for_registrar(uuid) IS
  'One enrolment letter for the registrar, with the facts it states or would state today (task 58).';

-- Issues a requested letter: the record's facts today must hash to what
-- the generated letter states, the file must be the caller's generated
-- letter for this student, and the enrollment must still be active.
CREATE FUNCTION sis.issue_enrolment_letter(p_letter_id uuid, p_row_version integer,
                                           p_facts_sha256 bytea, p_file_id uuid,
                                           p_reference_sha256 bytea)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_letter sis.enrolment_letters := sis.letter_for_registrar(p_letter_id, true);
  v_facts record;
  v_issued_on date := sis.letter_issue_date();
BEGIN
  IF v_letter.status <> 'requested' THEN
    RAISE EXCEPTION 'sis.letter_not_requested: the letter is not waiting for a decision'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF v_letter.row_version <> p_row_version THEN
    RAISE EXCEPTION 'sis.version_conflict: the letter changed'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  SELECT * INTO v_facts
    FROM sis.letter_live_facts(v_letter.student_id, v_letter.program_enrollment_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sis.letter_enrollment_inactive: the enrollment is not active'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF p_facts_sha256 IS NULL
     OR p_facts_sha256 <> sis.letter_facts_sha256(v_letter.id, v_facts.student_number,
                            v_facts.program_code, v_facts.program_name,
                            v_facts.program_version_no, v_facts.qualification_level,
                            v_facts.awarding_body, v_facts.delivery_mode, v_facts.started_on,
                            v_facts.duration_months, v_issued_on) THEN
    RAISE EXCEPTION 'sis.letter_facts_changed: the letter does not match the record now'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM core.files f
                  WHERE f.tenant_id = app.hq_tenant_id() AND f.id = p_file_id
                    AND f.purpose = 'sis.enrolment_letter'
                    AND f.uploaded_by = app.person_id()
                    AND f.owner_person_id = v_letter.student_id
                    AND f.status IN ('uploaded', 'available'))
     OR EXISTS (SELECT 1 FROM sis.enrolment_letters o WHERE o.file_id = p_file_id) THEN
    RAISE EXCEPTION 'sis.letter_file_invalid: not the generated letter of this request'
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE sis.enrolment_letters l
     SET status = 'issued', decided_by = app.person_id(), decided_at = pg_catalog.now(),
         issued_on = v_issued_on, student_number = v_facts.student_number,
         program_code = v_facts.program_code, program_name = v_facts.program_name,
         program_version_no = v_facts.program_version_no,
         qualification_level = v_facts.qualification_level,
         awarding_body = v_facts.awarding_body, delivery_mode = v_facts.delivery_mode,
         started_on = v_facts.started_on, duration_months = v_facts.duration_months,
         facts_sha256 = p_facts_sha256, file_id = p_file_id,
         reference_sha256 = p_reference_sha256, row_version = l.row_version + 1
   WHERE l.id = v_letter.id;
END
$fn$;
COMMENT ON FUNCTION sis.issue_enrolment_letter(uuid, integer, bytea, uuid, bytea) IS
  'A registrar issues a requested enrolment letter generated from the record''s facts today (task 58).';

-- Rejects a requested letter with a reason code.
CREATE FUNCTION sis.reject_enrolment_letter(p_letter_id uuid, p_row_version integer,
                                            p_reason_code text)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_letter sis.enrolment_letters := sis.letter_for_registrar(p_letter_id, true);
BEGIN
  IF v_letter.status <> 'requested' THEN
    RAISE EXCEPTION 'sis.letter_not_requested: the letter is not waiting for a decision'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF v_letter.row_version <> p_row_version THEN
    RAISE EXCEPTION 'sis.version_conflict: the letter changed'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  UPDATE sis.enrolment_letters l
     SET status = 'rejected', decided_by = app.person_id(), decided_at = pg_catalog.now(),
         reject_reason_code = p_reason_code, row_version = l.row_version + 1
   WHERE l.id = v_letter.id;
END
$fn$;
COMMENT ON FUNCTION sis.reject_enrolment_letter(uuid, integer, text) IS
  'A registrar rejects a requested enrolment letter with a reason code (task 58).';

-- Revokes an issued letter: verification answers `revoked` from now on.
CREATE FUNCTION sis.revoke_enrolment_letter(p_letter_id uuid, p_row_version integer,
                                            p_reason_code text)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_letter sis.enrolment_letters := sis.letter_for_registrar(p_letter_id, true);
BEGIN
  IF v_letter.status <> 'issued' THEN
    RAISE EXCEPTION 'sis.letter_not_issued: only an issued letter is revoked'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF v_letter.row_version <> p_row_version THEN
    RAISE EXCEPTION 'sis.version_conflict: the letter changed'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  UPDATE sis.enrolment_letters l
     SET status = 'revoked', revoked_by = app.person_id(), revoked_at = pg_catalog.now(),
         revoke_reason_code = p_reason_code, row_version = l.row_version + 1
   WHERE l.id = v_letter.id;
END
$fn$;
COMMENT ON FUNCTION sis.revoke_enrolment_letter(uuid, integer, text) IS
  'A registrar revokes an issued enrolment letter with a reason code (task 58).';

-- ---------------------------------------------------------------------------
-- 6. Public verification (minimal disclosure, CMS-AWARD-03 as the model)
-- ---------------------------------------------------------------------------

-- valid, revoked or unknown for the SHA-256 of a reference; nothing else.
CREATE FUNCTION sis.verify_enrolment_letter(p_reference_sha256 bytea)
  RETURNS text
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN COALESCE(
    (SELECT CASE l.status WHEN 'issued' THEN 'valid' ELSE 'revoked' END
       FROM sis.enrolment_letters l
      WHERE pg_catalog.length(p_reference_sha256) = 32
        AND l.reference_sha256 = p_reference_sha256
        AND l.status IN ('issued', 'revoked')),
    'unknown');
COMMENT ON FUNCTION sis.verify_enrolment_letter(bytea) IS
  'Public check of an enrolment letter reference: valid, revoked or unknown, nothing else (task 58).';

-- ---------------------------------------------------------------------------
-- 7. Execute rights (FUNCTION_GRANTS) and ownership
-- ---------------------------------------------------------------------------

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION
  sis.letter_live_facts(uuid, uuid),
  sis.letter_facts_sha256(uuid, text, text, text, integer, text, text, text, date, integer,
                          date),
  sis.letter_issue_date(),
  sis.letter_file_state(uuid),
  sis.letter_for_registrar(uuid, boolean),
  sis.request_enrolment_letter(uuid, text),
  sis.my_enrolment_letters(),
  sis.own_enrolment_letter_file(uuid),
  sis.enrolment_letter_queue(text, integer, uuid),
  sis.enrolment_letter_for_registrar(uuid),
  sis.issue_enrolment_letter(uuid, integer, bytea, uuid, bytea),
  sis.reject_enrolment_letter(uuid, integer, text),
  sis.revoke_enrolment_letter(uuid, integer, text),
  sis.verify_enrolment_letter(bytea)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  sis.request_enrolment_letter(uuid, text),
  sis.my_enrolment_letters(),
  sis.own_enrolment_letter_file(uuid),
  sis.enrolment_letter_queue(text, integer, uuid),
  sis.enrolment_letter_for_registrar(uuid),
  sis.issue_enrolment_letter(uuid, integer, bytea, uuid, bytea),
  sis.reject_enrolment_letter(uuid, integer, text),
  sis.revoke_enrolment_letter(uuid, integer, text),
  sis.verify_enrolment_letter(bytea)
  TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA sis TO fn_sis_letters;
ALTER FUNCTION sis.letter_live_facts(uuid, uuid) OWNER TO fn_sis_letters;
ALTER FUNCTION sis.letter_facts_sha256(uuid, text, text, text, integer, text, text, text, date,
                                       integer, date) OWNER TO fn_sis_letters;
ALTER FUNCTION sis.letter_issue_date() OWNER TO fn_sis_letters;
ALTER FUNCTION sis.letter_file_state(uuid) OWNER TO fn_sis_letters;
ALTER FUNCTION sis.letter_for_registrar(uuid, boolean) OWNER TO fn_sis_letters;
ALTER FUNCTION sis.request_enrolment_letter(uuid, text) OWNER TO fn_sis_letters;
ALTER FUNCTION sis.my_enrolment_letters() OWNER TO fn_sis_letters;
ALTER FUNCTION sis.own_enrolment_letter_file(uuid) OWNER TO fn_sis_letters;
ALTER FUNCTION sis.enrolment_letter_queue(text, integer, uuid) OWNER TO fn_sis_letters;
ALTER FUNCTION sis.enrolment_letter_for_registrar(uuid) OWNER TO fn_sis_letters;
ALTER FUNCTION sis.issue_enrolment_letter(uuid, integer, bytea, uuid, bytea)
  OWNER TO fn_sis_letters;
ALTER FUNCTION sis.reject_enrolment_letter(uuid, integer, text) OWNER TO fn_sis_letters;
ALTER FUNCTION sis.revoke_enrolment_letter(uuid, integer, text) OWNER TO fn_sis_letters;
ALTER FUNCTION sis.verify_enrolment_letter(bytea) OWNER TO fn_sis_letters;
REVOKE CREATE ON SCHEMA sis FROM fn_sis_letters;
