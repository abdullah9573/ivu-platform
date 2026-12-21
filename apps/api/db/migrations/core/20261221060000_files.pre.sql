-- core.files: human-managed documents in S3 (data model 2.2 `files`;
-- database design D3, D8, D11, D18; threat model data classes; Milestone 1
-- task 6; decision log 2026-12-21).
--
-- One row per uploaded document. The bytes live in S3; the row keeps the
-- server-built object key, the pinned object version, the SHA-256 and size
-- the uploader declared, the content type, the classification, the
-- retention category and the scan result. AI payloads never come here (D11).
--
-- The object key is a generated column: `tenants/<tenant>/files/<id>`, or
-- `sensitive/<tenant>/files/<id>` for a sensitive file (its own prefix and
-- KMS key, threat model "Sensitive" row). Neither the client nor the API
-- can choose it, so an upload can only ever land under its own tenant's
-- prefix.
--
-- Status steps (the trigger holds them for every writer):
--   awaiting_upload -> uploaded           the uploader says the upload is done (API)
--   uploaded        -> available          size, SHA-256, malware scan and type all
--                                         check out; the version is pinned (worker)
--   uploaded        -> rejected           any check failed, with a reason (worker)
-- available and rejected are final. A file is downloadable only when it is
-- available, which needs scan_status clean and a pinned version (CHECK):
-- pending and scan-errored files never are (fail closed).

CREATE TABLE core.files (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- What the file is for, from the reviewed registry in code
  -- (modules/files/files/domain/file-purposes.ts): it decides the module,
  -- classification, retention category, allowed types and size limit.
  purpose text NOT NULL
    CONSTRAINT files_purpose_format CHECK (purpose ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]{0,62}$'),
  module text NOT NULL CONSTRAINT files_module_format CHECK (module ~ '^[a-z][a-z0-9_]{0,31}$'),
  -- Whose document it is, when it belongs to a person (loose reference to
  -- core.persons; set by the module routes that upload for a person).
  owner_person_id uuid,
  s3_key text NOT NULL GENERATED ALWAYS AS (
    CASE WHEN classification = 'sensitive' THEN 'sensitive/' ELSE 'tenants/' END
      || tenant_id::text || '/files/' || id::text
  ) STORED,
  -- The object version that passed every check; downloads name it, so a
  -- later write to the same key is never served (S3 versioning). S3 version
  -- ids are opaque URL-ready strings of up to 1024 bytes that may hold `+`,
  -- `/` and `=`; anything else is refused (fail closed), and so is the
  -- literal `null` S3 gives an unversioned object, which can be overwritten.
  s3_version_id text CONSTRAINT files_version_format CHECK (
    s3_version_id ~ '^[A-Za-z0-9._+/=-]+$' AND pg_catalog.length(s3_version_id) <= 1024
    AND s3_version_id <> 'null'),
  sha256 bytea NOT NULL CONSTRAINT files_sha256_size CHECK (pg_catalog.length(sha256) = 32),
  size_bytes bigint NOT NULL CONSTRAINT files_size_range CHECK (size_bytes BETWEEN 1 AND 104857600),
  content_type text NOT NULL
    CONSTRAINT files_content_type_known CHECK (content_type IN ('application/pdf', 'image/png', 'image/jpeg')),
  classification text NOT NULL
    CONSTRAINT files_classification_known CHECK (classification IN ('public', 'internal', 'confidential', 'sensitive')),
  -- A data category of privacy.retention_rules (data model 2.3), as a code.
  retention_category text NOT NULL
    CONSTRAINT files_retention_category_format CHECK (retention_category ~ '^[a-z][a-z0-9_]{0,63}$'),
  status text NOT NULL DEFAULT 'awaiting_upload'
    CONSTRAINT files_status_known CHECK (status IN ('awaiting_upload', 'uploaded', 'available', 'rejected')),
  scan_status text NOT NULL DEFAULT 'pending'
    CONSTRAINT files_scan_status_known CHECK (scan_status IN ('pending', 'clean', 'infected', 'error')),
  rejection_reason text CONSTRAINT files_rejection_reason_known CHECK (rejection_reason IN (
    'object_missing', 'size_mismatch', 'checksum_mismatch', 'infected', 'scan_failed', 'type_mismatch')),
  -- The person who asked for the upload (loose reference to core.persons).
  uploaded_by uuid NOT NULL,
  -- The presigned upload stops working at this time.
  upload_expires_at timestamptz NOT NULL,
  uploaded_at timestamptz,
  scanned_at timestamptz,
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1 CONSTRAINT files_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT files_upload_window CHECK (
    upload_expires_at > created_at AND upload_expires_at <= created_at + interval '15 minutes'),
  CONSTRAINT files_available_needs_clean_version CHECK (
    status <> 'available' OR (scan_status = 'clean' AND s3_version_id IS NOT NULL AND scanned_at IS NOT NULL)),
  CONSTRAINT files_rejected_has_reason CHECK ((status = 'rejected') = (rejection_reason IS NOT NULL)),
  CONSTRAINT files_infected_is_rejected CHECK (
    scan_status <> 'infected' OR (status = 'rejected' AND rejection_reason = 'infected')),
  CONSTRAINT files_uploaded_at_set CHECK ((status = 'awaiting_upload') = (uploaded_at IS NULL))
);
COMMENT ON TABLE core.files IS
  'Human-managed documents in S3 (data model 2.2; D11): key, version, hash, type, classification, scan result. Not for AI payloads.';
