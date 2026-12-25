-- Deposit fees and deposit invoices (Milestone 2 task 5; follow-up of
-- Milestone 1 tasks 18, 27 and 31; Decisions 55, Q-8; SRS CMS-FIN-01,
-- CMS-FIN-02, CMS-ADM-04; database design D3, D5, D9).
--
-- The setting: an intake asks for a deposit when HQ's approved `hq_default`
-- fee schedule in force for its program holds a fee item of the new kind
-- `deposit` for that intake (finance.intake_deposit()). No item, no
-- deposit: off by default, and switched on or off per intake only through
-- the two-person fee approval (CMS-FIN-01). A deposit item always names its
-- intake. The public catalog is unchanged (its reader sees no deposit).
--
-- Billing an applicant (decision log 2026-12-26, decided here): an invoice
-- may bill an applicant who has no student record only as a deposit
-- invoice: in the HQ book (HQ collects pilot fees, Q-8), naming the pending
-- deposit condition of the applicant's accepted offer
-- (`deposit_condition_id`, a loose reference to admissions, D9; the API
-- asks admissions.deposit_billing_facts() first), with deposit lines only,
-- and at most one live invoice per condition. A student invoice never
-- carries a deposit line.
--
-- Paid: finance.deposit_invoice_states() (owner fn_finance_deposits) tells
-- the admissions worker, per condition, whether its issued deposit invoice
-- is paid by succeeded hosted-checkout payments (posted only from the
-- verified webhook, task 31), has received any, and is due. Money
-- stays exact: integer minor units, no rounding.
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads the functions' `SELECT ... INTO` as unqualified DML in a file whose functions set search_path; every table is schema-qualified and nothing touches the audit schema
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_finance_deposits (D3), executable only by app_api and app_worker as FUNCTION_GRANTS lists; exact grants and policies of the RLS manifest entries

-- ---------------------------------------------------------------------------
-- The deposit fee kind
-- ---------------------------------------------------------------------------

-- The wider checks are added NOT VALID here; the narrower ones they replace
-- are dropped after the deploy, where these are validated (20270139000210,
-- D20). Until then no deposit item can be saved, so the deposit stays off.
ALTER TABLE finance.fee_items
  ADD CONSTRAINT fee_items_kind_known_v2 CHECK (kind = ANY (ARRAY[
    'tuition', 'application', 'royalty', 'marketing', 'service', 'initial', 'renewal',
    'per_student', 'deposit'])) NOT VALID,
  ADD CONSTRAINT fee_items_deposit_intake CHECK (kind <> 'deposit' OR intake_id IS NOT NULL)
    NOT VALID;

-- finance.intake_deposit()'s owner sees HQ default schedules, their
-- approved versions and deposit items only.
CREATE POLICY fee_schedules_deposit_select ON finance.fee_schedules FOR SELECT
  TO fn_finance_deposits
  USING (tenant_id = (SELECT app.hq_tenant_id()) AND scope = 'hq_default');
CREATE POLICY fee_schedule_versions_deposit_select ON finance.fee_schedule_versions FOR SELECT
  TO fn_finance_deposits
  USING (tenant_id = (SELECT app.hq_tenant_id()) AND status = 'approved');
CREATE POLICY fee_items_deposit_select ON finance.fee_items FOR SELECT
  TO fn_finance_deposits
  USING (tenant_id = (SELECT app.hq_tenant_id()) AND kind = 'deposit');

-- The deposit of an intake on a day: the `deposit` item for p_intake_id in
-- an HQ `hq_default` schedule's approved version in force on p_on (the
-- latest start on or before it; NULL: today in UTC, the database's clock,
-- the same clock that dates the offer). No row: the intake asks for no
-- deposit.
CREATE FUNCTION finance.intake_deposit(p_intake_id uuid, p_on date)
  RETURNS TABLE (fee_schedule_version_id uuid, fee_item_id uuid, currency text,
                 amount_minor bigint)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_hq uuid := app.hq_tenant_id();
  v_on date := COALESCE(p_on, (pg_catalog.now() AT TIME ZONE 'UTC')::date);
