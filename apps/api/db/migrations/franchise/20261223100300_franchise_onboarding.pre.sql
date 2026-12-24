-- Franchise onboarding: the FMS-07 checklist, authorized domains, staff
-- checks and the funded teach-out plan (Milestone 1 task 21; SRS FMS-07,
-- OPS-05, REG-06, HEF-12; data model 2.4; database design D1, D3, D8, D9;
-- milestone Decisions 18, 30, 37 and 44; decision log 2026-12-22).
--
-- franchise.onboarding_tasks          kind T, append-only: checklist entries
--                                     (done, not applicable, reopened); the
--                                     latest entry of a code is its state.
-- franchise.tenant_domains            kind T: a franchise's authorized
--                                     domains, verified by a DNS TXT record.
-- franchise.staff_checks              kind T, append-only: training,
--                                     background checks and certifications
--                                     of staff memberships, with expiry.
-- franchise.teach_out_plans           kind T: versioned continuity plans,
--                                     successor HQ, approved by a second
--                                     person (data model 2.13 placed it in
--                                     compliance; moved here, decision log
--                                     2026-12-22).
-- franchise.teach_out_funding_checks  kind T: the deposit or bank guarantee
--                                     HQ holds, its evidence and the HQ
--                                     check (Decisions 37).
-- franchise.teach_out_rechecks        kind T: re-checks the job opens at a
--                                     term start or an enrolment rise of
--                                     more than 20% (Decisions 44).
--
-- The rules are in 20261223100200. HQ staff write in their tenant scope (it
-- holds HQ and, by inheritance, the franchise); franchise staff read their
-- own tenant's rows and record staff checks.
--
-- migration-safety: allow GRANT, OWNER_TO, AUDIT_SCHEMA -- reason: hands the readiness, funding and re-check definers to the NOLOGIN fn_franchise_onboarding and the timeline trigger to fn_franchise_history after their triggers exist; exact grants of the RLS manifest entries (app_api writes the declared columns under per-command policies; fn_franchise_onboarding reads agreements, applications, checks and onboarding rows inside its definers and inserts re-checks); one audit insert policy for fn_franchise_onboarding limited to the re-check event on the franchise's own stream (D12)

-- ---------------------------------------------------------------------------
-- The checklist
-- ---------------------------------------------------------------------------

