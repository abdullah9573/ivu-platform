-- Franchise applications and due diligence (Milestone 1 task 19; SRS FMS-04,
-- FMS-05, FMS-08, §27 FranchiseApplication and DueDiligenceCheck; data model
-- 2.4; database design D1, D3, D8, D9, D13, D14, D18; decision log
-- 2026-12-22).
--
-- franchise.applications          kind T, tenant_id = the reviewing tenant
--                                  (HQ in Phase 1). One row per application.
-- franchise.application_owners     kind T: beneficial owners; the name is a
--                                  key-store envelope under the application's
--                                  data key (D14), never plain text.
-- franchise.application_documents  kind T: the documents attached to an
--                                  application; each names a core.files row
--                                  (loose reference) that passed task 6's
--                                  checks, malware scan included.
-- franchise.due_diligence_checks   kind T: the four HQ checks (risk, finance,
--                                  legal, academic), recorded by HQ reviewers.
--
-- Status steps (FMS-08 "prospect, applicant, due diligence, approved"; the
-- trigger below holds them for every writer but the table owner):
--
--   draft         -> submitted       the applicant, once the form is complete
--   draft, submitted, due_diligence
--                 -> withdrawn       the applicant
--   submitted     -> due_diligence   an HQ reviewer opens the checks
--   due_diligence -> approved        an HQ decider, only when all four checks
--                                    passed and the decider recorded none of
--                                    them (approver != reviewer)
--   submitted, due_diligence
--                 -> rejected        an HQ decider who recorded no check
--
-- approved, rejected and withdrawn are final; the only later change is the
-- created tenant id, written once after core.create_franchise_tenant()
-- created the franchise tenant (`approved`, task 15) from this row. The
-- FMS-08 steps before `approved` live here; no tenant row reaches them.
--
-- Applicants act in self scope (their tenant scope is empty): their rows use
-- the HQ tenant and their own person id (data model 2.19.5). HQ reviewers act
-- in their tenant scope, which holds HQ; the route rules (OpenFGA) decide who
-- may read or decide, the database decides what may change.
--
-- migration-safety: allow GRANT, OWNER_TO -- reason: the status-trigger function is handed to the NOLOGIN fn_franchise_history after its triggers exist; exact grants of the RLS manifest entries (app_api writes the declared columns under per-command policies; fn_core_tenancy reads approved applications for core.create_franchise_tenant(), 02 D3 source reads)

-- ---------------------------------------------------------------------------
-- applications
-- ---------------------------------------------------------------------------

