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
--   flight, or for a withdrawal day still to come anywhere (UTC-12);
-- - the gross is what is still unpaid, never more than the entitlement, and
--   none while another credit note of the invoice is open; it is split over
--   the tuition lines as task 6 splits it (finance.tuition_credit_lines(),
--   the same arithmetic as finance.withdrawal_credit_lines(), which stays
--   unchanged).
-- The note is marked in finance.withdrawal_rest_notes (append-only, one row
-- per note, written in the request's transaction), which keeps the
-- withdrawal day, the term and the entitlement the database computed (a
-- trigger sets it; the caller never does). A second person issues it
-- through the usual credit note decision, and finance.guard_withdrawal_rest
-- _issue() checks it again then, as task 6's guard checks a refund's note:
-- with the invoice locked FOR UPDATE, refused while a refund of the
-- invoice is in flight or anything paid is refundable under the stored
-- entitlement (409 `finance.credit_note_refund_open`), and while the note's
-- gross is more than the invoice's open balance plus two minor units per
-- line (409 `finance.credit_note_exceeds_open`; commit review).
--
-- migration-safety: allow GRANT, AUDIT_SCHEMA -- reason: EXECUTE for app_api on the new invoker functions and the new table's grants, as the RLS manifest lists; nothing names the audit schema (the text gate reads the BEFORE UPDATE OR DELETE trigger clauses as unqualified DML)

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

-- What the refund rules entitle a withdrawing student to on an invoice: the
-- rules in force on its issue day, of the rules tenant the refund guard of
-- task 54 picks (a franchise book's own; on the HQ book the franchise whose
-- tuition was billed; otherwise HQ's).
CREATE FUNCTION finance.withdrawal_entitlement_minor(p_tenant_id uuid, p_invoice_id uuid,
                                                     p_withdrawn_on date, p_term_starts_on date,
                                                     p_term_ends_on date)
  RETURNS bigint
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT finance.refund_entitlement_minor(p_tenant_id, p_invoice_id, 'withdrawal', p_withdrawn_on,
                                          p_term_starts_on, p_term_ends_on, r.pre_term_refund_bp,
                                          r.pro_rata_until_bp)
    FROM finance.invoices i
    CROSS JOIN LATERAL finance.refund_rule_in_force(
      CASE WHEN p_tenant_id <> app.hq_tenant_id() THEN p_tenant_id
           WHEN i.fee_tenant_id <> app.hq_tenant_id() THEN i.fee_tenant_id
           ELSE app.hq_tenant_id() END,
      i.issued_on) r
   WHERE i.tenant_id = p_tenant_id AND i.id = p_invoice_id
$fn$;
COMMENT ON FUNCTION finance.withdrawal_entitlement_minor(uuid, uuid, date, date, date) IS
  'The withdrawal entitlement on an invoice under the rules in force on its issue day (Milestone 2 task 6 follow-up).';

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
  v_entitlement bigint;
  v_paid bigint;
BEGIN
  -- The requester's permission, checked again in the database as every
  -- refund step's (review of the follow-up).
  IF NOT core.caller_holds_refund_permission(p_tenant_id, 'finance.refund.request') THEN
    RAISE EXCEPTION 'finance.refund_permission: the caller may not request withdrawal credit'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT i.fee_tenant_id, i.issued_on INTO v_invoice FROM finance.invoices i
   WHERE i.tenant_id = p_tenant_id AND i.id = p_invoice_id AND i.status = 'issued';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finance.invoice_not_found: no issued invoice of the book'
      USING ERRCODE = 'P0002';
  END IF;
  -- Not in the future anywhere: the date in the earliest time zone on earth
  -- (UTC-12), so no book's local tomorrow passes (fails closed; security
  -- review); within the range refunds accept.
  IF p_withdrawn_on IS NULL OR p_withdrawn_on < DATE '2000-01-01'
     OR p_withdrawn_on > pg_catalog.timezone('Etc/GMT+12', pg_catalog.now())::date THEN
    RAISE EXCEPTION 'finance.refund_withdrawal_future: the withdrawal day has not come yet'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM finance.refunds r
              WHERE r.tenant_id = p_tenant_id AND r.invoice_id = p_invoice_id
                AND r.status IN ('requested', 'approved', 'sent')) THEN
    RAISE EXCEPTION 'finance.credit_note_refund_open: a refund of the invoice is in flight'
      USING ERRCODE = 'check_violation';
  END IF;
  v_entitlement := finance.withdrawal_entitlement_minor(p_tenant_id, p_invoice_id, p_withdrawn_on,
                                                        p_term_starts_on, p_term_ends_on);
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

-- The mark of a withdrawal's unpaid-rest note and the facts it was computed
-- from (append-only).
CREATE TABLE finance.withdrawal_rest_notes (
  tenant_id uuid NOT NULL,
  credit_note_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  withdrawn_on date NOT NULL,
  term_starts_on date NOT NULL,
  term_ends_on date NOT NULL,
  entitlement_minor bigint NOT NULL
    CONSTRAINT withdrawal_rest_notes_entitlement_positive CHECK (entitlement_minor >= 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, credit_note_id),
  FOREIGN KEY (tenant_id, credit_note_id) REFERENCES finance.credit_notes (tenant_id, id),
  CONSTRAINT withdrawal_rest_notes_term CHECK (term_ends_on >= term_starts_on)
);
COMMENT ON TABLE finance.withdrawal_rest_notes IS
  'Credit notes of a withdrawal''s unpaid rest requested without a refund, with the facts they were computed from (Milestone 2 task 6 follow-up), append-only.';
