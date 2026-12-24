-- Accommodation types (Milestone 1 task 67; SRS CMS-SIS-01, NFR-06; owner
-- decision 2026-12-21, Decisions 46: the accommodations record is built now
-- with configurable types; the accommodations policy is an owner input
-- before real students). Kind R reference data (D2): reviewed rows of
-- apps/api/refdata/ref.json (`accommodationTypes`), written only by
-- app_refdata_sync, so a new type needs no code. The production file holds
-- none until the owner supplies the policy; the fixtures hold fake types.
--
-- A type is an instruction for the people who apply it (for example extra
-- time in timed assessments), never the reason a student needs it (that
-- stays in the accessibility case, D15). Only the label changes and a type
-- only retires; rows are never deleted.
--
-- Squawk: extra time is a small bounded integer, not a key.
-- squawk-ignore-file prefer-bigint-over-int

CREATE TABLE ref.accommodation_types (
  code text PRIMARY KEY CONSTRAINT accommodation_types_code_format
    CHECK (code ~ '^[a-z][a-z0-9_]{0,39}$'),
  label text NOT NULL CONSTRAINT accommodation_types_label_shape
    CHECK (char_length(label) BETWEEN 1 AND 200 AND label !~ '[[:cntrl:]]'),
  -- Extra time in timed assessments, in basis points of the set time
  -- (2500 = 25 % more); NULL when the type adds none (no floating point).
  extra_time_bp integer CONSTRAINT accommodation_types_extra_time_range
    CHECK (extra_time_bp BETWEEN 1 AND 20000),
  status text NOT NULL CONSTRAINT accommodation_types_status_known
    CHECK (status IN ('active', 'retired')),
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE ref.accommodation_types IS
  'Configurable accommodation types: instructions, never reasons (CMS-SIS-01, NFR-06, Decisions 46; task 67).';
COMMENT ON COLUMN ref.accommodation_types.code IS 'class=public';
COMMENT ON COLUMN ref.accommodation_types.label IS 'class=public';
COMMENT ON COLUMN ref.accommodation_types.extra_time_bp IS 'class=public';
COMMENT ON COLUMN ref.accommodation_types.status IS 'class=public';
COMMENT ON COLUMN ref.accommodation_types.created_at IS 'class=internal';

-- Only the label changes and the status only retires; never deleted or
-- truncated (D2, task 1).
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON ref.accommodation_types
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('label', 'status:retire');
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON ref.accommodation_types
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

-- migration-safety: allow GRANT -- reason: R tables are read by app roles and written only by app_refdata_sync (D2); the accommodation owner checks a type; exact grants are in the RLS manifest
GRANT SELECT ON ref.accommodation_types TO app_api, app_api_hq, app_worker;
GRANT SELECT, INSERT, UPDATE ON ref.accommodation_types TO app_refdata_sync;
GRANT USAGE ON SCHEMA ref TO fn_sis_accommodations;
GRANT SELECT ON ref.accommodation_types TO fn_sis_accommodations;
