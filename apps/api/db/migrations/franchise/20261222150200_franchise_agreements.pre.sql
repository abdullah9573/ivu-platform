-- Franchise agreements, franchise types and territory rights (Milestone 1
-- task 20; SRS FMS-02, FMS-03, FMS-06, §27 FranchiseAgreementVersion; data
-- model 2.4; database design D1, D3, D8, D9; decision log 2026-12-22).
--
-- franchise.agreements           kind T, tenant_id = the franchise. One per
--                                franchise; names the approved application.
-- franchise.agreement_versions   kind T: the terms (franchise type, term,
--                                renewal notice), signed evidence and status
--                                (draft, signed, withdrawn). Immutable once
--                                signed or withdrawn (FMS-06).
-- franchise.agreement_programs   kind T: the programs a version may sell
--                                (the commercial permission the enrollment
--                                gate checks, data model 3.4).
-- franchise.agreement_services   kind T: the permitted services (FMS-02).
-- franchise.agreement_approvals  kind T, append-only: the HQ approvals of a
--                                version (approval history, FMS-06).
-- franchise.territory_rights     kind T: exclusive or non-exclusive rights on
--                                an administrative area for a period, with
--                                the online recruitment rule (FMS-03).
-- franchise.centre_requests      kind T: a franchise's request for a centre;
--                                refused unless the agreement permits one
--                                (FMS-02). Deciding it and creating the
--                                centre tenant come with learning centres
--                                (Phase 4, OPS-04).
--
-- The rules are in 20261222150100. HQ staff write agreements in their tenant
-- scope (it holds HQ and, by inheritance, the franchise); franchise staff
-- read their own tenant's rows and may file a centre request.
--
-- migration-safety: allow GRANT, OWNER_TO -- reason: hands the overlap trigger and the gate read to the NOLOGIN fn_franchise_agreements and the timeline trigger to fn_franchise_history after their triggers exist; exact grants of the RLS manifest entries (app_api writes the declared columns under per-command policies; fn_franchise_agreements reads every franchise's agreements and rights inside its definers; fn_franchise_history writes agreement timeline rows)

-- ---------------------------------------------------------------------------
-- agreements and versions
-- ---------------------------------------------------------------------------

CREATE TABLE franchise.agreements (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- The approved application the franchise tenant was created from (a
  -- plain reference: the application belongs to HQ, the reviewing tenant).
  application_id uuid NOT NULL,
  -- draft and signed in this task; active (task 21), expired and
  -- terminated (tasks 50 to 52) come with their steps.
  status text NOT NULL DEFAULT 'draft'
    CONSTRAINT agreements_status_known
    CHECK (status IN ('draft', 'signed', 'active', 'expired', 'terminated')),
  created_by uuid NOT NULL,
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT agreements_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  -- One agreement per franchise relationship (data model 2.4); renewals
  -- and amendments are new versions.
  CONSTRAINT agreements_one_per_franchise UNIQUE (tenant_id)
);
COMMENT ON TABLE franchise.agreements IS
  'Franchise agreements (FMS-06): one per franchise, versioned in agreement_versions.';
COMMENT ON COLUMN franchise.agreements.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.agreements.id IS 'class=internal';
COMMENT ON COLUMN franchise.agreements.application_id IS 'class=internal';
COMMENT ON COLUMN franchise.agreements.status IS 'class=internal';
COMMENT ON COLUMN franchise.agreements.created_by IS 'class=internal';
COMMENT ON COLUMN franchise.agreements.row_version IS 'class=internal';
COMMENT ON COLUMN franchise.agreements.created_at IS 'class=internal';
COMMENT ON COLUMN franchise.agreements.updated_at IS 'class=internal';

CREATE TABLE franchise.agreement_versions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  agreement_id uuid NOT NULL,
  -- Squawk: a small version counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  version_no integer NOT NULL CONSTRAINT agreement_versions_version_no_range
    CHECK (version_no BETWEEN 1 AND 1000),
  -- FMS-02 franchise models; master franchises open in Phase 3.
  franchise_type text NOT NULL
    CONSTRAINT agreement_versions_type_known
    CHECK (franchise_type IN ('online', 'support_centre', 'hybrid', 'master')),
  effective_from date NOT NULL,
  expires_on date NOT NULL,
  -- Squawk: a number of days, not a key.
  -- squawk-ignore prefer-bigint-over-int
  renewal_notice_days integer NOT NULL
    CONSTRAINT agreement_versions_notice_range CHECK (renewal_notice_days BETWEEN 1 AND 730),
  -- The day renewal notices start (FMS-10; task 50 sends them).
  renewal_notice_on date GENERATED ALWAYS AS (expires_on - renewal_notice_days) STORED,
  -- FMS-01: sub-franchising is disabled unless expressly authorized, and
  -- only a master franchise may have it.
  sub_franchising_allowed boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'draft'
    CONSTRAINT agreement_versions_status_known CHECK (status IN ('draft', 'signed', 'withdrawn')),
  prepared_by uuid NOT NULL,
  -- The signed document (a checked core.files row of purpose
  -- franchise.agreement, loose reference) and what the ESignatureProvider
  -- recorded for it (milestone Q-19).
  signed_file_id uuid,
  signature_provider text
    CONSTRAINT agreement_versions_provider_format CHECK (signature_provider ~ '^[a-z][a-z0-9-]{0,31}$'),
  signature_reference text
    CONSTRAINT agreement_versions_reference_format
    CHECK (signature_reference ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  evidence_recorded_by uuid,
  evidence_recorded_at timestamptz,
  signed_at timestamptz,
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT agreement_versions_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, agreement_id) REFERENCES franchise.agreements (tenant_id, id),
  CONSTRAINT agreement_versions_number_once UNIQUE (tenant_id, agreement_id, version_no),
  CONSTRAINT agreement_versions_term CHECK (expires_on > effective_from),
  CONSTRAINT agreement_versions_notice_in_term
    CHECK (expires_on - renewal_notice_days > effective_from),
  CONSTRAINT agreement_versions_sub_franchising_master
    CHECK (NOT sub_franchising_allowed OR franchise_type = 'master'),
  CONSTRAINT agreement_versions_evidence_whole CHECK (
    (signed_file_id IS NULL) = (signature_provider IS NULL)
    AND (signed_file_id IS NULL) = (signature_reference IS NULL)
    AND (signed_file_id IS NULL) = (evidence_recorded_by IS NULL)
    AND (signed_file_id IS NULL) = (evidence_recorded_at IS NULL)),
  CONSTRAINT agreement_versions_signed
    CHECK ((status = 'signed') = (signed_at IS NOT NULL)
           AND (status <> 'signed' OR signed_file_id IS NOT NULL))
);
COMMENT ON TABLE franchise.agreement_versions IS
  'Versions of a franchise agreement (FMS-02, FMS-06, SRS §27 FranchiseAgreementVersion): immutable once signed.';