CREATE TABLE franchise.applications (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- The person who applies (loose reference to core.persons): the signed-in
  -- applicant, never copied contact details (data minimisation).
  applicant_person_id uuid NOT NULL,
  -- The tenant the franchise would sit under (loose reference): HQ for a
  -- direct franchise in Phase 1.
  proposed_parent_tenant_id uuid NOT NULL,
  proposed_type text NOT NULL
    CONSTRAINT applications_proposed_type_known CHECK (proposed_type IN ('franchise', 'master_franchise')),
  -- The FMS-02 franchise model the applicant asks for (the agreement fixes
  -- it later, task 20).
  franchise_model text NOT NULL
    CONSTRAINT applications_franchise_model_known
    CHECK (franchise_model IN ('online', 'support_centre', 'hybrid', 'master')),
  legal_entity_name text NOT NULL
    CONSTRAINT applications_legal_entity_name_shape
    CHECK (char_length(legal_entity_name) BETWEEN 1 AND 200 AND legal_entity_name !~ '[[:cntrl:]]'),
  registration_number text
    CONSTRAINT applications_registration_number_shape
    CHECK (registration_number ~ '^[A-Za-z0-9][A-Za-z0-9 ./-]{0,63}$'),
  -- ISO 3166-1 code, a loose reference to ref.countries (checked by the trigger).
  country_code text NOT NULL CONSTRAINT applications_country_code_format CHECK (country_code ~ '^[A-Z]{2}$'),
  city text CONSTRAINT applications_city_shape
    CHECK (char_length(city) BETWEEN 1 AND 100 AND city !~ '[[:cntrl:]]'),
  -- The key-store data key of the owners' names (D14): shredding it erases
  -- them.
  dek_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'draft'
    CONSTRAINT applications_status_known
    CHECK (status IN ('draft', 'submitted', 'due_diligence', 'approved', 'rejected', 'withdrawn')),
  submitted_at timestamptz,
  decided_by uuid,
  decided_at timestamptz,
  decision_reason_code text
    CONSTRAINT applications_decision_reason_format CHECK (decision_reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- The franchise tenant made from this application (loose reference to
  -- core.tenants, whose source_id names this row).
  created_tenant_id uuid,
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT applications_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  -- A master franchise application asks for a master franchise tenant.
  CONSTRAINT applications_model_matches_type
    CHECK ((franchise_model = 'master') = (proposed_type = 'master_franchise')),
  CONSTRAINT applications_draft_unsubmitted CHECK (status <> 'draft' OR submitted_at IS NULL),
  CONSTRAINT applications_submitted_at_set
    CHECK (status IN ('draft', 'withdrawn') OR submitted_at IS NOT NULL),
  CONSTRAINT applications_decided CHECK (
    (status IN ('approved', 'rejected'))
    = (decided_by IS NOT NULL AND decided_at IS NOT NULL AND decision_reason_code IS NOT NULL)),
  -- Nobody decides their own application.
  CONSTRAINT applications_decider_not_applicant CHECK (decided_by <> applicant_person_id),
  CONSTRAINT applications_tenant_only_when_approved
    CHECK (created_tenant_id IS NULL OR status = 'approved')
);
COMMENT ON TABLE franchise.applications IS
  'Franchise applications (FMS-05, SRS §27 FranchiseApplication): written by the applicant while a draft, then decided by HQ.';
COMMENT ON COLUMN franchise.applications.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.applications.id IS 'class=internal';
COMMENT ON COLUMN franchise.applications.applicant_person_id IS 'class=internal';
COMMENT ON COLUMN franchise.applications.proposed_parent_tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.applications.proposed_type IS 'class=internal';
COMMENT ON COLUMN franchise.applications.franchise_model IS 'class=internal';
COMMENT ON COLUMN franchise.applications.legal_entity_name IS 'class=confidential; applicant company data';
COMMENT ON COLUMN franchise.applications.registration_number IS 'class=confidential; applicant company data';
COMMENT ON COLUMN franchise.applications.country_code IS 'class=internal';
COMMENT ON COLUMN franchise.applications.city IS 'class=confidential; applicant company data';
COMMENT ON COLUMN franchise.applications.dek_id IS 'class=internal';
COMMENT ON COLUMN franchise.applications.status IS 'class=internal';
COMMENT ON COLUMN franchise.applications.submitted_at IS 'class=internal';
COMMENT ON COLUMN franchise.applications.decided_by IS 'class=internal';
COMMENT ON COLUMN franchise.applications.decided_at IS 'class=internal';
COMMENT ON COLUMN franchise.applications.decision_reason_code IS 'class=internal';
COMMENT ON COLUMN franchise.applications.created_tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.applications.row_version IS 'class=internal';
COMMENT ON COLUMN franchise.applications.created_at IS 'class=internal';
COMMENT ON COLUMN franchise.applications.updated_at IS 'class=internal';

-- One open application per applicant at a time (abuse limit, decision log
-- 2026-12-22): a draft or one in review.
CREATE UNIQUE INDEX applications_one_open
  ON franchise.applications (tenant_id, applicant_person_id)
  WHERE status IN ('draft', 'submitted', 'due_diligence');
-- The applicant's own list and the HQ queue, newest first by id.
CREATE INDEX applications_applicant_idx ON franchise.applications (tenant_id, applicant_person_id, id);
CREATE INDEX applications_queue_idx ON franchise.applications (tenant_id, status, id);

-- ---------------------------------------------------------------------------
-- owners, documents and checks
-- ---------------------------------------------------------------------------

CREATE TABLE franchise.application_owners (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  application_id uuid NOT NULL,
  -- The owner's full name as a key-store envelope ('IVE' + version 1) under
  -- the application's data key (D14).
  full_name_enc bytea NOT NULL
    CONSTRAINT application_owners_full_name_envelope CHECK (
      pg_catalog.substr(full_name_enc, 1, 4) = '\x49564501'::bytea
      AND pg_catalog.length(full_name_enc) BETWEEN 32 AND 4096),
  -- Share of the company in basis points (10000 = 100 %).
  -- Squawk: a share in basis points, not a key or a counter.
  -- squawk-ignore prefer-bigint-over-int
  ownership_bp integer NOT NULL
    CONSTRAINT application_owners_ownership_range CHECK (ownership_bp BETWEEN 1 AND 10000),
  -- The owner is the applicant themself.
  is_applicant boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, application_id) REFERENCES franchise.applications (tenant_id, id)
);
COMMENT ON TABLE franchise.application_owners IS
  'Beneficial owners of a franchise application (FMS-05); names encrypted under the application key.';
