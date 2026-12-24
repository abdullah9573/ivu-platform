-- Public website inquiries (Milestone 1 task 33; SRS OPS-02 "capture
-- leads, consent, campaign source", FMS-04; coordinator decision
-- 2026-12-25, option A; database design D3, D8, D9, D14).
--
-- POST /v1/inquiries creates one lead from the public website, with the
-- person's own consent to be contacted, and can do nothing else. It runs
-- admissions.create_inquiry_lead(), a definer owned by the NOLOGIN
-- fn_admissions_inquiries (20270109000000), with no signed-in person:
-- - the handling tenant is the published catalog entry's own, read here,
--   never from the request;
-- - the lead starts `new`, unassigned, with the campaign code the API
--   gives (`website` or a campaign code of the page), its contact data
--   sealed by the API under the lead's own key (D14);
-- - website inquiries fill at most half of the tenant's daily lead limit;
--   the limit itself and the one-open-lead-per-email rule apply as to
--   every lead (the lead guard and the unique index); a second
--   inquiry with an open lead's email changes nothing and answers
--   `duplicate`, which the API never shows (no address enumeration);
-- - the consent event is the lead's own `recruitment_contact`, `web`.
-- The lead guard's second version admissions.guard_lead_change_v2() is
-- the current guard (20261230800500) copied word for word with one
-- exception: without a signed-in person, only fn_admissions_inquiries may
-- insert a new lead, whose creator is then the fixed public-website id
-- 019b2a00-0000-7000-8000-000000000033, never a person's. The trigger moves
-- to it; the old trigger goes in the post-deploy file 20270109000210.
-- The recruitment gate (the franchise may recruit) and the current notice
-- are read by the API from core and privacy in their own transactions
-- (D9), as for a counsellor's lead.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: nothing names the audit schema (the text gate reads the BEFORE INSERT OR UPDATE trigger clause as unqualified DML); a definer owned by the NOLOGIN fn_admissions_inquiries (D3), executable only by app_api as FUNCTION_GRANTS lists (two definers), with its exact column grants and policies on the leads, the catalog entries and the daily limits

CREATE FUNCTION admissions.guard_lead_change_v2() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_dedupe boolean := CURRENT_USER = 'fn_admissions_dedupe';
  v_submit boolean := CURRENT_USER = 'fn_admissions_submit';
  -- Task 33: the public website inquiry definer, the only writer without a
  -- signed-in person, and only of a new lead.
  v_inquiry boolean := CURRENT_USER = 'fn_admissions_inquiries';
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
  -- which the worker runs after a legal hold ends (task 24), and the public
  -- inquiry definer's new lead (task 33).
  IF v_me IS NULL AND NOT v_submit AND NOT (v_inquiry AND TG_OP = 'INSERT') THEN
    RAISE EXCEPTION 'admissions.lead_needs_person: leads are changed by a signed-in person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF v_me IS NULL AND NOT v_inquiry THEN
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
    -- The limit is read as the inserting role (app_api in the tenant's
    -- scope, and the public inquiry definer's owner through its own policy,
    -- task 33): a new lead writer needs a SELECT policy on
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
    -- An inquiry is created by the public website, a fixed id, never a person.
    NEW.created_by := CASE WHEN v_inquiry THEN '019b2a00-0000-7000-8000-000000000033'::uuid
                           ELSE v_me END;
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
COMMENT ON FUNCTION admissions.guard_lead_change_v2() IS
  'Lead guard (tasks 23, 23b, 24, 52) with one exception: the public inquiry definer adds a new lead without a person (task 33).';
REVOKE ALL ON FUNCTION admissions.guard_lead_change_v2() FROM PUBLIC;
CREATE TRIGGER guard_change_v2 BEFORE INSERT OR UPDATE ON admissions.leads
  FOR EACH ROW EXECUTE FUNCTION admissions.guard_lead_change_v2();

-- The tenant of a published catalog entry, for the API's recruitment gate
-- and notice before the inquiry (D9: read in their own transactions); the
-- inquiry definer checks the entry again.
CREATE FUNCTION admissions.inquiry_entry_tenant(p_catalog_entry_id uuid) RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT e.tenant_id FROM admissions.catalog_entries e
           WHERE e.id = p_catalog_entry_id AND e.status = 'published'
             AND e.published_from <= pg_catalog.now()
             AND (e.published_to IS NULL OR e.published_to > pg_catalog.now()));
COMMENT ON FUNCTION admissions.inquiry_entry_tenant(uuid) IS
  'The tenant of a published catalog entry, or NULL (task 33, the public inquiry).';

CREATE FUNCTION admissions.create_inquiry_lead(
  p_catalog_entry_id uuid,
  p_campaign_source text,
  p_dek_id uuid,
  p_given_name_enc bytea,
  p_family_name_enc bytea,
  p_email_enc bytea,
  p_email_hmac bytea,
  p_phone_enc bytea,
  p_phone_hmac bytea,
  p_hmac_key_version integer,
  p_notice_version_id uuid
) RETURNS TABLE (tenant_id uuid, lead_id uuid)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
#variable_conflict use_column
DECLARE
  v_tenant uuid;
  v_lead uuid;
  v_cap integer;
  v_count bigint;
