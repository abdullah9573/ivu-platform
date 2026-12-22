-- Entry criteria and learning outcomes of a program version (database design
-- D2 kind R, D23; data model 2.5; CMS-ADM-01 "publish program catalog with
-- entry criteria, fees, duration, learning outcomes and application
-- deadlines"; Milestone 1 task 22).
--
-- Both are academic facts HQ approves with the program version (curriculum
-- is HQ-owned, FMS-09, OPS-06): they come from the reviewed file
-- apps/api/refdata/curriculum.json, written only by app_refdata_sync, and
-- read by the public catalog. Like every other child of a program version
-- they never change once approved, and a row arrives only together with a
-- new version (the child-row wall of 20261221000500): a correction is a new
-- version. Program outcomes get their own table; course outcomes and the
-- outcome mappings of LMS-COURSE-01 come with the course content work.
--
-- Squawk: positions are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow SECURITY_DEFINER, OWNER_TO, GRANT -- reason: the child-row trigger function of the two new tables is a definer owned by the NOLOGIN fn_core_refdata, like curriculum.refuse_late_child_row() (task 1, P-xmin, D9), which a migration cannot replace; the grants are the kind R grants of the RLS manifest and the temporary CREATE for the hand-over
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads `BEFORE TRUNCATE ON` and the trigger function's `CASE ... THEN` as unqualified DML or TRUNCATE in a file whose function sets search_path; every table is schema-qualified and nothing touches the audit schema

CREATE TABLE curriculum.program_entry_criteria (
  program_version_id uuid NOT NULL REFERENCES curriculum.program_versions (id),
  position integer NOT NULL CONSTRAINT program_entry_criteria_position_range
    CHECK (position BETWEEN 1 AND 50),
  -- What the criterion is about; the text says what is required.
  kind text NOT NULL CONSTRAINT program_entry_criteria_kind_known
    CHECK (kind IN ('academic', 'language', 'age', 'experience', 'other')),
  description text NOT NULL CONSTRAINT program_entry_criteria_description_shape
    CHECK (char_length(description) BETWEEN 1 AND 1000 AND description !~ '[[:cntrl:]]'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (program_version_id, position)
);
COMMENT ON TABLE curriculum.program_entry_criteria IS
  'Entry criteria of a program version, published in the catalog (CMS-ADM-01).';
COMMENT ON COLUMN curriculum.program_entry_criteria.program_version_id IS 'class=public';
COMMENT ON COLUMN curriculum.program_entry_criteria.position IS 'class=public';
COMMENT ON COLUMN curriculum.program_entry_criteria.kind IS 'class=public';
COMMENT ON COLUMN curriculum.program_entry_criteria.description IS 'class=public';
COMMENT ON COLUMN curriculum.program_entry_criteria.created_at IS 'class=internal';

CREATE TABLE curriculum.program_outcomes (
  program_version_id uuid NOT NULL REFERENCES curriculum.program_versions (id),
  code text NOT NULL CONSTRAINT program_outcomes_code_format CHECK (code ~ '^[A-Z0-9][A-Z0-9_.-]{0,19}$'),
  description text NOT NULL CONSTRAINT program_outcomes_description_shape
    CHECK (char_length(description) BETWEEN 1 AND 1000 AND description !~ '[[:cntrl:]]'),
  position integer NOT NULL CONSTRAINT program_outcomes_position_range
    CHECK (position BETWEEN 1 AND 50),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (program_version_id, code),
  CONSTRAINT program_outcomes_position_unique UNIQUE (program_version_id, position)
);
COMMENT ON TABLE curriculum.program_outcomes IS
  'Learning outcomes of a program version, published in the catalog (CMS-ADM-01, LMS-COURSE-01).';
COMMENT ON COLUMN curriculum.program_outcomes.program_version_id IS 'class=public';
COMMENT ON COLUMN curriculum.program_outcomes.code IS 'class=public';
COMMENT ON COLUMN curriculum.program_outcomes.description IS 'class=public';
COMMENT ON COLUMN curriculum.program_outcomes.position IS 'class=public';
COMMENT ON COLUMN curriculum.program_outcomes.created_at IS 'class=internal';

-- Immutable rows (data model 2.5), no TRUNCATE (task 1, N6).
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.program_entry_criteria
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.program_outcomes
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.program_entry_criteria
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.program_outcomes
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

-- A row arrives only with its new program version (task 1, B1, P-xmin).
-- curriculum.refuse_late_child_row() belongs to fn_core_refdata and cannot
-- be replaced by a migration, so these tables get their own trigger function
-- with the same rule (the note in 20261221000500). program_versions already
-- registers each inserted row in curriculum.refdata_new_parents.
CREATE FUNCTION curriculum.refuse_late_catalog_child_row() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF curriculum.refdata_parent_is_new('curriculum.program_versions', NEW.program_version_id)
     IS NOT TRUE THEN
    RAISE EXCEPTION 'refdata.child_of_existing_row: a curriculum.% row is added only with a new parent; add a new version', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION curriculum.refuse_late_catalog_child_row() IS
  'Entry criteria and outcomes arrive only with a new program version (task 22; task 1, B1).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION curriculum.refuse_late_catalog_child_row() FROM PUBLIC;
CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.program_entry_criteria
  FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_catalog_child_row();
CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON curriculum.program_outcomes
  FOR EACH ROW EXECUTE FUNCTION curriculum.refuse_late_catalog_child_row();

-- Kind R (D2): app roles read; only app_refdata_sync writes, without DELETE.
GRANT SELECT ON curriculum.program_entry_criteria, curriculum.program_outcomes
  TO app_api, app_api_hq, app_worker;
GRANT SELECT, INSERT, UPDATE ON curriculum.program_entry_criteria, curriculum.program_outcomes
  TO app_refdata_sync;

-- Hand-over to fn_core_refdata, which may call refdata_parent_is_new().
GRANT CREATE ON SCHEMA curriculum TO fn_core_refdata;
ALTER FUNCTION curriculum.refuse_late_catalog_child_row() OWNER TO fn_core_refdata;
REVOKE CREATE ON SCHEMA curriculum FROM fn_core_refdata;
