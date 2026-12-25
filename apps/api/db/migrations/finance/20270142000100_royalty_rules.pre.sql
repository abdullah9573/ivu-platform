-- Royalty rules and the revenue split of a franchise (Milestone 2 task 20;
-- decision log 2026-12-17 on the net-receipts basis and 2026-12-25 on this
-- task; database design D5, D6, D16; data model 2.11 `royalty_rules`).
--
-- SRS FINF-01: "Configure initial franchise fee, renewal fee, recurring
-- royalty, per-student charge, marketing contribution and optional service
-- fees with effective dates and approval"; acceptance "Historical invoices
-- retain original rate after schedule change". SRS FINF-02: "Configure
-- approved local tuition, discounts, scholarships, collection party and
-- revenue split; distinguish gross receipts, taxes, refunds and eligible
-- royalty base"; acceptance "Settlement reproduces approved contract
-- formula to currency precision". The SRS illustration: "tuition 1,000;
-- refund 100; eligible net receipts 900; royalty 10% = 90; franchise share
-- 810 before taxes and other fees".
--
-- finance.royalty_rules  kind T, on the HQ tenant and keyed by the franchise
--                        it governs (as finance.refund_rule_versions): HQ
--                        owns the commercial terms (FMS-09). Each row is one
--                        version of the franchise's royalty terms under one
--                        signed agreement version (a loose reference, D9):
--                        the basis, the rate or amount, the rounding and the
--                        collection party; it keeps the agreement's last
--                        day and is never in force after it. Proposed by an
--                        HQ finance officer (finance.fee.manage) and
--                        approved by an HQ finance approver
--                        (finance.fee.approve), never the proposer;
--                        an approved version never changes and is never
--                        backdated, so a settlement or an invoice that used
--                        it keeps its terms (FINF-01, FINF-02). A change is a
--                        new version from a later day.
--
-- The money rules (apps/api/src/modules/finance/royalties/domain): the
-- eligible base of `net_receipts` is cash received less the tax inside it,
-- refunds and lost chargebacks; the royalty is base x rate_bp / 10,000,
-- rounded once on the period total by rounding_mode (a negative total like
-- its positive amount; whether contracts round per period or per line is
-- open with finance, Q-10); `per_student` is amount_minor per counted
-- student, `fixed` amount_minor per settlement period, both only against a
-- base in the rule's currency (conversion is task 21); the franchise's
-- share is the base less the royalty. Whoever collects the tuition holds
-- the money: HQ owes the franchise its share, or the franchise owes HQ the
-- royalty.
--
-- Squawk: basis points, version numbers and row versions are small bounded
-- integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow AUDIT_SCHEMA, GRANT -- reason: nothing here names the audit schema, but the gate reads the trigger clauses of a file whose functions SET search_path as unqualified DML; exact grants of the RLS manifest entry: app_api reads the royalty rules in its tenant scope and writes the declared columns (D3)

