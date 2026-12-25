-- Billing follow-ups (Milestone 2 task 7; SRS CMS-FIN-01, HEF-03; owner
-- decision 2026-12-21 on PR #55, Milestone 1 task 44; decision log
-- 2026-12-22 on task 31 and its `TODO(M1-18)`; database design D6, D9).
--
-- 1. The award text recorded on an invoice at issue. The owner decided that
--    before paying, the student sees "the awarding body and recognition
--    notes recorded on the invoice when it was issued", and that invoices
--    carry "the program enrollment reference and a copy of the award text
--    taken at issue (with its disclosure id)". At issue the API finds the
--    student's program enrollment of the invoice's program (sis, its own
--    transaction) and the awarding body and recognition notes of that
--    enrollment's program authorization, word for word (compliance, its own
--    transaction; HEF-03), and writes them here with the issue. They are
--    written only in the draft -> issued step and never change after it
--    (an issued invoice never changes, finance.guard_invoice_change()). An
--    invoice with no program, or whose student has no enrollment of it in
--    the book's view, carries none, and checkout keeps the program check of
--    task 31 for it.
-- 2. Checkout matches the recorded award text: a checkout session of an
--    invoice that carries an award disclosure must name that disclosure;
--    another one is refused with `finance.disclosure_mismatch` (the code
--    finance.open_checkout_session() already answers for another program).
--    The API asks first through the payer definer
--    finance.payer_invoice_award() (owner fn_finance_payments) and refuses
--    before finance.open_checkout_session(), whose reuse of a live session
--    would otherwise skip an insert-time check; a BEFORE INSERT trigger on
--    finance.checkout_sessions checks every new session again, failing
--    closed. The payer's definer of task 31 is not replaced.
--
-- The all-or-none check is added NOT VALID here and validated in the
-- post-deploy file 20270115000010 (existing invoices have none of the
-- columns, so it holds).
--
-- migration-safety: allow GRANT, AUDIT_SCHEMA, SECURITY_DEFINER, OWNER_TO -- reason: column update grants to app_api on finance.invoices for the four award columns, as the RLS manifest lists; one payer definer owned by the NOLOGIN fn_finance_payments (D3), executable only by app_api; nothing names the audit schema (the text gate reads the BEFORE INSERT and UPDATE trigger clauses as unqualified DML)

ALTER TABLE finance.invoices ADD COLUMN program_enrollment_id uuid;
ALTER TABLE finance.invoices ADD COLUMN award_disclosure_id uuid;
ALTER TABLE finance.invoices ADD COLUMN award_awarding_body text;
ALTER TABLE finance.invoices ADD COLUMN award_recognition_notes text;
COMMENT ON COLUMN finance.invoices.program_enrollment_id IS 'class=internal';
COMMENT ON COLUMN finance.invoices.award_disclosure_id IS 'class=internal';
COMMENT ON COLUMN finance.invoices.award_awarding_body IS 'class=internal';
COMMENT ON COLUMN finance.invoices.award_recognition_notes IS 'class=internal';

-- The four go together, in the shapes of compliance.program_authorizations
-- (an awarding body of 1 to 300 characters without control characters,
-- notes of at most 2,000), and only on an issued invoice.
ALTER TABLE finance.invoices ADD CONSTRAINT invoices_award_text CHECK (
  (program_enrollment_id IS NULL AND award_disclosure_id IS NULL
   AND award_awarding_body IS NULL AND award_recognition_notes IS NULL)
  OR (status = 'issued' AND program_enrollment_id IS NOT NULL
      AND award_disclosure_id IS NOT NULL
      AND award_awarding_body IS NOT NULL AND award_recognition_notes IS NOT NULL
      AND char_length(award_awarding_body) BETWEEN 1 AND 300
      AND award_awarding_body !~ '[[:cntrl:]]'
      AND char_length(award_recognition_notes) <= 2000)) NOT VALID;

-- The award columns are written only in the draft -> issued step.
CREATE FUNCTION finance.guard_invoice_award_text() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF (NEW.program_enrollment_id, NEW.award_disclosure_id, NEW.award_awarding_body,
      NEW.award_recognition_notes)
     IS DISTINCT FROM
     (OLD.program_enrollment_id, OLD.award_disclosure_id, OLD.award_awarding_body,
      OLD.award_recognition_notes)
     AND NOT (OLD.status = 'draft' AND NEW.status = 'issued') THEN
    RAISE EXCEPTION 'finance.document_immutable: the award text is recorded only at issue'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_invoice_award_text() IS
  'BEFORE UPDATE trigger: an invoice''s award text is written only when it is issued (HEF-03, owner decision 2026-12-21).';
REVOKE ALL ON FUNCTION finance.guard_invoice_award_text() FROM PUBLIC;

CREATE TRIGGER guard_award_text BEFORE UPDATE ON finance.invoices
  FOR EACH ROW EXECUTE FUNCTION finance.guard_invoice_award_text();

-- A checkout of an invoice with a recorded award disclosure names that
-- disclosure (task 7; the payer's definer reads the same invoice row under
-- its own policies, fn_finance_payments).
CREATE FUNCTION finance.match_checkout_award() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_disclosure uuid;
BEGIN
  SELECT i.award_disclosure_id INTO v_disclosure
    FROM finance.invoices i
   WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.invoice_id;
  -- Fail closed: a session of an invoice the inserter cannot see is refused.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finance.invoice_not_found: no issued invoice of the caller has this id'
      USING ERRCODE = 'no_data_found';
  END IF;
  IF v_disclosure IS NOT NULL AND v_disclosure IS DISTINCT FROM NEW.disclosure_id THEN
    RAISE EXCEPTION 'finance.disclosure_mismatch: the award text confirmed is not the one recorded on the invoice'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.match_checkout_award() IS
  'BEFORE INSERT trigger: a checkout names the award disclosure recorded on its invoice at issue (HEF-03, Milestone 2 task 7).';
REVOKE ALL ON FUNCTION finance.match_checkout_award() FROM PUBLIC;

CREATE TRIGGER match_award BEFORE INSERT ON finance.checkout_sessions
  FOR EACH ROW EXECUTE FUNCTION finance.match_checkout_award();

-- The award disclosure recorded on the caller's own issued invoice, or NULL
-- (none recorded, or not the caller's issued invoice: open_checkout_session
-- then refuses it as not found). Checkout asks before it opens or reuses a
-- session (task 7 domain review: a reused session inserts nothing).
CREATE FUNCTION finance.payer_invoice_award(p_invoice_id uuid) RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT i.award_disclosure_id FROM finance.invoices i
   WHERE i.id = p_invoice_id AND i.bill_to_person_id = app.person_id()
     AND i.status = 'issued'
$fn$;
COMMENT ON FUNCTION finance.payer_invoice_award(uuid) IS
  'The award disclosure recorded on the caller''s own issued invoice, or NULL (HEF-03, Milestone 2 task 7).';
REVOKE ALL ON FUNCTION finance.payer_invoice_award(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finance.payer_invoice_award(uuid) TO app_api;
-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA finance TO fn_finance_payments;
ALTER FUNCTION finance.payer_invoice_award(uuid) OWNER TO fn_finance_payments;
REVOKE CREATE ON SCHEMA finance FROM fn_finance_payments;

GRANT UPDATE (program_enrollment_id, award_disclosure_id, award_awarding_body,
              award_recognition_notes)
  ON finance.invoices TO app_api;
