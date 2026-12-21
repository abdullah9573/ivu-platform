-- The ledger core of the finance module (database design D5, D6, D8, D13;
-- data model 2.11, 2.18; CMS-FIN-02, FINF-04; Milestone 1 task 17).
--
-- finance.ledger_accounts            kind T: one currency per account, fixed.
-- finance.account_balances           kind T: posted balance and version of
--                                    the accounts that must not go negative
--                                    (enforce_balance), the one mutable
--                                    ledger table (D6).
-- finance.accounting_periods         kind T: open, closing, closed; no
--                                    posting outside an open period.
-- finance.journal_entries            kind T, append-only: one posting, with
--                                    UNIQUE (tenant_id, idempotency_key) and
--                                    the request hash (FINF-04).
-- finance.journal_lines              kind T, append-only: + debit / - credit
--                                    in minor units; added only in the
--                                    transaction that created the entry;
--                                    every entry balances per currency at
--                                    commit (deferred constraint trigger).
-- finance.account_balance_snapshots  kind T, append-only: closing balances
--                                    written when a period closes.
-- finance.document_series            kind T: gap-free document numbers
--                                    (invoices, credit notes; D13).
-- finance.status_history             kind T, append-only: the module's
--                                    business status timeline (D8, D9).
--
-- Money is a bigint number of minor units plus an ISO 4217 code (D5): no
-- floating point and no numeric amounts anywhere. Corrections are reversal
-- entries, never edits (AGENTS.md section 4). The only write path of the
-- ledger is the definer functions of the next migration, owned by the
-- NOLOGIN fn_finance_ledger; app roles read under RLS. The guards below
-- hold the rules for every role, the table owner included.
--
-- Every name is qualified; no search_path change. The trigger functions
-- that read other rows are definers owned by fn_finance_ledger (handed over
-- at the end of this file), so a check never depends on what the inserting
-- role may see: a hidden row could otherwise make a check pass.
--
-- Squawk: line numbers and row versions are small bounded counters, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow AUDIT_SCHEMA, GRANT, SECURITY_DEFINER, OWNER_TO -- reason: nothing here names the audit schema, but the gate reads the BEFORE UPDATE trigger clauses of a file whose functions SET search_path as unqualified DML; exact grants of the RLS manifest entries (app roles read, fn_finance_ledger writes through its functions, app_api and app_worker allocate document numbers); the ledger trigger functions that read rows are definers owned by the NOLOGIN fn_finance_ledger (D3)

COMMENT ON SCHEMA finance IS
  'Finance: tax reference data (D2 kind R), the ledger core (Milestone 1 task 17) and, later, fees, invoices and payments (T).';

-- ---------------------------------------------------------------------------
-- Accounts and enforced balances
-- ---------------------------------------------------------------------------

