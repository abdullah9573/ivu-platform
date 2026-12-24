-- Telling the student about a refund (Milestone 2 task 6; SRS CMS-FIN-03,
-- CMS-AWARD-05; decision log 2026-12-24, task 54 open question 2: "the
-- student is told of a refund through task 59's in-app and email notices").
--
-- When a refund succeeds, a trigger on finance.refunds queues one notice
-- for the invoice's student in finance.refund_notices, on the refund's book
-- (whichever path recorded the outcome: the approval, a later send, or the
-- provider's answer). The worker publishes each notice as a core outbox
-- event on that tenant in a core transaction (D9), and the notification
-- trigger sends one in-app notice with its email; it names no amount,
-- payment method or reason (D12), only that a refund to the original
-- payment method is complete.
--
-- Definers owned by the NOLOGIN fn_finance_notices (20270107000000):
-- - finance.queue_refund_notice(), the trigger, the only writer;
-- - finance.pending_refund_notices() and finance.mark_refund_notice_published()
--   for the worker (app_worker);
-- - finance.refund_notice() for the notification job, in the notice's
--   tenant (app_worker).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: nothing names the audit schema (the text gate reads the AFTER UPDATE trigger clause as unqualified DML); exact grants of the RLS manifest entries; definers owned by the NOLOGIN fn_finance_notices (D3), executable only by app_worker (the trigger by nobody) as FUNCTION_GRANTS lists

CREATE TABLE finance.refund_notices (
  -- The refund's book, on whose stream the notice is published.
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  refund_id uuid NOT NULL,
  -- The invoice's student (finance.invoices.bill_to_person_id).
  person_id uuid NOT NULL,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT refund_notices_once UNIQUE (tenant_id, refund_id),
  CONSTRAINT refund_notices_refund_fk FOREIGN KEY (tenant_id, refund_id)
    REFERENCES finance.refunds (tenant_id, id)
);
COMMENT ON TABLE finance.refund_notices IS
  'One notice per succeeded refund for the invoice''s student (Milestone 2 task 6; CMS-FIN-03).';
COMMENT ON COLUMN finance.refund_notices.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.refund_notices.id IS 'class=internal';
COMMENT ON COLUMN finance.refund_notices.refund_id IS 'class=internal';
COMMENT ON COLUMN finance.refund_notices.person_id IS 'class=internal';
COMMENT ON COLUMN finance.refund_notices.published_at IS 'class=internal';
COMMENT ON COLUMN finance.refund_notices.created_at IS 'class=internal';
CREATE INDEX refund_notices_pending_idx ON finance.refund_notices (tenant_id, created_at)
  WHERE published_at IS NULL;

ALTER TABLE finance.refund_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.refund_notices FORCE ROW LEVEL SECURITY;
CREATE POLICY notices_select ON finance.refund_notices FOR SELECT TO fn_finance_notices
  USING (true);
CREATE POLICY notices_insert ON finance.refund_notices FOR INSERT TO fn_finance_notices
  WITH CHECK (true);
CREATE POLICY notices_update ON finance.refund_notices FOR UPDATE TO fn_finance_notices
  USING (published_at IS NULL) WITH CHECK (true);
GRANT USAGE ON SCHEMA finance TO fn_finance_notices;
GRANT SELECT, INSERT ON finance.refund_notices TO fn_finance_notices;
GRANT UPDATE (published_at) ON finance.refund_notices TO fn_finance_notices;
-- The student of the refund's invoice.
GRANT SELECT (tenant_id, id, bill_to_person_id) ON finance.invoices TO fn_finance_notices;
CREATE POLICY notices_select ON finance.invoices FOR SELECT TO fn_finance_notices USING (true);
GRANT USAGE ON SCHEMA app TO fn_finance_notices;
GRANT EXECUTE ON FUNCTION app.uuidv7(), app.tenant_ids() TO fn_finance_notices;

CREATE FUNCTION finance.queue_refund_notice() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NEW.status = 'succeeded' AND OLD.status IS DISTINCT FROM 'succeeded' THEN
    INSERT INTO finance.refund_notices (tenant_id, refund_id, person_id)
    SELECT NEW.tenant_id, NEW.id, i.bill_to_person_id
      FROM finance.invoices i
     WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.invoice_id
    ON CONFLICT (tenant_id, refund_id) DO NOTHING;
  END IF;
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION finance.queue_refund_notice() IS
  'Queues one notice for the student when a refund succeeds (Milestone 2 task 6).';
CREATE TRIGGER queue_notice AFTER UPDATE OF status ON finance.refunds
  FOR EACH ROW EXECUTE FUNCTION finance.queue_refund_notice();

CREATE FUNCTION finance.pending_refund_notices(p_limit integer)
  RETURNS TABLE (notice_id uuid, tenant_id uuid)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT n.id, n.tenant_id FROM finance.refund_notices n
   WHERE n.published_at IS NULL
   ORDER BY n.created_at, n.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500)
$fn$;
COMMENT ON FUNCTION finance.pending_refund_notices(integer) IS
  'Unpublished refund notices for the worker (Milestone 2 task 6).';

CREATE FUNCTION finance.mark_refund_notice_published(p_notice_id uuid) RETURNS void
  LANGUAGE sql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  UPDATE finance.refund_notices SET published_at = pg_catalog.now()
   WHERE id = p_notice_id AND published_at IS NULL
$fn$;
COMMENT ON FUNCTION finance.mark_refund_notice_published(uuid) IS
  'Marks a refund notice published (Milestone 2 task 6).';

-- The notice for the notification job, in its own tenant only.
CREATE FUNCTION finance.refund_notice(p_notice_id uuid)
  RETURNS TABLE (notice_id uuid, tenant_id uuid, person_id uuid)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT n.id, n.tenant_id, n.person_id FROM finance.refund_notices n
   WHERE n.id = p_notice_id AND n.tenant_id = ANY (app.tenant_ids())
$fn$;
COMMENT ON FUNCTION finance.refund_notice(uuid) IS
  'A refund notice for the notification job, in its own tenant (Milestone 2 task 6).';

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION finance.queue_refund_notice() FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.pending_refund_notices(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.mark_refund_notice_published(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION finance.refund_notice(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finance.pending_refund_notices(integer),
  finance.mark_refund_notice_published(uuid), finance.refund_notice(uuid) TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA finance TO fn_finance_notices;
ALTER FUNCTION finance.queue_refund_notice() OWNER TO fn_finance_notices;
ALTER FUNCTION finance.pending_refund_notices(integer) OWNER TO fn_finance_notices;
ALTER FUNCTION finance.mark_refund_notice_published(uuid) OWNER TO fn_finance_notices;
ALTER FUNCTION finance.refund_notice(uuid) OWNER TO fn_finance_notices;
REVOKE CREATE ON SCHEMA finance FROM fn_finance_notices;