COMMENT ON COLUMN core.files.tenant_id IS 'class=internal';
COMMENT ON COLUMN core.files.id IS 'class=internal';
COMMENT ON COLUMN core.files.purpose IS 'class=internal';
COMMENT ON COLUMN core.files.module IS 'class=internal';
COMMENT ON COLUMN core.files.owner_person_id IS 'class=internal';
COMMENT ON COLUMN core.files.s3_key IS 'class=internal';
COMMENT ON COLUMN core.files.s3_version_id IS 'class=internal';
COMMENT ON COLUMN core.files.sha256 IS 'class=internal';
COMMENT ON COLUMN core.files.size_bytes IS 'class=internal';
COMMENT ON COLUMN core.files.content_type IS 'class=internal';
COMMENT ON COLUMN core.files.classification IS 'class=internal';
COMMENT ON COLUMN core.files.retention_category IS 'class=internal';
COMMENT ON COLUMN core.files.status IS 'class=internal';
COMMENT ON COLUMN core.files.scan_status IS 'class=internal';
COMMENT ON COLUMN core.files.rejection_reason IS 'class=internal';
COMMENT ON COLUMN core.files.uploaded_by IS 'class=internal';
COMMENT ON COLUMN core.files.upload_expires_at IS 'class=internal';
COMMENT ON COLUMN core.files.uploaded_at IS 'class=internal';
COMMENT ON COLUMN core.files.scanned_at IS 'class=internal';
COMMENT ON COLUMN core.files.row_version IS 'class=internal';
COMMENT ON COLUMN core.files.created_at IS 'class=internal';
COMMENT ON COLUMN core.files.updated_at IS 'class=internal';

-- ---------------------------------------------------------------------------
-- Status rules
-- ---------------------------------------------------------------------------

CREATE FUNCTION core.check_file_change() RETURNS trigger
  LANGUAGE plpgsql
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'awaiting_upload' OR NEW.scan_status <> 'pending'
       OR NEW.rejection_reason IS NOT NULL OR NEW.s3_version_id IS NOT NULL
       OR NEW.uploaded_at IS NOT NULL OR NEW.scanned_at IS NOT NULL THEN
      RAISE EXCEPTION 'core.file_start: a file starts awaiting its upload, not scanned'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.purpose IS DISTINCT FROM OLD.purpose
     OR NEW.module IS DISTINCT FROM OLD.module
     OR NEW.owner_person_id IS DISTINCT FROM OLD.owner_person_id
     OR NEW.sha256 IS DISTINCT FROM OLD.sha256
     OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes
     OR NEW.content_type IS DISTINCT FROM OLD.content_type
     OR NEW.classification IS DISTINCT FROM OLD.classification
     OR NEW.retention_category IS DISTINCT FROM OLD.retention_category
     OR NEW.uploaded_by IS DISTINCT FROM OLD.uploaded_by
     OR NEW.upload_expires_at IS DISTINCT FROM OLD.upload_expires_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'core.file_fixed: what was declared for a file never changes'
      USING ERRCODE = '23514';
  END IF;
  IF OLD.status IN ('available', 'rejected') THEN
    RAISE EXCEPTION 'core.file_final: a % file never changes', OLD.status
      USING ERRCODE = '23514';
  END IF;
  IF NOT (
       (OLD.status = 'awaiting_upload' AND NEW.status = 'uploaded')
    OR (OLD.status = 'uploaded' AND NEW.status IN ('available', 'rejected'))
  ) THEN
    RAISE EXCEPTION 'core.file_transition: % -> % is not allowed', OLD.status, NEW.status
      USING ERRCODE = '23514';
  END IF;
  -- The scan result, version and times are written once, with the final step.
  IF NEW.status = 'uploaded' AND (NEW.scan_status <> 'pending' OR NEW.s3_version_id IS NOT NULL
                                  OR NEW.scanned_at IS NOT NULL) THEN
    RAISE EXCEPTION 'core.file_scan_early: a file is checked only after its upload'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.status <> 'uploaded' AND NEW.uploaded_at IS DISTINCT FROM OLD.uploaded_at THEN
    RAISE EXCEPTION 'core.file_fixed: the upload time never changes'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.check_file_change() IS
  'BEFORE INSERT OR UPDATE trigger: the file status steps (Milestone 1 task 6).';
REVOKE ALL ON FUNCTION core.check_file_change() FROM PUBLIC;

CREATE TRIGGER check_file_change BEFORE INSERT OR UPDATE ON core.files
  FOR EACH ROW EXECUTE FUNCTION core.check_file_change();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON core.files
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

-- ---------------------------------------------------------------------------
-- Row-level security: the API in the caller's scope, the worker in the
-- job's tenant only (D3, D17). No DELETE (D8); no all-tenant HQ access.
-- ---------------------------------------------------------------------------

ALTER TABLE core.files ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.files FORCE ROW LEVEL SECURITY;
CREATE POLICY files_select ON core.files FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY files_insert ON core.files FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY files_update ON core.files FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY files_worker_select ON core.files FOR SELECT TO app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY files_worker_update ON core.files FOR UPDATE TO app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

-- migration-safety: allow GRANT -- reason: exact grants of the manifest entry: the API inserts declared columns and marks the upload done; only the worker writes the scan result and the pinned version; no DELETE (D8)
GRANT SELECT ON core.files TO app_api, app_worker;
GRANT INSERT (tenant_id, purpose, module, owner_person_id, sha256, size_bytes, content_type,
              classification, retention_category, uploaded_by, upload_expires_at)
  ON core.files TO app_api;
GRANT UPDATE (status, uploaded_at, row_version, updated_at) ON core.files TO app_api;
GRANT UPDATE (status, scan_status, rejection_reason, s3_version_id, scanned_at, row_version,
              updated_at)
  ON core.files TO app_worker;
