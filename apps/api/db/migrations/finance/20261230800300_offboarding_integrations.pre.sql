-- The payment integrations of an exited franchise stop working (Milestone 1
-- task 52; SRS TEN-09 "revoke ... keys, integrations"; task 31 payments).
--
-- A provider account carries `status` (`active` | `disabled`), and every
-- path that uses one asks for `active`: the webhook lookup
-- (finance.lookup_provider_account()) and the payer's checkout. The table
-- was append-only (no change at all), so nothing could disable an account.
-- Its append-only trigger gives way to a guard that allows exactly one
-- change, `active -> disabled` with every other column unchanged, and only
-- by the offboarding of an exited franchise (core.caller_may_offboard_tenant()).
-- Deletion and every other change are still refused for every role.
--
-- New definers, owner fn_tenant_offboarding, each for the offboarding
-- caller only:
--   finance.offboarding_open_payments(tenant): payments, checkouts and
--     refunds still in progress; disabling is refused while any is open.
--   finance.disable_offboarded_accounts(tenant): disables every active
--     provider account of the franchise and its centres; returns how many
--     are disabled.
--   finance.offboarding_active_accounts(tenant): how many are still active
--     (the checklist guard asks it).
--   finance.offboarding_export_rows(tenant, detailed): the franchise
--     book's invoices for the offboarding export: counts per status, or per
--     invoice (id, number, status, dates) under a recorded lawful basis.
--
-- A disabled account still takes its late provider statements, so money
-- already settled is reconciled (the statement guard is replaced below).
--
-- The provider secrets named by config_secret_ref live in the cloud secret
-- store, which waits for the cloud account (wave 7): TODO(M1-14) delete the
-- disabled accounts' secrets there.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_tenant_offboarding (D3), executable only as FUNCTION_GRANTS lists, with the exact column grants and policies of the RLS manifest
-- migration-safety: allow AUDIT_SCHEMA -- reason: nothing here names the audit schema (the text gate reads the guard trigger's BEFORE UPDATE OR DELETE clause as an unqualified write in a file whose functions set search_path; every table is schema-qualified)

CREATE FUNCTION finance.guard_provider_account_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  -- Nested, so the core check runs only for that one change.
  IF TG_OP = 'UPDATE' AND OLD.status = 'active' AND NEW.status = 'disabled'
     AND ROW(NEW.tenant_id, NEW.id, NEW.provider, NEW.account_ref, NEW.currency, NEW.time_zone,
             NEW.config_secret_ref, NEW.created_by, NEW.created_at)
         IS NOT DISTINCT FROM
         ROW(OLD.tenant_id, OLD.id, OLD.provider, OLD.account_ref, OLD.currency, OLD.time_zone,
             OLD.config_secret_ref, OLD.created_by, OLD.created_at)
     AND app.person_id() IS NOT NULL THEN
    IF core.caller_may_offboard_tenant(NEW.tenant_id) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'table %.% is append-only: % is not allowed', TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$fn$;
COMMENT ON FUNCTION finance.guard_provider_account_change() IS
  'Row trigger: a provider account never changes, except active -> disabled by the offboarding of an exited franchise (task 52).';
REVOKE ALL ON FUNCTION finance.guard_provider_account_change() FROM PUBLIC;
-- The guard joins the append-only trigger now; the post-deploy half
-- (20261230800310) drops the append-only trigger, so until then every
-- change is still refused.
CREATE TRIGGER guard_change BEFORE DELETE OR UPDATE ON finance.provider_accounts
  FOR EACH ROW EXECUTE FUNCTION finance.guard_provider_account_change();

-- Payments still pending, checkouts still creating or open, and refunds
-- requested, approved or sent, of the franchise and its centres: each would
-- land on a disabled account and be lost, so none may be open when the
-- accounts are disabled (money is exact).
CREATE FUNCTION finance.offboarding_open_payments(p_tenant_id uuid)
  RETURNS bigint
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_tenants uuid[] := core.offboarding_tenants(p_tenant_id);
BEGIN
  RETURN (SELECT count(*) FROM finance.payments p
           WHERE p.tenant_id = ANY (v_tenants) AND p.status = 'pending')
       + (SELECT count(*) FROM finance.checkout_sessions c
           WHERE c.tenant_id = ANY (v_tenants) AND c.status IN ('creating', 'open'))
       + (SELECT count(*) FROM finance.refunds r
           WHERE r.tenant_id = ANY (v_tenants) AND r.status IN ('requested', 'approved', 'sent'));
END
$fn$;
COMMENT ON FUNCTION finance.offboarding_open_payments(uuid) IS
  'How many payments, checkouts and refunds of an exited franchise are still in progress, for the offboarding caller only (task 52).';

CREATE FUNCTION finance.disable_offboarded_accounts(p_tenant_id uuid)
  RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_tenants uuid[] := core.offboarding_tenants(p_tenant_id);
BEGIN
  -- The accounts are locked first, then the open work is counted before
  -- and after the disabling, so a checkout opened in between is seen.
  PERFORM 1 FROM finance.provider_accounts a
    WHERE a.tenant_id = ANY (v_tenants) AND a.status = 'active'
      FOR UPDATE;
  IF finance.offboarding_open_payments(p_tenant_id) <> 0 THEN
    RAISE EXCEPTION 'core.offboarding_payments_open: a payment, checkout or refund is still in progress'
      USING ERRCODE = '55000';
  END IF;
  UPDATE finance.provider_accounts a
     SET status = 'disabled'
   WHERE a.tenant_id = ANY (v_tenants) AND a.status = 'active';
  IF finance.offboarding_open_payments(p_tenant_id) <> 0 THEN
    RAISE EXCEPTION 'core.offboarding_payments_open: a payment, checkout or refund is still in progress'
      USING ERRCODE = '55000';
  END IF;
  -- The evidence is the final state: every disabled account of these tenants.
  RETURN (SELECT count(*) FROM finance.provider_accounts a
           WHERE a.tenant_id = ANY (v_tenants) AND a.status = 'disabled');
END
$fn$;
COMMENT ON FUNCTION finance.disable_offboarded_accounts(uuid) IS
  'Disables every active payment provider account of an exited franchise and its centres (refused while a payment is in progress); returns how many are disabled, for the offboarding caller only (task 52).';

CREATE FUNCTION finance.offboarding_active_accounts(p_tenant_id uuid)
  RETURNS bigint
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN (SELECT count(*) FROM finance.provider_accounts a
           WHERE a.tenant_id = ANY (core.offboarding_tenants(p_tenant_id))
             AND a.status = 'active');
END
$fn$;
COMMENT ON FUNCTION finance.offboarding_active_accounts(uuid) IS
  'How many payment provider accounts of an exited franchise and its centres are still active, for the offboarding caller only (task 52).';

-- The franchise book's invoices for the offboarding export. Per invoice
-- (id, number, status, currency, dates) only for an approved export with a
-- recorded lawful basis (core.offboarding_export_lawful()): an invoice is
-- tied to the person billed. Otherwise counts per status only.
CREATE FUNCTION finance.offboarding_export_rows(p_tenant_id uuid, p_detailed boolean)
  RETURNS TABLE (record_type text, record_id uuid, status text, code text, record_date date,
                 end_date date, n bigint, person_id uuid)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_tenants uuid[] := core.offboarding_tenants(p_tenant_id);
BEGIN
  IF p_detailed THEN
    IF NOT core.offboarding_export_lawful(p_tenant_id) THEN
      RAISE EXCEPTION 'core.export_lawful_basis_required: per-record rows need an approved export with a recorded lawful basis'
        USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
      SELECT 'invoice'::text, i.id, i.status, i.invoice_number, i.issued_on, i.due_on, 1::bigint,
             i.bill_to_person_id
        FROM finance.invoices i
       WHERE i.tenant_id = ANY (v_tenants)
       ORDER BY i.id
       LIMIT 100001;
  ELSE
    RETURN QUERY
      SELECT 'invoice'::text, NULL::uuid, i.status, NULL::text, NULL::date, NULL::date,
             count(*)::bigint, NULL::uuid
        FROM finance.invoices i
       WHERE i.tenant_id = ANY (v_tenants)
       GROUP BY i.status
       ORDER BY i.status;
  END IF;
END
$fn$;
COMMENT ON FUNCTION finance.offboarding_export_rows(uuid, boolean) IS
  'The invoices of an exited franchise''s book for its offboarding export: counts per status, or per invoice under a recorded lawful basis (task 52).';

-- Reconciliation after the disabling (money is exact): the provider's late
-- statements of a disabled account are still imported and matched. The
-- statement guard of task 32 (an invoker trigger owned by the migration
-- role, not an fn_* definer) is replaced to accept `active` or `disabled`;
-- every other rule is kept word for word.
CREATE OR REPLACE FUNCTION finance.guard_provider_statement_insert() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  -- A disabled account (an offboarded franchise, task 52) still takes the
  -- provider's late statements, so its settled money is reconciled; it only
  -- takes no new checkout and no webhook.
  NEW.imported_by := finance.document_actor();
  PERFORM finance.lock_reconciliation(NEW.provider_account_id);
  PERFORM 1
    FROM finance.provider_accounts a
   WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.provider_account_id
     AND a.currency = NEW.currency AND a.status IN ('active', 'disabled');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finance.statement_account_invalid: the provider account is not an account of the book'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> 'active' OR NEW.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'finance.status_step_invalid: a statement starts active'
      USING ERRCODE = 'check_violation';
  END IF;
  -- One statement per day of a provider account: overlapping periods would
  -- let the same provider movement be imported, matched and posted twice
  -- (task 32 security review). Checked under the account's lock.
  IF EXISTS (SELECT 1 FROM finance.provider_statements s
              WHERE s.tenant_id = NEW.tenant_id
                AND s.provider_account_id = NEW.provider_account_id AND s.status = 'active'
                AND s.period_start <= NEW.period_end AND s.period_end >= NEW.period_start) THEN
    RAISE EXCEPTION 'finance.statement_period_overlap: another statement of the account covers these days'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Strict sequence (task 32; decision log 2026-12-23): an account's first
  -- statement starts on its approved opening cutoff, and every other one
  -- starts the day after an active statement of the account ends, so the
  -- statements are contiguous from the cutoff.
  IF finance.reconciliation_cutoff(NEW.tenant_id, NEW.provider_account_id) IS NULL THEN
    RAISE EXCEPTION 'finance.opening_cutoff_required: approve the account''s opening cutoff first'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.period_start <> finance.reconciliation_cutoff(NEW.tenant_id, NEW.provider_account_id)
     AND NOT EXISTS (SELECT 1 FROM finance.provider_statements s
                      WHERE s.tenant_id = NEW.tenant_id
                        AND s.provider_account_id = NEW.provider_account_id
                        AND s.status = 'active' AND s.period_end = NEW.period_start - 1) THEN
    RAISE EXCEPTION 'finance.statement_not_contiguous: a statement starts on the cutoff or the day after the previous one'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Reconciliation moves forward: days before a posted statement are never
  -- imported later (they could never post in order).
  IF EXISTS (SELECT 1 FROM finance.provider_statements s
               JOIN finance.reconciliation_runs r
                 ON r.tenant_id = s.tenant_id AND r.statement_id = s.id
              WHERE s.tenant_id = NEW.tenant_id
                AND s.provider_account_id = NEW.provider_account_id AND s.status = 'active'
                AND s.period_start > NEW.period_end AND r.status IN ('posted', 'closed')) THEN
    RAISE EXCEPTION 'finance.statement_out_of_order: a later statement of the account is already posted'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.imported_at := pg_catalog.now();
  NEW.created_xid := pg_catalog.pg_current_xact_id();
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_provider_statement_insert() IS
  'Row trigger: a statement of an active or disabled (offboarded) provider account of the book, in its currency, imported by the acting person (tasks 32, 52).';

GRANT USAGE ON SCHEMA app, finance TO fn_tenant_offboarding;
GRANT SELECT (tenant_id, status) ON finance.provider_accounts TO fn_tenant_offboarding;
GRANT UPDATE (status) ON finance.provider_accounts TO fn_tenant_offboarding;
CREATE POLICY offboarding_select ON finance.provider_accounts FOR SELECT
  TO fn_tenant_offboarding USING (true);
CREATE POLICY offboarding_update ON finance.provider_accounts FOR UPDATE
  TO fn_tenant_offboarding USING (status = 'active') WITH CHECK (status = 'disabled');
GRANT SELECT (tenant_id, id, invoice_number, status, issued_on, due_on, bill_to_person_id)
  ON finance.invoices TO fn_tenant_offboarding;
CREATE POLICY offboarding_select ON finance.invoices FOR SELECT
  TO fn_tenant_offboarding USING (true);
GRANT SELECT (tenant_id, status) ON finance.payments, finance.checkout_sessions, finance.refunds
  TO fn_tenant_offboarding;
CREATE POLICY offboarding_select ON finance.payments FOR SELECT
  TO fn_tenant_offboarding USING (true);
CREATE POLICY offboarding_select ON finance.checkout_sessions FOR SELECT
  TO fn_tenant_offboarding USING (true);
CREATE POLICY offboarding_select ON finance.refunds FOR SELECT
  TO fn_tenant_offboarding USING (true);

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION finance.disable_offboarded_accounts(uuid),
  finance.offboarding_active_accounts(uuid), finance.offboarding_open_payments(uuid),
  finance.offboarding_export_rows(uuid, boolean)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finance.disable_offboarded_accounts(uuid),
  finance.offboarding_active_accounts(uuid), finance.offboarding_open_payments(uuid),
  finance.offboarding_export_rows(uuid, boolean)
  TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA finance TO fn_tenant_offboarding;
ALTER FUNCTION finance.disable_offboarded_accounts(uuid) OWNER TO fn_tenant_offboarding;
ALTER FUNCTION finance.offboarding_active_accounts(uuid) OWNER TO fn_tenant_offboarding;
ALTER FUNCTION finance.offboarding_open_payments(uuid) OWNER TO fn_tenant_offboarding;
ALTER FUNCTION finance.offboarding_export_rows(uuid, boolean) OWNER TO fn_tenant_offboarding;
REVOKE CREATE ON SCHEMA finance FROM fn_tenant_offboarding;
