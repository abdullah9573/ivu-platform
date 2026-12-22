-- Fee schedules, student awards, invoices and credit notes of the finance
-- module (database design D5, D6, D8, D13, D16; data model 2.11; CMS-FIN-01,
-- FINF-01, FINF-03, FINF-05; DM-2; Milestone 1 task 18).
--
-- finance.fee_schedules            kind T: one per program and owner; the
--                                  HQ default (tenant = HQ) or local tuition
--                                  (tenant = the franchise), DM-2.
-- finance.fee_schedule_versions    kind T: draft -> submitted -> approved or
--                                  rejected; immutable once submitted (D8);
--                                  the approver is never the creator or the
--                                  submitter (CMS-FIN-01, D16).
-- finance.fee_items                kind T: the only source of a price; added
--                                  only while the version is a draft.
-- finance.installment_plans/_lines kind T: shares of the total (basis points)
--                                  and due offsets; draft only.
-- finance.student_awards           kind T: scholarships, waivers, discounts;
--                                  requested -> approved or rejected, the
--                                  approver never the requester.
-- finance.book_keys                kind T: the book's finance data key (the
--                                  "tenant's finance key", 03 §2.11).
-- finance.invoices                 kind T: draft -> issued (number at issue)
--                                  or cancelled (drafts only); nothing
--                                  changes after issue; no stored total.
-- finance.invoice_bill_to          kind T: the bill-to copy as issued,
--                                  encrypted under the book's finance key.
-- finance.invoice_lines            kind T: the price snapshot of a fee item,
--                                  less an approved award.
-- finance.invoice_line_taxes       kind T: one row per line and tax rate
--                                  version, with the rate and rounding rule
--                                  used (FINF-03).
-- finance.invoice_installments     kind T: the due schedule as issued.
-- finance.credit_notes/_lines/_line_taxes  kind T: corrections of issued
--                                  invoices, requested by one person and
--                                  approved and issued by another.
--
-- Money is a bigint number of minor units plus an ISO 4217 code (D5); ratios
-- (tax, percentages, installment shares) are integer basis points, and the
-- one division with rounding is exact (numeric, never floating point).
--
-- App roles write these tables directly under RLS (their tenant scope), and
-- the guard triggers below hold every rule for every role: the actor of each
-- write comes from the transaction context (app.person_id(), set by the
-- trigger, never by the caller), so only a signed-in person creates, issues
-- or approves (AI never writes financial records, AGENTS.md section 4); the
-- status machines allow only their steps; an issued invoice or credit note
-- never changes; prices, awards, taxes and the ledger posting must agree at
-- issue. The ledger itself is still written only by its posting function.
--
-- The guard functions run as the caller (no definer): every row they read is
-- in the tenant the caller is writing, which the caller's policies show in
-- full, or in global reference data; a row the caller cannot see fails the
-- check (fail closed). Status history is written by a definer trigger owned
-- by fn_finance_ledger, the only writer of finance.status_history (D8).
--
-- Squawk: line numbers, quantities, versions and basis points are small
-- bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow AUDIT_SCHEMA, GRANT, SECURITY_DEFINER, OWNER_TO -- reason: nothing here names the audit schema, but the gate reads the trigger clauses of a file whose functions SET search_path as unqualified DML; exact grants of the RLS manifest entries (app_api reads and writes in its tenant scope); the status-history trigger is a definer owned by the NOLOGIN fn_finance_ledger (D3), which already writes finance.status_history

COMMENT ON SCHEMA finance IS
  'Finance: tax reference data (D2 kind R), the ledger core (Milestone 1 task 17), fees, awards, invoices and credit notes (task 18) and, later, payments (T).';

-- ---------------------------------------------------------------------------
-- Exact rounding (D5)
-- ---------------------------------------------------------------------------

-- p_numerator / p_denominator rounded to an integer, half up or half to
-- even, for a non-negative numerator and a positive denominator. numeric is
-- exact; a product of two bigints can exceed bigint, so the inputs are
-- numeric and the result fits in bigint for every bounded amount here.
CREATE FUNCTION finance.divide_rounded(p_numerator numeric, p_denominator numeric, p_mode text)
  RETURNS bigint
  LANGUAGE plpgsql
  IMMUTABLE
  STRICT
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_quotient numeric;
  v_twice_rest numeric;
BEGIN
  IF p_numerator < 0 OR p_denominator <= 0 OR p_mode NOT IN ('half_up', 'half_even') THEN
    RAISE EXCEPTION 'finance.rounding_invalid: a non-negative ratio and a known mode are needed'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_quotient := pg_catalog.div(p_numerator, p_denominator);
  v_twice_rest := 2 * (p_numerator - v_quotient * p_denominator);
  IF v_twice_rest > p_denominator
     OR (v_twice_rest = p_denominator
         AND (p_mode = 'half_up' OR pg_catalog.mod(v_quotient, 2) = 1)) THEN
    v_quotient := v_quotient + 1;
  END IF;
  RETURN v_quotient::bigint;
END
$fn$;
COMMENT ON FUNCTION finance.divide_rounded(numeric, numeric, text) IS
  'Exact integer division with half_up or half_even rounding (D5, FINF-03); the same rule as the TypeScript domain.';
REVOKE ALL ON FUNCTION finance.divide_rounded(numeric, numeric, text) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Fee schedules, versions, items and installment plans
-- ---------------------------------------------------------------------------