COMMENT ON COLUMN franchise.agreement_versions.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.id IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.agreement_id IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.version_no IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.franchise_type IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.effective_from IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.expires_on IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.renewal_notice_days IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.renewal_notice_on IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.sub_franchising_allowed IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.status IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.prepared_by IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.signed_file_id IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.signature_provider IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.signature_reference IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.evidence_recorded_by IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.evidence_recorded_at IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.signed_at IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.row_version IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.created_at IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_versions.updated_at IS 'class=internal';
-- One draft at a time per agreement.
CREATE UNIQUE INDEX agreement_versions_one_draft
  ON franchise.agreement_versions (tenant_id, agreement_id) WHERE status = 'draft';

-- ---------------------------------------------------------------------------
-- parts of a version
-- ---------------------------------------------------------------------------

CREATE TABLE franchise.agreement_programs (
  tenant_id uuid NOT NULL,
  agreement_version_id uuid NOT NULL,
  -- A curriculum program (loose reference; the API checks it exists).
  program_id uuid NOT NULL,
  -- The most students the franchise may enrol in it (FMS-02); NULL: no cap
  -- in the agreement.
  -- Squawk: a head count, not a key.
  -- squawk-ignore prefer-bigint-over-int
  capacity integer CONSTRAINT agreement_programs_capacity_range CHECK (capacity BETWEEN 1 AND 1000000),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, agreement_version_id, program_id),
  FOREIGN KEY (tenant_id, agreement_version_id) REFERENCES franchise.agreement_versions (tenant_id, id)
);
COMMENT ON TABLE franchise.agreement_programs IS
  'The programs an agreement version may sell (the commercial permission, data model 3.4).';
