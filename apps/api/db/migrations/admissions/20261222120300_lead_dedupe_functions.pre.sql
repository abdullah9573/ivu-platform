-- The duplicate-lead check, the HQ dispute decision and the idempotency
-- purge of the admissions module (SRS OPS-02; database design D3 "SECURITY
-- DEFINER rules", D9, D13, D14; data model 2.6, 2.19; threat model PG-12;
-- Milestone 1 task 23).
--
-- admissions.check_duplicate_lead(p_lead_id) is the only path that
-- compares a lead with other tenants' leads. Against the enumeration
-- oracle of PG-12 it:
--   - takes only the caller's own lead (in app.tenant_ids(), never a
--     tenant from a parameter) and only after first contact was recorded
--     on it (status contacted or qualified);
--   - answers only `none` or `duplicate`, a dispute id and the tenant's own
--     count of checks today: never the other
--     tenant, its lead or any contact data; a dispute id is a fresh UUIDv7
--     on the HQ tenant, so it says nothing about the other tenant;
--   - refuses more than 20 checks per tenant per minute, 3 per lead per
--     day and 100 per tenant per day (rolling windows), counted under the
--     tenant's advisory lock (key 11, keyed class 73868511) so concurrent
--     checks cannot slip past a limit;
--   - opens at most one dispute per other tenant, at most 3 per check and
--     50 per franchise per day, and keeps at most one open dispute between
--     a lead and any one other franchise (on each side); a match over a cap
--     becomes a `queued` dispute HQ sees, opened by a later check once there
--     is room (still `duplicate` for the franchise; the API alerts), under
--     per-lead advisory locks taken in sorted order (key 13);
--   - records every completed check (admissions.duplicate_checks) and
--     writes an audit event on the lead's stream; a new dispute also writes
--     one on the HQ stream.
-- The API raises the alerts and audits refused checks.
--
-- A match is another tenant's contacted lead with the same email or phone
-- blind index under the same HMAC key version that is neither lost nor
-- shredded (a lead nobody has contacted never counts). Disputes are
-- symmetric (owner decision 2026-12-22, recommended solution): one dispute
-- per pair of leads, whichever side checks, linked to both leads so both
-- franchises see the same yes-or-no and reference; neither lead is changed
-- or favoured, and who checked or contacted first gives no priority.
--
-- admissions.decide_lead_dispute(p_dispute_id, p_decision) is HQ's
-- decision: `lead_tenant_keeps` or `other_tenant_keeps` closes the other
-- side's lead as lost (if still open); `both_keep` changes nothing. The
-- route checks `admissions.lead_dispute.decide`; the function checks that
-- the caller has the HQ tenant in scope.
--
-- migration-safety: allow AUDIT_SCHEMA, GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definer functions owned by the NOLOGIN fn_admissions_dedupe and fn_admissions_retention (D3), executable only as FUNCTION_GRANTS lists; the dedupe owner gets the context functions, the audit writer column grants and an insert policy limited to its four admissions actions

-- ---------------------------------------------------------------------------
-- Context and audit rights of the dedupe owner
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA app TO fn_admissions_dedupe;
GRANT EXECUTE ON FUNCTION app.tenant_ids(), app.person_id(), app.hq_tenant_id(), app.uuidv7()
  TO fn_admissions_dedupe;

GRANT USAGE ON SCHEMA audit TO fn_admissions_dedupe;
GRANT INSERT (tenant_id, occurred_at, schema_version, category, action, outcome, reason_code,
              severity, actor_type, actor_id, actor_session_id, auth_method, mfa_level,
              role_grant_id, on_behalf_of_actor_id, agent_config_version_id, agent_run_id,
              target_type, target_id, target_tenant_id, acting_scope_tenant_id, request_id,
              correlation_id, route, context_key_id, src_ip_enc, user_agent_enc,
              subject_person_id, details_dek_id, details)
  ON audit.events TO fn_admissions_dedupe;