COMMENT ON COLUMN franchise.application_owners.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.application_owners.id IS 'class=internal';
COMMENT ON COLUMN franchise.application_owners.application_id IS 'class=internal';
COMMENT ON COLUMN franchise.application_owners.full_name_enc IS 'class=pii';
COMMENT ON COLUMN franchise.application_owners.ownership_bp IS 'class=confidential; applicant company data';
COMMENT ON COLUMN franchise.application_owners.is_applicant IS 'class=internal';
COMMENT ON COLUMN franchise.application_owners.created_at IS 'class=internal';
CREATE INDEX application_owners_application_idx
  ON franchise.application_owners (tenant_id, application_id);
CREATE UNIQUE INDEX application_owners_one_applicant
  ON franchise.application_owners (tenant_id, application_id) WHERE is_applicant;

CREATE TABLE franchise.application_documents (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  application_id uuid NOT NULL,
  -- What the document evidences (FMS-05): the legal entity, the business
  -- plan, references, funding, jurisdictional documents, ownership, other.
  kind text NOT NULL
    CONSTRAINT application_documents_kind_known CHECK (kind IN (
      'legal_entity', 'business_plan', 'reference', 'funding', 'jurisdictional', 'ownership',
      'other')),
  -- The uploaded file (loose reference to core.files, purpose
  -- franchise.application); the API checks it before it is attached.
  file_id uuid NOT NULL,
  attached_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, application_id) REFERENCES franchise.applications (tenant_id, id),
  CONSTRAINT application_documents_file_once UNIQUE (tenant_id, application_id, file_id)
);
COMMENT ON TABLE franchise.application_documents IS
  'Documents of a franchise application (FMS-05): each names a checked core.files row.';
COMMENT ON COLUMN franchise.application_documents.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.application_documents.id IS 'class=internal';
COMMENT ON COLUMN franchise.application_documents.application_id IS 'class=internal';
COMMENT ON COLUMN franchise.application_documents.kind IS 'class=internal';
COMMENT ON COLUMN franchise.application_documents.file_id IS 'class=internal';
COMMENT ON COLUMN franchise.application_documents.attached_by IS 'class=internal';
COMMENT ON COLUMN franchise.application_documents.created_at IS 'class=internal';

CREATE TABLE franchise.due_diligence_checks (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  application_id uuid NOT NULL,
  check_type text NOT NULL
    CONSTRAINT due_diligence_checks_type_known
    CHECK (check_type IN ('risk', 'finance', 'legal', 'academic')),
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT due_diligence_checks_status_known CHECK (status IN ('pending', 'passed', 'failed')),
  -- The HQ reviewer who opened the checks.
  opened_by uuid NOT NULL,
  -- The HQ reviewer who recorded the outcome, its code and its evidence
  -- (a core.files row of purpose franchise.due_diligence, loose reference).
  reviewer_person_id uuid,
  outcome_reason_code text
    CONSTRAINT due_diligence_checks_reason_format CHECK (outcome_reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  evidence_file_id uuid,
  decided_at timestamptz,
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT due_diligence_checks_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, application_id) REFERENCES franchise.applications (tenant_id, id),
  -- One check of each type per application.
  CONSTRAINT due_diligence_checks_one_per_type UNIQUE (tenant_id, application_id, check_type),
  CONSTRAINT due_diligence_checks_recorded CHECK (
    (status = 'pending')
    = (reviewer_person_id IS NULL AND decided_at IS NULL AND outcome_reason_code IS NULL)),
  CONSTRAINT due_diligence_checks_evidence_when_recorded
    CHECK (evidence_file_id IS NULL OR status <> 'pending')
);
COMMENT ON TABLE franchise.due_diligence_checks IS
  'Due-diligence checks of a franchise application (FMS-05, SRS §27 DueDiligenceCheck): recorded by HQ reviewers.';
COMMENT ON COLUMN franchise.due_diligence_checks.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.due_diligence_checks.id IS 'class=internal';
COMMENT ON COLUMN franchise.due_diligence_checks.application_id IS 'class=internal';
COMMENT ON COLUMN franchise.due_diligence_checks.check_type IS 'class=internal';
COMMENT ON COLUMN franchise.due_diligence_checks.status IS 'class=internal';
COMMENT ON COLUMN franchise.due_diligence_checks.opened_by IS 'class=internal';
COMMENT ON COLUMN franchise.due_diligence_checks.reviewer_person_id IS 'class=internal';
COMMENT ON COLUMN franchise.due_diligence_checks.outcome_reason_code IS 'class=internal';
COMMENT ON COLUMN franchise.due_diligence_checks.evidence_file_id IS 'class=internal';
COMMENT ON COLUMN franchise.due_diligence_checks.decided_at IS 'class=internal';
COMMENT ON COLUMN franchise.due_diligence_checks.row_version IS 'class=internal';
COMMENT ON COLUMN franchise.due_diligence_checks.created_at IS 'class=internal';
COMMENT ON COLUMN franchise.due_diligence_checks.updated_at IS 'class=internal';

