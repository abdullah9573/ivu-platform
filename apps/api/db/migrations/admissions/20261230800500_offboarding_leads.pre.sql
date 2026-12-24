-- What the offboarding of an exited franchise reads of admissions
-- (Milestone 1 task 52; SRS TEN-09 "securely delete eligible local copies";
-- task 23 leads, task 24 applications; D14 crypto-shredding).
--
-- New definers, owner fn_tenant_offboarding; those for app_api serve the
-- offboarding caller only (core.offboarding_tenants() refuses anyone
-- else), the three for app_worker (the deferred deletion) check no caller
-- and act only on leads of offboardings whose local-copies step is done
-- (core.offboarded_pending_tenants()):
--   admissions.offboarding_leads(tenant): the leads of the franchise and
--     its centres not yet shredded, with their data keys and whether each
--     was converted. A lead that never became an application is a local
--     copy: the API destroys its data key (its name, email and phone become
--     unreadable); a converted lead is kept with the applicant's admissions
--     record.
--   admissions.claim_offboarding_lead(tenant, lead) and
--     admissions.mark_offboarding_lead_shredded(tenant, lead): one lead per
--     transaction, under the holds lock: the key is claimed (refused under
--     a legal hold), destroyed by the API and the shred recorded (blind
--     indexes cleared, D14), so no duplicate check matches it.
--   admissions.pending_offboarded_leads(limit),
--   admissions.claim_offboarded_lead(tenant, lead) and
--   admissions.mark_offboarded_lead_shredded(tenant, lead) (app_worker):
--     the same for leads kept under a hold at the offboarding, once the
--     hold is released.
--   admissions.offboarding_lead_counts(tenant): shredded and converted
--     leads, the final state for the evidence.
--   admissions.offboarding_export_rows(tenant, detailed): the franchise's
--     leads and the applications it handled for the export: counts per
--     status, or per record (ids, statuses, campaign codes, dates; never a
--     name, contact or answer) under a recorded lawful basis.
--
-- admissions.guard_lead_change() (the invoker row trigger of tasks 23,
-- 23b and 24, owned by the migration role, not an fn_* definer) is
-- replaced with one new first branch for the offboarding shred; every
-- other rule is kept word for word (copied from 20261229200300).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definers owned by the NOLOGIN fn_tenant_offboarding (D3), executable only as FUNCTION_GRANTS lists, with the exact column grants and policies of the RLS manifest

CREATE OR REPLACE FUNCTION admissions.guard_lead_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_dedupe boolean := CURRENT_USER = 'fn_admissions_dedupe';
  v_submit boolean := CURRENT_USER = 'fn_admissions_submit';
  v_count bigint;
  v_cap integer;
