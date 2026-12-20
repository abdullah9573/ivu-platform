-- Processing purposes and privacy notices (database design D2 kind R, D23;
-- data model 2.3; CMS-ADM-02, SEC-08; Milestone 1 task 1). Consent events
-- (kind T, task 23) refer to a purpose and to the notice version shown.
-- Written only by app_refdata_sync from apps/api/refdata/privacy.json; app
-- roles read. A notice version is immutable once published: a new text is a
-- new version; a version may only be retired.
--
-- Squawk: version numbers are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int

-- migration-safety: allow SECURITY_DEFINER, OWNER_TO, GRANT -- reason: the child-row trigger function is a definer owned by the NOLOGIN fn_core_refdata, as are this module's registry of new parents and its functions (task 1, P-xmin, D9); the grants give that owner the registry and hand over ownership
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads `BEFORE TRUNCATE ON`, `TG_OP IN ('DELETE', 'TRUNCATE')` and the trigger functions' `SELECT ... INTO` as unqualified DML or TRUNCATE in a file whose functions set search_path; every table is schema-qualified and nothing touches the audit schema
CREATE SCHEMA privacy;
COMMENT ON SCHEMA privacy IS 'Privacy: purposes and notices (D2 kind R) and, later, consent, requests and holds (T).';

CREATE TABLE privacy.purposes (
  code text PRIMARY KEY CONSTRAINT purposes_code_format CHECK (code ~ '^[a-z][a-z0-9_]{0,63}$'),
  description text NOT NULL
    CONSTRAINT purposes_description_shape CHECK (char_length(description) BETWEEN 1 AND 2000),
  legal_basis text NOT NULL CONSTRAINT purposes_legal_basis_known CHECK (legal_basis IN (
    'consent', 'contract', 'legal_obligation', 'legitimate_interest', 'vital_interest',
    'public_task')),
  requires_consent boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT purposes_consent_basis CHECK (requires_consent = (legal_basis = 'consent'))
);
COMMENT ON TABLE privacy.purposes IS 'Purposes of processing and their legal basis (03 §2.3).';
COMMENT ON COLUMN privacy.purposes.code IS 'class=public';
COMMENT ON COLUMN privacy.purposes.description IS 'class=public';
COMMENT ON COLUMN privacy.purposes.legal_basis IS 'class=public';
COMMENT ON COLUMN privacy.purposes.requires_consent IS 'class=public';
COMMENT ON COLUMN privacy.purposes.created_at IS 'class=internal';

