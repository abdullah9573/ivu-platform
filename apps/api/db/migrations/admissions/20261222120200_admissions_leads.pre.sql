-- Franchise leads, duplicate checks and lead disputes (SRS OPS-02; database
-- design D3, D9, D14; data model 2.6, 3.2; threat model PG-12; Milestone 1
-- task 23).
--
-- - admissions.leads (kind T): a franchise's own enquirer, before any
--   application. The contact data is a deliberate copy (data model 3.2):
--   encrypted under a per-lead data key in the key store, with keyed HMAC
--   blind indexes of the normalised email and phone, so the lead never
--   joins HQ's global identity graph and another tenant can never read it.
--   The lead blind indexes use their own HMAC purposes (`lead_email`,
--   `lead_phone`), so they cannot be joined with core.person_pii either.
--   App roles write the lead itself, its first contact and its own status
--   steps; only fn_admissions_dedupe closes a lead as lost on HQ's decision.
-- - admissions.duplicate_checks (kind T, append-only): every completed
--   check of a lead against other tenants, written only by
--   admissions.check_duplicate_lead() (next file); its rate limits count
--   these rows.
-- - admissions.lead_disputes (kind T on the HQ tenant): the HQ queue of
--   pairs of leads of two tenants that match. IDs only, no contact data;
--   franchises never read it. A dispute is symmetric: neither lead is
--   favoured or changed until HQ decides.
-- - admissions.lead_dispute_links (kind T on each lead's tenant): the
--   dispute reference of each of the two leads, so both franchises see the
--   same yes-or-no and reference, and nothing else.
-- - admissions.status_history (kind T, append-only): every lead status
--   step with its actor, written only by a definer trigger on the lead (D8,
--   D9: each module keeps its own status history).
-- - admissions.idempotency_keys: the module's own keys, because a lead's
--   write, its consent event and its key commit together and a transaction
--   may not also touch core (D9; same shape as core.idempotency_keys).
--
-- Squawk: row_version and the HMAC key version are small counters, and an
-- HTTP status is not a key.
-- squawk-ignore-file prefer-bigint-over-int, prefer-bigint-over-smallint
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: nothing here names the audit schema; the text gate reads the BEFORE UPDATE OR DELETE and TRUNCATE trigger clauses and the trigger function's assignments as unqualified DML in a file whose functions set search_path; every table is schema-qualified
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: exact grants of the RLS manifest entries: app roles read and write leads by column in their tenant scope; only fn_admissions_dedupe writes checks, disputes, the dispute columns of a lead and, through the definer trigger it owns, the lead status history; the purge owner sees expired keys only

CREATE SCHEMA admissions;
COMMENT ON SCHEMA admissions IS
  'Admissions: leads, duplicate checks and disputes (task 23); applications and offers later (T, H).';

-- ---------------------------------------------------------------------------
-- Leads
-- ---------------------------------------------------------------------------

CREATE TABLE admissions.leads (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- What the franchise markets (admissions.catalog_entries, task 22; a
  -- loose reference until that table exists, then checked on insert).
  catalog_entry_id uuid NOT NULL,
  -- A campaign code such as `spring_fair_2027`: a code, never free text, so
  -- no personal data reaches it.
  campaign_source text NOT NULL,
  -- The counsellor's staff membership in this tenant (core.memberships, loose).
  assigned_membership_id uuid,
  status text NOT NULL DEFAULT 'new',
  -- The lead's data key in the key store; the key never enters this database (D14).
  dek_id uuid NOT NULL,
  given_name_enc bytea,
  family_name_enc bytea,
  email_enc bytea,
  email_hmac bytea,
  phone_enc bytea,
  phone_hmac bytea,
  hmac_key_version integer NOT NULL,
  -- First-contact evidence (PG-12): when and how the counsellor contacted
  -- the person (entered with the contacted step, never before the lead and
  -- its consent existed, never in the future) and who recorded it (the
  -- guard). A duplicate check needs it; it gives no priority in a dispute.
  first_contact_at timestamptz,
  first_contact_method text,
  first_contact_by uuid,
  -- The application the lead became (task 24; admissions.applications).
  converted_application_id uuid,
  converted_at timestamptz,
  -- Crypto-shredding of the lead's key (data model 3.2): the encrypted
  -- columns become unreadable and the blind indexes are cleared.
  pii_shredded_at timestamptz,
  created_by uuid NOT NULL,
  row_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT leads_campaign_source_format CHECK (campaign_source ~ '^[a-z0-9][a-z0-9_.-]{0,63}$'),
  CONSTRAINT leads_status_known
    CHECK (status IN ('new', 'contacted', 'qualified', 'converted', 'lost')),
  CONSTRAINT leads_first_contact_method_known
    CHECK (first_contact_method IN ('phone', 'email', 'in_person', 'message')),
  CONSTRAINT leads_key_version_positive CHECK (hmac_key_version >= 1),
  CONSTRAINT leads_row_version_positive CHECK (row_version > 0),
  -- Every *_enc column holds the key-store envelope ('IVE' + version 1,
  -- 12-byte nonce, ciphertext and 16-byte tag), never plaintext (D14).
  CONSTRAINT leads_given_name_envelope CHECK (
    pg_catalog.substr(given_name_enc, 1, 4) = '\x49564501'::bytea AND pg_catalog.length(given_name_enc) BETWEEN 32 AND 4096),
  CONSTRAINT leads_family_name_envelope CHECK (
    pg_catalog.substr(family_name_enc, 1, 4) = '\x49564501'::bytea AND pg_catalog.length(family_name_enc) BETWEEN 32 AND 4096),
  CONSTRAINT leads_email_envelope CHECK (
    pg_catalog.substr(email_enc, 1, 4) = '\x49564501'::bytea AND pg_catalog.length(email_enc) BETWEEN 32 AND 4096),
  CONSTRAINT leads_phone_envelope CHECK (
    pg_catalog.substr(phone_enc, 1, 4) = '\x49564501'::bytea AND pg_catalog.length(phone_enc) BETWEEN 32 AND 4096),
  CONSTRAINT leads_email_hmac_size CHECK (pg_catalog.length(email_hmac) = 32),
  CONSTRAINT leads_phone_hmac_size CHECK (pg_catalog.length(phone_hmac) = 32),
  -- A live lead has its name and email; a blind index only next to its value.
  CONSTRAINT leads_contact_present CHECK (
    pii_shredded_at IS NOT NULL
    OR (given_name_enc IS NOT NULL AND family_name_enc IS NOT NULL AND email_enc IS NOT NULL
        AND email_hmac IS NOT NULL)),
  CONSTRAINT leads_phone_pair CHECK (phone_hmac IS NULL OR phone_enc IS NOT NULL),
  -- Shredding clears the blind indexes too (D14 "erasure clears every keyed hash").
  CONSTRAINT leads_shredded_no_hmac
    CHECK (pii_shredded_at IS NULL OR (email_hmac IS NULL AND phone_hmac IS NULL)),
  CONSTRAINT leads_first_contact_pair CHECK (
    (first_contact_at IS NULL) = (first_contact_by IS NULL)
    AND (first_contact_at IS NULL) = (first_contact_method IS NULL)),
  CONSTRAINT leads_contacted_has_evidence
    CHECK (status IN ('new', 'lost') OR first_contact_at IS NOT NULL),
  CONSTRAINT leads_converted_pair CHECK (
    (status = 'converted') = (converted_application_id IS NOT NULL AND converted_at IS NOT NULL))
);
COMMENT ON TABLE admissions.leads IS
  'A franchise''s own leads: encrypted contact data under a per-lead key, blind indexes for the duplicate check (OPS-02, D14).';
COMMENT ON COLUMN admissions.leads.tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.leads.id IS 'class=internal';
COMMENT ON COLUMN admissions.leads.catalog_entry_id IS 'class=internal';
COMMENT ON COLUMN admissions.leads.campaign_source IS 'class=internal';
COMMENT ON COLUMN admissions.leads.assigned_membership_id IS 'class=internal';
COMMENT ON COLUMN admissions.leads.status IS 'class=internal';
COMMENT ON COLUMN admissions.leads.dek_id IS 'class=internal';
COMMENT ON COLUMN admissions.leads.given_name_enc IS 'class=pii; encrypted under the lead key';
COMMENT ON COLUMN admissions.leads.family_name_enc IS 'class=pii; encrypted under the lead key';
COMMENT ON COLUMN admissions.leads.email_enc IS 'class=pii; encrypted under the lead key';
COMMENT ON COLUMN admissions.leads.email_hmac IS 'class=confidential; keyed HMAC, key outside the database';
COMMENT ON COLUMN admissions.leads.phone_enc IS 'class=pii; encrypted under the lead key';
COMMENT ON COLUMN admissions.leads.phone_hmac IS 'class=confidential; keyed HMAC, key outside the database';
COMMENT ON COLUMN admissions.leads.hmac_key_version IS 'class=internal';
COMMENT ON COLUMN admissions.leads.first_contact_at IS 'class=internal';
COMMENT ON COLUMN admissions.leads.first_contact_method IS 'class=internal';
COMMENT ON COLUMN admissions.leads.first_contact_by IS 'class=internal';
COMMENT ON COLUMN admissions.leads.converted_application_id IS 'class=internal';
COMMENT ON COLUMN admissions.leads.converted_at IS 'class=internal';
COMMENT ON COLUMN admissions.leads.pii_shredded_at IS 'class=internal';
COMMENT ON COLUMN admissions.leads.created_by IS 'class=internal';
COMMENT ON COLUMN admissions.leads.row_version IS 'class=internal';
COMMENT ON COLUMN admissions.leads.created_at IS 'class=internal';
COMMENT ON COLUMN admissions.leads.updated_at IS 'class=internal';

-- The franchise list, newest first with keyset pages (data model 4.6).
CREATE INDEX leads_list_idx ON admissions.leads (tenant_id, id DESC);
-- The duplicate check looks up another tenant's leads by blind index. With
-- tenant_id first (D3), PostgreSQL 18 answers it with a B-tree skip scan
-- over the few tenants of a cell.
CREATE INDEX leads_email_hmac_idx ON admissions.leads (tenant_id, email_hmac);
CREATE INDEX leads_phone_hmac_idx ON admissions.leads (tenant_id, phone_hmac);
-- One open lead per person and franchise: a second one with the same email
-- is refused (deduplication inside the tenant, OPS-02). Lost and converted
-- leads do not block a new enquiry.
CREATE UNIQUE INDEX leads_open_email_unique ON admissions.leads (tenant_id, email_hmac)
  WHERE status IN ('new', 'contacted', 'qualified') AND email_hmac IS NOT NULL;

-- The lead guard (D8): actors and times come from the context, never the
-- caller; a daily cap on new leads per tenant; only allowed status steps;
-- first contact only with its evidence and under a per-tenant limit; the dedupe owner only closes an open lead
-- as lost on HQ's decision.
CREATE FUNCTION admissions.guard_lead_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_dedupe boolean := CURRENT_USER = 'fn_admissions_dedupe';
  v_count bigint;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'admissions.lead_needs_person: leads are changed by a signed-in person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'new' OR NEW.first_contact_at IS NOT NULL
       OR NEW.first_contact_method IS NOT NULL OR NEW.converted_application_id IS NOT NULL
       OR NEW.pii_shredded_at IS NOT NULL THEN
      RAISE EXCEPTION 'admissions.lead_status_invalid: a lead starts as new'
        USING ERRCODE = 'check_violation';
    END IF;
    -- At most 500 new leads per tenant per day (owner decision 2026-12-22,
    -- recommended solution), counted under the tenant's lead lock (advisory
    -- key 11, keyed class 73868511).
    -- TODO(M1-21): make the daily lead cap a per-franchise setting.
    PERFORM pg_catalog.pg_advisory_xact_lock(73868511, pg_catalog.hashtext(NEW.tenant_id::text));
    SELECT pg_catalog.count(*) INTO v_count FROM admissions.leads l
     WHERE l.tenant_id = NEW.tenant_id
       AND l.created_at > pg_catalog.clock_timestamp() - interval '1 day';
    IF v_count >= 500 THEN
      RAISE EXCEPTION 'admissions.lead_daily_cap: 500 new leads per tenant per day'
        USING ERRCODE = 'program_limit_exceeded';
    END IF;
    NEW.created_by := v_me;
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    NEW.row_version := 1;
    RETURN NEW;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF v_dedupe THEN
      -- HQ's dispute decision closes the other open lead (decide_lead_dispute()).
      IF NOT (OLD.status IN ('new', 'contacted', 'qualified') AND NEW.status = 'lost') THEN
        RAISE EXCEPTION 'admissions.lead_status_invalid: not a dispute decision step'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF OLD.status = 'new' AND NEW.status = 'contacted' THEN
      -- First-contact evidence (PG-12): when and how, entered by the
      -- counsellor, never before the lead (and its consent, written in the
      -- same transaction) existed and never in the future.
      IF NEW.first_contact_at IS NULL OR NEW.first_contact_method IS NULL
         OR NEW.first_contact_at < OLD.created_at
         OR NEW.first_contact_at > pg_catalog.now() THEN
        RAISE EXCEPTION 'admissions.contact_evidence_invalid: a first contact needs its method and a time between the lead''s creation and now'
          USING ERRCODE = 'check_violation';
      END IF;
      -- Bulk flipping is blunted: 30 contacted steps per tenant per minute
      -- and 200 per day, counted under the tenant's lead lock (advisory key
      -- 11, keyed class 73868511).
      PERFORM pg_catalog.pg_advisory_xact_lock(73868511, pg_catalog.hashtext(NEW.tenant_id::text));
      SELECT pg_catalog.count(*) INTO v_count FROM admissions.status_history h
       WHERE h.tenant_id = NEW.tenant_id AND h.to_status = 'contacted'
         AND h.created_at > pg_catalog.clock_timestamp() - interval '1 minute';
      IF v_count >= 30 THEN
        RAISE EXCEPTION 'admissions.contact_rate_limited: 30 contacted steps per tenant per minute'
          USING ERRCODE = 'program_limit_exceeded';
      END IF;
      SELECT pg_catalog.count(*) INTO v_count FROM admissions.status_history h
       WHERE h.tenant_id = NEW.tenant_id AND h.to_status = 'contacted'
         AND h.created_at > pg_catalog.clock_timestamp() - interval '1 day';
      IF v_count >= 200 THEN
        RAISE EXCEPTION 'admissions.contact_rate_limited: 200 contacted steps per tenant per day'
          USING ERRCODE = 'program_limit_exceeded';
      END IF;
      NEW.first_contact_by := v_me;
    ELSIF NOT ((OLD.status = 'contacted' AND NEW.status = 'qualified')
               OR (OLD.status IN ('new', 'contacted', 'qualified') AND NEW.status = 'lost')) THEN
      RAISE EXCEPTION 'admissions.lead_status_invalid: % to % is not an allowed step', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- First contact is recorded once, with the contacted step only.
  IF NOT (OLD.status = 'new' AND NEW.status = 'contacted' AND NOT v_dedupe)
     AND (NEW.first_contact_at IS DISTINCT FROM OLD.first_contact_at
          OR NEW.first_contact_method IS DISTINCT FROM OLD.first_contact_method
          OR NEW.first_contact_by IS DISTINCT FROM OLD.first_contact_by) THEN
    RAISE EXCEPTION 'admissions.lead_status_invalid: first contact is recorded by the contacted step'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := pg_catalog.now();
  NEW.row_version := OLD.row_version + 1;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_lead_change() IS
  'Lead guard: actors and times from the context, allowed steps only, first contact with evidence and a per-tenant limit (task 23).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION admissions.guard_lead_change() FROM PUBLIC;
CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE ON admissions.leads
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_lead_change();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON admissions.leads
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

ALTER TABLE admissions.leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.leads FORCE ROW LEVEL SECURITY;
CREATE POLICY t_select ON admissions.leads FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY t_insert ON admissions.leads FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY t_update ON admissions.leads FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_select ON admissions.leads FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
-- The dedupe owner compares blind indexes across tenants and moves a lead
-- into or out of a dispute; its functions take only the caller's own lead
-- or an HQ dispute (next file).
CREATE POLICY dedupe_select ON admissions.leads FOR SELECT TO fn_admissions_dedupe
  USING (true);
CREATE POLICY dedupe_update ON admissions.leads FOR UPDATE TO fn_admissions_dedupe
  USING (true) WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- Duplicate checks (append-only)
-- ---------------------------------------------------------------------------

CREATE TABLE admissions.duplicate_checks (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  lead_id uuid NOT NULL,
  checked_by uuid NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  result text NOT NULL,
  -- The HQ dispute this check found or opened (admissions.lead_disputes on
  -- the HQ tenant; a loose reference across tenants).
  dispute_id uuid,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, lead_id) REFERENCES admissions.leads (tenant_id, id),
  CONSTRAINT duplicate_checks_result_known CHECK (result IN ('none', 'duplicate')),
  -- A duplicate over the dispute caps may have no reference yet (owner
  -- decision 2026-12-22); a `none` never has one.
  CONSTRAINT duplicate_checks_dispute_pair CHECK (result = 'duplicate' OR dispute_id IS NULL)
);
COMMENT ON TABLE admissions.duplicate_checks IS
  'Every completed duplicate check of a lead (PG-12): its rate limits count these rows; written only by check_duplicate_lead().';
