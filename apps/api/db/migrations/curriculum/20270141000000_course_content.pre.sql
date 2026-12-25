-- The course content model (Milestone 2 task 14; data model 2.5; database
-- design D2 kind R, D23; LMS-COURSE-01, LMS-COURSE-06): course outcomes and
-- their mappings to program outcomes, units and activities by week, content
-- assets with their classification, language variants and license, and
-- the licenses themselves.
--
-- Curriculum is HQ-owned (FMS-09, OPS-06) and sensitive reference data: it
-- comes only from the reviewed file apps/api/refdata/curriculum.json,
-- written by app_refdata_sync; app roles only read it. Every content row
-- belongs to an approved course version, never changes once approved, and
-- arrives only together with a new course version (the child-row wall of
-- 20261221000500): a correction is a new version. A license is approved on
-- its own; only its expiry may change (a renewal), so an asset keeps its
-- license across a renewal.
--
-- LMS-COURSE-01 "every assessed outcome traces to approved curriculum": an
-- assessed course outcome needs at least one mapping to an outcome of an
-- approved program version, checked when the writing transaction commits
-- (a deferred constraint trigger), because the outcomes and their mappings
-- arrive in the same transaction.
--
-- Squawk: weeks and positions are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow SECURITY_DEFINER, OWNER_TO, GRANT -- reason: the child-row trigger function of the new tables is a definer owned by the NOLOGIN fn_core_refdata, like curriculum.refuse_late_catalog_child_row() (task 22; task 1, P-xmin, D9), which a migration cannot replace; the grants are the kind R grants of the RLS manifest and the temporary CREATE for the hand-over
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads `BEFORE TRUNCATE ON` and the trigger functions' bodies as unqualified DML or TRUNCATE in a file whose functions set search_path; every table is schema-qualified and nothing touches the audit schema