CREATE TABLE finance.ledger_accounts (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- A chart-of-accounts code such as `student_receivable` (a code, never a name).
  code text NOT NULL CONSTRAINT ledger_accounts_code_format
    CHECK (code ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
  -- A short label for finance staff. A person's account is linked by
  -- holder_id, never named after the person (threat model 3.1).
  name text NOT NULL CONSTRAINT ledger_accounts_name_shape
    CHECK (char_length(name) BETWEEN 1 AND 200 AND name !~ '[[:cntrl:]]'),
  type text NOT NULL CONSTRAINT ledger_accounts_type_known
    CHECK (type IN ('asset', 'liability', 'income', 'expense', 'equity')),
  -- Fixed for the life of the account (D6); checked against ref.currencies
  -- by finance.open_ledger_account() (no foreign key across schemas, D9).
  currency text NOT NULL CONSTRAINT ledger_accounts_currency_format
    CHECK (currency ~ '^[A-Z]{3}$'),
  holder_type text NOT NULL DEFAULT 'none' CONSTRAINT ledger_accounts_holder_type_known
    CHECK (holder_type IN ('none', 'student', 'tenant', 'provider')),
  -- Loose reference to the holder (a person, a tenant or a provider account).
  holder_id uuid,
  normal_side text NOT NULL CONSTRAINT ledger_accounts_normal_side_known
    CHECK (normal_side IN ('debit', 'credit')),
  -- True for accounts that must not go negative on their normal side
  -- (student credit, refund limits): they get an account_balances row (D6).
  enforce_balance boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CONSTRAINT ledger_accounts_status_known
    CHECK (status IN ('active', 'closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT ledger_accounts_holder_pair CHECK ((holder_type = 'none') = (holder_id IS NULL)),
  -- Lines point at (tenant_id, id, currency): a line can never post another
  -- currency to an account (D6).
  CONSTRAINT ledger_accounts_currency_key UNIQUE (tenant_id, id, currency),
  CONSTRAINT ledger_accounts_code_unique UNIQUE (tenant_id, code, currency)
);
COMMENT ON TABLE finance.ledger_accounts IS
  'Ledger accounts of one book (tenant); one fixed currency each (D6, data model 2.11).';
COMMENT ON COLUMN finance.ledger_accounts.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.ledger_accounts.id IS 'class=internal';
COMMENT ON COLUMN finance.ledger_accounts.code IS 'class=internal';
COMMENT ON COLUMN finance.ledger_accounts.name IS 'class=internal';
COMMENT ON COLUMN finance.ledger_accounts.type IS 'class=internal';
COMMENT ON COLUMN finance.ledger_accounts.currency IS 'class=internal';
COMMENT ON COLUMN finance.ledger_accounts.holder_type IS 'class=internal';
COMMENT ON COLUMN finance.ledger_accounts.holder_id IS 'class=confidential';
COMMENT ON COLUMN finance.ledger_accounts.normal_side IS 'class=internal';
COMMENT ON COLUMN finance.ledger_accounts.enforce_balance IS 'class=internal';
COMMENT ON COLUMN finance.ledger_accounts.status IS 'class=internal';
COMMENT ON COLUMN finance.ledger_accounts.created_at IS 'class=internal';

CREATE TABLE finance.account_balances (
  tenant_id uuid NOT NULL,
  account_id uuid NOT NULL,
  currency text NOT NULL,
  -- The balance on the account's normal side, in minor units: the limit
  -- that must not go negative (D6).
  posted_minor bigint NOT NULL DEFAULT 0
    CONSTRAINT account_balances_not_negative CHECK (posted_minor >= 0),
  -- Optimistic version: every posting moves it by exactly one (D6).
  version bigint NOT NULL DEFAULT 0 CONSTRAINT account_balances_version_range CHECK (version >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, account_id),
  FOREIGN KEY (tenant_id, account_id, currency)
    REFERENCES finance.ledger_accounts (tenant_id, id, currency)
);
COMMENT ON TABLE finance.account_balances IS
  'Posted balance and version of enforce_balance accounts; written only by the posting function (D6).';
COMMENT ON COLUMN finance.account_balances.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.account_balances.account_id IS 'class=internal';
COMMENT ON COLUMN finance.account_balances.currency IS 'class=internal';
COMMENT ON COLUMN finance.account_balances.posted_minor IS 'class=confidential';
COMMENT ON COLUMN finance.account_balances.version IS 'class=internal';
COMMENT ON COLUMN finance.account_balances.updated_at IS 'class=internal';

-- ---------------------------------------------------------------------------
-- Accounting periods
-- ---------------------------------------------------------------------------

CREATE TABLE finance.accounting_periods (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- Civil dates in the book's time zone (D7); both days belong to the period.
  period_start date NOT NULL,
  period_end date NOT NULL,
  status text NOT NULL DEFAULT 'open' CONSTRAINT accounting_periods_status_known
    CHECK (status IN ('open', 'closing', 'closed')),
  -- The person or service principal that closed it (loose reference).
  closed_by uuid,
  closed_at timestamptz,
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT accounting_periods_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT accounting_periods_dates CHECK (
    period_end >= period_start
    AND period_end < period_start + 366
    AND period_start >= DATE '2000-01-01' AND period_end < DATE '2200-01-01'),
  CONSTRAINT accounting_periods_closed_fields CHECK ((status = 'closed') = (closed_at IS NOT NULL)),
  -- One period per book on any day (D7).
  CONSTRAINT accounting_periods_no_overlap EXCLUDE USING gist (
    tenant_id WITH =, daterange(period_start, period_end, '[]') WITH &&)
);
COMMENT ON TABLE finance.accounting_periods IS
  'Accounting periods per book: open, closing, closed. Posting needs an open period (D6).';
COMMENT ON COLUMN finance.accounting_periods.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.accounting_periods.id IS 'class=internal';
COMMENT ON COLUMN finance.accounting_periods.period_start IS 'class=internal';
COMMENT ON COLUMN finance.accounting_periods.period_end IS 'class=internal';
COMMENT ON COLUMN finance.accounting_periods.status IS 'class=internal';
COMMENT ON COLUMN finance.accounting_periods.closed_by IS 'class=internal';
COMMENT ON COLUMN finance.accounting_periods.closed_at IS 'class=internal';
COMMENT ON COLUMN finance.accounting_periods.row_version IS 'class=internal';
COMMENT ON COLUMN finance.accounting_periods.created_at IS 'class=internal';
COMMENT ON COLUMN finance.accounting_periods.updated_at IS 'class=internal';

-- ---------------------------------------------------------------------------
-- Journal entries and lines (append-only)
-- ---------------------------------------------------------------------------

CREATE TABLE finance.journal_entries (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  period_id uuid NOT NULL,
  -- The accounting date (D6 "two dates"); recorded_at is when we wrote it.
  effective_on date NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL CONSTRAINT journal_entries_kind_known CHECK (kind IN (
    'invoice', 'payment', 'allocation', 'refund', 'dispute', 'credit_note',
    'revenue_recognition', 'settlement', 'fx', 'payout', 'adjustment', 'reversal')),
  -- A short label for finance staff; never personal data (codes and IDs
  -- identify the source).
  description text CONSTRAINT journal_entries_description_shape
    CHECK (char_length(description) BETWEEN 1 AND 500 AND description !~ '[[:cntrl:]]'),
  -- Why a reversal was posted (required for reversals).
  reason_code text CONSTRAINT journal_entries_reason_code_format
    CHECK (reason_code ~ '^[a-z0-9][a-z0-9_.:-]{0,63}$'),
  -- What the entry records, for example finance / finance.invoice / its id
  -- (loose; the posting module validates it, D9).
  source_module text CONSTRAINT journal_entries_source_module_format
    CHECK (source_module ~ '^[a-z][a-z0-9_]{0,31}$'),
  source_type text CONSTRAINT journal_entries_source_type_format
    CHECK (source_type ~ '^[a-z][a-z0-9_.]{0,63}$'),
  source_id uuid,
  -- The caller's retry key (FINF-04): the same key returns the same entry.
  idempotency_key text NOT NULL CONSTRAINT journal_entries_key_format
    CHECK (idempotency_key ~ '^[A-Za-z0-9_.:-]{8,128}$'),
  -- SHA-256 of the canonical request; the same key with another request is refused.
  request_hash bytea NOT NULL
    CONSTRAINT journal_entries_hash_size CHECK (pg_catalog.length(request_hash) = 32),
  reverses_entry_id uuid,
  -- The transaction that created the entry: lines are accepted only from it (D6).
  created_xid xid8 NOT NULL DEFAULT pg_catalog.pg_current_xact_id(),
  posted_by_type text NOT NULL CONSTRAINT journal_entries_posted_by_type_known
    CHECK (posted_by_type IN ('person', 'service', 'system')),
  posted_by uuid,
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT journal_entries_key_unique UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, period_id) REFERENCES finance.accounting_periods (tenant_id, id),
  FOREIGN KEY (tenant_id, reverses_entry_id) REFERENCES finance.journal_entries (tenant_id, id),
  CONSTRAINT journal_entries_reversal_fields CHECK (
    (kind = 'reversal') = (reverses_entry_id IS NOT NULL)
    AND (kind <> 'reversal' OR reason_code IS NOT NULL)),
  CONSTRAINT journal_entries_source_fields CHECK (
    (source_type IS NULL) = (source_id IS NULL)
    AND (source_type IS NULL OR source_module IS NOT NULL)),
  CONSTRAINT journal_entries_effective_range
    CHECK (effective_on >= DATE '2000-01-01' AND effective_on < DATE '2200-01-01'),
  CONSTRAINT journal_entries_posted_by_present
    CHECK ((posted_by_type = 'system') = (posted_by IS NULL))
);
COMMENT ON TABLE finance.journal_entries IS
  'Append-only journal entries; sealed at commit; corrections are reversal entries (D6, D8).';
COMMENT ON COLUMN finance.journal_entries.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.journal_entries.id IS 'class=internal';
COMMENT ON COLUMN finance.journal_entries.period_id IS 'class=internal';
COMMENT ON COLUMN finance.journal_entries.effective_on IS 'class=confidential';
COMMENT ON COLUMN finance.journal_entries.recorded_at IS 'class=internal';
COMMENT ON COLUMN finance.journal_entries.kind IS 'class=confidential';
COMMENT ON COLUMN finance.journal_entries.description IS 'class=confidential';
COMMENT ON COLUMN finance.journal_entries.reason_code IS 'class=confidential';
COMMENT ON COLUMN finance.journal_entries.source_module IS 'class=internal';
COMMENT ON COLUMN finance.journal_entries.source_type IS 'class=internal';
COMMENT ON COLUMN finance.journal_entries.source_id IS 'class=internal';
COMMENT ON COLUMN finance.journal_entries.idempotency_key IS 'class=internal';
COMMENT ON COLUMN finance.journal_entries.request_hash IS 'class=internal';
COMMENT ON COLUMN finance.journal_entries.reverses_entry_id IS 'class=internal';
COMMENT ON COLUMN finance.journal_entries.created_xid IS 'class=internal';
COMMENT ON COLUMN finance.journal_entries.posted_by_type IS 'class=internal';
COMMENT ON COLUMN finance.journal_entries.posted_by IS 'class=internal';

-- An entry is reversed at most once (a second correction is a new entry).
CREATE UNIQUE INDEX journal_entries_one_reversal
  ON finance.journal_entries (tenant_id, reverses_entry_id) WHERE reverses_entry_id IS NOT NULL;
-- The period foreign key, and the entries up to a period at close (D19).
CREATE INDEX journal_entries_period_idx ON finance.journal_entries (tenant_id, period_id);

CREATE TABLE finance.journal_lines (
  tenant_id uuid NOT NULL,
  entry_id uuid NOT NULL,
  line_no integer NOT NULL CONSTRAINT journal_lines_line_no_range CHECK (line_no BETWEEN 1 AND 500),
  account_id uuid NOT NULL,
  currency text NOT NULL,
  -- Minor units: + debit, - credit (D5, D6). Bounded well inside bigint so
  -- sums of many lines stay exact.
  amount_minor bigint NOT NULL CONSTRAINT journal_lines_amount_range CHECK (
    amount_minor <> 0
    AND amount_minor > -1000000000000000000 AND amount_minor < 1000000000000000000),
  -- The enforced balance version this line produced (D6); NULL for other accounts.
  account_version bigint,
  memo_code text CONSTRAINT journal_lines_memo_code_format
    CHECK (memo_code ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
  PRIMARY KEY (tenant_id, entry_id, line_no),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES finance.journal_entries (tenant_id, id),
  -- The line's currency must be the account's currency (D6).
  FOREIGN KEY (tenant_id, account_id, currency)
    REFERENCES finance.ledger_accounts (tenant_id, id, currency)
);
COMMENT ON TABLE finance.journal_lines IS
  'Append-only journal lines in minor units (+ debit, - credit); balanced per currency at commit (D6).';
COMMENT ON COLUMN finance.journal_lines.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.journal_lines.entry_id IS 'class=internal';
COMMENT ON COLUMN finance.journal_lines.line_no IS 'class=internal';
COMMENT ON COLUMN finance.journal_lines.account_id IS 'class=internal';
COMMENT ON COLUMN finance.journal_lines.currency IS 'class=internal';
COMMENT ON COLUMN finance.journal_lines.amount_minor IS 'class=confidential';
COMMENT ON COLUMN finance.journal_lines.account_version IS 'class=internal';
COMMENT ON COLUMN finance.journal_lines.memo_code IS 'class=internal';

-- Account statements and balances read lines by account (data model 2.11).
CREATE INDEX journal_lines_account_idx ON finance.journal_lines (tenant_id, account_id, entry_id);

CREATE TABLE finance.account_balance_snapshots (
  tenant_id uuid NOT NULL,
  account_id uuid NOT NULL,
  period_id uuid NOT NULL,
  currency text NOT NULL,
  -- Sum of every line up to the period's last day (+ debit, - credit).
  closing_minor bigint NOT NULL,
  computed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, account_id, period_id),
  FOREIGN KEY (tenant_id, account_id, currency)
    REFERENCES finance.ledger_accounts (tenant_id, id, currency),
  FOREIGN KEY (tenant_id, period_id) REFERENCES finance.accounting_periods (tenant_id, id)
);
COMMENT ON TABLE finance.account_balance_snapshots IS
  'Closing balances written when a period closes (D6); append-only.';
COMMENT ON COLUMN finance.account_balance_snapshots.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.account_balance_snapshots.account_id IS 'class=internal';
COMMENT ON COLUMN finance.account_balance_snapshots.period_id IS 'class=internal';
COMMENT ON COLUMN finance.account_balance_snapshots.currency IS 'class=internal';
COMMENT ON COLUMN finance.account_balance_snapshots.closing_minor IS 'class=confidential';
COMMENT ON COLUMN finance.account_balance_snapshots.computed_at IS 'class=internal';

CREATE INDEX account_balance_snapshots_period_idx
  ON finance.account_balance_snapshots (tenant_id, period_id);

-- ---------------------------------------------------------------------------
-- Document numbers (gap-free, D13)
-- ---------------------------------------------------------------------------

CREATE TABLE finance.document_series (
  tenant_id uuid NOT NULL,
  -- invoice, credit_note, or a jurisdiction-specific series.
  series_code text NOT NULL CONSTRAINT document_series_code_format
    CHECK (series_code ~ '^[a-z][a-z0-9_]{0,31}$'),
  period_year integer NOT NULL
    CONSTRAINT document_series_year_range CHECK (period_year BETWEEN 2000 AND 2199),
  -- The next number to hand out. A number is allocated at issue, as the
  -- last statement before commit (UPDATE ... RETURNING): the row lock
  -- serialises issuing, and a rolled-back transaction leaves no gap (D13).
  next_value bigint NOT NULL CONSTRAINT document_series_next_value_range CHECK (next_value >= 2),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, series_code, period_year)
);
COMMENT ON TABLE finance.document_series IS
  'Gap-free document number series per book, series and year (D13); a value only moves up by one.';
COMMENT ON COLUMN finance.document_series.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.document_series.series_code IS 'class=internal';
COMMENT ON COLUMN finance.document_series.period_year IS 'class=internal';
COMMENT ON COLUMN finance.document_series.next_value IS 'class=internal';
COMMENT ON COLUMN finance.document_series.created_at IS 'class=internal';
COMMENT ON COLUMN finance.document_series.updated_at IS 'class=internal';

-- ---------------------------------------------------------------------------
-- Status history (append-only, D8, D9)
-- ---------------------------------------------------------------------------

CREATE TABLE finance.status_history (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  from_status text,
  to_status text NOT NULL,
  effective_at timestamptz NOT NULL,
  reason_code text,
  reason text,
  actor_type text NOT NULL,
  actor_id uuid,
  correlation_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT status_history_entity_type_format CHECK (entity_type ~ '^[a-z][a-z0-9_.]{0,63}$'),
  CONSTRAINT status_history_from_status_format CHECK (from_status ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT status_history_to_status_format CHECK (to_status ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT status_history_status_changes CHECK (from_status IS DISTINCT FROM to_status),
  CONSTRAINT status_history_effective_at_range CHECK (
    pg_catalog.isfinite(effective_at)
    AND effective_at BETWEEN '2000-01-01T00:00:00Z' AND '2200-01-01T00:00:00Z'),
  CONSTRAINT status_history_reason_code_format CHECK (reason_code ~ '^[a-z0-9][a-z0-9_.:-]{0,63}$'),
  CONSTRAINT status_history_reason_shape
    CHECK (char_length(reason) BETWEEN 1 AND 1000 AND reason !~ '[[:cntrl:]]'),
  CONSTRAINT status_history_actor_type_known
    CHECK (actor_type IN ('person', 'service', 'agent', 'system')),
  CONSTRAINT status_history_actor_id_present CHECK (actor_type = 'system' OR actor_id IS NOT NULL)
);
COMMENT ON TABLE finance.status_history IS
  'Append-only business status timeline of finance entities (D8, D9); security events go to the audit log.';
COMMENT ON COLUMN finance.status_history.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.status_history.id IS 'class=internal';
COMMENT ON COLUMN finance.status_history.entity_type IS 'class=internal';
COMMENT ON COLUMN finance.status_history.entity_id IS 'class=internal';
COMMENT ON COLUMN finance.status_history.from_status IS 'class=internal';
COMMENT ON COLUMN finance.status_history.to_status IS 'class=internal';
COMMENT ON COLUMN finance.status_history.effective_at IS 'class=internal';
COMMENT ON COLUMN finance.status_history.reason_code IS 'class=internal';
COMMENT ON COLUMN finance.status_history.reason IS 'class=confidential; free text written by staff';
COMMENT ON COLUMN finance.status_history.actor_type IS 'class=internal';
COMMENT ON COLUMN finance.status_history.actor_id IS 'class=internal';
COMMENT ON COLUMN finance.status_history.correlation_id IS 'class=internal';
COMMENT ON COLUMN finance.status_history.created_at IS 'class=internal';

CREATE INDEX status_history_entity_idx
  ON finance.status_history (tenant_id, entity_type, entity_id, effective_at);

-- ---------------------------------------------------------------------------
-- Guards: what may change, for every role (D6, D8)
-- ---------------------------------------------------------------------------

-- An account is never deleted, and only its status may change (active to
-- closed): the currency and the holder are fixed (D6).
CREATE FUNCTION finance.guard_ledger_account_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.ledger_immutable: a ledger account is never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.code, NEW.name, NEW.type, NEW.currency, NEW.holder_type,
      NEW.holder_id, NEW.normal_side, NEW.enforce_balance, NEW.created_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.code, OLD.name, OLD.type, OLD.currency, OLD.holder_type,
      OLD.holder_id, OLD.normal_side, OLD.enforce_balance, OLD.created_at)
     OR (NEW.status IS DISTINCT FROM OLD.status
         AND NOT (OLD.status = 'active' AND NEW.status = 'closed')) THEN
    RAISE EXCEPTION 'finance.ledger_immutable: only an active account may be closed'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_ledger_account_change() IS
  'BEFORE UPDATE OR DELETE trigger: accounts are never deleted; only active -> closed (D6).';
REVOKE ALL ON FUNCTION finance.guard_ledger_account_change() FROM PUBLIC;

-- A balance row is never deleted; a posting moves its version by exactly
-- one and changes nothing but the balance (D6).
CREATE FUNCTION finance.guard_account_balance_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.ledger_immutable: a balance row is never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.tenant_id, NEW.account_id, NEW.currency) IS DISTINCT FROM
     (OLD.tenant_id, OLD.account_id, OLD.currency)
     OR NEW.version IS DISTINCT FROM OLD.version + 1 THEN
    RAISE EXCEPTION 'finance.balance_version: each posting moves the version by one'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_account_balance_change() IS
  'BEFORE UPDATE OR DELETE trigger: balance rows stay; each change moves the version by one (D6).';
REVOKE ALL ON FUNCTION finance.guard_account_balance_change() FROM PUBLIC;

-- A period is never deleted; its dates never change; its status moves only
-- open -> closing -> closed (or closing back to open); closed is final, so
-- a correction posts in the current open period (D6).
CREATE FUNCTION finance.guard_accounting_period_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.ledger_immutable: an accounting period is never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.period_start, NEW.period_end, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.id, OLD.period_start, OLD.period_end, OLD.created_at) THEN
    RAISE EXCEPTION 'finance.ledger_immutable: the dates of a period never change'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'open' AND NEW.status = 'closing')
    OR (OLD.status = 'closing' AND NEW.status IN ('open', 'closed'))) THEN
    RAISE EXCEPTION 'finance.period_transition: % -> % is not allowed', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_accounting_period_change() IS
  'BEFORE UPDATE OR DELETE trigger: fixed dates; open -> closing -> closed, closing -> open (D6).';