CREATE TABLE finance.royalty_rules (
  -- Always the HQ tenant: HQ owns and changes the terms (FMS-09).
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- Loose references (D9): the franchise and its signed agreement version.
  franchise_tenant_id uuid NOT NULL,
  agreement_version_id uuid NOT NULL,
  -- The last day of that agreement version's term, copied from it at the
  -- proposal: the rule is never in force after it (a renewal needs new
  -- terms under the new version).
  agreement_expires_on date NOT NULL CONSTRAINT royalty_rules_expires_range
    CHECK (agreement_expires_on >= DATE '2000-01-01' AND agreement_expires_on < DATE '2200-01-01'),
  version_no integer NOT NULL CONSTRAINT royalty_rules_no_range
    CHECK (version_no BETWEEN 1 AND 100000),
  -- A civil date after the approval day: the version applies to settlement
  -- periods and royalty invoices from this day.
  effective_from date NOT NULL CONSTRAINT royalty_rules_from_range
    CHECK (effective_from >= DATE '2000-01-01' AND effective_from < DATE '2200-01-01'),
  -- Net receipts unless the agreement says otherwise (decided 2026-12-17).
  basis text NOT NULL DEFAULT 'net_receipts' CONSTRAINT royalty_rules_basis_known
    CHECK (basis IN ('net_receipts', 'recognised_revenue', 'per_student', 'fixed')),
  -- HQ's share of the base for the two rate bases (10,000 = all).
  rate_bp integer CONSTRAINT royalty_rules_rate_range CHECK (rate_bp BETWEEN 0 AND 10000),
  -- Minor units per counted student or per period (D5: at most 15 digits).
  amount_minor bigint CONSTRAINT royalty_rules_amount_range
    CHECK (amount_minor BETWEEN 1 AND 999999999999999),
  currency text CONSTRAINT royalty_rules_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
  rounding_mode text NOT NULL DEFAULT 'half_up' CONSTRAINT royalty_rules_rounding_known
    CHECK (rounding_mode IN ('half_up', 'half_even')),
  -- Who collects tuition from students (FINF-02); the pilot is HQ (M1 Q-8).
  collection_party text NOT NULL CONSTRAINT royalty_rules_collection_known
    CHECK (collection_party IN ('hq', 'franchise')),
  status text NOT NULL DEFAULT 'proposed' CONSTRAINT royalty_rules_status_known
    CHECK (status IN ('proposed', 'approved', 'rejected')),
  proposed_by uuid NOT NULL,
  proposed_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid,
  decided_at timestamptz,
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT royalty_rules_row_version_positive CHECK (row_version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT royalty_rules_no_unique UNIQUE (tenant_id, franchise_tenant_id, version_no),
  CONSTRAINT royalty_rules_inside_term CHECK (effective_from <= agreement_expires_on),
  -- Each basis carries exactly its own values (FINF-02).
  CONSTRAINT royalty_rules_terms CHECK (
    (basis IN ('net_receipts', 'recognised_revenue')
     AND rate_bp IS NOT NULL AND amount_minor IS NULL AND currency IS NULL)
    OR (basis IN ('per_student', 'fixed')
        AND rate_bp IS NULL AND amount_minor IS NOT NULL AND currency IS NOT NULL)),
  -- Two people (D16): the decider is never the proposer; a NULL decider fails.
  CONSTRAINT royalty_rules_two_people CHECK (
    status = 'proposed'
    OR (decided_by IS NOT NULL AND decided_at IS NOT NULL AND decided_by <> proposed_by))
);
COMMENT ON TABLE finance.royalty_rules IS
  'Versioned royalty terms of a franchise on the HQ tenant; proposed by an HQ finance officer, approved by an HQ finance approver; never changed once approved (FINF-01, FINF-02).';
COMMENT ON COLUMN finance.royalty_rules.tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.id IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.franchise_tenant_id IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.agreement_version_id IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.agreement_expires_on IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.version_no IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.effective_from IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.basis IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.rate_bp IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.amount_minor IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.currency IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.rounding_mode IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.collection_party IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.status IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.proposed_by IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.proposed_at IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.decided_by IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.decided_at IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.row_version IS 'class=internal';
COMMENT ON COLUMN finance.royalty_rules.updated_at IS 'class=internal';

-- One open proposal per franchise at a time.
CREATE UNIQUE INDEX royalty_rules_one_proposed
  ON finance.royalty_rules (tenant_id, franchise_tenant_id) WHERE status = 'proposed';
CREATE INDEX royalty_rules_in_force_idx
  ON finance.royalty_rules (tenant_id, franchise_tenant_id, effective_from)
  WHERE status = 'approved';

-- The royalty terms of a franchise in force on a day: the latest approved
-- version effective on or before it, while its agreement version still runs
-- on that day; otherwise no row. There is no default: a settlement or
-- royalty invoice without terms is refused (tasks 22, 46).
-- Runs as the caller, so RLS decides what it sees.
CREATE FUNCTION finance.royalty_rule_in_force(p_franchise_tenant_id uuid, p_on date)
  RETURNS TABLE (rule_id uuid, agreement_version_id uuid, basis text, rate_bp integer,
                 amount_minor bigint, currency text, rounding_mode text,
                 collection_party text)
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT r.id, r.agreement_version_id, r.basis, r.rate_bp, r.amount_minor, r.currency,
         r.rounding_mode, r.collection_party
    FROM finance.royalty_rules r
   WHERE r.tenant_id = app.hq_tenant_id() AND r.franchise_tenant_id = p_franchise_tenant_id
     AND r.status = 'approved' AND r.effective_from <= p_on
     AND p_on <= r.agreement_expires_on
   ORDER BY r.effective_from DESC, r.version_no DESC
   LIMIT 1
$fn$;
COMMENT ON FUNCTION finance.royalty_rule_in_force(uuid, date) IS
  'The approved royalty terms of a franchise in force on a day, or no row (FINF-01, FINF-02).';
REVOKE ALL ON FUNCTION finance.royalty_rule_in_force(uuid, date) FROM PUBLIC;

-- Rule versions: proposed by an HQ finance officer on the HQ tenant for a
-- franchise (the version number, proposer and times from the guard),
-- effective from tomorrow (UTC) or later; proposed -> approved or rejected
-- by an HQ finance approver, never the proposer (D16), and approved only
-- before its first day, so no period that has started changes terms;
-- nothing else ever changes.
CREATE FUNCTION finance.guard_royalty_rule_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor uuid;
  v_today date := pg_catalog.timezone('UTC', pg_catalog.now())::date;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance.immutable: royalty rules are never deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_actor := finance.document_actor();
  IF TG_OP = 'INSERT' THEN
    IF NOT core.caller_holds_royalty_rule_permission('finance.fee.manage') THEN
      RAISE EXCEPTION 'finance.royalty_rules_permission: only an HQ finance officer proposes royalty rules'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.tenant_id IS DISTINCT FROM app.hq_tenant_id()
       OR NEW.franchise_tenant_id = app.hq_tenant_id() THEN
      RAISE EXCEPTION 'finance.royalty_rules_hq_only: royalty rules are kept on the HQ tenant for a franchise'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status <> 'proposed' THEN
      RAISE EXCEPTION 'finance.status_step_invalid: a royalty rule starts as proposed'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.effective_from <= v_today THEN
      RAISE EXCEPTION 'finance.royalty_rule_backdated: a royalty rule starts tomorrow or later'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.version_no := coalesce((SELECT max(r.version_no) FROM finance.royalty_rules r
                                 WHERE r.tenant_id = NEW.tenant_id
                                   AND r.franchise_tenant_id = NEW.franchise_tenant_id), 0) + 1;
    NEW.proposed_by := v_actor;
    NEW.proposed_at := pg_catalog.now();
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    NEW.row_version := 1;
    NEW.updated_at := NEW.proposed_at;
    RETURN NEW;
  END IF;
  IF NOT core.caller_holds_royalty_rule_permission('finance.fee.approve') THEN
    RAISE EXCEPTION 'finance.royalty_rules_permission: only an HQ finance approver decides royalty rules'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.franchise_tenant_id, NEW.agreement_version_id,
      NEW.agreement_expires_on, NEW.version_no, NEW.effective_from, NEW.basis, NEW.rate_bp, NEW.amount_minor, NEW.currency,
      NEW.rounding_mode, NEW.collection_party, NEW.proposed_by, NEW.proposed_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.franchise_tenant_id, OLD.agreement_version_id,
      OLD.agreement_expires_on, OLD.version_no, OLD.effective_from, OLD.basis, OLD.rate_bp, OLD.amount_minor, OLD.currency,
      OLD.rounding_mode, OLD.collection_party, OLD.proposed_by, OLD.proposed_at) THEN
    RAISE EXCEPTION 'finance.immutable: only the status of a royalty rule changes'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (OLD.status = 'proposed' AND NEW.status IN ('approved', 'rejected')) THEN
    RAISE EXCEPTION 'finance.status_step_invalid: royalty rule % -> % is not allowed',
      OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  IF v_actor = OLD.proposed_by THEN
    RAISE EXCEPTION 'finance.self_approval: the proposer cannot decide this royalty rule'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status = 'approved' AND OLD.effective_from <= v_today THEN
    RAISE EXCEPTION 'finance.royalty_rule_backdated: a royalty rule is approved before it starts'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.decided_by := v_actor;
  NEW.decided_at := pg_catalog.now();
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := NEW.decided_at;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION finance.guard_royalty_rule_change() IS
  'BEFORE trigger: royalty rules proposed by an HQ finance officer and decided by a different HQ finance approver, never backdated, never changed once decided (FINF-01, FINF-02, D16).';