BEGIN
  -- The offboarding of an exited franchise shreds the leads that never
  -- became an application (task 52, TEN-09, D14), once their data keys are
  -- destroyed: both blind indexes are cleared and the shred and the key's
  -- destruction are recorded, nothing else changes. Only its definers
  -- (owner fn_tenant_offboarding): the offboarding step, with its caller,
  -- and the worker's deferred deletion after a legal hold, without one.
  IF CURRENT_USER = 'fn_tenant_offboarding' THEN
    IF TG_OP <> 'UPDATE' OR OLD.status = 'converted'
       OR OLD.pii_shredded_at IS NOT NULL
       OR NEW.email_hmac IS NOT NULL OR NEW.phone_hmac IS NOT NULL
       OR (pg_catalog.to_jsonb(NEW) - ARRAY['email_hmac', 'phone_hmac', 'pii_shredded_at',
                                            'matching_disabled_at', 'dek_destroyed_at',
                                            'updated_at', 'row_version'])
          IS DISTINCT FROM
          (pg_catalog.to_jsonb(OLD) - ARRAY['email_hmac', 'phone_hmac', 'pii_shredded_at',
                                            'matching_disabled_at', 'dek_destroyed_at',
                                            'updated_at', 'row_version']) THEN
      RAISE EXCEPTION 'admissions.lead_shred_invalid: the offboarding only shreds a lead that never became an application, once'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.pii_shredded_at := pg_catalog.now();
    NEW.matching_disabled_at := COALESCE(OLD.matching_disabled_at, pg_catalog.now());
    NEW.dek_destroyed_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    NEW.row_version := OLD.row_version + 1;
    RETURN NEW;
  END IF;
  -- A signed-in person, except the deferred shred of fn_admissions_submit,
  -- which the worker runs after a legal hold ends (task 24).
  IF v_me IS NULL AND NOT v_submit THEN
    RAISE EXCEPTION 'admissions.lead_needs_person: leads are changed by a signed-in person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF v_me IS NULL THEN
      RAISE EXCEPTION 'admissions.lead_needs_person: leads are added by a signed-in person'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.status <> 'new' OR NEW.first_contact_at IS NOT NULL
       OR NEW.first_contact_method IS NOT NULL OR NEW.converted_application_id IS NOT NULL
       OR NEW.pii_shredded_at IS NOT NULL THEN
      RAISE EXCEPTION 'admissions.lead_status_invalid: a lead starts as new'
        USING ERRCODE = 'check_violation';
    END IF;
    -- The tenant's daily lead limit (task 23b; owner decisions 2026-12-22
    -- and 2026-12-23): HQ's latest setting for the tenant, else 500, read
    -- after the tenant's lead lock (advisory key 11, keyed class 73868511)
    -- so a parallel creation or limit change is seen; the new leads of the
    -- last day (rolling) are counted under the same lock, so parallel
    -- requests cannot pass the limit. The message carries the count and
    -- the limit for the refusal's audit event; the API never shows it.
    -- The limit is read as the inserting role (only app_api, in the
    -- tenant's scope): a new lead writer needs a SELECT policy on
    -- admissions.lead_daily_caps for the same tenant (apps/api/AGENTS.md).
    PERFORM pg_catalog.pg_advisory_xact_lock(73868511, pg_catalog.hashtext(NEW.tenant_id::text));
    SELECT c.daily_cap INTO v_cap FROM admissions.lead_daily_caps c
     WHERE c.tenant_id = NEW.tenant_id
     ORDER BY c.version DESC
     LIMIT 1;
    v_cap := COALESCE(v_cap, 500);
    SELECT pg_catalog.count(*) INTO v_count FROM admissions.leads l
     WHERE l.tenant_id = NEW.tenant_id
       AND l.created_at > pg_catalog.clock_timestamp() - interval '1 day';
    IF v_count >= v_cap THEN
      RAISE EXCEPTION 'admissions.lead_daily_cap: % new leads in the last day reach the limit of %',
        v_count, v_cap
        USING ERRCODE = 'program_limit_exceeded';
    END IF;
    NEW.created_by := v_me;
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    NEW.row_version := 1;
    RETURN NEW;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF v_submit THEN
      -- The applicant's submission converts their contacted lead (task 24).
      IF v_me IS NULL OR NOT (OLD.status IN ('contacted', 'qualified') AND NEW.status = 'converted'
              AND NEW.converted_application_id IS NOT NULL) THEN
        RAISE EXCEPTION 'admissions.lead_status_invalid: not a conversion step'
          USING ERRCODE = 'check_violation';
      END IF;
      NEW.converted_at := pg_catalog.now();
    ELSIF v_dedupe THEN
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
  ELSIF NEW.converted_application_id IS DISTINCT FROM OLD.converted_application_id
        OR NEW.converted_at IS DISTINCT FROM OLD.converted_at THEN
    RAISE EXCEPTION 'admissions.lead_status_invalid: a conversion is recorded by the conversion step'
      USING ERRCODE = 'check_violation';
  END IF;
  -- First contact is recorded once, with the contacted step only.
  IF NOT (OLD.status = 'new' AND NEW.status = 'contacted' AND NOT v_dedupe AND NOT v_submit)
     AND (NEW.first_contact_at IS DISTINCT FROM OLD.first_contact_at
          OR NEW.first_contact_method IS DISTINCT FROM OLD.first_contact_method
          OR NEW.first_contact_by IS DISTINCT FROM OLD.first_contact_by) THEN
    RAISE EXCEPTION 'admissions.lead_status_invalid: first contact is recorded by the contacted step'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Disabling a withdrawn converted lead for duplicate matching (task 24,
  -- commit security review): the blind indexes are replaced by random
  -- bytes, so admissions.check_duplicate_lead() (task 23, not replaced)
  -- matches nothing, while the key and the encrypted data stay (a legal
  -- hold may still need them). Once, before any shred; also allowed
  -- during a hold.
  IF NEW.matching_disabled_at IS DISTINCT FROM OLD.matching_disabled_at
     AND NEW.pii_shredded_at IS NOT DISTINCT FROM OLD.pii_shredded_at THEN
    IF NOT (OLD.matching_disabled_at IS NULL AND OLD.pii_shredded_at IS NULL
            AND OLD.status = 'converted' AND NEW.status = 'converted') THEN
      RAISE EXCEPTION 'admissions.lead_shred_invalid: only a converted lead is taken out of matching, once'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT v_submit THEN
      IF NOT EXISTS (
        SELECT 1 FROM privacy.current_consents c
         WHERE c.tenant_id = OLD.tenant_id AND c.subject_type = 'lead' AND c.subject_id = OLD.id
           AND c.purpose_code = 'recruitment_contact' AND c.subject_ref_type IS NULL
           AND c.action = 'withdrawn'
      ) THEN
        RAISE EXCEPTION 'admissions.lead_shred_invalid: staff take a converted lead out of matching only after the consent was withdrawn'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    NEW.matching_disabled_at := pg_catalog.now();
    NEW.email_hmac := pg_catalog.uuid_send(pg_catalog.gen_random_uuid())
                      || pg_catalog.uuid_send(pg_catalog.gen_random_uuid());
    NEW.phone_hmac := CASE WHEN OLD.phone_hmac IS NULL THEN NULL
                           ELSE pg_catalog.uuid_send(pg_catalog.gen_random_uuid())
                                || pg_catalog.uuid_send(pg_catalog.gen_random_uuid()) END;
  -- Shredding a converted lead (D14; task 24): the blind indexes are
  -- cleared together, once, and never otherwise changed.
  ELSIF NEW.pii_shredded_at IS DISTINCT FROM OLD.pii_shredded_at
     OR NEW.email_hmac IS DISTINCT FROM OLD.email_hmac
     OR NEW.phone_hmac IS DISTINCT FROM OLD.phone_hmac THEN
    IF NOT (OLD.pii_shredded_at IS NULL AND NEW.pii_shredded_at IS NOT NULL
            AND NEW.email_hmac IS NULL AND NEW.phone_hmac IS NULL
            AND OLD.status = 'converted' AND NEW.status = 'converted') THEN
      RAISE EXCEPTION 'admissions.lead_shred_invalid: only a converted lead is shredded, once, with both indexes cleared'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Nested, so the erasure owner never reads privacy (no grant there).
    IF NOT v_submit THEN
      IF NOT EXISTS (
        SELECT 1 FROM privacy.current_consents c
         WHERE c.tenant_id = OLD.tenant_id AND c.subject_type = 'lead' AND c.subject_id = OLD.id
           AND c.purpose_code = 'recruitment_contact' AND c.subject_ref_type IS NULL
           AND c.action = 'withdrawn'
      ) THEN
        RAISE EXCEPTION 'admissions.lead_shred_invalid: staff shred a converted lead only after the consent was withdrawn'
          USING ERRCODE = 'check_violation';
      END IF;
      -- Never while a legal hold covers the lead (its person or its
      -- tenant; SEC-08, task 46): the worker completes it after release.
      IF privacy.lead_on_hold(OLD.tenant_id, OLD.id) THEN
        RAISE EXCEPTION 'admissions.lead_shred_held: the lead is under a legal hold'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    NEW.pii_shredded_at := pg_catalog.now();
    -- Every shredded lead carries the marker too, so a marker alone never
    -- tells that a hold deferred the shred.
    NEW.matching_disabled_at := COALESCE(OLD.matching_disabled_at, pg_catalog.now());
  END IF;
  -- The key's destruction is recorded once, by the worker's definer only,
  -- after the shred (durable pending state, D14).
  IF NEW.dek_destroyed_at IS DISTINCT FROM OLD.dek_destroyed_at THEN
    IF NOT v_submit OR OLD.dek_destroyed_at IS NOT NULL OR OLD.pii_shredded_at IS NULL THEN
      RAISE EXCEPTION 'admissions.lead_shred_invalid: a key is marked destroyed once, after the shred'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.dek_destroyed_at := pg_catalog.now();
  END IF;
  NEW.updated_at := pg_catalog.now();
  NEW.row_version := OLD.row_version + 1;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION admissions.guard_lead_change() IS
  'Lead guard: actors and times from the context, the tenant''s daily lead limit, allowed steps only, first contact with evidence and a per-tenant limit (tasks 23, 23b); conversion and shredding of converted leads (task 24); the offboarding shred of unconverted leads (task 52).';

CREATE FUNCTION admissions.offboarding_leads(p_tenant_id uuid)
  RETURNS TABLE (lead_id uuid, dek_id uuid, converted boolean)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT l.id, l.dek_id, l.status = 'converted'
      FROM admissions.leads l
     WHERE l.tenant_id = ANY (core.offboarding_tenants(p_tenant_id))
       AND l.pii_shredded_at IS NULL
     ORDER BY l.id;
END
$fn$;
COMMENT ON FUNCTION admissions.offboarding_leads(uuid) IS
  'The unshredded leads of an exited franchise and its centres with their data keys, for the offboarding caller only (task 52).';

-- The offboarding step deletes one lead per transaction, like the worker:
-- the claim takes the holds lock (advisory key 24) and refuses while any
-- tenant of the franchise is under a legal hold; the key is destroyed and
-- the shred marked before the commit, so the lock covers all three and a
-- hold placed meanwhile waits (task 46 rule). For the offboarding caller
-- only (core.offboarding_tenants()).
CREATE FUNCTION admissions.claim_offboarding_lead(p_tenant_id uuid, p_lead_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_tenants uuid[] := core.offboarding_tenants(p_tenant_id);
  v_dek uuid;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
  IF EXISTS (SELECT 1 FROM privacy.legal_holds h
              WHERE h.released_at IS NULL AND h.scope_type = 'tenant'
                AND h.scope_id = ANY (v_tenants)) THEN
    RAISE EXCEPTION 'privacy.tenant_on_hold: a legal hold covers this franchise'
      USING ERRCODE = '55000';
  END IF;
  SELECT l.dek_id INTO v_dek FROM admissions.leads l
   WHERE l.tenant_id = ANY (v_tenants) AND l.id = p_lead_id
     AND l.status <> 'converted' AND l.pii_shredded_at IS NULL
     FOR UPDATE;
  RETURN v_dek;
END
$fn$;
COMMENT ON FUNCTION admissions.claim_offboarding_lead(uuid, uuid) IS
  'The data key of an unconverted, unshredded lead of an exited franchise while no legal hold covers it, holding the holds lock; for the offboarding caller only (task 52).';

CREATE FUNCTION admissions.mark_offboarding_lead_shredded(p_tenant_id uuid, p_lead_id uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_tenants uuid[] := core.offboarding_tenants(p_tenant_id);
BEGIN
  -- The claim's checks again (a direct call never marks a held lead).
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
  IF EXISTS (SELECT 1 FROM privacy.legal_holds h
              WHERE h.released_at IS NULL AND h.scope_type = 'tenant'
                AND h.scope_id = ANY (v_tenants)) THEN
    RAISE EXCEPTION 'privacy.tenant_on_hold: a legal hold covers this franchise'
      USING ERRCODE = '55000';
  END IF;
  UPDATE admissions.leads l
     SET email_hmac = NULL, phone_hmac = NULL
   WHERE l.tenant_id = ANY (v_tenants) AND l.id = p_lead_id
     AND l.status <> 'converted' AND l.pii_shredded_at IS NULL;
  RETURN FOUND;
END
$fn$;
COMMENT ON FUNCTION admissions.mark_offboarding_lead_shredded(uuid, uuid) IS
  'Records the shred of a lead whose key the offboarding step destroyed, in the claim''s transaction; for the offboarding caller only (task 52).';

CREATE FUNCTION admissions.offboarding_lead_counts(p_tenant_id uuid)
  RETURNS TABLE (shredded bigint, unshredded bigint, converted bigint)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_tenants uuid[] := core.offboarding_tenants(p_tenant_id);
BEGIN
  RETURN QUERY
    SELECT count(*) FILTER (WHERE l.status <> 'converted' AND l.pii_shredded_at IS NOT NULL),
           count(*) FILTER (WHERE l.status <> 'converted' AND l.pii_shredded_at IS NULL),
           count(*) FILTER (WHERE l.status = 'converted')
      FROM admissions.leads l
     WHERE l.tenant_id = ANY (v_tenants);
END
$fn$;
COMMENT ON FUNCTION admissions.offboarding_lead_counts(uuid) IS
  'How many leads of an exited franchise are shredded, not yet shredded and converted, for the offboarding caller only (task 52).';

CREATE FUNCTION admissions.offboarding_export_rows(p_tenant_id uuid, p_detailed boolean)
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
      (SELECT 'lead'::text, l.id, l.status, l.campaign_source,
              (l.created_at AT TIME ZONE 'UTC')::date, NULL::date, 1::bigint, NULL::uuid
         FROM admissions.leads l
        WHERE l.tenant_id = ANY (v_tenants)
        ORDER BY l.id
        LIMIT 100001)
      UNION ALL
      (SELECT 'application'::text, a.id, a.status, NULL::text,
              (a.submitted_at AT TIME ZONE 'UTC')::date, NULL::date, 1::bigint, a.person_id
         FROM admissions.applications a
        WHERE a.handling_tenant_id = ANY (v_tenants)
        ORDER BY a.id
        LIMIT 100001);
  ELSE
    RETURN QUERY
      SELECT 'lead'::text, NULL::uuid, l.status, NULL::text, NULL::date, NULL::date,
             count(*)::bigint, NULL::uuid
        FROM admissions.leads l
       WHERE l.tenant_id = ANY (v_tenants)
       GROUP BY l.status
      UNION ALL
      SELECT 'application'::text, NULL::uuid, a.status, NULL::text, NULL::date, NULL::date,
             count(*)::bigint, NULL::uuid
        FROM admissions.applications a
       WHERE a.handling_tenant_id = ANY (v_tenants)
       GROUP BY a.status;
  END IF;
END
$fn$;
COMMENT ON FUNCTION admissions.offboarding_export_rows(uuid, boolean) IS
  'The leads and applications of an exited franchise for its offboarding export: counts per status, or per record under a recorded lawful basis (task 52).';

-- The deferred deletion (task 52): a lead kept under a legal hold at the
-- offboarding is deleted by the worker once no hold covers its franchise.
-- The worker lists the pending leads, then per lead, in one transaction,
-- claims the key (the holds lock, advisory key 24, is taken and held, so a
-- hold placed meanwhile waits), destroys it and marks the shred.
CREATE FUNCTION admissions.pending_offboarded_leads(p_limit integer)
  RETURNS TABLE (tenant_id uuid, lead_id uuid)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT l.tenant_id, l.id FROM admissions.leads l
   WHERE l.tenant_id = ANY (core.offboarded_pending_tenants())
     AND l.status <> 'converted' AND l.pii_shredded_at IS NULL
   ORDER BY l.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 0), 0), 1000)
