-- Country launch policies and program authorizations (database design D2
-- kind R, D23; data model 2.13; REG-01, REG-02, HEF-01, TEN-06; Milestone 1
-- task 1). Legal facts, authored in reviewed files
-- (apps/api/refdata/compliance.json) that merge only after the owner
-- approves them on the pull request (owner decision 2026-12-19); no country
-- is assumed approved (SRS §28, Q-14). Only app_refdata_sync writes; app
-- roles read. The enrollment gate of task 16 reads these tables.
--
-- A policy is versioned: a change is a new version, never an edit. An
-- authorization is ended by setting valid_to once; nothing is deleted.
-- program_version_id is a loose reference to curriculum (no foreign key
-- across schemas, D9), checked by the sync tool against the files.
--
-- Squawk: version numbers and ages are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int, prefer-bigint-over-smallint

-- migration-safety: allow SECURITY_DEFINER, OWNER_TO, GRANT -- reason: the child-row trigger function is a definer owned by the NOLOGIN fn_core_refdata, as are this module's registry of new parents and its functions (task 1, P-xmin, D9); the grants give that owner the registry and hand over ownership
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads `BEFORE TRUNCATE ON`, `TG_OP IN ('DELETE', 'TRUNCATE')` and the trigger functions' `SELECT ... INTO` as unqualified DML or TRUNCATE in a file whose functions set search_path; every table is schema-qualified and nothing touches the audit schema
CREATE SCHEMA compliance;
COMMENT ON SCHEMA compliance IS 'Compliance: country policies and program authorizations (D2 kind R) and, later, audits (T).';