COMMENT ON COLUMN admissions.duplicate_checks.tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_checks.id IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_checks.lead_id IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_checks.checked_by IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_checks.checked_at IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_checks.result IS 'class=internal';
COMMENT ON COLUMN admissions.duplicate_checks.dispute_id IS 'class=internal';
CREATE INDEX duplicate_checks_tenant_idx ON admissions.duplicate_checks (tenant_id, checked_at);
CREATE INDEX duplicate_checks_lead_idx
  ON admissions.duplicate_checks (tenant_id, lead_id, checked_at);

CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON admissions.duplicate_checks
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON admissions.duplicate_checks
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

ALTER TABLE admissions.duplicate_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.duplicate_checks FORCE ROW LEVEL SECURITY;
CREATE POLICY t_select ON admissions.duplicate_checks FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_select ON admissions.duplicate_checks FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY dedupe_select ON admissions.duplicate_checks FOR SELECT TO fn_admissions_dedupe
  USING (true);
CREATE POLICY dedupe_insert ON admissions.duplicate_checks FOR INSERT TO fn_admissions_dedupe
  WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- Lead disputes (the HQ queue)
-- ---------------------------------------------------------------------------

CREATE TABLE admissions.lead_disputes (
  -- Always the HQ tenant: the queue is HQ's (OPS-02 "route disputed leads to HQ").
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- The lead whose check found the match, and the other tenant's matching
  -- lead. Loose references across tenants: IDs only. Which one checked
  -- first gives no priority (owner decision 2026-12-22, symmetric disputes).
  lead_tenant_id uuid NOT NULL,
  lead_id uuid NOT NULL,
  other_tenant_id uuid NOT NULL,
  other_lead_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'open',
  -- When the dispute was opened to both franchises; NULL while queued
  -- behind a cap (HQ sees it; the franchises do not).
  opened_at timestamptz,
  -- The tenant whose check opened (or promoted) the dispute, charged with
  -- it in the 50-per-day cap; the HQ tenant when HQ decides a queued one.
  opened_by_tenant_id uuid,
  decision text,
  decided_by uuid,
  decided_at timestamptz,
  row_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT lead_disputes_hq_only CHECK (tenant_id = app.hq_tenant_id()),
  CONSTRAINT lead_disputes_other_tenant CHECK (other_tenant_id <> lead_tenant_id),
  CONSTRAINT lead_disputes_status_known CHECK (status IN ('queued', 'open', 'decided')),
  CONSTRAINT lead_disputes_opened CHECK (
    (status = 'queued') = (opened_at IS NULL)
    AND (status = 'queued') = (opened_by_tenant_id IS NULL)),
  CONSTRAINT lead_disputes_decision_known
    CHECK (decision IN ('lead_tenant_keeps', 'other_tenant_keeps', 'both_keep')),
  CONSTRAINT lead_disputes_decided CHECK (
    (status = 'decided') = (decision IS NOT NULL AND decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CONSTRAINT lead_disputes_row_version_positive CHECK (row_version > 0)
);
COMMENT ON TABLE admissions.lead_disputes IS
  'HQ queue of leads that match another tenant''s lead (OPS-02): IDs only, written only by fn_admissions_dedupe.';
COMMENT ON COLUMN admissions.lead_disputes.tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.lead_disputes.id IS 'class=internal';
COMMENT ON COLUMN admissions.lead_disputes.lead_tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.lead_disputes.lead_id IS 'class=internal';
COMMENT ON COLUMN admissions.lead_disputes.other_tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.lead_disputes.other_lead_id IS 'class=internal';
COMMENT ON COLUMN admissions.lead_disputes.status IS 'class=internal';
COMMENT ON COLUMN admissions.lead_disputes.opened_at IS 'class=internal';
COMMENT ON COLUMN admissions.lead_disputes.opened_by_tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.lead_disputes.decision IS 'class=internal';
COMMENT ON COLUMN admissions.lead_disputes.decided_by IS 'class=internal';
COMMENT ON COLUMN admissions.lead_disputes.decided_at IS 'class=internal';
COMMENT ON COLUMN admissions.lead_disputes.row_version IS 'class=internal';
COMMENT ON COLUMN admissions.lead_disputes.created_at IS 'class=internal';
COMMENT ON COLUMN admissions.lead_disputes.updated_at IS 'class=internal';
-- The HQ queue, newest first with keyset pages.
-- The queue caps: the daily count of disputes a franchise opened, and the
-- open disputes of one lead against one other franchise, from either side.
CREATE INDEX lead_disputes_opened_by_idx
  ON admissions.lead_disputes (tenant_id, opened_by_tenant_id, opened_at);
CREATE INDEX lead_disputes_lead_side_idx
  ON admissions.lead_disputes (tenant_id, lead_id, other_tenant_id, status);
CREATE INDEX lead_disputes_other_side_idx
  ON admissions.lead_disputes (tenant_id, other_lead_id, lead_tenant_id, status);
CREATE INDEX lead_disputes_queue_idx ON admissions.lead_disputes (tenant_id, status, id DESC);
-- One open dispute per lead; and the pair lookup of a repeated check.
-- One dispute per pair of leads, whichever side checked.
CREATE UNIQUE INDEX lead_disputes_pair_unique
  ON admissions.lead_disputes (tenant_id, LEAST(lead_id, other_lead_id),
                               GREATEST(lead_id, other_lead_id));
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON admissions.lead_disputes
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

ALTER TABLE admissions.lead_disputes ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.lead_disputes FORCE ROW LEVEL SECURITY;
-- Only callers with the HQ tenant in scope see the queue; a franchise
-- never reads it (it learns only the dispute id of its own check).
CREATE POLICY t_select ON admissions.lead_disputes FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_select ON admissions.lead_disputes FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY dedupe_select ON admissions.lead_disputes FOR SELECT TO fn_admissions_dedupe
  USING (true);
CREATE POLICY dedupe_insert ON admissions.lead_disputes FOR INSERT TO fn_admissions_dedupe
  WITH CHECK (tenant_id = app.hq_tenant_id());
CREATE POLICY dedupe_update ON admissions.lead_disputes FOR UPDATE TO fn_admissions_dedupe
  USING (true) WITH CHECK (tenant_id = app.hq_tenant_id());

-- ---------------------------------------------------------------------------
-- Dispute references of each lead (both sides of a dispute)
-- ---------------------------------------------------------------------------

CREATE TABLE admissions.lead_dispute_links (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  lead_id uuid NOT NULL,
  -- admissions.lead_disputes on the HQ tenant (loose across tenants).
  dispute_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, lead_id) REFERENCES admissions.leads (tenant_id, id)
);
COMMENT ON TABLE admissions.lead_dispute_links IS
  'The HQ dispute reference of each lead in a dispute, on the lead''s own tenant (OPS-02); written only by fn_admissions_dedupe.';
COMMENT ON COLUMN admissions.lead_dispute_links.tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.lead_dispute_links.id IS 'class=internal';
COMMENT ON COLUMN admissions.lead_dispute_links.lead_id IS 'class=internal';
COMMENT ON COLUMN admissions.lead_dispute_links.dispute_id IS 'class=internal';
COMMENT ON COLUMN admissions.lead_dispute_links.created_at IS 'class=internal';
CREATE UNIQUE INDEX lead_dispute_links_unique
  ON admissions.lead_dispute_links (tenant_id, lead_id, dispute_id);

CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON admissions.lead_dispute_links
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON admissions.lead_dispute_links
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

ALTER TABLE admissions.lead_dispute_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.lead_dispute_links FORCE ROW LEVEL SECURITY;
CREATE POLICY t_select ON admissions.lead_dispute_links FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_select ON admissions.lead_dispute_links FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY dedupe_select ON admissions.lead_dispute_links FOR SELECT TO fn_admissions_dedupe
  USING (true);
CREATE POLICY dedupe_insert ON admissions.lead_dispute_links FOR INSERT TO fn_admissions_dedupe
  WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- Idempotency keys of the admissions routes (D9, D13; data model 2.18)
-- ---------------------------------------------------------------------------

CREATE TABLE admissions.idempotency_keys (
  tenant_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  key text NOT NULL,
  route text NOT NULL,
  request_hash bytea NOT NULL,
  status_code smallint NOT NULL,
  resource_type text,
  resource_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- The retention period (threat model OBX-6): set only by this default.
  expires_at timestamptz NOT NULL DEFAULT pg_catalog.now() + interval '24 hours',
  PRIMARY KEY (tenant_id, principal_id, key),
  -- Client keys are opaque tokens such as UUIDs: no spaces and no '@', so a
  -- key cannot carry personal data.
  CONSTRAINT idempotency_keys_key_format CHECK (key ~ '^[A-Za-z0-9_.:-]{8,128}$'),
  CONSTRAINT idempotency_keys_route_format
    CHECK (route ~ '^(POST|PUT|PATCH|DELETE) /[A-Za-z0-9_/:{}.-]{0,199}$'),
  CONSTRAINT idempotency_keys_hash_size CHECK (pg_catalog.length(request_hash) = 32),
  -- Only a committed success is stored: a failed request rolls back with
  -- its key, so a retry runs it again.
  CONSTRAINT idempotency_keys_status_success CHECK (status_code BETWEEN 200 AND 299),
  CONSTRAINT idempotency_keys_resource_type_format
    CHECK (resource_type ~ '^[a-z][a-z0-9_.]{0,63}$'),
  CONSTRAINT idempotency_keys_resource_pair CHECK ((resource_type IS NULL) = (resource_id IS NULL)),
  CONSTRAINT idempotency_keys_retention
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '7 days')
);
COMMENT ON TABLE admissions.idempotency_keys IS
  'Idempotency keys of admissions routes, scoped by (tenant, principal, key), with the request hash and result; no response body (D13, SRS §19).';