CREATE TABLE finance.fee_schedules (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  code text NOT NULL CONSTRAINT fee_schedules_code_format
    CHECK (code ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  name text NOT NULL CONSTRAINT fee_schedules_name_shape
    CHECK (char_length(name) BETWEEN 1 AND 200 AND name !~ '[[:cntrl:]]'),
  -- hq_default when the owner is HQ, local for a franchise's own tuition
  -- (DM-2); set by the insert guard from the tenant, never by the caller.
  scope text NOT NULL CONSTRAINT fee_schedules_scope_known
    CHECK (scope IN ('hq_default', 'local')),
  -- Loose reference to curriculum.programs (D9); NULL for a fee not tied to
  -- one program (an application fee for every program).
  program_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT fee_schedules_code_unique UNIQUE (tenant_id, code)
);
COMMENT ON TABLE finance.fee_schedules IS
  'Fee schedules: HQ default or a franchise''s local tuition (DM-2, FINF-01); prices live in versioned items.';
COMMENT ON COLUMN finance.fee_schedules.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedules.id IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedules.code IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedules.name IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedules.scope IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedules.program_id IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedules.created_by IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedules.created_at IS 'class=internal';

CREATE TABLE finance.fee_schedule_versions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  fee_schedule_id uuid NOT NULL,
  version_no integer NOT NULL CONSTRAINT fee_schedule_versions_no_range
    CHECK (version_no BETWEEN 1 AND 100000),
  -- The day the version takes effect (a civil date, D7). An invoice uses the
  -- approved version in force on its issue date (CMS-FIN-01).
  effective_from date NOT NULL CONSTRAINT fee_schedule_versions_effective_range
    CHECK (effective_from >= DATE '2000-01-01' AND effective_from < DATE '2200-01-01'),
  -- Every price of the version is in this currency (checked against
  -- ref.currencies by the insert guard; no foreign key across schemas, D9).
  currency text NOT NULL CONSTRAINT fee_schedule_versions_currency_format
    CHECK (currency ~ '^[A-Z]{3}$'),
  status text NOT NULL DEFAULT 'draft' CONSTRAINT fee_schedule_versions_status_known
    CHECK (status IN ('draft', 'submitted', 'approved', 'rejected')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  submitted_by uuid,
  submitted_at timestamptz,
  decided_by uuid,
  decided_at timestamptz,
  -- A fixed code (never free text: it reaches the audit log, SEC-07).
  decision_reason_code text CONSTRAINT fee_schedule_versions_reason_known
    CHECK (decision_reason_code IN ('incomplete', 'incorrect_amount', 'not_eligible', 'duplicate', 'policy', 'other')),
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT fee_schedule_versions_row_version_positive CHECK (row_version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, fee_schedule_id) REFERENCES finance.fee_schedules (tenant_id, id),
  CONSTRAINT fee_schedule_versions_no_unique UNIQUE (tenant_id, fee_schedule_id, version_no),
  -- Invoices and awards name (tenant, version, currency) together.
  CONSTRAINT fee_schedule_versions_currency_key UNIQUE (tenant_id, id, currency),
  CONSTRAINT fee_schedule_versions_submitted_fields CHECK (
    (status = 'draft') = (submitted_by IS NULL) AND (submitted_by IS NULL) = (submitted_at IS NULL)),
  -- Two people (CMS-FIN-01, D16): a decided version names its decider, who is
  -- neither its creator nor its submitter. Written so that a NULL decider
  -- fails (D16 "the same pattern on every approval row").
  CONSTRAINT fee_schedule_versions_two_people CHECK (
    status IN ('draft', 'submitted')
    OR (decided_by IS NOT NULL AND decided_at IS NOT NULL
        AND decided_by <> submitted_by AND decided_by <> created_by)),
  CONSTRAINT fee_schedule_versions_decision_fields CHECK (
    status IN ('approved', 'rejected') OR (decided_by IS NULL AND decided_at IS NULL))
);
COMMENT ON TABLE finance.fee_schedule_versions IS
  'Fee schedule versions: draft, submitted, approved or rejected by a second person; immutable once submitted (D8, CMS-FIN-01, FINF-01).';
COMMENT ON COLUMN finance.fee_schedule_versions.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedule_versions.id IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedule_versions.fee_schedule_id IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedule_versions.version_no IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedule_versions.effective_from IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedule_versions.currency IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedule_versions.status IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedule_versions.created_by IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedule_versions.created_at IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedule_versions.submitted_by IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedule_versions.submitted_at IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedule_versions.decided_by IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedule_versions.decided_at IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedule_versions.decision_reason_code IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedule_versions.row_version IS 'class=internal';
COMMENT ON COLUMN finance.fee_schedule_versions.updated_at IS 'class=internal';

-- One approved version per schedule and start day, so "the version in force
-- on a day" is never ambiguous.
CREATE UNIQUE INDEX fee_schedule_versions_one_in_force
  ON finance.fee_schedule_versions (tenant_id, fee_schedule_id, effective_from)
  WHERE status = 'approved';

CREATE TABLE finance.fee_items (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  fee_schedule_version_id uuid NOT NULL,
  code text NOT NULL CONSTRAINT fee_items_code_format CHECK (code ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  -- The invoice line text, copied to each line (a price label, never
  -- personal data).
  description text NOT NULL CONSTRAINT fee_items_description_shape
    CHECK (char_length(description) BETWEEN 1 AND 200 AND description !~ '[[:cntrl:]]'),
  kind text NOT NULL CONSTRAINT fee_items_kind_known CHECK (kind IN (
    'tuition', 'application', 'royalty', 'marketing', 'service', 'initial', 'renewal',
    'per_student')),
  -- Minor units in the version's currency (D5).
  amount_minor bigint NOT NULL CONSTRAINT fee_items_amount_range
    CHECK (amount_minor > 0 AND amount_minor < 1000000000000000),
  -- The tax code the price is taxed under (global reference data, same
  -- schema); NULL for a price without tax.
  tax_code_id uuid REFERENCES finance.tax_codes (id),
  -- Loose reference to an intake (fees by cohort, CMS-FIN-01; D9).
  intake_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, fee_schedule_version_id)
    REFERENCES finance.fee_schedule_versions (tenant_id, id),
  CONSTRAINT fee_items_code_unique UNIQUE (tenant_id, fee_schedule_version_id, code),
  -- Invoice lines name (tenant, item, version) together.
  CONSTRAINT fee_items_version_key UNIQUE (tenant_id, id, fee_schedule_version_id)
);
COMMENT ON TABLE finance.fee_items IS
  'Fee items: the only source of a price (CMS-FIN-01); added only while their version is a draft.';
COMMENT ON COLUMN finance.fee_items.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.fee_items.id IS 'class=internal';
COMMENT ON COLUMN finance.fee_items.fee_schedule_version_id IS 'class=internal';
COMMENT ON COLUMN finance.fee_items.code IS 'class=internal';
COMMENT ON COLUMN finance.fee_items.description IS 'class=internal';
COMMENT ON COLUMN finance.fee_items.kind IS 'class=internal';
COMMENT ON COLUMN finance.fee_items.amount_minor IS 'class=internal';
COMMENT ON COLUMN finance.fee_items.tax_code_id IS 'class=internal';
COMMENT ON COLUMN finance.fee_items.intake_id IS 'class=internal';
COMMENT ON COLUMN finance.fee_items.created_at IS 'class=internal';

CREATE TABLE finance.installment_plans (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  fee_schedule_version_id uuid NOT NULL,
  code text NOT NULL CONSTRAINT installment_plans_code_format
    CHECK (code ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  name text NOT NULL CONSTRAINT installment_plans_name_shape
    CHECK (char_length(name) BETWEEN 1 AND 200 AND name !~ '[[:cntrl:]]'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, fee_schedule_version_id)
    REFERENCES finance.fee_schedule_versions (tenant_id, id),
  CONSTRAINT installment_plans_code_unique UNIQUE (tenant_id, fee_schedule_version_id, code),
  CONSTRAINT installment_plans_version_key UNIQUE (tenant_id, id, fee_schedule_version_id)
);
COMMENT ON TABLE finance.installment_plans IS
  'Installment plans of a fee schedule version (CMS-FIN-01); added only while the version is a draft.';
COMMENT ON COLUMN finance.installment_plans.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.installment_plans.id IS 'class=internal';
COMMENT ON COLUMN finance.installment_plans.fee_schedule_version_id IS 'class=internal';
COMMENT ON COLUMN finance.installment_plans.code IS 'class=internal';
COMMENT ON COLUMN finance.installment_plans.name IS 'class=internal';
COMMENT ON COLUMN finance.installment_plans.created_at IS 'class=internal';

CREATE TABLE finance.installment_plan_lines (
  tenant_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  line_no integer NOT NULL CONSTRAINT installment_plan_lines_no_range CHECK (line_no BETWEEN 1 AND 24),
  -- Days after the invoice's issue date, or a fixed civil date (one of them).
  due_offset_days integer CONSTRAINT installment_plan_lines_offset_range
    CHECK (due_offset_days BETWEEN 0 AND 730),
  due_on date CONSTRAINT installment_plan_lines_due_range
    CHECK (due_on >= DATE '2000-01-01' AND due_on < DATE '2200-01-01'),
  -- The share of the invoice total in basis points; a plan's shares add up
  -- to 10,000 (checked when the version is submitted).
  share_bp integer NOT NULL CONSTRAINT installment_plan_lines_share_range
    CHECK (share_bp BETWEEN 1 AND 10000),
  PRIMARY KEY (tenant_id, plan_id, line_no),
  FOREIGN KEY (tenant_id, plan_id) REFERENCES finance.installment_plans (tenant_id, id),
  CONSTRAINT installment_plan_lines_one_due CHECK ((due_offset_days IS NULL) <> (due_on IS NULL))
);
COMMENT ON TABLE finance.installment_plan_lines IS
  'Installments of a plan: a share of the total in basis points and when it is due.';
COMMENT ON COLUMN finance.installment_plan_lines.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.installment_plan_lines.plan_id IS 'class=internal';
COMMENT ON COLUMN finance.installment_plan_lines.line_no IS 'class=internal';
COMMENT ON COLUMN finance.installment_plan_lines.due_offset_days IS 'class=internal';
COMMENT ON COLUMN finance.installment_plan_lines.due_on IS 'class=internal';
COMMENT ON COLUMN finance.installment_plan_lines.share_bp IS 'class=internal';

-- ---------------------------------------------------------------------------
-- Student awards (scholarships, waivers, discounts)
-- ---------------------------------------------------------------------------

CREATE TABLE finance.student_awards (
  -- The book that bills the student (the issuer of the invoices it reduces).
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- Loose reference to the student's person (D9).
  student_person_id uuid NOT NULL,
  -- The fee schedule version the award reduces, and its owner (HQ or the
  -- franchise, DM-2).
  fee_tenant_id uuid NOT NULL,
  fee_schedule_version_id uuid NOT NULL,
  kind text NOT NULL CONSTRAINT student_awards_kind_known
    CHECK (kind IN ('scholarship', 'waiver', 'discount')),
  -- The fee kind it reduces (tuition by default).
  applies_to_kind text NOT NULL DEFAULT 'tuition' CONSTRAINT student_awards_applies_to_known
    CHECK (applies_to_kind IN ('tuition', 'application', 'service', 'per_student')),
  -- A fixed amount in the version's currency, or a percentage in basis
  -- points (data model 2.11).
  amount_minor bigint CONSTRAINT student_awards_amount_range
    CHECK (amount_minor > 0 AND amount_minor < 1000000000000000),
  currency text CONSTRAINT student_awards_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
  percent_bp integer CONSTRAINT student_awards_percent_range CHECK (percent_bp BETWEEN 1 AND 10000),
  -- A fixed code (never free text: it reaches the audit log next to the
  -- student's id, SEC-07).
  reason_code text NOT NULL CONSTRAINT student_awards_reason_known
    CHECK (reason_code IN ('merit', 'need', 'sibling', 'staff', 'partner', 'policy', 'other')),
  status text NOT NULL DEFAULT 'requested' CONSTRAINT student_awards_status_known
    CHECK (status IN ('requested', 'approved', 'rejected')),
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid,
  decided_at timestamptz,
  decision_reason_code text CONSTRAINT student_awards_decision_reason_known
    CHECK (decision_reason_code IN ('incomplete', 'incorrect_amount', 'not_eligible', 'duplicate', 'policy', 'other')),
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT student_awards_row_version_positive CHECK (row_version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (fee_tenant_id, fee_schedule_version_id)
    REFERENCES finance.fee_schedule_versions (tenant_id, id),
  CONSTRAINT student_awards_amount_or_percent
    CHECK ((amount_minor IS NOT NULL AND currency IS NOT NULL) <> (percent_bp IS NOT NULL)),
  CONSTRAINT student_awards_currency_with_amount CHECK ((amount_minor IS NULL) = (currency IS NULL)),
  -- Approver differs from requester (CMS-FIN-01, D16); a NULL decider fails.
  -- Nobody requests or decides an award for themselves (separation of
  -- duties: staff may also be students).
  CONSTRAINT student_awards_two_people CHECK (
    status = 'requested'
    OR (decided_by IS NOT NULL AND decided_at IS NOT NULL AND decided_by <> requested_by
        AND decided_by <> student_person_id)),
  CONSTRAINT student_awards_not_own CHECK (requested_by <> student_person_id),
  CONSTRAINT student_awards_decision_fields
    CHECK (status <> 'requested' OR (decided_by IS NULL AND decided_at IS NULL))
);
COMMENT ON TABLE finance.student_awards IS
  'Scholarships, waivers and discounts on a fee version, approved by a second person (CMS-FIN-01).';
COMMENT ON COLUMN finance.student_awards.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.student_awards.id IS 'class=internal';
COMMENT ON COLUMN finance.student_awards.student_person_id IS 'class=confidential';
COMMENT ON COLUMN finance.student_awards.fee_tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.student_awards.fee_schedule_version_id IS 'class=internal';
COMMENT ON COLUMN finance.student_awards.kind IS 'class=confidential';
COMMENT ON COLUMN finance.student_awards.applies_to_kind IS 'class=internal';
COMMENT ON COLUMN finance.student_awards.amount_minor IS 'class=confidential';
COMMENT ON COLUMN finance.student_awards.currency IS 'class=internal';
COMMENT ON COLUMN finance.student_awards.percent_bp IS 'class=confidential';
COMMENT ON COLUMN finance.student_awards.reason_code IS 'class=confidential';
COMMENT ON COLUMN finance.student_awards.status IS 'class=internal';
COMMENT ON COLUMN finance.student_awards.requested_by IS 'class=internal';
COMMENT ON COLUMN finance.student_awards.requested_at IS 'class=internal';
COMMENT ON COLUMN finance.student_awards.decided_by IS 'class=internal';
COMMENT ON COLUMN finance.student_awards.decided_at IS 'class=internal';
COMMENT ON COLUMN finance.student_awards.decision_reason_code IS 'class=internal';
COMMENT ON COLUMN finance.student_awards.row_version IS 'class=internal';
COMMENT ON COLUMN finance.student_awards.updated_at IS 'class=internal';

CREATE INDEX student_awards_student_idx ON finance.student_awards (tenant_id, student_person_id);

-- ---------------------------------------------------------------------------
-- The book's finance key
-- ---------------------------------------------------------------------------

CREATE TABLE finance.book_keys (
  tenant_id uuid NOT NULL PRIMARY KEY,
  -- The key store's data key of this book (`dek:<id>`). Bill-to copies are
  -- encrypted under it, not under a person's key, so erasing a person does
  -- not remove a legal-retention copy (03 §2.11, §3.2).
  dek_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT book_keys_dek_key UNIQUE (tenant_id, dek_id)
);
COMMENT ON TABLE finance.book_keys IS
  'The finance data key of each book, for bill-to copies (03 §2.11); never changes.';
COMMENT ON COLUMN finance.book_keys.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.book_keys.dek_id IS 'class=internal';
COMMENT ON COLUMN finance.book_keys.created_at IS 'class=internal';

-- ---------------------------------------------------------------------------
-- Invoices
-- ---------------------------------------------------------------------------

CREATE TABLE finance.invoices (
  -- The issuing book.
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  series_code text NOT NULL DEFAULT 'invoice' CONSTRAINT invoices_series_known
    CHECK (series_code = 'invoice'),
  -- INV-<year>-<number>, allocated gap-free at issue (D13).
  invoice_number text CONSTRAINT invoices_number_format
    CHECK (invoice_number ~ '^INV-[0-9]{4}-[0-9]{6,12}$'),
  bill_to_kind text NOT NULL DEFAULT 'student' CONSTRAINT invoices_bill_to_kind_known
    CHECK (bill_to_kind = 'student'),
  -- Loose reference to the student's person (D9).
  bill_to_person_id uuid NOT NULL,
  -- The approved fee schedule version every line is priced from, and its
  -- owner (HQ default or the franchise's local tuition, DM-2).
  fee_tenant_id uuid NOT NULL,
  fee_schedule_version_id uuid NOT NULL,
  currency text NOT NULL CONSTRAINT invoices_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
  installment_plan_id uuid,
  -- Asked for on a draft without a plan; at issue, the first installment's
  -- due date when there is a plan.
  due_on date CONSTRAINT invoices_due_range
    CHECK (due_on >= DATE '2000-01-01' AND due_on < DATE '2200-01-01'),
  status text NOT NULL DEFAULT 'draft' CONSTRAINT invoices_status_known
    CHECK (status IN ('draft', 'issued', 'cancelled')),
  -- The rounding rule of the invoice's taxes, copied from the tax rate
  -- versions at issue (FINF-03); NULL when nothing is taxed.
  tax_rounding_scope text CONSTRAINT invoices_rounding_scope_known
    CHECK (tax_rounding_scope IN ('line', 'invoice')),
  tax_rounding_mode text CONSTRAINT invoices_rounding_mode_known
    CHECK (tax_rounding_mode IN ('half_up', 'half_even')),
  -- The invoice date (a civil date in the book's zone, D7) and the tax point.
  issued_on date CONSTRAINT invoices_issued_range
    CHECK (issued_on >= DATE '2000-01-01' AND issued_on < DATE '2200-01-01'),
  issued_at timestamptz,
  issued_by uuid,
  -- The ledger entry of the issue: Dr student receivable / Cr revenue and tax.
  journal_entry_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  cancelled_by uuid,
  cancelled_at timestamptz,
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT invoices_row_version_positive CHECK (row_version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (fee_tenant_id, fee_schedule_version_id, currency)
    REFERENCES finance.fee_schedule_versions (tenant_id, id, currency),
  FOREIGN KEY (fee_tenant_id, installment_plan_id, fee_schedule_version_id)
    REFERENCES finance.installment_plans (tenant_id, id, fee_schedule_version_id),
  FOREIGN KEY (tenant_id, journal_entry_id) REFERENCES finance.journal_entries (tenant_id, id),
  CONSTRAINT invoices_number_unique UNIQUE (tenant_id, series_code, invoice_number),
  -- Lines name (tenant, invoice, fee owner, version) together, so every line
  -- is priced from the invoice's own version.
  CONSTRAINT invoices_version_key UNIQUE (tenant_id, id, fee_tenant_id, fee_schedule_version_id),
  CONSTRAINT invoices_one_entry UNIQUE (tenant_id, journal_entry_id),
  CONSTRAINT invoices_due_known CHECK (installment_plan_id IS NOT NULL OR due_on IS NOT NULL),
  CONSTRAINT invoices_issued_fields CHECK (
    (status = 'issued') = (invoice_number IS NOT NULL)
    AND (status <> 'issued'
         OR (issued_on IS NOT NULL AND issued_at IS NOT NULL AND issued_by IS NOT NULL
             AND journal_entry_id IS NOT NULL AND due_on IS NOT NULL))),
  CONSTRAINT invoices_rounding_pair
    CHECK ((tax_rounding_scope IS NULL) = (tax_rounding_mode IS NULL)),
  CONSTRAINT invoices_cancelled_fields
    CHECK ((status = 'cancelled') = (cancelled_by IS NOT NULL AND cancelled_at IS NOT NULL))
);
COMMENT ON TABLE finance.invoices IS
  'Invoices: draft, issued (number at issue, never changed after) or cancelled while a draft; no stored total (D6, FINF-01).';
COMMENT ON COLUMN finance.invoices.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.invoices.id IS 'class=internal';
COMMENT ON COLUMN finance.invoices.series_code IS 'class=internal';
COMMENT ON COLUMN finance.invoices.invoice_number IS 'class=internal';
COMMENT ON COLUMN finance.invoices.bill_to_kind IS 'class=internal';
COMMENT ON COLUMN finance.invoices.bill_to_person_id IS 'class=confidential';
COMMENT ON COLUMN finance.invoices.fee_tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.invoices.fee_schedule_version_id IS 'class=internal';
COMMENT ON COLUMN finance.invoices.currency IS 'class=internal';
COMMENT ON COLUMN finance.invoices.installment_plan_id IS 'class=internal';
COMMENT ON COLUMN finance.invoices.due_on IS 'class=confidential';
COMMENT ON COLUMN finance.invoices.status IS 'class=internal';
COMMENT ON COLUMN finance.invoices.tax_rounding_scope IS 'class=internal';
COMMENT ON COLUMN finance.invoices.tax_rounding_mode IS 'class=internal';
COMMENT ON COLUMN finance.invoices.issued_on IS 'class=confidential';
COMMENT ON COLUMN finance.invoices.issued_at IS 'class=internal';
COMMENT ON COLUMN finance.invoices.issued_by IS 'class=internal';
COMMENT ON COLUMN finance.invoices.journal_entry_id IS 'class=internal';
COMMENT ON COLUMN finance.invoices.created_by IS 'class=internal';
COMMENT ON COLUMN finance.invoices.created_at IS 'class=internal';
COMMENT ON COLUMN finance.invoices.cancelled_by IS 'class=internal';
COMMENT ON COLUMN finance.invoices.cancelled_at IS 'class=internal';
COMMENT ON COLUMN finance.invoices.row_version IS 'class=internal';
COMMENT ON COLUMN finance.invoices.updated_at IS 'class=internal';

CREATE INDEX invoices_person_idx ON finance.invoices (tenant_id, bill_to_person_id);
-- The fee-version foreign key, and "invoices from this version" reads.
CREATE INDEX invoices_version_idx ON finance.invoices (tenant_id, fee_tenant_id, fee_schedule_version_id);

CREATE TABLE finance.invoice_bill_to (
  tenant_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  -- The book's finance key (finance.book_keys); the envelopes below are
  -- under `dek:<dek_id>`.
  dek_id uuid NOT NULL,
  -- Key-store envelopes (header IVE1); never plain text.
  legal_name_enc bytea NOT NULL CONSTRAINT invoice_bill_to_name_envelope
    CHECK (pg_catalog.substring(legal_name_enc, 1, 4) = '\x49564501'::bytea
           AND pg_catalog.length(legal_name_enc) BETWEEN 33 AND 4096),
  address_enc bytea CONSTRAINT invoice_bill_to_address_envelope
    CHECK (pg_catalog.substring(address_enc, 1, 4) = '\x49564501'::bytea
           AND pg_catalog.length(address_enc) BETWEEN 33 AND 4096),
  tax_id_enc bytea CONSTRAINT invoice_bill_to_tax_id_envelope
    CHECK (pg_catalog.substring(tax_id_enc, 1, 4) = '\x49564501'::bytea
           AND pg_catalog.length(tax_id_enc) BETWEEN 33 AND 4096),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, invoice_id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES finance.invoices (tenant_id, id),
  FOREIGN KEY (tenant_id, dek_id) REFERENCES finance.book_keys (tenant_id, dek_id)
);
COMMENT ON TABLE finance.invoice_bill_to IS
  'The bill-to details as issued: a legal-retention copy encrypted under the book''s finance key (03 §2.11, §3.2).';
COMMENT ON COLUMN finance.invoice_bill_to.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.invoice_bill_to.invoice_id IS 'class=internal';
COMMENT ON COLUMN finance.invoice_bill_to.dek_id IS 'class=internal';
COMMENT ON COLUMN finance.invoice_bill_to.legal_name_enc IS 'class=confidential; encrypted';
COMMENT ON COLUMN finance.invoice_bill_to.address_enc IS 'class=confidential; encrypted';
COMMENT ON COLUMN finance.invoice_bill_to.tax_id_enc IS 'class=confidential; encrypted';
COMMENT ON COLUMN finance.invoice_bill_to.created_at IS 'class=internal';

CREATE TABLE finance.invoice_lines (
  tenant_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  line_no integer NOT NULL CONSTRAINT invoice_lines_no_range CHECK (line_no BETWEEN 1 AND 100),
  fee_tenant_id uuid NOT NULL,
  fee_schedule_version_id uuid NOT NULL,
  fee_item_id uuid NOT NULL,
  -- Snapshot of the fee item (3.2): kind, text, price and tax code.
  fee_kind text NOT NULL,
  description text NOT NULL,
  quantity integer NOT NULL CONSTRAINT invoice_lines_quantity_range CHECK (quantity BETWEEN 1 AND 1000),
  unit_amount_minor bigint NOT NULL CONSTRAINT invoice_lines_unit_range
    CHECK (unit_amount_minor > 0 AND unit_amount_minor < 1000000000000000),
  -- The reduction from an approved award; 0 without one.
  discount_minor bigint NOT NULL DEFAULT 0 CONSTRAINT invoice_lines_discount_range
    CHECK (discount_minor >= 0),
  student_award_id uuid,
  -- quantity × unit − discount: the line's net, the tax base.
  amount_minor bigint NOT NULL,
  tax_code_id uuid REFERENCES finance.tax_codes (id),
  PRIMARY KEY (tenant_id, invoice_id, line_no),
  FOREIGN KEY (tenant_id, invoice_id, fee_tenant_id, fee_schedule_version_id)
    REFERENCES finance.invoices (tenant_id, id, fee_tenant_id, fee_schedule_version_id),
  FOREIGN KEY (fee_tenant_id, fee_item_id, fee_schedule_version_id)
    REFERENCES finance.fee_items (tenant_id, id, fee_schedule_version_id),
  FOREIGN KEY (tenant_id, student_award_id) REFERENCES finance.student_awards (tenant_id, id),
  CONSTRAINT invoice_lines_amount_rule CHECK (
    amount_minor >= 0 AND amount_minor < 1000000000000000
    AND amount_minor::numeric = quantity::numeric * unit_amount_minor::numeric - discount_minor::numeric),
  CONSTRAINT invoice_lines_discount_needs_award CHECK (discount_minor = 0 OR student_award_id IS NOT NULL),
  -- An award reduces one line of an invoice at most.
  CONSTRAINT invoice_lines_award_once UNIQUE (tenant_id, invoice_id, student_award_id)
);
COMMENT ON TABLE finance.invoice_lines IS
  'Invoice lines: the price snapshot of a fee item less an approved award (CMS-FIN-01, 03 §3.2).';
COMMENT ON COLUMN finance.invoice_lines.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.invoice_lines.invoice_id IS 'class=internal';
COMMENT ON COLUMN finance.invoice_lines.line_no IS 'class=internal';
COMMENT ON COLUMN finance.invoice_lines.fee_tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.invoice_lines.fee_schedule_version_id IS 'class=internal';
COMMENT ON COLUMN finance.invoice_lines.fee_item_id IS 'class=internal';
COMMENT ON COLUMN finance.invoice_lines.fee_kind IS 'class=internal';
COMMENT ON COLUMN finance.invoice_lines.description IS 'class=internal';
COMMENT ON COLUMN finance.invoice_lines.quantity IS 'class=confidential';
COMMENT ON COLUMN finance.invoice_lines.unit_amount_minor IS 'class=confidential';
COMMENT ON COLUMN finance.invoice_lines.discount_minor IS 'class=confidential';
COMMENT ON COLUMN finance.invoice_lines.student_award_id IS 'class=internal';
COMMENT ON COLUMN finance.invoice_lines.amount_minor IS 'class=confidential';
COMMENT ON COLUMN finance.invoice_lines.tax_code_id IS 'class=internal';

-- The award foreign key. Fee items are never deleted, so their foreign key
-- needs no index (and one leading with fee_tenant_id would break D3).
CREATE INDEX invoice_lines_award_idx ON finance.invoice_lines (tenant_id, student_award_id)
  WHERE student_award_id IS NOT NULL;

CREATE TABLE finance.invoice_line_taxes (
  tenant_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  line_no integer NOT NULL,
  tax_rate_version_id uuid NOT NULL REFERENCES finance.tax_rate_versions (id),
  -- The rate and rounding rule used, as on the version (FINF-03): the tax
  -- stays re-derivable even without reading reference data.
  rate_bp integer NOT NULL CONSTRAINT invoice_line_taxes_rate_range CHECK (rate_bp BETWEEN 0 AND 10000),
  rounding_scope text NOT NULL CONSTRAINT invoice_line_taxes_scope_known
    CHECK (rounding_scope IN ('line', 'invoice')),
  rounding_mode text NOT NULL CONSTRAINT invoice_line_taxes_mode_known
    CHECK (rounding_mode IN ('half_up', 'half_even')),
  base_minor bigint NOT NULL CONSTRAINT invoice_line_taxes_base_range CHECK (base_minor >= 0),
  tax_minor bigint NOT NULL CONSTRAINT invoice_line_taxes_tax_range CHECK (tax_minor >= 0),
  PRIMARY KEY (tenant_id, invoice_id, line_no, tax_rate_version_id),
  FOREIGN KEY (tenant_id, invoice_id, line_no)
    REFERENCES finance.invoice_lines (tenant_id, invoice_id, line_no)
);
COMMENT ON TABLE finance.invoice_line_taxes IS
  'Tax per invoice line and tax rate version, with the rate and rounding rule used (FINF-03).';
COMMENT ON COLUMN finance.invoice_line_taxes.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.invoice_line_taxes.invoice_id IS 'class=internal';
COMMENT ON COLUMN finance.invoice_line_taxes.line_no IS 'class=internal';
COMMENT ON COLUMN finance.invoice_line_taxes.tax_rate_version_id IS 'class=internal';
COMMENT ON COLUMN finance.invoice_line_taxes.rate_bp IS 'class=internal';
COMMENT ON COLUMN finance.invoice_line_taxes.rounding_scope IS 'class=internal';
COMMENT ON COLUMN finance.invoice_line_taxes.rounding_mode IS 'class=internal';
COMMENT ON COLUMN finance.invoice_line_taxes.base_minor IS 'class=confidential';
COMMENT ON COLUMN finance.invoice_line_taxes.tax_minor IS 'class=confidential';

CREATE TABLE finance.invoice_installments (
  tenant_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  installment_no integer NOT NULL CONSTRAINT invoice_installments_no_range
    CHECK (installment_no BETWEEN 1 AND 24),
  due_on date NOT NULL CONSTRAINT invoice_installments_due_range
    CHECK (due_on >= DATE '2000-01-01' AND due_on < DATE '2200-01-01'),
  amount_minor bigint NOT NULL CONSTRAINT invoice_installments_amount_range CHECK (amount_minor >= 0),
  PRIMARY KEY (tenant_id, invoice_id, installment_no),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES finance.invoices (tenant_id, id)
);
COMMENT ON TABLE finance.invoice_installments IS
  'The due schedule of an issued invoice, from its installment plan; adds up to the invoice total.';
COMMENT ON COLUMN finance.invoice_installments.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.invoice_installments.invoice_id IS 'class=internal';
COMMENT ON COLUMN finance.invoice_installments.installment_no IS 'class=internal';
COMMENT ON COLUMN finance.invoice_installments.due_on IS 'class=confidential';
COMMENT ON COLUMN finance.invoice_installments.amount_minor IS 'class=confidential';

-- ---------------------------------------------------------------------------
-- Credit notes (corrections of issued invoices, FINF-05)
-- ---------------------------------------------------------------------------

CREATE TABLE finance.credit_notes (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  invoice_id uuid NOT NULL,
  series_code text NOT NULL DEFAULT 'credit_note' CONSTRAINT credit_notes_series_known
    CHECK (series_code = 'credit_note'),
  -- CN-<year>-<number>, allocated gap-free at issue (D13).
  credit_note_number text CONSTRAINT credit_notes_number_format
    CHECK (credit_note_number ~ '^CN-[0-9]{4}-[0-9]{6,12}$'),
  -- A fixed code (never free text: it reaches the audit log, SEC-07).
  reason_code text NOT NULL CONSTRAINT credit_notes_reason_known
    CHECK (reason_code IN ('withdrawal', 'billing_error', 'duplicate', 'fee_change', 'goodwill', 'other')),
  status text NOT NULL DEFAULT 'requested' CONSTRAINT credit_notes_status_known
    CHECK (status IN ('requested', 'issued', 'rejected')),
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid,
  decided_at timestamptz,
  issued_on date CONSTRAINT credit_notes_issued_range
    CHECK (issued_on >= DATE '2000-01-01' AND issued_on < DATE '2200-01-01'),
  journal_entry_id uuid,
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT credit_notes_row_version_positive CHECK (row_version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES finance.invoices (tenant_id, id),
  FOREIGN KEY (tenant_id, journal_entry_id) REFERENCES finance.journal_entries (tenant_id, id),
  CONSTRAINT credit_notes_number_unique UNIQUE (tenant_id, series_code, credit_note_number),
  CONSTRAINT credit_notes_invoice_key UNIQUE (tenant_id, id, invoice_id),
  CONSTRAINT credit_notes_one_entry UNIQUE (tenant_id, journal_entry_id),
  -- Two people (FINF-05, D16): the approver who issues is never the
  -- requester; a NULL decider fails.
  CONSTRAINT credit_notes_two_people CHECK (
    status = 'requested'
    OR (decided_by IS NOT NULL AND decided_at IS NOT NULL AND decided_by <> requested_by)),
  CONSTRAINT credit_notes_issued_fields CHECK (
    (status = 'issued') = (credit_note_number IS NOT NULL)
    AND (status = 'issued') = (issued_on IS NOT NULL)
    AND (status = 'issued') = (journal_entry_id IS NOT NULL))
);
COMMENT ON TABLE finance.credit_notes IS
  'Credit notes: corrections of issued invoices, requested by one person and issued by a second (FINF-05, D6).';
COMMENT ON COLUMN finance.credit_notes.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.credit_notes.id IS 'class=internal';
COMMENT ON COLUMN finance.credit_notes.invoice_id IS 'class=internal';
COMMENT ON COLUMN finance.credit_notes.series_code IS 'class=internal';
COMMENT ON COLUMN finance.credit_notes.credit_note_number IS 'class=internal';
COMMENT ON COLUMN finance.credit_notes.reason_code IS 'class=confidential';
COMMENT ON COLUMN finance.credit_notes.status IS 'class=internal';
COMMENT ON COLUMN finance.credit_notes.requested_by IS 'class=internal';
COMMENT ON COLUMN finance.credit_notes.requested_at IS 'class=internal';
COMMENT ON COLUMN finance.credit_notes.decided_by IS 'class=internal';
COMMENT ON COLUMN finance.credit_notes.decided_at IS 'class=internal';
COMMENT ON COLUMN finance.credit_notes.issued_on IS 'class=confidential';
COMMENT ON COLUMN finance.credit_notes.journal_entry_id IS 'class=internal';
COMMENT ON COLUMN finance.credit_notes.row_version IS 'class=internal';
COMMENT ON COLUMN finance.credit_notes.updated_at IS 'class=internal';

CREATE INDEX credit_notes_invoice_idx ON finance.credit_notes (tenant_id, invoice_id);

CREATE TABLE finance.credit_note_lines (
  tenant_id uuid NOT NULL,
  credit_note_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  line_no integer NOT NULL CONSTRAINT credit_note_lines_no_range CHECK (line_no BETWEEN 1 AND 100),
  invoice_line_no integer NOT NULL,
  -- The net amount credited on the invoice line (its tax follows in
  -- credit_note_line_taxes).
  amount_minor bigint NOT NULL CONSTRAINT credit_note_lines_amount_range
    CHECK (amount_minor > 0 AND amount_minor < 1000000000000000),
  PRIMARY KEY (tenant_id, credit_note_id, line_no),
  FOREIGN KEY (tenant_id, credit_note_id, invoice_id)
    REFERENCES finance.credit_notes (tenant_id, id, invoice_id),
  FOREIGN KEY (tenant_id, invoice_id, invoice_line_no)
    REFERENCES finance.invoice_lines (tenant_id, invoice_id, line_no),
  CONSTRAINT credit_note_lines_invoice_line_once UNIQUE (tenant_id, credit_note_id, invoice_line_no)
);
COMMENT ON TABLE finance.credit_note_lines IS
  'Credit note lines: the net amount credited on one invoice line.';
COMMENT ON COLUMN finance.credit_note_lines.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.credit_note_lines.credit_note_id IS 'class=internal';
COMMENT ON COLUMN finance.credit_note_lines.invoice_id IS 'class=internal';
COMMENT ON COLUMN finance.credit_note_lines.line_no IS 'class=internal';
COMMENT ON COLUMN finance.credit_note_lines.invoice_line_no IS 'class=internal';
COMMENT ON COLUMN finance.credit_note_lines.amount_minor IS 'class=confidential';

CREATE INDEX credit_note_lines_invoice_line_idx
  ON finance.credit_note_lines (tenant_id, invoice_id, invoice_line_no);

CREATE TABLE finance.credit_note_line_taxes (
  tenant_id uuid NOT NULL,
  credit_note_id uuid NOT NULL,
  line_no integer NOT NULL,
  tax_rate_version_id uuid NOT NULL REFERENCES finance.tax_rate_versions (id),
  base_minor bigint NOT NULL CONSTRAINT credit_note_line_taxes_base_range CHECK (base_minor >= 0),
  tax_minor bigint NOT NULL CONSTRAINT credit_note_line_taxes_tax_range CHECK (tax_minor >= 0),
  PRIMARY KEY (tenant_id, credit_note_id, line_no, tax_rate_version_id),
  FOREIGN KEY (tenant_id, credit_note_id, line_no)
    REFERENCES finance.credit_note_lines (tenant_id, credit_note_id, line_no)
);
COMMENT ON TABLE finance.credit_note_line_taxes IS
  'Tax credited per credit note line and tax rate version (FINF-03).';
COMMENT ON COLUMN finance.credit_note_line_taxes.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.credit_note_line_taxes.credit_note_id IS 'class=internal';
COMMENT ON COLUMN finance.credit_note_line_taxes.line_no IS 'class=internal';
COMMENT ON COLUMN finance.credit_note_line_taxes.tax_rate_version_id IS 'class=internal';
COMMENT ON COLUMN finance.credit_note_line_taxes.base_minor IS 'class=confidential';
COMMENT ON COLUMN finance.credit_note_line_taxes.tax_minor IS 'class=confidential';

-- ---------------------------------------------------------------------------
-- Guards (every role, the table owner included; D6, D8, D16)
-- ---------------------------------------------------------------------------

-- The acting person of a finance document write. Only a signed-in person
-- creates, issues or approves (AI and service principals never write
-- financial records, AGENTS.md section 4).
CREATE FUNCTION finance.document_actor() RETURNS uuid
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_person uuid := app.person_id();
BEGIN
  IF v_person IS NULL THEN
    RAISE EXCEPTION 'finance.person_required: only a signed-in person writes finance documents'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN v_person;
END
$fn$;
COMMENT ON FUNCTION finance.document_actor() IS
  'The acting person of a fee, award, invoice or credit-note write; refuses a context without one.';
REVOKE ALL ON FUNCTION finance.document_actor() FROM PUBLIC;

-- Fee schedules: the scope follows the owner (HQ default or local, DM-2), the
-- creator is the acting person; a schedule never changes.
CREATE FUNCTION finance.guard_fee_schedule_insert() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  NEW.created_by := finance.document_actor();
  NEW.scope := CASE WHEN NEW.tenant_id = app.hq_tenant_id() THEN 'hq_default' ELSE 'local' END;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_fee_schedule_insert() IS
  'BEFORE INSERT trigger on fee schedules: scope from the owner tenant, creator from the context (DM-2).';
REVOKE ALL ON FUNCTION finance.guard_fee_schedule_insert() FROM PUBLIC;

-- Fee schedule versions: a draft is created by the acting person; it moves
-- draft -> submitted (with at least one item, every plan adding up to
-- 10,000 bp) -> approved or rejected by a second person; nothing else ever
-- changes (D8: a version is immutable once submitted).
CREATE FUNCTION finance.guard_fee_version_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.document_immutable: a fee schedule version is never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := finance.document_actor();
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'finance.fee_version_transition: a version starts as a draft'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM ref.currencies c WHERE c.code = NEW.currency) THEN
      RAISE EXCEPTION 'finance.currency_unknown: the currency is not in ref.currencies'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    NEW.created_by := v_actor;
    NEW.submitted_by := NULL;
    NEW.submitted_at := NULL;
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    NEW.decision_reason_code := NULL;
    RETURN NEW;
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.fee_schedule_id, NEW.version_no, NEW.effective_from,
      NEW.currency, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.fee_schedule_id, OLD.version_no, OLD.effective_from,
      OLD.currency, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'finance.document_immutable: a fee schedule version keeps its content'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'draft' AND NEW.status = 'submitted' THEN
    IF NOT EXISTS (SELECT 1 FROM finance.fee_items i
                    WHERE i.tenant_id = NEW.tenant_id AND i.fee_schedule_version_id = NEW.id) THEN
      RAISE EXCEPTION 'finance.fee_version_empty: a version needs at least one fee item'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM finance.installment_plans p
                WHERE p.tenant_id = NEW.tenant_id AND p.fee_schedule_version_id = NEW.id
                  AND coalesce((SELECT sum(l.share_bp) FROM finance.installment_plan_lines l
                                 WHERE l.tenant_id = p.tenant_id AND l.plan_id = p.id), 0) <> 10000) THEN
      RAISE EXCEPTION 'finance.installment_shares: every plan''s shares add up to 10000 basis points'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.submitted_by := v_actor;
    NEW.submitted_at := pg_catalog.now();
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    NEW.decision_reason_code := NULL;
  ELSIF OLD.status = 'submitted' AND NEW.status IN ('approved', 'rejected') THEN
    -- Approver differs from creator and submitter (CMS-FIN-01, D16).
    IF v_actor = OLD.submitted_by OR v_actor = OLD.created_by THEN
      RAISE EXCEPTION 'finance.self_approval: the creator or submitter cannot decide this version'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.submitted_by := OLD.submitted_by;
    NEW.submitted_at := OLD.submitted_at;
    NEW.decided_by := v_actor;
    NEW.decided_at := pg_catalog.now();
  ELSE
    RAISE EXCEPTION 'finance.fee_version_transition: this status change is not allowed'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_fee_version_change() IS
  'BEFORE INSERT OR UPDATE OR DELETE trigger: draft -> submitted -> approved/rejected by a second person; immutable content (D8, D16).';
REVOKE ALL ON FUNCTION finance.guard_fee_version_change() FROM PUBLIC;

-- Items and installment plans are added only while their version is a draft,
-- and only by the person who drafted it (so a third person cannot slip a
-- price into someone else's draft before it is submitted, D16); the version
-- row is locked FOR SHARE, so a submit waits for this insert and an insert
-- after a submit sees it submitted.
CREATE FUNCTION finance.guard_fee_version_content() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_status text;
  v_creator uuid;
BEGIN
  IF TG_TABLE_NAME = 'installment_plan_lines' THEN
    SELECT v.status, v.created_by INTO v_status, v_creator
      FROM finance.installment_plans p
      JOIN finance.fee_schedule_versions v
        ON v.tenant_id = p.tenant_id AND v.id = p.fee_schedule_version_id
     WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.plan_id
       FOR SHARE OF v;
  ELSE
    SELECT v.status, v.created_by INTO v_status, v_creator
      FROM finance.fee_schedule_versions v
     WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.fee_schedule_version_id
       FOR SHARE;
  END IF;
  IF v_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'finance.fee_version_sealed: a submitted version never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_creator IS DISTINCT FROM finance.document_actor() THEN
    RAISE EXCEPTION 'finance.document_immutable: only the drafter adds to a draft'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_fee_version_content() IS
  'BEFORE INSERT trigger on fee items and installment plans: only while the version is a draft (D8).';
REVOKE ALL ON FUNCTION finance.guard_fee_version_content() FROM PUBLIC;

-- Awards: requested by the acting person on an approved fee version (the
-- version must be visible to the requester); requested -> approved or
-- rejected by a second person; nothing else changes.
CREATE FUNCTION finance.guard_student_award_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor uuid;
  v_version record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.document_immutable: an award is never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := finance.document_actor();
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'requested' THEN
      RAISE EXCEPTION 'finance.award_transition: an award starts as requested'
        USING ERRCODE = 'check_violation';
    END IF;
    -- The same owner rule as invoices: a book's own fees, or (the HQ book)
    -- a franchise's local tuition (DM-2, Q-8).
    IF NOT (NEW.fee_tenant_id = NEW.tenant_id OR NEW.tenant_id = app.hq_tenant_id()) THEN
      RAISE EXCEPTION 'finance.fee_owner_invalid: a book uses its own fees, or HQ a franchise''s'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.student_person_id = v_actor THEN
      RAISE EXCEPTION 'finance.self_approval: nobody requests an award for themselves'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT v.status, v.currency INTO v_version
      FROM finance.fee_schedule_versions v
     WHERE v.tenant_id = NEW.fee_tenant_id AND v.id = NEW.fee_schedule_version_id;
    IF v_version.status IS DISTINCT FROM 'approved' THEN
      RAISE EXCEPTION 'finance.fee_version_not_approved: the fee version is not approved'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.currency IS NOT NULL AND NEW.currency <> v_version.currency THEN
      RAISE EXCEPTION 'finance.currency_mismatch: the award is not in the fee version''s currency'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.requested_by := v_actor;
    NEW.requested_at := pg_catalog.now();
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    NEW.decision_reason_code := NULL;
    RETURN NEW;
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.student_person_id, NEW.fee_tenant_id,
      NEW.fee_schedule_version_id, NEW.kind, NEW.applies_to_kind, NEW.amount_minor, NEW.currency,
      NEW.percent_bp, NEW.reason_code, NEW.requested_by, NEW.requested_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.student_person_id, OLD.fee_tenant_id,
      OLD.fee_schedule_version_id, OLD.kind, OLD.applies_to_kind, OLD.amount_minor, OLD.currency,
      OLD.percent_bp, OLD.reason_code, OLD.requested_by, OLD.requested_at) THEN
    RAISE EXCEPTION 'finance.document_immutable: an award keeps its terms'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (OLD.status = 'requested' AND NEW.status IN ('approved', 'rejected')) THEN
    RAISE EXCEPTION 'finance.award_transition: this status change is not allowed'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Approver differs from requester (CMS-FIN-01, D16) and from the student
  -- who benefits (staff may also be students).
  IF v_actor = OLD.requested_by OR v_actor = OLD.student_person_id THEN
    RAISE EXCEPTION 'finance.self_approval: the requester or the student cannot decide this award'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.status = 'approved') <> (NEW.decision_reason_code IS NULL) THEN
    RAISE EXCEPTION 'finance.award_transition: a rejection has a reason code, an approval none'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.decided_by := v_actor;
  NEW.decided_at := pg_catalog.now();
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_student_award_change() IS
  'BEFORE INSERT OR UPDATE OR DELETE trigger: requested -> approved/rejected by a second person (CMS-FIN-01, D16).';
REVOKE ALL ON FUNCTION finance.guard_student_award_change() FROM PUBLIC;

-- The invoice's total (no stored total, 03 §2.11): its lines' net amounts
-- plus their taxes.
CREATE FUNCTION finance.invoice_total_minor(p_tenant_id uuid, p_invoice_id uuid) RETURNS bigint
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT coalesce(sum(l.amount_minor), 0) FROM finance.invoice_lines l
           WHERE l.tenant_id = p_tenant_id AND l.invoice_id = p_invoice_id)
       + (SELECT coalesce(sum(t.tax_minor), 0) FROM finance.invoice_line_taxes t
           WHERE t.tenant_id = p_tenant_id AND t.invoice_id = p_invoice_id);
COMMENT ON FUNCTION finance.invoice_total_minor(uuid, uuid) IS
  'An invoice''s total: net lines plus taxes, in minor units (D5; no stored total, 03 §2.11).';
REVOKE ALL ON FUNCTION finance.invoice_total_minor(uuid, uuid) FROM PUBLIC;

-- True when a document number is the one just allocated from the book's
-- gap-free series for the year of the document date (D13): `<PREFIX>-<year>-
-- <value>` with the value the series handed out last. Numbers are allocated
-- at issue as the last statement before the status changes, so the last
-- value handed out is this document's.
CREATE FUNCTION finance.number_is_allocated(
  p_tenant_id uuid,
  p_series_code text,
  p_prefix text,
  p_number text,
  p_issued_on date
) RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN p_number IS NOT NULL
     AND pg_catalog.split_part(p_number, '-', 1) = p_prefix
     AND pg_catalog.split_part(p_number, '-', 2)
         = pg_catalog.to_char(p_issued_on, 'YYYY')
     AND EXISTS (SELECT 1 FROM finance.document_series d
                  WHERE d.tenant_id = p_tenant_id AND d.series_code = p_series_code
                    AND d.period_year = pg_catalog.date_part('year', p_issued_on)::integer
                    AND d.next_value - 1 = pg_catalog.split_part(p_number, '-', 3)::bigint);
COMMENT ON FUNCTION finance.number_is_allocated(uuid, text, text, text, date) IS
  'True when a document number is the value just allocated from its gap-free series for its year (D13).';
REVOKE ALL ON FUNCTION finance.number_is_allocated(uuid, text, text, text, date) FROM PUBLIC;

-- True when every line of a billing entry is on the student's receivable
-- (one side) or on deferred tuition revenue, fee revenue or tax payable
-- (the other side): an invoice debits the receivable, a credit note credits
-- it (D6 "per-student receivables").
CREATE FUNCTION finance.billing_entry_accounts_valid(
  p_tenant_id uuid,
  p_entry_id uuid,
  p_student uuid,
  p_receivable_sign integer
) RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN NOT EXISTS (
    SELECT 1 FROM finance.journal_lines l
      JOIN finance.ledger_accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
     WHERE l.tenant_id = p_tenant_id AND l.entry_id = p_entry_id
       AND NOT (
         (pg_catalog.sign(l.amount_minor) = p_receivable_sign
          AND a.code = 'ar.student:' || p_student::text
          AND a.holder_type = 'student' AND a.holder_id = p_student)
         OR (pg_catalog.sign(l.amount_minor) = -p_receivable_sign
             AND a.code IN ('deferred_tuition_revenue', 'fee_revenue', 'tax_payable'))));
COMMENT ON FUNCTION finance.billing_entry_accounts_valid(uuid, uuid, uuid, integer) IS
  'True when a billing entry posts only to the student receivable and the revenue and tax accounts (D6).';
REVOKE ALL ON FUNCTION finance.billing_entry_accounts_valid(uuid, uuid, uuid, integer) FROM PUBLIC;

-- Checks an invoice at issue: lines priced from the approved version in
-- force on the issue date (CMS-FIN-01), one tax row per taxed line with a
-- rate version of its code valid that day and one rounding rule, taxes
-- that follow that rule, installments that add up to the total, and a
-- ledger entry of this invoice whose receivable side is the total.
-- VOLATILE, not STABLE: it locks the invoice's awards, and each statement
-- after that lock must see what a concurrent issuer committed.
CREATE FUNCTION finance.check_invoice_issue(p_new finance.invoices) RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_version record;
  v_total bigint;
  v_debits bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM finance.invoice_lines l
                  WHERE l.tenant_id = p_new.tenant_id AND l.invoice_id = p_new.id) THEN
    RAISE EXCEPTION 'finance.invoice_empty: an invoice needs at least one line'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT v.status, v.effective_from, v.fee_schedule_id INTO v_version
    FROM finance.fee_schedule_versions v
   WHERE v.tenant_id = p_new.fee_tenant_id AND v.id = p_new.fee_schedule_version_id;
  IF v_version.status IS DISTINCT FROM 'approved' OR v_version.effective_from > p_new.issued_on THEN
    RAISE EXCEPTION 'finance.fee_version_not_in_force: the fee version is not approved and in force on the issue date'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM finance.fee_schedule_versions v
              WHERE v.tenant_id = p_new.fee_tenant_id
                AND v.fee_schedule_id = v_version.fee_schedule_id
                AND v.status = 'approved'
                AND v.effective_from > v_version.effective_from
                AND v.effective_from <= p_new.issued_on) THEN
    RAISE EXCEPTION 'finance.fee_version_not_in_force: a later approved version is in force on the issue date'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Every taxed line has exactly one tax row, of its own code, valid on the
  -- issue date, with the version's rate and rounding rule, on the line's net.
  IF EXISTS (SELECT 1 FROM finance.invoice_lines l
              WHERE l.tenant_id = p_new.tenant_id AND l.invoice_id = p_new.id
                AND l.tax_code_id IS NOT NULL
                AND (SELECT count(*) FROM finance.invoice_line_taxes t
                       JOIN finance.tax_rate_versions r ON r.id = t.tax_rate_version_id
                      WHERE t.tenant_id = l.tenant_id AND t.invoice_id = l.invoice_id
                        AND t.line_no = l.line_no AND r.tax_code_id = l.tax_code_id
                        AND r.valid_from <= p_new.issued_on
                        AND (r.valid_to IS NULL OR r.valid_to > p_new.issued_on)
                        AND t.rate_bp = r.rate_bp AND t.rounding_scope = r.rounding_scope
                        AND t.rounding_mode = r.rounding_mode
                        AND t.base_minor = l.amount_minor) <> 1)
     OR EXISTS (SELECT 1 FROM finance.invoice_line_taxes t
                  JOIN finance.invoice_lines l
                    ON l.tenant_id = t.tenant_id AND l.invoice_id = t.invoice_id
                   AND l.line_no = t.line_no
                 WHERE t.tenant_id = p_new.tenant_id AND t.invoice_id = p_new.id
                   AND l.tax_code_id IS NULL) THEN
    RAISE EXCEPTION 'finance.invoice_tax_invalid: every taxed line needs its tax at the rate in force'
      USING ERRCODE = 'check_violation';
  END IF;
  -- One rounding rule per invoice, recorded on it (FINF-03).
  IF EXISTS (SELECT 1 FROM finance.invoice_line_taxes t
              WHERE t.tenant_id = p_new.tenant_id AND t.invoice_id = p_new.id
                AND (t.rounding_scope IS DISTINCT FROM p_new.tax_rounding_scope
                     OR t.rounding_mode IS DISTINCT FROM p_new.tax_rounding_mode))
     OR (p_new.tax_rounding_scope IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM finance.invoice_line_taxes t
                          WHERE t.tenant_id = p_new.tenant_id AND t.invoice_id = p_new.id)) THEN
    RAISE EXCEPTION 'finance.invoice_rounding_mixed: an invoice''s taxes share one rounding rule, recorded on it'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The rounding rule itself: per line, each tax is its base times the rate,
  -- rounded; per invoice, the taxes of one rate version add up to the sum
  -- of their bases times the rate, rounded once.
  IF p_new.tax_rounding_scope = 'line' AND EXISTS (
       SELECT 1 FROM finance.invoice_line_taxes t
        WHERE t.tenant_id = p_new.tenant_id AND t.invoice_id = p_new.id
          AND t.tax_minor <> finance.divide_rounded(t.base_minor::numeric * t.rate_bp, 10000,
                                                    t.rounding_mode)) THEN
    RAISE EXCEPTION 'finance.invoice_tax_invalid: a line''s tax does not follow its rounding rule'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_new.tax_rounding_scope = 'invoice' AND EXISTS (
       SELECT 1 FROM finance.invoice_line_taxes t
        WHERE t.tenant_id = p_new.tenant_id AND t.invoice_id = p_new.id
        GROUP BY t.tax_rate_version_id, t.rate_bp, t.rounding_mode
       HAVING sum(t.tax_minor) <> finance.divide_rounded(sum(t.base_minor)::numeric * t.rate_bp,
                                                          10000, t.rounding_mode)) THEN
    RAISE EXCEPTION 'finance.invoice_tax_invalid: the invoice''s tax does not follow its rounding rule'
      USING ERRCODE = 'check_violation';
  END IF;
  v_total := finance.invoice_total_minor(p_new.tenant_id, p_new.id);
  -- Nothing to collect (a full waiver) is not an invoice: no posting exists
  -- for it, and a zero document would only add a number.
  IF v_total <= 0 THEN
    RAISE EXCEPTION 'finance.invoice_zero_total: an invoice must have something to collect'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Installments: present exactly when there is a plan, adding up to the total.
  IF (p_new.installment_plan_id IS NOT NULL) <> EXISTS (
        SELECT 1 FROM finance.invoice_installments i
         WHERE i.tenant_id = p_new.tenant_id AND i.invoice_id = p_new.id)
     OR (p_new.installment_plan_id IS NOT NULL AND v_total <> (
        SELECT sum(i.amount_minor) FROM finance.invoice_installments i
         WHERE i.tenant_id = p_new.tenant_id AND i.invoice_id = p_new.id)) THEN
    RAISE EXCEPTION 'finance.installments_invalid: the installments must add up to the total'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The ledger entry of this invoice, dated on the issue date, whose
  -- debits equal the total (Dr student receivable).
  SELECT sum(jl.amount_minor) FILTER (WHERE jl.amount_minor > 0) INTO v_debits
    FROM finance.journal_entries e
    JOIN finance.journal_lines jl ON jl.tenant_id = e.tenant_id AND jl.entry_id = e.id
   WHERE e.tenant_id = p_new.tenant_id AND e.id = p_new.journal_entry_id
     AND e.kind = 'invoice' AND e.source_module = 'finance'
     AND e.source_type = 'finance.invoice' AND e.source_id = p_new.id
     AND e.effective_on = p_new.issued_on;
  IF v_debits IS DISTINCT FROM v_total
     OR NOT finance.billing_entry_accounts_valid(p_new.tenant_id, p_new.journal_entry_id,
                                                 p_new.bill_to_person_id, 1) THEN
    RAISE EXCEPTION 'finance.invoice_posting_mismatch: the ledger entry does not match the invoice'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The number is the one just handed out by the gap-free series (D13).
  IF NOT finance.number_is_allocated(p_new.tenant_id, 'invoice', 'INV', p_new.invoice_number,
                                     p_new.issued_on) THEN
    RAISE EXCEPTION 'finance.number_invalid: the number is not the series'' next number'
      USING ERRCODE = 'check_violation';
  END IF;
  -- An award reduces one issued invoice only: approved relief is given once.
  -- The awards are locked first (in id order, so two issuers never deadlock):
  -- a second issuer of the same award waits here and then sees the first
  -- one's issued invoice (task 18 review round 2).
  PERFORM 1 FROM finance.student_awards a
   WHERE a.tenant_id = p_new.tenant_id
     AND a.id IN (SELECT l.student_award_id FROM finance.invoice_lines l
                   WHERE l.tenant_id = p_new.tenant_id AND l.invoice_id = p_new.id
                     AND l.student_award_id IS NOT NULL)
   ORDER BY a.id
     FOR UPDATE;
  IF EXISTS (SELECT 1 FROM finance.invoice_lines l
               JOIN finance.invoice_lines o
                 ON o.tenant_id = l.tenant_id AND o.student_award_id = l.student_award_id
                AND o.invoice_id <> l.invoice_id
               JOIN finance.invoices oi ON oi.tenant_id = o.tenant_id AND oi.id = o.invoice_id
              WHERE l.tenant_id = p_new.tenant_id AND l.invoice_id = p_new.id
                AND l.student_award_id IS NOT NULL AND oi.status = 'issued') THEN
    RAISE EXCEPTION 'finance.award_used: the award already reduced an issued invoice'
      USING ERRCODE = 'check_violation';
  END IF;
END
$fn$;
COMMENT ON FUNCTION finance.check_invoice_issue(finance.invoices) IS
  'Checks an invoice at issue: price version in force, taxes and rounding (FINF-03), installments, ledger posting.';
REVOKE ALL ON FUNCTION finance.check_invoice_issue(finance.invoices) FROM PUBLIC;

-- Invoices: a draft is created by the acting person from an approved fee
-- version it may read, owned by the book or (the HQ book) by a franchise
-- (DM-2: HQ collects the franchise's local tuition, Q-8);
-- it moves draft -> issued (checked above) or draft -> cancelled. An issued
-- or cancelled invoice never changes; corrections are credit notes (D6).
CREATE FUNCTION finance.guard_invoice_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor uuid;
  v_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.document_immutable: an invoice is never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := finance.document_actor();
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' OR NEW.invoice_number IS NOT NULL OR NEW.journal_entry_id IS NOT NULL
       OR NEW.issued_on IS NOT NULL OR NEW.tax_rounding_scope IS NOT NULL THEN
      RAISE EXCEPTION 'finance.invoice_transition: an invoice starts as an empty draft'
        USING ERRCODE = 'check_violation';
    END IF;
    -- A cross-tenant reference only from the HQ book to a franchise's
    -- local tuition (decision log 2026-12-21, the D1/D3 exception of M1-18).
    IF NOT (NEW.fee_tenant_id = NEW.tenant_id OR NEW.tenant_id = app.hq_tenant_id()) THEN
      RAISE EXCEPTION 'finance.fee_owner_invalid: a book uses its own fees, or HQ a franchise''s'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT v.status INTO v_status
      FROM finance.fee_schedule_versions v
     WHERE v.tenant_id = NEW.fee_tenant_id AND v.id = NEW.fee_schedule_version_id;
    IF v_status IS DISTINCT FROM 'approved' THEN
      RAISE EXCEPTION 'finance.fee_version_not_approved: the fee version is not approved'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_by := v_actor;
    NEW.created_at := pg_catalog.now();
    NEW.issued_at := NULL;
    NEW.issued_by := NULL;
    NEW.cancelled_by := NULL;
    NEW.cancelled_at := NULL;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'draft' THEN
    RAISE EXCEPTION 'finance.invoice_issued: an issued or cancelled invoice never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.series_code, NEW.bill_to_kind, NEW.bill_to_person_id,
      NEW.fee_tenant_id, NEW.fee_schedule_version_id, NEW.currency, NEW.installment_plan_id,
      NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.series_code, OLD.bill_to_kind, OLD.bill_to_person_id,
      OLD.fee_tenant_id, OLD.fee_schedule_version_id, OLD.currency, OLD.installment_plan_id,
      OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'finance.document_immutable: a draft keeps its terms; cancel it and draft again'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'issued' THEN
    NEW.issued_by := v_actor;
    NEW.issued_at := pg_catalog.now();
    NEW.cancelled_by := NULL;
    NEW.cancelled_at := NULL;
    PERFORM finance.check_invoice_issue(NEW);
  ELSIF NEW.status = 'cancelled' THEN
    IF (NEW.invoice_number, NEW.issued_on, NEW.journal_entry_id, NEW.tax_rounding_scope,
        NEW.tax_rounding_mode, NEW.due_on)
       IS DISTINCT FROM
       (OLD.invoice_number, OLD.issued_on, OLD.journal_entry_id, OLD.tax_rounding_scope,
        OLD.tax_rounding_mode, OLD.due_on) THEN
      RAISE EXCEPTION 'finance.document_immutable: cancelling changes only the status'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.cancelled_by := v_actor;
    NEW.cancelled_at := pg_catalog.now();
  ELSE
    RAISE EXCEPTION 'finance.invoice_transition: this status change is not allowed'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_invoice_change() IS
  'BEFORE INSERT OR UPDATE OR DELETE trigger: draft -> issued (checked) or cancelled; issued invoices never change (D6).';
REVOKE ALL ON FUNCTION finance.guard_invoice_change() FROM PUBLIC;

-- The rows of an invoice (bill-to copy, lines, taxes, installments) are
-- added only while it is a draft, with the invoice locked FOR SHARE (an
-- issue waits for them, an insert after an issue sees it issued), and are
-- never changed or deleted (their tables are append-only, below). A line is
-- the snapshot of a fee item of the invoice's version, less an award that
-- is approved, for this student and version, on the item's kind.
CREATE FUNCTION finance.guard_invoice_content() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_invoice record;
  v_item record;
  v_award record;
  v_gross numeric;
  v_discount bigint;
BEGIN
  SELECT i.status, i.bill_to_person_id INTO v_invoice
    FROM finance.invoices i
   WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.invoice_id
     FOR SHARE;
  IF v_invoice.status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'finance.invoice_issued: an issued or cancelled invoice never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_TABLE_NAME <> 'invoice_lines' THEN
    RETURN NEW;
  END IF;
  -- The price snapshot (CMS-FIN-01): the line copies its fee item exactly.
  SELECT f.kind, f.description, f.amount_minor, f.tax_code_id INTO v_item
    FROM finance.fee_items f
   WHERE f.tenant_id = NEW.fee_tenant_id AND f.id = NEW.fee_item_id
     AND f.fee_schedule_version_id = NEW.fee_schedule_version_id;
  IF NOT FOUND
     OR (NEW.fee_kind, NEW.description, NEW.unit_amount_minor, NEW.tax_code_id)
        IS DISTINCT FROM (v_item.kind, v_item.description, v_item.amount_minor, v_item.tax_code_id) THEN
    RAISE EXCEPTION 'finance.line_price_mismatch: a line copies its fee item''s kind, text, price and tax code'
      USING ERRCODE = 'check_violation';
  END IF;
  v_gross := NEW.quantity::numeric * NEW.unit_amount_minor::numeric;
  IF NEW.student_award_id IS NULL THEN
    v_discount := 0;
  ELSE
    SELECT a.status, a.student_person_id, a.fee_tenant_id, a.fee_schedule_version_id,
           a.applies_to_kind, a.amount_minor, a.percent_bp
      INTO v_award
      FROM finance.student_awards a
     WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.student_award_id;
    IF v_award.status IS DISTINCT FROM 'approved'
       OR v_award.student_person_id IS DISTINCT FROM v_invoice.bill_to_person_id
       OR (v_award.fee_tenant_id, v_award.fee_schedule_version_id)
          IS DISTINCT FROM (NEW.fee_tenant_id, NEW.fee_schedule_version_id)
       OR v_award.applies_to_kind IS DISTINCT FROM NEW.fee_kind THEN
      RAISE EXCEPTION 'finance.award_not_applicable: the award is not approved for this student, version and fee'
        USING ERRCODE = 'check_violation';
    END IF;
    -- An amount never exceeds the gross; a percentage rounds half up.
    IF v_award.amount_minor IS NOT NULL THEN
      v_discount := least(v_award.amount_minor::numeric, v_gross)::bigint;
    ELSE
      v_discount := finance.divide_rounded(v_gross * v_award.percent_bp, 10000, 'half_up');
    END IF;
  END IF;
  IF NEW.discount_minor <> v_discount THEN
    RAISE EXCEPTION 'finance.line_discount_mismatch: the discount is not the award''s'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_invoice_content() IS
  'BEFORE INSERT trigger on invoice rows: only while the invoice is a draft; lines copy their fee item and award (CMS-FIN-01).';
REVOKE ALL ON FUNCTION finance.guard_invoice_content() FROM PUBLIC;

-- Checks a credit note at issue, with its invoice locked FOR UPDATE so two
-- notes on one invoice are issued one at a time: each line credits at most
-- what is left of its invoice line, each tax at most what is left of the
-- line's tax of that rate version, and the ledger entry of this note
-- credits the receivable by the note's total.
CREATE FUNCTION finance.check_credit_note_issue(p_new finance.credit_notes) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_total bigint;
  v_credits bigint;
  v_invoice record;
BEGIN
  SELECT i.issued_on, i.bill_to_person_id INTO v_invoice
    FROM finance.invoices i
   WHERE i.tenant_id = p_new.tenant_id AND i.id = p_new.invoice_id AND i.status = 'issued'
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finance.invoice_not_issued: only an issued invoice is credited'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_new.issued_on < v_invoice.issued_on THEN
    RAISE EXCEPTION 'finance.credit_before_invoice: a credit note is never dated before its invoice'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM finance.credit_note_lines c
                  WHERE c.tenant_id = p_new.tenant_id AND c.credit_note_id = p_new.id) THEN
    RAISE EXCEPTION 'finance.credit_note_empty: a credit note needs at least one line'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
       SELECT 1 FROM finance.invoice_lines l
        WHERE l.tenant_id = p_new.tenant_id AND l.invoice_id = p_new.invoice_id
          AND (SELECT coalesce(sum(c.amount_minor), 0)
                 FROM finance.credit_note_lines c
                 JOIN finance.credit_notes n
                   ON n.tenant_id = c.tenant_id AND n.id = c.credit_note_id
                WHERE c.tenant_id = l.tenant_id AND c.invoice_id = l.invoice_id
                  AND c.invoice_line_no = l.line_no
                  AND (n.status = 'issued' OR n.id = p_new.id)) > l.amount_minor) THEN
    RAISE EXCEPTION 'finance.credit_exceeds_invoice: a line would be credited beyond its amount'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
       SELECT 1 FROM finance.invoice_line_taxes t
        WHERE t.tenant_id = p_new.tenant_id AND t.invoice_id = p_new.invoice_id
          AND (SELECT coalesce(sum(ct.tax_minor), 0)
                 FROM finance.credit_note_line_taxes ct
                 JOIN finance.credit_note_lines c
                   ON c.tenant_id = ct.tenant_id AND c.credit_note_id = ct.credit_note_id
                  AND c.line_no = ct.line_no
                 JOIN finance.credit_notes n
                   ON n.tenant_id = c.tenant_id AND n.id = c.credit_note_id
                WHERE c.tenant_id = t.tenant_id AND c.invoice_id = t.invoice_id
                  AND c.invoice_line_no = t.line_no
                  AND ct.tax_rate_version_id = t.tax_rate_version_id
                  AND (n.status = 'issued' OR n.id = p_new.id)) > t.tax_minor)
     OR EXISTS (
       SELECT 1 FROM finance.credit_note_line_taxes ct
         JOIN finance.credit_note_lines c
           ON c.tenant_id = ct.tenant_id AND c.credit_note_id = ct.credit_note_id
          AND c.line_no = ct.line_no
        WHERE ct.tenant_id = p_new.tenant_id AND ct.credit_note_id = p_new.id
          AND (ct.base_minor <> c.amount_minor
               OR NOT EXISTS (SELECT 1 FROM finance.invoice_line_taxes t
                               WHERE t.tenant_id = c.tenant_id AND t.invoice_id = c.invoice_id
                                 AND t.line_no = c.invoice_line_no
                                 AND t.tax_rate_version_id = ct.tax_rate_version_id))) THEN
    RAISE EXCEPTION 'finance.credit_exceeds_invoice: a tax would be credited beyond the invoice''s'
      USING ERRCODE = 'check_violation';
  END IF;
  -- A line credited in full gives back its whole tax, never less (FINF-03).
  IF EXISTS (
       SELECT 1 FROM finance.invoice_line_taxes t
         JOIN finance.invoice_lines l
           ON l.tenant_id = t.tenant_id AND l.invoice_id = t.invoice_id AND l.line_no = t.line_no
        WHERE t.tenant_id = p_new.tenant_id AND t.invoice_id = p_new.invoice_id
          AND EXISTS (SELECT 1 FROM finance.credit_note_lines c
                       WHERE c.tenant_id = p_new.tenant_id AND c.credit_note_id = p_new.id
                         AND c.invoice_line_no = l.line_no)
          AND (SELECT coalesce(sum(c.amount_minor), 0)
                 FROM finance.credit_note_lines c
                 JOIN finance.credit_notes n
                   ON n.tenant_id = c.tenant_id AND n.id = c.credit_note_id
                WHERE c.tenant_id = l.tenant_id AND c.invoice_id = l.invoice_id
                  AND c.invoice_line_no = l.line_no
                  AND (n.status = 'issued' OR n.id = p_new.id)) = l.amount_minor
          AND (SELECT coalesce(sum(ct.tax_minor), 0)
                 FROM finance.credit_note_line_taxes ct
                 JOIN finance.credit_note_lines c
                   ON c.tenant_id = ct.tenant_id AND c.credit_note_id = ct.credit_note_id
                  AND c.line_no = ct.line_no
                 JOIN finance.credit_notes n
                   ON n.tenant_id = c.tenant_id AND n.id = c.credit_note_id
                WHERE c.tenant_id = t.tenant_id AND c.invoice_id = t.invoice_id
                  AND c.invoice_line_no = t.line_no
                  AND ct.tax_rate_version_id = t.tax_rate_version_id
                  AND (n.status = 'issued' OR n.id = p_new.id)) <> t.tax_minor) THEN
    RAISE EXCEPTION 'finance.credit_tax_invalid: a line credited in full gives back its whole tax'
      USING ERRCODE = 'check_violation';
  END IF;
  v_total := (SELECT coalesce(sum(c.amount_minor), 0) FROM finance.credit_note_lines c
               WHERE c.tenant_id = p_new.tenant_id AND c.credit_note_id = p_new.id)
           + (SELECT coalesce(sum(ct.tax_minor), 0) FROM finance.credit_note_line_taxes ct
               WHERE ct.tenant_id = p_new.tenant_id AND ct.credit_note_id = p_new.id);
  SELECT -sum(jl.amount_minor) FILTER (WHERE jl.amount_minor < 0) INTO v_credits
    FROM finance.journal_entries e
    JOIN finance.journal_lines jl ON jl.tenant_id = e.tenant_id AND jl.entry_id = e.id
   WHERE e.tenant_id = p_new.tenant_id AND e.id = p_new.journal_entry_id
     AND e.kind = 'credit_note' AND e.source_module = 'finance'
     AND e.source_type = 'finance.credit_note' AND e.source_id = p_new.id
     AND e.effective_on = p_new.issued_on;
  IF v_credits IS DISTINCT FROM v_total
     OR NOT finance.billing_entry_accounts_valid(p_new.tenant_id, p_new.journal_entry_id,
                                                 v_invoice.bill_to_person_id, -1) THEN
    RAISE EXCEPTION 'finance.credit_note_posting_mismatch: the ledger entry does not match the credit note'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT finance.number_is_allocated(p_new.tenant_id, 'credit_note', 'CN',
                                     p_new.credit_note_number, p_new.issued_on) THEN
    RAISE EXCEPTION 'finance.number_invalid: the number is not the series'' next number'
      USING ERRCODE = 'check_violation';
  END IF;