CREATE TABLE franchise.onboarding_tasks (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  code text NOT NULL CONSTRAINT onboarding_tasks_code_known CHECK (code IN (
    'authorized_domains', 'staff_identities', 'staff_training', 'payment_configuration',
    'compliance_checklist', 'refund_rules', 'complaints_appeals', 'hef_01_degree_authority',
    'hef_02_academic_credits', 'hef_03_transnational_publication', 'hef_04_academic_governance',
    'hef_15_regulatory_reporting')),
  status text NOT NULL
    CONSTRAINT onboarding_tasks_status_known CHECK (status IN ('done', 'not_applicable', 'reopened')),
  -- A checked upload of purpose franchise.onboarding_evidence (loose).
  evidence_file_id uuid,
  reason_code text
    CONSTRAINT onboarding_tasks_reason_format CHECK (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  recorded_by uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  -- Not applicable only where the SRS allows it: the payment configuration
  -- while HQ collects (Q-8), HEF-15 when the legal review requires no
  -- enrolment reporting (Decisions 30).
  CONSTRAINT onboarding_tasks_not_applicable CHECK (
    status <> 'not_applicable'
    OR code IN ('payment_configuration', 'hef_15_regulatory_reporting')),
  CONSTRAINT onboarding_tasks_reason_needed
    CHECK (status = 'done' OR reason_code IS NOT NULL),
  -- Compliance and HEF items carry their evidence (Decisions 30 "validated").
  CONSTRAINT onboarding_tasks_evidence_needed CHECK (
    status = 'reopened'
    OR code NOT IN ('compliance_checklist', 'refund_rules', 'complaints_appeals',
                    'hef_01_degree_authority', 'hef_02_academic_credits',
                    'hef_03_transnational_publication', 'hef_04_academic_governance',
                    'hef_15_regulatory_reporting')
    OR evidence_file_id IS NOT NULL)
);
COMMENT ON TABLE franchise.onboarding_tasks IS
  'FMS-07 checklist entries of a franchise: append-only; the latest entry of a code is its state.';
COMMENT ON COLUMN franchise.onboarding_tasks.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.onboarding_tasks.id IS 'class=internal';
COMMENT ON COLUMN franchise.onboarding_tasks.code IS 'class=internal';
COMMENT ON COLUMN franchise.onboarding_tasks.status IS 'class=internal';
COMMENT ON COLUMN franchise.onboarding_tasks.evidence_file_id IS 'class=internal';
COMMENT ON COLUMN franchise.onboarding_tasks.reason_code IS 'class=internal';
COMMENT ON COLUMN franchise.onboarding_tasks.recorded_by IS 'class=internal';
COMMENT ON COLUMN franchise.onboarding_tasks.recorded_at IS 'class=internal';
CREATE INDEX onboarding_tasks_code_idx
  ON franchise.onboarding_tasks (tenant_id, code, recorded_at);

-- ---------------------------------------------------------------------------
-- Authorized domains
-- ---------------------------------------------------------------------------

CREATE TABLE franchise.tenant_domains (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- A lower-case host name of at least two labels, at most 253 characters.
  domain text NOT NULL CONSTRAINT tenant_domains_domain_format CHECK (
    char_length(domain) <= 253
    AND domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'),
  -- The value of the TXT record that proves control (43 base64url
  -- characters, 32 random bytes); public once published in DNS.
  verification_token text NOT NULL
    CONSTRAINT tenant_domains_token_format CHECK (verification_token ~ '^[A-Za-z0-9_-]{43}$'),
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT tenant_domains_status_known CHECK (status IN ('pending', 'verified', 'revoked')),
  added_by uuid NOT NULL,
  verified_by uuid,
  verified_at timestamptz,
  revoked_by uuid,
  revoked_at timestamptz,
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT tenant_domains_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT tenant_domains_verified
    CHECK ((verified_by IS NULL) = (verified_at IS NULL)
           AND (status <> 'verified' OR verified_by IS NOT NULL)),
  CONSTRAINT tenant_domains_revoked
    CHECK ((status = 'revoked') = (revoked_by IS NOT NULL AND revoked_at IS NOT NULL))
);
COMMENT ON TABLE franchise.tenant_domains IS
  'Authorized domains of a franchise (FMS-07), verified by a DNS TXT record; data model 2.2 tenant_domains, kept with onboarding.';
COMMENT ON COLUMN franchise.tenant_domains.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.tenant_domains.id IS 'class=internal';
COMMENT ON COLUMN franchise.tenant_domains.domain IS 'class=internal';
COMMENT ON COLUMN franchise.tenant_domains.verification_token IS 'class=internal';
COMMENT ON COLUMN franchise.tenant_domains.status IS 'class=internal';
COMMENT ON COLUMN franchise.tenant_domains.added_by IS 'class=internal';
COMMENT ON COLUMN franchise.tenant_domains.verified_by IS 'class=internal';
COMMENT ON COLUMN franchise.tenant_domains.verified_at IS 'class=internal';
COMMENT ON COLUMN franchise.tenant_domains.revoked_by IS 'class=internal';
COMMENT ON COLUMN franchise.tenant_domains.revoked_at IS 'class=internal';
COMMENT ON COLUMN franchise.tenant_domains.row_version IS 'class=internal';
COMMENT ON COLUMN franchise.tenant_domains.created_at IS 'class=internal';
COMMENT ON COLUMN franchise.tenant_domains.updated_at IS 'class=internal';
-- A domain is held once per franchise here; across franchises the definer
-- trigger franchise.check_domain_unique() keeps it to one franchise at a
-- time (routing, data model 2.2) under advisory lock key 21, since a tenant
-- table's indexes start with tenant_id (D3).
CREATE UNIQUE INDEX tenant_domains_domain_once
  ON franchise.tenant_domains (tenant_id, domain) WHERE status <> 'revoked';

-- ---------------------------------------------------------------------------
-- Staff checks (OPS-05)
-- ---------------------------------------------------------------------------

CREATE TABLE franchise.staff_checks (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- A core.memberships row of this tenant (loose; the API checks it, D9).
  membership_id uuid NOT NULL,
  kind text NOT NULL CONSTRAINT staff_checks_kind_known
    CHECK (kind IN ('training', 'background_check', 'certification')),
  outcome text NOT NULL CONSTRAINT staff_checks_outcome_known
    CHECK (outcome IN ('passed', 'failed', 'not_applicable')),
  checked_on date NOT NULL CONSTRAINT staff_checks_checked_range
    CHECK (checked_on >= DATE '2000-01-01' AND checked_on < DATE '2200-01-01'),
  expires_on date,
  -- A checked upload of purpose franchise.staff_check (loose). Background
  -- check documents are special-category data and are never uploaded
  -- (no sensitive file purpose exists yet, threat model 3.1).
  evidence_file_id uuid,
  reason_code text
    CONSTRAINT staff_checks_reason_format CHECK (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  recorded_by uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT staff_checks_expiry CHECK (expires_on IS NULL OR expires_on > checked_on),
  -- "Background checks where lawful" (OPS-05): not applicable only there.
  CONSTRAINT staff_checks_not_applicable
    CHECK (outcome <> 'not_applicable' OR (kind = 'background_check' AND reason_code IS NOT NULL)),
  CONSTRAINT staff_checks_no_background_file
    CHECK (kind <> 'background_check' OR evidence_file_id IS NULL),
  CONSTRAINT staff_checks_evidence_needed
    CHECK (kind = 'background_check' OR outcome <> 'passed' OR evidence_file_id IS NOT NULL)
);
COMMENT ON TABLE franchise.staff_checks IS
  'Staff training, background checks and certifications with expiry (OPS-05): append-only.';
COMMENT ON COLUMN franchise.staff_checks.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.staff_checks.id IS 'class=internal';
COMMENT ON COLUMN franchise.staff_checks.membership_id IS 'class=internal';
COMMENT ON COLUMN franchise.staff_checks.kind IS 'class=internal';
COMMENT ON COLUMN franchise.staff_checks.outcome IS 'class=confidential; a staff member''s check result';
COMMENT ON COLUMN franchise.staff_checks.checked_on IS 'class=internal';
COMMENT ON COLUMN franchise.staff_checks.expires_on IS 'class=internal';
COMMENT ON COLUMN franchise.staff_checks.evidence_file_id IS 'class=internal';
COMMENT ON COLUMN franchise.staff_checks.reason_code IS 'class=internal';
COMMENT ON COLUMN franchise.staff_checks.recorded_by IS 'class=internal';
COMMENT ON COLUMN franchise.staff_checks.recorded_at IS 'class=internal';
CREATE INDEX staff_checks_membership_idx
  ON franchise.staff_checks (tenant_id, membership_id, kind, recorded_at);

-- ---------------------------------------------------------------------------
-- Teach-out plans and funding (REG-06, HEF-12)
-- ---------------------------------------------------------------------------

CREATE TABLE franchise.teach_out_plans (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- Squawk: a small version counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  version_no integer NOT NULL CONSTRAINT teach_out_plans_version_no_range
    CHECK (version_no BETWEEN 1 AND 1000),
  -- The tenant that takes the students over: HQ in the pilot (Decisions 18).
  successor_tenant_id uuid NOT NULL,
  -- A checked upload of purpose franchise.teach_out_plan (loose).
  plan_file_id uuid NOT NULL,
  -- draft and approved in this task; active with the exit workflow (task
  -- 51); closed when withdrawn or replaced by a newer approved version.
  status text NOT NULL DEFAULT 'draft'
    CONSTRAINT teach_out_plans_status_known
    CHECK (status IN ('draft', 'approved', 'active', 'closed')),
  prepared_by uuid NOT NULL,
  approved_by uuid,
  approved_at timestamptz,
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT teach_out_plans_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT teach_out_plans_number_once UNIQUE (tenant_id, version_no),
  -- Data model 2.13: an approved or active plan has its approver, never
  -- its preparer.
  CONSTRAINT teach_out_plans_approved CHECK (
    (status = 'draft' AND approved_by IS NULL AND approved_at IS NULL)
    OR (status IN ('approved', 'active') AND approved_by IS NOT NULL AND approved_at IS NOT NULL)
    OR status = 'closed'),
  CONSTRAINT teach_out_plans_two_people CHECK (approved_by IS NULL OR approved_by <> prepared_by)
);
COMMENT ON TABLE franchise.teach_out_plans IS
  'Funded continuity plans of a franchise (REG-06, HEF-12): versioned; approved by a second person.';
COMMENT ON COLUMN franchise.teach_out_plans.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_plans.id IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_plans.version_no IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_plans.successor_tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_plans.plan_file_id IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_plans.status IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_plans.prepared_by IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_plans.approved_by IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_plans.approved_at IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_plans.row_version IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_plans.created_at IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_plans.updated_at IS 'class=internal';
-- One draft and one approved (or active) plan at a time.
CREATE UNIQUE INDEX teach_out_plans_one_draft
  ON franchise.teach_out_plans (tenant_id) WHERE status = 'draft';
CREATE UNIQUE INDEX teach_out_plans_one_current
  ON franchise.teach_out_plans (tenant_id) WHERE status IN ('approved', 'active');

CREATE TABLE franchise.teach_out_rechecks (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  trigger text NOT NULL
    CONSTRAINT teach_out_rechecks_trigger_known CHECK (trigger IN ('term_start', 'enrolment_rise')),
  -- The started term (sis.academic_sessions) or the funding check the
  -- enrolment rose against (loose).
  trigger_ref uuid NOT NULL,
  -- Squawk: a head count, not a key.
  -- squawk-ignore prefer-bigint-over-int
  enrolled_count integer CONSTRAINT teach_out_rechecks_count_range CHECK (enrolled_count >= 0),
  opened_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  -- One re-check per trigger (Decisions 44 "triggers one new check").
  CONSTRAINT teach_out_rechecks_once UNIQUE (tenant_id, trigger, trigger_ref)
);
COMMENT ON TABLE franchise.teach_out_rechecks IS
  'Funding re-checks opened at a term start or an enrolment rise above 20% (Decisions 44): written only by the job''s definer.';
COMMENT ON COLUMN franchise.teach_out_rechecks.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_rechecks.id IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_rechecks.trigger IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_rechecks.trigger_ref IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_rechecks.enrolled_count IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_rechecks.opened_at IS 'class=internal';

CREATE TABLE franchise.teach_out_funding_checks (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  plan_id uuid NOT NULL,
  reason text NOT NULL CONSTRAINT teach_out_funding_checks_reason_known
    CHECK (reason IN ('activation', 'term_start', 'enrolment_rise', 'renewal', 'top_up')),
  -- The re-check this answers, when the job opened one.
  recheck_id uuid,
  instrument text NOT NULL CONSTRAINT teach_out_funding_checks_instrument_known
    CHECK (instrument IN ('deposit', 'bank_guarantee')),
  currency text NOT NULL CONSTRAINT teach_out_funding_checks_currency_format
    CHECK (currency ~ '^[A-Z]{3}$'),
  -- Money in minor units (02 D5), all in `currency`.
  amount_minor bigint NOT NULL CONSTRAINT teach_out_funding_checks_amount_positive
    CHECK (amount_minor > 0),
  -- The cost to finish the current term for every enrolled student.
  term_cost_minor bigint NOT NULL CONSTRAINT teach_out_funding_checks_term_cost_range
    CHECK (term_cost_minor >= 0),
  -- Six months of the franchise's delivery cost.
  delivery_cost_6m_minor bigint NOT NULL CONSTRAINT teach_out_funding_checks_delivery_cost_range
    CHECK (delivery_cost_6m_minor >= 0),
  -- Decisions 37: at least max(term cost, six months of delivery cost).
  required_minor bigint GENERATED ALWAYS AS (GREATEST(term_cost_minor, delivery_cost_6m_minor)) STORED,
  -- A checked bank letter or escrow statement, purpose
  -- franchise.teach_out_funding (loose).
  evidence_file_id uuid NOT NULL,
  -- Squawk: a head count, not a key.
  -- squawk-ignore prefer-bigint-over-int
  enrolled_count integer NOT NULL CONSTRAINT teach_out_funding_checks_count_range
    CHECK (enrolled_count >= 0),
  submitted_by uuid NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  status text NOT NULL DEFAULT 'submitted'
    CONSTRAINT teach_out_funding_checks_status_known
    CHECK (status IN ('submitted', 'sufficient', 'shortfall', 'evidence_rejected')),
  checked_by uuid,
  checked_at timestamptz,
  -- The day of the check, as Decisions 37 asks the record to keep.
  checked_on date GENERATED ALWAYS AS ((checked_at AT TIME ZONE 'UTC')::date) STORED,
  check_reason_code text
    CONSTRAINT teach_out_funding_checks_check_reason_format
    CHECK (check_reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT teach_out_funding_checks_row_version_positive CHECK (row_version > 0),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, plan_id) REFERENCES franchise.teach_out_plans (tenant_id, id),
  FOREIGN KEY (tenant_id, recheck_id) REFERENCES franchise.teach_out_rechecks (tenant_id, id),
  CONSTRAINT teach_out_funding_checks_decided CHECK (
    (status = 'submitted')
    = (checked_by IS NULL AND checked_at IS NULL AND check_reason_code IS NULL)),
  -- Four eyes (Decisions 37): the HQ checker is never the submitter.
  CONSTRAINT teach_out_funding_checks_two_people
    CHECK (checked_by IS NULL OR checked_by <> submitted_by),
  CONSTRAINT teach_out_funding_checks_outcome CHECK (
    status NOT IN ('sufficient', 'shortfall')
    OR (status = 'sufficient') = (amount_minor >= GREATEST(term_cost_minor, delivery_cost_6m_minor)))
);
COMMENT ON TABLE franchise.teach_out_funding_checks IS
  'The teach-out funding HQ holds and its check (HEF-12, Decisions 37, 44): funded only after a sufficient check.';
COMMENT ON COLUMN franchise.teach_out_funding_checks.tenant_id IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_funding_checks.id IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_funding_checks.plan_id IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_funding_checks.reason IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_funding_checks.recheck_id IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_funding_checks.instrument IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_funding_checks.currency IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_funding_checks.amount_minor IS 'class=confidential; commercial terms';
COMMENT ON COLUMN franchise.teach_out_funding_checks.term_cost_minor IS 'class=confidential; commercial terms';
COMMENT ON COLUMN franchise.teach_out_funding_checks.delivery_cost_6m_minor IS 'class=confidential; commercial terms';
COMMENT ON COLUMN franchise.teach_out_funding_checks.required_minor IS 'class=confidential; commercial terms';
COMMENT ON COLUMN franchise.teach_out_funding_checks.evidence_file_id IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_funding_checks.enrolled_count IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_funding_checks.submitted_by IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_funding_checks.submitted_at IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_funding_checks.status IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_funding_checks.checked_by IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_funding_checks.checked_at IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_funding_checks.checked_on IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_funding_checks.check_reason_code IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_funding_checks.row_version IS 'class=internal';
COMMENT ON COLUMN franchise.teach_out_funding_checks.updated_at IS 'class=internal';
CREATE INDEX teach_out_funding_checks_decided_idx
  ON franchise.teach_out_funding_checks (tenant_id, submitted_at);
-- One submission waits for its check per plan at a time, so an older
-- submission is never decided after a newer one (commit security review).
CREATE UNIQUE INDEX teach_out_funding_checks_one_submitted
  ON franchise.teach_out_funding_checks (tenant_id, plan_id) WHERE status = 'submitted';
CREATE INDEX teach_out_funding_checks_plan_idx
  ON franchise.teach_out_funding_checks (tenant_id, plan_id);
CREATE INDEX teach_out_funding_checks_recheck_idx
  ON franchise.teach_out_funding_checks (tenant_id, recheck_id);

-- ---------------------------------------------------------------------------
-- Triggers
-- ---------------------------------------------------------------------------

CREATE TRIGGER check_onboarding_task BEFORE INSERT ON franchise.onboarding_tasks
  FOR EACH ROW EXECUTE FUNCTION franchise.check_onboarding_task();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON franchise.onboarding_tasks
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON franchise.onboarding_tasks
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

CREATE TRIGGER check_tenant_domain BEFORE INSERT OR UPDATE ON franchise.tenant_domains
  FOR EACH ROW EXECUTE FUNCTION franchise.check_tenant_domain();
CREATE TRIGGER check_tenant_domain_unique BEFORE INSERT OR UPDATE OF status
  ON franchise.tenant_domains
  FOR EACH ROW WHEN (NEW.status <> 'revoked')
  EXECUTE FUNCTION franchise.check_domain_unique();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON franchise.tenant_domains
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER record_domain_created AFTER INSERT ON franchise.tenant_domains
  FOR EACH ROW EXECUTE FUNCTION franchise.record_onboarding_status();
CREATE TRIGGER record_domain_status AFTER UPDATE OF status ON franchise.tenant_domains
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION franchise.record_onboarding_status();

CREATE TRIGGER check_staff_check BEFORE INSERT ON franchise.staff_checks
  FOR EACH ROW EXECUTE FUNCTION franchise.check_staff_check();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON franchise.staff_checks
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON franchise.staff_checks
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

CREATE TRIGGER check_teach_out_plan BEFORE INSERT OR UPDATE ON franchise.teach_out_plans
  FOR EACH ROW EXECUTE FUNCTION franchise.check_teach_out_plan();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON franchise.teach_out_plans
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER record_plan_created AFTER INSERT ON franchise.teach_out_plans
  FOR EACH ROW EXECUTE FUNCTION franchise.record_onboarding_status();
CREATE TRIGGER record_plan_status AFTER UPDATE OF status ON franchise.teach_out_plans
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION franchise.record_onboarding_status();

CREATE TRIGGER check_funding_check BEFORE INSERT OR UPDATE ON franchise.teach_out_funding_checks
  FOR EACH ROW EXECUTE FUNCTION franchise.check_funding_check();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON franchise.teach_out_funding_checks
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER record_funding_created AFTER INSERT ON franchise.teach_out_funding_checks
  FOR EACH ROW EXECUTE FUNCTION franchise.record_onboarding_status();
CREATE TRIGGER record_funding_status AFTER UPDATE OF status ON franchise.teach_out_funding_checks
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION franchise.record_onboarding_status();

CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON franchise.teach_out_rechecks
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON franchise.teach_out_rechecks
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------

ALTER TABLE franchise.onboarding_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.onboarding_tasks FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.tenant_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.tenant_domains FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.staff_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.staff_checks FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.teach_out_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.teach_out_plans FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.teach_out_funding_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.teach_out_funding_checks FORCE ROW LEVEL SECURITY;
ALTER TABLE franchise.teach_out_rechecks ENABLE ROW LEVEL SECURITY;
ALTER TABLE franchise.teach_out_rechecks FORCE ROW LEVEL SECURITY;

-- Reads in the caller's tenant scope; checklist, domain, plan and funding
-- writes only by callers whose scope also holds HQ (franchise staff never
-- do); the triggers add the rest.
CREATE POLICY t_select ON franchise.onboarding_tasks FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_insert ON franchise.onboarding_tasks FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY onboarding_select ON franchise.onboarding_tasks FOR SELECT
  TO fn_franchise_onboarding USING (true);

CREATE POLICY t_select ON franchise.tenant_domains FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_insert ON franchise.tenant_domains FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_update ON franchise.tenant_domains FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY onboarding_select ON franchise.tenant_domains FOR SELECT
  TO fn_franchise_onboarding USING (true);

-- Staff checks (OPS-05) hold confidential outcomes: only staff
-- administrators of the tenant (`core.membership.manage`) and the HQ
-- directors who run its onboarding read them; only staff administrators
-- write (security review). The codes are the caller's own, checked by a
-- core definer, evaluated once per statement over the caller's scope (the
-- RLS template's `(SELECT ...)` wrapper), never once per row.
CREATE POLICY t_select ON franchise.staff_checks FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT pg_catalog.array_agg(s.t)
                             FROM pg_catalog.unnest(app.tenant_ids()) AS s(t)
                            WHERE core.caller_holds_franchise_permission(s.t, 'core.membership.manage')
                               OR core.caller_holds_franchise_permission(
                                    s.t, 'franchise.lifecycle.activate'))::uuid[]));
