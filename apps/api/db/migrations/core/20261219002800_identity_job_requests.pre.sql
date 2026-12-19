-- The identity jobs in the worker (Milestone 0 task 14; decision log
-- 2026-12-19, task 12 review rows R2-S3 and R2-N3, task 10 row R6-S2;
-- threat model IDN-1, IDN-4, OBX-6, TOP-5; data model 4.2).
--
-- 1. Offboarding requests. The queue payload is never the authority:
--    core.request_offboarding() runs on the API in the real caller's
--    transaction, checks that caller's permission there (the same checks as
--    core.offboard_person()), and writes a request row with the caller as
--    the actor, its audit event and its outbox event. The worker's job
--    carries only the outbox event (the request id); it reads the actor from
--    the row, sets that person as its context, marks the request consumed
--    (core.consume_offboarding_request(), which also binds the actor to the
--    context) and runs core.offboard_person() in the same transaction, which
--    checks the actor's grants again at run time. core.offboard_person()
--    cannot be replaced by a migration (its owner fn_core_identity is
--    NOINHERIT and app_migrator holds it with SET only, decision log
--    2026-12-18), so a BEFORE UPDATE trigger on core.memberships and
--    core.accounts refuses, in any app_worker session, an ended membership or
--    a changed account status that no request consumed in the same
--    transaction for that person and actor explains. app_worker can no
--    longer offboard anyone by naming an administrator in its context.
-- 2. MFA enrolment once per grant approval (R2-S3): the job runs once per
--    `core.role_grant.approved` event id, and only when
--    core.grant_needs_enrolment() says the grant raised the person's needed
--    sign-in level over every current grant approved before it.
-- 3. The session denylist purge (task 12 left it for the worker):
--    core.purge_expired_session_revocations() deletes rows whose session
--    could no longer be alive.
--
-- Every function is SECURITY DEFINER, owned by the NOLOGIN fn_core_identity
-- (D3 rules), with SET search_path and schema-qualified names; error
-- messages start with a fixed code and never echo a value.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definer functions and a definer trigger function owned by the NOLOGIN fn_core_identity (D3), executable only by app_api, app_api_hq or app_worker as FUNCTION_GRANTS lists, and the owner's grants on its new table and the session denylist
-- migration-safety: allow AUDIT_SCHEMA -- reason: one insert policy on audit.events for fn_core_identity limited to the HQ stream and the action core.offboarding.requested (codes and IDs only, D12)

-- ---------------------------------------------------------------------------
-- Offboarding requests (kind G: HQ-operational, IDs and codes only)
-- ---------------------------------------------------------------------------

CREATE TABLE core.offboarding_requests (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  -- The person to offboard and the administrator who asked; the permission
  -- of the actor was checked when the row was written and is checked again
  -- when the worker runs the request.
  person_id uuid NOT NULL REFERENCES core.persons (id),
  actor_person_id uuid NOT NULL REFERENCES core.persons (id),
  reason_code text NOT NULL
    CONSTRAINT offboarding_requests_reason_format CHECK (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT offboarding_requests_status_known CHECK (status IN ('pending', 'consumed')),
  -- The transaction that consumed the request: the guard trigger accepts an
  -- offboarding write of app_worker only inside it.
  consumed_xid xid8,
  consumed_at timestamptz,
  -- When the request's outbox event was last written: a pending request
  -- whose job used up its retries is published again when the same
  -- administrator asks again after the retry window (task 14 review R2-S2).
  published_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT offboarding_requests_consumed CHECK (
    (status = 'consumed') = (consumed_xid IS NOT NULL AND consumed_at IS NOT NULL))
);
COMMENT ON TABLE core.offboarding_requests IS
  'Offboarding asked by an administrator (OPS-05, R2-S3): the authority of the worker job. Written only by fn_core_identity functions.';
COMMENT ON COLUMN core.offboarding_requests.id IS 'class=internal';
COMMENT ON COLUMN core.offboarding_requests.person_id IS 'class=internal';
COMMENT ON COLUMN core.offboarding_requests.actor_person_id IS 'class=internal';
COMMENT ON COLUMN core.offboarding_requests.reason_code IS 'class=internal';
COMMENT ON COLUMN core.offboarding_requests.status IS 'class=internal';
COMMENT ON COLUMN core.offboarding_requests.consumed_xid IS 'class=internal';
COMMENT ON COLUMN core.offboarding_requests.consumed_at IS 'class=internal';
COMMENT ON COLUMN core.offboarding_requests.published_at IS 'class=internal';
COMMENT ON COLUMN core.offboarding_requests.created_at IS 'class=internal';
CREATE INDEX offboarding_requests_person_idx ON core.offboarding_requests (person_id, status);
CREATE INDEX offboarding_requests_actor_idx ON core.offboarding_requests (actor_person_id);

GRANT SELECT, INSERT ON core.offboarding_requests TO fn_core_identity;
GRANT UPDATE (status, consumed_xid, consumed_at, published_at) ON core.offboarding_requests
  TO fn_core_identity;
-- The denylist purge deletes expired rows (kind G, no RLS: the grant is the wall).
GRANT DELETE ON core.session_revocations TO fn_core_identity;

-- The request's audit event and outbox event, as the owner, limited by
-- policy to this action and event type on the HQ tenant (a person's
-- offboarding spans tenants; account events already go there).
CREATE POLICY events_insert_offboarding ON audit.events FOR INSERT TO fn_core_identity
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND category = 'account_change'
              AND action IN ('core.offboarding.requested', 'core.offboarding.finished'));
