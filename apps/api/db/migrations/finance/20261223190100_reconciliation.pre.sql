-- Provider statement reconciliation of the finance module (Milestone 1 task
-- 32; CMS-FIN-03, FINF-04, FINF-05; database design D5, D6 "Reconciliation",
-- D8, D13, D16; data model 2.11).
--
-- finance.provider_statements      kind T: one imported provider statement
--                                  of a provider account (from a scanned
--                                  upload, task 6), once per statement
--                                  reference and once per file among the
--                                  active ones; only its status changes,
--                                  active -> voided, after an approved void.
-- finance.reconciliation_openings  kind T: the opening cutoff of a provider
--                                  account, approved by a second person:
--                                  the first statement starts on it, and the
--                                  first run lists every unreconciled
--                                  payment dated before it as an opening
--                                  item to settle through the ledger.
-- finance.statement_voids          kind T: the two-person void of a wrong
--                                  statement that no run has posted:
--                                  requested by one person, approved by a
--                                  second who is neither the requester nor
--                                  the importer.
-- finance.statement_lines          kind T, append-only: its lines, written
--                                  only in the statement's own transaction.
-- finance.reconciliation_runs      kind T: one matching of a statement,
--                                  proposed by a finance officer and posted
--                                  by a second person (the fee and payout
--                                  postings), then closed by a second person
--                                  once nothing is open and, after a payout,
--                                  the provider clearing account nets to zero.
-- finance.reconciliation_matches   kind T, append-only: a statement line
--                                  matched by rule: a charge to a payment
--                                  (exactly: provider reference, minor
--                                  units, currency, payment date), a fee or
--                                  a payout to its posting.
-- finance.reconciliation_items     kind T, append-only: the unmatched queue
--                                  (lines without an exact match, payments
--                                  missing from the statement).
-- finance.reconciliation_adjustments kind T: the only way to settle a
--                                  difference: requested by one person,
--                                  approved by a second, posted Dr/Cr the
--                                  provider clearing account against the
--                                  provider's reconciliation suspense
--                                  account; a wrong one is reversed by a
--                                  reversal adjustment (never edited, D6).
--
-- Money is a bigint of minor units plus an ISO 4217 code (D5). The ledger is
-- still written only by its posting functions (fn_finance_ledger); these
-- guards check that each run, match and adjustment names its own posting.
-- Every reconciliation write of one provider account runs under advisory
-- lock class 28, keyed by the account, so the checks below see a stable
-- picture. The writers' audit events come from the application in the same
-- transaction (codes and ids only).
--
-- Squawk: line numbers, counts and row versions are small bounded integers,
-- not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow AUDIT_SCHEMA, GRANT -- reason: nothing here names the audit schema, but the gate reads the trigger clauses of a file whose functions SET search_path as unqualified DML; exact grants of the RLS manifest entries: app_api reads the reconciliation tables in its tenant scope and writes the declared columns (D3)

-- ---------------------------------------------------------------------------
-- Statements and their lines
-- ---------------------------------------------------------------------------

CREATE TABLE finance.provider_statements (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  provider_account_id uuid NOT NULL,
  currency text NOT NULL CONSTRAINT provider_statements_currency_format
    CHECK (currency ~ '^[A-Z]{3}$'),
  -- The provider's own statement id, from the file.
  statement_ref text NOT NULL CONSTRAINT provider_statements_ref_format
    CHECK (statement_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  -- The statement's days in the book's zone, both included.
  period_start date NOT NULL,
  period_end date NOT NULL,
  -- The parser format that read the file (the provider's statement format
  -- sits behind the StatementParser port).
  format text NOT NULL CONSTRAINT provider_statements_format_format
    CHECK (format ~ '^[a-z][a-z0-9-]{1,63}$'),
  -- The uploaded file (loose reference to core.files, D9) and the SHA-256
  -- of the exact bytes parsed: the same file twice imports nothing new.
  file_id uuid NOT NULL,
  file_sha256 bytea NOT NULL CONSTRAINT provider_statements_sha_length
    CHECK (octet_length(file_sha256) = 32),
  line_count integer NOT NULL CONSTRAINT provider_statements_line_count_range
    CHECK (line_count BETWEEN 0 AND 5000),
  -- active, or voided after an approved two-person void (the days, the
  -- reference and the file are free again for the corrected statement).
  status text NOT NULL DEFAULT 'active' CONSTRAINT provider_statements_status_known
    CHECK (status IN ('active', 'voided')),
  voided_at timestamptz,
  imported_by uuid NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now(),
  -- Lines are accepted only from the creating transaction.
  created_xid xid8 NOT NULL DEFAULT pg_catalog.pg_current_xact_id(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, provider_account_id, currency)
    REFERENCES finance.provider_accounts (tenant_id, id, currency),
  CONSTRAINT provider_statements_account_key UNIQUE (tenant_id, id, provider_account_id, currency),
  CONSTRAINT provider_statements_voided_fields CHECK ((status = 'voided') = (voided_at IS NOT NULL)),
  CONSTRAINT provider_statements_period_order CHECK (
    period_start <= period_end AND period_end - period_start <= 92
    AND period_start >= DATE '2000-01-01' AND period_end < DATE '2200-01-01')
);
COMMENT ON TABLE finance.provider_statements IS
  'Imported provider statements (FINF-05): once per statement reference and file among active ones; voided only after a two-person void.';
COMMENT ON COLUMN finance.provider_statements.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.provider_statements.id IS 'class=internal';
COMMENT ON COLUMN finance.provider_statements.provider_account_id IS 'class=internal';
COMMENT ON COLUMN finance.provider_statements.currency IS 'class=internal';
COMMENT ON COLUMN finance.provider_statements.statement_ref IS 'class=internal';
COMMENT ON COLUMN finance.provider_statements.period_start IS 'class=internal';
COMMENT ON COLUMN finance.provider_statements.period_end IS 'class=internal';
COMMENT ON COLUMN finance.provider_statements.format IS 'class=internal';
COMMENT ON COLUMN finance.provider_statements.file_id IS 'class=internal';
COMMENT ON COLUMN finance.provider_statements.file_sha256 IS 'class=internal';
COMMENT ON COLUMN finance.provider_statements.line_count IS 'class=internal';
COMMENT ON COLUMN finance.provider_statements.imported_by IS 'class=internal';
COMMENT ON COLUMN finance.provider_statements.imported_at IS 'class=internal';
COMMENT ON COLUMN finance.provider_statements.created_xid IS 'class=internal';
COMMENT ON COLUMN finance.provider_statements.status IS 'class=internal';
COMMENT ON COLUMN finance.provider_statements.voided_at IS 'class=internal';

-- One active statement per reference and per file of an account; a voided
-- one frees both for the corrected import.
CREATE UNIQUE INDEX provider_statements_ref_once
  ON finance.provider_statements (tenant_id, provider_account_id, statement_ref)
  WHERE status = 'active';
CREATE UNIQUE INDEX provider_statements_file_once
  ON finance.provider_statements (tenant_id, provider_account_id, file_sha256)
  WHERE status = 'active';
CREATE INDEX provider_statements_period_idx
  ON finance.provider_statements (tenant_id, provider_account_id, period_start);

CREATE TABLE finance.reconciliation_openings (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  provider_account_id uuid NOT NULL,
  -- The first day reconciliation covers; the first statement starts on it.
  cutoff_date date NOT NULL CONSTRAINT reconciliation_openings_cutoff_range
    CHECK (cutoff_date >= DATE '2000-01-01' AND cutoff_date < DATE '2200-01-01'),
  status text NOT NULL DEFAULT 'requested' CONSTRAINT reconciliation_openings_status_known
    CHECK (status IN ('requested', 'approved', 'rejected')),
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid,
  decided_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, provider_account_id)
    REFERENCES finance.provider_accounts (tenant_id, id),
  -- Two people (D16): the decider is never the requester; a NULL decider fails.
  CONSTRAINT reconciliation_openings_two_people CHECK (
    status = 'requested'
    OR (decided_by IS NOT NULL AND decided_at IS NOT NULL AND decided_by <> requested_by))
);
COMMENT ON TABLE finance.reconciliation_openings IS
  'The two-person opening cutoff of a provider account''s reconciliation (FINF-05, D16).';
COMMENT ON COLUMN finance.reconciliation_openings.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_openings.id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_openings.provider_account_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_openings.cutoff_date IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_openings.status IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_openings.requested_by IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_openings.requested_at IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_openings.decided_by IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_openings.decided_at IS 'class=internal';

-- One approved cutoff per account, for good; one open request at a time.
CREATE UNIQUE INDEX reconciliation_openings_one_approved
  ON finance.reconciliation_openings (tenant_id, provider_account_id) WHERE status = 'approved';
CREATE UNIQUE INDEX reconciliation_openings_one_open
  ON finance.reconciliation_openings (tenant_id, provider_account_id) WHERE status = 'requested';

-- The approved opening cutoff of a provider account, or NULL.
CREATE FUNCTION finance.reconciliation_cutoff(p_tenant_id uuid, p_provider_account_id uuid)
  RETURNS date
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT o.cutoff_date FROM finance.reconciliation_openings o
           WHERE o.tenant_id = p_tenant_id AND o.provider_account_id = p_provider_account_id
             AND o.status = 'approved');