END
$fn$;
COMMENT ON FUNCTION finance.check_credit_note_issue(finance.credit_notes) IS
  'Checks a credit note at issue: within what is left of the invoice, and posted to the ledger (D6, FINF-05).';
REVOKE ALL ON FUNCTION finance.check_credit_note_issue(finance.credit_notes) FROM PUBLIC;

-- Credit notes: requested by the acting person on an issued invoice;
-- requested -> issued (by a second person, checked above) or rejected.
CREATE FUNCTION finance.guard_credit_note_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.document_immutable: a credit note is never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := finance.document_actor();
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'requested' OR NEW.credit_note_number IS NOT NULL
       OR NEW.journal_entry_id IS NOT NULL OR NEW.issued_on IS NOT NULL THEN
      RAISE EXCEPTION 'finance.credit_note_transition: a credit note starts as requested'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM finance.invoices i
                    WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.invoice_id
                      AND i.status = 'issued') THEN
      RAISE EXCEPTION 'finance.invoice_not_issued: only an issued invoice is credited'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM finance.invoices i
                WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.invoice_id
                  AND i.bill_to_person_id = v_actor) THEN
      RAISE EXCEPTION 'finance.self_approval: nobody requests a credit on their own invoice'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.requested_by := v_actor;
    NEW.requested_at := pg_catalog.now();
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'requested' THEN
    RAISE EXCEPTION 'finance.credit_note_issued: an issued or rejected credit note never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.invoice_id, NEW.series_code, NEW.reason_code, NEW.requested_by,
      NEW.requested_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.invoice_id, OLD.series_code, OLD.reason_code, OLD.requested_by,
      OLD.requested_at) THEN
    RAISE EXCEPTION 'finance.document_immutable: a credit note keeps its terms'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status NOT IN ('issued', 'rejected') THEN
    RAISE EXCEPTION 'finance.credit_note_transition: this status change is not allowed'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Approver differs from requester (FINF-05, D16) and from the student
  -- the invoice bills.
  IF v_actor = OLD.requested_by OR EXISTS (
       SELECT 1 FROM finance.invoices i
        WHERE i.tenant_id = OLD.tenant_id AND i.id = OLD.invoice_id
          AND i.bill_to_person_id = v_actor) THEN
    RAISE EXCEPTION 'finance.self_approval: the requester or the student cannot decide this credit note'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.decided_by := v_actor;
  NEW.decided_at := pg_catalog.now();
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := pg_catalog.now();
  IF NEW.status = 'issued' THEN
    PERFORM finance.check_credit_note_issue(NEW);
  ELSIF (NEW.credit_note_number, NEW.issued_on, NEW.journal_entry_id) IS DISTINCT FROM
        (NULL::text, NULL::date, NULL::uuid) THEN
    RAISE EXCEPTION 'finance.document_immutable: rejecting changes only the status'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_credit_note_change() IS
  'BEFORE INSERT OR UPDATE OR DELETE trigger: requested -> issued (checked) or rejected by a second person (FINF-05, D16).';
