-- Versioned eligibility rules per program version (Milestone 1 task 26;
-- SRS CMS-ADM-03 "evaluate eligibility against approved rules", OPS-03
-- "apply central program rules"; database design D2 kind R, D23; data
-- model 2.5; decision log 2026-12-24).
--
-- HQ owns the admission rules of its programs (FMS-09, OPS-06): a rule
-- version lists the checks an applicant must pass for one program version,
-- and comes from the reviewed file apps/api/refdata/curriculum.json, written
-- only by app_refdata_sync and approved by the owner like every curriculum
-- change. A rule version is NOT a child of its program version: rules get
-- their own versions (a stricter or looser rule for the same program version
-- is a new rule version, never an edit), so a new version can arrive for a
-- program version that already exists. Approved rule versions never change;
-- only their status may become `retired`.
--
-- Each check names its code (unique in the version), its kind (as the
-- catalog's entry criteria: academic, language, experience, other) and the
-- document kind that evidences it when the counsellor verifies it from an
-- upload (transcript, english_test, other). The minimum age is not a check:
-- the pilot refuses applicants under 18 at submission (Q-18). The rule in
-- force for an application is the approved version with the latest
-- effective date on or before today (UTC), then the highest version number;
-- the eligibility decision keeps the version it used.
--
-- Squawk: version numbers are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow GRANT -- reason: the kind R grants of the RLS manifest entry: app roles and the eligibility definer owner read, only app_refdata_sync writes, without DELETE

CREATE TABLE curriculum.eligibility_rule_versions (
  id uuid PRIMARY KEY,
  program_version_id uuid NOT NULL REFERENCES curriculum.program_versions (id),
  version_no integer NOT NULL
    CONSTRAINT eligibility_rule_versions_no_positive CHECK (version_no >= 1),
  status text NOT NULL CONSTRAINT eligibility_rule_versions_status_known
    CHECK (status IN ('approved', 'retired')),
  effective_from date NOT NULL,
  -- The checks, read whole by admissions (CMS-ADM-03): 1 to 20 entries of
  -- {code, kind, evidence}; the file schema checks the same shape.
  checks jsonb NOT NULL CONSTRAINT eligibility_rule_versions_checks_shape CHECK (
    jsonb_typeof(checks) = 'array'
    AND jsonb_array_length(checks) BETWEEN 1 AND 20
    AND NOT jsonb_path_exists(checks, '$[*] ? (@.type() != "object")')
    AND NOT jsonb_path_exists(checks,
      '$[*] ? (!(@.code like_regex "^[a-z][a-z0-9_]{0,39}$")
               || !(@.kind == "academic" || @.kind == "language" || @.kind == "experience"
                    || @.kind == "other")
               || !(@.evidence == "transcript" || @.evidence == "english_test"
                    || @.evidence == "other"))')),
  approved_by text NOT NULL CONSTRAINT eligibility_rule_versions_approver_format
    CHECK (approved_by ~ '^[a-z][a-z0-9_]{0,63}$'),
  approval_ref text NOT NULL CONSTRAINT eligibility_rule_versions_ref_format
    CHECK (approval_ref ~ '^[a-z0-9][a-z0-9_.:/#-]{0,127}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT eligibility_rule_versions_no_unique UNIQUE (program_version_id, version_no)
);
COMMENT ON TABLE curriculum.eligibility_rule_versions IS
  'Eligibility rules per program version, versioned and approved by HQ (CMS-ADM-03, OPS-03; task 26).';
COMMENT ON COLUMN curriculum.eligibility_rule_versions.id IS 'class=public';
COMMENT ON COLUMN curriculum.eligibility_rule_versions.program_version_id IS 'class=public';
COMMENT ON COLUMN curriculum.eligibility_rule_versions.version_no IS 'class=public';
COMMENT ON COLUMN curriculum.eligibility_rule_versions.status IS 'class=public';
COMMENT ON COLUMN curriculum.eligibility_rule_versions.effective_from IS 'class=public';
COMMENT ON COLUMN curriculum.eligibility_rule_versions.checks IS 'class=public';
COMMENT ON COLUMN curriculum.eligibility_rule_versions.approved_by IS 'class=internal';
COMMENT ON COLUMN curriculum.eligibility_rule_versions.approval_ref IS 'class=internal';
COMMENT ON COLUMN curriculum.eligibility_rule_versions.created_at IS 'class=internal';

-- Approved versions never change but may retire (data model 2.5); no
-- delete, no TRUNCATE (task 1, N6).
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON curriculum.eligibility_rule_versions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('status:retire');
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON curriculum.eligibility_rule_versions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

-- Kind R (D2): app roles read; only app_refdata_sync writes, without DELETE.
-- The eligibility definers (admissions, owner fn_admissions_eligibility)
-- read the rule in force as their owner.
GRANT SELECT ON curriculum.eligibility_rule_versions
  TO app_api, app_api_hq, app_worker, fn_admissions_eligibility;
GRANT SELECT, INSERT, UPDATE ON curriculum.eligibility_rule_versions TO app_refdata_sync;
GRANT USAGE ON SCHEMA curriculum TO fn_admissions_eligibility;
