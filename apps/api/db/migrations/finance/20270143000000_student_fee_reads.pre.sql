-- A student's own fee reads (follow-up of Milestone 1 tasks 18 and 31 and
-- Milestone 2 task 7; SRS CMS-FIN-01, CMS-FIN-02, HEF-03; owner decision
-- 2026-12-21 on PR #55; frontend screen data "Fees", "Before you pay",
-- "Payment plan", "Payment history"; database design D3).
--
-- A student has no tenant scope on the book that bills them, so, as for the
-- checkout of task 31, every read runs through a definer owned by the
-- NOLOGIN fn_finance_payments, whose policies show only invoices billed to
-- the signed-in person (app.person_id(), never a person from a parameter):
--
-- - finance.payer_invoices(): the caller's issued invoices, newest first,
--   with total, credits, payments and installments, so the server computes
--   the balance and the state;
-- - finance.payer_invoice(id): one of them with its lines, installments and
--   the award text recorded at issue (task 7), word for word;
-- - finance.payer_plans(): the installments of the caller's open invoices
--   with a plan, in one statement;
-- - finance.payer_payments(): the caller's payments and succeeded refunds
--   (the refund as a negative amount), newest first.
--
-- Rows hold the invoice's own data only: never the bill-to details, a
-- provider reference, another person or another student's row.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: four read definers and one helper owned by the NOLOGIN fn_finance_payments (D3), the definers executable only by app_api; a read grant and policy on the caller's own refunds, as the RLS manifest lists

GRANT SELECT (tenant_id, id, invoice_id, payer_person_id, amount_minor, currency, status,
              refund_date)
  ON finance.refunds TO fn_finance_payments;
CREATE POLICY refunds_payer_select ON finance.refunds FOR SELECT TO fn_finance_payments
  USING (payer_person_id = (SELECT app.person_id()));

-- What issued credit notes took off one invoice (lines and taxes), run as
-- the owner inside the payer definers below.
CREATE FUNCTION finance.payer_invoice_credited_minor(p_tenant_id uuid, p_invoice_id uuid)
  RETURNS bigint
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN ((SELECT coalesce(sum(cl.amount_minor), 0) FROM finance.credit_note_lines cl
             JOIN finance.credit_notes c ON c.tenant_id = cl.tenant_id AND c.id = cl.credit_note_id
            WHERE cl.tenant_id = p_tenant_id AND cl.invoice_id = p_invoice_id
              AND c.status = 'issued')
          + (SELECT coalesce(sum(ct.tax_minor), 0) FROM finance.credit_note_line_taxes ct
               JOIN finance.credit_notes c ON c.tenant_id = ct.tenant_id AND c.id = ct.credit_note_id
              WHERE ct.tenant_id = p_tenant_id AND c.invoice_id = p_invoice_id
                AND c.status = 'issued'))::bigint;
REVOKE ALL ON FUNCTION finance.payer_invoice_credited_minor(uuid, uuid) FROM PUBLIC;

CREATE FUNCTION finance.payer_invoices()
  RETURNS TABLE (invoice_id uuid, invoice_number text, description text, currency text,
                 issued_on date, due_on date, total_minor bigint, credited_minor bigint,
                 paid_minor bigint, installments json)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT i.id, i.invoice_number,
         coalesce((SELECT l.description FROM finance.invoice_lines l
                    WHERE l.tenant_id = i.tenant_id AND l.invoice_id = i.id
                    ORDER BY l.line_no LIMIT 1), ''),
         i.currency, i.issued_on, i.due_on,
         finance.invoice_total_minor(i.tenant_id, i.id),
         finance.payer_invoice_credited_minor(i.tenant_id, i.id),
         (SELECT coalesce(sum(a.amount_minor), 0) FROM finance.payment_allocations a
           WHERE a.tenant_id = i.tenant_id AND a.invoice_id = i.id)::bigint,
         coalesce((SELECT json_agg(json_build_object(
                            'dueOn', s.due_on::text, 'amountMinor', s.amount_minor::text)
                          ORDER BY s.installment_no)
                     FROM finance.invoice_installments s
                    WHERE s.tenant_id = i.tenant_id AND s.invoice_id = i.id), '[]'::json)
    FROM finance.invoices i
   WHERE i.bill_to_person_id = app.person_id() AND i.status = 'issued'
   ORDER BY i.issued_on DESC, i.id
   LIMIT 200
$fn$;
COMMENT ON FUNCTION finance.payer_invoices() IS
  'The signed-in student''s own issued invoices with their totals, credits and payments (CMS-FIN-01).';