REVOKE ALL ON FUNCTION finance.guard_credit_note_change() FROM PUBLIC;

-- Credit note lines and their taxes are added only while the note is
-- requested, with the note locked FOR SHARE.
CREATE FUNCTION finance.guard_credit_note_content() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_status text;
  v_requester uuid;
BEGIN
  SELECT n.status, n.requested_by INTO v_status, v_requester
    FROM finance.credit_notes n
   WHERE n.tenant_id = NEW.tenant_id AND n.id = NEW.credit_note_id
     FOR SHARE;
  IF v_status IS DISTINCT FROM 'requested' THEN
    RAISE EXCEPTION 'finance.credit_note_issued: an issued or rejected credit note never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The amounts are the requester's alone (the approver adds only the tax
  -- rows at issue), so nobody changes a request someone else decides (D16).
  IF TG_TABLE_NAME = 'credit_note_lines' AND v_requester IS DISTINCT FROM finance.document_actor() THEN
    RAISE EXCEPTION 'finance.document_immutable: only the requester adds credit note lines'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_credit_note_content() IS
  'BEFORE INSERT trigger on credit note rows: only while the note is requested.';
REVOKE ALL ON FUNCTION finance.guard_credit_note_content() FROM PUBLIC;

-- Status history of every finance document change (D8; Milestone 1 rule
-- "status machines live in the database"): one row per insert and status
-- change, with the acting person. A definer owned by fn_finance_ledger, the
-- only writer of finance.status_history, so app roles hold no write grant
-- on the timeline. TG_ARGV[0] is the entity type.
CREATE FUNCTION finance.record_document_status() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NULL;
  END IF;
  INSERT INTO finance.status_history (tenant_id, entity_type, entity_id, from_status, to_status,
                                      effective_at, reason_code, actor_type, actor_id)
  VALUES (NEW.tenant_id, TG_ARGV[0], NEW.id,
          CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status, pg_catalog.now(),
          pg_catalog.to_jsonb(NEW) ->> 'decision_reason_code', 'person', app.person_id());
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION finance.record_document_status() IS
  'AFTER INSERT OR UPDATE trigger: one finance.status_history row per document status change (D8).';