COMMENT ON COLUMN admissions.idempotency_keys.tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.idempotency_keys.principal_id IS 'class=internal';
COMMENT ON COLUMN admissions.idempotency_keys.key IS 'class=internal';
COMMENT ON COLUMN admissions.idempotency_keys.route IS 'class=internal';
COMMENT ON COLUMN admissions.idempotency_keys.request_hash IS 'class=internal';
COMMENT ON COLUMN admissions.idempotency_keys.status_code IS 'class=internal';
COMMENT ON COLUMN admissions.idempotency_keys.resource_type IS 'class=internal';
COMMENT ON COLUMN admissions.idempotency_keys.resource_id IS 'class=internal';
COMMENT ON COLUMN admissions.idempotency_keys.created_at IS 'class=internal';
COMMENT ON COLUMN admissions.idempotency_keys.expires_at IS 'class=internal';
-- The retention purge reads expired rows across tenants.
CREATE INDEX idempotency_keys_expiry_idx ON admissions.idempotency_keys (tenant_id, expires_at);

ALTER TABLE admissions.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.idempotency_keys FORCE ROW LEVEL SECURITY;
-- Every policy also binds the principal, so one caller can never read or
-- block another caller's key (threat model OBX-5).
CREATE POLICY idempotency_keys_select ON admissions.idempotency_keys FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND principal_id = (SELECT app.person_id()));
CREATE POLICY idempotency_keys_insert ON admissions.idempotency_keys FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND principal_id = (SELECT app.person_id()));
-- The purge function's owner sees and deletes expired rows only.
CREATE POLICY idempotency_keys_purge_select ON admissions.idempotency_keys FOR SELECT
  TO fn_admissions_retention
  USING (expires_at < pg_catalog.now());