CREATE POLICY t_insert ON franchise.staff_checks FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND core.caller_holds_franchise_permission(tenant_id, 'core.membership.manage'));
CREATE POLICY onboarding_select ON franchise.staff_checks FOR SELECT
  TO fn_franchise_onboarding USING (true);

CREATE POLICY t_select ON franchise.teach_out_plans FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_insert ON franchise.teach_out_plans FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_update ON franchise.teach_out_plans FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY onboarding_select ON franchise.teach_out_plans FOR SELECT
  TO fn_franchise_onboarding USING (true);

-- Funding amounts are commercial terms: HQ reads them, franchise staff do not.
CREATE POLICY hq_select ON franchise.teach_out_funding_checks FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_insert ON franchise.teach_out_funding_checks FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_update ON franchise.teach_out_funding_checks FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY onboarding_select ON franchise.teach_out_funding_checks FOR SELECT
  TO fn_franchise_onboarding USING (true);

CREATE POLICY hq_select ON franchise.teach_out_rechecks FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY onboarding_select ON franchise.teach_out_rechecks FOR SELECT
  TO fn_franchise_onboarding USING (true);
CREATE POLICY onboarding_insert ON franchise.teach_out_rechecks FOR INSERT
  TO fn_franchise_onboarding WITH CHECK (true);

