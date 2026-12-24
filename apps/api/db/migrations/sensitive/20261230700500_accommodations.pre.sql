-- Accommodations on the student record (Milestone 1 task 67; SRS CMS-SIS-01
-- "accommodations ... with scoped access", NFR-06; data model 2.16
-- `sensitive.accommodations`; database design D2 kind S, D4, D15; owner
-- decision 2026-12-21, Decisions 46; decision log 2026-12-24, task 67).
--
-- Special-category data (D15): owned by the sis module, written and read
-- only through the definers of fn_sis_accommodations (20261230700600); no
-- login role has a grant or the schema's USAGE. Every read is audited.
--
-- A row is one accommodation agreed in an accessibility case of task 55:
-- its type (an instruction from ref.accommodation_types, never the reason)
-- and the type's extra time, kept as agreed, plus optional details for the
-- people who apply it, envelope-encrypted under the row's own data key
-- (dek_id), so a dump reveals nothing of them. The reason stays in the
-- case. In the pilot only the student and the HQ registrar
-- (`sis.accommodation.read`) read it (Decisions 46); franchises never do.
-- Rows are append-only: an accommodation ends at its valid_to, set when it is
-- recorded. Ending or correcting a recorded accommodation, and erasure and
-- retention of the rows (each row's own key, which a person's erasure does
-- not destroy), come with task 67c (TODO(M1-67c)); no production
-- accommodation type exists before the owner's policy, so none can be
-- recorded, and the first production type waits for task 67c. The type and extra time are in the clear, as
-- data model 2.16 designed them for the later join to exam deadlines: a
-- deviation from D15 "a dump reveals nothing", open for the owner.
--
-- Squawk: extra time is a small bounded integer, not a key.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow GRANT -- reason: exact grants of the RLS manifest entry (only the NOLOGIN fn_sis_accommodations reads and inserts)

CREATE TABLE sensitive.accommodations (
  id uuid NOT NULL DEFAULT app.uuidv7(),
  student_id uuid NOT NULL,
  -- ref.accommodation_types (loose, kind R; checked by the definer).
  accommodation_type text NOT NULL CONSTRAINT accommodations_type_format
    CHECK (accommodation_type ~ '^[a-z][a-z0-9_]{0,39}$'),
  -- The type's extra time as agreed (basis points), kept with the row.
  extra_time_bp integer CONSTRAINT accommodations_extra_time_range
    CHECK (extra_time_bp BETWEEN 1 AND 20000),
  -- The row's own data key in the key store, and the optional details for
  -- the people who apply it, encrypted under it (D15).
  dek_id uuid NOT NULL,
  details_enc bytea CONSTRAINT accommodations_details_envelope CHECK (
    pg_catalog.substr(details_enc, 1, 4) = '\x49564501'::bytea
    AND pg_catalog.length(details_enc) BETWEEN 32 AND 8192),
  -- The agreed accessibility case (services.tickets, loose, D9).
  source_ticket_id uuid NOT NULL,
  source_ticket_tenant_id uuid NOT NULL,
  -- The specialist who recorded it from the case they hold.
  approved_by uuid NOT NULL,
  valid_from timestamptz NOT NULL DEFAULT pg_catalog.now(),
  valid_to timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (id),
  CONSTRAINT accommodations_student_id_unique UNIQUE (student_id, id),
  -- One row per type and case.
  CONSTRAINT accommodations_once_per_case UNIQUE (source_ticket_id, accommodation_type),
  CONSTRAINT accommodations_valid_range CHECK (valid_to IS NULL OR valid_to > valid_from)
);
COMMENT ON TABLE sensitive.accommodations IS
  'Accommodations agreed in accessibility cases (D15, CMS-SIS-01, NFR-06; task 67): student and HQ registrar only, every read audited; append-only.';
COMMENT ON COLUMN sensitive.accommodations.id IS 'class=internal';
COMMENT ON COLUMN sensitive.accommodations.student_id IS 'class=internal';
COMMENT ON COLUMN sensitive.accommodations.accommodation_type IS 'class=sensitive';
COMMENT ON COLUMN sensitive.accommodations.extra_time_bp IS 'class=sensitive';
COMMENT ON COLUMN sensitive.accommodations.dek_id IS 'class=internal';
COMMENT ON COLUMN sensitive.accommodations.details_enc IS 'class=sensitive';
COMMENT ON COLUMN sensitive.accommodations.source_ticket_id IS 'class=internal';
COMMENT ON COLUMN sensitive.accommodations.source_ticket_tenant_id IS 'class=internal';
COMMENT ON COLUMN sensitive.accommodations.approved_by IS 'class=internal';
COMMENT ON COLUMN sensitive.accommodations.valid_from IS 'class=internal';
COMMENT ON COLUMN sensitive.accommodations.valid_to IS 'class=internal';
COMMENT ON COLUMN sensitive.accommodations.created_at IS 'class=internal';

-- Kept for good, for every role and the owner too (D8).
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON sensitive.accommodations
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON sensitive.accommodations
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

ALTER TABLE sensitive.accommodations ENABLE ROW LEVEL SECURITY;
ALTER TABLE sensitive.accommodations FORCE ROW LEVEL SECURITY;

-- Only the definers' owner; never the recorder's own record (no
-- self-approval).
CREATE POLICY accommodations_select ON sensitive.accommodations FOR SELECT
  TO fn_sis_accommodations USING (true);
CREATE POLICY accommodations_insert ON sensitive.accommodations FOR INSERT
  TO fn_sis_accommodations
  WITH CHECK (approved_by = (SELECT app.person_id()) AND student_id <> (SELECT app.person_id()));

GRANT USAGE ON SCHEMA sensitive TO fn_sis_accommodations;
GRANT SELECT, INSERT ON sensitive.accommodations TO fn_sis_accommodations;