BEGIN
  IF p_intake_id IS NULL THEN
    RAISE EXCEPTION 'finance.request_invalid: the intake is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
    WITH in_force AS (
      SELECT DISTINCT ON (s.id) v.id AS v_id, v.currency AS v_currency
        FROM finance.fee_schedules s
        JOIN finance.fee_schedule_versions v
          ON v.tenant_id = s.tenant_id AND v.fee_schedule_id = s.id
       WHERE s.tenant_id = v_hq AND s.scope = 'hq_default'
         AND v.status = 'approved' AND v.effective_from <= v_on
       ORDER BY s.id, v.effective_from DESC
    )
    SELECT f.v_id, i.id, f.v_currency, i.amount_minor
      FROM in_force f
      JOIN finance.fee_items i ON i.tenant_id = v_hq AND i.fee_schedule_version_id = f.v_id
     WHERE i.kind = 'deposit' AND i.intake_id = p_intake_id
     ORDER BY i.created_at, i.id
     LIMIT 1;
END
$fn$;
COMMENT ON FUNCTION finance.intake_deposit(uuid, date) IS
  'The deposit an intake asks for, from HQ''s approved fee version in force; none when it asks for none (Milestone 2 task 5).';

-- ---------------------------------------------------------------------------
-- Deposit invoices
-- ---------------------------------------------------------------------------

ALTER TABLE finance.invoices
  ADD COLUMN deposit_condition_id uuid,
  ADD CONSTRAINT invoices_bill_to_kind_known_v2 CHECK (bill_to_kind = ANY (ARRAY[
    'student', 'applicant'])) NOT VALID,
  ADD CONSTRAINT invoices_applicant_deposit CHECK (
    (bill_to_kind = 'applicant') = (deposit_condition_id IS NOT NULL)) NOT VALID;
COMMENT ON COLUMN finance.invoices.deposit_condition_id IS 'class=internal; the admissions deposit condition a deposit invoice bills (loose reference, D9)';

-- One live deposit invoice per condition: the unique index of
-- 20270139000205 (built CONCURRENTLY, D20).

GRANT INSERT (bill_to_kind, deposit_condition_id) ON finance.invoices TO app_api;

-- An applicant is billed only by a deposit invoice of the HQ book, whose
-- condition never changes.
CREATE FUNCTION finance.guard_deposit_invoice() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.bill_to_kind = 'applicant' AND NEW.tenant_id <> app.hq_tenant_id() THEN
      RAISE EXCEPTION 'finance.deposit_invoice_invalid: a deposit is billed in the HQ book'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.deposit_condition_id IS DISTINCT FROM OLD.deposit_condition_id THEN
    RAISE EXCEPTION 'finance.document_immutable: a draft keeps its terms; cancel it and draft again'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_deposit_invoice() IS
  'Invoice guard: an applicant is billed only by a deposit invoice of the HQ book, whose condition never changes (Milestone 2 task 5).';
-- Named to fire before guard_change (triggers fire in name order), so an
-- applicant invoice outside HQ's book is refused for that reason first.
CREATE TRIGGER deposit_guard BEFORE INSERT OR UPDATE ON finance.invoices
  FOR EACH ROW EXECUTE FUNCTION finance.guard_deposit_invoice();

-- A deposit invoice holds one deposit line and nothing else; a student
-- invoice never a deposit line.
CREATE FUNCTION finance.guard_deposit_invoice_line() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_kind text;
BEGIN
  SELECT i.bill_to_kind INTO v_kind
    FROM finance.invoices i
   WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.invoice_id;
  IF (v_kind = 'applicant') <> (NEW.fee_kind = 'deposit')
     OR (v_kind = 'applicant' AND (NEW.quantity <> 1 OR NEW.line_no <> 1)) THEN
    RAISE EXCEPTION 'finance.deposit_invoice_invalid: a deposit invoice holds one deposit line, a student invoice none'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_deposit_invoice_line() IS
  'Invoice line guard: a deposit invoice holds one deposit line, a student invoice none (Milestone 2 task 5).';
CREATE TRIGGER guard_deposit BEFORE INSERT ON finance.invoice_lines
  FOR EACH ROW EXECUTE FUNCTION finance.guard_deposit_invoice_line();

