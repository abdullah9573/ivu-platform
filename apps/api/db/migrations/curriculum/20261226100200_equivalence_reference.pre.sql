-- Versioned credit frameworks and approved equivalence mappings (Milestone 1
-- task 56; SRS HEF-02 "maintain versioned credit frameworks, workload,
-- prerequisites and approved equivalence mappings (including ECTS where
-- applicable). No automatic equivalence between frameworks", CMS-ADM-06;
-- database design D2 kind R, D23; data model 2.5; decision log 2026-12-26).
--
-- HQ owns both (FMS-09, OPS-06, HEF-04): they come from the reviewed file
-- apps/api/refdata/curriculum.json, written only by app_refdata_sync and
-- approved by the owner like every curriculum change. Approved rows never
-- change: a framework version may only retire; a mapping may only retire
-- or get its end date once. A correction is a new row.
--
-- - curriculum.credit_framework_versions: one version of a credit framework
--   (a credit type of curriculum.credit_types, such as ects): the learning
--   hours one credit stands for (the workload, in hundredths of an hour)
--   and the credits of a full-time year, from an effective date.
-- - curriculum.equivalence_mappings: a reusable approved statement that a
--   course of another institution, counted in a framework version, with at
--   least the minimum credits, is equivalent to one IVU course. A transfer
--   between two frameworks is approved only through such a row (HEF-02; the
--   decision definer of 20261226100300 checks it); a human approver still
--   decides every request (no automatic equivalence, AGENTS.md section 4).
--
-- Squawk: version numbers and credit amounts are small bounded integers.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow GRANT -- reason: the kind R grants of the RLS manifest entries: app roles and the equivalence definer owner read, only app_refdata_sync writes, without DELETE