-- The readiness read sees the agreements and the due-diligence outcome of
-- every franchise (FMS-05, FMS-06), as the agreement definers do.
CREATE POLICY onboarding_select ON franchise.agreements FOR SELECT
  TO fn_franchise_onboarding USING (true);
CREATE POLICY onboarding_select ON franchise.agreement_versions FOR SELECT
  TO fn_franchise_onboarding USING (true);
CREATE POLICY onboarding_select ON franchise.applications FOR SELECT
  TO fn_franchise_onboarding USING (true);
CREATE POLICY onboarding_select ON franchise.due_diligence_checks FOR SELECT
  TO fn_franchise_onboarding USING (true);

-- The timeline rows of the definer trigger (D8).
CREATE POLICY status_history_insert_onboarding ON franchise.status_history FOR INSERT
  TO fn_franchise_history
  WITH CHECK (entity_type IN ('franchise.tenant_domain', 'franchise.teach_out_plan',
                              'franchise.teach_out_funding_check')
              AND actor_type = 'person' AND actor_id = (SELECT app.person_id()));

-- The re-check audit event, on the franchise's own stream (D12).
CREATE POLICY events_insert_teach_out_recheck ON audit.events FOR INSERT
  TO fn_franchise_onboarding
  WITH CHECK (action = 'franchise.teach_out_recheck.opened' AND category = 'admin'
              AND actor_type = 'system' AND target_tenant_id = tenant_id);

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON franchise.onboarding_tasks, franchise.tenant_domains, franchise.staff_checks,
  franchise.teach_out_plans, franchise.teach_out_funding_checks, franchise.teach_out_rechecks
  TO app_api;