COMMENT ON FUNCTION finance.reconciliation_cutoff(uuid, uuid) IS
  'The approved opening cutoff of a provider account''s reconciliation, or NULL (FINF-05).';
REVOKE ALL ON FUNCTION finance.reconciliation_cutoff(uuid, uuid) FROM PUBLIC;

CREATE TABLE finance.statement_voids (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  statement_id uuid NOT NULL,
  -- A fixed code, never free text (it reaches the audit log, SEC-07).
  reason_code text NOT NULL CONSTRAINT statement_voids_reason_known
    CHECK (reason_code IN ('wrong_period', 'wrong_file', 'wrong_account', 'duplicate', 'other')),
  status text NOT NULL DEFAULT 'requested' CONSTRAINT statement_voids_status_known
    CHECK (status IN ('requested', 'approved', 'rejected')),
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid,
  decided_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, statement_id) REFERENCES finance.provider_statements (tenant_id, id),
  -- Two people (D16): the decider is never the requester; a NULL decider fails.
  CONSTRAINT statement_voids_two_people CHECK (
    status = 'requested'
    OR (decided_by IS NOT NULL AND decided_at IS NOT NULL AND decided_by <> requested_by))
);
COMMENT ON TABLE finance.statement_voids IS
  'Two-person voids of wrong statements that no run posted (FINF-05, D16).';
COMMENT ON COLUMN finance.statement_voids.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.statement_voids.id IS 'class=internal';
COMMENT ON COLUMN finance.statement_voids.statement_id IS 'class=internal';
COMMENT ON COLUMN finance.statement_voids.reason_code IS 'class=internal';
COMMENT ON COLUMN finance.statement_voids.status IS 'class=internal';
COMMENT ON COLUMN finance.statement_voids.requested_by IS 'class=internal';
COMMENT ON COLUMN finance.statement_voids.requested_at IS 'class=internal';
COMMENT ON COLUMN finance.statement_voids.decided_by IS 'class=internal';
COMMENT ON COLUMN finance.statement_voids.decided_at IS 'class=internal';

-- At most one open void request per statement.
CREATE UNIQUE INDEX statement_voids_one_open
  ON finance.statement_voids (tenant_id, statement_id) WHERE status = 'requested';

CREATE TABLE finance.statement_lines (
  tenant_id uuid NOT NULL,
  statement_id uuid NOT NULL,
  line_no integer NOT NULL CONSTRAINT statement_lines_no_range CHECK (line_no BETWEEN 1 AND 5000),
  kind text NOT NULL CONSTRAINT statement_lines_kind_known
    CHECK (kind IN ('charge', 'refund', 'fee', 'payout', 'dispute')),
  provider_ref text NOT NULL CONSTRAINT statement_lines_ref_format
    CHECK (provider_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  -- Positive; the kind says which way the money moved: a charge adds to
  -- what the provider holds for the book, every other kind takes from it.
  amount_minor bigint NOT NULL CONSTRAINT statement_lines_amount_range
    CHECK (amount_minor > 0 AND amount_minor < 1000000000000000),
  currency text NOT NULL,
  booked_on date NOT NULL,
  PRIMARY KEY (tenant_id, statement_id, line_no),
  FOREIGN KEY (tenant_id, statement_id) REFERENCES finance.provider_statements (tenant_id, id),
  CONSTRAINT statement_lines_ref_once UNIQUE (tenant_id, statement_id, kind, provider_ref)
);
COMMENT ON TABLE finance.statement_lines IS
  'Lines of an imported provider statement; written only with the statement (FINF-05).';
COMMENT ON COLUMN finance.statement_lines.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.statement_lines.statement_id IS 'class=internal';
COMMENT ON COLUMN finance.statement_lines.line_no IS 'class=internal';
COMMENT ON COLUMN finance.statement_lines.kind IS 'class=internal';
COMMENT ON COLUMN finance.statement_lines.provider_ref IS 'class=internal';
COMMENT ON COLUMN finance.statement_lines.amount_minor IS 'class=confidential';
COMMENT ON COLUMN finance.statement_lines.currency IS 'class=internal';
COMMENT ON COLUMN finance.statement_lines.booked_on IS 'class=internal';

-- Relistings are looked up by kind and provider reference across statements.
CREATE INDEX statement_lines_ref_idx
  ON finance.statement_lines (tenant_id, kind, provider_ref);

-- ---------------------------------------------------------------------------
-- Runs, matches, items and adjustments
-- ---------------------------------------------------------------------------

CREATE TABLE finance.reconciliation_runs (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  statement_id uuid NOT NULL,
  provider_account_id uuid NOT NULL,
  currency text NOT NULL,
  status text NOT NULL DEFAULT 'proposed' CONSTRAINT reconciliation_runs_status_known
    CHECK (status IN ('proposed', 'superseded', 'posted', 'closed')),
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  approved_by uuid,
  approved_at timestamptz,
  closed_by uuid,
  closed_at timestamptz,
  -- Set by the guard when the run is posted: the provider clearing account
  -- through the statement's last day, and whether it failed to net to zero
  -- after a payout (the alert, FINF-05).
  clearing_balance_minor bigint,
  out_of_balance boolean,
  -- Matches and items are accepted only from the creating transaction.
  created_xid xid8 NOT NULL DEFAULT pg_catalog.pg_current_xact_id(),
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT reconciliation_runs_row_version_positive CHECK (row_version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, statement_id, provider_account_id, currency)
    REFERENCES finance.provider_statements (tenant_id, id, provider_account_id, currency),
  CONSTRAINT reconciliation_runs_statement_key UNIQUE (tenant_id, id, statement_id),
  -- Two people (D16): whoever posts or closes a run is never its requester;
  -- a NULL approver or closer fails.
  CONSTRAINT reconciliation_runs_two_people CHECK (
    status IN ('proposed', 'superseded')
    OR (approved_by IS NOT NULL AND approved_at IS NOT NULL AND approved_by <> requested_by
        AND clearing_balance_minor IS NOT NULL AND out_of_balance IS NOT NULL)),
  CONSTRAINT reconciliation_runs_closed_fields CHECK (
    (status = 'closed') = (closed_by IS NOT NULL)
    AND (status = 'closed') = (closed_at IS NOT NULL)
    AND (closed_by IS NULL OR closed_by <> requested_by))
);
COMMENT ON TABLE finance.reconciliation_runs IS
  'Reconciliation runs of a statement: proposed -> superseded, or posted by a second person -> closed (FINF-05, D16).';
COMMENT ON COLUMN finance.reconciliation_runs.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_runs.id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_runs.statement_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_runs.provider_account_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_runs.currency IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_runs.status IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_runs.requested_by IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_runs.requested_at IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_runs.approved_by IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_runs.approved_at IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_runs.closed_by IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_runs.closed_at IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_runs.clearing_balance_minor IS 'class=confidential';
COMMENT ON COLUMN finance.reconciliation_runs.out_of_balance IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_runs.created_xid IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_runs.row_version IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_runs.updated_at IS 'class=internal';

-- One live run per statement: at most one proposed, posted or closed.
CREATE UNIQUE INDEX reconciliation_runs_one_live
  ON finance.reconciliation_runs (tenant_id, statement_id) WHERE status <> 'superseded';
CREATE INDEX reconciliation_runs_account_idx
  ON finance.reconciliation_runs (tenant_id, provider_account_id, status);

CREATE TABLE finance.reconciliation_matches (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  run_id uuid NOT NULL,
  statement_id uuid NOT NULL,
  line_no integer NOT NULL,
  matched_type text NOT NULL CONSTRAINT reconciliation_matches_type_known
    CHECK (matched_type IN ('payment', 'fee', 'payout')),
  -- The payment a charge matches; fees and payouts are matched by their
  -- posting (journal entry source finance.reconciliation_match / this id).
  payment_id uuid,
  matched_by text NOT NULL DEFAULT 'rule' CONSTRAINT reconciliation_matches_by_known
    CHECK (matched_by = 'rule'),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id, statement_id)
    REFERENCES finance.reconciliation_runs (tenant_id, id, statement_id),
  FOREIGN KEY (tenant_id, statement_id, line_no)
    REFERENCES finance.statement_lines (tenant_id, statement_id, line_no),
  FOREIGN KEY (tenant_id, payment_id) REFERENCES finance.payments (tenant_id, id),
  CONSTRAINT reconciliation_matches_line_once UNIQUE (tenant_id, run_id, line_no),
  CONSTRAINT reconciliation_matches_payment_once UNIQUE (tenant_id, run_id, payment_id),
  CONSTRAINT reconciliation_matches_payment_fields
    CHECK ((matched_type = 'payment') = (payment_id IS NOT NULL))
);
COMMENT ON TABLE finance.reconciliation_matches IS
  'Statement lines matched by rule: a charge to its payment, a fee or payout to its posting (FINF-05).';
COMMENT ON COLUMN finance.reconciliation_matches.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_matches.id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_matches.run_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_matches.statement_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_matches.line_no IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_matches.matched_type IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_matches.payment_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_matches.matched_by IS 'class=internal';