-- Only its own admissions actions: the check on the lead's stream (a
-- tenant in the caller's scope), the dispute events on the HQ stream, and
-- a lead closed by HQ's decision on its own franchise's stream.
CREATE POLICY events_insert_admissions_dedupe ON audit.events FOR INSERT TO fn_admissions_dedupe
  WITH CHECK ((category = 'data_access' AND action = 'admissions.lead.duplicate_checked'
               AND tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
              OR (category = 'admin'
                  AND action IN ('admissions.lead_dispute.opened', 'admissions.lead_dispute.decided')
                  AND tenant_id = app.hq_tenant_id())
              -- HQ's decision records a closed lead on that franchise's
              -- stream; only a caller with HQ in scope decides.
              OR (category = 'admin' AND action = 'admissions.lead.closed_by_dispute'
                  AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[])));

-- ---------------------------------------------------------------------------
-- The duplicate check
-- ---------------------------------------------------------------------------

CREATE FUNCTION admissions.check_duplicate_lead(p_lead_id uuid, p_correlation_id uuid)
RETURNS TABLE (result text, dispute_id uuid, checks_today bigint, disputes_capped boolean)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
-- The output columns share names with table columns; SQL names mean columns.
#variable_conflict use_column
DECLARE
  v_me uuid := app.person_id();
  v_lead record;
  v_other record;
  v_found uuid;
  v_dispute uuid;
  v_result text;
  v_count bigint;
  v_checks bigint;
  v_created integer := 0;
  v_tenant_new bigint;
  v_capped boolean := false;
  v_tenants uuid[];
  v_ids uuid[];
  v_hash integer;
  v_status text;
  v_allowed boolean;
  i integer;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'admissions.lead_needs_person: a duplicate check needs a signed-in person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The caller's own lead only: its tenant must be in the caller's scope.
  SELECT l.tenant_id, l.id, l.status, l.email_hmac, l.phone_hmac, l.hmac_key_version,
         l.first_contact_at, l.pii_shredded_at
    INTO v_lead
    FROM admissions.leads l
   WHERE l.id = p_lead_id
     AND l.tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.lead_not_found: no such lead in the caller scope'
      USING ERRCODE = 'no_data_found';
  END IF;

  -- One check of a tenant at a time, so the limits below count every
  -- earlier check (advisory key 11, keyed class 73868511).
  PERFORM pg_catalog.pg_advisory_xact_lock(73868511, pg_catalog.hashtext(v_lead.tenant_id::text));
  -- Read again under the tenant lock. No row lock on the lead: the per-lead
  -- advisory locks below serialise checks, and a row lock here could wait
  -- in a cycle with another check's foreign-key read or HQ's decision
  -- (security review of PR #75; lock order: tenant key 11, lead keys 13 in
  -- sorted order, then dispute rows).
  SELECT l.tenant_id, l.id, l.status, l.email_hmac, l.phone_hmac, l.hmac_key_version,
         l.first_contact_at, l.pii_shredded_at
    INTO v_lead
    FROM admissions.leads l
   WHERE l.tenant_id = v_lead.tenant_id AND l.id = p_lead_id;

  -- First-contact evidence (PG-12): only a lead someone has contacted.
  IF v_lead.status NOT IN ('contacted', 'qualified') OR v_lead.first_contact_at IS NULL
     OR v_lead.pii_shredded_at IS NOT NULL OR v_lead.email_hmac IS NULL THEN
    RAISE EXCEPTION 'admissions.lead_not_checkable: only a contacted or qualified lead is checked'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT pg_catalog.count(*) INTO v_count FROM admissions.duplicate_checks c
   WHERE c.tenant_id = v_lead.tenant_id
     AND c.checked_at > pg_catalog.clock_timestamp() - interval '1 minute';
  IF v_count >= 20 THEN
    RAISE EXCEPTION 'admissions.duplicate_check_rate_limited: 20 checks per tenant per minute'
      USING ERRCODE = 'program_limit_exceeded';
  END IF;
  SELECT pg_catalog.count(*) INTO v_count FROM admissions.duplicate_checks c
   WHERE c.tenant_id = v_lead.tenant_id AND c.lead_id = v_lead.id
     AND c.checked_at > pg_catalog.clock_timestamp() - interval '1 day';
  IF v_count >= 3 THEN
    RAISE EXCEPTION 'admissions.duplicate_check_rate_limited: 3 checks per lead per day'
      USING ERRCODE = 'program_limit_exceeded';
  END IF;
  SELECT pg_catalog.count(*) INTO v_count FROM admissions.duplicate_checks c
   WHERE c.tenant_id = v_lead.tenant_id
     AND c.checked_at > pg_catalog.clock_timestamp() - interval '1 day';
  IF v_count >= 100 THEN
    RAISE EXCEPTION 'admissions.duplicate_check_daily_cap: 100 checks per tenant per day'
      USING ERRCODE = 'program_limit_exceeded';
  END IF;

  v_checks := v_count;
  v_result := 'none';
  v_dispute := NULL;

  -- At most one matching lead per other tenant (one dispute per pair of
  -- franchises for one person): its earliest contacted live lead with the
  -- same blind index. A lead nobody has contacted never counts, so
  -- uncontacted placeholder leads cannot flood the HQ queue. The order only
  -- fixes which reference is answered; it gives no priority.
  SELECT pg_catalog.array_agg(c.tenant_id ORDER BY c.tenant_id),
         pg_catalog.array_agg(c.id ORDER BY c.tenant_id)
    INTO v_tenants, v_ids
    FROM (SELECT DISTINCT ON (o.tenant_id) o.tenant_id, o.id
            FROM admissions.leads o
           WHERE o.tenant_id <> v_lead.tenant_id
             AND o.pii_shredded_at IS NULL
             AND o.status <> 'lost'
             AND o.first_contact_at IS NOT NULL
             AND o.hmac_key_version = v_lead.hmac_key_version
             AND (o.email_hmac = v_lead.email_hmac
                  OR (v_lead.phone_hmac IS NOT NULL AND o.phone_hmac = v_lead.phone_hmac))
           ORDER BY o.tenant_id, o.id
           LIMIT 20) c;

  IF v_ids IS NOT NULL THEN
    v_result := 'duplicate';
    -- Serialise on every lead involved before counting any cap (advisory
    -- key 13, keyed class 73868513, one lock per lead), taken in the order
    -- of the lock keys themselves, so two checks never wait for each other
    -- in a cycle, even when two leads share a hash (security review of
    -- PR #75).
    FOR v_hash IN
      SELECT DISTINCT pg_catalog.hashtext(x::text) AS h
        FROM pg_catalog.unnest(pg_catalog.array_append(v_ids, v_lead.id)) AS x
       ORDER BY h
    LOOP
      PERFORM pg_catalog.pg_advisory_xact_lock(73868513, v_hash);
    END LOOP;

    -- Caps against HQ queue amplification (owner decisions 2026-12-22,
    -- recommended solution): at most 3 disputes opened per check, at most
    -- 50 opened per franchise per day (charged to the tenant whose check
    -- opens or promotes it, `opened_by_tenant_id`), and at most one open dispute between a lead
    -- and any one other franchise, on each side, so one opposing franchise
    -- can never use up another's room. A match over a cap is kept as a
    -- `queued` dispute that HQ sees in its queue (no conflict is lost) and
    -- that a later check opens once there is room.
    SELECT pg_catalog.count(*) INTO v_tenant_new
      FROM admissions.lead_disputes d
     WHERE d.tenant_id = app.hq_tenant_id() AND d.opened_by_tenant_id = v_lead.tenant_id
       AND d.opened_at > pg_catalog.clock_timestamp() - interval '1 day';
    FOR i IN 1 .. pg_catalog.cardinality(v_ids) LOOP
      -- One dispute per pair of leads, whichever side checked first.
      SELECT d.id, d.status INTO v_found, v_status FROM admissions.lead_disputes d
       WHERE d.tenant_id = app.hq_tenant_id()
         AND LEAST(d.lead_id, d.other_lead_id) = LEAST(v_lead.id, v_ids[i])
         AND GREATEST(d.lead_id, d.other_lead_id) = GREATEST(v_lead.id, v_ids[i]);
      IF NOT FOUND OR v_status = 'queued' THEN
        v_allowed := v_created < 3 AND v_tenant_new < 50
          AND NOT EXISTS (
            SELECT 1 FROM admissions.lead_disputes d
             WHERE d.tenant_id = app.hq_tenant_id() AND d.status = 'open'
               AND ((d.lead_id = v_lead.id AND d.other_tenant_id = v_tenants[i])
                    OR (d.other_lead_id = v_lead.id AND d.lead_tenant_id = v_tenants[i])))
          AND NOT EXISTS (
            SELECT 1 FROM admissions.lead_disputes d
             WHERE d.tenant_id = app.hq_tenant_id() AND d.status = 'open'
               AND ((d.lead_id = v_ids[i] AND d.other_tenant_id = v_lead.tenant_id)
                    OR (d.other_lead_id = v_ids[i] AND d.lead_tenant_id = v_lead.tenant_id)));
        IF v_found IS NULL THEN
          INSERT INTO admissions.lead_disputes (tenant_id, lead_tenant_id, lead_id,
                                                other_tenant_id, other_lead_id, status, opened_at,
                                                opened_by_tenant_id)
          VALUES (app.hq_tenant_id(), v_lead.tenant_id, v_lead.id, v_tenants[i], v_ids[i],
                  CASE WHEN v_allowed THEN 'open' ELSE 'queued' END,
                  CASE WHEN v_allowed THEN pg_catalog.now() END,
                  CASE WHEN v_allowed THEN v_lead.tenant_id END)
          ON CONFLICT (tenant_id, LEAST(lead_id, other_lead_id), GREATEST(lead_id, other_lead_id))
          DO NOTHING
          RETURNING id INTO v_found;
          v_status := CASE WHEN v_allowed THEN 'open' ELSE 'queued' END;
        ELSIF v_allowed THEN
          UPDATE admissions.lead_disputes d
             SET status = 'open', opened_at = pg_catalog.now(),
                 -- The promoting check's tenant is charged, whoever queued it.
                 opened_by_tenant_id = v_lead.tenant_id, row_version = d.row_version + 1,
                 updated_at = pg_catalog.now()
           WHERE d.tenant_id = app.hq_tenant_id() AND d.id = v_found;
          v_status := 'open';
        END IF;
        IF v_found IS NOT NULL AND v_allowed THEN
          -- Both leads carry the same reference; neither lead changes.
          INSERT INTO admissions.lead_dispute_links (tenant_id, lead_id, dispute_id)
          VALUES (v_lead.tenant_id, v_lead.id, v_found), (v_tenants[i], v_ids[i], v_found)
          ON CONFLICT (tenant_id, lead_id, dispute_id) DO NOTHING;
          INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action,
                                    outcome, reason_code, actor_type, actor_id, target_type,
                                    target_id, target_tenant_id, correlation_id)
          VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin',
                  'admissions.lead_dispute.opened', 'success', 'duplicate_lead', 'person', v_me,
                  'admissions.lead_dispute', v_found, v_lead.tenant_id, p_correlation_id);
          v_created := v_created + 1;
          v_tenant_new := v_tenant_new + 1;
        ELSE
          v_capped := true;
          -- A queued dispute is HQ's; the franchise gets no reference to it.
          v_found := NULL;
        END IF;
      ELSIF v_status = 'open' OR v_status = 'decided' THEN
        NULL;
      END IF;
      IF v_dispute IS NULL AND v_found IS NOT NULL AND v_status IS DISTINCT FROM 'queued' THEN
        v_dispute := v_found;
      END IF;
      v_status := NULL;
    END LOOP;
  END IF;
  -- Over a cap with no open or decided pair dispute: answer with the lead's
  -- latest existing reference, if it has one.
  IF v_result = 'duplicate' AND v_dispute IS NULL THEN
    SELECT x.dispute_id INTO v_dispute FROM admissions.lead_dispute_links x
     WHERE x.tenant_id = v_lead.tenant_id AND x.lead_id = v_lead.id
     ORDER BY x.id DESC
     LIMIT 1;
  END IF;

  INSERT INTO admissions.duplicate_checks (tenant_id, lead_id, checked_by, result, dispute_id)
  VALUES (v_lead.tenant_id, v_lead.id, v_me, v_result, v_dispute);
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, correlation_id)
  VALUES (v_lead.tenant_id, pg_catalog.now(), 1, 'data_access', 'admissions.lead.duplicate_checked',
          'success', v_result, 'person', v_me, 'admissions.lead', v_lead.id, v_lead.tenant_id,
          p_correlation_id);

  result := v_result;
  dispute_id := v_dispute;
  -- The tenant's completed checks in the last day, this one included, for
  -- the API's early-warning alert (security review of task 23).
  checks_today := v_checks + 1;
  disputes_capped := v_capped;
  RETURN NEXT;