COMMENT ON COLUMN franchise.agreement_programs.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_programs.agreement_version_id IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_programs.program_id IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_programs.capacity IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_programs.created_at IS 'class=internal';

CREATE TABLE franchise.agreement_services (
  tenant_id uuid NOT NULL,
  agreement_version_id uuid NOT NULL,
  service_code text NOT NULL
    CONSTRAINT agreement_services_code_known CHECK (service_code IN (
      'recruitment', 'admissions_support', 'learner_support', 'centre_operations',
      'exam_invigilation')),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, agreement_version_id, service_code),
  FOREIGN KEY (tenant_id, agreement_version_id) REFERENCES franchise.agreement_versions (tenant_id, id)
);
COMMENT ON TABLE franchise.agreement_services IS 'Permitted services of an agreement version (FMS-02).';
COMMENT ON COLUMN franchise.agreement_services.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_services.agreement_version_id IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_services.service_code IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_services.created_at IS 'class=internal';

CREATE TABLE franchise.agreement_approvals (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  agreement_version_id uuid NOT NULL,
  approver_person_id uuid NOT NULL,
  -- The signed document the approver reviewed: equal to the version's
  -- evidence when approved (commit security review of task 20).
  signed_file_id uuid NOT NULL,
  reason_code text NOT NULL
    CONSTRAINT agreement_approvals_reason_format CHECK (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  approved_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, agreement_version_id) REFERENCES franchise.agreement_versions (tenant_id, id),
  -- Each person approves a version once: two approvals are two people.
  CONSTRAINT agreement_approvals_once UNIQUE (tenant_id, agreement_version_id, approver_person_id)
);
COMMENT ON TABLE franchise.agreement_approvals IS
  'HQ approvals of agreement versions (FMS-06 approval history): append-only.';
COMMENT ON COLUMN franchise.agreement_approvals.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_approvals.id IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_approvals.agreement_version_id IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_approvals.approver_person_id IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_approvals.signed_file_id IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_approvals.reason_code IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_approvals.approved_at IS 'class=internal';

-- Everyone who changed a version's content (commit security review of
-- task 20): written only by the definer trigger
-- franchise.record_agreement_contributor() (owner fn_franchise_history);
-- append-only. No contributor approves the version (four eyes).
CREATE TABLE franchise.agreement_contributors (
  tenant_id uuid NOT NULL,
  agreement_version_id uuid NOT NULL,
  person_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, agreement_version_id, person_id),
  FOREIGN KEY (tenant_id, agreement_version_id) REFERENCES franchise.agreement_versions (tenant_id, id)
);
COMMENT ON TABLE franchise.agreement_contributors IS
  'People who changed an agreement version''s content; none of them approves it (four eyes, task 20).';
COMMENT ON COLUMN franchise.agreement_contributors.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_contributors.agreement_version_id IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_contributors.person_id IS 'class=internal';
COMMENT ON COLUMN franchise.agreement_contributors.created_at IS 'class=internal';

CREATE TABLE franchise.territory_rights (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  agreement_version_id uuid NOT NULL,
  territory_id uuid NOT NULL REFERENCES franchise.territories (id),
  exclusivity text NOT NULL
    CONSTRAINT territory_rights_exclusivity_known CHECK (exclusivity IN ('exclusive', 'non_exclusive')),
  -- FMS-03 online recruitment rule: whether the franchise may recruit
  -- students of this area online.
  online_recruitment_rule text NOT NULL DEFAULT 'allowed'
    CONSTRAINT territory_rights_online_rule_known
    CHECK (online_recruitment_rule IN ('allowed', 'not_allowed')),
  valid_from timestamptz NOT NULL,
  valid_to timestamptz NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, agreement_version_id) REFERENCES franchise.agreement_versions (tenant_id, id),
  -- FMS-03 overlaps are refused by the definer trigger
  -- franchise.check_territory_overlap() for every writer, under advisory
  -- lock key 15. No EXCLUDE constraint: whether a right still reserves its
  -- area depends on its version (withdrawn, or replaced by a later signed
  -- version), which a constraint on this row cannot see (decision log
  -- 2026-12-22).
  CONSTRAINT territory_rights_period CHECK (valid_to > valid_from)
);
COMMENT ON TABLE franchise.territory_rights IS
  'Territory rights of an agreement version (FMS-03): exclusive rights never overlap another franchise''s right.';