CREATE INDEX reconciliation_matches_payment_idx
  ON finance.reconciliation_matches (tenant_id, payment_id);
CREATE INDEX reconciliation_matches_line_idx
  ON finance.reconciliation_matches (tenant_id, statement_id, line_no);

CREATE TABLE finance.reconciliation_items (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  run_id uuid NOT NULL,
  statement_id uuid NOT NULL,
  kind text NOT NULL CONSTRAINT reconciliation_items_kind_known CHECK (kind IN (
    'charge_not_found', 'charge_mismatch', 'charge_already_reconciled', 'line_unsupported',
    'line_already_reconciled', 'payment_not_on_statement', 'payment_recorded_late',
    'opening_payment')),
  -- The statement line, or the payment the statement does not show.
  line_no integer,
  payment_id uuid,
  -- What the difference does to the provider clearing account if the
  -- statement is right (+ the provider holds more than the ledger says).
  difference_minor bigint NOT NULL CONSTRAINT reconciliation_items_difference_range
    CHECK (abs(difference_minor) < 1000000000000000),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id, statement_id)
    REFERENCES finance.reconciliation_runs (tenant_id, id, statement_id),
  FOREIGN KEY (tenant_id, statement_id, line_no)
    REFERENCES finance.statement_lines (tenant_id, statement_id, line_no),
  FOREIGN KEY (tenant_id, payment_id) REFERENCES finance.payments (tenant_id, id),
  CONSTRAINT reconciliation_items_run_key UNIQUE (tenant_id, id, run_id),
  CONSTRAINT reconciliation_items_subject CHECK (
    (kind IN ('payment_not_on_statement', 'payment_recorded_late', 'opening_payment'))
      = (line_no IS NULL)
    AND (kind IN ('payment_not_on_statement', 'payment_recorded_late', 'opening_payment',
                  'charge_mismatch', 'charge_already_reconciled')) = (payment_id IS NOT NULL))
);
COMMENT ON TABLE finance.reconciliation_items IS
  'The unmatched queue of a run: lines without an exact match and payments missing from the statement (FINF-05).';
COMMENT ON COLUMN finance.reconciliation_items.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_items.id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_items.run_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_items.statement_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_items.kind IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_items.line_no IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_items.payment_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_items.difference_minor IS 'class=confidential';

CREATE INDEX reconciliation_items_run_idx ON finance.reconciliation_items (tenant_id, run_id, id);
CREATE INDEX reconciliation_items_line_idx
  ON finance.reconciliation_items (tenant_id, statement_id, line_no);
CREATE INDEX reconciliation_items_payment_idx
  ON finance.reconciliation_items (tenant_id, payment_id);