END
$fn$;
COMMENT ON FUNCTION admissions.check_duplicate_lead(uuid, uuid) IS
  'Checks the caller''s own contacted lead against other tenants: only {result, dispute_id} and the tenant''s own check count, rate-limited, audited (OPS-02, PG-12).';

-- ---------------------------------------------------------------------------
-- The HQ decision
-- ---------------------------------------------------------------------------

CREATE FUNCTION admissions.decide_lead_dispute(p_dispute_id uuid, p_decision text,
                                               p_correlation_id uuid)
RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_dispute record;
  v_closed_tenant uuid;
  v_closed_lead uuid;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'admissions.lead_needs_person: a dispute is decided by a signed-in person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- HQ's queue: only a caller with the HQ tenant in scope (D3 rule 4).
  IF NOT (app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[])) THEN
    RAISE EXCEPTION 'admissions.dispute_not_found: no such dispute in the caller scope'
      USING ERRCODE = 'no_data_found';
  END IF;
  IF p_decision IS NULL
     OR p_decision NOT IN ('lead_tenant_keeps', 'other_tenant_keeps', 'both_keep') THEN
    RAISE EXCEPTION 'admissions.dispute_decision_invalid: lead_tenant_keeps, other_tenant_keeps or both_keep'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT d.id, d.status, d.lead_tenant_id, d.lead_id, d.other_tenant_id, d.other_lead_id
    INTO v_dispute
    FROM admissions.lead_disputes d
   WHERE d.tenant_id = app.hq_tenant_id() AND d.id = p_dispute_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.dispute_not_found: no such dispute in the caller scope'
      USING ERRCODE = 'no_data_found';
  END IF;
  -- Lock order (no wait cycle with a check or a contacted step): the two
  -- lead rows first, in sorted id order and only against updates that keep
  -- the key (a check's foreign-key read still passes), then the dispute.
  PERFORM 1 FROM admissions.leads l
    WHERE (l.tenant_id, l.id) IN ((v_dispute.lead_tenant_id, v_dispute.lead_id),
                                  (v_dispute.other_tenant_id, v_dispute.other_lead_id))
    ORDER BY l.id
    FOR NO KEY UPDATE;
  SELECT d.id, d.status, d.lead_tenant_id, d.lead_id, d.other_tenant_id, d.other_lead_id
    INTO v_dispute
    FROM admissions.lead_disputes d
   WHERE d.tenant_id = app.hq_tenant_id() AND d.id = p_dispute_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admissions.dispute_not_found: no such dispute in the caller scope'
      USING ERRCODE = 'no_data_found';
  END IF;
  IF v_dispute.status NOT IN ('open', 'queued') THEN
    RAISE EXCEPTION 'admissions.dispute_not_open: the dispute is already decided'
      USING ERRCODE = 'check_violation';
  END IF;

  UPDATE admissions.lead_disputes d
     SET status = 'decided', decision = p_decision, decided_by = v_me,
         opened_at = coalesce(d.opened_at, pg_catalog.now()),
         opened_by_tenant_id = coalesce(d.opened_by_tenant_id, app.hq_tenant_id()),
         decided_at = pg_catalog.now(), row_version = d.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE d.tenant_id = app.hq_tenant_id() AND d.id = p_dispute_id;
  -- The side that does not keep the person has its lead closed as lost,
  -- if it is still open (a converted lead stays: its application decides).
  IF p_decision = 'other_tenant_keeps' THEN
    v_closed_tenant := v_dispute.lead_tenant_id;
    v_closed_lead := v_dispute.lead_id;
  ELSIF p_decision = 'lead_tenant_keeps' THEN
    v_closed_tenant := v_dispute.other_tenant_id;
    v_closed_lead := v_dispute.other_lead_id;
  END IF;
  IF v_closed_lead IS NOT NULL THEN
    UPDATE admissions.leads l SET status = 'lost'
     WHERE l.tenant_id = v_closed_tenant AND l.id = v_closed_lead
       AND l.status IN ('new', 'contacted', 'qualified');
    IF FOUND THEN
      -- The closed lead's own franchise stream records it too (security
      -- review of PR #75), with the dispute as the reason, IDs only.
      INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action,
                                outcome, reason_code, actor_type, actor_id, target_type,
                                target_id, target_tenant_id, correlation_id)
      VALUES (v_closed_tenant, pg_catalog.now(), 1, 'admin', 'admissions.lead.closed_by_dispute',
              'success', p_decision, 'person', v_me, 'admissions.lead', v_closed_lead,
              v_closed_tenant, p_correlation_id);
    END IF;
  END IF;

  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, correlation_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'admin', 'admissions.lead_dispute.decided',
          'success', p_decision, 'person', v_me, 'admissions.lead_dispute', p_dispute_id,
          v_dispute.lead_tenant_id, p_correlation_id);