CREATE POLICY outbox_insert_offboarding ON core.outbox FOR INSERT TO fn_core_identity
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND aggregate_type = 'core.offboarding_request'
              AND event_type = 'core.offboarding.requested');

-- Asks for a person's offboarding (OPS-05). Run on the API in the caller's
-- own transaction: the caller (app.person_id()) needs `core.person.offboard`
-- on the tenant of every live membership of the person, the HQ permission
-- for an owner, may remove every role the person holds, and the person must
-- have no student, applicant or guardian link (FMS-08, REG-06): the checks
-- of core.offboard_person(), so a request that would fail is refused now.
-- A second request by the same administrator for a person with one of
-- theirs pending returns the pending one; a request another administrator
-- left pending (for example one the database later refused) never blocks a
-- new one. When the pending request's event is older than the job's whole
-- retry window (about 8.5 minutes; 10 minutes here, task 14 review R2-S2),
-- its job has used up its retries before the database step, so the event is
-- written again and the worker runs a new job for the same request. Should
-- an old job still run meanwhile, the double run is harmless: the request is
-- consumed once and the Keycloak step is idempotent (R3-DN4).
CREATE FUNCTION core.request_offboarding(p_person_id uuid, p_reason_code text) RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_id uuid;
  v_reason text;
BEGIN
  IF p_reason_code IS NULL OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$' THEN
    RAISE EXCEPTION 'core.reason_invalid: a reason code is required' USING ERRCODE = '22023';
  END IF;
  IF v_me IS NULL OR p_person_id IS NULL OR NOT EXISTS (
       SELECT 1 FROM core.memberships m
        WHERE m.person_id = p_person_id AND m.status <> 'ended'
          AND core.has_permission(v_me, m.tenant_id, 'core.person.offboard')) THEN
    RAISE EXCEPTION 'core.person_out_of_scope: the caller may not offboard this person'
      USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM core.memberships m
              WHERE m.person_id = p_person_id AND m.status <> 'ended'
                AND NOT core.has_permission(v_me, m.tenant_id, 'core.person.offboard')) THEN
    RAISE EXCEPTION 'core.offboard_other_tenants: the person also works for another tenant'
      USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM core.memberships m
              WHERE m.person_id = p_person_id AND m.status <> 'ended' AND m.kind = 'owner')
     AND NOT core.has_permission(v_me, app.hq_tenant_id(), 'core.person.offboard') THEN
    RAISE EXCEPTION 'core.permission_denied: offboarding an owner needs the HQ permission'
      USING ERRCODE = '42501';
  END IF;
  IF core.holds_unremovable_role(v_me, p_person_id) THEN
    RAISE EXCEPTION 'core.target_protected: the person holds a role the caller may not remove'
      USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM core.person_tenant_links l
              WHERE l.person_id = p_person_id AND l.reason <> 'staff'
                AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now())) THEN
    RAISE EXCEPTION 'core.offboard_learner: a student or applicant keeps their account'
      USING ERRCODE = '42501';
  END IF;
  SELECT r.id, r.reason_code INTO v_id, v_reason FROM core.offboarding_requests r
   WHERE r.person_id = p_person_id AND r.actor_person_id = v_me AND r.status = 'pending'
   ORDER BY r.id
   LIMIT 1
     FOR UPDATE;
  IF FOUND THEN
    UPDATE core.offboarding_requests r
       SET published_at = pg_catalog.now()
     WHERE r.id = v_id AND r.published_at < pg_catalog.now() - interval '10 minutes';
    IF FOUND THEN
      INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                               aggregate_type, aggregate_id, payload)
      -- The event repeats the request as stored, never this call's reason (R3-N1).
      VALUES (app.hq_tenant_id(), 'person', v_me, 'core.offboarding.requested', 1,
              'core.offboarding_request', v_id,
              pg_catalog.jsonb_build_object('request_id', v_id, 'person_id', p_person_id,
                                            'reason_code', v_reason));
    END IF;
    RETURN v_id;
  END IF;
  INSERT INTO core.offboarding_requests (person_id, actor_person_id, reason_code)
  VALUES (p_person_id, v_me, p_reason_code)
  RETURNING id INTO v_id;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'account_change',
          'core.offboarding.requested', 'success', p_reason_code, 'person', v_me,
          'core.person', p_person_id, app.hq_tenant_id(), p_person_id);
  INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                           aggregate_type, aggregate_id, payload)
  VALUES (app.hq_tenant_id(), 'person', v_me, 'core.offboarding.requested', 1,
          'core.offboarding_request', v_id,
          pg_catalog.jsonb_build_object('request_id', v_id, 'person_id', p_person_id,
                                        'reason_code', p_reason_code));
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION core.request_offboarding(uuid, text) IS
  'Writes an offboarding request for the calling administrator after the offboarding checks (OPS-05, R2-S3).';