CREATE TABLE finance.reconciliation_adjustments (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  run_id uuid NOT NULL,
  -- The item it settles; NULL only for a correction of the run as a whole.
  item_id uuid,
  -- + Dr provider clearing / Cr reconciliation suspense; - the other way;
  -- 0 settles an item without money (a date difference), still by two people.
  amount_minor bigint NOT NULL CONSTRAINT reconciliation_adjustments_amount_range
    CHECK (abs(amount_minor) < 1000000000000000),
  currency text NOT NULL CONSTRAINT reconciliation_adjustments_currency_format
    CHECK (currency ~ '^[A-Z]{3}$'),
  -- A fixed code, never free text (it reaches the audit log, SEC-07).
  reason_code text NOT NULL CONSTRAINT reconciliation_adjustments_reason_known CHECK (reason_code IN (
    'unrecorded_payment', 'amount_difference', 'date_difference', 'missing_from_statement',
    'provider_refund', 'provider_dispute', 'provider_error', 'duplicate_listing', 'correction')),
  -- A reversal names the approved adjustment it reverses (corrections are
  -- reversals, D6); its posting is the ledger reversal of that one's.
  reverses_adjustment_id uuid,
  status text NOT NULL DEFAULT 'requested' CONSTRAINT reconciliation_adjustments_status_known
    CHECK (status IN ('requested', 'approved', 'rejected')),
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid,
  decided_at timestamptz,
  journal_entry_id uuid,
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT reconciliation_adjustments_row_version_positive CHECK (row_version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES finance.reconciliation_runs (tenant_id, id),
  FOREIGN KEY (tenant_id, item_id, run_id)
    REFERENCES finance.reconciliation_items (tenant_id, id, run_id),
  FOREIGN KEY (tenant_id, reverses_adjustment_id)
    REFERENCES finance.reconciliation_adjustments (tenant_id, id),
  FOREIGN KEY (tenant_id, journal_entry_id) REFERENCES finance.journal_entries (tenant_id, id),
  CONSTRAINT reconciliation_adjustments_one_entry UNIQUE (tenant_id, journal_entry_id),
  -- Two people (D16): the approver is never the requester; a NULL decider fails.
  CONSTRAINT reconciliation_adjustments_two_people CHECK (
    status = 'requested'
    OR (decided_by IS NOT NULL AND decided_at IS NOT NULL AND decided_by <> requested_by)),
  -- Posted only when approved with money.
  CONSTRAINT reconciliation_adjustments_entry_fields CHECK (
    (journal_entry_id IS NOT NULL) = (status = 'approved' AND amount_minor <> 0))
);
COMMENT ON TABLE finance.reconciliation_adjustments IS
  'Reconciliation adjustments: requested by one person, approved and posted by a second; reversed, never edited (FINF-05, D6, D16).';
COMMENT ON COLUMN finance.reconciliation_adjustments.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_adjustments.id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_adjustments.run_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_adjustments.item_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_adjustments.amount_minor IS 'class=confidential';
COMMENT ON COLUMN finance.reconciliation_adjustments.currency IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_adjustments.reason_code IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_adjustments.reverses_adjustment_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_adjustments.status IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_adjustments.requested_by IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_adjustments.requested_at IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_adjustments.decided_by IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_adjustments.decided_at IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_adjustments.journal_entry_id IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_adjustments.row_version IS 'class=internal';
COMMENT ON COLUMN finance.reconciliation_adjustments.updated_at IS 'class=internal';

-- One pending or approved reversal per adjustment; a rejected request
-- leaves the reversal open for a new one (task 32 security review).
CREATE UNIQUE INDEX reconciliation_adjustments_reversal_once
  ON finance.reconciliation_adjustments (tenant_id, reverses_adjustment_id)
  WHERE status <> 'rejected';
CREATE INDEX reconciliation_adjustments_run_idx
  ON finance.reconciliation_adjustments (tenant_id, run_id);
CREATE INDEX reconciliation_adjustments_item_idx
  ON finance.reconciliation_adjustments (tenant_id, item_id, run_id);

-- ---------------------------------------------------------------------------
-- Helpers (run as the caller, in its tenant scope)
-- ---------------------------------------------------------------------------

-- Every reconciliation write of one provider account runs one at a time
-- (advisory lock class 28, keyed by the account; apps/api AGENTS.md), so a
-- payment is never reconciled by two runs and a close sees a stable picture.
CREATE FUNCTION finance.lock_reconciliation(p_provider_account_id uuid) RETURNS void
  LANGUAGE sql
  VOLATILE
  SET search_path = pg_catalog, pg_temp
  RETURN pg_catalog.pg_advisory_xact_lock(73868528, pg_catalog.hashtext(p_provider_account_id::text));
COMMENT ON FUNCTION finance.lock_reconciliation(uuid) IS
  'Takes the transaction-level reconciliation lock of one provider account (advisory class 28).';
REVOKE ALL ON FUNCTION finance.lock_reconciliation(uuid) FROM PUBLIC;

-- The provider clearing account of a provider account through a statement's
-- last day (FINF-05): every posting on it, each dated by what it belongs to,
-- not by when it was written: a payment by its payment date (the provider's
-- capture day in the book's zone, task 31), a fee, payout or adjustment of a
-- run by its statement's last day, a reversal like the entry it reverses,
-- anything else by its accounting date. So a later statement's postings or
-- a payment captured after the period never change an earlier statement's
-- balance, and an adjustment approved weeks later still counts for the
-- statement it settles.
CREATE FUNCTION finance.clearing_balance_through(
  p_tenant_id uuid,
  p_provider_account_id uuid,
  p_through date
) RETURNS bigint
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT coalesce(sum(l.amount_minor), 0)::bigint
    FROM finance.provider_accounts pa
    JOIN finance.ledger_accounts la
      ON la.tenant_id = pa.tenant_id AND la.code = 'provider_clearing.' || pa.provider
     AND la.currency = pa.currency
    JOIN finance.journal_lines l ON l.tenant_id = la.tenant_id AND l.account_id = la.id
    JOIN finance.journal_entries e ON e.tenant_id = l.tenant_id AND e.id = l.entry_id
    LEFT JOIN finance.journal_entries o
      ON o.tenant_id = e.tenant_id AND o.id = e.reverses_entry_id
    CROSS JOIN LATERAL (
      SELECT CASE WHEN o.id IS NULL THEN e.source_type ELSE o.source_type END AS source_type,
             CASE WHEN o.id IS NULL THEN e.source_id ELSE o.source_id END AS source_id,
             CASE WHEN o.id IS NULL THEN e.kind ELSE o.kind END AS kind,
             CASE WHEN o.id IS NULL THEN e.effective_on ELSE o.effective_on END AS effective_on
    ) s
   WHERE pa.tenant_id = p_tenant_id AND pa.id = p_provider_account_id
     AND coalesce(
           CASE
             WHEN s.kind = 'payment' AND s.source_type = 'provider_event' THEN (
               SELECT p.payment_date FROM finance.payments p
                WHERE p.tenant_id = p_tenant_id AND p.provider_event_row_id = s.source_id
                  AND p.status = 'succeeded')
             WHEN s.source_type = 'finance.reconciliation_match' THEN (
               SELECT st.period_end FROM finance.reconciliation_matches m
                 JOIN finance.provider_statements st
                   ON st.tenant_id = m.tenant_id AND st.id = m.statement_id
                WHERE m.tenant_id = p_tenant_id AND m.id = s.source_id)
             WHEN s.source_type = 'finance.reconciliation_adjustment' THEN (
               SELECT st.period_end FROM finance.reconciliation_adjustments a
                 JOIN finance.reconciliation_runs r ON r.tenant_id = a.tenant_id AND r.id = a.run_id
                 JOIN finance.provider_statements st
                   ON st.tenant_id = r.tenant_id AND st.id = r.statement_id
                WHERE a.tenant_id = p_tenant_id AND a.id = s.source_id)
           END,
           s.effective_on) <= p_through
$fn$;
COMMENT ON FUNCTION finance.clearing_balance_through(uuid, uuid, date) IS
  'The provider clearing account through a statement''s last day, each posting dated by what it belongs to (FINF-05).';
REVOKE ALL ON FUNCTION finance.clearing_balance_through(uuid, uuid, date) FROM PUBLIC;

-- True while an item is not settled: no approved adjustment names it that a
-- later approved reversal has not undone.
CREATE FUNCTION finance.reconciliation_item_open(p_tenant_id uuid, p_item_id uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN NOT EXISTS (
    SELECT 1 FROM finance.reconciliation_adjustments a
     WHERE a.tenant_id = p_tenant_id AND a.item_id = p_item_id AND a.status = 'approved'
       AND a.reverses_adjustment_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM finance.reconciliation_adjustments r
          WHERE r.tenant_id = a.tenant_id AND r.reverses_adjustment_id = a.id
            AND r.status = 'approved'));
COMMENT ON FUNCTION finance.reconciliation_item_open(uuid, uuid) IS
  'True while a reconciliation item has no approved, unreversed adjustment (FINF-05).';
REVOKE ALL ON FUNCTION finance.reconciliation_item_open(uuid, uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Guards (every role, the table owner included; D6, D8, D16)
-- ---------------------------------------------------------------------------

-- Statements: imported by the acting person (a finance officer) into an
-- active provider account of the book, in its currency; times and the
-- importer come from the context.
CREATE FUNCTION finance.guard_provider_statement_insert() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  NEW.imported_by := finance.document_actor();
  PERFORM finance.lock_reconciliation(NEW.provider_account_id);
  PERFORM 1
    FROM finance.provider_accounts a
   WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.provider_account_id
     AND a.currency = NEW.currency AND a.status = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finance.statement_account_invalid: the provider account is not an active account of the book'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> 'active' OR NEW.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'finance.status_step_invalid: a statement starts active'
      USING ERRCODE = 'check_violation';
  END IF;
  -- One statement per day of a provider account: overlapping periods would
  -- let the same provider movement be imported, matched and posted twice
  -- (task 32 security review). Checked under the account's lock.
  IF EXISTS (SELECT 1 FROM finance.provider_statements s
              WHERE s.tenant_id = NEW.tenant_id
                AND s.provider_account_id = NEW.provider_account_id AND s.status = 'active'
                AND s.period_start <= NEW.period_end AND s.period_end >= NEW.period_start) THEN
    RAISE EXCEPTION 'finance.statement_period_overlap: another statement of the account covers these days'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Strict sequence (task 32; decision log 2026-12-23): an account's first
  -- statement starts on its approved opening cutoff, and every other one
  -- starts the day after an active statement of the account ends, so the
  -- statements are contiguous from the cutoff.
  IF finance.reconciliation_cutoff(NEW.tenant_id, NEW.provider_account_id) IS NULL THEN
    RAISE EXCEPTION 'finance.opening_cutoff_required: approve the account''s opening cutoff first'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.period_start <> finance.reconciliation_cutoff(NEW.tenant_id, NEW.provider_account_id)
     AND NOT EXISTS (SELECT 1 FROM finance.provider_statements s
                      WHERE s.tenant_id = NEW.tenant_id
                        AND s.provider_account_id = NEW.provider_account_id
                        AND s.status = 'active' AND s.period_end = NEW.period_start - 1) THEN
    RAISE EXCEPTION 'finance.statement_not_contiguous: a statement starts on the cutoff or the day after the previous one'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Reconciliation moves forward: days before a posted statement are never
  -- imported later (they could never post in order).
  IF EXISTS (SELECT 1 FROM finance.provider_statements s
               JOIN finance.reconciliation_runs r
                 ON r.tenant_id = s.tenant_id AND r.statement_id = s.id
              WHERE s.tenant_id = NEW.tenant_id
                AND s.provider_account_id = NEW.provider_account_id AND s.status = 'active'
                AND s.period_start > NEW.period_end AND r.status IN ('posted', 'closed')) THEN
    RAISE EXCEPTION 'finance.statement_out_of_order: a later statement of the account is already posted'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.imported_at := pg_catalog.now();
  NEW.created_xid := pg_catalog.pg_current_xact_id();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_provider_statement_insert() IS
  'BEFORE INSERT trigger: a statement of an active provider account, imported by the acting person, never overlapping another active one (FINF-05).';
REVOKE ALL ON FUNCTION finance.guard_provider_statement_insert() FROM PUBLIC;

-- Statements change only active -> voided, once a void of the statement is
-- approved in this transaction's view and no run has posted it; nothing
-- else ever changes and nothing is deleted.
CREATE FUNCTION finance.guard_provider_statement_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.immutable: provider statements are never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM finance.lock_reconciliation(OLD.provider_account_id);
  IF (NEW.tenant_id, NEW.id, NEW.provider_account_id, NEW.currency, NEW.statement_ref,
      NEW.period_start, NEW.period_end, NEW.format, NEW.file_id, NEW.file_sha256,
      NEW.line_count, NEW.imported_by, NEW.imported_at, NEW.created_xid)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.provider_account_id, OLD.currency, OLD.statement_ref,
      OLD.period_start, OLD.period_end, OLD.format, OLD.file_id, OLD.file_sha256,
      OLD.line_count, OLD.imported_by, OLD.imported_at, OLD.created_xid)
     OR NOT (OLD.status = 'active' AND NEW.status = 'voided') THEN
    RAISE EXCEPTION 'finance.status_step_invalid: a statement only moves active -> voided'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM finance.statement_voids v
                  WHERE v.tenant_id = OLD.tenant_id AND v.statement_id = OLD.id
                    AND v.status = 'approved')
     OR EXISTS (SELECT 1 FROM finance.reconciliation_runs r
                 WHERE r.tenant_id = OLD.tenant_id AND r.statement_id = OLD.id
                   AND r.status IN ('proposed', 'posted', 'closed')) THEN
    RAISE EXCEPTION 'finance.statement_not_voidable: only an approved void of a statement no run holds voids it'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.voided_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_provider_statement_change() IS
  'BEFORE UPDATE OR DELETE trigger: a statement only moves active -> voided after an approved void, with no live run (FINF-05, D16).';
REVOKE ALL ON FUNCTION finance.guard_provider_statement_change() FROM PUBLIC;

-- Voids: requested by the acting person for an active statement that no
-- posted or closed run holds; requested -> approved or rejected by a
-- second person who is neither the requester nor the statement's importer.
CREATE FUNCTION finance.guard_statement_void_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor uuid;
  v_statement record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.immutable: statement voids are never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := finance.document_actor();
  SELECT s.provider_account_id, s.imported_by, s.status INTO v_statement
    FROM finance.provider_statements s
   WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.statement_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finance.statement_not_found: no statement of the book has this id'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM finance.lock_reconciliation(v_statement.provider_account_id);
  -- A rejection always goes through, so a request is never stuck; a
  -- request or approval needs an active statement no run has posted.
  IF (TG_OP = 'INSERT' OR NEW.status = 'approved') AND (v_statement.status <> 'active' OR EXISTS (
       SELECT 1 FROM finance.reconciliation_runs r
        WHERE r.tenant_id = NEW.tenant_id AND r.statement_id = NEW.statement_id
          AND r.status IN ('posted', 'closed'))) THEN
    RAISE EXCEPTION 'finance.statement_not_voidable: the statement is voided or a run has posted it'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'requested' THEN
      RAISE EXCEPTION 'finance.status_step_invalid: a void starts as requested'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.requested_by := v_actor;
    NEW.requested_at := pg_catalog.now();
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'requested'
     OR (NEW.tenant_id, NEW.id, NEW.statement_id, NEW.reason_code, NEW.requested_by,
         NEW.requested_at)
        IS DISTINCT FROM
        (OLD.tenant_id, OLD.id, OLD.statement_id, OLD.reason_code, OLD.requested_by,
         OLD.requested_at)
     OR NEW.status NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'finance.status_step_invalid: a void keeps its terms and is approved or rejected once'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_actor = OLD.requested_by OR v_actor = v_statement.imported_by THEN
    RAISE EXCEPTION 'finance.self_approval: the requester or the importer cannot decide this void'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.decided_by := v_actor;
  NEW.decided_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_statement_void_change() IS
  'BEFORE trigger: statement voids requested for an unposted statement, decided by a second person, never the importer (FINF-05, D16).';
REVOKE ALL ON FUNCTION finance.guard_statement_void_change() FROM PUBLIC;

-- A cutoff is never later than the account's first succeeded payment (task
-- 32 domain review): the ledger's provider clearing then starts at zero on
-- the cutoff, so an opening item (a payment dated before it, recorded only
-- later) is settled by exactly its amount, and no account starts with a
-- history too large to reconcile.
CREATE FUNCTION finance.require_cutoff_before_payments(p_opening finance.reconciliation_openings)
  RETURNS void
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM finance.payments p
              WHERE p.tenant_id = p_opening.tenant_id
                AND p.provider_account_id = p_opening.provider_account_id
                AND p.status = 'succeeded' AND p.payment_date < p_opening.cutoff_date) THEN
    RAISE EXCEPTION 'finance.opening_cutoff_after_payments: the cutoff is later than the account''s first payment'
      USING ERRCODE = 'check_violation';
  END IF;
