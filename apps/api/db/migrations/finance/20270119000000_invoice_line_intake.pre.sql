-- Pilot report follow-ups (Milestone 2 task 8; SRS CMS-FIN-06, OPS-01;
-- decision log 2026-12-27, Milestone 1 task 66 open question 2; database
-- design D6).
--
-- The tuition intake is copied onto each invoice line when the line is
-- written, from its fee item (fee_items.intake_id, the fees of a cohort), so
-- every reader of the invoice sees it: before, the reports joined the fee
-- item, and a reader who could not see the fee schedule (the HQ book
-- billing a franchise's local tuition, or a franchise reading such a line)
-- saw no intake. The value always comes from the fee item, never from the
-- writer: a BEFORE INSERT trigger sets it and app_api has no grant on the
-- column. Lines written before this migration keep NULL; readers fall back
-- to the fee item for them. Invoice lines are append-only, so the column
-- never changes.
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: nothing names the audit schema; the text gate reads the BEFORE INSERT trigger clause as unqualified DML

ALTER TABLE finance.invoice_lines ADD COLUMN intake_id uuid;
COMMENT ON COLUMN finance.invoice_lines.intake_id IS 'class=internal';

CREATE FUNCTION finance.copy_invoice_line_intake() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  NEW.intake_id := (SELECT fi.intake_id FROM finance.fee_items fi
                     WHERE fi.tenant_id = NEW.fee_tenant_id AND fi.id = NEW.fee_item_id);
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.copy_invoice_line_intake() IS
  'BEFORE INSERT trigger: an invoice line keeps its fee item''s intake (CMS-FIN-06, Milestone 2 task 8).';
REVOKE ALL ON FUNCTION finance.copy_invoice_line_intake() FROM PUBLIC;

CREATE TRIGGER copy_intake BEFORE INSERT ON finance.invoice_lines
  FOR EACH ROW EXECUTE FUNCTION finance.copy_invoice_line_intake();