REVOKE ALL ON FUNCTION finance.record_document_status() FROM PUBLIC;

CREATE TRIGGER guard_insert BEFORE INSERT ON finance.fee_schedules
  FOR EACH ROW EXECUTE FUNCTION finance.guard_fee_schedule_insert();
CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON finance.fee_schedule_versions
  FOR EACH ROW EXECUTE FUNCTION finance.guard_fee_version_change();
CREATE TRIGGER guard_content BEFORE INSERT ON finance.fee_items
  FOR EACH ROW EXECUTE FUNCTION finance.guard_fee_version_content();
CREATE TRIGGER guard_content BEFORE INSERT ON finance.installment_plans
  FOR EACH ROW EXECUTE FUNCTION finance.guard_fee_version_content();
CREATE TRIGGER guard_content BEFORE INSERT ON finance.installment_plan_lines
  FOR EACH ROW EXECUTE FUNCTION finance.guard_fee_version_content();
CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON finance.student_awards
  FOR EACH ROW EXECUTE FUNCTION finance.guard_student_award_change();
CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON finance.invoices
  FOR EACH ROW EXECUTE FUNCTION finance.guard_invoice_change();
CREATE TRIGGER guard_content BEFORE INSERT ON finance.invoice_bill_to
  FOR EACH ROW EXECUTE FUNCTION finance.guard_invoice_content();
