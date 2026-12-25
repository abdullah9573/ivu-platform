-- The franchise view of the HQ book (Milestone 2 task 8b; SRS CMS-FIN-06,
-- OPS-01; decision log 2026-12-27, Milestone 1 task 66 open question 1;
-- Q-8: HQ collects pilot tuition into its own book; database design D3, D9).
--
-- A franchise's finance staff see their own book under RLS, but the
-- tuition HQ collects for their students sits in the HQ book, out of their
-- scope. finance.franchise_hq_invoices() shows them exactly that part: the
-- HQ book's issued invoices of the franchise's own linked students
-- (sis.franchise_billing_students(), never a list from the application),
-- priced from HQ's default fees or the franchise's own local tuition (never
-- another franchise's), with the amounts the reports need. HQ-default
-- tuition is thereby attributed to the student's franchise. The definer
-- checks the caller's `finance.report.read` on the franchise first
-- (core.caller_holds_finance_report_permission()) and refuses HQ itself.
-- It answers student ids, dates, intakes and amounts only: no number, name
-- or bill-to detail. Its owner, the NOLOGIN fn_finance_franchise_view, reads
-- only HQ-book rows of the tables below, through its own policies, and
-- writes nothing.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: read grants and policies for the NOLOGIN fn_finance_franchise_view on HQ-book rows, as the RLS manifest lists; one definer it owns, executable only by app_api

GRANT USAGE ON SCHEMA finance, app TO fn_finance_franchise_view;
GRANT EXECUTE ON FUNCTION app.person_id(), app.hq_tenant_id() TO fn_finance_franchise_view;
GRANT EXECUTE ON FUNCTION finance.invoice_total_minor(uuid, uuid) TO fn_finance_franchise_view;
-- Only the columns the definer reads (task 8b security review): never a
-- provider reference, payer, actor or journal link of the HQ book.
GRANT SELECT (tenant_id, id, bill_to_person_id, fee_tenant_id, currency, status, issued_on,
              issued_at, due_on)
  ON finance.invoices TO fn_finance_franchise_view;
GRANT SELECT (tenant_id, invoice_id, amount_minor, fee_kind, intake_id)
  ON finance.invoice_lines TO fn_finance_franchise_view;
GRANT SELECT (tenant_id, invoice_id, tax_minor)
  ON finance.invoice_line_taxes TO fn_finance_franchise_view;
GRANT SELECT (tenant_id, invoice_id, installment_no, due_on, amount_minor)
  ON finance.invoice_installments TO fn_finance_franchise_view;
GRANT SELECT (tenant_id, id, invoice_id, status, issued_on)
  ON finance.credit_notes TO fn_finance_franchise_view;
GRANT SELECT (tenant_id, credit_note_id, invoice_id, amount_minor)
  ON finance.credit_note_lines TO fn_finance_franchise_view;
GRANT SELECT (tenant_id, credit_note_id, tax_minor)
  ON finance.credit_note_line_taxes TO fn_finance_franchise_view;
GRANT SELECT (tenant_id, id, payment_date)
  ON finance.payments TO fn_finance_franchise_view;
GRANT SELECT (tenant_id, payment_id, invoice_id, amount_minor)
  ON finance.payment_allocations TO fn_finance_franchise_view;

CREATE POLICY franchise_view_select ON finance.invoices FOR SELECT
  TO fn_finance_franchise_view USING (tenant_id = (SELECT app.hq_tenant_id()));
CREATE POLICY franchise_view_select ON finance.invoice_lines FOR SELECT
  TO fn_finance_franchise_view USING (tenant_id = (SELECT app.hq_tenant_id()));
CREATE POLICY franchise_view_select ON finance.invoice_line_taxes FOR SELECT
  TO fn_finance_franchise_view USING (tenant_id = (SELECT app.hq_tenant_id()));
CREATE POLICY franchise_view_select ON finance.invoice_installments FOR SELECT
  TO fn_finance_franchise_view USING (tenant_id = (SELECT app.hq_tenant_id()));
CREATE POLICY franchise_view_select ON finance.credit_notes FOR SELECT
  TO fn_finance_franchise_view USING (tenant_id = (SELECT app.hq_tenant_id()));
CREATE POLICY franchise_view_select ON finance.credit_note_lines FOR SELECT
  TO fn_finance_franchise_view USING (tenant_id = (SELECT app.hq_tenant_id()));
CREATE POLICY franchise_view_select ON finance.credit_note_line_taxes FOR SELECT
  TO fn_finance_franchise_view USING (tenant_id = (SELECT app.hq_tenant_id()));
CREATE POLICY franchise_view_select ON finance.payments FOR SELECT
  TO fn_finance_franchise_view USING (tenant_id = (SELECT app.hq_tenant_id()));
CREATE POLICY franchise_view_select ON finance.payment_allocations FOR SELECT
  TO fn_finance_franchise_view USING (tenant_id = (SELECT app.hq_tenant_id()));

-- The HQ book's issued invoices of the franchise's students that were
-- issued while the franchise held the student (a link open at the issue
-- time) and by the end of the period, and are still open at its end or
-- had activity in it (issued or collected), at most p_cap * 10 + 1 of them: total, what was credited and paid by its end (kept
-- apart for the ageing, task 8), what was collected in it, the tuition
-- intake (copied onto the line, task 8; no line predates that copy, since
-- nothing was deployed before it) and the installments as text. Sums of
-- bigint are numeric in PostgreSQL; minor units always fit a bigint (D5).
CREATE FUNCTION finance.franchise_hq_invoices(p_franchise_id uuid, p_from date, p_to date,
                                              p_cap integer)
  RETURNS TABLE (person_id uuid, currency text, issued_on date, intake_id uuid,
                 total_minor bigint, credited_minor bigint, paid_minor bigint,
                 collected_minor bigint, installments json)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
BEGIN
  IF p_franchise_id IS NULL OR p_from IS NULL OR p_to IS NULL OR p_from > p_to
     OR p_to - p_from > 365 OR p_cap IS NULL OR p_cap < 0 OR p_cap > 10000 THEN
    RAISE EXCEPTION 'finance.report_period_invalid: a period of one day to one year'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_franchise_id = app.hq_tenant_id()
     OR NOT core.caller_holds_finance_report_permission(p_franchise_id) THEN
    RAISE EXCEPTION 'finance.report_permission: only the franchise''s finance staff see this'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY
  SELECT v.person_id, v.currency, v.issued_on, v.intake_id, v.total_minor, v.credited_minor,
         v.paid_minor, v.collected_minor, v.installments
    FROM (
  SELECT i.bill_to_person_id AS person_id, i.currency, i.issued_on,
         (SELECT min(l.intake_id::text)::uuid FROM finance.invoice_lines l
           WHERE l.tenant_id = i.tenant_id AND l.invoice_id = i.id AND l.fee_kind = 'tuition')
           AS intake_id,
         finance.invoice_total_minor(i.tenant_id, i.id) AS total_minor,
         ((SELECT coalesce(sum(cl.amount_minor), 0) FROM finance.credit_note_lines cl
            JOIN finance.credit_notes c ON c.tenant_id = cl.tenant_id AND c.id = cl.credit_note_id
           WHERE cl.tenant_id = i.tenant_id AND cl.invoice_id = i.id
             AND c.status = 'issued' AND c.issued_on <= p_to)
         + (SELECT coalesce(sum(ct.tax_minor), 0) FROM finance.credit_note_line_taxes ct
              JOIN finance.credit_notes c ON c.tenant_id = ct.tenant_id AND c.id = ct.credit_note_id
             WHERE ct.tenant_id = i.tenant_id AND c.invoice_id = i.id
               AND c.status = 'issued' AND c.issued_on <= p_to))::bigint AS credited_minor,
         (SELECT coalesce(sum(a.amount_minor), 0) FROM finance.payment_allocations a
            JOIN finance.payments p ON p.tenant_id = a.tenant_id AND p.id = a.payment_id
           WHERE a.tenant_id = i.tenant_id AND a.invoice_id = i.id
             AND p.payment_date <= p_to)::bigint AS paid_minor,
         (SELECT coalesce(sum(a.amount_minor), 0) FROM finance.payment_allocations a
            JOIN finance.payments p ON p.tenant_id = a.tenant_id AND p.id = a.payment_id
           WHERE a.tenant_id = i.tenant_id AND a.invoice_id = i.id
             AND p.payment_date BETWEEN p_from AND p_to)::bigint AS collected_minor,
         coalesce(
           (SELECT json_agg(json_build_object('due', s.due_on::text, 'amount', s.amount_minor::text)
                            ORDER BY s.installment_no)
              FROM finance.invoice_installments s
             WHERE s.tenant_id = i.tenant_id AND s.invoice_id = i.id),
           json_build_array(json_build_object(
             'due', i.due_on::text,
             'amount', finance.invoice_total_minor(i.tenant_id, i.id)::text))) AS installments
    FROM finance.invoices i
   WHERE i.tenant_id = app.hq_tenant_id() AND i.status = 'issued' AND i.issued_on <= p_to
     AND i.fee_tenant_id IN (app.hq_tenant_id(), p_franchise_id)
     AND EXISTS (SELECT 1
                   FROM sis.franchise_billing_students(p_franchise_id, p_from, p_to) AS l
                  WHERE l.student_id = i.bill_to_person_id AND l.valid_from <= i.issued_at
                    AND (l.valid_to IS NULL OR i.issued_at < l.valid_to))
         ) v
   WHERE v.total_minor - v.credited_minor - v.paid_minor > 0
      OR v.issued_on BETWEEN p_from AND p_to OR v.collected_minor > 0
   ORDER BY v.person_id, v.currency, v.issued_on
   LIMIT p_cap * 10 + 1;
END
$fn$;
COMMENT ON FUNCTION finance.franchise_hq_invoices(uuid, date, date, integer) IS
  'The HQ book''s invoices of a franchise''s own linked students, for its finance staff (Milestone 2 task 8b; CMS-FIN-06, OPS-01).';

REVOKE ALL ON FUNCTION finance.franchise_hq_invoices(uuid, date, date, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finance.franchise_hq_invoices(uuid, date, date, integer) TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA finance TO fn_finance_franchise_view;
ALTER FUNCTION finance.franchise_hq_invoices(uuid, date, date, integer) OWNER TO fn_finance_franchise_view;
REVOKE CREATE ON SCHEMA finance FROM fn_finance_franchise_view;
