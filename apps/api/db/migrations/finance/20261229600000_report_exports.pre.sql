-- Pilot financial report exports of the finance module (Milestone 1 task
-- 66; SRS CMS-FIN-06, TEN-05; threat model TOP-6, Q-6; database design D5,
-- D8, D12; data model 2.11).
--
-- finance.report_exports       kind T: one export of one pilot report of a
--                              book for one period, tied to its
--                              core.data_exports request (task 57: a second
--                              person approves it, the size is capped and
--                              audited). Requested by the finance officer;
--                              the CSV package is stored once (`prepared`,
--                              not downloadable) before the core export is
--                              released, then the export becomes `ready`;
--                              the package never changes, so what is
--                              downloaded is what was released.
-- finance.report_export_links  kind T: a five-minute, single-use download
--                              link of a ready export for its requester only,
--                              stored as the SHA-256 of its token; links are
--                              issued for 24 hours after the release.
--
-- The package is formula-safe CSV of IDs, codes and non-negative minor
-- units with their side and currency, never a name or the bill-to details
-- (CMS-FIN-06, SEC-08). Every download is audited by the application in
-- the link's own transaction.
--
-- Squawk: row counts and row versions are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow AUDIT_SCHEMA, GRANT -- reason: nothing here names the audit schema, but the gate reads the trigger clauses of a file whose functions SET search_path as unqualified DML; exact grants of the RLS manifest entries: app_api reads the export tables in its tenant scope and writes the declared columns (D3)

CREATE TABLE finance.report_exports (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- The core.data_exports request (loose, D9: core is another module).
  data_export_id uuid NOT NULL,
  report_code text NOT NULL CONSTRAINT report_exports_report_known CHECK (report_code IN (
    'trial_balance', 'receivables_ageing', 'invoices_collected', 'refunds',
    'deferred_revenue', 'unmatched_reconciliation')),
  period_from date NOT NULL CONSTRAINT report_exports_from_range
    CHECK (period_from >= DATE '2000-01-01' AND period_from < DATE '2200-01-01'),
  period_to date NOT NULL CONSTRAINT report_exports_to_range
    CHECK (period_to >= DATE '2000-01-01' AND period_to < DATE '2200-01-01'),
  -- The size stated in the request (rows, distinct students).
  row_count integer NOT NULL CONSTRAINT report_exports_rows_range
    CHECK (row_count BETWEEN 0 AND 10000),
  subject_count integer NOT NULL CONSTRAINT report_exports_subjects_range
    CHECK (subject_count BETWEEN 0 AND 10000),
  status text NOT NULL DEFAULT 'requested' CONSTRAINT report_exports_status_known
    CHECK (status IN ('requested', 'prepared', 'ready')),
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  -- The CSV package, stored once when the approved export is released.
  package bytea CONSTRAINT report_exports_package_size
    CHECK (octet_length(package) BETWEEN 1 AND 5242880),
  package_sha256 bytea CONSTRAINT report_exports_sha_length
    CHECK (octet_length(package_sha256) = 32),
  -- The rows and distinct students of the stored package: what the core
  -- export is released with.
  package_row_count integer CONSTRAINT report_exports_package_rows_range
    CHECK (package_row_count BETWEEN 0 AND 10000),
  package_subject_count integer CONSTRAINT report_exports_package_subjects_range
    CHECK (package_subject_count BETWEEN 0 AND 10000),
  released_at timestamptz,
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT report_exports_row_version_positive CHECK (row_version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT report_exports_data_export_unique UNIQUE (tenant_id, data_export_id),
  CONSTRAINT report_exports_period_order CHECK (period_to >= period_from),
  CONSTRAINT report_exports_package_fields CHECK (
    (status IN ('prepared', 'ready')) = (package IS NOT NULL)
    AND (status IN ('prepared', 'ready')) = (package_sha256 IS NOT NULL)
    AND (status IN ('prepared', 'ready')) = (package_row_count IS NOT NULL)
    AND (status IN ('prepared', 'ready')) = (package_subject_count IS NOT NULL)
    AND (status = 'ready') = (released_at IS NOT NULL))
);
COMMENT ON TABLE finance.report_exports IS
  'Exports of pilot financial reports, each tied to an approved core.data_exports request; the CSV package is stored once (CMS-FIN-06, TEN-05).';
COMMENT ON COLUMN finance.report_exports.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.report_exports.id IS 'class=internal';
COMMENT ON COLUMN finance.report_exports.data_export_id IS 'class=internal';
COMMENT ON COLUMN finance.report_exports.report_code IS 'class=internal';
COMMENT ON COLUMN finance.report_exports.period_from IS 'class=internal';
COMMENT ON COLUMN finance.report_exports.period_to IS 'class=internal';
COMMENT ON COLUMN finance.report_exports.row_count IS 'class=internal';
COMMENT ON COLUMN finance.report_exports.subject_count IS 'class=internal';
COMMENT ON COLUMN finance.report_exports.status IS 'class=internal';
COMMENT ON COLUMN finance.report_exports.requested_by IS 'class=internal';
COMMENT ON COLUMN finance.report_exports.requested_at IS 'class=internal';
COMMENT ON COLUMN finance.report_exports.package IS 'class=confidential';
COMMENT ON COLUMN finance.report_exports.package_sha256 IS 'class=internal';
COMMENT ON COLUMN finance.report_exports.package_row_count IS 'class=internal';
COMMENT ON COLUMN finance.report_exports.package_subject_count IS 'class=internal';
COMMENT ON COLUMN finance.report_exports.released_at IS 'class=internal';
COMMENT ON COLUMN finance.report_exports.row_version IS 'class=internal';
COMMENT ON COLUMN finance.report_exports.updated_at IS 'class=internal';

CREATE INDEX report_exports_requester_idx
  ON finance.report_exports (tenant_id, requested_by, id);

CREATE TABLE finance.report_export_links (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  report_export_id uuid NOT NULL,
  -- SHA-256 of the token; the token itself is returned once and never stored.
  token_sha256 bytea NOT NULL CONSTRAINT report_export_links_sha_length
    CHECK (octet_length(token_sha256) = 32),
  -- The requester the link was made for (set by the guard).
  person_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, report_export_id) REFERENCES finance.report_exports (tenant_id, id),
  CONSTRAINT report_export_links_token_unique UNIQUE (tenant_id, token_sha256),
  CONSTRAINT report_export_links_window CHECK (
    expires_at > created_at AND expires_at <= created_at + interval '10 minutes')
);
COMMENT ON TABLE finance.report_export_links IS
  'Five-minute, single-use download links of ready report exports, for their requester only (CMS-FIN-06).';
