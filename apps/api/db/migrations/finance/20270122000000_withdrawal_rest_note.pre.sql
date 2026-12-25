-- The unpaid rest of a withdrawal with nothing to refund (Milestone 2 task 6
-- follow-up; SRS CMS-FIN-03, REG-06; milestone 1 Decisions 36; decision log
-- 2026-12-25, task 6 open question 2).
--
-- Task 6 requests the credit note of a withdrawal's unpaid rest together
-- with its refund (finance.withdrawal_credit_lines()). A student who
-- withdraws having paid no more than the earned part of the term has no
-- refund, so the rest of the tuition they no longer owe stayed open on the
-- invoice. finance.withdrawal_rest_lines() computes that rest without a
-- refund, run as the caller in its tenant scope like the other refund
-- amounts of task 54:
-- - the entitlement under the refund rules in force on the invoice's issue
--   day, for the withdrawal day and the term the server read
--   (finance.refund_entitlement_minor(), the rules tenant as the refund
--   guard picks it);
-- - refused while anything paid is still refundable under the rules
--   (finance.refund_allowance_minor() above zero: the refund route
--   requests the note with its refund), while a refund of the invoice is in
--   flight, or for a withdrawal day still to come in the book's time zone;
-- - the gross is what is still unpaid, never more than the entitlement, and
--   none while another credit note of the invoice is open; it is split over
--   the tuition lines as task 6 splits it (finance.tuition_credit_lines(),
--   the same arithmetic as finance.withdrawal_credit_lines(), which stays
--   unchanged).
-- The note is an ordinary credit note (no refund link) that a second person
-- issues through the usual credit note decision.
--
-- migration-safety: allow GRANT -- reason: EXECUTE for app_api on the two new invoker functions, as FUNCTION_GRANTS lists

-- Net credit note lines of a gross on the invoice's tuition lines: split in
-- proportion to their gross, the remainder on the last line, each part
-- turned into a net rounded up, never above the line's net (task 6).
CREATE FUNCTION finance.tuition_credit_lines(p_tenant_id uuid, p_invoice_id uuid,
                                             p_gross bigint)
  RETURNS TABLE (invoice_line_no integer, amount_minor bigint)
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  WITH lines AS (
    SELECT l.line_no, l.amount_minor::numeric AS net,
           (l.amount_minor + coalesce((SELECT sum(x.tax_minor) FROM finance.invoice_line_taxes x
                                        WHERE x.tenant_id = l.tenant_id
                                          AND x.invoice_id = l.invoice_id
                                          AND x.line_no = l.line_no), 0))::numeric AS gross,
           pg_catalog.row_number() OVER (ORDER BY l.line_no DESC) AS from_last
      FROM finance.invoice_lines l
     WHERE l.tenant_id = p_tenant_id AND l.invoice_id = p_invoice_id
       AND l.fee_kind = 'tuition' AND l.amount_minor > 0
  ), totals AS (
    SELECT sum(gross) AS gross FROM lines
  ), parts AS (
    SELECT l.line_no, l.net, l.gross,
           CASE WHEN l.from_last = 1
                THEN LEAST(p_gross::numeric, s.gross)
                     - coalesce(sum(pg_catalog.trunc(LEAST(p_gross::numeric, s.gross) * l.gross
                                                     / s.gross))
                                  FILTER (WHERE l.from_last > 1) OVER (), 0)
                ELSE pg_catalog.trunc(LEAST(p_gross::numeric, s.gross) * l.gross / s.gross)
           END AS part
      FROM lines l CROSS JOIN totals s
     WHERE s.gross > 0 AND p_gross > 0
  )
  SELECT p.line_no, LEAST(p.net, pg_catalog.ceil(p.part * p.net / p.gross))::bigint
    FROM parts p
   WHERE p.part > 0
   ORDER BY p.line_no
$fn$;
COMMENT ON FUNCTION finance.tuition_credit_lines(uuid, uuid, bigint) IS
  'Net credit note lines of a gross on the invoice''s tuition lines, each rounded up (Milestone 2 task 6).';