GRANT INSERT (tenant_id, code, status, evidence_file_id, reason_code, recorded_by)
  ON franchise.onboarding_tasks TO app_api;
GRANT INSERT (tenant_id, domain, verification_token, added_by) ON franchise.tenant_domains TO app_api;
GRANT UPDATE (status, verified_by, verified_at, revoked_by, revoked_at, row_version, updated_at)
  ON franchise.tenant_domains TO app_api;
GRANT INSERT (tenant_id, membership_id, kind, outcome, checked_on, expires_on, evidence_file_id,
              reason_code, recorded_by)
  ON franchise.staff_checks TO app_api;
GRANT INSERT (tenant_id, version_no, successor_tenant_id, plan_file_id, prepared_by)
  ON franchise.teach_out_plans TO app_api;
GRANT UPDATE (status, approved_by, approved_at, row_version, updated_at)
  ON franchise.teach_out_plans TO app_api;
GRANT INSERT (tenant_id, plan_id, reason, recheck_id, instrument, currency, amount_minor,
              term_cost_minor, delivery_cost_6m_minor, evidence_file_id, enrolled_count,
              submitted_by)
  ON franchise.teach_out_funding_checks TO app_api;
GRANT UPDATE (status, checked_by, checked_at, check_reason_code, row_version, updated_at)
  ON franchise.teach_out_funding_checks TO app_api;