REVOKE ALL ON FUNCTION finance.guard_accounting_period_change() FROM PUBLIC;

-- A series starts at 2 (number 1 handed out by the insert) and only moves
-- up by one; it is never deleted, so no number is ever handed out twice (D13).
CREATE FUNCTION finance.guard_document_series_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.next_value <> 2 THEN
      RAISE EXCEPTION 'finance.series_start: a series starts by handing out number 1'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.ledger_immutable: a document series is never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.tenant_id, NEW.series_code, NEW.period_year, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.series_code, OLD.period_year, OLD.created_at)
     OR NEW.next_value IS DISTINCT FROM OLD.next_value + 1 THEN
    RAISE EXCEPTION 'finance.series_step: a series only moves up by one'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_document_series_change() IS
  'BEFORE INSERT OR UPDATE OR DELETE trigger: gap-free series start at 1 and move up by one (D13).';
REVOKE ALL ON FUNCTION finance.guard_document_series_change() FROM PUBLIC;

-- A new entry must name an open period that contains its date, locked
-- FOR SHARE until commit so a concurrent close waits for this posting (and
-- a posting after a close sees it closed), and must not be dated on or
-- before the end of any closed period of the book. created_xid is the inserting
-- transaction, never a forged value (D6, D12 rule on insert-time columns).
-- A definer, so the period is read whatever the inserting role may see;
-- it fails closed when the period cannot be read.
CREATE FUNCTION finance.check_journal_entry_insert() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_status text;
  v_start date;
  v_end date;