-- What the worker needs before it opens the offboarding transaction: the
-- person, the actor to put in its context and the request state. IDs and
-- codes only; an unknown id returns no row.
CREATE FUNCTION core.offboarding_request(p_request_id uuid)
  RETURNS TABLE (person_id_out uuid, actor_person_id_out uuid, status_out text)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT r.person_id, r.actor_person_id, r.status
      FROM core.offboarding_requests r
     WHERE r.id = p_request_id;
END
$fn$;
COMMENT ON FUNCTION core.offboarding_request(uuid) IS
  'The person, actor and state of an offboarding request, for the worker (R2-S3).';

-- Marks a pending request consumed in the worker's transaction and returns
-- what core.offboard_person() needs. The context person must be the
-- request's actor: the worker cannot run a request as anyone else. The
-- guard trigger below accepts the offboarding writes of this transaction
-- only for this person and actor.
CREATE FUNCTION core.consume_offboarding_request(p_request_id uuid)
  RETURNS TABLE (person_id_out uuid, reason_code_out text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_request core.offboarding_requests%ROWTYPE;
BEGIN
  SELECT * INTO v_request FROM core.offboarding_requests r
   WHERE r.id = p_request_id
     FOR UPDATE;
  IF NOT FOUND OR v_request.status <> 'pending' THEN
    RAISE EXCEPTION 'core.request_not_pending: no pending offboarding request with this id'
      USING ERRCODE = '22023';
  END IF;
  IF app.person_id() IS DISTINCT FROM v_request.actor_person_id THEN
    RAISE EXCEPTION 'core.request_actor_mismatch: the request runs only as the person who asked'
      USING ERRCODE = '42501';
  END IF;
  UPDATE core.offboarding_requests r
     SET status = 'consumed', consumed_xid = pg_catalog.pg_current_xact_id(),
         consumed_at = pg_catalog.now()
   WHERE r.id = p_request_id;
  person_id_out := v_request.person_id;
  reason_code_out := v_request.reason_code;
  RETURN NEXT;
END
$fn$;
COMMENT ON FUNCTION core.consume_offboarding_request(uuid) IS
  'Consumes an offboarding request as its actor, in the transaction that offboards (R2-S3).';

-- The Keycloak identities of a consumed request's person, for a retry of
-- the job's Keycloak step after the database step has run, and for the
-- owner's finish command. Only accounts still locked count, and a person
-- rehired after the offboarding (a live membership that starts after it;
-- memberships are never back-dated) is
-- refused: the Keycloak step must never disable someone who works again
-- (task 14 review R2-S1).
CREATE FUNCTION core.offboarding_request_identities(p_request_id uuid)
  RETURNS TABLE (idp_issuer_out text, idp_subject_out text)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM core.offboarding_requests r
               JOIN core.memberships m ON m.person_id = r.person_id
              WHERE r.id = p_request_id AND r.status = 'consumed'
                AND m.status <> 'ended' AND m.valid_from > r.consumed_at) THEN
    RAISE EXCEPTION 'core.offboarding_rehired: the person works again since the offboarding'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT a.idp_issuer, a.idp_subject
      FROM core.offboarding_requests r
      JOIN core.accounts a ON a.person_id = r.person_id
     WHERE r.id = p_request_id AND r.status = 'consumed' AND a.status = 'locked'
     ORDER BY a.id;