END
$fn$;
COMMENT ON FUNCTION finance.require_cutoff_before_payments(finance.reconciliation_openings) IS
  'Refuses an opening cutoff later than the account''s first succeeded payment (FINF-05).';
REVOKE ALL ON FUNCTION finance.require_cutoff_before_payments(finance.reconciliation_openings) FROM PUBLIC;

-- Opening cutoffs: requested by the acting person for an account that has
-- none approved and no statement yet; requested -> approved or rejected by
-- a second person; nothing else ever changes.
CREATE FUNCTION finance.guard_reconciliation_opening_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.immutable: opening cutoffs are never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := finance.document_actor();
  PERFORM finance.lock_reconciliation(NEW.provider_account_id);
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'requested'
       OR finance.reconciliation_cutoff(NEW.tenant_id, NEW.provider_account_id) IS NOT NULL
       OR EXISTS (SELECT 1 FROM finance.provider_statements s
                   WHERE s.tenant_id = NEW.tenant_id
                     AND s.provider_account_id = NEW.provider_account_id) THEN
      RAISE EXCEPTION 'finance.opening_cutoff_set: the account already has its opening cutoff'
        USING ERRCODE = 'check_violation';
    END IF;
    PERFORM finance.require_cutoff_before_payments(NEW);
    NEW.requested_by := v_actor;
    NEW.requested_at := pg_catalog.now();
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'requested'
     OR (NEW.tenant_id, NEW.id, NEW.provider_account_id, NEW.cutoff_date, NEW.requested_by,
         NEW.requested_at)
        IS DISTINCT FROM
        (OLD.tenant_id, OLD.id, OLD.provider_account_id, OLD.cutoff_date, OLD.requested_by,
         OLD.requested_at)
     OR NEW.status NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'finance.status_step_invalid: a cutoff keeps its terms and is approved or rejected once'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_actor = OLD.requested_by THEN
    RAISE EXCEPTION 'finance.self_approval: the requester cannot decide this cutoff'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status = 'approved' THEN
    PERFORM finance.require_cutoff_before_payments(NEW);
  END IF;
  NEW.decided_by := v_actor;
  NEW.decided_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_reconciliation_opening_change() IS
  'BEFORE trigger: an account''s opening cutoff, requested once before its first statement and decided by a second person (FINF-05, D16).';
REVOKE ALL ON FUNCTION finance.guard_reconciliation_opening_change() FROM PUBLIC;

-- Lines: only in the statement's creating transaction, in its currency and
-- within its days.
CREATE FUNCTION finance.guard_statement_line_insert() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_statement record;
BEGIN
  SELECT s.currency, s.period_start, s.period_end, s.created_xid INTO v_statement
    FROM finance.provider_statements s
   WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.statement_id;
  IF NOT FOUND OR v_statement.created_xid <> pg_catalog.pg_current_xact_id() THEN
    RAISE EXCEPTION 'finance.statement_sealed: lines are written only with their statement'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.currency <> v_statement.currency
     OR NEW.booked_on NOT BETWEEN v_statement.period_start AND v_statement.period_end THEN
    RAISE EXCEPTION 'finance.statement_line_invalid: a line is in the statement''s currency and days'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_statement_line_insert() IS
  'BEFORE INSERT trigger: statement lines only with their statement, in its currency and days (FINF-05).';
REVOKE ALL ON FUNCTION finance.guard_statement_line_insert() FROM PUBLIC;