BEGIN
  IF NEW.created_xid IS DISTINCT FROM pg_catalog.pg_current_xact_id() THEN
    RAISE EXCEPTION 'finance.entry_forged: created_xid is set only by its default'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT p.status, p.period_start, p.period_end INTO v_status, v_start, v_end
    FROM finance.accounting_periods p
   WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.period_id
     FOR SHARE;
  IF v_status IS DISTINCT FROM 'open'
     OR NEW.effective_on NOT BETWEEN v_start AND v_end THEN
    RAISE EXCEPTION 'finance.period_not_open: no open period holds this date'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Nothing is ever dated on or before the end of a closed period, even
  -- in a period that should not exist there (task 17 review B1).
  IF EXISTS (SELECT 1 FROM finance.accounting_periods p
              WHERE p.tenant_id = NEW.tenant_id AND p.status = 'closed'
                AND p.period_end >= NEW.effective_on) THEN
    RAISE EXCEPTION 'finance.date_in_closed_time: the date is on or before a closed period''s end'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.check_journal_entry_insert() IS
  'BEFORE INSERT trigger on journal entries: an open period that holds the date, locked until commit (D6).';
REVOKE ALL ON FUNCTION finance.check_journal_entry_insert() FROM PUBLIC;

-- Lines are accepted only from the transaction that created the entry, so
-- a committed entry is sealed (D6). Fails closed when the entry cannot be read.
CREATE FUNCTION finance.lines_same_tx() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_xid xid8;
BEGIN
  SELECT e.created_xid INTO v_xid
    FROM finance.journal_entries e
   WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.entry_id;
  IF v_xid IS DISTINCT FROM pg_catalog.pg_current_xact_id() THEN
    RAISE EXCEPTION 'finance.entry_sealed: lines are added only in the transaction that created the entry'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.lines_same_tx() IS
  'BEFORE INSERT trigger on journal lines: only the creating transaction adds lines (D6).';