COMMENT ON COLUMN finance.withdrawal_rest_notes.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.withdrawal_rest_notes.credit_note_id IS 'class=internal';
COMMENT ON COLUMN finance.withdrawal_rest_notes.invoice_id IS 'class=internal';
COMMENT ON COLUMN finance.withdrawal_rest_notes.withdrawn_on IS 'class=confidential';
COMMENT ON COLUMN finance.withdrawal_rest_notes.term_starts_on IS 'class=internal';
COMMENT ON COLUMN finance.withdrawal_rest_notes.term_ends_on IS 'class=internal';
COMMENT ON COLUMN finance.withdrawal_rest_notes.entitlement_minor IS 'class=confidential';
COMMENT ON COLUMN finance.withdrawal_rest_notes.created_at IS 'class=internal';
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON finance.withdrawal_rest_notes
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON finance.withdrawal_rest_notes
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
ALTER TABLE finance.withdrawal_rest_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.withdrawal_rest_notes FORCE ROW LEVEL SECURITY;
CREATE POLICY withdrawal_rest_notes_select ON finance.withdrawal_rest_notes FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY withdrawal_rest_notes_insert ON finance.withdrawal_rest_notes FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
GRANT SELECT ON finance.withdrawal_rest_notes TO app_api;
GRANT INSERT (tenant_id, credit_note_id, invoice_id, withdrawn_on, term_starts_on, term_ends_on)
  ON finance.withdrawal_rest_notes TO app_api;

-- The mark: only on a requested withdrawal note of the same invoice with no
-- refund link; the entitlement is the database's own.
CREATE FUNCTION finance.guard_withdrawal_rest_note() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM finance.credit_notes n
                  WHERE n.tenant_id = NEW.tenant_id AND n.id = NEW.credit_note_id
                    AND n.invoice_id = NEW.invoice_id AND n.status = 'requested'
                    AND n.reason_code = 'withdrawal' AND n.refund_id IS NULL) THEN
    RAISE EXCEPTION 'finance.credit_note_refund_invalid: only a requested withdrawal credit note without a refund is marked'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.entitlement_minor := finance.withdrawal_entitlement_minor(
    NEW.tenant_id, NEW.invoice_id, NEW.withdrawn_on, NEW.term_starts_on, NEW.term_ends_on);
  NEW.created_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_withdrawal_rest_note() IS
  'Marks a requested withdrawal credit note without a refund and computes its entitlement (Milestone 2 task 6 follow-up).';
CREATE TRIGGER guard_insert BEFORE INSERT ON finance.withdrawal_rest_notes
  FOR EACH ROW EXECUTE FUNCTION finance.guard_withdrawal_rest_note();

-- Issuing a marked note: checked again, as task 6's guard checks a refund's
-- note (finance.guard_refund_credit_note()).
CREATE FUNCTION finance.guard_withdrawal_rest_issue() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_entitlement bigint;
  v_gross bigint;
  v_lines integer;
BEGIN
  IF NOT (OLD.status = 'requested' AND NEW.status = 'issued') THEN
    RETURN NEW;
  END IF;
  SELECT w.entitlement_minor INTO v_entitlement FROM finance.withdrawal_rest_notes w
   WHERE w.tenant_id = NEW.tenant_id AND w.credit_note_id = NEW.id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  PERFORM 1 FROM finance.invoices i
   WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.invoice_id
   FOR UPDATE;
  IF EXISTS (SELECT 1 FROM finance.refunds r
              WHERE r.tenant_id = NEW.tenant_id AND r.invoice_id = NEW.invoice_id
                AND r.status IN ('requested', 'approved', 'sent'))
     OR finance.refund_allowance_minor(NEW.tenant_id, NEW.invoice_id, v_entitlement, NULL) > 0 THEN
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
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_withdrawal_rest_issue() IS
  'Issues a withdrawal''s unpaid-rest note only with nothing refundable and within the open balance (Milestone 2 task 6 follow-up).';
CREATE TRIGGER guard_withdrawal_rest_issue BEFORE UPDATE ON finance.credit_notes
  FOR EACH ROW EXECUTE FUNCTION finance.guard_withdrawal_rest_issue();

-- No refund of an invoice while a withdrawal's unpaid-rest note of it is
-- requested (security review): the note was computed with nothing
-- refundable; reject it first, then refund and request the rest again.
CREATE FUNCTION finance.guard_refund_rest_note() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM finance.withdrawal_rest_notes w
               JOIN finance.credit_notes n
                 ON n.tenant_id = w.tenant_id AND n.id = w.credit_note_id
              WHERE n.tenant_id = NEW.tenant_id AND n.invoice_id = NEW.invoice_id
                AND n.status = 'requested') THEN
    RAISE EXCEPTION 'finance.withdrawal_rest_note_open: a withdrawal credit note of the invoice is requested'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_refund_rest_note() IS
  'Refuses a refund while a withdrawal''s unpaid-rest note of the invoice is requested (Milestone 2 task 6 follow-up).';
CREATE TRIGGER guard_rest_note BEFORE INSERT ON finance.refunds
  FOR EACH ROW EXECUTE FUNCTION finance.guard_refund_rest_note();

REVOKE ALL ON FUNCTION finance.withdrawal_entitlement_minor(uuid, uuid, date, date, date)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.tuition_credit_lines(uuid, uuid, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.withdrawal_rest_lines(uuid, uuid, date, date, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.guard_withdrawal_rest_note() FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.guard_withdrawal_rest_issue() FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.guard_refund_rest_note() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finance.withdrawal_entitlement_minor(uuid, uuid, date, date, date),
  finance.tuition_credit_lines(uuid, uuid, bigint),
  finance.withdrawal_rest_lines(uuid, uuid, date, date, date) TO app_api;
