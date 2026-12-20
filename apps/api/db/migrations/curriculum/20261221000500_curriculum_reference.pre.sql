-- The pilot curriculum tables (database design D2 kind R, D23; data model
-- 2.5; CMS-SIS-02, CMS-SIS-04, CMS-SIS-05; Milestone 1 task 1).
--
-- HQ authors and approves curriculum (the control plane's job, D23); until
-- that service exists, reviewed files in apps/api/refdata/curriculum.json
-- stand in, and the owner approves every change on its pull request (owner
-- decision 2026-12-19). A cell receives only approved versions, so a
-- version's status is `approved` or `retired` here (draft and review stay
-- in the authoring step). Every row has a fixed UUID from the file, the same
-- in every cell (D23). Only app_refdata_sync writes; app roles read.
--
-- Versions are immutable once approved (data model 2.5): the trigger
-- app.refuse_refdata_change() refuses any change but retiring a version, and
-- any delete. A correction is a new version. approved_by names who approved
-- (for example `owner`) and approval_ref the reviewed change (a pull
-- request); no person id, because persons are cell-local.
--
-- Squawk: version numbers, counts and scaled numbers are small bounded
-- integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int, prefer-bigint-over-smallint

-- migration-safety: allow SECURITY_DEFINER, OWNER_TO, GRANT -- reason: the child-row trigger function is a definer owned by the NOLOGIN fn_core_refdata, as are this module's registry of new parents and its functions (task 1, P-xmin, D9); the grants give that owner the registry and hand over ownership
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads `BEFORE TRUNCATE ON`, `TG_OP IN ('DELETE', 'TRUNCATE')` and the trigger functions' `SELECT ... INTO` as unqualified DML or TRUNCATE in a file whose functions set search_path; every table is schema-qualified and nothing touches the audit schema
CREATE SCHEMA curriculum;
COMMENT ON SCHEMA curriculum IS 'Curriculum (D2 kind R): programs, courses, versions and rules, written only by app_refdata_sync.';