CREATE TRIGGER guard_content BEFORE INSERT ON finance.invoice_lines
  FOR EACH ROW EXECUTE FUNCTION finance.guard_invoice_content();
CREATE TRIGGER guard_content BEFORE INSERT ON finance.invoice_line_taxes
  FOR EACH ROW EXECUTE FUNCTION finance.guard_invoice_content();
CREATE TRIGGER guard_content BEFORE INSERT ON finance.invoice_installments
  FOR EACH ROW EXECUTE FUNCTION finance.guard_invoice_content();
CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON finance.credit_notes
  FOR EACH ROW EXECUTE FUNCTION finance.guard_credit_note_change();
CREATE TRIGGER guard_content BEFORE INSERT ON finance.credit_note_lines
  FOR EACH ROW EXECUTE FUNCTION finance.guard_credit_note_content();
CREATE TRIGGER guard_content BEFORE INSERT ON finance.credit_note_line_taxes
  FOR EACH ROW EXECUTE FUNCTION finance.guard_credit_note_content();

CREATE TRIGGER record_status AFTER INSERT OR UPDATE ON finance.fee_schedule_versions
  FOR EACH ROW EXECUTE FUNCTION finance.record_document_status('finance.fee_schedule_version');
CREATE TRIGGER record_status AFTER INSERT OR UPDATE ON finance.student_awards
  FOR EACH ROW EXECUTE FUNCTION finance.record_document_status('finance.student_award');
