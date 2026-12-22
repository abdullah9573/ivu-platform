-- Hosted checkout and signed payment webhooks of the finance module
-- (Milestone 1 task 31; CMS-FIN-02, FINF-04; database design D5, D6
-- "Documents", "Webhooks", "Retries", D8, D13; data model 2.11, 2.19.3;
-- threat model INT-1, AUD-7).
--
-- finance.provider_accounts      kind T: a book's account at a payment
--                                provider (FMS-07 payment configuration):
--                                its provider code, the provider's account
--                                reference, currency, time zone and the
--                                name of its API secret in the secret store
--                                (never the secret).
-- finance.provider_account_keys  kind G: the global registry (provider,
--                                account reference) -> account and tenant,
--                                so one reference names one book only. Read
--                                and written only by fn_finance_webhooks.
-- finance.checkout_sessions      kind T: one hosted checkout for an issued
--                                invoice, opened by the student it is billed
--                                to, with the amount and the award text
--                                (disclosure) the student confirmed.
-- finance.provider_events        kind T: one row per verified webhook event
--                                (UNIQUE per account and provider event id),
--                                so a replay posts nothing (FINF-04).
-- finance.payments               kind T: money received, posted to the
--                                ledger in the same transaction (Dr provider
--                                clearing / Cr the student's credit account).
-- finance.payment_allocations    kind T, append-only: a payment's money moved
--                                from the student's credit account to an
--                                invoice (Dr credit / Cr receivable);
--                                unallocated cash stays in the credit account.
--
-- Money is a bigint number of minor units plus an ISO 4217 code (D5). Every
-- fact here is append-only except the checkout status, whose steps a guard
-- trigger holds for every role. The ledger is still written only by its
-- posting function (fn_finance_ledger).
--
-- A webhook's tenant is never taken from the URL, a header or any field the
-- signature did not cover: finance.lookup_provider_account() maps the
-- verified (provider, account reference) to the one account and its tenant
-- (02 D6, 04 PR3-S13). The signature is checked by the application before
-- this lookup and before anything is stored (decision log 2026-12-22).
--
-- A student has no tenant scope on the book that bills them, so the
-- student's own checkout runs through definers owned by fn_finance_payments
-- that see only invoices billed to the calling person.
--
-- migration-safety: allow AUDIT_SCHEMA, GRANT, SECURITY_DEFINER, OWNER_TO -- reason: nothing here names the audit schema, but the gate reads the trigger clauses of a file whose functions SET search_path as unqualified DML; exact grants of the RLS manifest entries: app_api reads and writes the payment tables in its tenant scope by column; the lookup and registry definers are owned by fn_finance_webhooks, the payer's definers by fn_finance_payments (D3)

-- ---------------------------------------------------------------------------
-- Provider accounts and their global registry
-- ---------------------------------------------------------------------------

CREATE TABLE finance.provider_accounts (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- The provider code of the PaymentProvider adapter (`fake` until the
  -- owner chooses one, Q-7).
  provider text NOT NULL CONSTRAINT provider_accounts_provider_format
    CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  -- The provider's own account id, as its webhooks name it.
  account_ref text NOT NULL CONSTRAINT provider_accounts_ref_format
    CHECK (account_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  currency text NOT NULL CONSTRAINT provider_accounts_currency_format
    CHECK (currency ~ '^[A-Z]{3}$'),
  -- The book's IANA time zone: a payment's accounting date is its civil
  -- date there (D7).
  time_zone text NOT NULL CONSTRAINT provider_accounts_zone_format
    CHECK (time_zone ~ '^[A-Za-z][A-Za-z0-9_+/-]{0,63}$'),
  status text NOT NULL DEFAULT 'active' CONSTRAINT provider_accounts_status_known
    CHECK (status IN ('active', 'disabled')),
  -- The NAME of the account's API secret in the secret store, never the
  -- secret itself (threat model: secrets never stored as readable data).
  config_secret_ref text NOT NULL CONSTRAINT provider_accounts_secret_ref_format
    CHECK (config_secret_ref ~ '^[a-z0-9][a-z0-9/_.-]{0,254}$'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT provider_accounts_ref_unique UNIQUE (tenant_id, provider, account_ref),
  -- Checkout sessions and payments name the account with its currency.
  CONSTRAINT provider_accounts_currency_key UNIQUE (tenant_id, id, currency)
);
COMMENT ON TABLE finance.provider_accounts IS
  'A book''s payment provider accounts (FMS-07): provider, account reference, currency, zone and the secret''s name, never the secret.';
COMMENT ON COLUMN finance.provider_accounts.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.provider_accounts.id IS 'class=internal';
COMMENT ON COLUMN finance.provider_accounts.provider IS 'class=internal';
COMMENT ON COLUMN finance.provider_accounts.account_ref IS 'class=internal';
COMMENT ON COLUMN finance.provider_accounts.currency IS 'class=internal';
COMMENT ON COLUMN finance.provider_accounts.time_zone IS 'class=internal';
COMMENT ON COLUMN finance.provider_accounts.status IS 'class=internal';
COMMENT ON COLUMN finance.provider_accounts.config_secret_ref IS 'class=internal';
COMMENT ON COLUMN finance.provider_accounts.created_by IS 'class=internal';
COMMENT ON COLUMN finance.provider_accounts.created_at IS 'class=internal';

-- One active account per book, provider and currency: the checkout uses it.
CREATE UNIQUE INDEX provider_accounts_one_active
  ON finance.provider_accounts (tenant_id, provider, currency) WHERE status = 'active';

CREATE TABLE finance.provider_account_keys (
  provider text NOT NULL,
  account_ref text NOT NULL,
  tenant_id uuid NOT NULL,
  provider_account_id uuid NOT NULL,
  PRIMARY KEY (provider, account_ref),
  FOREIGN KEY (tenant_id, provider, account_ref)
    REFERENCES finance.provider_accounts (tenant_id, provider, account_ref)
);
COMMENT ON TABLE finance.provider_account_keys IS
  'Global registry: one (provider, account reference) names one book''s account (02 D6); fn_finance_webhooks only.';
COMMENT ON COLUMN finance.provider_account_keys.provider IS 'class=internal';
COMMENT ON COLUMN finance.provider_account_keys.account_ref IS 'class=internal';
COMMENT ON COLUMN finance.provider_account_keys.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.provider_account_keys.provider_account_id IS 'class=internal';

-- ---------------------------------------------------------------------------
-- Checkout sessions
-- ---------------------------------------------------------------------------

CREATE TABLE finance.checkout_sessions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  invoice_id uuid NOT NULL,
  -- The person the invoice is billed to, who opened the checkout (D9 loose
  -- reference to core.persons).
  payer_person_id uuid NOT NULL,
  provider_account_id uuid NOT NULL,
  -- The amount the student chose and confirmed, checked at opening against
  -- the server's bounds (next due installment to open balance); the
  -- provider charges this amount.
  amount_minor bigint NOT NULL CONSTRAINT checkout_sessions_amount_range
    CHECK (amount_minor > 0 AND amount_minor < 1000000000000000),
  currency text NOT NULL CONSTRAINT checkout_sessions_currency_format
    CHECK (currency ~ '^[A-Z]{3}$'),
  -- The program authorization whose awarding body and recognition notes the
  -- student confirmed before paying (HEF-03, milestone Decisions 16; owner
  -- decision 2026-12-21): evidence of what was shown.
  disclosure_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'creating' CONSTRAINT checkout_sessions_status_known
    CHECK (status IN ('creating', 'open', 'completed', 'expired', 'failed')),
  provider_session_ref text CONSTRAINT checkout_sessions_ref_format
    CHECK (provider_session_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  -- The provider's hosted page (https) or, for the fake, a path of the
  -- portal; card data never reaches IVU (CMS-FIN-02).
  checkout_url text CONSTRAINT checkout_sessions_url_format
    CHECK (char_length(checkout_url) <= 2048
           AND checkout_url ~ '^(https://[A-Za-z0-9.-]+(:[0-9]{1,5})?/|/[^/\\])[!-~]*$'),
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES finance.invoices (tenant_id, id),
  FOREIGN KEY (tenant_id, provider_account_id, currency)
    REFERENCES finance.provider_accounts (tenant_id, id, currency),
  CONSTRAINT checkout_sessions_ref_unique UNIQUE (tenant_id, provider_account_id, provider_session_ref),
  CONSTRAINT checkout_sessions_account_key UNIQUE (tenant_id, id, provider_account_id),
  -- An open checkout has the provider's session; a creating one has none
  -- yet (a webhook may still close it: the provider knows our reference).
  CONSTRAINT checkout_sessions_opened_fields CHECK (
    (status <> 'creating' OR (provider_session_ref IS NULL AND checkout_url IS NULL))
    AND (status <> 'open' OR (provider_session_ref IS NOT NULL AND checkout_url IS NOT NULL))),
  CONSTRAINT checkout_sessions_closed_fields
    CHECK ((status IN ('completed', 'expired', 'failed')) = (closed_at IS NOT NULL))
);
COMMENT ON TABLE finance.checkout_sessions IS
  'Hosted checkout sessions for issued invoices: amount and award text the payer confirmed; creating -> open -> completed, expired or failed (CMS-FIN-02).';
COMMENT ON COLUMN finance.checkout_sessions.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.checkout_sessions.id IS 'class=internal';
COMMENT ON COLUMN finance.checkout_sessions.invoice_id IS 'class=internal';
COMMENT ON COLUMN finance.checkout_sessions.payer_person_id IS 'class=confidential';
COMMENT ON COLUMN finance.checkout_sessions.provider_account_id IS 'class=internal';
COMMENT ON COLUMN finance.checkout_sessions.amount_minor IS 'class=confidential';
COMMENT ON COLUMN finance.checkout_sessions.currency IS 'class=internal';
COMMENT ON COLUMN finance.checkout_sessions.disclosure_id IS 'class=internal';
COMMENT ON COLUMN finance.checkout_sessions.status IS 'class=internal';
COMMENT ON COLUMN finance.checkout_sessions.provider_session_ref IS 'class=internal';
COMMENT ON COLUMN finance.checkout_sessions.checkout_url IS 'class=confidential';
COMMENT ON COLUMN finance.checkout_sessions.expires_at IS 'class=internal';
COMMENT ON COLUMN finance.checkout_sessions.created_at IS 'class=internal';
COMMENT ON COLUMN finance.checkout_sessions.closed_at IS 'class=internal';
COMMENT ON COLUMN finance.checkout_sessions.updated_at IS 'class=internal';

CREATE INDEX checkout_sessions_invoice_idx ON finance.checkout_sessions (tenant_id, invoice_id);

-- ---------------------------------------------------------------------------
-- Provider events, payments and allocations
-- ---------------------------------------------------------------------------

CREATE TABLE finance.provider_events (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  provider_account_id uuid NOT NULL,
  provider_event_id text NOT NULL CONSTRAINT provider_events_event_id_format
    CHECK (provider_event_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  event_type text NOT NULL CONSTRAINT provider_events_type_format
    CHECK (event_type ~ '^[a-z][a-z0-9_.]{0,63}$'),
  -- SHA-256 of the exact body whose signature was verified; the body itself
  -- is not kept (it may carry the payer's contact data).
  payload_sha256 bytea NOT NULL CONSTRAINT provider_events_sha_length
    CHECK (octet_length(payload_sha256) = 32),
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz NOT NULL DEFAULT now(),
  result text NOT NULL CONSTRAINT provider_events_result_known
    CHECK (result IN ('posted', 'session_closed', 'ignored', 'unmatched', 'duplicate_payment',
                      'currency_mismatch')),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, provider_account_id) REFERENCES finance.provider_accounts (tenant_id, id),
  -- One row per verified event: a replay posts nothing (FINF-04, 02 D6).
  CONSTRAINT provider_events_once UNIQUE (tenant_id, provider_account_id, provider_event_id)
);
COMMENT ON TABLE finance.provider_events IS
  'One row per verified provider webhook event; unverified requests are never stored (02 D6, FINF-04).';
COMMENT ON COLUMN finance.provider_events.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.provider_events.id IS 'class=internal';
COMMENT ON COLUMN finance.provider_events.provider_account_id IS 'class=internal';
COMMENT ON COLUMN finance.provider_events.provider_event_id IS 'class=internal';
COMMENT ON COLUMN finance.provider_events.event_type IS 'class=internal';
COMMENT ON COLUMN finance.provider_events.payload_sha256 IS 'class=internal';
COMMENT ON COLUMN finance.provider_events.received_at IS 'class=internal';
COMMENT ON COLUMN finance.provider_events.processed_at IS 'class=internal';
COMMENT ON COLUMN finance.provider_events.result IS 'class=internal';

CREATE TABLE finance.payments (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  provider_account_id uuid NOT NULL,
  -- The verified event that reported the payment.
  provider_event_row_id uuid NOT NULL,
  checkout_session_id uuid,
  provider_payment_ref text NOT NULL CONSTRAINT payments_ref_format
    CHECK (provider_payment_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  -- Loose reference to the payer's person (D9).
  payer_person_id uuid NOT NULL,
  amount_minor bigint NOT NULL CONSTRAINT payments_amount_range
    CHECK (amount_minor > 0 AND amount_minor < 1000000000000000),
  currency text NOT NULL CONSTRAINT payments_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
  status text NOT NULL CONSTRAINT payments_status_known
    CHECK (status IN ('pending', 'succeeded', 'failed')),
  -- RCT-<year>-<number>, gap-free per book and year (D13).
  receipt_number text CONSTRAINT payments_receipt_format
    CHECK (receipt_number ~ '^RCT-[0-9]{4}-[0-9]{6,12}$'),
  -- When the provider captured the money (from the verified event) and its
  -- civil date in the book's zone: the payment's date, which
  -- reconciliation matches with the provider's statement (task 32), and its
  -- accounting date unless that period has closed since (then the
  -- processing day). received_at is when IVU processed it, kept apart (decision log
  -- 2026-12-22).
  captured_at timestamptz NOT NULL CONSTRAINT payments_captured_range
    CHECK (captured_at >= TIMESTAMPTZ '2000-01-01 00:00:00+00'
           AND captured_at < TIMESTAMPTZ '2200-01-01 00:00:00+00'),
  payment_date date NOT NULL CONSTRAINT payments_date_range
    CHECK (payment_date >= DATE '2000-01-01' AND payment_date < DATE '2200-01-01'),
  received_at timestamptz NOT NULL DEFAULT now(),
  succeeded_at timestamptz,
  -- Dr provider clearing / Cr the payer's credit account.
  journal_entry_id uuid,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, provider_account_id, currency)
    REFERENCES finance.provider_accounts (tenant_id, id, currency),
  FOREIGN KEY (tenant_id, provider_event_row_id) REFERENCES finance.provider_events (tenant_id, id),
  FOREIGN KEY (tenant_id, checkout_session_id, provider_account_id)
    REFERENCES finance.checkout_sessions (tenant_id, id, provider_account_id),
  FOREIGN KEY (tenant_id, journal_entry_id) REFERENCES finance.journal_entries (tenant_id, id),
  -- One payment per provider payment, whichever event reported it.
  CONSTRAINT payments_ref_unique UNIQUE (tenant_id, provider_account_id, provider_payment_ref),
  CONSTRAINT payments_receipt_unique UNIQUE (tenant_id, receipt_number),
  CONSTRAINT payments_one_entry UNIQUE (tenant_id, journal_entry_id),
  CONSTRAINT payments_currency_key UNIQUE (tenant_id, id, currency),
  -- Posted only on success (03 §2.11).
  CONSTRAINT payments_succeeded_fields CHECK (
    (status = 'succeeded') = (journal_entry_id IS NOT NULL)
    AND (status = 'succeeded') = (succeeded_at IS NOT NULL)
    AND (status = 'succeeded') = (receipt_number IS NOT NULL))
);
COMMENT ON TABLE finance.payments IS
  'Money received through a provider; a succeeded payment is posted in the same transaction (03 §2.11, FINF-04).';
COMMENT ON COLUMN finance.payments.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.payments.id IS 'class=internal';
COMMENT ON COLUMN finance.payments.provider_account_id IS 'class=internal';
COMMENT ON COLUMN finance.payments.provider_event_row_id IS 'class=internal';
COMMENT ON COLUMN finance.payments.checkout_session_id IS 'class=internal';
COMMENT ON COLUMN finance.payments.provider_payment_ref IS 'class=internal';
COMMENT ON COLUMN finance.payments.payer_person_id IS 'class=confidential';
COMMENT ON COLUMN finance.payments.amount_minor IS 'class=confidential';
COMMENT ON COLUMN finance.payments.currency IS 'class=internal';
COMMENT ON COLUMN finance.payments.status IS 'class=internal';
COMMENT ON COLUMN finance.payments.receipt_number IS 'class=internal';
COMMENT ON COLUMN finance.payments.captured_at IS 'class=internal';
COMMENT ON COLUMN finance.payments.payment_date IS 'class=internal';
COMMENT ON COLUMN finance.payments.received_at IS 'class=internal';
COMMENT ON COLUMN finance.payments.succeeded_at IS 'class=internal';
COMMENT ON COLUMN finance.payments.journal_entry_id IS 'class=internal';

CREATE INDEX payments_session_idx ON finance.payments (tenant_id, checkout_session_id, provider_account_id);
CREATE INDEX payments_event_idx ON finance.payments (tenant_id, provider_event_row_id);
CREATE INDEX payments_payer_idx ON finance.payments (tenant_id, payer_person_id);

CREATE TABLE finance.payment_allocations (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  payment_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  currency text NOT NULL CONSTRAINT payment_allocations_currency_format
    CHECK (currency ~ '^[A-Z]{3}$'),
  -- Positive; a correction is a new row that reverses an earlier one with
  -- the negated amount (corrections are reversals, D6).
  amount_minor bigint NOT NULL CONSTRAINT payment_allocations_amount_range
    CHECK (amount_minor <> 0 AND abs(amount_minor) < 1000000000000000),
  reverses_allocation_id uuid,
  -- Dr the payer's credit account / Cr the student receivable.
  journal_entry_id uuid NOT NULL,
  allocated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, payment_id, currency)
    REFERENCES finance.payments (tenant_id, id, currency),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES finance.invoices (tenant_id, id),
  FOREIGN KEY (tenant_id, reverses_allocation_id)
    REFERENCES finance.payment_allocations (tenant_id, id),
  FOREIGN KEY (tenant_id, journal_entry_id) REFERENCES finance.journal_entries (tenant_id, id),
  CONSTRAINT payment_allocations_one_entry UNIQUE (tenant_id, journal_entry_id),
  CONSTRAINT payment_allocations_reversal_once UNIQUE (tenant_id, reverses_allocation_id),
  CONSTRAINT payment_allocations_reversal_sign
    CHECK ((reverses_allocation_id IS NULL) = (amount_minor > 0))
);
COMMENT ON TABLE finance.payment_allocations IS
  'Append-only: a payment''s money applied to an invoice (Dr credit / Cr receivable); unallocated cash stays in the student credit account (03 §2.11).';
COMMENT ON COLUMN finance.payment_allocations.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.payment_allocations.id IS 'class=internal';
COMMENT ON COLUMN finance.payment_allocations.payment_id IS 'class=internal';
COMMENT ON COLUMN finance.payment_allocations.invoice_id IS 'class=internal';
COMMENT ON COLUMN finance.payment_allocations.currency IS 'class=internal';
COMMENT ON COLUMN finance.payment_allocations.amount_minor IS 'class=confidential';
COMMENT ON COLUMN finance.payment_allocations.reverses_allocation_id IS 'class=internal';
COMMENT ON COLUMN finance.payment_allocations.journal_entry_id IS 'class=internal';
COMMENT ON COLUMN finance.payment_allocations.allocated_at IS 'class=internal';

CREATE INDEX payment_allocations_payment_idx ON finance.payment_allocations (tenant_id, payment_id, currency);
CREATE INDEX payment_allocations_invoice_idx ON finance.payment_allocations (tenant_id, invoice_id);

-- ---------------------------------------------------------------------------
-- The open balance of an invoice (no stored total, 03 §2.11)
-- ---------------------------------------------------------------------------

-- Total, less issued credit notes (net and tax), less allocated payments.
-- Runs as the caller, so it sees only rows the caller may see.
CREATE FUNCTION finance.invoice_open_minor(p_tenant_id uuid, p_invoice_id uuid) RETURNS bigint
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN finance.invoice_total_minor(p_tenant_id, p_invoice_id)
       - (SELECT coalesce(sum(l.amount_minor), 0)
            FROM finance.credit_note_lines l
            JOIN finance.credit_notes c ON c.tenant_id = l.tenant_id AND c.id = l.credit_note_id
           WHERE l.tenant_id = p_tenant_id AND l.invoice_id = p_invoice_id
             AND c.status = 'issued')
       - (SELECT coalesce(sum(t.tax_minor), 0)
            FROM finance.credit_note_line_taxes t
            JOIN finance.credit_notes c ON c.tenant_id = t.tenant_id AND c.id = t.credit_note_id
           WHERE t.tenant_id = p_tenant_id AND c.invoice_id = p_invoice_id
             AND c.status = 'issued')
       - (SELECT coalesce(sum(a.amount_minor), 0)
            FROM finance.payment_allocations a
           WHERE a.tenant_id = p_tenant_id AND a.invoice_id = p_invoice_id);
COMMENT ON FUNCTION finance.invoice_open_minor(uuid, uuid) IS
  'What is still owed on an invoice: total less issued credit notes and allocations, in minor units (D5).';
REVOKE ALL ON FUNCTION finance.invoice_open_minor(uuid, uuid) FROM PUBLIC;

-- The least a payment of the invoice may be (CMS-FIN-01 installment plans;
-- decision log 2026-12-22, task 31): what is still owed on the next due
-- installment. Everything settled so far (allocations and issued credit
-- notes: total less open balance) covers the installments in due order;
-- the first one not fully covered sets the floor. Without a plan, or once
-- every installment is covered, the floor is the whole open balance. Never
-- above the open balance. Runs as the caller.
CREATE FUNCTION finance.invoice_min_payment_minor(p_tenant_id uuid, p_invoice_id uuid)
  RETURNS bigint
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  WITH balance AS (
    SELECT finance.invoice_open_minor(p_tenant_id, p_invoice_id) AS open_minor,
           finance.invoice_total_minor(p_tenant_id, p_invoice_id)
             - finance.invoice_open_minor(p_tenant_id, p_invoice_id) AS covered_minor
  ), schedule AS (
    SELECT sum(n.amount_minor) OVER (ORDER BY n.due_on, n.installment_no) AS cumulative_minor
      FROM finance.invoice_installments n
     WHERE n.tenant_id = p_tenant_id AND n.invoice_id = p_invoice_id
  )
  SELECT LEAST(
           b.open_minor,
           coalesce((SELECT min(c.cumulative_minor) FROM schedule c
                      WHERE c.cumulative_minor > b.covered_minor) - b.covered_minor,
                    b.open_minor))
    FROM balance b
$fn$;
COMMENT ON FUNCTION finance.invoice_min_payment_minor(uuid, uuid) IS
  'The least a payment may be: what is still owed on the next due installment, or the open balance (CMS-FIN-01).';
REVOKE ALL ON FUNCTION finance.invoice_min_payment_minor(uuid, uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Guards (every role, the table owner included; D6, D8)
-- ---------------------------------------------------------------------------

-- Checkout sessions: inserted as `creating`; creating -> open (the
-- provider's session, set once), or straight to completed, expired or
-- failed when the provider's webhook arrives before the session was
-- recorded; open -> completed, expired or failed; nothing else ever changes.
CREATE FUNCTION finance.guard_checkout_session_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.immutable: checkout sessions are never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'creating' THEN
      RAISE EXCEPTION 'finance.status_step_invalid: a checkout session starts as creating'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.invoice_id, NEW.payer_person_id, NEW.provider_account_id,
      NEW.amount_minor, NEW.currency, NEW.disclosure_id, NEW.created_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.invoice_id, OLD.payer_person_id, OLD.provider_account_id,
      OLD.amount_minor, OLD.currency, OLD.disclosure_id, OLD.created_at)
     OR (OLD.status <> 'creating'
         AND (NEW.provider_session_ref, NEW.checkout_url, NEW.expires_at)
             IS DISTINCT FROM (OLD.provider_session_ref, OLD.checkout_url, OLD.expires_at)) THEN
    RAISE EXCEPTION 'finance.immutable: only the status of a checkout session changes'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Only the payer's own functions (creating -> open) and the verified
  -- webhook (closing) move a checkout, never other API code in the book's
  -- scope (task 31 security review).
  -- (Nested, so the payer's definer owner never evaluates the service
  -- principal, which it may not read.)
  IF CURRENT_USER <> 'fn_finance_payments' THEN
    PERFORM finance.require_payment_webhook();
  END IF;
  IF NOT ((OLD.status = 'creating' AND NEW.status IN ('open', 'completed', 'expired', 'failed'))
          OR (OLD.status = 'open' AND NEW.status IN ('completed', 'expired', 'failed'))) THEN
    RAISE EXCEPTION 'finance.status_step_invalid: checkout % -> % is not allowed',
      OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := pg_catalog.now();
  NEW.closed_at := CASE WHEN NEW.status IN ('completed', 'expired', 'failed')
                        THEN NEW.updated_at END;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_checkout_session_change() IS
  'BEFORE trigger: checkout session status steps; every other column is fixed (D8).';
REVOKE ALL ON FUNCTION finance.guard_checkout_session_change() FROM PUBLIC;

-- Only the verified webhook records provider money (02 D6): events,
-- payments and allocations are written only in a transaction whose actor is
-- the `payment-webhooks` service principal (migration 20261222190100), never
-- by a person or another service, whatever their scope (task 31 security
-- review). A later finance route that records or reallocates money adds its
-- own actor here with its own checks.
CREATE FUNCTION finance.require_payment_webhook() RETURNS void
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF app.service_principal_id() IS DISTINCT FROM '019b2a00-0000-7000-8000-0000000000a2'::uuid THEN
    RAISE EXCEPTION 'finance.webhook_only: provider money is recorded only by the verified webhook'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$fn$;
COMMENT ON FUNCTION finance.require_payment_webhook() IS
  'Refuses a payment, event or allocation write by anyone but the payment-webhooks service (02 D6).';
REVOKE ALL ON FUNCTION finance.require_payment_webhook() FROM PUBLIC;

-- True when the entry has exactly two lines: +amount on the debit account
-- and -amount on the credit account (codes), as the document says (D6; the
-- task 18 pattern of billing_entry_accounts_valid()).
CREATE FUNCTION finance.two_line_entry_valid(
  p_tenant_id uuid,
  p_entry_id uuid,
  p_debit_code text,
  p_credit_code text,
  p_amount_minor bigint
) RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT count(*) FROM finance.journal_lines l
           WHERE l.tenant_id = p_tenant_id AND l.entry_id = p_entry_id) = 2
     AND (SELECT count(*) FROM finance.journal_lines l
            JOIN finance.ledger_accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
           WHERE l.tenant_id = p_tenant_id AND l.entry_id = p_entry_id
             AND ((a.code = p_debit_code AND l.amount_minor = p_amount_minor)
                  OR (a.code = p_credit_code AND l.amount_minor = -p_amount_minor))) = 2;
COMMENT ON FUNCTION finance.two_line_entry_valid(uuid, uuid, text, text, bigint) IS
  'True when an entry moves exactly the amount from one named account to another (D6).';
REVOKE ALL ON FUNCTION finance.two_line_entry_valid(uuid, uuid, text, text, bigint) FROM PUBLIC;

-- Allocations: only the verified webhook allocates; an allocation moves the
-- payer's own money to the payer's own issued invoice in the payment's
-- currency, never takes the invoice below zero or the payment beyond its
-- amount, and its ledger entry is the allocation posted for this payment's
-- event: Dr credit.student:<payer> / Cr ar.student:<payer> of exactly the
-- amount (D6). Runs as the writer, in its tenant scope. The invoice row is
-- locked first, so two allocations to one invoice are checked one after the
-- other.
CREATE FUNCTION finance.guard_payment_allocation_insert() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_invoice record;
  v_payment record;
  v_allocated bigint;
BEGIN
  PERFORM finance.require_payment_webhook();
  SELECT i.status, i.currency, i.bill_to_person_id INTO v_invoice
    FROM finance.invoices i
   WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.invoice_id
   FOR UPDATE;
  IF NOT FOUND OR v_invoice.status <> 'issued' OR v_invoice.currency <> NEW.currency THEN
    RAISE EXCEPTION 'finance.allocation_invalid: the invoice is not an issued invoice in this currency'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT p.status, p.amount_minor, p.payer_person_id, p.provider_event_row_id INTO v_payment
    FROM finance.payments p
   WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.payment_id;
  IF NOT FOUND OR v_payment.status <> 'succeeded' THEN
    RAISE EXCEPTION 'finance.allocation_invalid: only a succeeded payment is allocated'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_invoice.bill_to_person_id IS DISTINCT FROM v_payment.payer_person_id THEN
    RAISE EXCEPTION 'finance.allocation_invalid: a payment is allocated only to its payer''s invoices'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.amount_minor <= 0 THEN
    -- Reversals come with the refund and reallocation work (tasks 32, 54).
    RAISE EXCEPTION 'finance.allocation_invalid: only a positive allocation is recorded here'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM finance.journal_entries e
        WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.journal_entry_id
          AND e.kind = 'allocation' AND e.source_module = 'finance'
          AND e.source_type = 'provider_event' AND e.source_id = v_payment.provider_event_row_id)
     OR NOT finance.two_line_entry_valid(NEW.tenant_id, NEW.journal_entry_id,
                                         'credit.student:' || v_payment.payer_person_id::text,
                                         'ar.student:' || v_payment.payer_person_id::text,
                                         NEW.amount_minor) THEN
    RAISE EXCEPTION 'finance.allocation_invalid: the ledger entry is not this allocation''s posting'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.amount_minor > finance.invoice_open_minor(NEW.tenant_id, NEW.invoice_id) THEN
    RAISE EXCEPTION 'finance.allocation_exceeds_invoice: the allocation is more than the invoice''s open balance'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(sum(a.amount_minor), 0) INTO v_allocated
    FROM finance.payment_allocations a
   WHERE a.tenant_id = NEW.tenant_id AND a.payment_id = NEW.payment_id;
  IF v_allocated + NEW.amount_minor > v_payment.amount_minor THEN
    RAISE EXCEPTION 'finance.allocation_exceeds_payment: the allocations are more than the payment'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.allocated_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_payment_allocation_insert() IS
  'BEFORE INSERT trigger: a webhook allocation of the payer''s money to the payer''s invoice, within its open balance, with its own posting (D6).';
REVOKE ALL ON FUNCTION finance.guard_payment_allocation_insert() FROM PUBLIC;

-- Payments: only the verified webhook records one; a succeeded payment
-- carries the posting of its event (Dr provider_clearing.<provider> / Cr
-- credit.student:<payer> of exactly the amount) and the receipt number just
-- allocated from the book's gap-free `receipt` series for the posting's
-- year (D13). Times come from the clock, never the writer.
CREATE FUNCTION finance.guard_payment_insert() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_provider text;
  v_effective_on date;
BEGIN
  PERFORM finance.require_payment_webhook();
  IF NEW.status = 'succeeded' THEN
    SELECT a.provider INTO v_provider
      FROM finance.provider_accounts a
     WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.provider_account_id;
    SELECT e.effective_on INTO v_effective_on
      FROM finance.journal_entries e
     WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.journal_entry_id
       AND e.kind = 'payment' AND e.source_module = 'finance'
       AND e.source_type = 'provider_event' AND e.source_id = NEW.provider_event_row_id;
    -- The posting is dated on the provider's capture date, or later when
    -- that period has closed since (decision log 2026-12-23), never
    -- earlier.
    IF v_effective_on IS NULL OR v_effective_on < NEW.payment_date
       OR NOT finance.two_line_entry_valid(NEW.tenant_id, NEW.journal_entry_id,
                                           'provider_clearing.' || v_provider,
                                           'credit.student:' || NEW.payer_person_id::text,
                                           NEW.amount_minor) THEN
      RAISE EXCEPTION 'finance.payment_posting_mismatch: the ledger entry is not this payment''s posting'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT finance.number_is_allocated(NEW.tenant_id, 'receipt', 'RCT', NEW.receipt_number,
                                       v_effective_on) THEN
      RAISE EXCEPTION 'finance.number_invalid: the receipt number is not the one just allocated'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  NEW.received_at := pg_catalog.now();
  NEW.succeeded_at := CASE WHEN NEW.status = 'succeeded' THEN NEW.received_at END;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_payment_insert() IS
  'BEFORE INSERT trigger: a webhook payment with its own posting and a just-allocated receipt number (D6, D13).';
REVOKE ALL ON FUNCTION finance.guard_payment_insert() FROM PUBLIC;

-- Provider events: only the verified webhook stores one; the receive and
-- process times come from the clock.
CREATE FUNCTION finance.guard_provider_event_insert() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  PERFORM finance.require_payment_webhook();
  NEW.received_at := pg_catalog.now();
  NEW.processed_at := NEW.received_at;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_provider_event_insert() IS
  'BEFORE INSERT trigger: provider events only from the verified webhook; times from the clock (D8).';
REVOKE ALL ON FUNCTION finance.guard_provider_event_insert() FROM PUBLIC;

CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON finance.checkout_sessions
  FOR EACH ROW EXECUTE FUNCTION finance.guard_checkout_session_change();
CREATE TRIGGER guard_insert BEFORE INSERT ON finance.payment_allocations
  FOR EACH ROW EXECUTE FUNCTION finance.guard_payment_allocation_insert();
CREATE TRIGGER guard_insert BEFORE INSERT ON finance.payments
  FOR EACH ROW EXECUTE FUNCTION finance.guard_payment_insert();
CREATE TRIGGER guard_insert BEFORE INSERT ON finance.provider_events
  FOR EACH ROW EXECUTE FUNCTION finance.guard_provider_event_insert();
CREATE TRIGGER refuse_tenant_key_change BEFORE UPDATE ON finance.checkout_sessions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

-- Facts that never change once written (D8).
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.provider_accounts
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.provider_account_keys
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.provider_events
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.payments
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.payment_allocations
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
-- No TRUNCATE: it would erase money history.
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.provider_accounts
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.provider_account_keys
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.checkout_sessions
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.provider_events
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.payments
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.payment_allocations
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- The provider account registry (fn_finance_webhooks)
-- ---------------------------------------------------------------------------

-- Opens a book's provider account and registers its (provider, account
-- reference) globally, so a webhook naming it maps to this book only. A
-- signed-in person whose scope holds HQ and the book only (D3 rule 4); a
-- reference that another book already holds is refused by the registry's
-- key. The caller writes the audit event in the same transaction.
CREATE FUNCTION finance.open_provider_account(
  p_tenant_id uuid,
  p_provider text,
  p_account_ref text,
  p_currency text,
  p_time_zone text,
  p_config_secret_ref text
) RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_id uuid;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'finance.person_required: only a signed-in person opens a provider account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids())) THEN
    RAISE EXCEPTION 'finance.tenant_out_of_scope: the book is not in the caller''s scope'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- HQ configures payment collection (HQ collects in the pilot, Q-8;
  -- FMS-07): only a caller whose scope holds HQ, which franchise staff
  -- never do, so no franchise can claim an account reference (task 31
  -- security review).
  IF NOT (app.hq_tenant_id() = ANY (app.tenant_ids())) THEN
    RAISE EXCEPTION 'finance.provider_account_hq_only: only HQ opens a provider account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- An unknown zone is refused here, not at the first payment.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = p_time_zone) THEN
    RAISE EXCEPTION 'finance.time_zone_invalid: unknown time zone'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO finance.provider_accounts (tenant_id, provider, account_ref, currency, time_zone,
                                         config_secret_ref, created_by)
  VALUES (p_tenant_id, p_provider, p_account_ref, p_currency, p_time_zone, p_config_secret_ref,
          v_me)
  RETURNING id INTO v_id;
  INSERT INTO finance.provider_account_keys (provider, account_ref, tenant_id, provider_account_id)
  VALUES (p_provider, p_account_ref, p_tenant_id, v_id);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION finance.open_provider_account(uuid, text, text, text, text, text) IS
  'Opens a book''s payment provider account and registers its reference globally (FMS-07, 02 D6).';

-- The one account, and so the one tenant, that a VERIFIED webhook names
-- (02 D6, 04 PR3-S13): only the id, its tenant and its secret's name.
CREATE FUNCTION finance.lookup_provider_account(p_provider text, p_account_ref text)
  RETURNS TABLE (id uuid, tenant_id uuid, config_secret_ref text)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT a.id, a.tenant_id, a.config_secret_ref
    FROM finance.provider_account_keys k
    JOIN finance.provider_accounts a
      ON a.tenant_id = k.tenant_id AND a.id = k.provider_account_id
   WHERE k.provider = p_provider AND k.account_ref = p_account_ref AND a.status = 'active'
$fn$;
COMMENT ON FUNCTION finance.lookup_provider_account(text, text) IS
  'Maps a verified webhook''s (provider, account reference) to its account id, tenant and secret name (02 D6).';

-- ---------------------------------------------------------------------------
-- The payer's own checkout (fn_finance_payments)
-- ---------------------------------------------------------------------------

-- Opens (or returns) the hosted checkout of the caller's own issued
-- invoice. The caller confirms the amount they chose and the award text
-- (disclosure) they read; the amount must lie between what is still owed on
-- the next due installment and the open balance, both computed here from
-- the server's data (CMS-FIN-01, CMS-FIN-02). An issued
-- invoice can always be paid: no authorization, hold or arrears check
-- blocks it (owner decision 2026-12-21; FINF-07, REG-06). A session still
-- creating or open for the same invoice, payer and amount is returned again,
-- whatever the request's key, so retries never open two live checkouts. The checkouts of one invoice are opened one at a time
-- (advisory lock class 19, keyed by the invoice).
CREATE FUNCTION finance.open_checkout_session(
  p_invoice_id uuid,
  p_amount_minor bigint,
  p_disclosure_id uuid,
  p_disclosure_program_id uuid,
  p_provider text
) RETURNS TABLE (session_id uuid, tenant_id uuid, status text, provider_account_id uuid,
                 account_ref text, config_secret_ref text, invoice_number text,
                 amount_minor bigint, currency text, checkout_url text, created boolean)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  v_me uuid := app.person_id();
  v_invoice record;
  v_open bigint;
  v_account record;
  v_session record;
  v_id uuid;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'finance.person_required: only the signed-in payer opens a checkout'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_invoice_id IS NULL OR p_amount_minor IS NULL OR p_disclosure_id IS NULL
     OR p_disclosure_program_id IS NULL OR p_provider IS NULL THEN
    RAISE EXCEPTION 'finance.request_invalid: invoice, amount, disclosure and provider are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(73868519, pg_catalog.hashtext(p_invoice_id::text));
  SELECT i.tenant_id, i.id, i.invoice_number, i.currency, s.program_id INTO v_invoice
    FROM finance.invoices i
    JOIN finance.fee_schedule_versions v
      ON v.tenant_id = i.fee_tenant_id AND v.id = i.fee_schedule_version_id
    JOIN finance.fee_schedules s ON s.tenant_id = v.tenant_id AND s.id = v.fee_schedule_id
   WHERE i.id = p_invoice_id AND i.bill_to_person_id = v_me AND i.status = 'issued';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finance.invoice_not_found: no issued invoice of the caller has this id'
      USING ERRCODE = 'no_data_found';
  END IF;
  -- The award text the student confirmed must belong to the invoice's
  -- program (HEF-03; owner decision 2026-12-21). An invoice priced from a
  -- schedule without a program (fees that lead to no award) has no award
  -- text to match.
  IF v_invoice.program_id IS NOT NULL
     AND v_invoice.program_id IS DISTINCT FROM p_disclosure_program_id THEN
    RAISE EXCEPTION 'finance.disclosure_mismatch: the award text confirmed is not the invoice''s program'
      USING ERRCODE = 'check_violation';
  END IF;
  v_open := finance.invoice_open_minor(v_invoice.tenant_id, v_invoice.id);
  IF v_open <= 0 THEN
    RAISE EXCEPTION 'finance.invoice_settled: nothing is left to pay on this invoice'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The student chooses any amount from the next due installment up to
  -- the whole open balance; both bounds come from the server's own data,
  -- never from the request (CMS-FIN-01; decision log 2026-12-22).
  IF p_amount_minor > v_open
     OR p_amount_minor < finance.invoice_min_payment_minor(v_invoice.tenant_id, v_invoice.id) THEN
    RAISE EXCEPTION 'finance.amount_out_of_range: the amount is below the next installment or above the open balance'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT a.id, a.account_ref, a.config_secret_ref INTO v_account
    FROM finance.provider_accounts a
   WHERE a.tenant_id = v_invoice.tenant_id AND a.provider = p_provider
     AND a.currency = v_invoice.currency AND a.status = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finance.payments_not_configured: the book has no active provider account'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  SELECT s.id, s.status, s.checkout_url INTO v_session
    FROM finance.checkout_sessions s
   WHERE s.tenant_id = v_invoice.tenant_id AND s.invoice_id = v_invoice.id
     AND s.payer_person_id = v_me AND s.provider_account_id = v_account.id
     AND s.amount_minor = p_amount_minor AND s.status IN ('creating', 'open')
     AND (s.expires_at IS NULL OR s.expires_at > pg_catalog.now() + interval '2 minutes')
   ORDER BY s.created_at DESC
   LIMIT 1;
  IF FOUND THEN
    RETURN QUERY SELECT v_session.id, v_invoice.tenant_id, v_session.status, v_account.id,
                        v_account.account_ref, v_account.config_secret_ref,
                        v_invoice.invoice_number, p_amount_minor, v_invoice.currency,
                        v_session.checkout_url, false;
    RETURN;
  END IF;
  -- At most three live checkouts per payer and invoice: stepping the amount
  -- must not open unlimited sessions on the provider account every student
  -- shares (task 31 security review).
  IF (SELECT count(*) FROM finance.checkout_sessions s
       WHERE s.tenant_id = v_invoice.tenant_id AND s.invoice_id = v_invoice.id
         AND s.payer_person_id = v_me AND s.status IN ('creating', 'open')
         AND (s.expires_at IS NULL OR s.expires_at > pg_catalog.now())) >= 3 THEN
    RAISE EXCEPTION 'finance.too_many_checkouts: finish or let an open checkout expire first'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO finance.checkout_sessions (tenant_id, invoice_id, payer_person_id,
                                         provider_account_id, amount_minor, currency,
                                         disclosure_id)
  VALUES (v_invoice.tenant_id, v_invoice.id, v_me, v_account.id, p_amount_minor,
          v_invoice.currency, p_disclosure_id)
  RETURNING id INTO v_id;
  RETURN QUERY SELECT v_id, v_invoice.tenant_id, 'creating'::text, v_account.id,
                      v_account.account_ref, v_account.config_secret_ref,
                      v_invoice.invoice_number, p_amount_minor, v_invoice.currency, NULL::text,
                      true;
END
$fn$;
COMMENT ON FUNCTION finance.open_checkout_session(uuid, bigint, uuid, uuid, text) IS
  'Opens or returns the payer''s hosted checkout for their own issued invoice, for an amount from the next installment to the open balance (CMS-FIN-02).';

-- Records the provider's session of the caller's own checkout (creating ->
-- open). Repeating it with the same provider session is a no-op.
CREATE FUNCTION finance.record_checkout_opened(
  p_session_id uuid,
  p_provider_session_ref text,
  p_checkout_url text,
  p_expires_at timestamptz
) RETURNS text
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_row record;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'finance.person_required: only the signed-in payer records a checkout'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE finance.checkout_sessions s
     SET status = 'open', provider_session_ref = p_provider_session_ref,
         checkout_url = p_checkout_url, expires_at = p_expires_at
   WHERE s.id = p_session_id AND s.payer_person_id = v_me AND s.status = 'creating';
  IF FOUND THEN
    RETURN 'open';
  END IF;
  SELECT s.status, s.provider_session_ref INTO v_row
    FROM finance.checkout_sessions s
   WHERE s.id = p_session_id AND s.payer_person_id = v_me;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finance.checkout_not_found: no checkout of the caller has this id'
      USING ERRCODE = 'no_data_found';
  END IF;
  IF v_row.provider_session_ref IS DISTINCT FROM p_provider_session_ref THEN
    RAISE EXCEPTION 'finance.checkout_state_changed: the checkout already has another provider session'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN v_row.status;
END
$fn$;
COMMENT ON FUNCTION finance.record_checkout_opened(uuid, text, text, timestamptz) IS
  'Records the provider session of the payer''s own checkout (creating -> open); idempotent.';

-- The caller's own checkout as they see it on return: posted only once the
-- signed webhook has posted the payment (the browser's return alone proves
-- nothing).
CREATE FUNCTION finance.payer_checkout_session(p_session_id uuid)
  RETURNS TABLE (session_id uuid, status text, invoice_id uuid, invoice_number text,
                 amount_minor bigint, currency text, checkout_url text, receipt_number text,
                 posted_at timestamptz, open_minor bigint)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT s.id, s.status, s.invoice_id, i.invoice_number, s.amount_minor, s.currency,
         s.checkout_url, p.receipt_number, p.succeeded_at,
         CASE WHEN s.status = 'completed'
              THEN finance.invoice_open_minor(s.tenant_id, s.invoice_id) END
    FROM finance.checkout_sessions s
    JOIN finance.invoices i ON i.tenant_id = s.tenant_id AND i.id = s.invoice_id
    LEFT JOIN LATERAL (
      SELECT q.receipt_number, q.succeeded_at
        FROM finance.payments q
       WHERE q.tenant_id = s.tenant_id AND q.checkout_session_id = s.id
         AND q.status = 'succeeded'
       ORDER BY q.succeeded_at
       LIMIT 1) p ON true
   WHERE s.id = p_session_id AND s.payer_person_id = app.person_id()
$fn$;
COMMENT ON FUNCTION finance.payer_checkout_session(uuid) IS
  'The payer''s own checkout, with the receipt once the verified webhook posted it (CMS-FIN-02).';

-- ---------------------------------------------------------------------------
-- Row-level security (kind T, D2, D3)
-- ---------------------------------------------------------------------------

ALTER TABLE finance.provider_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.provider_accounts FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.checkout_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.provider_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.provider_events FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.payments FORCE ROW LEVEL SECURITY;
ALTER TABLE finance.payment_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.payment_allocations FORCE ROW LEVEL SECURITY;

-- app_api in its tenant scope: finance staff read; the verified webhook
-- (scope = the matched account's tenant only) records events, payments and
-- allocations and closes checkouts.
CREATE POLICY provider_accounts_select ON finance.provider_accounts FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY checkout_sessions_select ON finance.checkout_sessions FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY checkout_sessions_update ON finance.checkout_sessions FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY provider_events_select ON finance.provider_events FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY provider_events_insert ON finance.provider_events FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY payments_select ON finance.payments FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY payments_insert ON finance.payments FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY payment_allocations_select ON finance.payment_allocations FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY payment_allocations_insert ON finance.payment_allocations FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

-- fn_finance_webhooks: the registry. Its lookup reads every active account
-- (the webhook has no scope yet: that is what it looks up); it inserts only
-- into the caller's scope. The role has no login and runs only its two
-- functions.
CREATE POLICY provider_accounts_webhooks_select ON finance.provider_accounts FOR SELECT
  TO fn_finance_webhooks
  USING (true);
CREATE POLICY provider_accounts_webhooks_insert ON finance.provider_accounts FOR INSERT
  TO fn_finance_webhooks
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

-- fn_finance_payments: only what is billed to, or opened by, the calling
-- person. Lines, taxes, credit notes and allocations are read only through
-- invoice_open_minor() for an invoice the definer already matched to the
-- caller, so their policies do not repeat that join.
CREATE POLICY invoices_payer_select ON finance.invoices FOR SELECT TO fn_finance_payments
  USING (bill_to_person_id = (SELECT app.person_id()));
CREATE POLICY fee_schedule_versions_payer_select ON finance.fee_schedule_versions FOR SELECT
  TO fn_finance_payments
  USING (true);
CREATE POLICY fee_schedules_payer_select ON finance.fee_schedules FOR SELECT
  TO fn_finance_payments
  USING (true);
CREATE POLICY invoice_installments_payer_select ON finance.invoice_installments FOR SELECT
  TO fn_finance_payments
  USING (true);
CREATE POLICY invoice_lines_payer_select ON finance.invoice_lines FOR SELECT
  TO fn_finance_payments
  USING (true);
CREATE POLICY invoice_line_taxes_payer_select ON finance.invoice_line_taxes FOR SELECT
  TO fn_finance_payments
  USING (true);
CREATE POLICY credit_notes_payer_select ON finance.credit_notes FOR SELECT
  TO fn_finance_payments
  USING (true);
CREATE POLICY credit_note_lines_payer_select ON finance.credit_note_lines FOR SELECT
  TO fn_finance_payments
  USING (true);
CREATE POLICY credit_note_line_taxes_payer_select ON finance.credit_note_line_taxes FOR SELECT
  TO fn_finance_payments
  USING (true);
CREATE POLICY payment_allocations_payer_select ON finance.payment_allocations FOR SELECT
  TO fn_finance_payments
  USING (true);
CREATE POLICY provider_accounts_payer_select ON finance.provider_accounts FOR SELECT
  TO fn_finance_payments
  USING (status = 'active');
CREATE POLICY checkout_sessions_payer_select ON finance.checkout_sessions FOR SELECT
  TO fn_finance_payments
  USING (payer_person_id = (SELECT app.person_id()));
CREATE POLICY checkout_sessions_payer_insert ON finance.checkout_sessions FOR INSERT
  TO fn_finance_payments
  WITH CHECK (payer_person_id = (SELECT app.person_id()));
CREATE POLICY checkout_sessions_payer_update ON finance.checkout_sessions FOR UPDATE
  TO fn_finance_payments
  USING (payer_person_id = (SELECT app.person_id()))
  WITH CHECK (payer_person_id = (SELECT app.person_id()));
CREATE POLICY payments_payer_select ON finance.payments FOR SELECT TO fn_finance_payments
  USING (payer_person_id = (SELECT app.person_id()));

-- The payer's own idempotency keys (the checkout route): a student has no
-- tenant scope, so self rows use the HQ tenant as their namespace, which is
-- never in a student's scope (data model 2.19.5, as franchise keys).
CREATE POLICY idempotency_keys_select_self ON finance.idempotency_keys FOR SELECT TO app_api
  USING (tenant_id = app.hq_tenant_id() AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_insert_self ON finance.idempotency_keys FOR INSERT TO app_api
  WITH CHECK (tenant_id = app.hq_tenant_id() AND principal_id = (SELECT app.person_id()));

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON finance.provider_accounts, finance.checkout_sessions, finance.provider_events,
  finance.payments, finance.payment_allocations
  TO app_api;
GRANT UPDATE (status) ON finance.checkout_sessions TO app_api;
GRANT INSERT (tenant_id, provider_account_id, provider_event_id, event_type, payload_sha256,
              result)
  ON finance.provider_events TO app_api;
GRANT INSERT (tenant_id, provider_account_id, provider_event_row_id, checkout_session_id,
              provider_payment_ref, payer_person_id, amount_minor, currency, status,
              receipt_number, journal_entry_id, captured_at, payment_date)
  ON finance.payments TO app_api;
GRANT INSERT (tenant_id, payment_id, invoice_id, currency, amount_minor, reverses_allocation_id,
              journal_entry_id)
  ON finance.payment_allocations TO app_api;
GRANT EXECUTE ON FUNCTION finance.invoice_open_minor(uuid, uuid) TO app_api, fn_finance_payments;
GRANT EXECUTE ON FUNCTION finance.invoice_min_payment_minor(uuid, uuid) TO fn_finance_payments;
GRANT EXECUTE ON FUNCTION finance.require_payment_webhook(),
  finance.two_line_entry_valid(uuid, uuid, text, text, bigint)
  TO app_api;
GRANT EXECUTE ON FUNCTION finance.invoice_total_minor(uuid, uuid) TO fn_finance_payments;

GRANT USAGE ON SCHEMA finance, app TO fn_finance_webhooks, fn_finance_payments;
GRANT EXECUTE ON FUNCTION app.person_id(), app.uuidv7() TO fn_finance_webhooks, fn_finance_payments;
GRANT EXECUTE ON FUNCTION app.tenant_ids(), app.hq_tenant_id() TO fn_finance_webhooks;
GRANT SELECT ON finance.provider_accounts, finance.provider_account_keys TO fn_finance_webhooks;
GRANT INSERT (tenant_id, provider, account_ref, currency, time_zone, config_secret_ref, created_by)
  ON finance.provider_accounts TO fn_finance_webhooks;
GRANT INSERT ON finance.provider_account_keys TO fn_finance_webhooks;
GRANT SELECT ON finance.invoices, finance.fee_schedule_versions, finance.fee_schedules,
  finance.invoice_installments, finance.invoice_lines, finance.invoice_line_taxes,
  finance.credit_notes, finance.credit_note_lines, finance.credit_note_line_taxes,
  finance.payment_allocations, finance.provider_accounts, finance.checkout_sessions,
  finance.payments
  TO fn_finance_payments;
GRANT INSERT (tenant_id, invoice_id, payer_person_id, provider_account_id, amount_minor, currency,
              disclosure_id)
  ON finance.checkout_sessions TO fn_finance_payments;
GRANT UPDATE (status, provider_session_ref, checkout_url, expires_at)
  ON finance.checkout_sessions TO fn_finance_payments;

REVOKE ALL ON FUNCTION finance.open_provider_account(uuid, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.lookup_provider_account(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.open_checkout_session(uuid, bigint, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.record_checkout_opened(uuid, text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.payer_checkout_session(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finance.open_provider_account(uuid, text, text, text, text, text),
  finance.lookup_provider_account(text, text),
  finance.open_checkout_session(uuid, bigint, uuid, uuid, text),
  finance.record_checkout_opened(uuid, text, text, timestamptz),
  finance.payer_checkout_session(uuid)
  TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA finance TO fn_finance_webhooks, fn_finance_payments;
ALTER FUNCTION finance.open_provider_account(uuid, text, text, text, text, text)
  OWNER TO fn_finance_webhooks;
ALTER FUNCTION finance.lookup_provider_account(text, text) OWNER TO fn_finance_webhooks;
ALTER FUNCTION finance.open_checkout_session(uuid, bigint, uuid, uuid, text) OWNER TO fn_finance_payments;
ALTER FUNCTION finance.record_checkout_opened(uuid, text, text, timestamptz)
  OWNER TO fn_finance_payments;
ALTER FUNCTION finance.payer_checkout_session(uuid) OWNER TO fn_finance_payments;
REVOKE CREATE ON SCHEMA finance FROM fn_finance_webhooks, fn_finance_payments;
