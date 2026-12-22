-- Applicant person links (Milestone 1 task 24; SRS CMS-ADM-02, OPS-01;
-- database design D3 "Source reads across schemas inside definer
-- functions", D14; data model 2.19.3; decision log 2026-12-23).
--
-- Staff of the tenant handling an application need the applicant's
-- personal data (core.person_pii), which RLS shows through
-- core.person_tenant_links. core.apply_person_link() refuses applicant
-- links until admissions exists and reads its source event; it is owned by
-- the NOLOGIN fn_core_person_links, so no migration can replace it
-- (20261222110300 explains why). And admissions has no outbox of its own
-- yet (only core.outbox exists). So, as for other definer extensions, a NEW
-- definer with its own name, owned by the same fn_core_person_links,
-- writes applicant links, and its source is the append-only application
-- timeline instead of an outbox event:
--
-- core.link_applicant(p_application_id) reads the application (submitted
-- or later, under its owner's policy) and the timeline row that gave it its
-- current handling tenant (the submission, or HQ's latest reassignment),
-- whose id is the link's source event (UNIQUE, so one link per event).
-- It closes the applicant links of this application to any other tenant
-- (all of them once the application is withdrawn) and opens one to the
-- handling tenant when none is open; nothing comes
-- from the caller but the application id, so any call only brings the
-- links in line with the record. Idempotent; audited like every link
-- (core.person_link.opened and .closed). The API calls it in a core-only
-- transaction (D9) after the submission and after a reassignment, and
-- again on a replay, so a link missed by a failure is repaired.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: the applicant link write path and its repair, definers owned by the NOLOGIN fn_core_person_links and executable only by app_api and app_worker (D3, D14); its source reads of admissions.applications and admissions.status_history get exact grants and owner policies

CREATE FUNCTION core.link_applicant(p_application_id uuid) RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_app record;
  v_event uuid;
  v_closed record;
BEGIN
  -- One call per application at a time (advisory key 27, keyed class
  -- 73868527): two calls never interleave their read and their writes, and
  -- the read below runs after the lock, so it sees the latest committed
  -- handling tenant and status (commit security review of task 24).
  PERFORM pg_catalog.pg_advisory_xact_lock(73868527, pg_catalog.hashtext(p_application_id::text));
  SELECT a.person_id, a.handling_tenant_id, a.status INTO v_app
    FROM admissions.applications a
   WHERE a.id = p_application_id AND a.status <> 'draft' AND a.handling_tenant_id IS NOT NULL;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- A withdrawn application gives no franchise access to the person any
  -- more (data minimisation, security review of task 24): its links close.
  -- TODO(M1-27): rejected and declined applications, with their retention.
  IF v_app.status = 'withdrawn' THEN
    FOR v_closed IN
      UPDATE core.person_tenant_links l
         SET valid_to = pg_catalog.now()
       WHERE l.person_id = v_app.person_id AND l.reason = 'applicant'
         AND l.source_ref_id = p_application_id
         AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now())
      RETURNING l.tenant_id
    LOOP
      PERFORM core.write_identity_audit(v_closed.tenant_id, 'authorization',
                                        'core.person_link.closed', 'admissions.application',
                                        p_application_id, v_app.person_id, 'applicant');
    END LOOP;
    RETURN;
  END IF;
  SELECT h.id INTO v_event
    FROM admissions.status_history h
   WHERE h.tenant_id = app.hq_tenant_id() AND h.entity_id = p_application_id
     AND ((h.entity_type = 'admissions.application' AND h.from_status = 'draft'
           AND h.to_status = 'submitted')
          OR h.entity_type = 'admissions.application_handler')
   ORDER BY h.created_at DESC, h.id DESC
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  FOR v_closed IN
    UPDATE core.person_tenant_links l
       SET valid_to = pg_catalog.now()
     WHERE l.person_id = v_app.person_id AND l.reason = 'applicant'
       AND l.source_ref_id = p_application_id
       AND l.tenant_id <> v_app.handling_tenant_id
       AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now())
    RETURNING l.tenant_id
  LOOP
    PERFORM core.write_identity_audit(v_closed.tenant_id, 'authorization', 'core.person_link.closed',
                                      'admissions.application', p_application_id, v_app.person_id,
                                      'applicant');
  END LOOP;
  PERFORM 1 FROM core.person_tenant_links l
   WHERE l.tenant_id = v_app.handling_tenant_id AND l.person_id = v_app.person_id
     AND l.reason = 'applicant' AND l.source_ref_id = p_application_id
     AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now());
  IF NOT FOUND THEN
    INSERT INTO core.person_tenant_links (tenant_id, person_id, reason, source_ref_id,
                                          source_event_id, valid_from, valid_to)
    VALUES (v_app.handling_tenant_id, v_app.person_id, 'applicant', p_application_id, v_event,
            pg_catalog.now(), NULL)
    ON CONFLICT (source_event_id) DO NOTHING;
    IF FOUND THEN
      PERFORM core.write_identity_audit(v_app.handling_tenant_id, 'authorization',
                                        'core.person_link.opened', 'admissions.application',
                                        p_application_id, v_app.person_id, 'applicant');
    END IF;
  END IF;