REVOKE ALL ON FUNCTION finance.lines_same_tx() FROM PUBLIC;

-- At commit: the entry of this line balances per currency (D6). It must
-- see the line itself, so a check that cannot see the rows fails instead
-- of passing.
CREATE FUNCTION finance.entry_balanced() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM finance.journal_lines l
                  WHERE l.tenant_id = NEW.tenant_id AND l.entry_id = NEW.entry_id
                    AND l.line_no = NEW.line_no) THEN
    RAISE EXCEPTION 'finance.entry_unverifiable: the balance check cannot read the entry'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM finance.journal_lines l
              WHERE l.tenant_id = NEW.tenant_id AND l.entry_id = NEW.entry_id
              GROUP BY l.currency HAVING sum(l.amount_minor) <> 0) THEN
    RAISE EXCEPTION 'finance.entry_unbalanced: a journal entry must balance per currency'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION finance.entry_balanced() IS
  'Deferred constraint trigger on journal lines: each entry balances per currency at commit (D6).';
REVOKE ALL ON FUNCTION finance.entry_balanced() FROM PUBLIC;

-- At commit: every entry has at least two lines (an empty entry would
-- "balance" and still say nothing).
CREATE FUNCTION finance.entry_has_lines() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF (SELECT count(*) FROM finance.journal_lines l
       WHERE l.tenant_id = NEW.tenant_id AND l.entry_id = NEW.id) < 2 THEN
    RAISE EXCEPTION 'finance.entry_too_short: a journal entry needs at least two lines'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION finance.entry_has_lines() IS
  'Deferred constraint trigger on journal entries: at least two lines at commit (D6).';