CREATE TRIGGER record_status AFTER INSERT OR UPDATE ON finance.invoices
  FOR EACH ROW EXECUTE FUNCTION finance.record_document_status('finance.invoice');
CREATE TRIGGER record_status AFTER INSERT OR UPDATE ON finance.credit_notes
  FOR EACH ROW EXECUTE FUNCTION finance.record_document_status('finance.credit_note');

-- Facts that never change once written (D8): no update or delete for any
-- role; the status tables above have their own guards.
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.fee_schedules
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.fee_items
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.installment_plans
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.installment_plan_lines
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.book_keys
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.invoice_bill_to
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.invoice_lines
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.invoice_line_taxes
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.invoice_installments
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.credit_note_lines
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.credit_note_line_taxes
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
-- No TRUNCATE of any of them: it would erase money history.
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.fee_schedules
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.fee_schedule_versions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.fee_items
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.installment_plans
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.installment_plan_lines
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.student_awards
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.book_keys
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.invoices
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.invoice_bill_to
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.invoice_lines
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.invoice_line_taxes
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.invoice_installments
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.credit_notes
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.credit_note_lines
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.credit_note_line_taxes
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- Row-level security (D3): app_api in its tenant scope only
-- ---------------------------------------------------------------------------

ALTER TABLE finance.fee_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.fee_schedules FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.fee_schedule_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.fee_schedule_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.fee_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.fee_items FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.installment_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.installment_plans FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.installment_plan_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.installment_plan_lines FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.student_awards ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.student_awards FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.book_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.book_keys FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.invoices FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.invoice_bill_to ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.invoice_bill_to FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.invoice_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.invoice_lines FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.invoice_line_taxes ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.invoice_line_taxes FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.invoice_installments ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.invoice_installments FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.credit_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.credit_notes FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.credit_note_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.credit_note_lines FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.credit_note_line_taxes ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.credit_note_line_taxes FORCE ROW LEVEL SECURITY;