GRANT USAGE ON SCHEMA franchise, app TO fn_franchise_onboarding;
GRANT USAGE ON SCHEMA audit TO fn_franchise_onboarding;
GRANT EXECUTE ON FUNCTION app.tenant_ids(), app.scope_all(), app.hq_tenant_id(), app.uuidv7()
  TO fn_franchise_onboarding;
GRANT SELECT ON franchise.onboarding_tasks, franchise.tenant_domains, franchise.staff_checks,
  franchise.teach_out_plans, franchise.teach_out_funding_checks, franchise.teach_out_rechecks,
  franchise.agreements, franchise.agreement_versions, franchise.applications,
  franchise.due_diligence_checks
  TO fn_franchise_onboarding;
GRANT INSERT (tenant_id, trigger, trigger_ref, enrolled_count)
  ON franchise.teach_out_rechecks TO fn_franchise_onboarding;
-- The audit writer columns every event writer has (AUDIT_EVENT_WRITER_COLUMNS).
GRANT INSERT (tenant_id, occurred_at, schema_version, category, action, outcome, reason_code,
              severity, actor_type, actor_id, actor_session_id, auth_method, mfa_level,
              role_grant_id, on_behalf_of_actor_id, agent_config_version_id, agent_run_id,
              target_type, target_id, target_tenant_id, acting_scope_tenant_id, request_id,
              correlation_id, route, context_key_id, src_ip_enc, user_agent_enc,
              subject_person_id, details_dek_id, details)
  ON audit.events TO fn_franchise_onboarding;