REVOKE ALL ON FUNCTION finance.entry_has_lines() FROM PUBLIC;

CREATE TRIGGER guard_change BEFORE UPDATE OR DELETE ON finance.ledger_accounts
  FOR EACH ROW EXECUTE FUNCTION finance.guard_ledger_account_change();
CREATE TRIGGER guard_change BEFORE UPDATE OR DELETE ON finance.account_balances
  FOR EACH ROW EXECUTE FUNCTION finance.guard_account_balance_change();
CREATE TRIGGER guard_change BEFORE UPDATE OR DELETE ON finance.accounting_periods
  FOR EACH ROW EXECUTE FUNCTION finance.guard_accounting_period_change();
CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON finance.document_series
  FOR EACH ROW EXECUTE FUNCTION finance.guard_document_series_change();

CREATE TRIGGER check_insert BEFORE INSERT ON finance.journal_entries
  FOR EACH ROW EXECUTE FUNCTION finance.check_journal_entry_insert();
CREATE CONSTRAINT TRIGGER entry_has_lines AFTER INSERT ON finance.journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION finance.entry_has_lines();
CREATE TRIGGER lines_same_tx BEFORE INSERT ON finance.journal_lines
  FOR EACH ROW EXECUTE FUNCTION finance.lines_same_tx();