COMMENT ON COLUMN franchise.territory_rights.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.territory_rights.id IS 'class=internal';
COMMENT ON COLUMN franchise.territory_rights.agreement_version_id IS 'class=internal';
COMMENT ON COLUMN franchise.territory_rights.territory_id IS 'class=internal';
COMMENT ON COLUMN franchise.territory_rights.exclusivity IS 'class=internal';
COMMENT ON COLUMN franchise.territory_rights.online_recruitment_rule IS 'class=internal';
COMMENT ON COLUMN franchise.territory_rights.valid_from IS 'class=internal';
COMMENT ON COLUMN franchise.territory_rights.valid_to IS 'class=internal';
COMMENT ON COLUMN franchise.territory_rights.created_by IS 'class=internal';
COMMENT ON COLUMN franchise.territory_rights.created_at IS 'class=internal';
CREATE INDEX territory_rights_version_idx
  ON franchise.territory_rights (tenant_id, agreement_version_id);

CREATE TABLE franchise.centre_requests (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  proposed_name text NOT NULL
    CONSTRAINT centre_requests_name_shape
    CHECK (char_length(proposed_name) BETWEEN 1 AND 200 AND proposed_name !~ '[[:cntrl:]]'),
  country_code text NOT NULL CONSTRAINT centre_requests_country_format CHECK (country_code ~ '^[A-Z]{2}$'),
  status text NOT NULL DEFAULT 'submitted'
    CONSTRAINT centre_requests_status_known
    CHECK (status IN ('submitted', 'approved', 'rejected', 'withdrawn')),
  requested_by uuid NOT NULL,
  approved_by uuid,
  approved_at timestamptz,
  created_tenant_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  -- data model 2.4: the approver is never the requester.
  CONSTRAINT centre_requests_approved CHECK (
    status IN ('submitted', 'rejected', 'withdrawn')
    OR (approved_by IS NOT NULL AND approved_by IS DISTINCT FROM requested_by
        AND approved_at IS NOT NULL))
);
COMMENT ON TABLE franchise.centre_requests IS
  'A franchise''s request for a centre (FMS-02): only under an agreement that permits a centre.';
COMMENT ON COLUMN franchise.centre_requests.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.centre_requests.id IS 'class=internal';
COMMENT ON COLUMN franchise.centre_requests.proposed_name IS 'class=internal';
COMMENT ON COLUMN franchise.centre_requests.country_code IS 'class=internal';
COMMENT ON COLUMN franchise.centre_requests.status IS 'class=internal';
COMMENT ON COLUMN franchise.centre_requests.requested_by IS 'class=internal';
COMMENT ON COLUMN franchise.centre_requests.approved_by IS 'class=internal';
COMMENT ON COLUMN franchise.centre_requests.approved_at IS 'class=internal';
COMMENT ON COLUMN franchise.centre_requests.created_tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.centre_requests.created_at IS 'class=internal';

-- ---------------------------------------------------------------------------
-- Triggers (BEFORE triggers run in name order: the part check before the
-- overlap check)
-- ---------------------------------------------------------------------------

CREATE TRIGGER check_agreement_change BEFORE INSERT OR UPDATE ON franchise.agreements
  FOR EACH ROW EXECUTE FUNCTION franchise.check_agreement_change();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON franchise.agreements
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER record_agreement_created AFTER INSERT ON franchise.agreements
  FOR EACH ROW EXECUTE FUNCTION franchise.record_agreement_status();
CREATE TRIGGER record_agreement_status AFTER UPDATE OF status ON franchise.agreements
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION franchise.record_agreement_status();

CREATE TRIGGER check_agreement_version_change BEFORE INSERT OR UPDATE ON franchise.agreement_versions
  FOR EACH ROW EXECUTE FUNCTION franchise.check_agreement_version_change();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON franchise.agreement_versions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER record_version_created AFTER INSERT ON franchise.agreement_versions
  FOR EACH ROW EXECUTE FUNCTION franchise.record_agreement_status();
