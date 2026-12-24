-- The per-tenant daily lead limit (Milestone 1 task 23b; owner decisions
-- 2026-12-22 and 2026-12-23, milestone Decisions 54; SRS OPS-02, TEN-01,
-- SEC-08; data model 2.6; database design D2 kind T, D3, D8; threat model
-- PG-12).
--
-- Task 23 refused a new lead past a fixed 500 per tenant per day. The limit
-- is now a setting per tenant that HQ changes:
--
-- - admissions.lead_daily_caps (kind T, append-only): every limit HQ set
--   for a tenant, with the limit before it, its version (1, 2, ... per
--   tenant) and the person. The latest version is in force; a tenant
--   without one keeps the default of 500. Only
--   admissions.set_lead_daily_cap() writes it.
-- - admissions.set_lead_daily_cap(tenant, limit, expected version) (owner
--   fn_admissions_lead_cap): checks in the database that the signed-in
--   caller is HQ with `franchise.lifecycle.activate` on the tenant
--   (core.caller_may_set_lead_cap(); the role `franchise_director`, no
--   role-catalog change), takes a whole number from 1 to 10000, refuses a
--   stale version (optimistic lock, D8) and writes the next version under
--   the tenant's lead lock (advisory key 11, keyed class 73868511). The
--   API audits the change with the old and the new limit in the same
--   transaction.
-- - admissions.guard_lead_change() is replaced (it is owned by
--   app_migrator, not by a function owner): task 24's rules unchanged, and
--   a new lead reads the tenant's limit after taking the tenant's lead lock
--   and is refused at it (`admissions.lead_daily_cap`, answered 429). The
--   API audits a refusal on the tenant's stream with the count and the
--   limit only.
--
-- This settles the `TODO(M1-21): make the daily lead cap a per-franchise
-- setting.` markers of the applied task 23 and 24 migrations
-- (20261222120200_admissions_leads, 20261223130100_application_rules).
-- Applied migrations are never edited, so the markers stay in those files;
-- the per-tenant path now exists here.
--
-- Squawk: the limit and the version are small bounded integers.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads `BEFORE TRUNCATE ON` and the functions' `SELECT ... INTO` as unqualified DML or TRUNCATE in a file whose functions set search_path; every table is schema-qualified and nothing touches the audit schema
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: a definer owned by the NOLOGIN fn_admissions_lead_cap (D3), executable only by app_api as FUNCTION_GRANTS lists; exact grants of the RLS manifest entry

-- ---------------------------------------------------------------------------
-- The limits
-- ---------------------------------------------------------------------------

CREATE TABLE admissions.lead_daily_caps (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  version integer NOT NULL CONSTRAINT lead_daily_caps_version_positive CHECK (version >= 1),
  daily_cap integer NOT NULL CONSTRAINT lead_daily_caps_range
    CHECK (daily_cap BETWEEN 1 AND 10000),
  previous_cap integer NOT NULL CONSTRAINT lead_daily_caps_previous_range
    CHECK (previous_cap BETWEEN 1 AND 10000),
  set_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT lead_daily_caps_version_unique UNIQUE (tenant_id, version)
);
COMMENT ON TABLE admissions.lead_daily_caps IS
  'Every daily lead limit HQ set for a tenant (task 23b); the latest version is in force, else 500; written only by set_lead_daily_cap().';
COMMENT ON COLUMN admissions.lead_daily_caps.tenant_id IS 'class=internal';
COMMENT ON COLUMN admissions.lead_daily_caps.id IS 'class=internal';
COMMENT ON COLUMN admissions.lead_daily_caps.version IS 'class=internal';
COMMENT ON COLUMN admissions.lead_daily_caps.daily_cap IS 'class=internal';
COMMENT ON COLUMN admissions.lead_daily_caps.previous_cap IS 'class=internal';
COMMENT ON COLUMN admissions.lead_daily_caps.set_by IS 'class=internal';
COMMENT ON COLUMN admissions.lead_daily_caps.created_at IS 'class=internal';

CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON admissions.lead_daily_caps
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON admissions.lead_daily_caps
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

ALTER TABLE admissions.lead_daily_caps ENABLE ROW LEVEL SECURITY;
ALTER TABLE admissions.lead_daily_caps FORCE ROW LEVEL SECURITY;
-- The tenant's own staff read it (the lead guard runs as the caller), HQ
-- through its scope; only the owner writes, for a tenant in the caller's
-- scope and as the signed-in person.
CREATE POLICY t_select ON admissions.lead_daily_caps FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_select ON admissions.lead_daily_caps FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY lead_cap_select ON admissions.lead_daily_caps FOR SELECT
  TO fn_admissions_lead_cap
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY lead_cap_insert ON admissions.lead_daily_caps FOR INSERT
  TO fn_admissions_lead_cap
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND set_by = (SELECT app.person_id()));