END
$fn$;
COMMENT ON FUNCTION core.offboarding_request_identities(uuid) IS
  'Locked Keycloak identities of the person of a consumed offboarding request; refused after a rehire (R2-S1).';

-- The evidence of the owner's finish command (task 14 review R2-S3): one
-- audit event on the HQ stream, actor `system` (the worker login, no person
-- context), target the request, subject the person, success or failure.
CREATE FUNCTION core.record_offboarding_finished(p_request_id uuid, p_succeeded boolean)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_person uuid;
BEGIN
  SELECT r.person_id INTO v_person FROM core.offboarding_requests r
   WHERE r.id = p_request_id AND r.status = 'consumed';
  IF NOT FOUND OR p_succeeded IS NULL THEN
    RAISE EXCEPTION 'core.request_not_consumed: no consumed offboarding request with this id'
      USING ERRCODE = '22023';
  END IF;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'account_change', 'core.offboarding.finished',
          CASE WHEN p_succeeded THEN 'success' ELSE 'failure' END, 'owner_command', 'system',
          NULL, 'core.offboarding_request', p_request_id, app.hq_tenant_id(), v_person);
END
$fn$;
COMMENT ON FUNCTION core.record_offboarding_finished(uuid, boolean) IS
  'Audit event of the owner command that finishes an offboarding (R2-S3).';

-- Refuses, in an app_worker session, the offboarding writes (a membership
-- ended, an account status changed) that no request consumed in this same
-- transaction explains for this person and the context actor (R2-S3). Other
-- sessions (the API ending a membership through core.end_membership()) are
-- not affected. A definer trigger function, so it reads the requests as
-- their owner whichever function owner runs the write.
CREATE FUNCTION core.offboarding_write_guard() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF SESSION_USER <> 'app_worker' THEN
    RETURN NEW;
  END IF;
  -- Each branch reads only its own table's columns.
  IF TG_TABLE_NAME = 'memberships' THEN
    IF NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.status <> 'ended' THEN
      RETURN NEW;
    END IF;
  ELSIF TG_TABLE_NAME = 'accounts' THEN
    IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
      RETURN NEW;
    END IF;
  ELSE
    RAISE EXCEPTION 'core.offboarding_guard_misplaced: unexpected table'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM core.offboarding_requests r
        WHERE r.person_id = NEW.person_id
          AND r.actor_person_id = app.person_id()
          AND r.status = 'consumed'
          AND r.consumed_xid = pg_catalog.pg_current_xact_id()) THEN
    RAISE EXCEPTION 'core.offboarding_without_request: the worker offboards only through a consumed request'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.offboarding_write_guard() IS
  'Binds the worker''s offboarding writes to a request consumed in the same transaction (R2-S3).';