-- ---------------------------------------------------------------------------
-- Which deposit conditions are paid (app_worker)
-- ---------------------------------------------------------------------------

CREATE POLICY invoices_deposit_select ON finance.invoices FOR SELECT
  TO fn_finance_deposits
  USING (tenant_id = (SELECT app.hq_tenant_id()) AND bill_to_kind = 'applicant' AND status = 'issued');
CREATE POLICY invoice_lines_deposit_select ON finance.invoice_lines FOR SELECT
  TO fn_finance_deposits
  USING (tenant_id = (SELECT app.hq_tenant_id()) AND fee_kind = 'deposit');
CREATE POLICY invoice_line_taxes_deposit_select ON finance.invoice_line_taxes FOR SELECT
  TO fn_finance_deposits
  USING (tenant_id = (SELECT app.hq_tenant_id()));
CREATE POLICY payment_allocations_deposit_select ON finance.payment_allocations FOR SELECT
  TO fn_finance_deposits
  USING (tenant_id = (SELECT app.hq_tenant_id()));
CREATE POLICY payments_deposit_select ON finance.payments FOR SELECT
  TO fn_finance_deposits
  USING (tenant_id = (SELECT app.hq_tenant_id()) AND status = 'succeeded' AND checkout_session_id IS NOT NULL);
GRANT USAGE ON SCHEMA finance, app TO fn_finance_deposits;
GRANT EXECUTE ON FUNCTION app.hq_tenant_id() TO fn_finance_deposits;
GRANT SELECT (tenant_id, id, scope) ON finance.fee_schedules TO fn_finance_deposits;
GRANT SELECT (tenant_id, id, fee_schedule_id, status, effective_from, currency)
  ON finance.fee_schedule_versions TO fn_finance_deposits;
GRANT SELECT (tenant_id, id, fee_schedule_version_id, kind, intake_id, amount_minor, created_at)
  ON finance.fee_items TO fn_finance_deposits;
GRANT SELECT (tenant_id, id, bill_to_kind, status, deposit_condition_id, due_on)
  ON finance.invoices TO fn_finance_deposits;
CREATE POLICY invoice_installments_deposit_select ON finance.invoice_installments FOR SELECT
  TO fn_finance_deposits
  USING (tenant_id = (SELECT app.hq_tenant_id()));
GRANT SELECT (tenant_id, invoice_id, due_on) ON finance.invoice_installments
  TO fn_finance_deposits;
GRANT SELECT (tenant_id, invoice_id, fee_kind, amount_minor)
  ON finance.invoice_lines TO fn_finance_deposits;
GRANT SELECT (tenant_id, invoice_id, tax_minor) ON finance.invoice_line_taxes TO fn_finance_deposits;
GRANT SELECT (tenant_id, payment_id, invoice_id, amount_minor)
  ON finance.payment_allocations TO fn_finance_deposits;
GRANT SELECT (tenant_id, id, status, checkout_session_id) ON finance.payments
  TO fn_finance_deposits;

-- Issued credit notes lower what is owed, as finance.invoice_open_minor().
CREATE POLICY credit_notes_deposit_select ON finance.credit_notes FOR SELECT
  TO fn_finance_deposits
  USING (tenant_id = (SELECT app.hq_tenant_id()) AND status = 'issued');
CREATE POLICY credit_note_lines_deposit_select ON finance.credit_note_lines FOR SELECT
  TO fn_finance_deposits
  USING (tenant_id = (SELECT app.hq_tenant_id()));
CREATE POLICY credit_note_line_taxes_deposit_select ON finance.credit_note_line_taxes FOR SELECT
  TO fn_finance_deposits
  USING (tenant_id = (SELECT app.hq_tenant_id()));
GRANT SELECT (tenant_id, id, invoice_id, status) ON finance.credit_notes TO fn_finance_deposits;
GRANT SELECT (tenant_id, credit_note_id, invoice_id, amount_minor)
  ON finance.credit_note_lines TO fn_finance_deposits;
GRANT SELECT (tenant_id, credit_note_id, tax_minor) ON finance.credit_note_line_taxes
  TO fn_finance_deposits;