-- ---------------------------------------------------------------------------
-- The rules: the trigger functions are in 20261222110150 (they set a
-- search_path, so they live in a file of their own, migration-safety rule)
-- ---------------------------------------------------------------------------

CREATE TRIGGER check_application_change BEFORE INSERT OR UPDATE ON franchise.applications
  FOR EACH ROW EXECUTE FUNCTION franchise.check_application_change();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON franchise.applications
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER record_application_created AFTER INSERT ON franchise.applications
  FOR EACH ROW EXECUTE FUNCTION franchise.record_application_status();
CREATE TRIGGER record_application_status AFTER UPDATE OF status ON franchise.applications
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION franchise.record_application_status();
CREATE TRIGGER check_owner_change BEFORE INSERT OR DELETE ON franchise.application_owners
  FOR EACH ROW EXECUTE FUNCTION franchise.check_application_part_change();
CREATE TRIGGER check_document_change BEFORE INSERT OR DELETE ON franchise.application_documents
  FOR EACH ROW EXECUTE FUNCTION franchise.check_application_part_change();
CREATE TRIGGER check_due_diligence_change BEFORE INSERT OR UPDATE ON franchise.due_diligence_checks
  FOR EACH ROW EXECUTE FUNCTION franchise.check_due_diligence_change();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON franchise.due_diligence_checks
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------

ALTER TABLE franchise.applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.applications FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.application_owners ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.application_owners FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.application_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.application_documents FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.due_diligence_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.due_diligence_checks FORCE ROW LEVEL SECURITY;

-- applications: HQ reviewers in their tenant scope, never a draft (the
-- applicant's unsent work, data minimisation); the applicant on their own
-- rows of the HQ tenant (self scope, data model 2.19.5).
CREATE POLICY t_select ON franchise.applications FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]) AND status <> 'draft');
CREATE POLICY self_select ON franchise.applications FOR SELECT TO app_api
  USING (tenant_id = app.hq_tenant_id() AND applicant_person_id = (SELECT app.person_id()));
CREATE POLICY self_insert ON franchise.applications FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id() AND applicant_person_id = (SELECT app.person_id()));
CREATE POLICY t_update ON franchise.applications FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]) AND status <> 'draft')
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY self_update ON franchise.applications FOR UPDATE TO app_api
  USING (tenant_id = app.hq_tenant_id() AND applicant_person_id = (SELECT app.person_id()))
  WITH CHECK (tenant_id = app.hq_tenant_id() AND applicant_person_id = (SELECT app.person_id()));
CREATE POLICY hq_select ON franchise.applications FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()) AND status <> 'draft');
-- core.create_franchise_tenant() reads the approved source row (02 D3
-- "Source reads across schemas inside definer functions"; D13, V-N5).
CREATE POLICY tenancy_select ON franchise.applications FOR SELECT TO fn_core_tenancy
  USING (status = 'approved');

-- owners and documents: HQ reviewers read in scope, never a draft's; the
-- applicant reads,
-- adds and removes on their own application (the trigger: drafts only).
CREATE POLICY t_select ON franchise.application_owners FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]) AND EXISTS (
    SELECT 1 FROM franchise.applications a
     WHERE a.tenant_id = application_owners.tenant_id AND a.id = application_owners.application_id
       AND a.status <> 'draft'));
CREATE POLICY self_select ON franchise.application_owners FOR SELECT TO app_api
  USING (tenant_id = app.hq_tenant_id() AND EXISTS (
    SELECT 1 FROM franchise.applications a
     WHERE a.tenant_id = application_owners.tenant_id AND a.id = application_owners.application_id
       AND a.applicant_person_id = (SELECT app.person_id())));
CREATE POLICY self_insert ON franchise.application_owners FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id() AND EXISTS (
    SELECT 1 FROM franchise.applications a
     WHERE a.tenant_id = application_owners.tenant_id AND a.id = application_owners.application_id
       AND a.applicant_person_id = (SELECT app.person_id())));