CREATE CONSTRAINT TRIGGER entry_balanced AFTER INSERT ON finance.journal_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION finance.entry_balanced();

-- Append-only facts (D8): no update, delete or truncate for any role.
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.journal_entries
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.journal_lines
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.account_balance_snapshots
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.status_history
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
-- No TRUNCATE of any ledger table either: it would erase money history.
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.ledger_accounts
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.account_balances
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.accounting_periods
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.journal_entries
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.journal_lines
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.account_balance_snapshots
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.document_series
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.status_history
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- Row-level security (D3)
-- ---------------------------------------------------------------------------

ALTER TABLE finance.ledger_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.ledger_accounts FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.account_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.account_balances FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.accounting_periods ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.accounting_periods FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.journal_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.journal_entries FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.journal_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.journal_lines FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.account_balance_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.account_balance_snapshots FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.document_series ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.document_series FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.status_history FORCE ROW LEVEL SECURITY;

-- Readers: the API (finance read routes) and the worker (posting jobs read
-- accounts), inside their tenant scope only.
CREATE POLICY ledger_accounts_select ON finance.ledger_accounts FOR SELECT TO app_api, app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY account_balances_select ON finance.account_balances FOR SELECT TO app_api, app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY accounting_periods_select ON finance.accounting_periods FOR SELECT
  TO app_api, app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY journal_entries_select ON finance.journal_entries FOR SELECT TO app_api, app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY journal_lines_select ON finance.journal_lines FOR SELECT TO app_api, app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY account_balance_snapshots_select ON finance.account_balance_snapshots FOR SELECT
  TO app_api, app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY status_history_select ON finance.status_history FOR SELECT TO app_api, app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

-- Document numbers: the issuing code (invoices, credit notes) allocates in
-- its own tenant scope; the guard trigger allows only +1 steps.
CREATE POLICY document_series_select ON finance.document_series FOR SELECT TO app_api, app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY document_series_insert ON finance.document_series FOR INSERT TO app_api, app_worker
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY document_series_update ON finance.document_series FOR UPDATE TO app_api, app_worker
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