CREATE FUNCTION finance.withdrawal_rest_lines(p_tenant_id uuid, p_invoice_id uuid,
                                              p_withdrawn_on date, p_term_starts_on date,
                                              p_term_ends_on date)
  RETURNS TABLE (invoice_line_no integer, amount_minor bigint)
  LANGUAGE plpgsql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_invoice record;
  v_rule record;
  v_zone text;
  v_entitlement bigint;
  v_paid bigint;
BEGIN
  SELECT i.fee_tenant_id, i.issued_on INTO v_invoice FROM finance.invoices i
   WHERE i.tenant_id = p_tenant_id AND i.id = p_invoice_id AND i.status = 'issued';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finance.invoice_not_found: no issued invoice of the book'
      USING ERRCODE = 'P0002';
  END IF;
  SELECT a.time_zone INTO v_zone FROM finance.provider_accounts a
   WHERE a.tenant_id = p_tenant_id ORDER BY a.created_at LIMIT 1;
  IF p_withdrawn_on IS NULL
     OR p_withdrawn_on > pg_catalog.timezone(coalesce(v_zone, 'UTC'), pg_catalog.now())::date THEN
    RAISE EXCEPTION 'finance.refund_withdrawal_future: the withdrawal day has not come yet'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM finance.refunds r
              WHERE r.tenant_id = p_tenant_id AND r.invoice_id = p_invoice_id
                AND r.status IN ('requested', 'approved', 'sent')) THEN
    RAISE EXCEPTION 'finance.credit_note_refund_open: a refund of the invoice is in flight'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO v_rule FROM finance.refund_rule_in_force(
    CASE WHEN p_tenant_id <> app.hq_tenant_id() THEN p_tenant_id
         WHEN v_invoice.fee_tenant_id <> app.hq_tenant_id() THEN v_invoice.fee_tenant_id
         ELSE app.hq_tenant_id() END,
    v_invoice.issued_on);
  v_entitlement := finance.refund_entitlement_minor(
    p_tenant_id, p_invoice_id, 'withdrawal', p_withdrawn_on, p_term_starts_on, p_term_ends_on,
    v_rule.pre_term_refund_bp, v_rule.pro_rata_until_bp);
  -- Something paid is still refundable: the refund requests the note.
  IF finance.refund_allowance_minor(p_tenant_id, p_invoice_id, v_entitlement, NULL) > 0 THEN
    RAISE EXCEPTION 'finance.withdrawal_refund_due: a refund is due; request it with the refund'
      USING ERRCODE = 'check_violation';
  END IF;
  -- One open credit of the rest per invoice.
  IF EXISTS (SELECT 1 FROM finance.credit_notes n
              WHERE n.tenant_id = p_tenant_id AND n.invoice_id = p_invoice_id
                AND n.status <> 'rejected') THEN
    RETURN;
  END IF;
  SELECT coalesce(sum(a.amount_minor), 0) INTO v_paid FROM finance.payment_allocations a
   WHERE a.tenant_id = p_tenant_id AND a.invoice_id = p_invoice_id;
  RETURN QUERY
    SELECT c.invoice_line_no, c.amount_minor
      FROM finance.tuition_credit_lines(
             p_tenant_id, p_invoice_id,
             LEAST(v_entitlement,
                   GREATEST(0, finance.invoice_total_minor(p_tenant_id, p_invoice_id) - v_paid)))
           c;
END
$fn$;
COMMENT ON FUNCTION finance.withdrawal_rest_lines(uuid, uuid, date, date, date) IS
  'Net credit note lines of a withdrawal''s unpaid rest when nothing is refundable (Milestone 2 task 6 follow-up; CMS-FIN-03).';

REVOKE ALL ON FUNCTION finance.tuition_credit_lines(uuid, uuid, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.withdrawal_rest_lines(uuid, uuid, date, date, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finance.tuition_credit_lines(uuid, uuid, bigint),
  finance.withdrawal_rest_lines(uuid, uuid, date, date, date) TO app_api;