CREATE POLICY self_delete ON franchise.application_owners FOR DELETE TO app_api
  USING (tenant_id = app.hq_tenant_id() AND EXISTS (
    SELECT 1 FROM franchise.applications a
     WHERE a.tenant_id = application_owners.tenant_id AND a.id = application_owners.application_id
       AND a.applicant_person_id = (SELECT app.person_id())));
CREATE POLICY hq_select ON franchise.application_owners FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()) AND EXISTS (
    SELECT 1 FROM franchise.applications a
     WHERE a.tenant_id = application_owners.tenant_id AND a.id = application_owners.application_id
       AND a.status <> 'draft'));

CREATE POLICY t_select ON franchise.application_documents FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]) AND EXISTS (
    SELECT 1 FROM franchise.applications a
     WHERE a.tenant_id = application_documents.tenant_id AND a.id = application_documents.application_id
       AND a.status <> 'draft'));
CREATE POLICY self_select ON franchise.application_documents FOR SELECT TO app_api
  USING (tenant_id = app.hq_tenant_id() AND EXISTS (
    SELECT 1 FROM franchise.applications a
     WHERE a.tenant_id = application_documents.tenant_id
       AND a.id = application_documents.application_id
       AND a.applicant_person_id = (SELECT app.person_id())));
CREATE POLICY self_insert ON franchise.application_documents FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id() AND EXISTS (
    SELECT 1 FROM franchise.applications a
     WHERE a.tenant_id = application_documents.tenant_id
       AND a.id = application_documents.application_id
       AND a.applicant_person_id = (SELECT app.person_id())));
CREATE POLICY self_delete ON franchise.application_documents FOR DELETE TO app_api
  USING (tenant_id = app.hq_tenant_id() AND EXISTS (
    SELECT 1 FROM franchise.applications a
     WHERE a.tenant_id = application_documents.tenant_id
       AND a.id = application_documents.application_id
       AND a.applicant_person_id = (SELECT app.person_id())));
CREATE POLICY hq_select ON franchise.application_documents FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()) AND EXISTS (
    SELECT 1 FROM franchise.applications a
     WHERE a.tenant_id = application_documents.tenant_id AND a.id = application_documents.application_id
       AND a.status <> 'draft'));

-- checks: HQ reviewers only; the applicant sees the application status, not
-- the reviewers' work.
CREATE POLICY t_select ON franchise.due_diligence_checks FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY t_insert ON franchise.due_diligence_checks FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY t_update ON franchise.due_diligence_checks FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_select ON franchise.due_diligence_checks FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON franchise.applications, franchise.application_owners,
  franchise.application_documents, franchise.due_diligence_checks TO app_api, app_api_hq;
GRANT INSERT (tenant_id, applicant_person_id, proposed_parent_tenant_id, proposed_type,
              franchise_model, legal_entity_name, registration_number, country_code, city, dek_id)
  ON franchise.applications TO app_api;
GRANT UPDATE (proposed_type, franchise_model, legal_entity_name, registration_number, country_code,
              city, status, submitted_at, decided_by, decided_at, decision_reason_code,
              created_tenant_id, row_version, updated_at)
  ON franchise.applications TO app_api;
GRANT INSERT (tenant_id, application_id, full_name_enc, ownership_bp, is_applicant), DELETE
  ON franchise.application_owners TO app_api;
GRANT INSERT (tenant_id, application_id, kind, file_id, attached_by), DELETE
  ON franchise.application_documents TO app_api;
GRANT INSERT (tenant_id, application_id, check_type, opened_by)
  ON franchise.due_diligence_checks TO app_api;
GRANT UPDATE (status, reviewer_person_id, outcome_reason_code, evidence_file_id, decided_at,
              row_version, updated_at)
  ON franchise.due_diligence_checks TO app_api;

GRANT USAGE ON SCHEMA franchise TO fn_core_tenancy;
GRANT SELECT ON franchise.applications TO fn_core_tenancy;

-- The timeline trigger function (20261222110150) now belongs to its
-- NOLOGIN owner, the only writer of franchise.status_history; its triggers
-- exist, so the hand-over can happen. ALTER ... OWNER TO needs CREATE on
-- the schema for the new owner; granted only for the hand-over.
GRANT CREATE ON SCHEMA franchise TO fn_franchise_history;
ALTER FUNCTION franchise.record_application_status() OWNER TO fn_franchise_history;
REVOKE CREATE ON SCHEMA franchise FROM fn_franchise_history;