$fn$;
COMMENT ON FUNCTION admissions.pending_offboarded_leads(integer) IS
  'Unconverted leads of offboarded franchises still waiting for deletion, for the worker (task 52).';

CREATE FUNCTION admissions.claim_offboarded_lead(p_tenant_id uuid, p_lead_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_dek uuid;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
  IF EXISTS (SELECT 1 FROM privacy.legal_holds h
              WHERE h.released_at IS NULL AND h.scope_type = 'tenant'
                AND h.scope_id = ANY (core.offboarding_set_of(p_tenant_id))) THEN
    RETURN NULL;
  END IF;
  SELECT l.dek_id INTO v_dek FROM admissions.leads l
   WHERE l.tenant_id = p_tenant_id AND l.id = p_lead_id
     AND l.tenant_id = ANY (core.offboarded_pending_tenants())
     AND l.status <> 'converted' AND l.pii_shredded_at IS NULL
     FOR UPDATE;
  RETURN v_dek;
END
$fn$;
COMMENT ON FUNCTION admissions.claim_offboarded_lead(uuid, uuid) IS
  'The data key of a pending offboarded lead while no legal hold covers its franchise, holding the holds lock, else NULL (task 52).';

CREATE FUNCTION admissions.mark_offboarded_lead_shredded(p_tenant_id uuid, p_lead_id uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  -- The claim's checks again (a direct call never marks a held lead).
  PERFORM pg_catalog.pg_advisory_xact_lock(738685, 24);
  IF EXISTS (SELECT 1 FROM privacy.legal_holds h
              WHERE h.released_at IS NULL AND h.scope_type = 'tenant'
                AND h.scope_id = ANY (core.offboarding_set_of(p_tenant_id))) THEN
    RAISE EXCEPTION 'privacy.tenant_on_hold: a legal hold covers this franchise'
      USING ERRCODE = '55000';
  END IF;
  UPDATE admissions.leads l
     SET email_hmac = NULL, phone_hmac = NULL
   WHERE l.tenant_id = p_tenant_id AND l.id = p_lead_id
     AND l.tenant_id = ANY (core.offboarded_pending_tenants())
     AND l.status <> 'converted' AND l.pii_shredded_at IS NULL;
  RETURN FOUND;
END
$fn$;
COMMENT ON FUNCTION admissions.mark_offboarded_lead_shredded(uuid, uuid) IS
  'Records the shred of a pending offboarded lead whose key the worker destroyed (task 52).';

GRANT USAGE ON SCHEMA app, admissions TO fn_tenant_offboarding;
GRANT SELECT (tenant_id, id, dek_id, status, campaign_source, created_at, pii_shredded_at)
  ON admissions.leads TO fn_tenant_offboarding;
GRANT UPDATE (email_hmac, phone_hmac) ON admissions.leads TO fn_tenant_offboarding;
CREATE POLICY offboarding_select ON admissions.leads FOR SELECT
  TO fn_tenant_offboarding USING (true);
GRANT USAGE ON SCHEMA privacy TO fn_tenant_offboarding;
GRANT SELECT (tenant_id, scope_type, scope_id, released_at) ON privacy.legal_holds
  TO fn_tenant_offboarding;
CREATE POLICY offboarding_select ON privacy.legal_holds FOR SELECT
  TO fn_tenant_offboarding USING (true);
CREATE POLICY offboarding_update ON admissions.leads FOR UPDATE
  TO fn_tenant_offboarding USING (status <> 'converted' AND pii_shredded_at IS NULL)
  WITH CHECK (pii_shredded_at IS NOT NULL);
GRANT SELECT (id, person_id, handling_tenant_id, status, submitted_at)
  ON admissions.applications TO fn_tenant_offboarding;
CREATE POLICY offboarding_select ON admissions.applications FOR SELECT
  TO fn_tenant_offboarding USING (true);

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION admissions.offboarding_leads(uuid),
  admissions.claim_offboarding_lead(uuid, uuid), admissions.mark_offboarding_lead_shredded(uuid, uuid),
  admissions.offboarding_lead_counts(uuid),
  admissions.offboarding_export_rows(uuid, boolean),
  admissions.pending_offboarded_leads(integer), admissions.claim_offboarded_lead(uuid, uuid),
  admissions.mark_offboarded_lead_shredded(uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.pending_offboarded_leads(integer),
  admissions.claim_offboarded_lead(uuid, uuid), admissions.mark_offboarded_lead_shredded(uuid, uuid)
  TO app_worker;
GRANT EXECUTE ON FUNCTION admissions.offboarding_leads(uuid),
  admissions.claim_offboarding_lead(uuid, uuid), admissions.mark_offboarding_lead_shredded(uuid, uuid),
  admissions.offboarding_lead_counts(uuid),
  admissions.offboarding_export_rows(uuid, boolean)
  TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA admissions TO fn_tenant_offboarding;
ALTER FUNCTION admissions.offboarding_leads(uuid) OWNER TO fn_tenant_offboarding;
ALTER FUNCTION admissions.claim_offboarding_lead(uuid, uuid) OWNER TO fn_tenant_offboarding;
ALTER FUNCTION admissions.mark_offboarding_lead_shredded(uuid, uuid) OWNER TO fn_tenant_offboarding;
ALTER FUNCTION admissions.offboarding_lead_counts(uuid) OWNER TO fn_tenant_offboarding;
ALTER FUNCTION admissions.offboarding_export_rows(uuid, boolean) OWNER TO fn_tenant_offboarding;
ALTER FUNCTION admissions.pending_offboarded_leads(integer) OWNER TO fn_tenant_offboarding;
ALTER FUNCTION admissions.claim_offboarded_lead(uuid, uuid) OWNER TO fn_tenant_offboarding;
ALTER FUNCTION admissions.mark_offboarded_lead_shredded(uuid, uuid) OWNER TO fn_tenant_offboarding;
REVOKE CREATE ON SCHEMA admissions FROM fn_tenant_offboarding;