CREATE TABLE curriculum.licenses (
  id uuid PRIMARY KEY,
  code text NOT NULL CONSTRAINT licenses_code_format CHECK (code ~ '^[a-z][a-z0-9_-]{1,63}$'),
  holder text NOT NULL CONSTRAINT licenses_holder_shape
    CHECK (char_length(holder) BETWEEN 1 AND 200 AND holder !~ '[[:cntrl:]]'),
  terms text NOT NULL CONSTRAINT licenses_terms_shape
    CHECK (char_length(terms) BETWEEN 1 AND 2000 AND terms !~ '[[:cntrl:]]'),
  -- restricted: an asset under it opens only while the license is in force (LMS-COURSE-06).
  restriction text NOT NULL CONSTRAINT licenses_restriction_known
    CHECK (restriction IN ('open', 'restricted')),
  expires_on date,
  approved_by text NOT NULL CONSTRAINT licenses_approver_format CHECK (approved_by ~ '^[a-z][a-z0-9_]{0,63}$'),
  approval_ref text NOT NULL CONSTRAINT licenses_ref_format CHECK (approval_ref ~ '^[a-z0-9][a-z0-9_.:/#-]{0,127}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT licenses_code_unique UNIQUE (code)
);
COMMENT ON TABLE curriculum.licenses IS 'Licenses of content assets (LMS-COURSE-06, task M2-14).';
COMMENT ON COLUMN curriculum.licenses.id IS 'class=internal';
COMMENT ON COLUMN curriculum.licenses.code IS 'class=internal';
COMMENT ON COLUMN curriculum.licenses.holder IS 'class=internal';
COMMENT ON COLUMN curriculum.licenses.terms IS 'class=internal';
COMMENT ON COLUMN curriculum.licenses.restriction IS 'class=internal';
COMMENT ON COLUMN curriculum.licenses.expires_on IS 'class=internal';
COMMENT ON COLUMN curriculum.licenses.approved_by IS 'class=internal';
COMMENT ON COLUMN curriculum.licenses.approval_ref IS 'class=internal';
COMMENT ON COLUMN curriculum.licenses.created_at IS 'class=internal';

CREATE TABLE curriculum.course_outcomes (
  course_version_id uuid NOT NULL REFERENCES curriculum.course_versions (id),
  code text NOT NULL CONSTRAINT course_outcomes_code_format CHECK (code ~ '^[A-Z0-9][A-Z0-9_.-]{0,19}$'),
  description text NOT NULL CONSTRAINT course_outcomes_description_shape
    CHECK (char_length(description) BETWEEN 1 AND 1000 AND description !~ '[[:cntrl:]]'),
  cognitive_level text NOT NULL CONSTRAINT course_outcomes_cognitive_level_known
    CHECK (cognitive_level IN ('remember', 'understand', 'apply', 'analyze', 'evaluate', 'create')),
  -- An assessed outcome traces to an approved program outcome (LMS-COURSE-01).
  assessed boolean NOT NULL,
  position integer NOT NULL CONSTRAINT course_outcomes_position_range CHECK (position BETWEEN 1 AND 50),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (course_version_id, code),
  CONSTRAINT course_outcomes_position_unique UNIQUE (course_version_id, position)
);
COMMENT ON TABLE curriculum.course_outcomes IS 'Learning outcomes of a course version (LMS-COURSE-01, task M2-14).';
COMMENT ON COLUMN curriculum.course_outcomes.course_version_id IS 'class=public';
COMMENT ON COLUMN curriculum.course_outcomes.code IS 'class=public';
COMMENT ON COLUMN curriculum.course_outcomes.description IS 'class=public';
COMMENT ON COLUMN curriculum.course_outcomes.cognitive_level IS 'class=public';
COMMENT ON COLUMN curriculum.course_outcomes.assessed IS 'class=public';
COMMENT ON COLUMN curriculum.course_outcomes.position IS 'class=public';
COMMENT ON COLUMN curriculum.course_outcomes.created_at IS 'class=internal';

CREATE TABLE curriculum.outcome_mappings (
  course_version_id uuid NOT NULL,
  course_outcome_code text NOT NULL,
  program_version_id uuid NOT NULL,
  program_outcome_code text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (course_version_id, course_outcome_code, program_version_id, program_outcome_code),
  CONSTRAINT outcome_mappings_course_outcome_fk FOREIGN KEY (course_version_id, course_outcome_code)
    REFERENCES curriculum.course_outcomes (course_version_id, code),
  CONSTRAINT outcome_mappings_program_outcome_fk FOREIGN KEY (program_version_id, program_outcome_code)
    REFERENCES curriculum.program_outcomes (program_version_id, code)
);
COMMENT ON TABLE curriculum.outcome_mappings IS
  'A course outcome that serves a program outcome (LMS-COURSE-01, task M2-14).';
COMMENT ON COLUMN curriculum.outcome_mappings.course_version_id IS 'class=public';
COMMENT ON COLUMN curriculum.outcome_mappings.course_outcome_code IS 'class=public';
COMMENT ON COLUMN curriculum.outcome_mappings.program_version_id IS 'class=public';
COMMENT ON COLUMN curriculum.outcome_mappings.program_outcome_code IS 'class=public';
COMMENT ON COLUMN curriculum.outcome_mappings.created_at IS 'class=internal';
CREATE INDEX outcome_mappings_program_outcome_idx
  ON curriculum.outcome_mappings (program_version_id, program_outcome_code);

CREATE TABLE curriculum.units (
  id uuid PRIMARY KEY,
  course_version_id uuid NOT NULL REFERENCES curriculum.course_versions (id),
  week_no integer NOT NULL CONSTRAINT units_week_range CHECK (week_no BETWEEN 1 AND 104),
  position integer NOT NULL CONSTRAINT units_position_range CHECK (position BETWEEN 1 AND 200),
  title text NOT NULL CONSTRAINT units_title_shape
    CHECK (char_length(title) BETWEEN 1 AND 300 AND title !~ '[[:cntrl:]]'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT units_course_version_unique UNIQUE (course_version_id, id),
  CONSTRAINT units_position_unique UNIQUE (course_version_id, position)
);
COMMENT ON TABLE curriculum.units IS 'Units of a course version by week (LMS-COURSE-01, task M2-14).';
COMMENT ON COLUMN curriculum.units.id IS 'class=public';
COMMENT ON COLUMN curriculum.units.course_version_id IS 'class=public';
COMMENT ON COLUMN curriculum.units.week_no IS 'class=public';
COMMENT ON COLUMN curriculum.units.position IS 'class=public';
COMMENT ON COLUMN curriculum.units.title IS 'class=public';
COMMENT ON COLUMN curriculum.units.created_at IS 'class=internal';

CREATE TABLE curriculum.activities (
  id uuid PRIMARY KEY,
  course_version_id uuid NOT NULL,
  unit_id uuid NOT NULL,
  kind text NOT NULL CONSTRAINT activities_kind_known CHECK (kind IN (
    'reading', 'video', 'discussion', 'practice', 'assignment', 'quiz', 'live_session')),
  title text NOT NULL CONSTRAINT activities_title_shape
    CHECK (char_length(title) BETWEEN 1 AND 300 AND title !~ '[[:cntrl:]]'),
  position integer NOT NULL CONSTRAINT activities_position_range CHECK (position BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT activities_unit_fk FOREIGN KEY (course_version_id, unit_id)
    REFERENCES curriculum.units (course_version_id, id),
  CONSTRAINT activities_position_unique UNIQUE (unit_id, position)
);
COMMENT ON TABLE curriculum.activities IS 'Activities of a unit, in order (LMS-COURSE-01, task M2-14).';
COMMENT ON COLUMN curriculum.activities.id IS 'class=public';
COMMENT ON COLUMN curriculum.activities.course_version_id IS 'class=public';
COMMENT ON COLUMN curriculum.activities.unit_id IS 'class=public';
COMMENT ON COLUMN curriculum.activities.kind IS 'class=public';
COMMENT ON COLUMN curriculum.activities.title IS 'class=public';
COMMENT ON COLUMN curriculum.activities.position IS 'class=public';
COMMENT ON COLUMN curriculum.activities.created_at IS 'class=internal';
CREATE INDEX activities_course_version_idx ON curriculum.activities (course_version_id, unit_id);

CREATE TABLE curriculum.content_assets (
  id uuid PRIMARY KEY,
  course_version_id uuid NOT NULL,
  unit_id uuid NOT NULL,
  kind text NOT NULL CONSTRAINT content_assets_kind_known
    CHECK (kind IN ('text', 'video', 'audio', 'slides', 'ebook', 'simulation')),
  -- Only learning assets may be embedded for retrieval (D17); assessment
  -- assets never reach a tutor (AI-TEACH-08); restricted ones follow their license.
  classification text NOT NULL CONSTRAINT content_assets_classification_known
    CHECK (classification IN ('learning', 'assessment', 'restricted')),
  license_id uuid NOT NULL REFERENCES curriculum.licenses (id),
  -- A ref.languages code (loose: another schema), checked by the file rules.
  language text NOT NULL CONSTRAINT content_assets_language_format
    CHECK (language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$'),
  title text NOT NULL CONSTRAINT content_assets_title_shape
    CHECK (char_length(title) BETWEEN 1 AND 300 AND title !~ '[[:cntrl:]]'),
  -- The stored file and the video (loose: core.files and the video provider).
  file_id uuid,
  mux_asset_id text CONSTRAINT content_assets_mux_format CHECK (mux_asset_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  has_captions boolean NOT NULL,
  has_transcript boolean NOT NULL,
  -- A language variant of another asset of the same course version.
  variant_of uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- A variant keeps its original's version, unit and classification: a
  -- translated exam item is still an exam item (AI-TEACH-08, D17).
  CONSTRAINT content_assets_variant_target UNIQUE (course_version_id, unit_id, id, classification),
  CONSTRAINT content_assets_unit_fk FOREIGN KEY (course_version_id, unit_id)
    REFERENCES curriculum.units (course_version_id, id),
  CONSTRAINT content_assets_variant_fk FOREIGN KEY (course_version_id, unit_id, variant_of, classification)
    REFERENCES curriculum.content_assets (course_version_id, unit_id, id, classification),
  CONSTRAINT content_assets_variant_not_self CHECK (variant_of IS DISTINCT FROM id)
);
COMMENT ON TABLE curriculum.content_assets IS
  'Content assets of a unit with classification, language and license (LMS-COURSE-06, task M2-14).';
COMMENT ON COLUMN curriculum.content_assets.id IS 'class=public';
COMMENT ON COLUMN curriculum.content_assets.course_version_id IS 'class=public';
COMMENT ON COLUMN curriculum.content_assets.unit_id IS 'class=public';
COMMENT ON COLUMN curriculum.content_assets.kind IS 'class=public';
COMMENT ON COLUMN curriculum.content_assets.classification IS 'class=public';
COMMENT ON COLUMN curriculum.content_assets.license_id IS 'class=internal';
COMMENT ON COLUMN curriculum.content_assets.language IS 'class=public';
COMMENT ON COLUMN curriculum.content_assets.title IS 'class=public';
COMMENT ON COLUMN curriculum.content_assets.file_id IS 'class=internal';
COMMENT ON COLUMN curriculum.content_assets.mux_asset_id IS 'class=internal';
COMMENT ON COLUMN curriculum.content_assets.has_captions IS 'class=public';
COMMENT ON COLUMN curriculum.content_assets.has_transcript IS 'class=public';
COMMENT ON COLUMN curriculum.content_assets.variant_of IS 'class=public';
COMMENT ON COLUMN curriculum.content_assets.created_at IS 'class=internal';
CREATE INDEX content_assets_unit_idx ON curriculum.content_assets (course_version_id, unit_id);
CREATE INDEX content_assets_license_idx ON curriculum.content_assets (license_id);
CREATE INDEX content_assets_variant_idx
  ON curriculum.content_assets (course_version_id, unit_id, variant_of, classification);

-- Immutable rows (data model 2.5), no TRUNCATE (task 1, N6); a license's
-- expiry may change (a renewal).
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.licenses
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('expires_on');
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.course_outcomes
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.outcome_mappings
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.units
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.activities
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.content_assets
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.licenses
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.course_outcomes
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.outcome_mappings
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.units
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.activities
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.content_assets
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

-- LMS-COURSE-01: at commit, an assessed course outcome maps to at least one
-- outcome of an approved program version that lists the course (any version
-- of it, directly or in a requirement's course list): an approved program
-- version cannot gain children, so a new course version is matched by its
-- course. Runs as the writer (the sync), which reads every curriculum table.
CREATE FUNCTION curriculum.check_outcome_traced() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NEW.assessed AND NOT EXISTS (
       SELECT 1
         FROM curriculum.outcome_mappings m
         JOIN curriculum.program_versions v ON v.id = m.program_version_id
        WHERE m.course_version_id = NEW.course_version_id
          AND m.course_outcome_code = NEW.code
          AND v.status = 'approved'
          AND EXISTS (
                SELECT 1
                  FROM curriculum.course_versions mine
                 WHERE mine.id = NEW.course_version_id
                   AND (EXISTS (
                          SELECT 1
                            FROM curriculum.program_version_courses pc
                            JOIN curriculum.course_versions listed ON listed.id = pc.course_version_id
                           WHERE pc.program_version_id = v.id
                             AND listed.course_id = mine.course_id)
                        OR EXISTS (
                          SELECT 1
                            FROM curriculum.program_requirements r
                            JOIN curriculum.requirement_courses rc ON rc.requirement_id = r.id
                           WHERE r.program_version_id = v.id
                             AND rc.course_id = mine.course_id)))) THEN
    RAISE EXCEPTION 'refdata.outcome_not_traced: assessed outcome % of course version % maps to no outcome of an approved program version that lists the course', NEW.code, NEW.course_version_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION curriculum.check_outcome_traced() IS
  'Deferred check: an assessed course outcome traces to an approved program outcome (LMS-COURSE-01).';
REVOKE ALL ON FUNCTION curriculum.check_outcome_traced() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER outcome_traced AFTER INSERT ON curriculum.course_outcomes
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION curriculum.check_outcome_traced();

-- An asset fits its license and its original (LMS-COURSE-06, D17): a
-- learning asset (which may be embedded for the tutor) needs an open
-- license, a restricted asset a restricted one; a variant is in another
-- language than its original, in the same unit, which is not a variant itself. A license's
-- restriction and an asset never change, so the check at insert holds.
-- Runs as the writer (the sync), which reads both tables.
CREATE FUNCTION curriculum.check_content_asset() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_restriction text;
BEGIN
  -- A missing license or classification is left to the NOT NULL constraints.
  IF NEW.license_id IS NULL OR NEW.classification IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT l.restriction INTO v_restriction FROM curriculum.licenses l WHERE l.id = NEW.license_id;
  IF (NEW.classification = 'learning' AND v_restriction IS DISTINCT FROM 'open')
     OR (NEW.classification = 'restricted' AND v_restriction IS DISTINCT FROM 'restricted') THEN
    RAISE EXCEPTION 'refdata.asset_license_mismatch: a % asset cannot use a % license', NEW.classification, v_restriction
      USING ERRCODE = 'check_violation';
  END IF;
  -- Fails closed: the sync writes a unit's originals before its variants,
  -- so the original is already there (rows of earlier statements and of
  -- this one are visible here).
  IF NEW.variant_of IS NOT NULL AND NOT EXISTS (
       SELECT 1
         FROM curriculum.content_assets o
        WHERE o.id = NEW.variant_of
          AND o.language <> NEW.language
          AND o.variant_of IS NULL) THEN
    RAISE EXCEPTION 'refdata.asset_variant_invalid: a variant is in another language than its original, which is no variant'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION curriculum.check_content_asset() IS
  'An asset fits its license and its original (LMS-COURSE-06, D17; task M2-14).';
REVOKE ALL ON FUNCTION curriculum.check_content_asset() FROM PUBLIC;
CREATE TRIGGER content_asset_fits BEFORE INSERT ON curriculum.content_assets
  FOR EACH ROW EXECUTE FUNCTION curriculum.check_content_asset();

-- A content row arrives only with its new course version (task 1, B1,
-- P-xmin). course_versions already registers each inserted row in
-- curriculum.refdata_new_parents; the existing child-trigger functions
-- belong to fn_core_refdata, so these tables get their own.
CREATE FUNCTION curriculum.refuse_late_content_row() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF curriculum.refdata_parent_is_new('curriculum.course_versions', NEW.course_version_id)
     IS NOT TRUE THEN
    RAISE EXCEPTION 'refdata.child_of_existing_row: a curriculum.% row is added only with a new parent; add a new version', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION curriculum.refuse_late_content_row() IS
  'Course content arrives only with a new course version (task M2-14; task 1, B1).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION curriculum.refuse_late_content_row() FROM PUBLIC;
CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.course_outcomes
  FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_content_row();
CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.outcome_mappings
  FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_content_row();
CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.units
  FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_content_row();
CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.activities
  FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_content_row();
CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.content_assets
  FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_content_row();

-- Kind R (D2): app roles read; only app_refdata_sync writes, without DELETE.
-- The rows hold metadata only (no content body). License terms are a
-- public summary, never the contract itself (task M2-14 decision).
-- TODO(M2-15): the asset-access decision filters by classification and
-- enrollment, and file and video links are issued only through it, never
-- from a file or video id alone (AI-TEACH-08).
-- TODO(M2-34): retrieval ingests only `learning` assets (D17), with a test.
GRANT SELECT ON curriculum.licenses, curriculum.course_outcomes, curriculum.outcome_mappings,
  curriculum.units, curriculum.activities, curriculum.content_assets
  TO app_api, app_api_hq, app_worker;
GRANT SELECT, INSERT, UPDATE ON curriculum.licenses, curriculum.course_outcomes,
  curriculum.outcome_mappings, curriculum.units, curriculum.activities, curriculum.content_assets
  TO app_refdata_sync;

-- Hand-over to fn_core_refdata, which may call refdata_parent_is_new().
GRANT CREATE ON SCHEMA curriculum TO fn_core_refdata;
ALTER FUNCTION curriculum.refuse_late_content_row() OWNER TO fn_core_refdata;
REVOKE CREATE ON SCHEMA curriculum FROM fn_core_refdata;