CREATE TRIGGER record_version_status AFTER UPDATE OF status ON franchise.agreement_versions
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION franchise.record_agreement_status();

CREATE TRIGGER check_agreement_part_change BEFORE INSERT OR DELETE ON franchise.agreement_programs
  FOR EACH ROW EXECUTE FUNCTION franchise.check_agreement_part_change();
CREATE TRIGGER check_agreement_part_change BEFORE INSERT OR DELETE ON franchise.agreement_services
  FOR EACH ROW EXECUTE FUNCTION franchise.check_agreement_part_change();
CREATE TRIGGER check_agreement_part_change BEFORE INSERT OR DELETE ON franchise.territory_rights
  FOR EACH ROW EXECUTE FUNCTION franchise.check_agreement_part_change();
CREATE TRIGGER check_territory_overlap BEFORE INSERT ON franchise.territory_rights
  FOR EACH ROW EXECUTE FUNCTION franchise.check_territory_overlap();

CREATE TRIGGER check_agreement_approval BEFORE INSERT ON franchise.agreement_approvals
  FOR EACH ROW EXECUTE FUNCTION franchise.check_agreement_approval();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON franchise.agreement_approvals
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON franchise.agreement_approvals
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- Contributors (four eyes): every content change of a version.
CREATE TRIGGER record_contributor AFTER INSERT OR UPDATE ON franchise.agreement_versions
  FOR EACH ROW EXECUTE FUNCTION franchise.record_agreement_contributor();
CREATE TRIGGER record_contributor AFTER INSERT OR DELETE ON franchise.agreement_programs
  FOR EACH ROW EXECUTE FUNCTION franchise.record_agreement_contributor();
CREATE TRIGGER record_contributor AFTER INSERT OR DELETE ON franchise.agreement_services
  FOR EACH ROW EXECUTE FUNCTION franchise.record_agreement_contributor();
CREATE TRIGGER record_contributor AFTER INSERT OR DELETE ON franchise.territory_rights
  FOR EACH ROW EXECUTE FUNCTION franchise.record_agreement_contributor();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON franchise.agreement_contributors
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON franchise.agreement_contributors
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

CREATE TRIGGER check_centre_request BEFORE INSERT ON franchise.centre_requests
  FOR EACH ROW EXECUTE FUNCTION franchise.check_centre_request();

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------

ALTER TABLE franchise.agreements ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.agreements FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.agreement_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.agreement_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.agreement_programs ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.agreement_programs FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.agreement_services ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.agreement_services FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.agreement_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.agreement_approvals FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.territory_rights ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.territory_rights FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.agreement_contributors ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.agreement_contributors FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.centre_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.centre_requests FORCE ROW LEVEL SECURITY;

-- Reads in the caller's tenant scope; writes only by callers whose scope
-- also holds HQ (franchise staff never do), the triggers add the rest.
CREATE POLICY t_select ON franchise.agreements FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_insert ON franchise.agreements FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_update ON franchise.agreements FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY agreements_select ON franchise.agreements FOR SELECT TO fn_franchise_agreements
  USING (true);

CREATE POLICY t_select ON franchise.agreement_versions FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_insert ON franchise.agreement_versions FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_update ON franchise.agreement_versions FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY agreements_select ON franchise.agreement_versions FOR SELECT
  TO fn_franchise_agreements USING (true);

CREATE POLICY t_select ON franchise.agreement_programs FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_insert ON franchise.agreement_programs FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_delete ON franchise.agreement_programs FOR DELETE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY agreements_select ON franchise.agreement_programs FOR SELECT
  TO fn_franchise_agreements USING (true);

CREATE POLICY t_select ON franchise.agreement_services FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_insert ON franchise.agreement_services FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_delete ON franchise.agreement_services FOR DELETE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));

CREATE POLICY t_select ON franchise.agreement_approvals FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_insert ON franchise.agreement_approvals FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));

CREATE POLICY t_select ON franchise.territory_rights FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_insert ON franchise.territory_rights FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_delete ON franchise.territory_rights FOR DELETE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY agreements_select ON franchise.territory_rights FOR SELECT
  TO fn_franchise_agreements USING (true);