REVOKE ALL ON FUNCTION finance.guard_royalty_rule_change() FROM PUBLIC;

CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON finance.royalty_rules
  FOR EACH ROW EXECUTE FUNCTION finance.guard_royalty_rule_change();
CREATE TRIGGER refuse_tenant_key_change BEFORE UPDATE ON finance.royalty_rules
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
-- No TRUNCATE: it would erase the terms settlements were computed from.
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.royalty_rules
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- Row-level security (kind T, D2, D3)
-- ---------------------------------------------------------------------------

ALTER TABLE finance.royalty_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.royalty_rules FORCE ROW LEVEL SECURITY;

-- The rules sit on the HQ tenant; a franchise's own staff may read the terms
-- of their own franchise (its settlements apply them), and nobody else's.
CREATE POLICY royalty_rules_select ON finance.royalty_rules FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         OR franchise_tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY royalty_rules_insert ON finance.royalty_rules FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY royalty_rules_update ON finance.royalty_rules FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON finance.royalty_rules TO app_api;
GRANT INSERT (tenant_id, franchise_tenant_id, agreement_version_id, agreement_expires_on,
              effective_from, basis, rate_bp, amount_minor, currency, rounding_mode,
              collection_party)
  ON finance.royalty_rules TO app_api;
GRANT UPDATE (status) ON finance.royalty_rules TO app_api;
GRANT EXECUTE ON FUNCTION finance.royalty_rule_in_force(uuid, date) TO app_api;