COMMENT ON COLUMN finance.report_export_links.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.report_export_links.id IS 'class=internal';
COMMENT ON COLUMN finance.report_export_links.report_export_id IS 'class=internal';
COMMENT ON COLUMN finance.report_export_links.token_sha256 IS 'class=confidential';
COMMENT ON COLUMN finance.report_export_links.person_id IS 'class=internal';
COMMENT ON COLUMN finance.report_export_links.created_at IS 'class=internal';
COMMENT ON COLUMN finance.report_export_links.expires_at IS 'class=internal';
COMMENT ON COLUMN finance.report_export_links.used_at IS 'class=internal';

CREATE INDEX report_export_links_export_idx
  ON finance.report_export_links (tenant_id, report_export_id);

-- ---------------------------------------------------------------------------
-- Guards (every role, the table owner included; D8)
-- ---------------------------------------------------------------------------

-- Exports: requested by the acting person (requester, times from the
-- clock); requested -> prepared only by the requester, with the package,
-- its SHA-256 and its counts stored once; prepared -> ready only by the
-- requester and only after the application released the core export
-- (which refuses an export without the second approval), the package
-- unchanged; nothing else ever changes.
CREATE FUNCTION finance.guard_report_export_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.immutable: report exports are never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := finance.document_actor();
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'requested' OR NEW.package IS NOT NULL OR NEW.package_sha256 IS NOT NULL THEN
      RAISE EXCEPTION 'finance.status_step_invalid: a report export starts as requested'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.requested_by := v_actor;
    NEW.requested_at := pg_catalog.now();
    NEW.released_at := NULL;
    NEW.row_version := 1;
    NEW.updated_at := NEW.requested_at;
    RETURN NEW;
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.data_export_id, NEW.report_code, NEW.period_from,
      NEW.period_to, NEW.row_count, NEW.subject_count, NEW.requested_by, NEW.requested_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.data_export_id, OLD.report_code, OLD.period_from,
      OLD.period_to, OLD.row_count, OLD.subject_count, OLD.requested_by, OLD.requested_at) THEN
    RAISE EXCEPTION 'finance.immutable: only the package of a report export is stored'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_actor <> OLD.requested_by THEN
    RAISE EXCEPTION 'finance.report_export_not_found: only the requester packages an export'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.status = 'requested' AND NEW.status = 'prepared' THEN
    IF NEW.package IS NULL OR NEW.package_sha256 IS NULL
       OR pg_catalog.sha256(NEW.package) <> NEW.package_sha256
       OR NEW.package_row_count IS NULL OR NEW.package_subject_count IS NULL THEN
      RAISE EXCEPTION 'finance.report_package_invalid: the package, its hash and its counts are required'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.released_at := NULL;
  ELSIF OLD.status = 'prepared' AND NEW.status = 'ready' THEN
    IF (NEW.package, NEW.package_sha256, NEW.package_row_count, NEW.package_subject_count)
       IS DISTINCT FROM
       (OLD.package, OLD.package_sha256, OLD.package_row_count, OLD.package_subject_count) THEN
      RAISE EXCEPTION 'finance.immutable: a prepared package never changes'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.released_at := pg_catalog.now();
  ELSE
    RAISE EXCEPTION 'finance.status_step_invalid: report export % -> % is not allowed',
      OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_report_export_change() IS
  'BEFORE trigger: report exports requested by the acting person, packaged once by the requester (CMS-FIN-06).';