-- Contributors: read in scope; inserted only by the definer trigger, with
-- the caller as the person.
CREATE POLICY t_select ON franchise.agreement_contributors FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY contributors_insert_history ON franchise.agreement_contributors FOR INSERT
  TO fn_franchise_history
  WITH CHECK (person_id = (SELECT app.person_id()));
CREATE POLICY contributors_select_history ON franchise.agreement_contributors FOR SELECT
  TO fn_franchise_history
  USING (person_id = (SELECT app.person_id()));

-- A franchise's own staff file requests in their tenant scope.
CREATE POLICY t_select ON franchise.centre_requests FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY t_insert ON franchise.centre_requests FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

-- The agreement timeline rows of the definer trigger (D8).
CREATE POLICY status_history_insert_agreements ON franchise.status_history FOR INSERT
  TO fn_franchise_history
  WITH CHECK (entity_type IN ('franchise.agreement', 'franchise.agreement_version')
              AND actor_type = 'person' AND actor_id = (SELECT app.person_id()));

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON franchise.agreements, franchise.agreement_versions, franchise.agreement_programs,
  franchise.agreement_services, franchise.agreement_approvals, franchise.territory_rights,
  franchise.centre_requests TO app_api;
GRANT INSERT (tenant_id, application_id, created_by) ON franchise.agreements TO app_api;
GRANT UPDATE (status, row_version, updated_at) ON franchise.agreements TO app_api;
GRANT INSERT (tenant_id, agreement_id, version_no, franchise_type, effective_from, expires_on,
              renewal_notice_days, sub_franchising_allowed, prepared_by)
  ON franchise.agreement_versions TO app_api;
GRANT UPDATE (franchise_type, effective_from, expires_on, renewal_notice_days,
              sub_franchising_allowed, status, signed_file_id, signature_provider,
              signature_reference, evidence_recorded_by, evidence_recorded_at, signed_at,
              row_version, updated_at)
  ON franchise.agreement_versions TO app_api;
GRANT INSERT (tenant_id, agreement_version_id, program_id, capacity), DELETE
  ON franchise.agreement_programs TO app_api;
GRANT INSERT (tenant_id, agreement_version_id, service_code), DELETE
  ON franchise.agreement_services TO app_api;
GRANT INSERT (tenant_id, agreement_version_id, approver_person_id, signed_file_id, reason_code)
  ON franchise.agreement_approvals TO app_api;
GRANT INSERT (tenant_id, agreement_version_id, territory_id, exclusivity, online_recruitment_rule,
              valid_from, valid_to, created_by), DELETE
  ON franchise.territory_rights TO app_api;
GRANT INSERT (tenant_id, proposed_name, country_code, requested_by)
  ON franchise.centre_requests TO app_api;
GRANT SELECT ON franchise.agreement_contributors TO app_api;
GRANT SELECT, INSERT (tenant_id, agreement_version_id, person_id)
  ON franchise.agreement_contributors TO fn_franchise_history;

GRANT USAGE ON SCHEMA franchise TO fn_franchise_agreements;
GRANT SELECT ON franchise.agreements, franchise.agreement_versions, franchise.agreement_programs,
  franchise.territory_rights, franchise.territories, franchise.territory_closure
  TO fn_franchise_agreements;

-- The gate read: every app role that runs the enrollment gate.
GRANT EXECUTE ON FUNCTION franchise.agreement_refusal(uuid, uuid, text, text, text, text)
  TO app_api, app_api_hq, app_worker;

-- The definers now belong to their NOLOGIN owners; their triggers exist.
-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over.
GRANT CREATE ON SCHEMA franchise TO fn_franchise_agreements, fn_franchise_history;
ALTER FUNCTION franchise.check_territory_overlap() OWNER TO fn_franchise_agreements;
ALTER FUNCTION franchise.agreement_refusal(uuid, uuid, text, text, text, text)
  OWNER TO fn_franchise_agreements;
ALTER FUNCTION franchise.record_agreement_status() OWNER TO fn_franchise_history;
ALTER FUNCTION franchise.record_agreement_contributor() OWNER TO fn_franchise_history;
REVOKE CREATE ON SCHEMA franchise FROM fn_franchise_agreements, fn_franchise_history;