BEGIN
  SELECT e.tenant_id INTO v_tenant
    FROM admissions.catalog_entries e
   WHERE e.id = p_catalog_entry_id AND e.status = 'published'
     AND e.published_from <= pg_catalog.now()
     AND (e.published_to IS NULL OR e.published_to > pg_catalog.now());
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.catalog_entry_unknown: no published catalog entry'
      USING ERRCODE = 'P0002';
  END IF;
  -- Website inquiries may fill at most half of the franchise's daily lead
  -- limit (security review): an anonymous flood never takes the room its
  -- counsellors need. Under the tenant's lead lock, as the guard's count.
  PERFORM pg_catalog.pg_advisory_xact_lock(73868511, pg_catalog.hashtext(v_tenant::text));
  SELECT c.daily_cap INTO v_cap FROM admissions.lead_daily_caps c
   WHERE c.tenant_id = v_tenant
   ORDER BY c.version DESC
   LIMIT 1;
  v_cap := COALESCE(v_cap, 500);
  SELECT pg_catalog.count(*) INTO v_count FROM admissions.leads l
   WHERE l.tenant_id = v_tenant
     AND l.created_by = '019b2a00-0000-7000-8000-000000000033'::uuid
     AND l.created_at > pg_catalog.clock_timestamp() - interval '1 day';
  IF v_count >= GREATEST(v_cap / 2, 1) THEN
    RAISE EXCEPTION 'admissions.inquiry_daily_cap: website inquiries reach half of the daily lead limit'
      USING ERRCODE = 'program_limit_exceeded';
  END IF;
  BEGIN
    INSERT INTO admissions.leads (tenant_id, catalog_entry_id, campaign_source, dek_id,
                                  given_name_enc, family_name_enc, email_enc, email_hmac,
                                  phone_enc, phone_hmac, hmac_key_version)
    VALUES (v_tenant, p_catalog_entry_id, p_campaign_source, p_dek_id, p_given_name_enc,
            p_family_name_enc, p_email_enc, p_email_hmac, p_phone_enc, p_phone_hmac,
            p_hmac_key_version)
    RETURNING id INTO v_lead;
  EXCEPTION WHEN unique_violation THEN
    -- An open lead with this email already exists in the franchise: the
    -- duplicate changes nothing (OPS-02 deduplication), and the caller is
    -- told nothing more than for a new inquiry.
    RETURN QUERY SELECT v_tenant, NULL::uuid;
    RETURN;
  END;
  INSERT INTO privacy.consent_events (tenant_id, subject_type, subject_id, purpose_code,
                                      notice_version_id, action, method)
  VALUES (v_tenant, 'lead', v_lead, 'recruitment_contact', p_notice_version_id, 'given', 'web');
  RETURN QUERY SELECT v_tenant, v_lead;
END
$fn$;
COMMENT ON FUNCTION admissions.create_inquiry_lead(uuid, text, uuid, bytea, bytea, bytea, bytea, bytea, bytea, integer, uuid) IS
  'Creates one lead from the public website with its own web consent, in the published catalog entry''s tenant; NULL lead for a duplicate (task 33, OPS-02).';

-- Grants and policies of the owner: it reads the published entries and the
-- tenant's daily limit and its leads (the guard counts them as the
-- inserting role), and inserts leads only.
GRANT USAGE ON SCHEMA admissions TO fn_admissions_inquiries;
GRANT SELECT (tenant_id, id, status, published_from, published_to)
  ON admissions.catalog_entries TO fn_admissions_inquiries;
CREATE POLICY inquiries_select ON admissions.catalog_entries FOR SELECT
  TO fn_admissions_inquiries USING (true);
GRANT SELECT (tenant_id, id, created_by, created_at) ON admissions.leads TO fn_admissions_inquiries;
GRANT INSERT (tenant_id, catalog_entry_id, campaign_source, dek_id, given_name_enc,
              family_name_enc, email_enc, email_hmac, phone_enc, phone_hmac, hmac_key_version)
  ON admissions.leads TO fn_admissions_inquiries;
CREATE POLICY inquiries_select ON admissions.leads FOR SELECT TO fn_admissions_inquiries
  USING (true);
-- The tenant also inside the request's own scope (set from the entry by
-- the API): a second wall beside the definer's lookup.
CREATE POLICY inquiries_insert ON admissions.leads FOR INSERT TO fn_admissions_inquiries
  WITH CHECK (status = 'new' AND assigned_membership_id IS NULL
              AND tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
GRANT SELECT (tenant_id, version, daily_cap) ON admissions.lead_daily_caps
  TO fn_admissions_inquiries;
CREATE POLICY inquiries_select ON admissions.lead_daily_caps FOR SELECT
  TO fn_admissions_inquiries USING (true);
GRANT USAGE ON SCHEMA app TO fn_admissions_inquiries;
GRANT EXECUTE ON FUNCTION app.person_id(), app.uuidv7(), app.tenant_ids() TO fn_admissions_inquiries;

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION admissions.inquiry_entry_tenant(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.inquiry_entry_tenant(uuid) TO app_api;
REVOKE ALL ON FUNCTION admissions.create_inquiry_lead(uuid, text, uuid, bytea, bytea, bytea, bytea, bytea, bytea, integer, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.create_inquiry_lead(uuid, text, uuid, bytea, bytea, bytea, bytea, bytea, bytea, integer, uuid)
  TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_inquiries;
ALTER FUNCTION admissions.inquiry_entry_tenant(uuid) OWNER TO fn_admissions_inquiries;
ALTER FUNCTION admissions.create_inquiry_lead(uuid, text, uuid, bytea, bytea, bytea, bytea, bytea, bytea, integer, uuid)
  OWNER TO fn_admissions_inquiries;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_inquiries;