-- The state of the issued deposit invoice of each given deposit condition
-- (at most 500; conditions without one have no row): `paid` when net
-- allocations from succeeded hosted-checkout payments cover what it owes
-- (its total less issued credit notes, more than zero); `received` when any
-- such payment is allocated to it; `due` when its due date (or its last
-- installment's) has passed (the due day itself is still the applicant's),
-- by the database's clock. Exact minor
-- units.
CREATE FUNCTION finance.deposit_invoice_states(p_condition_ids uuid[])
  RETURNS TABLE (condition_id uuid, paid boolean, received boolean, due boolean)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_condition_ids IS NULL OR pg_catalog.cardinality(p_condition_ids) > 500 THEN
    RAISE EXCEPTION 'finance.request_invalid: at most 500 conditions'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
    WITH owed AS (
      SELECT i.tenant_id AS t_id, i.id AS i_id, i.deposit_condition_id AS c_id,
             COALESCE(i.due_on,
                      (SELECT max(n.due_on) FROM finance.invoice_installments n
                        WHERE n.tenant_id = i.tenant_id AND n.invoice_id = i.id)) AS due_on,
             (SELECT coalesce(sum(l.amount_minor), 0) FROM finance.invoice_lines l
               WHERE l.tenant_id = i.tenant_id AND l.invoice_id = i.id)
           + (SELECT coalesce(sum(t.tax_minor), 0) FROM finance.invoice_line_taxes t
               WHERE t.tenant_id = i.tenant_id AND t.invoice_id = i.id)
           - (SELECT coalesce(sum(cl.amount_minor), 0)
                FROM finance.credit_note_lines cl
                JOIN finance.credit_notes cn
                  ON cn.tenant_id = cl.tenant_id AND cn.id = cl.credit_note_id
               WHERE cl.tenant_id = i.tenant_id AND cl.invoice_id = i.id)
           - (SELECT coalesce(sum(ct.tax_minor), 0)
                FROM finance.credit_note_line_taxes ct
                JOIN finance.credit_notes cn
                  ON cn.tenant_id = ct.tenant_id AND cn.id = ct.credit_note_id
               WHERE ct.tenant_id = i.tenant_id AND cn.invoice_id = i.id) AS owed_minor,
             (SELECT coalesce(sum(a.amount_minor), 0)
                FROM finance.payment_allocations a
                JOIN finance.payments p ON p.tenant_id = a.tenant_id AND p.id = a.payment_id
               WHERE a.tenant_id = i.tenant_id AND a.invoice_id = i.id) AS checkout_minor
        FROM finance.invoices i
       WHERE i.deposit_condition_id = ANY (p_condition_ids)
         AND i.bill_to_kind = 'applicant' AND i.status = 'issued'
    )
    SELECT o.c_id,
           pg_catalog.bool_or(o.owed_minor > 0 AND o.checkout_minor >= o.owed_minor),
           pg_catalog.bool_or(o.checkout_minor > 0),
           pg_catalog.bool_or(o.due_on < (pg_catalog.now() AT TIME ZONE 'UTC')::date)
      FROM owed o
     GROUP BY o.c_id;
END
$fn$;
COMMENT ON FUNCTION finance.deposit_invoice_states(uuid[]) IS
  'Whether each deposit condition''s issued invoice is paid through hosted checkout, has received a payment, and is due (Milestone 2 task 5).';

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  finance.intake_deposit(uuid, date),
  finance.guard_deposit_invoice(),
  finance.guard_deposit_invoice_line(),
  finance.deposit_invoice_states(uuid[])
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finance.intake_deposit(uuid, date) TO app_api;
GRANT EXECUTE ON FUNCTION finance.deposit_invoice_states(uuid[]) TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA finance TO fn_finance_deposits;
ALTER FUNCTION finance.intake_deposit(uuid, date) OWNER TO fn_finance_deposits;
ALTER FUNCTION finance.deposit_invoice_states(uuid[]) OWNER TO fn_finance_deposits;
REVOKE CREATE ON SCHEMA finance FROM fn_finance_deposits;