-- The gate read and the job's functions.
GRANT EXECUTE ON FUNCTION franchise.teach_out_refusal(uuid) TO app_api, app_api_hq, app_worker;
GRANT EXECUTE ON FUNCTION franchise.lifecycle_blockers(uuid, text, uuid, uuid)
  TO app_api, fn_core_tenancy;
GRANT EXECUTE ON FUNCTION franchise.teach_out_recheck_candidates(),
  franchise.open_teach_out_recheck(uuid, text, uuid, integer)
  TO app_worker;

-- The definers now belong to their NOLOGIN owners; their triggers exist.
-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over.
GRANT CREATE ON SCHEMA franchise TO fn_franchise_onboarding, fn_franchise_history;
ALTER FUNCTION franchise.lifecycle_blockers(uuid, text, uuid, uuid)
  OWNER TO fn_franchise_onboarding;
ALTER FUNCTION franchise.teach_out_refusal(uuid) OWNER TO fn_franchise_onboarding;
ALTER FUNCTION franchise.check_domain_unique() OWNER TO fn_franchise_onboarding;
ALTER FUNCTION franchise.teach_out_recheck_candidates() OWNER TO fn_franchise_onboarding;
ALTER FUNCTION franchise.open_teach_out_recheck(uuid, text, uuid, integer)
  OWNER TO fn_franchise_onboarding;
ALTER FUNCTION franchise.record_onboarding_status() OWNER TO fn_franchise_history;
REVOKE CREATE ON SCHEMA franchise FROM fn_franchise_onboarding, fn_franchise_history;