CREATE TABLE compliance.country_policies (
  id uuid PRIMARY KEY,
  country_code text NOT NULL CONSTRAINT country_policies_country_format CHECK (country_code ~ '^[A-Z]{2}$'),
  version_no integer NOT NULL CONSTRAINT country_policies_no_positive CHECK (version_no >= 1),
  -- REG-01: blocked until a legal review approves the country.
  launch_status text NOT NULL CONSTRAINT country_policies_launch_known CHECK (launch_status IN ('blocked', 'approved')),
  -- TEN-06: where the country's personal data may live.
  residency_rule text NOT NULL CONSTRAINT country_policies_residency_known
    CHECK (residency_rule IN ('none', 'in_country', 'in_region')),
  ai_rules jsonb NOT NULL DEFAULT '{}'::jsonb
    CONSTRAINT country_policies_ai_rules_object CHECK (jsonb_typeof(ai_rules) = 'object'),
  -- REG-04: below this age a guardian consents; NULL when the country sets none.
  guardian_consent_age smallint
    CONSTRAINT country_policies_guardian_age_range CHECK (guardian_consent_age BETWEEN 1 AND 25),
  effective_from date NOT NULL,
  approved_by text NOT NULL CONSTRAINT country_policies_approver_format CHECK (approved_by ~ '^[a-z][a-z0-9_]{0,63}$'),
  approval_ref text NOT NULL CONSTRAINT country_policies_ref_format CHECK (approval_ref ~ '^[a-z0-9][a-z0-9_.:/#-]{0,127}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT country_policies_no_unique UNIQUE (country_code, version_no)
);
COMMENT ON TABLE compliance.country_policies IS 'Country launch policy versions (REG-01, TEN-06); a change is a new version.';
COMMENT ON COLUMN compliance.country_policies.id IS 'class=internal';
COMMENT ON COLUMN compliance.country_policies.country_code IS 'class=internal';
COMMENT ON COLUMN compliance.country_policies.version_no IS 'class=internal';
COMMENT ON COLUMN compliance.country_policies.launch_status IS 'class=internal';
COMMENT ON COLUMN compliance.country_policies.residency_rule IS 'class=internal';
COMMENT ON COLUMN compliance.country_policies.ai_rules IS 'class=internal';
COMMENT ON COLUMN compliance.country_policies.guardian_consent_age IS 'class=internal';
COMMENT ON COLUMN compliance.country_policies.effective_from IS 'class=internal';
COMMENT ON COLUMN compliance.country_policies.approved_by IS 'class=internal';
COMMENT ON COLUMN compliance.country_policies.approval_ref IS 'class=internal';
COMMENT ON COLUMN compliance.country_policies.created_at IS 'class=internal';

-- The legal authorization to deliver a program version in a country (REG-02,
-- HEF-01), separate from the commercial permission in an agreement (03 §3.4).
CREATE TABLE compliance.program_authorizations (
  id uuid PRIMARY KEY,
  program_version_id uuid NOT NULL,
  country_code text NOT NULL CONSTRAINT program_authorizations_country_format CHECK (country_code ~ '^[A-Z]{2}$'),
  delivery_mode text NOT NULL CONSTRAINT program_authorizations_mode_known
    CHECK (delivery_mode IN ('online', 'support_centre', 'hybrid')),
  awarding_body text NOT NULL
    CONSTRAINT program_authorizations_awarding_shape CHECK (char_length(awarding_body) BETWEEN 1 AND 300 AND awarding_body !~ '[[:cntrl:]]'),
  qualification_level text NOT NULL CONSTRAINT program_authorizations_level_known
    CHECK (qualification_level IN ('ug', 'pg', 'ce', 'micro')),
  accreditation_scope text NOT NULL DEFAULT ''
    CONSTRAINT program_authorizations_scope_shape CHECK (char_length(accreditation_scope) <= 2000),
  assessment_rules text NOT NULL DEFAULT ''
    CONSTRAINT program_authorizations_rules_shape CHECK (char_length(assessment_rules) <= 2000),
  recognition_notes text NOT NULL DEFAULT ''
    CONSTRAINT program_authorizations_notes_shape CHECK (char_length(recognition_notes) <= 2000),
  valid_from timestamptz NOT NULL,
  valid_to timestamptz,
  approved_by text NOT NULL CONSTRAINT program_authorizations_approver_format CHECK (approved_by ~ '^[a-z][a-z0-9_]{0,63}$'),
  approval_ref text NOT NULL CONSTRAINT program_authorizations_ref_format CHECK (approval_ref ~ '^[a-z0-9][a-z0-9_.:/#-]{0,127}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT program_authorizations_valid_range CHECK (valid_to IS NULL OR valid_to > valid_from),
  -- One authorization per program version, country and delivery mode at any
  -- time, so the enrollment gate (task 16) never picks between two.
  CONSTRAINT program_authorizations_no_overlap EXCLUDE USING gist (
    program_version_id WITH =, country_code WITH =, delivery_mode WITH =,
    tstzrange(valid_from, valid_to) WITH &&)
);
COMMENT ON TABLE compliance.program_authorizations IS 'Legal authorization of a program version in a country (REG-02, HEF-01).';
COMMENT ON COLUMN compliance.program_authorizations.id IS 'class=internal';
COMMENT ON COLUMN compliance.program_authorizations.program_version_id IS 'class=internal';
COMMENT ON COLUMN compliance.program_authorizations.country_code IS 'class=internal';
COMMENT ON COLUMN compliance.program_authorizations.delivery_mode IS 'class=internal';
COMMENT ON COLUMN compliance.program_authorizations.awarding_body IS 'class=internal';
COMMENT ON COLUMN compliance.program_authorizations.qualification_level IS 'class=internal';
COMMENT ON COLUMN compliance.program_authorizations.accreditation_scope IS 'class=internal';
COMMENT ON COLUMN compliance.program_authorizations.assessment_rules IS 'class=internal';
COMMENT ON COLUMN compliance.program_authorizations.recognition_notes IS 'class=internal';
COMMENT ON COLUMN compliance.program_authorizations.valid_from IS 'class=internal';
COMMENT ON COLUMN compliance.program_authorizations.valid_to IS 'class=internal';
COMMENT ON COLUMN compliance.program_authorizations.approved_by IS 'class=internal';
COMMENT ON COLUMN compliance.program_authorizations.approval_ref IS 'class=internal';
COMMENT ON COLUMN compliance.program_authorizations.created_at IS 'class=internal';
CREATE INDEX program_authorizations_lookup_idx
  ON compliance.program_authorizations (program_version_id, country_code);

CREATE TABLE compliance.program_authorization_locations (
  program_authorization_id uuid NOT NULL REFERENCES compliance.program_authorizations (id),
  location_type text NOT NULL CONSTRAINT program_authorization_locations_type_known
    CHECK (location_type IN ('online', 'country', 'territory', 'centre')),
  -- `*` for online and country-wide; a territory area code or a centre id otherwise.
  location_ref text NOT NULL
    CONSTRAINT program_authorization_locations_ref_shape CHECK (location_ref ~ '^[A-Za-z0-9*][A-Za-z0-9_.:-]{0,63}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (program_authorization_id, location_type, location_ref)
);
COMMENT ON TABLE compliance.program_authorization_locations IS 'Where an authorization permits delivery (03 §2.13).';
COMMENT ON COLUMN compliance.program_authorization_locations.program_authorization_id IS 'class=internal';
COMMENT ON COLUMN compliance.program_authorization_locations.location_type IS 'class=internal';
COMMENT ON COLUMN compliance.program_authorization_locations.location_ref IS 'class=internal';
COMMENT ON COLUMN compliance.program_authorization_locations.created_at IS 'class=internal';

CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON compliance.country_policies
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON compliance.program_authorizations
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('valid_to:once');
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON compliance.program_authorization_locations
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();

-- No TRUNCATE either (fix round 1, N6).
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON compliance.country_policies
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON compliance.program_authorizations
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON compliance.program_authorization_locations
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

-- A child row arrives only together with its parent (fix round 1, B1): a
-- row added later to an existing, approved parent (a band to an approved
-- grade scheme version, a location to an authorization) would change what
-- was approved. A child is accepted only in the transaction that inserted
-- its parent, as recorded in compliance.refdata_new_parents by the parent's insert
-- trigger (fix round 2, P-xmin: neither created_at, which a writer sets,
-- nor xmin, which any update of the parent moves, is a proof). Definer,
-- owned by fn_core_refdata, the only role that reads the registry. The
-- sync tool refuses such a plan first; this is the wall behind it.
CREATE FUNCTION compliance.refuse_late_child_row() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_is_new boolean;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'program_authorization_locations' THEN
      v_is_new := compliance.refdata_parent_is_new('compliance.program_authorizations', NEW.program_authorization_id);
  END CASE;
  IF v_is_new IS NOT TRUE THEN
    RAISE EXCEPTION 'refdata.child_of_existing_row: a compliance.% row is added only with a new parent; add a new version', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION compliance.refuse_late_child_row() IS
  'Child rows of approved reference rows arrive only with a new parent (task 1, B1).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION compliance.refuse_late_child_row() FROM PUBLIC;
CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON compliance.program_authorization_locations
  FOR EACH ROW EXECUTE FUNCTION compliance.refuse_late_child_row();

-- Kind R (D2): app roles read; only app_refdata_sync writes, without DELETE.
-- migration-safety: allow GRANT -- reason: R tables are read by app roles and written only by app_refdata_sync (D2); exact grants are in the RLS manifest
GRANT USAGE ON SCHEMA compliance TO app_api, app_api_hq, app_worker, app_refdata_sync;
GRANT SELECT ON compliance.country_policies, compliance.program_authorizations,
  compliance.program_authorization_locations TO app_api, app_api_hq, app_worker;
GRANT SELECT, INSERT, UPDATE ON compliance.country_policies, compliance.program_authorizations,
  compliance.program_authorization_locations TO app_refdata_sync;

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
CREATE TABLE compliance.refdata_new_parents (
  txid xid8 NOT NULL,
  parent_table text NOT NULL CONSTRAINT refdata_new_parents_table_format
    CHECK (parent_table ~ '^[a-z_]+\.[a-z_]+$'),
  parent_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (txid, parent_table, parent_id)
);
COMMENT ON TABLE compliance.refdata_new_parents IS
  'Reference parents inserted per transaction, for the child-row wall (task 1, P-xmin).';
COMMENT ON COLUMN compliance.refdata_new_parents.txid IS 'class=internal';
COMMENT ON COLUMN compliance.refdata_new_parents.parent_table IS 'class=internal';
COMMENT ON COLUMN compliance.refdata_new_parents.parent_id IS 'class=internal';
COMMENT ON COLUMN compliance.refdata_new_parents.created_at IS 'class=internal';

CREATE FUNCTION compliance.refdata_register_parent() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  DELETE FROM compliance.refdata_new_parents r
   WHERE r.txid < pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot());
  INSERT INTO compliance.refdata_new_parents (txid, parent_table, parent_id)
  VALUES (pg_catalog.pg_current_xact_id(), TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, NEW.id)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION compliance.refdata_register_parent() IS
  'Records a reference parent inserted in this transaction (task 1, P-xmin).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION compliance.refdata_register_parent() FROM PUBLIC;

-- Whether a parent was inserted in this transaction; called only by
-- compliance.refuse_late_child_row(), which runs as the same owner.
CREATE FUNCTION compliance.refdata_parent_is_new(p_table text, p_id uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM compliance.refdata_new_parents r
                  WHERE r.txid = pg_catalog.pg_current_xact_id()
                    AND r.parent_table = p_table AND r.parent_id = p_id);
COMMENT ON FUNCTION compliance.refdata_parent_is_new(text, uuid) IS
  'True when the reference parent was inserted in this transaction (task 1, P-xmin).';
REVOKE ALL ON FUNCTION compliance.refdata_parent_is_new(text, uuid) FROM PUBLIC;

CREATE TRIGGER refdata_register_parent AFTER INSERT ON compliance.program_authorizations
  FOR EACH ROW EXECUTE FUNCTION compliance.refdata_register_parent();

-- Handover to fn_core_refdata, after this module's triggers exist.
GRANT USAGE ON SCHEMA compliance TO fn_core_refdata;
GRANT SELECT, INSERT, DELETE ON compliance.refdata_new_parents TO fn_core_refdata;
GRANT CREATE ON SCHEMA compliance TO fn_core_refdata;
ALTER FUNCTION compliance.refdata_register_parent() OWNER TO fn_core_refdata;
ALTER FUNCTION compliance.refdata_parent_is_new(text, uuid) OWNER TO fn_core_refdata;
ALTER FUNCTION compliance.refuse_late_child_row() OWNER TO fn_core_refdata;
REVOKE CREATE ON SCHEMA compliance FROM fn_core_refdata;