-- True when every fee and payout match of the run has its posting: Dr the
-- provider fee expense or the payout bank account / Cr provider clearing of
-- exactly the line's amount, sourced from the match (D6).
CREATE FUNCTION finance.run_postings_valid(p_tenant_id uuid, p_run_id uuid, p_provider text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN NOT EXISTS (
    SELECT 1
      FROM finance.reconciliation_matches m
      JOIN finance.statement_lines l
        ON l.tenant_id = m.tenant_id AND l.statement_id = m.statement_id AND l.line_no = m.line_no
     WHERE m.tenant_id = p_tenant_id AND m.run_id = p_run_id
       AND m.matched_type IN ('fee', 'payout')
       AND NOT EXISTS (
         SELECT 1 FROM finance.journal_entries e
          WHERE e.tenant_id = m.tenant_id AND e.source_module = 'finance'
            AND e.source_type = 'finance.reconciliation_match' AND e.source_id = m.id
            AND e.kind = CASE m.matched_type WHEN 'fee' THEN 'adjustment' ELSE 'payout' END
            AND finance.two_line_entry_valid(
                  e.tenant_id, e.id,
                  CASE m.matched_type WHEN 'fee' THEN 'provider_fees.' || p_provider
                                      ELSE 'bank.payouts.' || p_provider END,
                  'provider_clearing.' || p_provider, l.amount_minor)));
COMMENT ON FUNCTION finance.run_postings_valid(uuid, uuid, text) IS
  'True when every fee and payout match of a run has its own posting against provider clearing (D6).';
REVOKE ALL ON FUNCTION finance.run_postings_valid(uuid, uuid, text) FROM PUBLIC;

-- Runs: proposed by the acting person; proposed -> superseded (a new run of
-- the statement), proposed -> posted by a second person (never the
-- requester or the statement's importer) once every fee and payout is
-- posted and no matched payment, fee or payout is reconciled by another
-- run; posted -> closed by a second person (never the requester or the
-- importer) once no item or adjustment is open and, when
-- the statement has a payout, provider clearing nets to zero through the
-- statement's last day. The guard sets the
-- clearing balance and the out-of-balance flag itself.
CREATE FUNCTION finance.guard_reconciliation_run_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor uuid;
  v_statement record;
  v_provider text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.immutable: reconciliation runs are never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := finance.document_actor();
  PERFORM finance.lock_reconciliation(NEW.provider_account_id);
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'proposed' THEN
      RAISE EXCEPTION 'finance.status_step_invalid: a run starts as proposed'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM finance.provider_statements s
                    WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.statement_id
                      AND s.status = 'active') THEN
      RAISE EXCEPTION 'finance.statement_voided: a voided statement is never reconciled'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Strict sequence: a run is proposed only for the account's first
    -- statement (on the cutoff) or when the previous statement's run is
    -- posted or closed, so two proposals never race (task 32 commit review).
    IF NOT EXISTS (
         SELECT 1 FROM finance.provider_statements s
          WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.statement_id
            AND (s.period_start = finance.reconciliation_cutoff(s.tenant_id, s.provider_account_id)
                 OR EXISTS (
                   SELECT 1 FROM finance.provider_statements p
                     JOIN finance.reconciliation_runs pr
                       ON pr.tenant_id = p.tenant_id AND pr.statement_id = p.id
                    WHERE p.tenant_id = s.tenant_id
                      AND p.provider_account_id = s.provider_account_id
                      AND p.status = 'active' AND p.period_end = s.period_start - 1
                      AND pr.status IN ('posted', 'closed')))) THEN
      RAISE EXCEPTION 'finance.statement_out_of_order: the previous statement of the account is not posted'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.requested_by := v_actor;
    NEW.requested_at := pg_catalog.now();
    NEW.approved_by := NULL;
    NEW.approved_at := NULL;
    NEW.closed_by := NULL;
    NEW.closed_at := NULL;
    NEW.clearing_balance_minor := NULL;
    NEW.out_of_balance := NULL;
    NEW.created_xid := pg_catalog.pg_current_xact_id();
    NEW.row_version := 1;
    NEW.updated_at := NEW.requested_at;
    RETURN NEW;
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.statement_id, NEW.provider_account_id, NEW.currency,
      NEW.requested_by, NEW.requested_at, NEW.created_xid)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.statement_id, OLD.provider_account_id, OLD.currency,
      OLD.requested_by, OLD.requested_at, OLD.created_xid) THEN
    RAISE EXCEPTION 'finance.immutable: only the status of a run changes'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT s.period_start, s.period_end, s.imported_by, s.status INTO v_statement
    FROM finance.provider_statements s
   WHERE s.tenant_id = OLD.tenant_id AND s.id = OLD.statement_id;
  SELECT a.provider INTO v_provider
    FROM finance.provider_accounts a
   WHERE a.tenant_id = OLD.tenant_id AND a.id = OLD.provider_account_id;
  IF OLD.status = 'proposed' AND NEW.status = 'superseded' THEN
    NEW.approved_by := NULL;
    NEW.approved_at := NULL;
    NEW.closed_by := NULL;
    NEW.closed_at := NULL;
    NEW.clearing_balance_minor := NULL;
    NEW.out_of_balance := NULL;
  ELSIF OLD.status = 'proposed' AND NEW.status = 'posted' THEN
    IF v_statement.status <> 'active' THEN
      RAISE EXCEPTION 'finance.statement_voided: a voided statement is never reconciled'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Statements of one account post in period order without gaps (task 32
    -- commit review): every earlier active statement is posted, the one
    -- before ends the day before this one starts, and no later one is
    -- posted. So each payment and listing is decided by one statement at a
    -- time, and the late-payment queue looks only at posted days.
    IF EXISTS (SELECT 1 FROM finance.provider_statements s
                 JOIN finance.reconciliation_runs r
                   ON r.tenant_id = s.tenant_id AND r.statement_id = s.id
                WHERE s.tenant_id = OLD.tenant_id
                  AND s.provider_account_id = OLD.provider_account_id
                  AND s.status = 'active' AND s.period_start > v_statement.period_end
                  AND r.status IN ('posted', 'closed'))
       OR (EXISTS (SELECT 1 FROM finance.provider_statements s
                    WHERE s.tenant_id = OLD.tenant_id
                      AND s.provider_account_id = OLD.provider_account_id
                      AND s.status = 'active' AND s.period_end < v_statement.period_start)
           AND NOT EXISTS (
             SELECT 1 FROM finance.provider_statements s
               JOIN finance.reconciliation_runs r
                 ON r.tenant_id = s.tenant_id AND r.statement_id = s.id
              WHERE s.tenant_id = OLD.tenant_id
                AND s.provider_account_id = OLD.provider_account_id
                AND s.status = 'active' AND s.period_end = v_statement.period_start - 1
                AND r.status IN ('posted', 'closed'))) THEN
      RAISE EXCEPTION 'finance.statement_out_of_order: statements of an account post in period order without gaps'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM finance.statement_voids v
                WHERE v.tenant_id = OLD.tenant_id AND v.statement_id = OLD.statement_id
                  AND v.status = 'requested') THEN
      RAISE EXCEPTION 'finance.statement_void_pending: decide the statement''s void first'
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_actor = OLD.requested_by OR v_actor = v_statement.imported_by THEN
      RAISE EXCEPTION 'finance.self_approval: the requester or the importer cannot post this run'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT finance.run_postings_valid(OLD.tenant_id, OLD.id, v_provider) THEN
      RAISE EXCEPTION 'finance.run_posting_mismatch: a fee or payout of the run is not posted'
        USING ERRCODE = 'check_violation';
    END IF;
    -- A payment is reconciled by one run only: matched, or held as an item,
    -- by one posted or closed run (task 32 domain review).
    IF EXISTS (
         SELECT 1
           FROM (SELECT m.payment_id FROM finance.reconciliation_matches m
                  WHERE m.tenant_id = OLD.tenant_id AND m.run_id = OLD.id
                    AND m.payment_id IS NOT NULL
                 UNION
                 SELECT i.payment_id FROM finance.reconciliation_items i
                  WHERE i.tenant_id = OLD.tenant_id AND i.run_id = OLD.id
                    AND i.payment_id IS NOT NULL
                    AND i.kind <> 'charge_already_reconciled') mine
           JOIN finance.reconciliation_runs r
             ON r.tenant_id = OLD.tenant_id AND r.id <> OLD.id
            AND r.status IN ('posted', 'closed')
          WHERE EXISTS (SELECT 1 FROM finance.reconciliation_matches o
                         WHERE o.tenant_id = r.tenant_id AND o.run_id = r.id
                           AND o.payment_id = mine.payment_id)
             OR EXISTS (SELECT 1 FROM finance.reconciliation_items o
                         WHERE o.tenant_id = r.tenant_id AND o.run_id = r.id
                           AND o.payment_id = mine.payment_id
                           AND o.kind <> 'charge_already_reconciled')) THEN
      RAISE EXCEPTION 'finance.payment_already_reconciled: a matched payment is reconciled by another run'
        USING ERRCODE = 'check_violation';
    END IF;
    -- A fee or payout is posted by one run only: the same kind and provider
    -- reference of the account already posted by another run is refused
    -- (task 32 security review).
    IF EXISTS (
         SELECT 1 FROM finance.reconciliation_matches m
           JOIN finance.statement_lines l
             ON l.tenant_id = m.tenant_id AND l.statement_id = m.statement_id
            AND l.line_no = m.line_no
           JOIN finance.statement_lines ol
             ON ol.tenant_id = l.tenant_id AND ol.kind = l.kind
            AND ol.provider_ref = l.provider_ref AND ol.statement_id <> l.statement_id
           JOIN finance.reconciliation_matches om
             ON om.tenant_id = ol.tenant_id AND om.statement_id = ol.statement_id
            AND om.line_no = ol.line_no
           JOIN finance.reconciliation_runs r ON r.tenant_id = om.tenant_id AND r.id = om.run_id
          WHERE m.tenant_id = OLD.tenant_id AND m.run_id = OLD.id
            AND m.matched_type IN ('fee', 'payout')
            AND r.provider_account_id = OLD.provider_account_id
            AND r.status IN ('posted', 'closed')) THEN
      RAISE EXCEPTION 'finance.line_already_reconciled: a fee or payout of the run is posted by another run'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.approved_by := v_actor;
    NEW.approved_at := pg_catalog.now();
    NEW.closed_by := NULL;
    NEW.closed_at := NULL;
    NEW.clearing_balance_minor :=
      finance.clearing_balance_through(OLD.tenant_id, OLD.provider_account_id,
                                       v_statement.period_end);
    -- The alert (FINF-05): after a payout the clearing account must net to
    -- zero.
    NEW.out_of_balance := NEW.clearing_balance_minor <> 0 AND EXISTS (
      SELECT 1 FROM finance.statement_lines l
       WHERE l.tenant_id = OLD.tenant_id AND l.statement_id = OLD.statement_id
         AND l.kind = 'payout');
  ELSIF OLD.status = 'posted' AND NEW.status = 'closed' THEN
    IF v_actor = OLD.requested_by OR v_actor = v_statement.imported_by THEN
      RAISE EXCEPTION 'finance.self_approval: the requester or the importer cannot close this run'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF EXISTS (SELECT 1 FROM finance.reconciliation_items i
                WHERE i.tenant_id = OLD.tenant_id AND i.run_id = OLD.id
                  AND finance.reconciliation_item_open(i.tenant_id, i.id))
       OR EXISTS (SELECT 1 FROM finance.reconciliation_adjustments a
                   WHERE a.tenant_id = OLD.tenant_id AND a.run_id = OLD.id
                     AND a.status = 'requested') THEN
      RAISE EXCEPTION 'finance.run_items_open: an item or adjustment of the run is still open'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Without a payout the provider still holds the money: the balance
    -- carries to the next statement, whose payout must net it to zero.
    IF finance.clearing_balance_through(OLD.tenant_id, OLD.provider_account_id,
                                        v_statement.period_end) <> 0
       AND EXISTS (SELECT 1 FROM finance.statement_lines l
                    WHERE l.tenant_id = OLD.tenant_id AND l.statement_id = OLD.statement_id
                      AND l.kind = 'payout') THEN
      RAISE EXCEPTION 'finance.clearing_not_zero: the provider clearing account does not net to zero'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.approved_by := OLD.approved_by;
    NEW.approved_at := OLD.approved_at;
    NEW.clearing_balance_minor := OLD.clearing_balance_minor;
    NEW.out_of_balance := OLD.out_of_balance;
    NEW.closed_by := v_actor;
    NEW.closed_at := pg_catalog.now();
  ELSE
    RAISE EXCEPTION 'finance.status_step_invalid: run % -> % is not allowed', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_reconciliation_run_change() IS
  'BEFORE trigger: run steps proposed -> superseded or posted (second person, postings checked) -> closed (second person, nothing open, clearing zero) (FINF-05, D16).';
REVOKE ALL ON FUNCTION finance.guard_reconciliation_run_change() FROM PUBLIC;