CREATE TABLE curriculum.credit_framework_versions (
  id uuid PRIMARY KEY,
  credit_type text NOT NULL REFERENCES curriculum.credit_types (code),
  version_no integer NOT NULL
    CONSTRAINT credit_framework_versions_no_positive CHECK (version_no >= 1),
  status text NOT NULL CONSTRAINT credit_framework_versions_status_known
    CHECK (status IN ('approved', 'retired')),
  effective_from date NOT NULL,
  -- The workload one credit stands for, in hundredths of an hour (ECTS:
  -- 25 to 30 hours, so 2500 to 3000); no floating point.
  learning_hours_per_credit_x100 integer NOT NULL
    CONSTRAINT credit_framework_versions_hours_range
    CHECK (learning_hours_per_credit_x100 BETWEEN 1 AND 1000000),
  -- The credits of one full-time year (ECTS: 60, so 6000).
  full_time_year_credits_x100 integer NOT NULL
    CONSTRAINT credit_framework_versions_year_range
    CHECK (full_time_year_credits_x100 BETWEEN 1 AND 1000000),
  approved_by text NOT NULL CONSTRAINT credit_framework_versions_approver_format
    CHECK (approved_by ~ '^[a-z][a-z0-9_]{0,63}$'),
  approval_ref text NOT NULL CONSTRAINT credit_framework_versions_ref_format
    CHECK (approval_ref ~ '^[a-z0-9][a-z0-9_.:/#-]{0,127}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT credit_framework_versions_no_unique UNIQUE (credit_type, version_no)
);
COMMENT ON TABLE curriculum.credit_framework_versions IS
  'Versioned credit frameworks with their workload, approved by HQ (HEF-02; task 56).';
COMMENT ON COLUMN curriculum.credit_framework_versions.id IS 'class=public';
COMMENT ON COLUMN curriculum.credit_framework_versions.credit_type IS 'class=public';
COMMENT ON COLUMN curriculum.credit_framework_versions.version_no IS 'class=public';
COMMENT ON COLUMN curriculum.credit_framework_versions.status IS 'class=public';
COMMENT ON COLUMN curriculum.credit_framework_versions.effective_from IS 'class=public';
COMMENT ON COLUMN curriculum.credit_framework_versions.learning_hours_per_credit_x100 IS 'class=public';
COMMENT ON COLUMN curriculum.credit_framework_versions.full_time_year_credits_x100 IS 'class=public';
COMMENT ON COLUMN curriculum.credit_framework_versions.approved_by IS 'class=internal';
COMMENT ON COLUMN curriculum.credit_framework_versions.approval_ref IS 'class=internal';
COMMENT ON COLUMN curriculum.credit_framework_versions.created_at IS 'class=internal';

CREATE TABLE curriculum.equivalence_mappings (
  id uuid PRIMARY KEY,
  -- The other institution and its course, compared case-insensitively with
  -- a request (the file stores them as the institution writes them).
  source_institution text NOT NULL CONSTRAINT equivalence_mappings_institution_shape
    CHECK (char_length(source_institution) BETWEEN 1 AND 200
           AND source_institution !~ '[[:cntrl:]]'),
  source_course_code text NOT NULL CONSTRAINT equivalence_mappings_course_format
    CHECK (source_course_code ~ '^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,39}$'),
  -- The framework version the source credits are counted in.
  source_framework_version_id uuid NOT NULL
    REFERENCES curriculum.credit_framework_versions (id),
  -- The least source credits the mapping accepts (hundredths).
  min_source_credits_x100 integer NOT NULL
    CONSTRAINT equivalence_mappings_min_credits_range
    CHECK (min_source_credits_x100 BETWEEN 1 AND 100000),
  -- The IVU course it is equivalent to (any of its versions in the
  -- applicant's program version).
  target_course_id uuid NOT NULL REFERENCES curriculum.courses (id),
  status text NOT NULL CONSTRAINT equivalence_mappings_status_known
    CHECK (status IN ('approved', 'retired')),
  valid_from date NOT NULL,
  valid_to date,
  approved_by text NOT NULL CONSTRAINT equivalence_mappings_approver_format
    CHECK (approved_by ~ '^[a-z][a-z0-9_]{0,63}$'),
  approval_ref text NOT NULL CONSTRAINT equivalence_mappings_ref_format
    CHECK (approval_ref ~ '^[a-z0-9][a-z0-9_.:/#-]{0,127}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT equivalence_mappings_validity CHECK (valid_to IS NULL OR valid_to > valid_from)
);
COMMENT ON TABLE curriculum.equivalence_mappings IS
  'Approved equivalence mappings of other institutions'' courses to IVU courses (CMS-ADM-06, HEF-02; task 56).';
COMMENT ON COLUMN curriculum.equivalence_mappings.id IS 'class=public';
COMMENT ON COLUMN curriculum.equivalence_mappings.source_institution IS 'class=public';
COMMENT ON COLUMN curriculum.equivalence_mappings.source_course_code IS 'class=public';
COMMENT ON COLUMN curriculum.equivalence_mappings.source_framework_version_id IS 'class=public';
COMMENT ON COLUMN curriculum.equivalence_mappings.min_source_credits_x100 IS 'class=public';
COMMENT ON COLUMN curriculum.equivalence_mappings.target_course_id IS 'class=public';
COMMENT ON COLUMN curriculum.equivalence_mappings.status IS 'class=public';
COMMENT ON COLUMN curriculum.equivalence_mappings.valid_from IS 'class=public';
COMMENT ON COLUMN curriculum.equivalence_mappings.valid_to IS 'class=public';
COMMENT ON COLUMN curriculum.equivalence_mappings.approved_by IS 'class=internal';
COMMENT ON COLUMN curriculum.equivalence_mappings.approval_ref IS 'class=internal';
COMMENT ON COLUMN curriculum.equivalence_mappings.created_at IS 'class=internal';
CREATE INDEX equivalence_mappings_target_idx
  ON curriculum.equivalence_mappings (target_course_id);
CREATE INDEX equivalence_mappings_framework_idx
  ON curriculum.equivalence_mappings (source_framework_version_id);

-- Approved rows never change: a framework version may only retire, a
-- mapping may only retire or end once (data model 2.5); no delete, no
-- TRUNCATE (task 1, N6).
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.credit_framework_versions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('status:retire');
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.credit_framework_versions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.equivalence_mappings
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('status:retire', 'valid_to:once');
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.equivalence_mappings
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

-- Kind R (D2): app roles read; only app_refdata_sync writes, without DELETE.
-- The equivalence definers (admissions, owner fn_admissions_equivalence)
-- read the frameworks, the mappings, the course facts and the eligibility
-- rule in force they check as their owner.
GRANT SELECT ON curriculum.credit_framework_versions, curriculum.equivalence_mappings
  TO app_api, app_api_hq, app_worker, fn_admissions_equivalence;
GRANT SELECT, INSERT, UPDATE ON curriculum.credit_framework_versions,
  curriculum.equivalence_mappings TO app_refdata_sync;
GRANT USAGE ON SCHEMA curriculum TO fn_admissions_equivalence;
GRANT SELECT ON curriculum.credit_types, curriculum.courses, curriculum.course_versions,
  curriculum.program_version_courses, curriculum.eligibility_rule_versions
  TO fn_admissions_equivalence;