CREATE TABLE curriculum.credit_types (
  code text PRIMARY KEY
    CONSTRAINT credit_types_code_format CHECK (code ~ '^(?:[a-z][a-z0-9_]{0,31}|ext:[a-z0-9_.-]{1,60})$'),
  label text NOT NULL
    CONSTRAINT credit_types_label_shape CHECK (char_length(label) BETWEEN 1 AND 200 AND label !~ '[[:cntrl:]]'),
  source_standard text NOT NULL DEFAULT ''
    CONSTRAINT credit_types_source_shape CHECK (char_length(source_standard) <= 200),
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE curriculum.credit_types IS 'Credit types (Ed-Fi CreditType): ects, uk_cats, local, ext:... (03 §2.5).';
COMMENT ON COLUMN curriculum.credit_types.code IS 'class=public';
COMMENT ON COLUMN curriculum.credit_types.label IS 'class=public';
COMMENT ON COLUMN curriculum.credit_types.source_standard IS 'class=public';
COMMENT ON COLUMN curriculum.credit_types.created_at IS 'class=internal';

CREATE TABLE curriculum.grade_schemes (
  id uuid PRIMARY KEY,
  code text NOT NULL CONSTRAINT grade_schemes_code_format CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,39}$'),
  name text NOT NULL
    CONSTRAINT grade_schemes_name_shape CHECK (char_length(name) BETWEEN 1 AND 200 AND name !~ '[[:cntrl:]]'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT grade_schemes_code_unique UNIQUE (code)
);
COMMENT ON TABLE curriculum.grade_schemes IS 'Grade schemes (03 §2.5).';
COMMENT ON COLUMN curriculum.grade_schemes.id IS 'class=public';
COMMENT ON COLUMN curriculum.grade_schemes.code IS 'class=public';
COMMENT ON COLUMN curriculum.grade_schemes.name IS 'class=public';
COMMENT ON COLUMN curriculum.grade_schemes.created_at IS 'class=internal';

CREATE TABLE curriculum.grade_scheme_versions (
  id uuid PRIMARY KEY,
  grade_scheme_id uuid NOT NULL REFERENCES curriculum.grade_schemes (id),
  version_no integer NOT NULL CONSTRAINT grade_scheme_versions_no_positive CHECK (version_no >= 1),
  status text NOT NULL CONSTRAINT grade_scheme_versions_status_known CHECK (status IN ('approved', 'retired')),
  approved_by text NOT NULL CONSTRAINT grade_scheme_versions_approver_format CHECK (approved_by ~ '^[a-z][a-z0-9_]{0,63}$'),
  approval_ref text NOT NULL CONSTRAINT grade_scheme_versions_ref_format CHECK (approval_ref ~ '^[a-z0-9][a-z0-9_.:/#-]{0,127}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT grade_scheme_versions_no_unique UNIQUE (grade_scheme_id, version_no)
);
COMMENT ON TABLE curriculum.grade_scheme_versions IS 'Approved grade scheme versions, immutable (03 §2.5).';
COMMENT ON COLUMN curriculum.grade_scheme_versions.id IS 'class=public';
COMMENT ON COLUMN curriculum.grade_scheme_versions.grade_scheme_id IS 'class=public';
COMMENT ON COLUMN curriculum.grade_scheme_versions.version_no IS 'class=public';
COMMENT ON COLUMN curriculum.grade_scheme_versions.status IS 'class=public';
COMMENT ON COLUMN curriculum.grade_scheme_versions.approved_by IS 'class=internal';
COMMENT ON COLUMN curriculum.grade_scheme_versions.approval_ref IS 'class=internal';
COMMENT ON COLUMN curriculum.grade_scheme_versions.created_at IS 'class=internal';

CREATE TABLE curriculum.grade_scheme_bands (
  grade_scheme_version_id uuid NOT NULL REFERENCES curriculum.grade_scheme_versions (id),
  code text NOT NULL CONSTRAINT grade_scheme_bands_code_format CHECK (code ~ '^[A-Z][A-Z0-9+-]{0,7}$'),
  -- Basis points of a percent: 7000 = 70.00 % (no floating point).
  min_percent_bp integer NOT NULL
    CONSTRAINT grade_scheme_bands_percent_range CHECK (min_percent_bp BETWEEN 0 AND 10000),
  grade_points_x100 integer NOT NULL
    CONSTRAINT grade_scheme_bands_points_range CHECK (grade_points_x100 BETWEEN 0 AND 1000),
  is_passing boolean NOT NULL,
  counts_in_gpa boolean NOT NULL,
  counts_as_attempted boolean NOT NULL,
  position integer NOT NULL CONSTRAINT grade_scheme_bands_position_range CHECK (position >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (grade_scheme_version_id, code),
  CONSTRAINT grade_scheme_bands_position_unique UNIQUE (grade_scheme_version_id, position)
);
COMMENT ON TABLE curriculum.grade_scheme_bands IS 'Percent to grade code to grade points, per scheme version (03 §2.5).';
COMMENT ON COLUMN curriculum.grade_scheme_bands.grade_scheme_version_id IS 'class=public';
COMMENT ON COLUMN curriculum.grade_scheme_bands.code IS 'class=public';
COMMENT ON COLUMN curriculum.grade_scheme_bands.min_percent_bp IS 'class=public';
COMMENT ON COLUMN curriculum.grade_scheme_bands.grade_points_x100 IS 'class=public';
COMMENT ON COLUMN curriculum.grade_scheme_bands.is_passing IS 'class=public';
COMMENT ON COLUMN curriculum.grade_scheme_bands.counts_in_gpa IS 'class=public';
COMMENT ON COLUMN curriculum.grade_scheme_bands.counts_as_attempted IS 'class=public';
COMMENT ON COLUMN curriculum.grade_scheme_bands.position IS 'class=public';
COMMENT ON COLUMN curriculum.grade_scheme_bands.created_at IS 'class=internal';

CREATE TABLE curriculum.academic_rules_versions (
  id uuid PRIMARY KEY,
  code text NOT NULL CONSTRAINT academic_rules_code_format CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,39}$'),
  version_no integer NOT NULL CONSTRAINT academic_rules_no_positive CHECK (version_no >= 1),
  gpa_method text NOT NULL CONSTRAINT academic_rules_gpa_method_known
    CHECK (gpa_method IN ('credit_weighted', 'unweighted')),
  repeat_policy text NOT NULL CONSTRAINT academic_rules_repeat_known
    CHECK (repeat_policy IN ('best', 'latest', 'average')),
  probation_below_gpa_x100 integer
    CONSTRAINT academic_rules_probation_range CHECK (probation_below_gpa_x100 BETWEEN 0 AND 1000),
  max_course_attempts integer NOT NULL
    CONSTRAINT academic_rules_attempts_range CHECK (max_course_attempts BETWEEN 1 AND 10),
  -- Read whole by the SIS (03 §2.5); never queried by key.
  progression_rules jsonb NOT NULL DEFAULT '{}'::jsonb
    CONSTRAINT academic_rules_progression_object CHECK (jsonb_typeof(progression_rules) = 'object'),
  status text NOT NULL CONSTRAINT academic_rules_status_known CHECK (status IN ('approved', 'retired')),
  approved_by text NOT NULL CONSTRAINT academic_rules_approver_format CHECK (approved_by ~ '^[a-z][a-z0-9_]{0,63}$'),
  approval_ref text NOT NULL CONSTRAINT academic_rules_ref_format CHECK (approval_ref ~ '^[a-z0-9][a-z0-9_.:/#-]{0,127}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT academic_rules_no_unique UNIQUE (code, version_no)
);
COMMENT ON TABLE curriculum.academic_rules_versions IS 'Academic regulations per version: GPA, repeats, probation (CMS-SIS-04/05).';
COMMENT ON COLUMN curriculum.academic_rules_versions.id IS 'class=public';
COMMENT ON COLUMN curriculum.academic_rules_versions.code IS 'class=public';
COMMENT ON COLUMN curriculum.academic_rules_versions.version_no IS 'class=public';
COMMENT ON COLUMN curriculum.academic_rules_versions.gpa_method IS 'class=public';
COMMENT ON COLUMN curriculum.academic_rules_versions.repeat_policy IS 'class=public';
COMMENT ON COLUMN curriculum.academic_rules_versions.probation_below_gpa_x100 IS 'class=public';
COMMENT ON COLUMN curriculum.academic_rules_versions.max_course_attempts IS 'class=public';
COMMENT ON COLUMN curriculum.academic_rules_versions.progression_rules IS 'class=public';
COMMENT ON COLUMN curriculum.academic_rules_versions.status IS 'class=public';
COMMENT ON COLUMN curriculum.academic_rules_versions.approved_by IS 'class=internal';
COMMENT ON COLUMN curriculum.academic_rules_versions.approval_ref IS 'class=internal';
COMMENT ON COLUMN curriculum.academic_rules_versions.created_at IS 'class=internal';

CREATE TABLE curriculum.courses (
  id uuid PRIMARY KEY,
  code text NOT NULL CONSTRAINT courses_code_format CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,39}$'),
  title text NOT NULL
    CONSTRAINT courses_title_shape CHECK (char_length(title) BETWEEN 1 AND 300 AND title !~ '[[:cntrl:]]'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT courses_code_unique UNIQUE (code)
);
COMMENT ON TABLE curriculum.courses IS 'Courses; their content and credits live in versions (03 §2.5).';
COMMENT ON COLUMN curriculum.courses.id IS 'class=public';
COMMENT ON COLUMN curriculum.courses.code IS 'class=public';
COMMENT ON COLUMN curriculum.courses.title IS 'class=public';
COMMENT ON COLUMN curriculum.courses.created_at IS 'class=internal';

CREATE TABLE curriculum.course_versions (
  id uuid PRIMARY KEY,
  course_id uuid NOT NULL REFERENCES curriculum.courses (id),
  version_no integer NOT NULL CONSTRAINT course_versions_no_positive CHECK (version_no >= 1),
  -- Hundredths: 7.5 ECTS = 750 (no floating point).
  credits_x100 integer NOT NULL CONSTRAINT course_versions_credits_range CHECK (credits_x100 BETWEEN 0 AND 100000),
  credit_type text NOT NULL REFERENCES curriculum.credit_types (code),
  -- Optional override of the program's grade scheme.
  grade_scheme_version_id uuid REFERENCES curriculum.grade_scheme_versions (id),
  status text NOT NULL CONSTRAINT course_versions_status_known CHECK (status IN ('approved', 'retired')),
  approved_by text NOT NULL CONSTRAINT course_versions_approver_format CHECK (approved_by ~ '^[a-z][a-z0-9_]{0,63}$'),
  approval_ref text NOT NULL CONSTRAINT course_versions_ref_format CHECK (approval_ref ~ '^[a-z0-9][a-z0-9_.:/#-]{0,127}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT course_versions_no_unique UNIQUE (course_id, version_no)
);
COMMENT ON TABLE curriculum.course_versions IS 'Approved course versions, immutable (03 §2.5).';
COMMENT ON COLUMN curriculum.course_versions.id IS 'class=public';
COMMENT ON COLUMN curriculum.course_versions.course_id IS 'class=public';
COMMENT ON COLUMN curriculum.course_versions.version_no IS 'class=public';
COMMENT ON COLUMN curriculum.course_versions.credits_x100 IS 'class=public';
COMMENT ON COLUMN curriculum.course_versions.credit_type IS 'class=public';
COMMENT ON COLUMN curriculum.course_versions.grade_scheme_version_id IS 'class=public';
COMMENT ON COLUMN curriculum.course_versions.status IS 'class=public';
COMMENT ON COLUMN curriculum.course_versions.approved_by IS 'class=internal';
COMMENT ON COLUMN curriculum.course_versions.approval_ref IS 'class=internal';
COMMENT ON COLUMN curriculum.course_versions.created_at IS 'class=internal';
CREATE INDEX course_versions_credit_type_idx ON curriculum.course_versions (credit_type);
CREATE INDEX course_versions_grade_scheme_idx ON curriculum.course_versions (grade_scheme_version_id);

-- Groups are AND-ed; the courses in one group are OR-ed (03 §2.5).
CREATE TABLE curriculum.prerequisite_groups (
  id uuid PRIMARY KEY,
  course_version_id uuid NOT NULL REFERENCES curriculum.course_versions (id),
  group_no integer NOT NULL CONSTRAINT prerequisite_groups_no_positive CHECK (group_no >= 1),
  kind text NOT NULL CONSTRAINT prerequisite_groups_kind_known
    CHECK (kind IN ('prerequisite', 'corequisite', 'antirequisite')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT prerequisite_groups_no_unique UNIQUE (course_version_id, group_no)
);
COMMENT ON TABLE curriculum.prerequisite_groups IS 'Prerequisite groups of a course version, AND-ed (03 §2.5).';
COMMENT ON COLUMN curriculum.prerequisite_groups.id IS 'class=public';
COMMENT ON COLUMN curriculum.prerequisite_groups.course_version_id IS 'class=public';
COMMENT ON COLUMN curriculum.prerequisite_groups.group_no IS 'class=public';
COMMENT ON COLUMN curriculum.prerequisite_groups.kind IS 'class=public';
COMMENT ON COLUMN curriculum.prerequisite_groups.created_at IS 'class=internal';

CREATE TABLE curriculum.prerequisite_courses (
  group_id uuid NOT NULL REFERENCES curriculum.prerequisite_groups (id),
  -- The course, not a version, so the rule survives new versions (03 §2.5).
  course_id uuid NOT NULL REFERENCES curriculum.courses (id),
  -- A grade code of the scheme, never a raw score.
  min_grade_code text CONSTRAINT prerequisite_courses_grade_format CHECK (min_grade_code ~ '^[A-Z][A-Z0-9+-]{0,7}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, course_id)
);
COMMENT ON TABLE curriculum.prerequisite_courses IS 'Courses of a prerequisite group, OR-ed (03 §2.5).';
COMMENT ON COLUMN curriculum.prerequisite_courses.group_id IS 'class=public';
COMMENT ON COLUMN curriculum.prerequisite_courses.course_id IS 'class=public';
COMMENT ON COLUMN curriculum.prerequisite_courses.min_grade_code IS 'class=public';
COMMENT ON COLUMN curriculum.prerequisite_courses.created_at IS 'class=internal';
CREATE INDEX prerequisite_courses_course_idx ON curriculum.prerequisite_courses (course_id);

CREATE TABLE curriculum.programs (
  id uuid PRIMARY KEY,
  code text NOT NULL CONSTRAINT programs_code_format CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,39}$'),
  name text NOT NULL
    CONSTRAINT programs_name_shape CHECK (char_length(name) BETWEEN 1 AND 300 AND name !~ '[[:cntrl:]]'),
  level text NOT NULL CONSTRAINT programs_level_known CHECK (level IN ('ug', 'pg', 'ce', 'micro')),
  awarding_body text NOT NULL
    CONSTRAINT programs_awarding_body_shape CHECK (char_length(awarding_body) BETWEEN 1 AND 300 AND awarding_body !~ '[[:cntrl:]]'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT programs_code_unique UNIQUE (code)
);
COMMENT ON TABLE curriculum.programs IS 'Programs; structure and rules live in versions (03 §2.5).';
COMMENT ON COLUMN curriculum.programs.id IS 'class=public';
COMMENT ON COLUMN curriculum.programs.code IS 'class=public';
COMMENT ON COLUMN curriculum.programs.name IS 'class=public';
COMMENT ON COLUMN curriculum.programs.level IS 'class=public';
COMMENT ON COLUMN curriculum.programs.awarding_body IS 'class=public';
COMMENT ON COLUMN curriculum.programs.created_at IS 'class=internal';

CREATE TABLE curriculum.program_versions (
  id uuid PRIMARY KEY,
  program_id uuid NOT NULL REFERENCES curriculum.programs (id),
  version_no integer NOT NULL CONSTRAINT program_versions_no_positive CHECK (version_no >= 1),
  status text NOT NULL CONSTRAINT program_versions_status_known CHECK (status IN ('approved', 'retired')),
  total_credits_x100 integer NOT NULL
    CONSTRAINT program_versions_credits_range CHECK (total_credits_x100 BETWEEN 0 AND 1000000),
  credit_type text NOT NULL REFERENCES curriculum.credit_types (code),
  duration_months integer NOT NULL
    CONSTRAINT program_versions_duration_range CHECK (duration_months BETWEEN 1 AND 120),
  -- CMS-SIS-02: a cohort keeps its version and its grading regulations.
  grade_scheme_version_id uuid NOT NULL REFERENCES curriculum.grade_scheme_versions (id),
  academic_rules_version_id uuid NOT NULL REFERENCES curriculum.academic_rules_versions (id),
  effective_from date NOT NULL,
  approved_by text NOT NULL CONSTRAINT program_versions_approver_format CHECK (approved_by ~ '^[a-z][a-z0-9_]{0,63}$'),
  approval_ref text NOT NULL CONSTRAINT program_versions_ref_format CHECK (approval_ref ~ '^[a-z0-9][a-z0-9_.:/#-]{0,127}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT program_versions_no_unique UNIQUE (program_id, version_no)
);
COMMENT ON TABLE curriculum.program_versions IS 'Approved program versions, immutable; a cohort keeps its version (CMS-SIS-02).';
COMMENT ON COLUMN curriculum.program_versions.id IS 'class=public';
COMMENT ON COLUMN curriculum.program_versions.program_id IS 'class=public';
COMMENT ON COLUMN curriculum.program_versions.version_no IS 'class=public';
COMMENT ON COLUMN curriculum.program_versions.status IS 'class=public';
COMMENT ON COLUMN curriculum.program_versions.total_credits_x100 IS 'class=public';
COMMENT ON COLUMN curriculum.program_versions.credit_type IS 'class=public';
COMMENT ON COLUMN curriculum.program_versions.duration_months IS 'class=public';
COMMENT ON COLUMN curriculum.program_versions.grade_scheme_version_id IS 'class=public';
COMMENT ON COLUMN curriculum.program_versions.academic_rules_version_id IS 'class=public';
COMMENT ON COLUMN curriculum.program_versions.effective_from IS 'class=public';
COMMENT ON COLUMN curriculum.program_versions.approved_by IS 'class=internal';
COMMENT ON COLUMN curriculum.program_versions.approval_ref IS 'class=internal';
COMMENT ON COLUMN curriculum.program_versions.created_at IS 'class=internal';
CREATE INDEX program_versions_credit_type_idx ON curriculum.program_versions (credit_type);
CREATE INDEX program_versions_grade_scheme_idx ON curriculum.program_versions (grade_scheme_version_id);
CREATE INDEX program_versions_rules_idx ON curriculum.program_versions (academic_rules_version_id);

CREATE TABLE curriculum.program_version_courses (
  program_version_id uuid NOT NULL REFERENCES curriculum.program_versions (id),
  course_version_id uuid NOT NULL REFERENCES curriculum.course_versions (id),
  kind text NOT NULL CONSTRAINT program_version_courses_kind_known CHECK (kind IN ('core', 'elective')),
  recommended_session_no integer
    CONSTRAINT program_version_courses_session_range CHECK (recommended_session_no BETWEEN 1 AND 40),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (program_version_id, course_version_id)
);
COMMENT ON TABLE curriculum.program_version_courses IS 'The course versions of a program version (03 §2.5).';
COMMENT ON COLUMN curriculum.program_version_courses.program_version_id IS 'class=public';
COMMENT ON COLUMN curriculum.program_version_courses.course_version_id IS 'class=public';
COMMENT ON COLUMN curriculum.program_version_courses.kind IS 'class=public';
COMMENT ON COLUMN curriculum.program_version_courses.recommended_session_no IS 'class=public';
COMMENT ON COLUMN curriculum.program_version_courses.created_at IS 'class=internal';
CREATE INDEX program_version_courses_course_idx ON curriculum.program_version_courses (course_version_id);

-- The degree-audit rule tree (03 §2.5).
CREATE TABLE curriculum.program_requirements (
  id uuid PRIMARY KEY,
  program_version_id uuid NOT NULL REFERENCES curriculum.program_versions (id),
  parent_id uuid REFERENCES curriculum.program_requirements (id),
  kind text NOT NULL CONSTRAINT program_requirements_kind_known
    CHECK (kind IN ('all_of', 'n_of', 'min_credits', 'course_list')),
  min_count integer CONSTRAINT program_requirements_count_range CHECK (min_count BETWEEN 1 AND 100),
  min_credits_x100 integer
    CONSTRAINT program_requirements_credits_range CHECK (min_credits_x100 BETWEEN 0 AND 1000000),
  min_grade_code text CONSTRAINT program_requirements_grade_format CHECK (min_grade_code ~ '^[A-Z][A-Z0-9+-]{0,7}$'),
  position integer NOT NULL CONSTRAINT program_requirements_position_range CHECK (position >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT program_requirements_n_of_count CHECK (kind <> 'n_of' OR min_count IS NOT NULL),
  CONSTRAINT program_requirements_credits_set CHECK (kind <> 'min_credits' OR min_credits_x100 IS NOT NULL)
);
COMMENT ON TABLE curriculum.program_requirements IS 'Degree-audit requirement tree of a program version (03 §2.5).';
COMMENT ON COLUMN curriculum.program_requirements.id IS 'class=public';
COMMENT ON COLUMN curriculum.program_requirements.program_version_id IS 'class=public';
COMMENT ON COLUMN curriculum.program_requirements.parent_id IS 'class=public';
COMMENT ON COLUMN curriculum.program_requirements.kind IS 'class=public';
COMMENT ON COLUMN curriculum.program_requirements.min_count IS 'class=public';
COMMENT ON COLUMN curriculum.program_requirements.min_credits_x100 IS 'class=public';
COMMENT ON COLUMN curriculum.program_requirements.min_grade_code IS 'class=public';
COMMENT ON COLUMN curriculum.program_requirements.position IS 'class=public';
COMMENT ON COLUMN curriculum.program_requirements.created_at IS 'class=internal';
CREATE INDEX program_requirements_version_idx ON curriculum.program_requirements (program_version_id);
CREATE INDEX program_requirements_parent_idx ON curriculum.program_requirements (parent_id);

CREATE TABLE curriculum.requirement_courses (
  requirement_id uuid NOT NULL REFERENCES curriculum.program_requirements (id),
  course_id uuid NOT NULL REFERENCES curriculum.courses (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (requirement_id, course_id)
);
COMMENT ON TABLE curriculum.requirement_courses IS 'Courses a requirement counts, by course so it survives new versions (03 §2.5).';
COMMENT ON COLUMN curriculum.requirement_courses.requirement_id IS 'class=public';
COMMENT ON COLUMN curriculum.requirement_courses.course_id IS 'class=public';
COMMENT ON COLUMN curriculum.requirement_courses.created_at IS 'class=internal';
CREATE INDEX requirement_courses_course_idx ON curriculum.requirement_courses (course_id);

-- Immutable rows (data model 2.5): labels and names may change; a version
-- may only be retired; everything that hangs off a version never changes.
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.credit_types
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('label', 'source_standard');
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.grade_schemes
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('name');
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.grade_scheme_versions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('status:retire');
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.grade_scheme_bands
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.academic_rules_versions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('status:retire');
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.courses
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('title');
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.course_versions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('status:retire');
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.prerequisite_groups
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.prerequisite_courses
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.programs
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('name');
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.program_versions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('status:retire');
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.program_version_courses
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.program_requirements
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.requirement_courses
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();

-- No TRUNCATE either (fix round 1, N6).
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.credit_types
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.grade_schemes
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.grade_scheme_versions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.grade_scheme_bands
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.academic_rules_versions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.courses
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.course_versions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.prerequisite_groups
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.prerequisite_courses
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.programs
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.program_versions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.program_version_courses
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.program_requirements
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.requirement_courses
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

-- A child row arrives only together with its parent (fix round 1, B1): a
-- row added later to an existing, approved parent (a band to an approved
-- grade scheme version, a location to an authorization) would change what
-- was approved. A child is accepted only in the transaction that inserted
-- its parent, as recorded in curriculum.refdata_new_parents by the parent's insert
-- trigger (fix round 2, P-xmin: neither created_at, which a writer sets,
-- nor xmin, which any update of the parent moves, is a proof). Definer,
-- owned by fn_core_refdata, the only role that reads the registry. The
-- sync tool refuses such a plan first; this is the wall behind it.
CREATE FUNCTION curriculum.refuse_late_child_row() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_is_new boolean;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'grade_scheme_bands' THEN
      v_is_new := curriculum.refdata_parent_is_new('curriculum.grade_scheme_versions', NEW.grade_scheme_version_id);
    WHEN 'prerequisite_groups' THEN
      v_is_new := curriculum.refdata_parent_is_new('curriculum.course_versions', NEW.course_version_id);
    WHEN 'prerequisite_courses' THEN
      v_is_new := curriculum.refdata_parent_is_new('curriculum.prerequisite_groups', NEW.group_id);
    WHEN 'program_version_courses' THEN
      v_is_new := curriculum.refdata_parent_is_new('curriculum.program_versions', NEW.program_version_id);
    WHEN 'program_requirements' THEN
      v_is_new := curriculum.refdata_parent_is_new('curriculum.program_versions', NEW.program_version_id);
    WHEN 'requirement_courses' THEN
      v_is_new := curriculum.refdata_parent_is_new('curriculum.program_requirements', NEW.requirement_id);
  END CASE;
  IF v_is_new IS NOT TRUE THEN
    RAISE EXCEPTION 'refdata.child_of_existing_row: a curriculum.% row is added only with a new parent; add a new version', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION curriculum.refuse_late_child_row() IS
  'Child rows of approved reference rows arrive only with a new parent (task 1, B1).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION curriculum.refuse_late_child_row() FROM PUBLIC;
CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.grade_scheme_bands
  FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_child_row();
CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.prerequisite_groups
  FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_child_row();
CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.prerequisite_courses
  FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_child_row();
CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.program_version_courses
  FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_child_row();
CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.program_requirements
  FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_child_row();
CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.requirement_courses
  FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_child_row();

-- Kind R (D2): app roles read; only app_refdata_sync writes, without DELETE.
-- migration-safety: allow GRANT -- reason: R tables are read by app roles and written only by app_refdata_sync (D2); exact grants are in the RLS manifest
GRANT USAGE ON SCHEMA curriculum TO app_api, app_api_hq, app_worker, app_refdata_sync;
GRANT SELECT ON ALL TABLES IN SCHEMA curriculum TO app_api, app_api_hq, app_worker;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA curriculum TO app_refdata_sync;

-- ---------------------------------------------------------------------------
-- Parents inserted in this transaction (fix rounds 2 and 4, P-xmin, D9)
-- ---------------------------------------------------------------------------
-- A child row is accepted only in the transaction that inserted its parent.
-- Each parent table records every inserted row here, keyed by the inserting
-- transaction, through a definer trigger owned by the NOLOGIN
-- fn_core_refdata, the only role with a grant on this table: no writer can
-- forge an entry, and an UPDATE of a parent writes none. The registry is
-- this module's own, so a reference-data transaction writes only this
-- schema (D9). It is created after the grants above, so no login role
-- reads it. Rows of transactions that have ended are removed by the next
-- insert.
--
-- A new parent table in a later migration needs a register trigger too.
-- These functions belong to fn_core_refdata after the handover below, and
-- CREATE TRIGGER needs EXECUTE on the function, which a migration cannot
-- grant to app_migrator (the migration-safety check forbids app_migrator
-- in any grant). So that migration creates a new register trigger function
-- in this schema with the same body, creates its trigger, and then hands
-- the function over, as this file does.
-- A new child table also needs its own child-trigger function: the
-- existing refuse_late_child_row() of this schema belongs to
-- fn_core_refdata and a migration cannot replace it. A parent table in a
-- new module schema needs that schema's own registry table, register
-- function and check function, like this block (D9).
CREATE TABLE curriculum.refdata_new_parents (
  txid xid8 NOT NULL,
  parent_table text NOT NULL CONSTRAINT refdata_new_parents_table_format
    CHECK (parent_table ~ '^[a-z_]+\.[a-z_]+$'),
  parent_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (txid, parent_table, parent_id)
);
COMMENT ON TABLE curriculum.refdata_new_parents IS
  'Reference parents inserted per transaction, for the child-row wall (task 1, P-xmin).';
COMMENT ON COLUMN curriculum.refdata_new_parents.txid IS 'class=internal';
COMMENT ON COLUMN curriculum.refdata_new_parents.parent_table IS 'class=internal';
COMMENT ON COLUMN curriculum.refdata_new_parents.parent_id IS 'class=internal';
COMMENT ON COLUMN curriculum.refdata_new_parents.created_at IS 'class=internal';

CREATE FUNCTION curriculum.refdata_register_parent() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  DELETE FROM curriculum.refdata_new_parents r
   WHERE r.txid < pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot());
  INSERT INTO curriculum.refdata_new_parents (txid, parent_table, parent_id)
  VALUES (pg_catalog.pg_current_xact_id(), TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, NEW.id)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION curriculum.refdata_register_parent() IS
  'Records a reference parent inserted in this transaction (task 1, P-xmin).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION curriculum.refdata_register_parent() FROM PUBLIC;

-- Whether a parent was inserted in this transaction; called only by
-- curriculum.refuse_late_child_row(), which runs as the same owner.
CREATE FUNCTION curriculum.refdata_parent_is_new(p_table text, p_id uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM curriculum.refdata_new_parents r
                  WHERE r.txid = pg_catalog.pg_current_xact_id()
                    AND r.parent_table = p_table AND r.parent_id = p_id);
COMMENT ON FUNCTION curriculum.refdata_parent_is_new(text, uuid) IS
  'True when the reference parent was inserted in this transaction (task 1, P-xmin).';
REVOKE ALL ON FUNCTION curriculum.refdata_parent_is_new(text, uuid) FROM PUBLIC;

CREATE TRIGGER refdata_register_parent AFTER INSERT ON curriculum.grade_scheme_versions
  FOR EACH ROW EXECUTE FUNCTION curriculum.refdata_register_parent();
CREATE TRIGGER refdata_register_parent AFTER INSERT ON curriculum.course_versions
  FOR EACH ROW EXECUTE FUNCTION curriculum.refdata_register_parent();
CREATE TRIGGER refdata_register_parent AFTER INSERT ON curriculum.prerequisite_groups
  FOR EACH ROW EXECUTE FUNCTION curriculum.refdata_register_parent();
CREATE TRIGGER refdata_register_parent AFTER INSERT ON curriculum.program_versions
  FOR EACH ROW EXECUTE FUNCTION curriculum.refdata_register_parent();
CREATE TRIGGER refdata_register_parent AFTER INSERT ON curriculum.program_requirements
  FOR EACH ROW EXECUTE FUNCTION curriculum.refdata_register_parent();

-- Handover to fn_core_refdata, after this module's triggers exist.
GRANT USAGE ON SCHEMA curriculum TO fn_core_refdata;
GRANT SELECT, INSERT, DELETE ON curriculum.refdata_new_parents TO fn_core_refdata;
GRANT CREATE ON SCHEMA curriculum TO fn_core_refdata;
ALTER FUNCTION curriculum.refdata_register_parent() OWNER TO fn_core_refdata;
ALTER FUNCTION curriculum.refdata_parent_is_new(text, uuid) OWNER TO fn_core_refdata;
ALTER FUNCTION curriculum.refuse_late_child_row() OWNER TO fn_core_refdata;
REVOKE CREATE ON SCHEMA curriculum FROM fn_core_refdata;