-- Matches: only in the run's creating transaction while it is proposed; a
-- charge matches its payment exactly (provider account, provider reference,
-- minor units, currency, payment date = the day the provider booked it); a
-- fee or payout line names its own kind.
CREATE FUNCTION finance.guard_reconciliation_match_insert() RETURNS trigger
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
  SELECT l.kind, l.provider_ref, l.amount_minor, l.currency, l.booked_on INTO v_line
    FROM finance.statement_lines l
   WHERE l.tenant_id = NEW.tenant_id AND l.statement_id = NEW.statement_id
     AND l.line_no = NEW.line_no;
  IF NEW.matched_type = 'payment' THEN
    IF v_line.kind <> 'charge' OR NOT EXISTS (
         SELECT 1 FROM finance.payments p
          WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.payment_id
            AND p.provider_account_id = v_run.provider_account_id AND p.status = 'succeeded'
            AND p.provider_payment_ref = v_line.provider_ref
            AND p.amount_minor = v_line.amount_minor AND p.currency = v_line.currency
            AND p.payment_date = v_line.booked_on) THEN
      RAISE EXCEPTION 'finance.match_inexact: a charge matches only its payment exactly'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF v_line.kind <> NEW.matched_type THEN
    RAISE EXCEPTION 'finance.match_inexact: the line is not of this kind'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.matched_by := 'rule';
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_reconciliation_match_insert() IS
  'BEFORE INSERT trigger: rule matches only with their run, a charge only to its exact payment (FINF-05).';
REVOKE ALL ON FUNCTION finance.guard_reconciliation_match_insert() FROM PUBLIC;

-- Items: only in the run's creating transaction while it is proposed.
CREATE FUNCTION finance.guard_reconciliation_item_insert() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM finance.reconciliation_runs r
                  WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.run_id
                    AND r.status = 'proposed'
                    AND r.created_xid = pg_catalog.pg_current_xact_id()) THEN
    RAISE EXCEPTION 'finance.run_sealed: items are written only with their run'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_reconciliation_item_insert() IS
  'BEFORE INSERT trigger: unmatched items only with their run (FINF-05).';
REVOKE ALL ON FUNCTION finance.guard_reconciliation_item_insert() FROM PUBLIC;

-- Adjustments: requested by the acting person on a posted run, in its
-- currency, for an open item of the run by exactly its difference (or the
-- run itself), or as the exact reversal of an approved adjustment of the
-- run; requested -> approved (by a second person who is neither the
-- requester nor the statement's importer, with its posting) or rejected; nothing else
-- ever changes, and nothing changes once the run is closed.
CREATE FUNCTION finance.guard_reconciliation_adjustment_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor uuid;
  v_run record;
  v_original record;
  v_provider text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.immutable: reconciliation adjustments are never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := finance.document_actor();
  SELECT r.status, r.currency, r.provider_account_id INTO v_run
    FROM finance.reconciliation_runs r
   WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.run_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finance.run_not_found: no run of the book has this id'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM finance.lock_reconciliation(v_run.provider_account_id);
  -- Re-read the status under the lock.
  SELECT r.status INTO v_run.status
    FROM finance.reconciliation_runs r
   WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.run_id;
  IF v_run.status <> 'posted' THEN
    RAISE EXCEPTION 'finance.run_not_posted: adjustments belong to a posted run that is not closed'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'requested' OR NEW.journal_entry_id IS NOT NULL THEN
      RAISE EXCEPTION 'finance.status_step_invalid: an adjustment starts as requested'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.currency <> v_run.currency THEN
      RAISE EXCEPTION 'finance.adjustment_invalid: an adjustment is in the run''s currency'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.reverses_adjustment_id IS NOT NULL THEN
      SELECT a.run_id, a.item_id, a.amount_minor, a.status, a.reverses_adjustment_id
        INTO v_original
        FROM finance.reconciliation_adjustments a
       WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.reverses_adjustment_id;
      IF NOT FOUND OR v_original.status <> 'approved' OR v_original.run_id <> NEW.run_id
         OR v_original.reverses_adjustment_id IS NOT NULL
         OR v_original.item_id IS DISTINCT FROM NEW.item_id
         OR NEW.amount_minor <> -v_original.amount_minor OR NEW.reason_code <> 'correction' THEN
        RAISE EXCEPTION 'finance.adjustment_invalid: a reversal undoes exactly one approved adjustment of the run'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF NEW.item_id IS NOT NULL
          AND (NOT finance.reconciliation_item_open(NEW.tenant_id, NEW.item_id)
               OR EXISTS (SELECT 1 FROM finance.reconciliation_adjustments a
                           WHERE a.tenant_id = NEW.tenant_id AND a.item_id = NEW.item_id
                             AND a.status = 'requested' AND a.reverses_adjustment_id IS NULL)) THEN
      RAISE EXCEPTION 'finance.item_not_open: the item is settled or already has a pending adjustment'
        USING ERRCODE = 'check_violation';
    END IF;
    -- An item is settled by exactly its difference, in one adjustment: no
    -- partial or arbitrary amounts (task 32 commit review).
    IF NEW.reverses_adjustment_id IS NULL AND NEW.item_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM finance.reconciliation_items i
          WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.item_id
            AND i.difference_minor = NEW.amount_minor) THEN
      RAISE EXCEPTION 'finance.adjustment_invalid: an item is settled by exactly its difference'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Zero settles only an item without a money difference (a date
    -- difference); every other difference goes through the ledger (D6;
    -- task 32 domain review).
    IF NEW.amount_minor = 0 AND NEW.reverses_adjustment_id IS NULL AND (
         NEW.item_id IS NULL OR NEW.reason_code NOT IN ('date_difference', 'duplicate_listing')
         OR NOT EXISTS (SELECT 1 FROM finance.reconciliation_items i
                         WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.item_id
                           AND i.difference_minor = 0)) THEN
      RAISE EXCEPTION 'finance.adjustment_invalid: only a date difference settles without money'
        USING ERRCODE = 'check_violation';
    END IF;
    -- A duplicate listing is one equal in minor units and currency to the
    -- latest line of the same kind and provider reference that a posted or
    -- closed run of another statement of the account already accounted for
    -- (a match or a line item; task 32 commit and domain reviews). The day
    -- always differs: statements of an account never overlap.
    IF NEW.reason_code = 'duplicate_listing' AND NEW.reverses_adjustment_id IS NULL
       AND (NEW.amount_minor <> 0 OR NOT EXISTS (
         SELECT 1
           FROM finance.reconciliation_items i
           JOIN finance.statement_lines l
             ON l.tenant_id = i.tenant_id AND l.statement_id = i.statement_id
            AND l.line_no = i.line_no
          CROSS JOIN LATERAL (
            SELECT ol.amount_minor, ol.currency
              FROM finance.statement_lines ol
              JOIN finance.reconciliation_runs r
                ON r.tenant_id = ol.tenant_id AND r.statement_id = ol.statement_id
               AND r.provider_account_id = v_run.provider_account_id
               AND r.status IN ('posted', 'closed')
             WHERE ol.tenant_id = l.tenant_id AND ol.statement_id <> l.statement_id
               AND ol.kind = l.kind AND ol.provider_ref = l.provider_ref
               AND (EXISTS (SELECT 1 FROM finance.reconciliation_matches om
                             WHERE om.tenant_id = r.tenant_id AND om.run_id = r.id
                               AND om.line_no = ol.line_no)
                    OR EXISTS (SELECT 1 FROM finance.reconciliation_items oi
                                WHERE oi.tenant_id = r.tenant_id AND oi.run_id = r.id
                                  AND oi.line_no = ol.line_no
                                  AND oi.kind IN ('charge_mismatch', 'charge_already_reconciled',
                                                  'line_already_reconciled')))
             ORDER BY ol.booked_on DESC, ol.line_no DESC
             LIMIT 1) latest
          WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.item_id
            AND i.kind IN ('charge_already_reconciled', 'line_already_reconciled')
            AND latest.amount_minor = l.amount_minor AND latest.currency = l.currency)) THEN
      RAISE EXCEPTION 'finance.adjustment_invalid: a duplicate listing equals an earlier listing'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.requested_by := v_actor;
    NEW.requested_at := pg_catalog.now();
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    NEW.row_version := 1;
    NEW.updated_at := NEW.requested_at;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'requested' THEN
    RAISE EXCEPTION 'finance.adjustment_decided: a decided adjustment never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.run_id, NEW.item_id, NEW.amount_minor, NEW.currency,
      NEW.reason_code, NEW.reverses_adjustment_id, NEW.requested_by, NEW.requested_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.run_id, OLD.item_id, OLD.amount_minor, OLD.currency,
      OLD.reason_code, OLD.reverses_adjustment_id, OLD.requested_by, OLD.requested_at)
     OR NEW.status NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'finance.status_step_invalid: an adjustment keeps its terms and is approved or rejected'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Neither the requester nor the statement's importer decides (D16; task
  -- 32 commit review), as for posting and closing the run.
  IF v_actor = OLD.requested_by OR EXISTS (
       SELECT 1 FROM finance.reconciliation_runs r
         JOIN finance.provider_statements s ON s.tenant_id = r.tenant_id AND s.id = r.statement_id
        WHERE r.tenant_id = OLD.tenant_id AND r.id = OLD.run_id AND s.imported_by = v_actor) THEN
    RAISE EXCEPTION 'finance.self_approval: the requester or the importer cannot decide this adjustment'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status = 'rejected' THEN
    IF NEW.journal_entry_id IS NOT NULL THEN
      RAISE EXCEPTION 'finance.adjustment_invalid: a rejected adjustment posts nothing'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF OLD.reverses_adjustment_id IS NULL AND OLD.item_id IS NOT NULL
       AND NOT finance.reconciliation_item_open(OLD.tenant_id, OLD.item_id) THEN
      RAISE EXCEPTION 'finance.item_not_open: the item is already settled'
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.amount_minor <> 0 THEN
      SELECT a.provider INTO v_provider
        FROM finance.provider_accounts a
       WHERE a.tenant_id = OLD.tenant_id AND a.id = v_run.provider_account_id;
      IF OLD.reverses_adjustment_id IS NOT NULL THEN
        -- The ledger reversal of the original adjustment's posting.
        IF NOT EXISTS (
             SELECT 1 FROM finance.journal_entries e
               JOIN finance.reconciliation_adjustments o
                 ON o.tenant_id = e.tenant_id AND o.id = OLD.reverses_adjustment_id
              WHERE e.tenant_id = OLD.tenant_id AND e.id = NEW.journal_entry_id
                AND e.kind = 'reversal' AND e.reverses_entry_id = o.journal_entry_id) THEN
          RAISE EXCEPTION 'finance.adjustment_posting_mismatch: the entry is not the reversal of the original posting'
            USING ERRCODE = 'check_violation';
        END IF;
      ELSIF NOT EXISTS (
              SELECT 1 FROM finance.journal_entries e
               WHERE e.tenant_id = OLD.tenant_id AND e.id = NEW.journal_entry_id
                 AND e.kind = 'adjustment' AND e.source_module = 'finance'
                 AND e.source_type = 'finance.reconciliation_adjustment' AND e.source_id = OLD.id)
            OR NOT finance.two_line_entry_valid(
                     OLD.tenant_id, NEW.journal_entry_id,
                     CASE WHEN OLD.amount_minor > 0 THEN 'provider_clearing.' || v_provider
                          ELSE 'reconciliation_suspense.' || v_provider END,
                     CASE WHEN OLD.amount_minor > 0 THEN 'reconciliation_suspense.' || v_provider
                          ELSE 'provider_clearing.' || v_provider END,
                     abs(OLD.amount_minor)) THEN
        RAISE EXCEPTION 'finance.adjustment_posting_mismatch: the entry is not this adjustment''s posting'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;
  NEW.decided_by := v_actor;
  NEW.decided_at := pg_catalog.now();
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := NEW.decided_at;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_reconciliation_adjustment_change() IS
  'BEFORE trigger: adjustments requested on a posted run, approved with their own posting or rejected by a second person (FINF-05, D6, D16).';