CREATE FUNCTION finance.payer_invoice(p_invoice_id uuid)
  RETURNS TABLE (invoice_id uuid, invoice_number text, description text, currency text,
                 issued_on date, due_on date, total_minor bigint, credited_minor bigint,
                 paid_minor bigint, lines json, installments json, program_id uuid,
                 award_disclosure_id uuid, award_awarding_body text,
                 award_recognition_notes text)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  -- One invoice read directly (task review: never the whole list for one row).
  SELECT i.id, i.invoice_number,
         coalesce((SELECT l.description FROM finance.invoice_lines l
                    WHERE l.tenant_id = i.tenant_id AND l.invoice_id = i.id
                    ORDER BY l.line_no LIMIT 1), ''),
         i.currency, i.issued_on, i.due_on,
         finance.invoice_total_minor(i.tenant_id, i.id),
         finance.payer_invoice_credited_minor(i.tenant_id, i.id),
         (SELECT coalesce(sum(a.amount_minor), 0) FROM finance.payment_allocations a
           WHERE a.tenant_id = i.tenant_id AND a.invoice_id = i.id)::bigint,
         coalesce((SELECT json_agg(json_build_object(
                            'lineNo', l.line_no, 'feeKind', l.fee_kind,
                            'description', l.description, 'amountMinor', l.amount_minor::text)
                          ORDER BY l.line_no)
                     FROM finance.invoice_lines l
                    WHERE l.tenant_id = i.tenant_id AND l.invoice_id = i.id), '[]'::json),
         coalesce((SELECT json_agg(json_build_object(
                            'dueOn', s.due_on::text, 'amountMinor', s.amount_minor::text)
                          ORDER BY s.installment_no)
                     FROM finance.invoice_installments s
                    WHERE s.tenant_id = i.tenant_id AND s.invoice_id = i.id), '[]'::json),
         (SELECT s.program_id FROM finance.fee_schedule_versions v
            JOIN finance.fee_schedules s ON s.tenant_id = v.tenant_id AND s.id = v.fee_schedule_id
           WHERE v.tenant_id = i.fee_tenant_id AND v.id = i.fee_schedule_version_id),
         i.award_disclosure_id, i.award_awarding_body, i.award_recognition_notes
    FROM finance.invoices i
   WHERE i.id = p_invoice_id AND i.bill_to_person_id = app.person_id() AND i.status = 'issued'
$fn$;
COMMENT ON FUNCTION finance.payer_invoice(uuid) IS
  'One of the signed-in student''s issued invoices with its lines, installments and recorded award text (CMS-FIN-01, HEF-03).';

-- The installments of the caller's open issued invoices with two or more of
-- them, in one statement (the payment plan).
CREATE FUNCTION finance.payer_plans()
  RETURNS TABLE (invoice_id uuid, invoice_number text, currency text, total_minor bigint,
                 credited_minor bigint, paid_minor bigint, installments json)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT p.invoice_id, p.invoice_number, p.currency, p.total_minor, p.credited_minor,
         p.paid_minor, p.installments
    FROM finance.payer_invoices() p
   WHERE p.total_minor - p.credited_minor - p.paid_minor > 0
     AND json_array_length(p.installments) >= 2
$fn$;
COMMENT ON FUNCTION finance.payer_plans() IS
  'The installments of the signed-in student''s open invoices that have a plan (CMS-FIN-01).';

CREATE FUNCTION finance.payer_payments()
  RETURNS TABLE (entry_id uuid, kind text, invoice_number text, received_on date,
                 amount_minor bigint, currency text, state text)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT e.entry_id, e.kind, e.invoice_number, e.received_on, e.amount_minor, e.currency,
         e.state
    FROM (SELECT p.id AS entry_id, 'payment'::text AS kind,
                 (SELECT i.invoice_number FROM finance.checkout_sessions cs
                    JOIN finance.invoices i ON i.tenant_id = cs.tenant_id AND i.id = cs.invoice_id
                   WHERE cs.tenant_id = p.tenant_id AND cs.id = p.checkout_session_id)
                   AS invoice_number,
                 p.payment_date AS received_on,
                 p.amount_minor, p.currency,
                 CASE p.status WHEN 'succeeded' THEN 'paid' ELSE 'pending' END AS state
            FROM finance.payments p
           WHERE p.payer_person_id = app.person_id() AND p.status IN ('pending', 'succeeded')
          UNION ALL
          SELECT r.id, 'refund',
                 (SELECT i.invoice_number FROM finance.invoices i
                   WHERE i.tenant_id = r.tenant_id AND i.id = r.invoice_id),
                 r.refund_date, -r.amount_minor, r.currency, 'refunded'
            FROM finance.refunds r
           WHERE r.payer_person_id = app.person_id() AND r.status = 'succeeded') e
   ORDER BY e.received_on DESC, e.entry_id
   LIMIT 200
$fn$;
COMMENT ON FUNCTION finance.payer_payments() IS
  'The signed-in student''s own payments and succeeded refunds, a refund as a negative amount (CMS-FIN-02).';

REVOKE ALL ON FUNCTION finance.payer_invoices() FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.payer_invoice(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.payer_payments() FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.payer_plans() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finance.payer_invoices(), finance.payer_invoice(uuid),
  finance.payer_plans(), finance.payer_payments()
  TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA finance TO fn_finance_payments;
ALTER FUNCTION finance.payer_invoices() OWNER TO fn_finance_payments;
ALTER FUNCTION finance.payer_invoice(uuid) OWNER TO fn_finance_payments;
ALTER FUNCTION finance.payer_payments() OWNER TO fn_finance_payments;
ALTER FUNCTION finance.payer_plans() OWNER TO fn_finance_payments;
ALTER FUNCTION finance.payer_invoice_credited_minor(uuid, uuid) OWNER TO fn_finance_payments;
REVOKE CREATE ON SCHEMA finance FROM fn_finance_payments;