CREATE POLICY idempotency_keys_purge_delete ON admissions.idempotency_keys FOR DELETE
  TO fn_admissions_retention
  USING (expires_at < pg_catalog.now());

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA admissions TO app_api, app_api_hq, fn_admissions_dedupe,
  fn_admissions_retention;
GRANT SELECT ON admissions.leads, admissions.duplicate_checks, admissions.lead_disputes,
  admissions.lead_dispute_links
  TO app_api, app_api_hq;
-- Leads: the declared columns on insert (the guard sets the actor, times
-- and versions); on update the status and assignment only (the guard sets
-- first contact, times and versions). No DELETE: a lead is closed as lost
-- or shredded, never deleted (D8).
GRANT INSERT (tenant_id, catalog_entry_id, campaign_source, assigned_membership_id, dek_id,
              given_name_enc, family_name_enc, email_enc, email_hmac, phone_enc, phone_hmac,
              hmac_key_version)
  ON admissions.leads TO app_api;
GRANT UPDATE (status, assigned_membership_id, first_contact_at, first_contact_method)
  ON admissions.leads TO app_api;
GRANT SELECT ON admissions.leads, admissions.duplicate_checks, admissions.lead_disputes,
  admissions.lead_dispute_links
  TO fn_admissions_dedupe;