REVOKE ALL ON FUNCTION finance.guard_reconciliation_adjustment_change() FROM PUBLIC;

CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON finance.reconciliation_openings
  FOR EACH ROW EXECUTE FUNCTION finance.guard_reconciliation_opening_change();
CREATE TRIGGER refuse_tenant_key_change BEFORE UPDATE ON finance.reconciliation_openings
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.reconciliation_openings
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER guard_insert BEFORE INSERT ON finance.provider_statements
  FOR EACH ROW EXECUTE FUNCTION finance.guard_provider_statement_insert();
CREATE TRIGGER guard_change BEFORE UPDATE OR DELETE ON finance.provider_statements
  FOR EACH ROW EXECUTE FUNCTION finance.guard_provider_statement_change();
CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON finance.statement_voids
  FOR EACH ROW EXECUTE FUNCTION finance.guard_statement_void_change();
CREATE TRIGGER refuse_tenant_key_change BEFORE UPDATE ON finance.provider_statements
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER refuse_tenant_key_change BEFORE UPDATE ON finance.statement_voids
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER guard_insert BEFORE INSERT ON finance.statement_lines
  FOR EACH ROW EXECUTE FUNCTION finance.guard_statement_line_insert();
CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON finance.reconciliation_runs
  FOR EACH ROW EXECUTE FUNCTION finance.guard_reconciliation_run_change();
CREATE TRIGGER guard_insert BEFORE INSERT ON finance.reconciliation_matches
  FOR EACH ROW EXECUTE FUNCTION finance.guard_reconciliation_match_insert();
CREATE TRIGGER guard_insert BEFORE INSERT ON finance.reconciliation_items
  FOR EACH ROW EXECUTE FUNCTION finance.guard_reconciliation_item_insert();
CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON finance.reconciliation_adjustments
  FOR EACH ROW EXECUTE FUNCTION finance.guard_reconciliation_adjustment_change();
CREATE TRIGGER refuse_tenant_key_change BEFORE UPDATE ON finance.reconciliation_runs
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER refuse_tenant_key_change BEFORE UPDATE ON finance.reconciliation_adjustments
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

-- Facts that never change once written (D8).
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.statement_lines
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.reconciliation_matches
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.reconciliation_items
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
-- No TRUNCATE: it would erase money history.
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.provider_statements
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.statement_voids
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.statement_lines
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.reconciliation_runs
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.reconciliation_matches
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.reconciliation_items
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.reconciliation_adjustments
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- Row-level security (kind T, D2, D3)
-- ---------------------------------------------------------------------------

ALTER TABLE finance.provider_statements ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.provider_statements FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.reconciliation_openings ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.reconciliation_openings FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.statement_voids ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.statement_voids FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.statement_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.statement_lines FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.reconciliation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.reconciliation_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.reconciliation_matches ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.reconciliation_matches FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.reconciliation_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.reconciliation_items FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.reconciliation_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.reconciliation_adjustments FORCE ROW LEVEL SECURITY;

CREATE POLICY provider_statements_select ON finance.provider_statements FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY provider_statements_insert ON finance.provider_statements FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY provider_statements_update ON finance.provider_statements FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY reconciliation_openings_select ON finance.reconciliation_openings FOR SELECT
  TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY reconciliation_openings_insert ON finance.reconciliation_openings FOR INSERT
  TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY reconciliation_openings_update ON finance.reconciliation_openings FOR UPDATE
  TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY statement_voids_select ON finance.statement_voids FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY statement_voids_insert ON finance.statement_voids FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY statement_voids_update ON finance.statement_voids FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY statement_lines_select ON finance.statement_lines FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY statement_lines_insert ON finance.statement_lines FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY reconciliation_runs_select ON finance.reconciliation_runs FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY reconciliation_runs_insert ON finance.reconciliation_runs FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY reconciliation_runs_update ON finance.reconciliation_runs FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY reconciliation_matches_select ON finance.reconciliation_matches FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY reconciliation_matches_insert ON finance.reconciliation_matches FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY reconciliation_items_select ON finance.reconciliation_items FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY reconciliation_items_insert ON finance.reconciliation_items FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY reconciliation_adjustments_select ON finance.reconciliation_adjustments FOR SELECT
  TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY reconciliation_adjustments_insert ON finance.reconciliation_adjustments FOR INSERT
  TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY reconciliation_adjustments_update ON finance.reconciliation_adjustments FOR UPDATE
  TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON finance.provider_statements, finance.statement_voids,
  finance.reconciliation_openings, finance.statement_lines,
  finance.reconciliation_runs, finance.reconciliation_matches, finance.reconciliation_items,
  finance.reconciliation_adjustments
  TO app_api;
GRANT INSERT (tenant_id, provider_account_id, currency, statement_ref, period_start, period_end,
              format, file_id, file_sha256, line_count)
  ON finance.provider_statements TO app_api;
GRANT UPDATE (status) ON finance.provider_statements TO app_api;
GRANT INSERT (tenant_id, statement_id, reason_code) ON finance.statement_voids TO app_api;
GRANT INSERT (tenant_id, provider_account_id, cutoff_date)
  ON finance.reconciliation_openings TO app_api;
GRANT UPDATE (status) ON finance.reconciliation_openings TO app_api;
GRANT UPDATE (status) ON finance.statement_voids TO app_api;
GRANT INSERT (tenant_id, statement_id, line_no, kind, provider_ref, amount_minor, currency,
              booked_on)
  ON finance.statement_lines TO app_api;
GRANT INSERT (tenant_id, statement_id, provider_account_id, currency)
  ON finance.reconciliation_runs TO app_api;
GRANT UPDATE (status) ON finance.reconciliation_runs TO app_api;
GRANT INSERT (tenant_id, run_id, statement_id, line_no, matched_type, payment_id)
  ON finance.reconciliation_matches TO app_api;
GRANT INSERT (tenant_id, run_id, statement_id, kind, line_no, payment_id, difference_minor)
  ON finance.reconciliation_items TO app_api;
GRANT INSERT (tenant_id, run_id, item_id, amount_minor, currency, reason_code,
              reverses_adjustment_id)
  ON finance.reconciliation_adjustments TO app_api;
GRANT UPDATE (status, journal_entry_id) ON finance.reconciliation_adjustments TO app_api;
GRANT EXECUTE ON FUNCTION finance.lock_reconciliation(uuid),
  finance.require_cutoff_before_payments(finance.reconciliation_openings),
  finance.reconciliation_cutoff(uuid, uuid),
  finance.clearing_balance_through(uuid, uuid, date),
  finance.reconciliation_item_open(uuid, uuid),
  finance.run_postings_valid(uuid, uuid, text)
  TO app_api;