REVOKE ALL ON FUNCTION finance.guard_report_export_change() FROM PUBLIC;

-- Links: made by the export's requester for a ready export within 24 hours
-- of its release, for five minutes (person and times from the context);
-- used once, by that person, before it expires; nothing else ever changes.
CREATE FUNCTION finance.guard_report_export_link_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.immutable: download links are never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := finance.document_actor();
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM finance.report_exports e
                    WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.report_export_id
                      AND e.status = 'ready' AND e.requested_by = v_actor
                      AND e.released_at > pg_catalog.now() - interval '24 hours') THEN
      RAISE EXCEPTION 'finance.report_export_not_found: no ready export of the caller'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.person_id := v_actor;
    NEW.created_at := pg_catalog.now();
    NEW.expires_at := NEW.created_at + interval '5 minutes';
    NEW.used_at := NULL;
    RETURN NEW;
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.report_export_id, NEW.token_sha256, NEW.person_id,
      NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.report_export_id, OLD.token_sha256, OLD.person_id,
      OLD.created_at, OLD.expires_at)
     OR OLD.used_at IS NOT NULL OR NEW.used_at IS NULL
     OR v_actor <> OLD.person_id OR OLD.expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'finance.report_link_invalid: a link is used once, by its person, before it expires'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.used_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_report_export_link_change() IS
  'BEFORE trigger: download links of a ready export, for its requester, five minutes, single use (CMS-FIN-06).';
REVOKE ALL ON FUNCTION finance.guard_report_export_link_change() FROM PUBLIC;

CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON finance.report_exports
  FOR EACH ROW EXECUTE FUNCTION finance.guard_report_export_change();
CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON finance.report_export_links
  FOR EACH ROW EXECUTE FUNCTION finance.guard_report_export_link_change();
CREATE TRIGGER refuse_tenant_key_change BEFORE UPDATE ON finance.report_exports
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER refuse_tenant_key_change BEFORE UPDATE ON finance.report_export_links
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.report_exports
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.report_export_links
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- Row-level security (kind T, D2, D3)
-- ---------------------------------------------------------------------------

ALTER TABLE finance.report_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.report_exports FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.report_export_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.report_export_links FORCE ROW LEVEL SECURITY;

-- An export and its package are its requester's only, also in the
-- database (defence in depth, task 66 security review); links likewise.
CREATE POLICY report_exports_select ON finance.report_exports FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND requested_by = (SELECT app.person_id()));
CREATE POLICY report_exports_insert ON finance.report_exports FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY report_exports_update ON finance.report_exports FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND requested_by = (SELECT app.person_id()))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND requested_by = (SELECT app.person_id()));
CREATE POLICY report_export_links_select ON finance.report_export_links FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND person_id = (SELECT app.person_id()));
CREATE POLICY report_export_links_insert ON finance.report_export_links FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY report_export_links_update ON finance.report_export_links FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND person_id = (SELECT app.person_id()))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND person_id = (SELECT app.person_id()));

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON finance.report_exports, finance.report_export_links TO app_api;
GRANT INSERT (tenant_id, data_export_id, report_code, period_from, period_to, row_count,
              subject_count)
  ON finance.report_exports TO app_api;
GRANT UPDATE (status, package, package_sha256, package_row_count, package_subject_count)
  ON finance.report_exports TO app_api;
GRANT INSERT (tenant_id, report_export_id, token_sha256) ON finance.report_export_links TO app_api;
GRANT UPDATE (used_at) ON finance.report_export_links TO app_api;