CREATE POLICY fee_schedules_select ON finance.fee_schedules FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY fee_schedules_insert ON finance.fee_schedules FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

CREATE POLICY fee_schedule_versions_select ON finance.fee_schedule_versions FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY fee_schedule_versions_insert ON finance.fee_schedule_versions FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY fee_schedule_versions_update ON finance.fee_schedule_versions FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

CREATE POLICY fee_items_select ON finance.fee_items FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY fee_items_insert ON finance.fee_items FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

CREATE POLICY installment_plans_select ON finance.installment_plans FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY installment_plans_insert ON finance.installment_plans FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

CREATE POLICY installment_plan_lines_select ON finance.installment_plan_lines FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY installment_plan_lines_insert ON finance.installment_plan_lines FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

CREATE POLICY student_awards_select ON finance.student_awards FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY student_awards_insert ON finance.student_awards FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY student_awards_update ON finance.student_awards FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

CREATE POLICY book_keys_select ON finance.book_keys FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY book_keys_insert ON finance.book_keys FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

CREATE POLICY invoices_select ON finance.invoices FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY invoices_insert ON finance.invoices FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY invoices_update ON finance.invoices FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

CREATE POLICY invoice_bill_to_insert ON finance.invoice_bill_to FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

CREATE POLICY invoice_lines_select ON finance.invoice_lines FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY invoice_lines_insert ON finance.invoice_lines FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

CREATE POLICY invoice_line_taxes_select ON finance.invoice_line_taxes FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY invoice_line_taxes_insert ON finance.invoice_line_taxes FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

CREATE POLICY invoice_installments_select ON finance.invoice_installments FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY invoice_installments_insert ON finance.invoice_installments FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

CREATE POLICY credit_notes_select ON finance.credit_notes FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY credit_notes_insert ON finance.credit_notes FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY credit_notes_update ON finance.credit_notes FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

CREATE POLICY credit_note_lines_select ON finance.credit_note_lines FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY credit_note_lines_insert ON finance.credit_note_lines FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

CREATE POLICY credit_note_line_taxes_select ON finance.credit_note_line_taxes FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY credit_note_line_taxes_insert ON finance.credit_note_line_taxes FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

-- Inserts name only what the caller chooses: ids, actors, times and the
-- owner-derived scope come from defaults and the guard triggers.
GRANT SELECT ON finance.fee_schedules, finance.fee_schedule_versions, finance.fee_items,
  finance.installment_plans, finance.installment_plan_lines, finance.student_awards,
  finance.book_keys, finance.invoices, finance.invoice_lines,
  finance.invoice_line_taxes, finance.invoice_installments, finance.credit_notes,
  finance.credit_note_lines, finance.credit_note_line_taxes
  TO app_api;
GRANT INSERT (tenant_id, code, name, program_id) ON finance.fee_schedules TO app_api;
GRANT INSERT (tenant_id, fee_schedule_id, version_no, effective_from, currency)
  ON finance.fee_schedule_versions TO app_api;
GRANT UPDATE (status, decision_reason_code) ON finance.fee_schedule_versions TO app_api;
GRANT INSERT (tenant_id, fee_schedule_version_id, code, description, kind, amount_minor,
              tax_code_id, intake_id)
  ON finance.fee_items TO app_api;
GRANT INSERT (tenant_id, fee_schedule_version_id, code, name) ON finance.installment_plans TO app_api;
GRANT INSERT (tenant_id, plan_id, line_no, due_offset_days, due_on, share_bp)
  ON finance.installment_plan_lines TO app_api;
GRANT INSERT (tenant_id, student_person_id, fee_tenant_id, fee_schedule_version_id, kind,
              applies_to_kind, amount_minor, currency, percent_bp, reason_code)
  ON finance.student_awards TO app_api;
GRANT UPDATE (status, decision_reason_code) ON finance.student_awards TO app_api;
GRANT INSERT (tenant_id, dek_id) ON finance.book_keys TO app_api;
GRANT INSERT (tenant_id, bill_to_person_id, fee_tenant_id, fee_schedule_version_id, currency,
              installment_plan_id, due_on)
  ON finance.invoices TO app_api;
GRANT UPDATE (status, invoice_number, due_on, tax_rounding_scope, tax_rounding_mode, issued_on,
              journal_entry_id)
  ON finance.invoices TO app_api;
-- Bill-to copies are written, never read back by the API (no SELECT): only
-- a later audited export path decrypts them (D15 spirit, task 18 review).
GRANT INSERT (tenant_id, invoice_id, dek_id, legal_name_enc, address_enc, tax_id_enc)
  ON finance.invoice_bill_to TO app_api;
GRANT INSERT (tenant_id, invoice_id, line_no, fee_tenant_id, fee_schedule_version_id, fee_item_id,
              fee_kind, description, quantity, unit_amount_minor, discount_minor,
              student_award_id, amount_minor, tax_code_id)
  ON finance.invoice_lines TO app_api;
GRANT INSERT (tenant_id, invoice_id, line_no, tax_rate_version_id, rate_bp, rounding_scope,
              rounding_mode, base_minor, tax_minor)
  ON finance.invoice_line_taxes TO app_api;
GRANT INSERT (tenant_id, invoice_id, installment_no, due_on, amount_minor)
  ON finance.invoice_installments TO app_api;
GRANT INSERT (tenant_id, invoice_id, reason_code) ON finance.credit_notes TO app_api;
GRANT UPDATE (status, credit_note_number, issued_on, journal_entry_id)
  ON finance.credit_notes TO app_api;
GRANT INSERT (tenant_id, credit_note_id, invoice_id, line_no, invoice_line_no, amount_minor)
  ON finance.credit_note_lines TO app_api;
GRANT INSERT (tenant_id, credit_note_id, line_no, tax_rate_version_id, base_minor, tax_minor)
  ON finance.credit_note_line_taxes TO app_api;
GRANT EXECUTE ON FUNCTION finance.divide_rounded(numeric, numeric, text),
  finance.document_actor(), finance.invoice_total_minor(uuid, uuid),
  finance.number_is_allocated(uuid, text, text, text, date),
  finance.billing_entry_accounts_valid(uuid, uuid, uuid, integer),
  finance.check_invoice_issue(finance.invoices), finance.check_credit_note_issue(finance.credit_notes)
  TO app_api;

-- The status-history trigger belongs to the ledger owner, the only writer
-- of finance.status_history (its insert policy keeps it in the caller's
-- tenant scope). ALTER ... OWNER TO needs CREATE on the schema for the new
-- owner; granted only for the hand-over.
GRANT CREATE ON SCHEMA finance TO fn_finance_ledger;
ALTER FUNCTION finance.record_document_status() OWNER TO fn_finance_ledger;
REVOKE CREATE ON SCHEMA finance FROM fn_finance_ledger;