-- The ledger owner writes only inside the caller's tenant scope (D3 rule 4:
-- the scope comes from the context, never from a parameter).
CREATE POLICY ledger_accounts_owner_select ON finance.ledger_accounts FOR SELECT
  TO fn_finance_ledger
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY ledger_accounts_owner_insert ON finance.ledger_accounts FOR INSERT
  TO fn_finance_ledger
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY account_balances_owner_select ON finance.account_balances FOR SELECT
  TO fn_finance_ledger
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY account_balances_owner_insert ON finance.account_balances FOR INSERT
  TO fn_finance_ledger
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY account_balances_owner_update ON finance.account_balances FOR UPDATE
  TO fn_finance_ledger
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY accounting_periods_owner_select ON finance.accounting_periods FOR SELECT
  TO fn_finance_ledger
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY accounting_periods_owner_insert ON finance.accounting_periods FOR INSERT
  TO fn_finance_ledger
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY accounting_periods_owner_update ON finance.accounting_periods FOR UPDATE
  TO fn_finance_ledger
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
-- The seal and balance checks read entries and lines whole, so a row the
-- context hides can never make a check pass (see the trigger functions).
-- The owner's functions read entries only by (tenant_id, id) or (tenant_id,
-- key) after their own scope check.
CREATE POLICY journal_entries_owner_select ON finance.journal_entries FOR SELECT
  TO fn_finance_ledger
  USING (true);
CREATE POLICY journal_entries_owner_insert ON finance.journal_entries FOR INSERT
  TO fn_finance_ledger
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY journal_lines_owner_select ON finance.journal_lines FOR SELECT
  TO fn_finance_ledger
  USING (true);
CREATE POLICY journal_lines_owner_insert ON finance.journal_lines FOR INSERT
  TO fn_finance_ledger
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY account_balance_snapshots_owner_insert ON finance.account_balance_snapshots
  FOR INSERT TO fn_finance_ledger
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY status_history_owner_insert ON finance.status_history FOR INSERT
  TO fn_finance_ledger
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA finance TO fn_finance_ledger;

GRANT SELECT ON finance.ledger_accounts, finance.account_balances, finance.accounting_periods,
  finance.journal_entries, finance.journal_lines, finance.account_balance_snapshots,
  finance.status_history, finance.document_series
  TO app_api, app_worker;
GRANT INSERT (tenant_id, series_code, period_year, next_value) ON finance.document_series
  TO app_api, app_worker;
GRANT UPDATE (next_value, updated_at) ON finance.document_series TO app_api, app_worker;

-- The owner: insert without the insert-time columns (id, created_xid,
-- recorded_at, created_at, computed_at), so their defaults always apply;
-- update only what its functions change.
GRANT SELECT ON finance.ledger_accounts, finance.account_balances, finance.accounting_periods,
  finance.journal_entries, finance.journal_lines
  TO fn_finance_ledger;
GRANT INSERT (tenant_id, code, name, type, currency, holder_type, holder_id, normal_side,
              enforce_balance)
  ON finance.ledger_accounts TO fn_finance_ledger;
GRANT INSERT (tenant_id, account_id, currency) ON finance.account_balances TO fn_finance_ledger;
GRANT UPDATE (posted_minor, version, updated_at) ON finance.account_balances TO fn_finance_ledger;
GRANT INSERT (tenant_id, period_start, period_end) ON finance.accounting_periods
  TO fn_finance_ledger;
GRANT UPDATE (status, closed_by, closed_at, row_version, updated_at) ON finance.accounting_periods
  TO fn_finance_ledger;
GRANT INSERT (tenant_id, period_id, effective_on, kind, description, reason_code, source_module,
              source_type, source_id, idempotency_key, request_hash, reverses_entry_id,
              posted_by_type, posted_by)
  ON finance.journal_entries TO fn_finance_ledger;
GRANT INSERT (tenant_id, entry_id, line_no, account_id, currency, amount_minor, account_version,
              memo_code)
  ON finance.journal_lines TO fn_finance_ledger;
GRANT INSERT (tenant_id, account_id, period_id, currency, closing_minor)
  ON finance.account_balance_snapshots TO fn_finance_ledger;
GRANT INSERT (tenant_id, entity_type, entity_id, from_status, to_status, effective_at, reason_code,
              reason, actor_type, actor_id, correlation_id)
  ON finance.status_history TO fn_finance_ledger;

-- The checking trigger functions belong to the ledger owner (its policies
-- above let them read every row they check). ALTER ... OWNER TO needs CREATE
-- on the schema for the new owner; granted only for the hand-over.
GRANT CREATE ON SCHEMA finance TO fn_finance_ledger;
ALTER FUNCTION finance.check_journal_entry_insert() OWNER TO fn_finance_ledger;
ALTER FUNCTION finance.lines_same_tx() OWNER TO fn_finance_ledger;
ALTER FUNCTION finance.entry_balanced() OWNER TO fn_finance_ledger;
ALTER FUNCTION finance.entry_has_lines() OWNER TO fn_finance_ledger;
REVOKE CREATE ON SCHEMA finance FROM fn_finance_ledger;
