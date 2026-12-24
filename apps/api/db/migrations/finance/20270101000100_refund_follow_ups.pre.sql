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
--    once its refund has succeeded (a note issued earlier would block the
--    refund's own approval, task 54, and a refund may still fail), with the
--    refund row and the invoice locked, and only while the note is not more
--    than what is still open on the invoice (a payment allocated after the
--    request lowers it) plus the rounding tolerance below. A rejected or
--    failed refund rejects its still requested note (the API does it in the
--    same transaction).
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
-- withdrawal, still requested); its link never changes; issued only once
-- the refund succeeded, no other refund of the invoice is in flight and
-- nothing paid is still refundable (an issued note ends refunds of the
-- invoice, task 54), and while the note's gross (its lines and the taxes the decision added) is
-- not more than the invoice's open balance plus two minor units per line:
-- each line's net is rounded up by less than one unit, and its tax by less
-- than one more (finance.withdrawal_credit_lines()). The refund row is read
-- FOR SHARE and the invoice locked FOR UPDATE, so neither changes during
-- the check (a payment allocation locks the invoice too, task 31).
CREATE FUNCTION finance.guard_refund_credit_note() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_refund record;
  v_gross bigint;
  v_lines integer;
BEGIN
  -- The link is a term of the note: never set, changed or cleared later
  -- (every role, the table owner included; D6, D16).
  IF TG_OP = 'UPDATE' AND NEW.refund_id IS DISTINCT FROM OLD.refund_id THEN
    RAISE EXCEPTION 'finance.document_immutable: a credit note keeps its refund'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.refund_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT r.invoice_id, r.reason_code, r.status, r.entitlement_minor INTO v_refund
    FROM finance.refunds r
   WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.refund_id
   FOR SHARE;
  IF TG_OP = 'INSERT' THEN
    IF NOT FOUND OR v_refund.invoice_id IS DISTINCT FROM NEW.invoice_id
       OR v_refund.reason_code <> 'withdrawal' OR v_refund.status <> 'requested'
       OR NEW.reason_code <> 'withdrawal' THEN
      RAISE EXCEPTION 'finance.credit_note_refund_invalid: only a requested withdrawal refund of the invoice has a credit note'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.status = 'issued' AND OLD.status = 'requested' THEN
    IF v_refund.status IS DISTINCT FROM 'succeeded' THEN
      RAISE EXCEPTION 'finance.credit_note_waits_for_refund: the credit note is issued once its refund has succeeded'
        USING ERRCODE = 'check_violation';
    END IF;
    PERFORM 1 FROM finance.invoices i
     WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.invoice_id
     FOR UPDATE;
    -- An issued credit note ends refunds of the invoice (task 54), so the
    -- note waits while another refund of it is in flight or money paid on
    -- it is still refundable under the rules (domain review of task 6).
    IF EXISTS (SELECT 1 FROM finance.refunds r
                WHERE r.tenant_id = NEW.tenant_id AND r.invoice_id = NEW.invoice_id
                  AND r.status IN ('requested', 'approved', 'sent'))
       OR finance.refund_allowance_minor(NEW.tenant_id, NEW.invoice_id,
                                         v_refund.entitlement_minor, NULL) > 0 THEN
      RAISE EXCEPTION 'finance.credit_note_refund_open: refund what is still refundable before issuing the credit note'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT coalesce(sum(l.amount_minor), 0)
           + coalesce((SELECT sum(t.tax_minor) FROM finance.credit_note_line_taxes t
                        WHERE t.tenant_id = NEW.tenant_id AND t.credit_note_id = NEW.id), 0),
           count(*)
      INTO v_gross, v_lines
      FROM finance.credit_note_lines l
     WHERE l.tenant_id = NEW.tenant_id AND l.credit_note_id = NEW.id;
    IF v_gross > finance.invoice_open_minor(NEW.tenant_id, NEW.invoice_id) + 2 * v_lines THEN
      RAISE EXCEPTION 'finance.credit_note_exceeds_open: the invoice was paid since the credit note was requested'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_refund_credit_note() IS
  'A withdrawal refund''s credit note: requested with the refund, issued only once it succeeded and within the open balance (Milestone 2 task 6).';
REVOKE ALL ON FUNCTION finance.guard_refund_credit_note() FROM PUBLIC;
CREATE TRIGGER guard_refund_link BEFORE INSERT OR UPDATE ON finance.credit_notes
  FOR EACH ROW EXECUTE FUNCTION finance.guard_refund_credit_note();
