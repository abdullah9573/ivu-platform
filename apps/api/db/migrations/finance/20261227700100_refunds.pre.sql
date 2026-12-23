-- Refunds with dual approval and the franchise refund rules (Milestone 1
-- task 54; SRS CMS-FIN-03, FINF-04, REG-06; milestone Decisions 36, 43, 45,
-- Q-8, Q-36; database design D5, D6 "Documents", D8, D16; data model 2.11).
--
-- finance.refund_rule_versions  kind T, on the HQ tenant and keyed by the
--                               franchise they protect (owner decision on
--                               PR #61, point (c)): the versioned refund
--                               rules of one franchise (REG-06). Proposed by
--                               one HQ finance approver and approved by a
--                               second, never the proposer (Decisions 45);
--                               an approved version never changes and is
--                               never backdated.
-- finance.refunds               kind T, on the book: money going back to the
--                               payer of one succeeded payment, through the
--                               provider of the original payment only.
--                               Requested by a finance officer, approved by
--                               a second person after a fresh step-up
--                               (CMS-FIN-03), then sent to the provider and
--                               posted once the provider reports success.
-- finance.reconciliation_refund_matches
--                               kind T, append-only: a provider statement's
--                               refund line matched to its refund exactly
--                               (task 32 left refund lines in the queue).
--
-- The rules (Decisions 36, the pilot default, confirmed with local legal
-- before taking payments): the application fee and every other non-tuition
-- line are refunded only when IVU or the franchise cancels the program or
-- the franchise closes (then everything paid is refundable); on withdrawal
-- before the term starts, pre_term_refund_bp of the tuition (10,000 = all);
-- after it starts, tuition × (term days − elapsed days) ÷ term days, in
-- integer minor units rounded toward zero, while elapsed days ≤
-- pro_rata_until_bp of the term days (2,500 = 25%); nothing after that. The
-- withdrawal day counts as elapsed (a withdrawal on the first day of term
-- has 1 elapsed day). The rules in force are those of the invoice's issue
-- date, so a later rule never changes what an issued invoice promised;
-- without an approved version the pilot default applies.
--
-- What may be refunded on an invoice: what was paid on it, less what was
-- already refunded, less what the student still owes under the rules (the
-- invoice's total, less the entitlement); and never more than the payment's
-- captured amount less its other refunds that have not failed or been
-- rejected. A credit note never raises it: a refund is refused on an
-- invoice with an issued credit note (a price correction and a cancellation
-- of the unpaid rest cannot be told apart), and one issued after a refund
-- does not change what the student keeps owing (task 54 domain review).
--
-- The refund's posting (one balanced entry, kind `refund`, through the
-- ledger posting function): Cr provider_clearing.<provider> (the money
-- leaves through the original payment's provider) / Dr deferred tuition
-- revenue, fee revenue and tax payable in the proportions of the refunded
-- lines, the reverse of what the invoice credited at issue (D6). The
-- student's receivable and the payment are never edited.
--
-- Squawk: basis points, version numbers and row versions are small bounded
-- integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow AUDIT_SCHEMA, GRANT -- reason: nothing here names the audit schema, but the gate reads the trigger clauses of a file whose functions SET search_path as unqualified DML; exact grants of the RLS manifest entries: app_api reads the refund tables in its tenant scope and writes the declared columns (D3)

-- ---------------------------------------------------------------------------
-- Refund rules of a franchise
-- ---------------------------------------------------------------------------

CREATE TABLE finance.refund_rule_versions (
  -- Always the HQ tenant: HQ owns and changes the rules (FMS-09, OPS-06).
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- Loose reference to the franchise (or HQ, for HQ-direct students) whose
  -- refund rules these are (D9).
  rules_tenant_id uuid NOT NULL,
  version_no integer NOT NULL CONSTRAINT refund_rule_versions_no_range
    CHECK (version_no BETWEEN 1 AND 100000),
  -- A civil date after the approval day: the version applies to invoices
  -- issued on or after it.
  effective_from date NOT NULL CONSTRAINT refund_rule_versions_from_range
    CHECK (effective_from >= DATE '2000-01-01' AND effective_from < DATE '2200-01-01'),
  -- Share of the tuition refunded on a withdrawal before the term starts.
  pre_term_refund_bp integer NOT NULL CONSTRAINT refund_rule_versions_pre_term_range
    CHECK (pre_term_refund_bp BETWEEN 0 AND 10000),
  -- The pro-rata refund applies while elapsed days ≤ this share of the term.
  pro_rata_until_bp integer NOT NULL CONSTRAINT refund_rule_versions_until_range
    CHECK (pro_rata_until_bp BETWEEN 0 AND 10000),
  status text NOT NULL DEFAULT 'proposed' CONSTRAINT refund_rule_versions_status_known
    CHECK (status IN ('proposed', 'approved', 'rejected')),
  proposed_by uuid NOT NULL,
  proposed_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid,
  decided_at timestamptz,
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT refund_rule_versions_row_version_positive CHECK (row_version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT refund_rule_versions_no_unique UNIQUE (tenant_id, rules_tenant_id, version_no),
  -- Two people (Decisions 45, D16): the decider is never the proposer; a
  -- NULL decider fails.
  CONSTRAINT refund_rule_versions_two_people CHECK (
    status = 'proposed'
    OR (decided_by IS NOT NULL AND decided_at IS NOT NULL AND decided_by <> proposed_by))
);
COMMENT ON TABLE finance.refund_rule_versions IS
  'Versioned refund rules of a franchise on the HQ tenant; proposed by one HQ finance approver, approved by a second (REG-06, Decisions 45).';
COMMENT ON COLUMN finance.refund_rule_versions.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.refund_rule_versions.id IS 'class=internal';
COMMENT ON COLUMN finance.refund_rule_versions.rules_tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.refund_rule_versions.version_no IS 'class=internal';
COMMENT ON COLUMN finance.refund_rule_versions.effective_from IS 'class=internal';
COMMENT ON COLUMN finance.refund_rule_versions.pre_term_refund_bp IS 'class=internal';
COMMENT ON COLUMN finance.refund_rule_versions.pro_rata_until_bp IS 'class=internal';
COMMENT ON COLUMN finance.refund_rule_versions.status IS 'class=internal';
COMMENT ON COLUMN finance.refund_rule_versions.proposed_by IS 'class=internal';
COMMENT ON COLUMN finance.refund_rule_versions.proposed_at IS 'class=internal';
COMMENT ON COLUMN finance.refund_rule_versions.decided_by IS 'class=internal';
COMMENT ON COLUMN finance.refund_rule_versions.decided_at IS 'class=internal';
COMMENT ON COLUMN finance.refund_rule_versions.row_version IS 'class=internal';
COMMENT ON COLUMN finance.refund_rule_versions.updated_at IS 'class=internal';

-- One open proposal per franchise at a time.
CREATE UNIQUE INDEX refund_rule_versions_one_proposed
  ON finance.refund_rule_versions (tenant_id, rules_tenant_id) WHERE status = 'proposed';
CREATE INDEX refund_rule_versions_in_force_idx
  ON finance.refund_rule_versions (tenant_id, rules_tenant_id, effective_from)
  WHERE status = 'approved';

-- ---------------------------------------------------------------------------
-- Refunds
-- ---------------------------------------------------------------------------

CREATE TABLE finance.refunds (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  payment_id uuid NOT NULL,
  -- Set by the guard: the invoice the payment was allocated to, the
  -- payment's provider account (the original payment method), its payer and
  -- its currency, never from the request.
  invoice_id uuid NOT NULL,
  provider_account_id uuid NOT NULL,
  payer_person_id uuid NOT NULL,
  amount_minor bigint NOT NULL CONSTRAINT refunds_amount_range
    CHECK (amount_minor > 0 AND amount_minor < 1000000000000000),
  currency text NOT NULL CONSTRAINT refunds_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
  -- A fixed code, never free text (it reaches the audit log, SEC-07).
  reason_code text NOT NULL CONSTRAINT refunds_reason_known
    CHECK (reason_code IN ('withdrawal', 'program_cancelled', 'franchise_closed')),
  -- The withdrawal's day and the term it falls in (the session of the
  -- invoice's tuition intake, read from sis by the server, D9); only for a
  -- withdrawal.
  withdrawn_on date CONSTRAINT refunds_withdrawn_range
    CHECK (withdrawn_on >= DATE '2000-01-01' AND withdrawn_on < DATE '2200-01-01'),
  term_starts_on date,
  term_ends_on date,
  -- The rules applied, set by the guard: whose, which approved version
  -- (NULL: the pilot default of Decisions 36) and its numbers.
  rules_tenant_id uuid NOT NULL,
  rule_version_id uuid,
  pre_term_refund_bp integer NOT NULL CONSTRAINT refunds_pre_term_range
    CHECK (pre_term_refund_bp BETWEEN 0 AND 10000),
  pro_rata_until_bp integer NOT NULL CONSTRAINT refunds_until_range
    CHECK (pro_rata_until_bp BETWEEN 0 AND 10000),
  -- What the rules entitle the student to on the invoice, and what was
  -- still refundable when the request was made (both set by the guard).
  entitlement_minor bigint NOT NULL CONSTRAINT refunds_entitlement_range
    CHECK (entitlement_minor >= 0),
  allowance_minor bigint NOT NULL CONSTRAINT refunds_allowance_range
    CHECK (allowance_minor >= 0),
  status text NOT NULL DEFAULT 'requested' CONSTRAINT refunds_status_known
    CHECK (status IN ('requested', 'approved', 'rejected', 'sent', 'succeeded', 'failed')),
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid,
  decided_at timestamptz,
  -- The provider's id of the refund, once it has one; set once.
  provider_refund_ref text CONSTRAINT refunds_ref_format
    CHECK (provider_refund_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  completed_at timestamptz,
  -- The provider's completion day in the book's zone (D7): reconciliation
  -- matches the statement's refund line on it.
  refund_date date CONSTRAINT refunds_date_range
    CHECK (refund_date >= DATE '2000-01-01' AND refund_date < DATE '2200-01-01'),
  -- Cr provider clearing / Dr the refunded revenue and tax, on success.
  journal_entry_id uuid,
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT refunds_row_version_positive CHECK (row_version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, payment_id, currency)
    REFERENCES finance.payments (tenant_id, id, currency),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES finance.invoices (tenant_id, id),
  FOREIGN KEY (tenant_id, provider_account_id, currency)
    REFERENCES finance.provider_accounts (tenant_id, id, currency),
  FOREIGN KEY (tenant_id, journal_entry_id) REFERENCES finance.journal_entries (tenant_id, id),
  CONSTRAINT refunds_one_entry UNIQUE (tenant_id, journal_entry_id),
  CONSTRAINT refunds_ref_unique UNIQUE (tenant_id, provider_account_id, provider_refund_ref),
  -- Two people (CMS-FIN-03, D16; 02 "the same pattern on every approval
  -- row"): every decided refund names a decider who is not the requester;
  -- a NULL decider fails.
  CONSTRAINT refunds_two_people CHECK (
    status = 'requested'
    OR (decided_by IS NOT NULL AND decided_at IS NOT NULL AND decided_by <> requested_by)),
  CONSTRAINT refunds_withdrawal_fields CHECK (
    (reason_code = 'withdrawal')
      = (withdrawn_on IS NOT NULL AND term_starts_on IS NOT NULL AND term_ends_on IS NOT NULL)
    AND (term_ends_on IS NULL OR term_ends_on >= term_starts_on)),
  CONSTRAINT refunds_sent_fields CHECK (
    status NOT IN ('sent', 'succeeded') OR provider_refund_ref IS NOT NULL),
  -- Posted only on success.
  CONSTRAINT refunds_succeeded_fields CHECK (
    (status = 'succeeded') = (journal_entry_id IS NOT NULL)
    AND (status = 'succeeded') = (refund_date IS NOT NULL)
    AND (status IN ('succeeded', 'failed')) = (completed_at IS NOT NULL)),
  CONSTRAINT refunds_within_allowance CHECK (amount_minor <= allowance_minor)
);
COMMENT ON TABLE finance.refunds IS
  'Refunds of succeeded payments to the original payment method: requested, approved by a second person, sent, posted on success (CMS-FIN-03, FINF-04).';
COMMENT ON COLUMN finance.refunds.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.refunds.id IS 'class=internal';
COMMENT ON COLUMN finance.refunds.payment_id IS 'class=internal';
COMMENT ON COLUMN finance.refunds.invoice_id IS 'class=internal';
COMMENT ON COLUMN finance.refunds.provider_account_id IS 'class=internal';
COMMENT ON COLUMN finance.refunds.payer_person_id IS 'class=confidential';
COMMENT ON COLUMN finance.refunds.amount_minor IS 'class=confidential';
COMMENT ON COLUMN finance.refunds.currency IS 'class=internal';
COMMENT ON COLUMN finance.refunds.reason_code IS 'class=confidential';
COMMENT ON COLUMN finance.refunds.withdrawn_on IS 'class=confidential';
COMMENT ON COLUMN finance.refunds.term_starts_on IS 'class=internal';
COMMENT ON COLUMN finance.refunds.term_ends_on IS 'class=internal';
COMMENT ON COLUMN finance.refunds.rules_tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.refunds.rule_version_id IS 'class=internal';
COMMENT ON COLUMN finance.refunds.pre_term_refund_bp IS 'class=internal';
COMMENT ON COLUMN finance.refunds.pro_rata_until_bp IS 'class=internal';
COMMENT ON COLUMN finance.refunds.entitlement_minor IS 'class=confidential';
COMMENT ON COLUMN finance.refunds.allowance_minor IS 'class=confidential';
COMMENT ON COLUMN finance.refunds.status IS 'class=internal';
COMMENT ON COLUMN finance.refunds.requested_by IS 'class=internal';
COMMENT ON COLUMN finance.refunds.requested_at IS 'class=internal';
COMMENT ON COLUMN finance.refunds.decided_by IS 'class=internal';
COMMENT ON COLUMN finance.refunds.decided_at IS 'class=internal';
COMMENT ON COLUMN finance.refunds.provider_refund_ref IS 'class=internal';
COMMENT ON COLUMN finance.refunds.completed_at IS 'class=internal';
COMMENT ON COLUMN finance.refunds.refund_date IS 'class=internal';
COMMENT ON COLUMN finance.refunds.journal_entry_id IS 'class=internal';
COMMENT ON COLUMN finance.refunds.row_version IS 'class=internal';
COMMENT ON COLUMN finance.refunds.updated_at IS 'class=internal';

CREATE INDEX refunds_payment_idx ON finance.refunds (tenant_id, payment_id);
CREATE INDEX refunds_invoice_idx ON finance.refunds (tenant_id, invoice_id);
CREATE INDEX refunds_status_idx ON finance.refunds (tenant_id, status, id);

-- ---------------------------------------------------------------------------
-- Refund lines of a provider statement, matched by rule
-- ---------------------------------------------------------------------------

CREATE TABLE finance.reconciliation_refund_matches (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  run_id uuid NOT NULL,
  statement_id uuid NOT NULL,
  line_no integer NOT NULL,
  refund_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id, statement_id)
    REFERENCES finance.reconciliation_runs (tenant_id, id, statement_id),
  FOREIGN KEY (tenant_id, statement_id, line_no)
    REFERENCES finance.statement_lines (tenant_id, statement_id, line_no),
  FOREIGN KEY (tenant_id, refund_id) REFERENCES finance.refunds (tenant_id, id),
  CONSTRAINT reconciliation_refund_matches_line_once UNIQUE (tenant_id, run_id, line_no),
  CONSTRAINT reconciliation_refund_matches_refund_once UNIQUE (tenant_id, run_id, refund_id)
);
COMMENT ON TABLE finance.reconciliation_refund_matches IS
  'Statement refund lines matched by rule to their refund exactly (FINF-05, task 54).';
COMMENT ON COLUMN finance.reconciliation_refund_matches.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_refund_matches.id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_refund_matches.run_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_refund_matches.statement_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_refund_matches.line_no IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_refund_matches.refund_id IS 'class=internal';

CREATE INDEX reconciliation_refund_matches_refund_idx
  ON finance.reconciliation_refund_matches (tenant_id, refund_id);
CREATE INDEX reconciliation_refund_matches_line_idx
  ON finance.reconciliation_refund_matches (tenant_id, statement_id, line_no);

-- ---------------------------------------------------------------------------
-- The rules and the amounts (run as the caller, in its tenant scope)
-- ---------------------------------------------------------------------------

-- The rules of a franchise in force for invoices issued on a day: the
-- latest approved version effective on or before it, or the pilot default
-- (Decisions 36: everything before the term, pro rata up to 25%) with no
-- version id.
CREATE FUNCTION finance.refund_rule_in_force(p_rules_tenant_id uuid, p_on date)
  RETURNS TABLE (rule_version_id uuid, pre_term_refund_bp integer, pro_rata_until_bp integer)
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT v.id, v.pre_term_refund_bp, v.pro_rata_until_bp
    FROM (SELECT r.id, r.pre_term_refund_bp, r.pro_rata_until_bp
            FROM finance.refund_rule_versions r
           WHERE r.tenant_id = app.hq_tenant_id() AND r.rules_tenant_id = p_rules_tenant_id
             AND r.status = 'approved' AND r.effective_from <= p_on
           ORDER BY r.effective_from DESC, r.version_no DESC
           LIMIT 1) v
  UNION ALL
  SELECT NULL::uuid, 10000, 2500
   WHERE NOT EXISTS (SELECT 1 FROM finance.refund_rule_versions r
                      WHERE r.tenant_id = app.hq_tenant_id()
                        AND r.rules_tenant_id = p_rules_tenant_id
                        AND r.status = 'approved' AND r.effective_from <= p_on)
$fn$;
COMMENT ON FUNCTION finance.refund_rule_in_force(uuid, date) IS
  'The refund rules of a franchise in force on a day, or the pilot default of Decisions 36 (REG-06).';
REVOKE ALL ON FUNCTION finance.refund_rule_in_force(uuid, date) FROM PUBLIC;

-- What the rules entitle the student to on an invoice (Decisions 36): on a
-- cancellation or a closure, every line with its tax; on a withdrawal, only
-- the tuition lines with their tax: before the term the pre-term share,
-- then tuition × (term days − elapsed days) ÷ term days while the elapsed
-- days are at most the pro-rata share of the term, else nothing; in minor
-- units rounded toward zero (numeric: no bigint overflow).
CREATE FUNCTION finance.refund_entitlement_minor(
  p_tenant_id uuid,
  p_invoice_id uuid,
  p_reason_code text,
  p_withdrawn_on date,
  p_term_starts_on date,
  p_term_ends_on date,
  p_pre_term_refund_bp integer,
  p_pro_rata_until_bp integer
) RETURNS bigint
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  WITH gross AS (
    SELECT coalesce(sum(l.amount_minor + coalesce(t.tax_minor, 0))
                      FILTER (WHERE l.fee_kind = 'tuition'), 0)::numeric AS tuition,
           coalesce(sum(l.amount_minor + coalesce(t.tax_minor, 0)), 0)::numeric AS everything
      FROM finance.invoice_lines l
      LEFT JOIN LATERAL (
        SELECT sum(x.tax_minor) AS tax_minor FROM finance.invoice_line_taxes x
         WHERE x.tenant_id = l.tenant_id AND x.invoice_id = l.invoice_id
           AND x.line_no = l.line_no) t ON true
     WHERE l.tenant_id = p_tenant_id AND l.invoice_id = p_invoice_id
  ), term AS (
    SELECT (p_term_ends_on - p_term_starts_on + 1) AS days,
           (p_withdrawn_on - p_term_starts_on + 1) AS elapsed
  )
  SELECT CASE
           WHEN p_reason_code IN ('program_cancelled', 'franchise_closed') THEN g.everything
           WHEN p_reason_code <> 'withdrawal' OR p_withdrawn_on IS NULL
                OR p_term_starts_on IS NULL OR p_term_ends_on IS NULL
                OR p_term_ends_on < p_term_starts_on THEN 0
           WHEN p_withdrawn_on < p_term_starts_on
             THEN pg_catalog.trunc(g.tuition * p_pre_term_refund_bp / 10000)
           WHEN d.elapsed < d.days
                AND d.elapsed::numeric * 10000 <= p_pro_rata_until_bp::numeric * d.days
             THEN pg_catalog.trunc(g.tuition * (d.days - d.elapsed) / d.days)
           ELSE 0
         END::bigint
    FROM gross g CROSS JOIN term d
$fn$;
COMMENT ON FUNCTION finance.refund_entitlement_minor(uuid, uuid, text, date, date, date, integer, integer) IS
  'What the refund rules entitle the student to on an invoice, in minor units rounded toward zero (Decisions 36, REG-06).';
REVOKE ALL ON FUNCTION finance.refund_entitlement_minor(uuid, uuid, text, date, date, date, integer, integer) FROM PUBLIC;

-- What is still refundable on an invoice: what was paid on it, less its
-- refunds that have not failed or been rejected (another refund may be
-- left out: the one being checked), less what the student still owes under
-- the rules (the invoice's total less the entitlement, both on the issued
-- lines, so a credit note never raises it), never below zero.
CREATE FUNCTION finance.refund_allowance_minor(
  p_tenant_id uuid,
  p_invoice_id uuid,
  p_entitlement_minor bigint,
  p_except_refund_id uuid
) RETURNS bigint
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  WITH paid AS (
    SELECT coalesce(sum(a.amount_minor), 0) AS minor FROM finance.payment_allocations a
     WHERE a.tenant_id = p_tenant_id AND a.invoice_id = p_invoice_id
  ), refunded AS (
    SELECT coalesce(sum(r.amount_minor), 0) AS minor FROM finance.refunds r
     WHERE r.tenant_id = p_tenant_id AND r.invoice_id = p_invoice_id
       AND r.status NOT IN ('rejected', 'failed')
       AND r.id IS DISTINCT FROM p_except_refund_id
  )
  SELECT GREATEST(0, p.minor - f.minor
                     - GREATEST(0, finance.invoice_total_minor(p_tenant_id, p_invoice_id)
                                   - p_entitlement_minor))::bigint
    FROM paid p CROSS JOIN refunded f
$fn$;
COMMENT ON FUNCTION finance.refund_allowance_minor(uuid, uuid, bigint, uuid) IS
  'What is still refundable on an invoice under the rules: paid, less refunds, less what the student still owes (CMS-FIN-03).';
REVOKE ALL ON FUNCTION finance.refund_allowance_minor(uuid, uuid, bigint, uuid) FROM PUBLIC;

-- What is left of a payment's captured amount after its refunds that have
-- not failed or been rejected (CMS-FIN-03: refunds never exceed what was
-- paid), leaving out the one being checked.
CREATE FUNCTION finance.refund_payment_left_minor(
  p_tenant_id uuid,
  p_payment_id uuid,
  p_except_refund_id uuid
) RETURNS bigint
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  -- A payment that is not a succeeded payment of the book leaves nothing
  -- (never NULL, which would let a comparison pass; task 54 domain review).
  RETURN coalesce((SELECT p.amount_minor FROM finance.payments p
                    WHERE p.tenant_id = p_tenant_id AND p.id = p_payment_id
                      AND p.status = 'succeeded'), 0)
       - (SELECT coalesce(sum(r.amount_minor), 0) FROM finance.refunds r
           WHERE r.tenant_id = p_tenant_id AND r.payment_id = p_payment_id
             AND r.status NOT IN ('rejected', 'failed')
             AND r.id IS DISTINCT FROM p_except_refund_id);
COMMENT ON FUNCTION finance.refund_payment_left_minor(uuid, uuid, uuid) IS
  'A payment''s captured amount less its refunds that have not failed or been rejected (CMS-FIN-03).';
REVOKE ALL ON FUNCTION finance.refund_payment_left_minor(uuid, uuid, uuid) FROM PUBLIC;

-- How a refund's amount splits over the accounts the invoice credited at
-- issue (D6): tax first, in proportion to the tax in the refundable lines
-- (the tuition lines on a withdrawal, every line otherwise), rounded toward
-- zero; the rest is tuition on a withdrawal, and otherwise split between
-- tuition and other fees in proportion to their net amounts, tuition
-- rounded toward zero and the remainder to fees.
CREATE FUNCTION finance.refund_posting_split(p_tenant_id uuid, p_refund_id uuid)
  RETURNS TABLE (tuition_minor bigint, fee_minor bigint, tax_minor bigint)
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  WITH refund AS (
    SELECT r.invoice_id, r.amount_minor::numeric AS amount, r.reason_code = 'withdrawal' AS tuition_only
      FROM finance.refunds r
     WHERE r.tenant_id = p_tenant_id AND r.id = p_refund_id
  ), parts AS (
    SELECT coalesce(sum(l.amount_minor) FILTER (WHERE l.fee_kind = 'tuition'), 0)::numeric AS tuition_net,
           coalesce(sum(l.amount_minor) FILTER (WHERE l.fee_kind <> 'tuition'), 0)::numeric AS other_net,
           coalesce(sum(t.tax_minor) FILTER (WHERE l.fee_kind = 'tuition'), 0)::numeric AS tuition_tax,
           coalesce(sum(t.tax_minor), 0)::numeric AS all_tax
      FROM refund x
      JOIN finance.invoice_lines l ON l.tenant_id = p_tenant_id AND l.invoice_id = x.invoice_id
      LEFT JOIN LATERAL (
        SELECT sum(y.tax_minor) AS tax_minor FROM finance.invoice_line_taxes y
         WHERE y.tenant_id = l.tenant_id AND y.invoice_id = l.invoice_id
           AND y.line_no = l.line_no) t ON true
  ), base AS (
    SELECT x.amount, x.tuition_only, p.tuition_net,
           CASE WHEN x.tuition_only THEN 0 ELSE p.other_net END AS other_net,
           CASE WHEN x.tuition_only THEN p.tuition_tax ELSE p.all_tax END AS tax
      FROM refund x CROSS JOIN parts p
  ), taxed AS (
    SELECT b.*, CASE WHEN b.tuition_net + b.other_net + b.tax = 0 THEN 0
                     ELSE pg_catalog.trunc(b.amount * b.tax / (b.tuition_net + b.other_net + b.tax))
                END AS tax_part
      FROM base b
  )
  SELECT (CASE WHEN t.tuition_only OR t.other_net = 0 THEN t.amount - t.tax_part
               WHEN t.tuition_net = 0 THEN 0
               ELSE pg_catalog.trunc((t.amount - t.tax_part) * t.tuition_net
                                     / (t.tuition_net + t.other_net)) END)::bigint,
         (CASE WHEN t.tuition_only OR t.other_net = 0 THEN 0
               WHEN t.tuition_net = 0 THEN t.amount - t.tax_part
               ELSE (t.amount - t.tax_part)
                    - pg_catalog.trunc((t.amount - t.tax_part) * t.tuition_net
                                       / (t.tuition_net + t.other_net)) END)::bigint,
         t.tax_part::bigint
    FROM taxed t
$fn$;
COMMENT ON FUNCTION finance.refund_posting_split(uuid, uuid) IS
  'How a refund splits over deferred tuition revenue, fee revenue and tax payable (D6).';
REVOKE ALL ON FUNCTION finance.refund_posting_split(uuid, uuid) FROM PUBLIC;

-- True when the entry is this refund's posting: kind `refund`, sourced from
-- the refund, dated on or after its refund date, and exactly these lines:
-- the amount out of provider clearing of the payment's provider, and the
-- split onto deferred tuition revenue, fee revenue and tax payable (each
-- line only when not zero).
CREATE FUNCTION finance.refund_posting_valid(
  p_tenant_id uuid,
  p_refund_id uuid,
  p_entry_id uuid,
  p_refund_date date
) RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  WITH r AS (
    SELECT f.amount_minor, a.provider
      FROM finance.refunds f
      JOIN finance.provider_accounts a
        ON a.tenant_id = f.tenant_id AND a.id = f.provider_account_id
     WHERE f.tenant_id = p_tenant_id AND f.id = p_refund_id
  ), want AS (
    SELECT 'provider_clearing.' || r.provider AS code, -r.amount_minor AS amount FROM r
    UNION ALL
    SELECT 'deferred_tuition_revenue', s.tuition_minor
      FROM finance.refund_posting_split(p_tenant_id, p_refund_id) s WHERE s.tuition_minor <> 0
    UNION ALL
    SELECT 'fee_revenue', s.fee_minor
      FROM finance.refund_posting_split(p_tenant_id, p_refund_id) s WHERE s.fee_minor <> 0
    UNION ALL
    SELECT 'tax_payable', s.tax_minor
      FROM finance.refund_posting_split(p_tenant_id, p_refund_id) s WHERE s.tax_minor <> 0
  ), have AS (
    SELECT a.code, l.amount_minor AS amount
      FROM finance.journal_lines l
      JOIN finance.ledger_accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
     WHERE l.tenant_id = p_tenant_id AND l.entry_id = p_entry_id
  )
  SELECT EXISTS (SELECT 1 FROM finance.journal_entries e
                  WHERE e.tenant_id = p_tenant_id AND e.id = p_entry_id AND e.kind = 'refund'
                    AND e.source_module = 'finance' AND e.source_type = 'finance.refund'
                    AND e.source_id = p_refund_id AND e.effective_on >= p_refund_date)
     AND (SELECT count(*) FROM have) = (SELECT count(*) FROM want)
     AND NOT EXISTS (SELECT code, amount FROM want EXCEPT SELECT code, amount FROM have)
$fn$;
COMMENT ON FUNCTION finance.refund_posting_valid(uuid, uuid, uuid, date) IS
  'True when a ledger entry is exactly a refund''s posting (D6).';
REVOKE ALL ON FUNCTION finance.refund_posting_valid(uuid, uuid, uuid, date) FROM PUBLIC;

-- True when the invoice has an issued credit note (no refund then, above).
CREATE FUNCTION finance.invoice_has_credit_note(p_tenant_id uuid, p_invoice_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM finance.credit_notes c
                  WHERE c.tenant_id = p_tenant_id AND c.invoice_id = p_invoice_id
                    AND c.status = 'issued');
COMMENT ON FUNCTION finance.invoice_has_credit_note(uuid, uuid) IS
  'True when an invoice has an issued credit note: it is then not refunded (task 54).';
REVOKE ALL ON FUNCTION finance.invoice_has_credit_note(uuid, uuid) FROM PUBLIC;

-- True when a posted or closed reconciliation run already holds a statement
-- refund line of this provider reference in its queue; with p_money_only,
-- only an item that took the whole line out of clearing (the matching knew
-- no refund of ours): posting the refund too would take the money out
-- twice. A line queued against our refund (its difference only) waits for
-- the refund's own posting (task 54 reviews).
CREATE FUNCTION finance.refund_line_queued(p_tenant_id uuid, p_provider_account_id uuid,
                                           p_provider_refund_ref text, p_money_only boolean)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN p_provider_refund_ref IS NOT NULL AND EXISTS (
    SELECT 1 FROM finance.reconciliation_items i
      JOIN finance.reconciliation_runs r ON r.tenant_id = i.tenant_id AND r.id = i.run_id
      JOIN finance.statement_lines l
        ON l.tenant_id = i.tenant_id AND l.statement_id = i.statement_id AND l.line_no = i.line_no
     WHERE i.tenant_id = p_tenant_id AND r.provider_account_id = p_provider_account_id
       AND r.status IN ('posted', 'closed') AND l.kind = 'refund'
       AND l.provider_ref = p_provider_refund_ref
       AND (NOT p_money_only OR i.difference_minor = -l.amount_minor));
COMMENT ON FUNCTION finance.refund_line_queued(uuid, uuid, text, boolean) IS
  'True when a posted run queued a statement refund line of this reference (task 54).';
REVOKE ALL ON FUNCTION finance.refund_line_queued(uuid, uuid, text, boolean) FROM PUBLIC;

-- Refuses a caller who may not send a refund to the provider (a send
-- moves money, so it is checked before any provider call; task 54 commit
-- review): the requester and the payer never, and only a holder of
-- finance.refund.approve on the book through a standard grant.
CREATE FUNCTION finance.require_refund_sender(p_tenant_id uuid, p_refund_id uuid)
  RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := finance.document_actor();
  v_refund record;
BEGIN
  SELECT f.requested_by, f.payer_person_id INTO v_refund
    FROM finance.refunds f
   WHERE f.tenant_id = p_tenant_id AND f.id = p_refund_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finance.refund_not_found: no refund of the book has this id'
      USING ERRCODE = 'no_data_found';
  END IF;
  IF v_me = v_refund.requested_by OR v_me = v_refund.payer_person_id THEN
    RAISE EXCEPTION 'finance.self_approval: the requester or the payer cannot send this refund'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT core.caller_holds_refund_permission(p_tenant_id, 'finance.refund.approve') THEN
    RAISE EXCEPTION 'finance.refund_permission: the caller may not approve refunds in this book'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$fn$;
COMMENT ON FUNCTION finance.require_refund_sender(uuid, uuid) IS
  'Refuses a caller who may not send a refund: requester, payer, or no standard approver grant (task 54).';
REVOKE ALL ON FUNCTION finance.require_refund_sender(uuid, uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Guards (every role, the table owner included; D6, D8, D16)
-- ---------------------------------------------------------------------------

-- Rule versions: proposed by an HQ finance approver on the HQ tenant (the
-- version number, proposer and times from the guard), effective from
-- tomorrow (UTC) or later; proposed -> approved or rejected by a second
-- holder of finance.refund_rules.manage, never the proposer (Decisions 45),
-- and approved only before its first day, so no invoice issued on that day
-- before the approval changes rules (task 54 domain review); nothing else
-- ever changes.
CREATE FUNCTION finance.guard_refund_rule_version_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor uuid;
  v_today date := pg_catalog.timezone('UTC', pg_catalog.now())::date;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.immutable: refund rule versions are never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := finance.document_actor();
  IF NOT core.caller_holds_refund_permission(app.hq_tenant_id(), 'finance.refund_rules.manage') THEN
    RAISE EXCEPTION 'finance.refund_rules_permission: only an HQ finance approver changes refund rules'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.tenant_id IS DISTINCT FROM app.hq_tenant_id() THEN
      RAISE EXCEPTION 'finance.refund_rules_hq_only: refund rules are kept on the HQ tenant'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status <> 'proposed' THEN
      RAISE EXCEPTION 'finance.status_step_invalid: a rule version starts as proposed'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.effective_from <= v_today THEN
      RAISE EXCEPTION 'finance.refund_rule_backdated: a rule version starts tomorrow or later'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.version_no := coalesce((SELECT max(r.version_no) FROM finance.refund_rule_versions r
                                 WHERE r.tenant_id = NEW.tenant_id
                                   AND r.rules_tenant_id = NEW.rules_tenant_id), 0) + 1;
    NEW.proposed_by := v_actor;
    NEW.proposed_at := pg_catalog.now();
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    NEW.row_version := 1;
    NEW.updated_at := NEW.proposed_at;
    RETURN NEW;
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.rules_tenant_id, NEW.version_no, NEW.effective_from,
      NEW.pre_term_refund_bp, NEW.pro_rata_until_bp, NEW.proposed_by, NEW.proposed_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.rules_tenant_id, OLD.version_no, OLD.effective_from,
      OLD.pre_term_refund_bp, OLD.pro_rata_until_bp, OLD.proposed_by, OLD.proposed_at) THEN
    RAISE EXCEPTION 'finance.immutable: only the status of a rule version changes'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (OLD.status = 'proposed' AND NEW.status IN ('approved', 'rejected')) THEN
    RAISE EXCEPTION 'finance.status_step_invalid: rule version % -> % is not allowed',
      OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  IF v_actor = OLD.proposed_by THEN
    RAISE EXCEPTION 'finance.self_approval: the proposer cannot decide this rule version'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status = 'approved' AND OLD.effective_from <= v_today THEN
    RAISE EXCEPTION 'finance.refund_rule_backdated: a rule version is approved before it starts'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.decided_by := v_actor;
  NEW.decided_at := pg_catalog.now();
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := NEW.decided_at;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_refund_rule_version_change() IS
  'BEFORE trigger: refund rule versions proposed and decided by two different HQ finance approvers, never backdated (REG-06, Decisions 45).';
REVOKE ALL ON FUNCTION finance.guard_refund_rule_version_change() FROM PUBLIC;

-- Refunds (CMS-FIN-03, FINF-04): requested by a holder of
-- finance.refund.request on the book, for a succeeded payment of the book
-- allocated to one invoice, through that payment's provider account (the
-- original payment method), within the rules and within what is left of the
-- payment; requested -> approved (re-checked) or rejected by a holder of
-- finance.refund.approve who is neither the requester nor the payer;
-- approved -> sent, succeeded or failed and sent -> succeeded or failed by
-- such a holder too, with the provider's reference set once; a succeeded
-- refund carries its own posting. Times and actors come from the context;
-- the invoice row is locked first, so two refunds of one invoice are
-- checked one after the other.
CREATE FUNCTION finance.guard_refund_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor uuid;
  v_payment record;
  v_invoice record;
  v_rule record;
  v_zone text;
  v_invoices integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.immutable: refunds are never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := finance.document_actor();
  IF TG_OP = 'INSERT' THEN
    IF NOT core.caller_holds_refund_permission(NEW.tenant_id, 'finance.refund.request') THEN
      RAISE EXCEPTION 'finance.refund_permission: the caller may not request refunds in this book'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.status <> 'requested' THEN
      RAISE EXCEPTION 'finance.status_step_invalid: a refund starts as requested'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT p.provider_account_id, p.payer_person_id, p.currency, p.status INTO v_payment
      FROM finance.payments p
     WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.payment_id;
    IF NOT FOUND OR v_payment.status <> 'succeeded' THEN
      RAISE EXCEPTION 'finance.refund_payment_invalid: only a succeeded payment of the book is refunded'
        USING ERRCODE = 'check_violation';
    END IF;
    -- The original payment method only (Decisions 36): the payment's own
    -- provider account, never one the request names.
    IF NEW.provider_account_id IS NOT NULL
       AND NEW.provider_account_id IS DISTINCT FROM v_payment.provider_account_id THEN
      RAISE EXCEPTION 'finance.refund_method_invalid: a refund goes back to the original payment method only'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.provider_account_id := v_payment.provider_account_id;
    NEW.payer_person_id := v_payment.payer_person_id;
    NEW.currency := v_payment.currency;
    IF v_actor = v_payment.payer_person_id THEN
      RAISE EXCEPTION 'finance.self_approval: the payer cannot request their own refund'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT count(DISTINCT a.invoice_id), min(a.invoice_id::text)::uuid INTO v_invoices, NEW.invoice_id
      FROM finance.payment_allocations a
     WHERE a.tenant_id = NEW.tenant_id AND a.payment_id = NEW.payment_id;
    IF v_invoices <> 1 THEN
      RAISE EXCEPTION 'finance.refund_not_allocated: the payment is not allocated to one invoice'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT i.fee_tenant_id, i.issued_on INTO v_invoice
      FROM finance.invoices i
     WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.invoice_id
     FOR UPDATE;
    IF finance.invoice_has_credit_note(NEW.tenant_id, NEW.invoice_id) THEN
      RAISE EXCEPTION 'finance.refund_credit_note_issued: an invoice with an issued credit note is not refunded'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT a.time_zone INTO v_zone
      FROM finance.provider_accounts a
     WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.provider_account_id;
    IF NEW.reason_code = 'withdrawal'
       AND NEW.withdrawn_on > pg_catalog.timezone(v_zone, pg_catalog.now())::date THEN
      RAISE EXCEPTION 'finance.refund_withdrawal_future: the withdrawal day has not come yet'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Whose rules: a franchise book's own; on the HQ book, the franchise
    -- whose local tuition was billed; otherwise HQ's (HQ-direct students).
    NEW.rules_tenant_id := CASE
      WHEN NEW.tenant_id <> app.hq_tenant_id() THEN NEW.tenant_id
      WHEN v_invoice.fee_tenant_id <> app.hq_tenant_id() THEN v_invoice.fee_tenant_id
      ELSE app.hq_tenant_id() END;
    SELECT * INTO v_rule FROM finance.refund_rule_in_force(NEW.rules_tenant_id, v_invoice.issued_on);
    NEW.rule_version_id := v_rule.rule_version_id;
    NEW.pre_term_refund_bp := v_rule.pre_term_refund_bp;
    NEW.pro_rata_until_bp := v_rule.pro_rata_until_bp;
    NEW.entitlement_minor := finance.refund_entitlement_minor(
      NEW.tenant_id, NEW.invoice_id, NEW.reason_code, NEW.withdrawn_on, NEW.term_starts_on,
      NEW.term_ends_on, NEW.pre_term_refund_bp, NEW.pro_rata_until_bp);
    NEW.allowance_minor := finance.refund_allowance_minor(NEW.tenant_id, NEW.invoice_id,
                                                          NEW.entitlement_minor, NEW.id);
    IF NEW.amount_minor > NEW.allowance_minor THEN
      RAISE EXCEPTION 'finance.refund_exceeds_rules: the refund is more than the refund rules allow'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.amount_minor > finance.refund_payment_left_minor(NEW.tenant_id, NEW.payment_id, NEW.id) THEN
      RAISE EXCEPTION 'finance.refund_exceeds_payment: the refunds are more than the captured amount'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.requested_by := v_actor;
    NEW.requested_at := pg_catalog.now();
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    NEW.provider_refund_ref := NULL;
    NEW.completed_at := NULL;
    NEW.refund_date := NULL;
    NEW.journal_entry_id := NULL;
    NEW.row_version := 1;
    NEW.updated_at := NEW.requested_at;
    RETURN NEW;
  END IF;

  IF (NEW.tenant_id, NEW.id, NEW.payment_id, NEW.invoice_id, NEW.provider_account_id,
      NEW.payer_person_id, NEW.amount_minor, NEW.currency, NEW.reason_code, NEW.withdrawn_on,
      NEW.term_starts_on, NEW.term_ends_on, NEW.rules_tenant_id, NEW.rule_version_id,
      NEW.pre_term_refund_bp, NEW.pro_rata_until_bp, NEW.entitlement_minor,
      NEW.allowance_minor, NEW.requested_by, NEW.requested_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.payment_id, OLD.invoice_id, OLD.provider_account_id,
      OLD.payer_person_id, OLD.amount_minor, OLD.currency, OLD.reason_code, OLD.withdrawn_on,
      OLD.term_starts_on, OLD.term_ends_on, OLD.rules_tenant_id, OLD.rule_version_id,
      OLD.pre_term_refund_bp, OLD.pro_rata_until_bp, OLD.entitlement_minor,
      OLD.allowance_minor, OLD.requested_by, OLD.requested_at)
     OR (OLD.provider_refund_ref IS NOT NULL
         AND NEW.provider_refund_ref IS DISTINCT FROM OLD.provider_refund_ref) THEN
    RAISE EXCEPTION 'finance.immutable: only the status and the provider outcome of a refund change'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Every step after the request: a second person (CMS-FIN-03, D16).
  IF v_actor = OLD.requested_by OR v_actor = OLD.payer_person_id THEN
    RAISE EXCEPTION 'finance.self_approval: the requester or the payer cannot decide this refund'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT core.caller_holds_refund_permission(OLD.tenant_id, 'finance.refund.approve') THEN
    RAISE EXCEPTION 'finance.refund_permission: the caller may not approve refunds in this book'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.status = 'requested' AND NEW.status IN ('approved', 'rejected') THEN
    IF NEW.provider_refund_ref IS NOT NULL OR NEW.journal_entry_id IS NOT NULL
       OR NEW.refund_date IS NOT NULL OR NEW.completed_at IS NOT NULL THEN
      RAISE EXCEPTION 'finance.status_step_invalid: a decision carries no provider outcome'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'approved' THEN
      -- Checked again at approval: another refund may have been approved
      -- since the request (the invoice is locked first).
      PERFORM 1 FROM finance.invoices i
        WHERE i.tenant_id = OLD.tenant_id AND i.id = OLD.invoice_id
        FOR UPDATE;
      IF finance.invoice_has_credit_note(OLD.tenant_id, OLD.invoice_id) THEN
        RAISE EXCEPTION 'finance.refund_credit_note_issued: an invoice with an issued credit note is not refunded'
          USING ERRCODE = 'check_violation';
      END IF;
      IF OLD.amount_minor > finance.refund_allowance_minor(OLD.tenant_id, OLD.invoice_id,
                                                           OLD.entitlement_minor, OLD.id) THEN
        RAISE EXCEPTION 'finance.refund_exceeds_rules: the refund is more than the refund rules allow'
          USING ERRCODE = 'check_violation';
      END IF;
      IF OLD.amount_minor > finance.refund_payment_left_minor(OLD.tenant_id, OLD.payment_id,
                                                              OLD.id) THEN
        RAISE EXCEPTION 'finance.refund_exceeds_payment: the refunds are more than the captured amount'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    NEW.decided_by := v_actor;
    NEW.decided_at := pg_catalog.now();
  ELSIF (OLD.status = 'approved' AND NEW.status IN ('sent', 'succeeded', 'failed'))
        OR (OLD.status = 'sent' AND NEW.status IN ('succeeded', 'failed')) THEN
    NEW.decided_by := OLD.decided_by;
    NEW.decided_at := OLD.decided_at;
    -- An outcome is recorded under the account's reconciliation lock, so a
    -- run cannot post its queue of this refund's line at the same time
    -- (task 54 commit review).
    IF NEW.status IN ('succeeded', 'failed') THEN
      PERFORM finance.lock_reconciliation(OLD.provider_account_id);
    END IF;
    IF NEW.status = 'succeeded' THEN
      -- The captured amount once more, at the posting (task 54 wording).
      IF OLD.amount_minor > finance.refund_payment_left_minor(OLD.tenant_id, OLD.payment_id,
                                                              OLD.id) THEN
        RAISE EXCEPTION 'finance.refund_exceeds_payment: the refunds are more than the captured amount'
          USING ERRCODE = 'check_violation';
      END IF;
      IF finance.refund_line_queued(OLD.tenant_id, OLD.provider_account_id,
                                    NEW.provider_refund_ref, true) THEN
        RAISE EXCEPTION 'finance.refund_settled_by_reconciliation: a posted run already queued this refund line'
          USING ERRCODE = 'check_violation';
      END IF;
      IF NEW.refund_date IS NULL OR NEW.journal_entry_id IS NULL
         OR NOT finance.refund_posting_valid(OLD.tenant_id, OLD.id, NEW.journal_entry_id,
                                             NEW.refund_date) THEN
        RAISE EXCEPTION 'finance.refund_posting_mismatch: the ledger entry is not this refund''s posting'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF NEW.journal_entry_id IS NOT NULL OR NEW.refund_date IS NOT NULL THEN
      RAISE EXCEPTION 'finance.status_step_invalid: only a succeeded refund is posted'
        USING ERRCODE = 'check_violation';
    ELSIF NEW.status = 'failed' AND EXISTS (
            SELECT 1 FROM finance.statement_lines l
              JOIN finance.provider_statements st
                ON st.tenant_id = l.tenant_id AND st.id = l.statement_id
             WHERE l.tenant_id = OLD.tenant_id AND l.kind = 'refund'
               AND l.provider_ref = coalesce(NEW.provider_refund_ref, OLD.provider_refund_ref)
               AND st.provider_account_id = OLD.provider_account_id
               AND st.status = 'active') THEN
      -- An imported provider statement (with or without a run) shows the
      -- money left: never freed for a second refund on a later "failed"
      -- answer (task 54 commit reviews). The import takes the same
      -- reconciliation lock (its guard), so the two never interleave.
      RAISE EXCEPTION 'finance.refund_settled_by_reconciliation: an imported provider statement lists this refund'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.completed_at := CASE WHEN NEW.status IN ('succeeded', 'failed') THEN pg_catalog.now() END;
  ELSE
    RAISE EXCEPTION 'finance.status_step_invalid: refund % -> % is not allowed', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_refund_change() IS
  'BEFORE trigger: refunds within the rules and the captured amount, decided and completed by a second person, posted on success (CMS-FIN-03, D16).';
REVOKE ALL ON FUNCTION finance.guard_refund_change() FROM PUBLIC;

-- Refund matches: only in the run's creating transaction while it is
-- proposed; a refund line matches its refund exactly (provider account,
-- provider reference, minor units, currency, refund date = the day the
-- provider booked it) and a refund no posted or closed run already matched.
CREATE FUNCTION finance.guard_reconciliation_refund_match_insert() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_run record;
  v_line record;
BEGIN
  SELECT r.status, r.created_xid, r.provider_account_id INTO v_run
    FROM finance.reconciliation_runs r
   WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.run_id;
  IF NOT FOUND OR v_run.status <> 'proposed'
     OR v_run.created_xid <> pg_catalog.pg_current_xact_id() THEN
    RAISE EXCEPTION 'finance.run_sealed: matches are written only with their run'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM finance.lock_reconciliation(v_run.provider_account_id);
  SELECT l.kind, l.provider_ref, l.amount_minor, l.currency, l.booked_on INTO v_line
    FROM finance.statement_lines l
   WHERE l.tenant_id = NEW.tenant_id AND l.statement_id = NEW.statement_id
     AND l.line_no = NEW.line_no;
  IF NOT FOUND OR v_line.kind <> 'refund' OR NOT EXISTS (
       SELECT 1 FROM finance.refunds f
        WHERE f.tenant_id = NEW.tenant_id AND f.id = NEW.refund_id
          AND f.provider_account_id = v_run.provider_account_id AND f.status = 'succeeded'
          AND f.provider_refund_ref = v_line.provider_ref
          AND f.amount_minor = v_line.amount_minor AND f.currency = v_line.currency
          AND f.refund_date = v_line.booked_on) THEN
    RAISE EXCEPTION 'finance.match_inexact: a refund line matches only its refund exactly'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM finance.reconciliation_refund_matches m
               JOIN finance.reconciliation_runs r ON r.tenant_id = m.tenant_id AND r.id = m.run_id
              WHERE m.tenant_id = NEW.tenant_id AND m.refund_id = NEW.refund_id
                AND r.id <> NEW.run_id AND r.status IN ('posted', 'closed')) THEN
    RAISE EXCEPTION 'finance.refund_already_reconciled: another run already matched this refund'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_reconciliation_refund_match_insert() IS
  'BEFORE INSERT trigger: a statement refund line matched only with its run, to its exact refund, once (FINF-05).';
REVOKE ALL ON FUNCTION finance.guard_reconciliation_refund_match_insert() FROM PUBLIC;

-- Runs and refunds (task 54 commit and domain reviews): a run is posted only
-- while each of its queued refund lines still says what the refund's
-- current state says, compared by state, never by time: the difference the
-- matching would store now (the refund's amount less the line's for a sent
-- or succeeded refund of the account in the line's currency, otherwise the
-- whole line out of clearing) must equal the stored one. A refund that
-- became known, succeeded or failed since the matching ran makes them
-- differ: run the matching again. And none of the run's refund matches is
-- matched by another posted or closed run. A second BEFORE trigger beside
-- the task 32 run guard, which is not replaced; it runs under the
-- account's reconciliation lock, which every refund outcome takes too.
CREATE FUNCTION finance.guard_reconciliation_run_refunds() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  PERFORM finance.lock_reconciliation(OLD.provider_account_id);
  IF EXISTS (
       SELECT 1 FROM finance.reconciliation_items i
         JOIN finance.statement_lines l
           ON l.tenant_id = i.tenant_id AND l.statement_id = i.statement_id
          AND l.line_no = i.line_no AND l.kind = 'refund'
         LEFT JOIN finance.refunds f
           ON f.tenant_id = i.tenant_id AND f.provider_account_id = OLD.provider_account_id
          AND f.provider_refund_ref = l.provider_ref AND f.status IN ('sent', 'succeeded')
          AND f.currency = l.currency
        WHERE i.tenant_id = OLD.tenant_id AND i.run_id = OLD.id
          AND i.difference_minor IS DISTINCT FROM
              CASE WHEN f.id IS NULL THEN -l.amount_minor
                   ELSE f.amount_minor - l.amount_minor END) THEN
    RAISE EXCEPTION 'finance.refund_changed_since_run: a refund of the run changed since the matching ran; run the matching again'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
       SELECT 1 FROM finance.reconciliation_refund_matches m
         JOIN finance.reconciliation_refund_matches o
           ON o.tenant_id = m.tenant_id AND o.refund_id = m.refund_id AND o.run_id <> m.run_id
         JOIN finance.reconciliation_runs r ON r.tenant_id = o.tenant_id AND r.id = o.run_id
        WHERE m.tenant_id = OLD.tenant_id AND m.run_id = OLD.id
          AND r.status IN ('posted', 'closed')) THEN
    RAISE EXCEPTION 'finance.refund_already_reconciled: another run already matched a refund of this run'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_reconciliation_run_refunds() IS
  'BEFORE UPDATE trigger: a run posts only when its refund lines still stand and its refunds are matched once (task 54).';
REVOKE ALL ON FUNCTION finance.guard_reconciliation_run_refunds() FROM PUBLIC;

CREATE TRIGGER guard_refunds BEFORE UPDATE ON finance.reconciliation_runs
  FOR EACH ROW WHEN (OLD.status = 'proposed' AND NEW.status = 'posted')
  EXECUTE FUNCTION finance.guard_reconciliation_run_refunds();

CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON finance.refund_rule_versions
  FOR EACH ROW EXECUTE FUNCTION finance.guard_refund_rule_version_change();
CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON finance.refunds
  FOR EACH ROW EXECUTE FUNCTION finance.guard_refund_change();
CREATE TRIGGER guard_insert BEFORE INSERT ON finance.reconciliation_refund_matches
  FOR EACH ROW EXECUTE FUNCTION finance.guard_reconciliation_refund_match_insert();
CREATE TRIGGER refuse_tenant_key_change BEFORE UPDATE ON finance.refund_rule_versions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER refuse_tenant_key_change BEFORE UPDATE ON finance.refunds
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.reconciliation_refund_matches
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
-- No TRUNCATE: it would erase money history.
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.refund_rule_versions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.refunds
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.reconciliation_refund_matches
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- Row-level security (kind T, D2, D3)
-- ---------------------------------------------------------------------------

ALTER TABLE finance.refund_rule_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.refund_rule_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.refunds FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.reconciliation_refund_matches ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.reconciliation_refund_matches FORCE ROW LEVEL SECURITY;

-- The rules sit on the HQ tenant; a franchise's own finance staff read the
-- rules of their own franchise (their refunds apply them), and nobody else's.
CREATE POLICY refund_rule_versions_select ON finance.refund_rule_versions FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         OR rules_tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY refund_rule_versions_insert ON finance.refund_rule_versions FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY refund_rule_versions_update ON finance.refund_rule_versions FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY refunds_select ON finance.refunds FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY refunds_insert ON finance.refunds FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY refunds_update ON finance.refunds FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY reconciliation_refund_matches_select ON finance.reconciliation_refund_matches
  FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY reconciliation_refund_matches_insert ON finance.reconciliation_refund_matches
  FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON finance.refund_rule_versions, finance.refunds,
  finance.reconciliation_refund_matches
  TO app_api;
GRANT INSERT (tenant_id, rules_tenant_id, effective_from, pre_term_refund_bp, pro_rata_until_bp)
  ON finance.refund_rule_versions TO app_api;
GRANT UPDATE (status) ON finance.refund_rule_versions TO app_api;
-- provider_account_id only so that a request naming another payment method
-- meets the guard's refusal (Decisions 36); the API never sends it.
GRANT INSERT (tenant_id, payment_id, provider_account_id, amount_minor, reason_code, withdrawn_on,
              term_starts_on, term_ends_on)
  ON finance.refunds TO app_api;
GRANT UPDATE (status, provider_refund_ref, refund_date, journal_entry_id)
  ON finance.refunds TO app_api;
GRANT INSERT (tenant_id, run_id, statement_id, line_no, refund_id)
  ON finance.reconciliation_refund_matches TO app_api;
GRANT EXECUTE ON FUNCTION finance.refund_rule_in_force(uuid, date),
  finance.refund_entitlement_minor(uuid, uuid, text, date, date, date, integer, integer),
  finance.refund_allowance_minor(uuid, uuid, bigint, uuid),
  finance.refund_payment_left_minor(uuid, uuid, uuid),
  finance.invoice_has_credit_note(uuid, uuid),
  finance.refund_line_queued(uuid, uuid, text, boolean),
  finance.require_refund_sender(uuid, uuid),
  finance.refund_posting_split(uuid, uuid),
  finance.refund_posting_valid(uuid, uuid, uuid, date)
  TO app_api;