CREATE TABLE privacy.notices (
  id uuid PRIMARY KEY,
  code text NOT NULL CONSTRAINT notices_code_format CHECK (code ~ '^[a-z][a-z0-9_]{0,63}$'),
  title text NOT NULL
    CONSTRAINT notices_title_shape CHECK (char_length(title) BETWEEN 1 AND 300 AND title !~ '[[:cntrl:]]'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notices_code_unique UNIQUE (code)
);
COMMENT ON TABLE privacy.notices IS 'Privacy notices; the text shown lives in versions (03 §2.3).';
COMMENT ON COLUMN privacy.notices.id IS 'class=public';
COMMENT ON COLUMN privacy.notices.code IS 'class=public';
COMMENT ON COLUMN privacy.notices.title IS 'class=public';
COMMENT ON COLUMN privacy.notices.created_at IS 'class=internal';

CREATE TABLE privacy.notice_versions (
  id uuid PRIMARY KEY,
  notice_id uuid NOT NULL REFERENCES privacy.notices (id),
  version_no integer NOT NULL CONSTRAINT notice_versions_no_positive CHECK (version_no >= 1),
  locale text NOT NULL CONSTRAINT notice_versions_locale_format CHECK (locale ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$'),
  -- NULL: the version applies in every country.
  country_code text CONSTRAINT notice_versions_country_format CHECK (country_code ~ '^[A-Z]{2}$'),
  -- The notice text as a file (core.files, loose, D9; uploads are task 6).
  -- A published version always has its text (fix round 1, D1).
  file_id uuid,
  effective_from date NOT NULL,
  status text NOT NULL CONSTRAINT notice_versions_status_known CHECK (status IN ('published', 'retired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notice_versions_no_unique UNIQUE (notice_id, version_no, locale),
  CONSTRAINT notice_versions_published_text CHECK (status <> 'published' OR file_id IS NOT NULL)
);
COMMENT ON TABLE privacy.notice_versions IS 'Published notice versions, immutable (ISO/IEC TS 27560).';
COMMENT ON COLUMN privacy.notice_versions.id IS 'class=public';
COMMENT ON COLUMN privacy.notice_versions.notice_id IS 'class=public';
COMMENT ON COLUMN privacy.notice_versions.version_no IS 'class=public';
COMMENT ON COLUMN privacy.notice_versions.locale IS 'class=public';
COMMENT ON COLUMN privacy.notice_versions.country_code IS 'class=public';
COMMENT ON COLUMN privacy.notice_versions.file_id IS 'class=internal';
COMMENT ON COLUMN privacy.notice_versions.effective_from IS 'class=public';
COMMENT ON COLUMN privacy.notice_versions.status IS 'class=public';
COMMENT ON COLUMN privacy.notice_versions.created_at IS 'class=internal';

CREATE TABLE privacy.notice_version_purposes (
  notice_version_id uuid NOT NULL REFERENCES privacy.notice_versions (id),
  purpose_code text NOT NULL REFERENCES privacy.purposes (code),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (notice_version_id, purpose_code)
);
COMMENT ON TABLE privacy.notice_version_purposes IS 'The purposes a notice version explains (03 §2.3).';
COMMENT ON COLUMN privacy.notice_version_purposes.notice_version_id IS 'class=public';
COMMENT ON COLUMN privacy.notice_version_purposes.purpose_code IS 'class=public';
COMMENT ON COLUMN privacy.notice_version_purposes.created_at IS 'class=internal';
CREATE INDEX notice_version_purposes_purpose_idx ON privacy.notice_version_purposes (purpose_code);

-- A purpose's legal basis never changes under existing consent records.
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON privacy.purposes
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('description');
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON privacy.notices
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('title');
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON privacy.notice_versions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change('status:retire');
CREATE TRIGGER refdata_immutable BEFORE UPDATE OR DELETE ON privacy.notice_version_purposes
  FOR EACH ROW EXECUTE FUNCTION app.refuse_refdata_change();

-- No TRUNCATE either (fix round 1, N6).
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON privacy.purposes
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON privacy.notices
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON privacy.notice_versions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();
CREATE TRIGGER refdata_no_truncate BEFORE TRUNCATE ON privacy.notice_version_purposes
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_refdata_change();

-- A child row arrives only together with its parent (fix round 1, B1): a
-- row added later to an existing, approved parent (a band to an approved
-- grade scheme version, a location to an authorization) would change what
-- was approved. A child is accepted only in the transaction that inserted
-- its parent, as recorded in privacy.refdata_new_parents by the parent's insert
-- trigger (fix round 2, P-xmin: neither created_at, which a writer sets,
-- nor xmin, which any update of the parent moves, is a proof). Definer,
-- owned by fn_core_refdata, the only role that reads the registry. The
-- sync tool refuses such a plan first; this is the wall behind it.
CREATE FUNCTION privacy.refuse_late_child_row() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_is_new boolean;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'notice_version_purposes' THEN
      v_is_new := privacy.refdata_parent_is_new('privacy.notice_versions', NEW.notice_version_id);
  END CASE;
  IF v_is_new IS NOT TRUE THEN
    RAISE EXCEPTION 'refdata.child_of_existing_row: a privacy.% row is added only with a new parent; add a new version', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION privacy.refuse_late_child_row() IS
  'Child rows of approved reference rows arrive only with a new parent (task 1, B1).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION privacy.refuse_late_child_row() FROM PUBLIC;
CREATE TRIGGER refdata_child_with_parent BEFORE INSERT ON privacy.notice_version_purposes
  FOR EACH ROW EXECUTE FUNCTION privacy.refuse_late_child_row();

-- Kind R (D2): app roles read; only app_refdata_sync writes, without DELETE.
-- migration-safety: allow GRANT -- reason: R tables are read by app roles and written only by app_refdata_sync (D2); exact grants are in the RLS manifest
GRANT USAGE ON SCHEMA privacy TO app_api, app_api_hq, app_worker, app_refdata_sync;
GRANT SELECT ON privacy.purposes, privacy.notices, privacy.notice_versions,
  privacy.notice_version_purposes TO app_api, app_api_hq, app_worker;
GRANT SELECT, INSERT, UPDATE ON privacy.purposes, privacy.notices, privacy.notice_versions,
  privacy.notice_version_purposes TO app_refdata_sync;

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
CREATE TABLE privacy.refdata_new_parents (
  txid xid8 NOT NULL,
  parent_table text NOT NULL CONSTRAINT refdata_new_parents_table_format
    CHECK (parent_table ~ '^[a-z_]+\.[a-z_]+$'),
  parent_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (txid, parent_table, parent_id)
);
COMMENT ON TABLE privacy.refdata_new_parents IS
  'Reference parents inserted per transaction, for the child-row wall (task 1, P-xmin).';
COMMENT ON COLUMN privacy.refdata_new_parents.txid IS 'class=internal';
COMMENT ON COLUMN privacy.refdata_new_parents.parent_table IS 'class=internal';
COMMENT ON COLUMN privacy.refdata_new_parents.parent_id IS 'class=internal';
COMMENT ON COLUMN privacy.refdata_new_parents.created_at IS 'class=internal';

CREATE FUNCTION privacy.refdata_register_parent() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  DELETE FROM privacy.refdata_new_parents r
   WHERE r.txid < pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot());
  INSERT INTO privacy.refdata_new_parents (txid, parent_table, parent_id)
  VALUES (pg_catalog.pg_current_xact_id(), TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, NEW.id)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION privacy.refdata_register_parent() IS
  'Records a reference parent inserted in this transaction (task 1, P-xmin).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION privacy.refdata_register_parent() FROM PUBLIC;

-- Whether a parent was inserted in this transaction; called only by
-- privacy.refuse_late_child_row(), which runs as the same owner.
CREATE FUNCTION privacy.refdata_parent_is_new(p_table text, p_id uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM privacy.refdata_new_parents r
                  WHERE r.txid = pg_catalog.pg_current_xact_id()
                    AND r.parent_table = p_table AND r.parent_id = p_id);
COMMENT ON FUNCTION privacy.refdata_parent_is_new(text, uuid) IS
  'True when the reference parent was inserted in this transaction (task 1, P-xmin).';
REVOKE ALL ON FUNCTION privacy.refdata_parent_is_new(text, uuid) FROM PUBLIC;

CREATE TRIGGER refdata_register_parent AFTER INSERT ON privacy.notice_versions
  FOR EACH ROW EXECUTE FUNCTION privacy.refdata_register_parent();

-- Handover to fn_core_refdata, after this module's triggers exist.
GRANT USAGE ON SCHEMA privacy TO fn_core_refdata;
GRANT SELECT, INSERT, DELETE ON privacy.refdata_new_parents TO fn_core_refdata;
GRANT CREATE ON SCHEMA privacy TO fn_core_refdata;
ALTER FUNCTION privacy.refdata_register_parent() OWNER TO fn_core_refdata;
ALTER FUNCTION privacy.refdata_parent_is_new(text, uuid) OWNER TO fn_core_refdata;
ALTER FUNCTION privacy.refuse_late_child_row() OWNER TO fn_core_refdata;
REVOKE CREATE ON SCHEMA privacy FROM fn_core_refdata;