-- True when the grant, current now, raised its person's needed sign-in
-- level over every other current grant approved before it (same rule as
-- core.authentication_level_for()). The MFA enrolment job runs only then,
-- once per `core.role_grant.approved` event: a second MFA role for someone
-- already enrolled never deletes their factors again (R2-S3).
CREATE FUNCTION core.grant_needs_enrolment(p_tenant_id uuid, p_grant_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_person uuid;
  v_approved_at timestamptz;
  v_level integer;
  v_before integer;
BEGIN
  SELECT m.person_id, g.approved_at,
         CASE WHEN r.scope_level = 'hq' AND r.is_privileged THEN 2
              WHEN r.requires_mfa THEN 1
              ELSE 0 END
    INTO v_person, v_approved_at, v_level
    FROM core.role_grants g
    JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
    JOIN core.roles r ON r.id = g.role_id
   WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id
     AND g.status = 'approved' AND g.revoked_at IS NULL
     AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
     AND m.status = 'active'
     AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now());
  IF NOT FOUND OR v_level = 0 THEN
    RETURN false;
  END IF;
  SELECT coalesce(max(CASE WHEN r.scope_level = 'hq' AND r.is_privileged THEN 2
                           WHEN r.requires_mfa THEN 1
                           ELSE 0 END), 0)
    INTO v_before
    FROM core.role_grants g
    JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
    JOIN core.roles r ON r.id = g.role_id
   WHERE m.person_id = v_person
     AND NOT (g.tenant_id = p_tenant_id AND g.id = p_grant_id)
     AND g.status = 'approved' AND g.revoked_at IS NULL
     AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
     AND m.status = 'active'
     AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
     AND (g.approved_at < v_approved_at OR (g.approved_at = v_approved_at AND g.id < p_grant_id));
  RETURN v_level > v_before;
END
$fn$;
COMMENT ON FUNCTION core.grant_needs_enrolment(uuid, uuid) IS
  'True when a current grant raised its person''s needed sign-in level (MFA enrolment job, R2-S3).';

-- Deletes at most p_limit denylist rows whose session could no longer be
-- alive (expires_at past) and returns how many. A cross-tenant system job
-- on technical rows (an issuer and an opaque session id): no audit event,
-- like the idempotency purge (decision log 2026-12-19).
CREATE FUNCTION core.purge_expired_session_revocations(p_limit integer) RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  purged integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'core.purge_limit: the batch size is 1 to 10000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM core.session_revocations s
   WHERE (s.idp_issuer, s.session_id) IN (
           SELECT e.idp_issuer, e.session_id
             FROM core.session_revocations e
            WHERE e.expires_at < pg_catalog.now()
            ORDER BY e.expires_at
            LIMIT p_limit);
  GET DIAGNOSTICS purged = ROW_COUNT;
  RETURN purged;
END
$fn$;
COMMENT ON FUNCTION core.purge_expired_session_revocations(integer) IS
  'Retention purge of the session denylist (IDN-4): deletes up to p_limit expired rows.';

-- The guard triggers are created while app_migrator still owns the function
-- (CREATE TRIGGER needs EXECUTE on it); the ownership moves after.
CREATE TRIGGER offboarding_write_guard BEFORE UPDATE ON core.memberships
  FOR EACH ROW EXECUTE FUNCTION core.offboarding_write_guard();
CREATE TRIGGER offboarding_write_guard BEFORE UPDATE ON core.accounts
  FOR EACH ROW EXECUTE FUNCTION core.offboarding_write_guard();

-- ---------------------------------------------------------------------------
-- Execute rights (FUNCTION_GRANTS) and ownership. Privileges first: the ACL
-- moves with the ownership.
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  core.request_offboarding(uuid, text),
  core.offboarding_request(uuid),
  core.consume_offboarding_request(uuid),
  core.offboarding_request_identities(uuid),
  core.offboarding_write_guard(),
  core.grant_needs_enrolment(uuid, uuid),
  core.purge_expired_session_revocations(integer),
  core.record_offboarding_finished(uuid, boolean)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.request_offboarding(uuid, text) TO app_api, app_api_hq;
GRANT EXECUTE ON FUNCTION
  core.offboarding_request(uuid),
  core.consume_offboarding_request(uuid),
  core.offboarding_request_identities(uuid),
  core.grant_needs_enrolment(uuid, uuid),
  core.purge_expired_session_revocations(integer),
  core.record_offboarding_finished(uuid, boolean)
  TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.request_offboarding(uuid, text) OWNER TO fn_core_identity;
ALTER FUNCTION core.offboarding_request(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.consume_offboarding_request(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.offboarding_request_identities(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.offboarding_write_guard() OWNER TO fn_core_identity;
ALTER FUNCTION core.grant_needs_enrolment(uuid, uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.purge_expired_session_revocations(integer) OWNER TO fn_core_identity;
ALTER FUNCTION core.record_offboarding_finished(uuid, boolean) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;