GRANT INSERT (tenant_id, lead_id, dispute_id) ON admissions.lead_dispute_links
  TO fn_admissions_dedupe;
GRANT UPDATE (status) ON admissions.leads TO fn_admissions_dedupe;
GRANT INSERT (tenant_id, lead_id, checked_by, result, dispute_id)
  ON admissions.duplicate_checks TO fn_admissions_dedupe;
GRANT INSERT (tenant_id, lead_tenant_id, lead_id, other_tenant_id, other_lead_id, status,
              opened_at, opened_by_tenant_id)
  ON admissions.lead_disputes TO fn_admissions_dedupe;
GRANT UPDATE (status, opened_at, opened_by_tenant_id, decision, decided_by, decided_at, row_version, updated_at)
  ON admissions.lead_disputes TO fn_admissions_dedupe;
GRANT SELECT ON admissions.idempotency_keys TO app_api;
GRANT INSERT (tenant_id, principal_id, key, route, request_hash, status_code, resource_type,
              resource_id)
  ON admissions.idempotency_keys TO app_api;
GRANT SELECT, DELETE ON admissions.idempotency_keys TO fn_admissions_retention;

-- ---------------------------------------------------------------------------
-- Status history of leads (append-only; D8, D9)
-- ---------------------------------------------------------------------------