END
$fn$;
COMMENT ON FUNCTION core.link_applicant(uuid) IS
  'Brings an application''s applicant links in line with its handling tenant (task 24): source read from the application timeline.';

-- The periodic repair (commit security review of task 24): closes every
-- open applicant link whose application is withdrawn or no longer handled
-- by the link's tenant, at most p_limit per call, each under the same
-- per-application lock as core.link_applicant() and audited like it.
-- Returns how many links it closed. The worker runs it.
CREATE FUNCTION core.reconcile_applicant_links(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_link record;
  v_closed integer := 0;
BEGIN
  -- One advisory lock per link is held to commit: a small cap keeps the
  -- shared lock table safe (security review round 3).
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'core.reconcile_limit: the batch size is 1 to 1000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR v_link IN
    SELECT l.tenant_id, l.person_id, l.valid_from, l.source_ref_id
      FROM core.person_tenant_links l
      JOIN admissions.applications a ON a.id = l.source_ref_id
     WHERE l.reason = 'applicant'
       AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now())
       AND (a.status = 'withdrawn' OR a.handling_tenant_id IS DISTINCT FROM l.tenant_id)
     ORDER BY l.source_ref_id
     LIMIT p_limit
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(73868527,
                                             pg_catalog.hashtext(v_link.source_ref_id::text));
    UPDATE core.person_tenant_links l
       SET valid_to = pg_catalog.now()
      FROM admissions.applications a
     WHERE l.tenant_id = v_link.tenant_id AND l.person_id = v_link.person_id
       AND l.reason = 'applicant' AND l.valid_from = v_link.valid_from
       AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now())
       AND a.id = l.source_ref_id
       AND (a.status = 'withdrawn' OR a.handling_tenant_id IS DISTINCT FROM l.tenant_id);
    IF FOUND THEN
      v_closed := v_closed + 1;
      PERFORM core.write_identity_audit(v_link.tenant_id, 'authorization',
                                        'core.person_link.closed', 'admissions.application',
                                        v_link.source_ref_id, v_link.person_id, 'applicant');
    END IF;
  END LOOP;
  RETURN v_closed;
END
$fn$;
COMMENT ON FUNCTION core.reconcile_applicant_links(integer) IS
  'Closes applicant links whose application is withdrawn or handled elsewhere (task 24 repair job).';

-- The source reads (02 D3): submitted applications and their timeline only.
GRANT USAGE ON SCHEMA admissions TO fn_core_person_links;
GRANT SELECT ON admissions.applications, admissions.status_history TO fn_core_person_links;
CREATE POLICY person_links_select ON admissions.applications FOR SELECT TO fn_core_person_links
  USING (status <> 'draft');
CREATE POLICY person_links_select ON admissions.status_history FOR SELECT TO fn_core_person_links
  USING (entity_type IN ('admissions.application', 'admissions.application_handler'));

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.link_applicant(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.link_applicant(uuid) TO app_api;
REVOKE ALL ON FUNCTION core.reconcile_applicant_links(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.reconcile_applicant_links(integer) TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_person_links;
ALTER FUNCTION core.link_applicant(uuid) OWNER TO fn_core_person_links;
ALTER FUNCTION core.reconcile_applicant_links(integer) OWNER TO fn_core_person_links;
REVOKE CREATE ON SCHEMA core FROM fn_core_person_links;