-- ---------------------------------------------------------------------------
-- Changing a limit
-- ---------------------------------------------------------------------------

CREATE FUNCTION admissions.set_lead_daily_cap(p_tenant_id uuid, p_daily_cap integer,
                                              p_expected_version integer)
  RETURNS TABLE (old_cap integer, new_cap integer, new_version integer)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_version integer;
  v_current integer;
BEGIN
  -- HQ only, checked again in the database (TEN-01): the tenant is in the
  -- caller's verified scope and the caller holds HQ's franchise permission
  -- on it; a franchise's own staff never pass.
  IF v_me IS NULL OR NOT core.caller_may_set_lead_cap(p_tenant_id) THEN
    RAISE EXCEPTION 'admissions.permission_denied: only HQ changes a daily lead limit'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_daily_cap IS NULL OR p_daily_cap < 1 OR p_daily_cap > 10000 THEN
    RAISE EXCEPTION 'admissions.lead_cap_invalid: a daily lead limit is a whole number from 1 to 10000'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The tenant's lead lock (advisory key 11): changes of one tenant run one
  -- at a time, and a lead created after this commit reads the new limit.
  PERFORM pg_catalog.pg_advisory_xact_lock(73868511, pg_catalog.hashtext(p_tenant_id::text));
  SELECT c.version, c.daily_cap INTO v_version, v_current FROM admissions.lead_daily_caps c
   WHERE c.tenant_id = p_tenant_id
   ORDER BY c.version DESC
   LIMIT 1;
  v_version := COALESCE(v_version, 0);
  v_current := COALESCE(v_current, 500);
  -- Optimistic lock (D8): the caller names the version they read (0 for
  -- the default), so two HQ people never overwrite each other unseen.
  IF p_expected_version IS DISTINCT FROM v_version THEN
    RAISE EXCEPTION 'admissions.version_conflict: the daily lead limit changed since it was read'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO admissions.lead_daily_caps (tenant_id, version, daily_cap, previous_cap, set_by)
  VALUES (p_tenant_id, v_version + 1, p_daily_cap, v_current, v_me);
  old_cap := v_current;
  new_cap := p_daily_cap;
  new_version := v_version + 1;
  RETURN NEXT;
END
$fn$;
COMMENT ON FUNCTION admissions.set_lead_daily_cap(uuid, integer, integer) IS
  'HQ sets a tenant''s daily lead limit (1 to 10000) at the version it read; returns the limit before and after and the new version (task 23b).';

-- ---------------------------------------------------------------------------
-- The lead guard, reading the tenant's limit (replaces task 24's)
-- ---------------------------------------------------------------------------

-- Task 24's rules unchanged (20261223130100), except the daily lead limit
-- on INSERT, which is now the tenant's (see above).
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
  'Lead guard: actors and times from the context, the tenant''s daily lead limit, allowed steps only, first contact with evidence and a per-tenant limit (tasks 23, 23b); conversion and shredding of converted leads (task 24).';

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

GRANT SELECT ON admissions.lead_daily_caps TO app_api, app_api_hq;

GRANT USAGE ON SCHEMA admissions TO fn_admissions_lead_cap;
GRANT USAGE ON SCHEMA app TO fn_admissions_lead_cap;
GRANT EXECUTE ON FUNCTION app.person_id(), app.tenant_ids(), app.uuidv7()
  TO fn_admissions_lead_cap;
GRANT SELECT ON admissions.lead_daily_caps TO fn_admissions_lead_cap;
GRANT INSERT (tenant_id, version, daily_cap, previous_cap, set_by)
  ON admissions.lead_daily_caps TO fn_admissions_lead_cap;

REVOKE ALL ON FUNCTION admissions.set_lead_daily_cap(uuid, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.set_lead_daily_cap(uuid, integer, integer) TO app_api;

-- The hand-over. ALTER ... OWNER TO needs CREATE on the schema for the new
-- owner; granted only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_lead_cap;
ALTER FUNCTION admissions.set_lead_daily_cap(uuid, integer, integer)
  OWNER TO fn_admissions_lead_cap;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_lead_cap;