-- core.status_history's shape without reason_code, reason and
-- correlation_id: lead steps carry no reason, and the audit event of each
-- step holds the correlation id.
CREATE TABLE admissions.status_history (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  from_status text,
  to_status text NOT NULL,
  effective_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  actor_type text NOT NULL,
  actor_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT status_history_entity_type_known CHECK (entity_type = 'admissions.lead'),
  CONSTRAINT status_history_from_status_format CHECK (from_status ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT status_history_to_status_format CHECK (to_status ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT status_history_status_changes CHECK (from_status IS DISTINCT FROM to_status),
  CONSTRAINT status_history_actor_type_known CHECK (actor_type IN ('person', 'system')),
  CONSTRAINT status_history_actor_id_present CHECK (actor_type = 'system' OR actor_id IS NOT NULL)
);
COMMENT ON TABLE admissions.status_history IS
  'Append-only status timeline of admissions entities (D8, D9); written only by the lead status trigger.';
COMMENT ON COLUMN admissions.status_history.tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.status_history.id IS 'class=internal';
COMMENT ON COLUMN admissions.status_history.entity_type IS 'class=internal';
COMMENT ON COLUMN admissions.status_history.entity_id IS 'class=internal';
COMMENT ON COLUMN admissions.status_history.from_status IS 'class=internal';
COMMENT ON COLUMN admissions.status_history.to_status IS 'class=internal';
COMMENT ON COLUMN admissions.status_history.effective_at IS 'class=internal';
COMMENT ON COLUMN admissions.status_history.actor_type IS 'class=internal';
COMMENT ON COLUMN admissions.status_history.actor_id IS 'class=internal';
COMMENT ON COLUMN admissions.status_history.created_at IS 'class=internal';
CREATE INDEX status_history_entity_idx
  ON admissions.status_history (tenant_id, entity_type, entity_id, effective_at);

CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON admissions.status_history
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON admissions.status_history
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

ALTER TABLE admissions.status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.status_history FORCE ROW LEVEL SECURITY;
CREATE POLICY t_select ON admissions.status_history FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_select ON admissions.status_history FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY dedupe_insert ON admissions.status_history FOR INSERT TO fn_admissions_dedupe
  WITH CHECK (true);
GRANT SELECT ON admissions.status_history TO app_api, app_api_hq;
GRANT INSERT (tenant_id, entity_type, entity_id, from_status, to_status, actor_type, actor_id)
  ON admissions.status_history TO fn_admissions_dedupe;

-- Every lead status (the first one and each step, by any path: the API
-- steps and the dispute functions) becomes a history row with the person
-- in the context. A definer owned by fn_admissions_dedupe, so app roles
-- only read the history.
CREATE FUNCTION admissions.record_lead_status() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NULL;
  END IF;
  INSERT INTO admissions.status_history (tenant_id, entity_type, entity_id, from_status,
                                         to_status, actor_type, actor_id)
  VALUES (NEW.tenant_id, 'admissions.lead', NEW.id,
          CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status,
          CASE WHEN v_me IS NULL THEN 'system' ELSE 'person' END, v_me);
  RETURN NULL;
END
$fn$;
COMMENT ON FUNCTION admissions.record_lead_status() IS
  'Writes the lead status history row of every status (D8, task 23 review).';
-- A trigger function: triggers run it without an EXECUTE check.
REVOKE ALL ON FUNCTION admissions.record_lead_status() FROM PUBLIC;
CREATE TRIGGER record_status AFTER INSERT OR UPDATE OF status ON admissions.leads
  FOR EACH ROW EXECUTE FUNCTION admissions.record_lead_status();
GRANT CREATE ON SCHEMA admissions TO fn_admissions_dedupe;
ALTER FUNCTION admissions.record_lead_status() OWNER TO fn_admissions_dedupe;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_dedupe;