END
$fn$;
COMMENT ON FUNCTION admissions.decide_lead_dispute(uuid, text, uuid) IS
  'HQ decides a lead dispute: which side keeps the person (the other open lead is closed as lost) or both keep it; audited (OPS-02).';

REVOKE ALL ON FUNCTION admissions.check_duplicate_lead(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admissions.decide_lead_dispute(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admissions.check_duplicate_lead(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION admissions.decide_lead_dispute(uuid, text, uuid) TO app_api;
-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA admissions TO fn_admissions_dedupe;
ALTER FUNCTION admissions.check_duplicate_lead(uuid, uuid) OWNER TO fn_admissions_dedupe;
ALTER FUNCTION admissions.decide_lead_dispute(uuid, text, uuid) OWNER TO fn_admissions_dedupe;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_dedupe;

-- ---------------------------------------------------------------------------
-- Retention of admissions.idempotency_keys (OBX-6)
-- ---------------------------------------------------------------------------

-- Deletes at most p_limit expired keys, oldest first, and returns how many.
-- A cross-tenant system job: it takes no tenant from its caller and touches
-- only rows past their retention, which hold IDs and hashes only, so it
-- writes no audit event (like the core purge, decision log 2026-12-19).
CREATE FUNCTION admissions.purge_expired_idempotency_keys(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  purged integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'idempotency.purge_limit: the batch size is 1 to 10000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM admissions.idempotency_keys k
   WHERE (k.tenant_id, k.principal_id, k.key) IN (
           SELECT e.tenant_id, e.principal_id, e.key
             FROM admissions.idempotency_keys e
            WHERE e.expires_at < pg_catalog.now()
            ORDER BY e.expires_at
            LIMIT p_limit);
  GET DIAGNOSTICS purged = ROW_COUNT;
  RETURN purged;
END
$fn$;
COMMENT ON FUNCTION admissions.purge_expired_idempotency_keys(integer) IS
  'Retention purge of admissions.idempotency_keys (OBX-6): deletes up to p_limit expired rows.';

REVOKE ALL ON FUNCTION admissions.purge_expired_idempotency_keys(integer) FROM PUBLIC;
GRANT USAGE ON SCHEMA admissions TO app_worker;
GRANT EXECUTE ON FUNCTION admissions.purge_expired_idempotency_keys(integer) TO app_worker;
GRANT CREATE ON SCHEMA admissions TO fn_admissions_retention;
ALTER FUNCTION admissions.purge_expired_idempotency_keys(integer) OWNER TO fn_admissions_retention;
REVOKE CREATE ON SCHEMA admissions FROM fn_admissions_retention;
