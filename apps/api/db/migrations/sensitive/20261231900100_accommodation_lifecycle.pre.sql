-- The lifecycle of an accommodation (Milestone 1 task 67c; SRS CMS-SIS-01,
-- NFR-06, SEC-08; owner decision 2026-12-24; data model 2.16; database
-- design D2 kind S, D8, D14, D15; decision log 2026-12-24, task 67c).
--
-- Accommodations stay append-only (task 67). What changes is recorded in
-- rows of their own:
-- - sensitive.accommodations.replaces_id: a correction is a new row that
--   names the row it replaces (same case); the old row is ended with reason
--   `replaced`, and its ending's primary key lets only one change win. One
--   original row per case and type stays (the partial unique index of
--   20261231900105; the old one-per-case constraint, which would refuse a
--   correction of the same type, goes in the post-deploy file 20261231900110).
-- - sensitive.accommodation_endings: one ending per accommodation (who,
--   when, a reason code), by the specialist who holds the case or the HQ
--   registrar; an ended accommodation no longer applies from that instant.
-- - sensitive.accommodation_key_destructions: one row per accommodation
--   whose own data key was destroyed in the key store (D14), on the
--   student's erasure (with the privacy request) or under the retention
--   rule `accommodation`; the details then read as gone.
-- Only the definers' owner fn_sis_accommodations reads and writes them.
--
-- migration-safety: allow GRANT -- reason: exact grants of the RLS manifest entries (only the NOLOGIN fn_sis_accommodations reads and inserts)

ALTER TABLE sensitive.accommodations ADD COLUMN replaces_id uuid;
COMMENT ON COLUMN sensitive.accommodations.replaces_id IS 'class=internal';
ALTER TABLE sensitive.accommodations ADD CONSTRAINT accommodations_replaces_fk
  FOREIGN KEY (student_id, replaces_id) REFERENCES sensitive.accommodations (student_id, id)
  NOT VALID;

-- ---------------------------------------------------------------------------
-- Endings
-- ---------------------------------------------------------------------------

CREATE TABLE sensitive.accommodation_endings (
  accommodation_id uuid NOT NULL,
  student_id uuid NOT NULL,
  reason_code text NOT NULL CONSTRAINT accommodation_endings_reason_known
    CHECK (reason_code IN ('no_longer_needed', 'recorded_in_error', 'replaced')),
  ended_by uuid NOT NULL,
  ended_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (accommodation_id),
  CONSTRAINT accommodation_endings_student_id_unique UNIQUE (student_id, accommodation_id),
  CONSTRAINT accommodation_endings_accommodation_fk FOREIGN KEY (student_id, accommodation_id)
    REFERENCES sensitive.accommodations (student_id, id)
);
COMMENT ON TABLE sensitive.accommodation_endings IS
  'One ending per accommodation, append-only (task 67c): who, when and a reason code.';
COMMENT ON COLUMN sensitive.accommodation_endings.accommodation_id IS 'class=internal';
COMMENT ON COLUMN sensitive.accommodation_endings.student_id IS 'class=internal';
COMMENT ON COLUMN sensitive.accommodation_endings.reason_code IS 'class=internal';
COMMENT ON COLUMN sensitive.accommodation_endings.ended_by IS 'class=internal';
COMMENT ON COLUMN sensitive.accommodation_endings.ended_at IS 'class=internal';
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON sensitive.accommodation_endings
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sensitive.accommodation_endings
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- Key destructions
-- ---------------------------------------------------------------------------

CREATE TABLE sensitive.accommodation_key_destructions (
  accommodation_id uuid NOT NULL,
  student_id uuid NOT NULL,
  reason text NOT NULL CONSTRAINT accommodation_key_destructions_reason_known
    CHECK (reason IN ('erasure', 'retention')),
  -- The approved erasure request (privacy.dsr_requests, loose) for `erasure`.
  request_id uuid,
  destroyed_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (accommodation_id),
  CONSTRAINT accommodation_key_destructions_student_id_unique UNIQUE (student_id, accommodation_id),
  CONSTRAINT accommodation_key_destructions_accommodation_fk
    FOREIGN KEY (student_id, accommodation_id) REFERENCES sensitive.accommodations (student_id, id),
  CONSTRAINT accommodation_key_destructions_request_set
    CHECK ((reason = 'erasure') = (request_id IS NOT NULL))
);
COMMENT ON TABLE sensitive.accommodation_key_destructions IS
  'Accommodations whose own data key was destroyed (D14; erasure or retention; task 67c), append-only.';
COMMENT ON COLUMN sensitive.accommodation_key_destructions.accommodation_id IS 'class=internal';
COMMENT ON COLUMN sensitive.accommodation_key_destructions.student_id IS 'class=internal';
COMMENT ON COLUMN sensitive.accommodation_key_destructions.reason IS 'class=internal';
COMMENT ON COLUMN sensitive.accommodation_key_destructions.request_id IS 'class=internal';
COMMENT ON COLUMN sensitive.accommodation_key_destructions.destroyed_at IS 'class=internal';
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON sensitive.accommodation_key_destructions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sensitive.accommodation_key_destructions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- Row-level security and grants (they must match rls-manifest.ts)
-- ---------------------------------------------------------------------------

ALTER TABLE sensitive.accommodation_endings ENABLE ROW LEVEL SECURITY;
ALTER TABLE sensitive.accommodation_endings FORCE ROW LEVEL SECURITY;
ALTER TABLE sensitive.accommodation_key_destructions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sensitive.accommodation_key_destructions FORCE ROW LEVEL SECURITY;

-- Only the definers' owner; never the actor's own record.
CREATE POLICY accommodations_select ON sensitive.accommodation_endings FOR SELECT
  TO fn_sis_accommodations USING (true);
CREATE POLICY accommodations_insert ON sensitive.accommodation_endings FOR INSERT
  TO fn_sis_accommodations
  WITH CHECK (ended_by = (SELECT app.person_id()) AND student_id <> (SELECT app.person_id()));
CREATE POLICY accommodations_select ON sensitive.accommodation_key_destructions FOR SELECT
  TO fn_sis_accommodations USING (true);
CREATE POLICY accommodations_insert ON sensitive.accommodation_key_destructions FOR INSERT
  TO fn_sis_accommodations WITH CHECK (true);

GRANT SELECT, INSERT ON sensitive.accommodation_endings, sensitive.accommodation_key_destructions
  TO fn_sis_accommodations;
