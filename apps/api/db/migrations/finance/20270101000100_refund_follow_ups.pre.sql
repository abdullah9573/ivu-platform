-- Refund follow-ups (Milestone 2 task 6; SRS CMS-FIN-03, REG-06; milestone
-- 1 Decisions 36; decision log 2026-12-24, task 54 and its open questions;
-- database design D6, D16).
--
-- 1. The floor of a franchise's refund rules: a rule version never goes
--    below the pilot default of Decisions 36 (everything before the term,
--    pro rata up to 2,500 bp of the term). Added NOT VALID here and
--    validated in the post-deploy file 20270101000110.
-- 2. The credit note of the unpaid rest: a withdrawal refund on a partly
--    paid invoice also requests a credit note of what is still unpaid of the
--    tuition the student no longer owes (finance.withdrawal_credit_lines()),
--    linked to the refund by finance.credit_notes.refund_id (one note per
--    refund, the partial unique index of 20270101000105). The note is issued
--    by a second person through the usual credit note decision, and only
--    while its refund is approved, sent or succeeded (a note issued earlier
--    would block the refund's own approval, task 54).
--
-- migration-safety: allow GRANT, AUDIT_SCHEMA -- reason: one column insert grant to app_api on finance.credit_notes (refund_id), as the RLS manifest lists; nothing names the audit schema (the text gate reads the BEFORE INSERT OR UPDATE trigger clause as unqualified DML)

ALTER TABLE finance.refund_rule_versions ADD CONSTRAINT refund_rule_versions_floor
  CHECK (pre_term_refund_bp >= 10000 AND pro_rata_until_bp >= 2500) NOT VALID;

ALTER TABLE finance.credit_notes ADD COLUMN refund_id uuid;
COMMENT ON COLUMN finance.credit_notes.refund_id IS 'class=internal';
ALTER TABLE finance.credit_notes ADD CONSTRAINT credit_notes_refund_fk
  FOREIGN KEY (tenant_id, refund_id) REFERENCES finance.refunds (tenant_id, id) NOT VALID;
GRANT INSERT (refund_id) ON finance.credit_notes TO app_api;

-- The credit note lines of a withdrawal refund's unpaid rest, net per
-- tuition line (run as the caller, in its tenant scope, like the other
-- refund amounts of task 54). The gross to credit is what is still unpaid
-- on the invoice (its total less what was paid on it; a refund pays money
-- back but never reopens the receivable, task 54), never more than the
-- refund's entitlement (the tuition the student no longer owes, Decisions
-- 36): what was paid covers the earned part first. It is split over the tuition lines in proportion to their gross, the
-- remainder on the last line, and each part turned into a net amount
-- rounded up, never above the line's net: the credit note's own tax then
-- gives back the tax of that net (task 18), so any rounding leaves the
-- student a minor unit in credit, never owing one.
CREATE FUNCTION finance.withdrawal_credit_lines(p_tenant_id uuid, p_refund_id uuid)
  RETURNS TABLE (invoice_line_no integer, amount_minor bigint)
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  WITH refund AS (
    SELECT r.invoice_id, r.entitlement_minor FROM finance.refunds r
     WHERE r.tenant_id = p_tenant_id AND r.id = p_refund_id AND r.reason_code = 'withdrawal'
       -- One open credit of the rest per invoice: none while another credit
       -- note of the invoice is requested or issued.
       AND NOT EXISTS (SELECT 1 FROM finance.credit_notes n
                        WHERE n.tenant_id = r.tenant_id AND n.invoice_id = r.invoice_id
                          AND n.status <> 'rejected')
  ), paid AS (
    SELECT coalesce(sum(a.amount_minor), 0) AS minor
      FROM finance.payment_allocations a JOIN refund f ON a.invoice_id = f.invoice_id
     WHERE a.tenant_id = p_tenant_id
  ), target AS (
    SELECT LEAST(f.entitlement_minor,
                 GREATEST(0, finance.invoice_total_minor(p_tenant_id, f.invoice_id)
                             - p.minor))::numeric AS gross
      FROM refund f CROSS JOIN paid p
  ), lines AS (
    SELECT l.line_no, l.amount_minor::numeric AS net,
           (l.amount_minor + coalesce((SELECT sum(x.tax_minor) FROM finance.invoice_line_taxes x
                                        WHERE x.tenant_id = l.tenant_id
                                          AND x.invoice_id = l.invoice_id
                                          AND x.line_no = l.line_no), 0))::numeric AS gross,
           pg_catalog.row_number() OVER (ORDER BY l.line_no DESC) AS from_last
      FROM finance.invoice_lines l JOIN refund f ON l.invoice_id = f.invoice_id
     WHERE l.tenant_id = p_tenant_id AND l.fee_kind = 'tuition' AND l.amount_minor > 0
  ), totals AS (
    SELECT sum(gross) AS gross FROM lines
  ), parts AS (
    SELECT l.line_no, l.net, l.gross,
           CASE WHEN l.from_last = 1
                THEN LEAST(t.gross, s.gross)
                     - coalesce(sum(pg_catalog.trunc(LEAST(t.gross, s.gross) * l.gross / s.gross))
                                  FILTER (WHERE l.from_last > 1) OVER (), 0)
                ELSE pg_catalog.trunc(LEAST(t.gross, s.gross) * l.gross / s.gross) END AS part
      FROM lines l CROSS JOIN target t CROSS JOIN totals s
     WHERE s.gross > 0
  )
  SELECT p.line_no, LEAST(p.net, pg_catalog.ceil(p.part * p.net / p.gross))::bigint
    FROM parts p
   WHERE p.part > 0
   ORDER BY p.line_no
$fn$;
COMMENT ON FUNCTION finance.withdrawal_credit_lines(uuid, uuid) IS
  'Net credit note lines of a withdrawal refund''s unpaid rest of the tuition (Milestone 2 task 6; CMS-FIN-03, REG-06).';
REVOKE ALL ON FUNCTION finance.withdrawal_credit_lines(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finance.withdrawal_credit_lines(uuid, uuid) TO app_api;

-- A refund's credit note: requested with its refund (same invoice, a
-- withdrawal, still requested), and issued only while the refund stands.
CREATE FUNCTION finance.guard_refund_credit_note() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_refund record;
BEGIN
  IF NEW.refund_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT r.invoice_id, r.reason_code, r.status INTO v_refund
    FROM finance.refunds r
   WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.refund_id;
  IF TG_OP = 'INSERT' THEN
    IF NOT FOUND OR v_refund.invoice_id IS DISTINCT FROM NEW.invoice_id
       OR v_refund.reason_code <> 'withdrawal' OR v_refund.status <> 'requested'
       OR NEW.reason_code <> 'withdrawal' THEN
      RAISE EXCEPTION 'finance.credit_note_refund_invalid: only a requested withdrawal refund of the invoice has a credit note'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.status = 'issued' AND OLD.status = 'requested'
        AND v_refund.status NOT IN ('approved', 'sent', 'succeeded') THEN
    RAISE EXCEPTION 'finance.credit_note_waits_for_refund: the credit note is issued once its refund is approved'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_refund_credit_note() IS
  'A withdrawal refund''s credit note: requested with the refund, issued only once it is approved (Milestone 2 task 6).';
REVOKE ALL ON FUNCTION finance.guard_refund_credit_note() FROM PUBLIC;
CREATE TRIGGER guard_refund_link BEFORE INSERT OR UPDATE ON finance.credit_notes
  FOR EACH ROW EXECUTE FUNCTION finance.guard_refund_credit_note();
