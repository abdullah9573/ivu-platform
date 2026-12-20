-- Keycloak provisioning of administrator-created staff and the Keycloak
-- step of a sign-out (Milestone 1 task 3; decision log 2026-12-19, task 12
-- review Q3, R2-S3; data model 4.2; threat model IDN-3, IDN-4, OBX-6, TOP-5).
--
-- 1. Staff provisioning. core.create_staff_person() creates a person with a
--    membership of origin `new_person` and no account. The worker's
--    provisioning job runs once per `core.membership.created` outbox event
--    (which the membership trigger writes in the same transaction, so the
--    membership row, not the queue payload, is the authority). It reads the
--    person's encrypted name and email through core.staff_provisioning_target()
--    only while the membership is a live `new_person` membership, creates the
--    Keycloak user with the person id as the `ivu_person_id` attribute, and
--    records that exact (issuer, subject) as the person's account through
--    core.record_provisioned_account(). Nothing here, or in the job, ever
--    looks a user or a person up by email (decision log 2026-12-19, Q3): an
--    email Keycloak already holds makes the job refuse, recorded by
--    core.record_staff_provisioning_refused().
-- 2. Resend of the setup link. core.request_staff_setup_link() (app_api,
--    `core.membership.manage` checked here) writes the audit event and the
--    outbox event `core.staff.setup_link_requested` for a live `new_person`
--    membership; the worker runs the same provisioning job from it, which
--    sends a link only while the Keycloak user has no password.
-- 3. Sign-out (task 3 security review B1). The token cut-off counts from the
--    LAST SIGN-IN: core.is_session_revoked_at() refuses a token whose
--    last sign-in (`auth_time`) is before the account's cut-off, so a token
--    refreshed later from an old session is refused too, while a fresh
--    sign-in after the cut-off works. The older core.is_session_revoked()
--    compared the issue time; it stays for compatibility (its grants cannot
--    be revoked by this migration's role) but the API no longer calls it.
--    core.revoke_account_tokens() moves the cut-off and its trigger writes
--    `core.account.tokens_revoked`; the worker's sign-out job ends exactly
--    the Keycloak sessions that started at or before the account's current
--    cut-off (core.account_session_target()), however late it runs, so a
--    replayed event never ends a newer session.
--
-- Every function is SECURITY DEFINER, owned by the NOLOGIN fn_core_identity
-- (D3 rules), with SET search_path and schema-qualified names, executable
-- only by the roles FUNCTION_GRANTS lists; messages start with a fixed code and
-- never echo a value. Audit events carry codes and IDs only (AUD-5).
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: definer functions owned by the NOLOGIN fn_core_identity (D3), executable only by app_worker, or app_api and app_api_hq for the sign-in check and the setup-link request, as FUNCTION_GRANTS lists, and the owner's read of the encrypted name and email columns and insert into core.accounts
-- migration-safety: allow AUDIT_SCHEMA -- reason: insert policies on audit.events for fn_core_identity limited to the HQ stream and the two provisioning actions, and to the setup-link request action (codes and IDs only, D12)

-- ---------------------------------------------------------------------------
-- Rights of fn_core_identity
-- ---------------------------------------------------------------------------

-- The job decrypts the name and email outside the database (key store, D14);
-- the owner reads only these ciphertext columns, never the blind indexes.
GRANT SELECT (person_id, dek_id, given_name_enc, family_name_enc, email_enc) ON core.person_pii
  TO fn_core_identity;
CREATE POLICY person_pii_fn_identity_select ON core.person_pii FOR SELECT TO fn_core_identity
  USING (true);
-- The provisioned account of an administrator-created person.
GRANT INSERT ON core.accounts TO fn_core_identity;
CREATE POLICY accounts_fn_identity_insert ON core.accounts FOR INSERT TO fn_core_identity
  WITH CHECK (true);
CREATE POLICY events_insert_provisioning ON audit.events FOR INSERT TO fn_core_identity
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND category = 'account_change'
              AND action IN ('core.account.provisioned', 'core.account.provisioning_refused'));
-- The setup-link request belongs to the membership's tenant, like the
-- other membership events.
CREATE POLICY events_insert_setup_link ON audit.events FOR INSERT TO fn_core_identity
  WITH CHECK (category = 'admin' AND action = 'core.staff.setup_link_requested');
CREATE POLICY outbox_insert_setup_link ON core.outbox FOR INSERT TO fn_core_identity
  WITH CHECK (aggregate_type = 'core.membership'
              AND event_type = 'core.staff.setup_link_requested');

-- ---------------------------------------------------------------------------
-- Staff provisioning
-- ---------------------------------------------------------------------------

-- What the provisioning job needs about one membership: the person, whether
-- the membership may be provisioned now (origin `new_person`, active, inside
-- its validity), the subject of the person's account at this
-- issuer if one exists, and the encrypted name and email only while the
-- membership is eligible and the person has no account at all. No row for an
-- unknown membership.
CREATE FUNCTION core.staff_provisioning_target(p_tenant_id uuid, p_membership_id uuid,
                                               p_idp_issuer text)
  RETURNS TABLE (person_id_out uuid, eligible_out boolean, account_subject_out text,
                 has_other_account_out boolean, dek_id_out uuid, given_name_enc_out bytea,
                 family_name_enc_out bytea, email_enc_out bytea)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_person uuid;
  v_eligible boolean;
  v_subject text;
  v_other boolean;
BEGIN
  SELECT m.person_id,
         (m.origin = 'new_person' AND m.status = 'active'
          AND m.valid_from <= pg_catalog.now()
          AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now()))
    INTO v_person, v_eligible
    FROM core.memberships m
   WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT a.idp_subject INTO v_subject FROM core.accounts a
   WHERE a.person_id = v_person AND a.idp_issuer = p_idp_issuer
   ORDER BY a.id
   LIMIT 1;
  v_other := EXISTS (SELECT 1 FROM core.accounts a
                      WHERE a.person_id = v_person
                        AND (v_subject IS NULL OR a.idp_issuer <> p_idp_issuer
                             OR a.idp_subject <> v_subject));
  person_id_out := v_person;
  eligible_out := v_eligible;
  account_subject_out := v_subject;
  has_other_account_out := v_other;
  IF v_eligible AND v_subject IS NULL AND NOT v_other THEN
    SELECT i.dek_id, i.given_name_enc, i.family_name_enc, i.email_enc
      INTO dek_id_out, given_name_enc_out, family_name_enc_out, email_enc_out
      FROM core.person_pii i
     WHERE i.person_id = v_person;
  END IF;
  RETURN NEXT;
END
$fn$;
COMMENT ON FUNCTION core.staff_provisioning_target(uuid, uuid, text) IS
  'Person, eligibility, existing account and encrypted name and email for the staff provisioning job (task 3).';

-- Records the Keycloak user the job created (or found by the person-id
-- attribute) as the person's account. Only for a live `new_person`
-- membership; idempotent for the same identity; refused when the person
-- already has any other account, so an administrator-created person is never
-- attached to a second identity (Q3). Returns the account id.
CREATE FUNCTION core.record_provisioned_account(p_tenant_id uuid, p_membership_id uuid,
                                                p_idp_issuer text, p_idp_subject text)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_person uuid;
  v_account uuid;
BEGIN
  SELECT m.person_id INTO v_person
    FROM core.memberships m
   WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id
     AND m.origin = 'new_person' AND m.status = 'active'
     AND m.valid_from <= pg_catalog.now()
     AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now());
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.provisioning_not_eligible: no live administrator-created membership with this id'
      USING ERRCODE = '42501';
  END IF;
  SELECT a.id INTO v_account FROM core.accounts a
   WHERE a.person_id = v_person AND a.idp_issuer = p_idp_issuer AND a.idp_subject = p_idp_subject;
  IF FOUND THEN
    RETURN v_account;
  END IF;
  IF EXISTS (SELECT 1 FROM core.accounts a WHERE a.person_id = v_person) THEN
    RAISE EXCEPTION 'core.account_exists: the person already has an account'
      USING ERRCODE = '42501';
  END IF;
  -- The unique (issuer, subject) key refuses an identity that belongs to
  -- another person (23505).
  INSERT INTO core.accounts (person_id, idp_issuer, idp_subject)
  VALUES (v_person, p_idp_issuer, p_idp_subject)
  RETURNING id INTO v_account;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'account_change', 'core.account.provisioned',
          'success', 'new_person', 'system', NULL, 'core.membership', p_membership_id,
          p_tenant_id, v_person);
  RETURN v_account;
END
$fn$;
COMMENT ON FUNCTION core.record_provisioned_account(uuid, uuid, text, text) IS
  'Records the Keycloak identity created for an administrator-created person (task 3, Q3).';

-- The evidence of a refused provisioning (for example an email Keycloak
-- already holds): one `failure` audit event with a reason code, on the HQ
-- stream. Only for a membership the job could have provisioned.
CREATE FUNCTION core.record_staff_provisioning_refused(p_tenant_id uuid, p_membership_id uuid,
                                                       p_reason_code text)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_person uuid;
BEGIN
  IF p_reason_code IS NULL OR p_reason_code !~ '^[a-z][a-z0-9_]{0,63}$' THEN
    RAISE EXCEPTION 'core.reason_invalid: a reason code is required' USING ERRCODE = '22023';
  END IF;
  SELECT m.person_id INTO v_person
    FROM core.memberships m
   WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id AND m.origin = 'new_person';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.provisioning_not_eligible: no administrator-created membership with this id'
      USING ERRCODE = '42501';
  END IF;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (app.hq_tenant_id(), pg_catalog.now(), 1, 'account_change',
          'core.account.provisioning_refused', 'failure', p_reason_code, 'system', NULL,
          'core.membership', p_membership_id, p_tenant_id, v_person);
END
$fn$;
COMMENT ON FUNCTION core.record_staff_provisioning_refused(uuid, uuid, text) IS
  'Audit event of a refused staff provisioning (task 3).';

-- ---------------------------------------------------------------------------
-- Sign-out
-- ---------------------------------------------------------------------------

-- The identity of an account and its current token cut-off, for the
-- sign-out job: it ends the Keycloak sessions that started at or before
-- this cut-off, however late it runs. No row for an unknown account.
CREATE FUNCTION core.account_session_target(p_account_id uuid)
  RETURNS TABLE (person_id_out uuid, idp_issuer_out text, idp_subject_out text,
                 tokens_revoked_before_out timestamptz)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT a.person_id, a.idp_issuer, a.idp_subject, a.tokens_revoked_before
      FROM core.accounts a
     WHERE a.id = p_account_id;
END
$fn$;
COMMENT ON FUNCTION core.account_session_target(uuid) IS
  'Identity and token cut-off of an account, for the sign-out job (task 3, IDN-4).';

-- The sign-in guard's revocation check (task 3 security review B1): true
-- when the Keycloak session is on the denylist, or the token's last
-- sign-in was before the account's cut-off. The last sign-in is the token's
-- `auth_time`, which a refreshed token keeps, so refreshing an old session
-- after a sign-out does not get past the cut-off; a token without
-- `auth_time` is judged by its issue time. A Keycloak logout of all of a
-- subject's sessions sets the cut-off to one second after the logout
-- token's issue time (core.record_idp_logout, review N2), so every session
-- started up to then is refused and a sign-in after it works. Fails closed:
-- an unknown account or a missing issue time counts as revoked.
CREATE FUNCTION core.is_session_revoked_at(
  p_idp_issuer text,
  p_idp_subject text,
  p_session_id text,
  p_issued_at timestamptz,
  p_authenticated_at timestamptz
) RETURNS boolean
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN EXISTS (SELECT 1 FROM core.session_revocations s
                  WHERE s.idp_issuer = p_idp_issuer AND s.session_id = p_session_id)
      OR NOT EXISTS (SELECT 1 FROM core.accounts a
                      WHERE a.idp_issuer = p_idp_issuer AND a.idp_subject = p_idp_subject
                        AND p_issued_at IS NOT NULL
                        AND (a.tokens_revoked_before IS NULL
                             OR coalesce(p_authenticated_at, p_issued_at)
                                  >= a.tokens_revoked_before));
END
$fn$;
COMMENT ON FUNCTION core.is_session_revoked_at(text, text, text, timestamptz, timestamptz) IS
  'Session denylist and per-account cut-off by last sign-in, auth_time (task 3 review B1, IDN-4).';

-- Asks the worker to send the account setup link again (task 3 review D4):
-- the caller needs `core.membership.manage` on the membership's tenant (on
-- the HQ tenant too for an owner membership), and the membership must be a
-- live `new_person` one. Writes the audit event and the outbox event the
-- provisioning job runs from; the job sends a link only while the Keycloak
-- user has no password. Returns the membership's person.
CREATE FUNCTION core.request_staff_setup_link(p_tenant_id uuid, p_membership_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_person uuid;
  v_kind text;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  IF NOT core.has_permission(v_me, p_tenant_id, 'core.membership.manage') THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not manage staff here'
      USING ERRCODE = '42501';
  END IF;
  SELECT m.person_id, m.kind INTO v_person, v_kind
    FROM core.memberships m
   WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.membership_not_found: no membership with this id' USING ERRCODE = '22023';
  END IF;
  IF v_kind = 'owner'
     AND NOT core.has_permission(v_me, app.hq_tenant_id(), 'core.membership.manage') THEN
    RAISE EXCEPTION 'core.permission_denied: an owner membership needs the HQ permission'
      USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM core.memberships m
                  WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id
                    AND m.origin = 'new_person' AND m.status = 'active'
                    AND m.valid_from <= pg_catalog.now()
                    AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())) THEN
    RAISE EXCEPTION 'core.setup_link_not_eligible: only a live administrator-created membership gets a setup link'
      USING ERRCODE = '22023';
  END IF;
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (p_tenant_id, pg_catalog.now(), 1, 'admin', 'core.staff.setup_link_requested',
          'success', NULL, 'person', v_me, 'core.membership', p_membership_id, p_tenant_id,
          v_person);
  INSERT INTO core.outbox (tenant_id, actor_type, actor_id, event_type, schema_version,
                           aggregate_type, aggregate_id, payload)
  VALUES (p_tenant_id, 'person', v_me, 'core.staff.setup_link_requested', 1, 'core.membership',
          p_membership_id,
          pg_catalog.jsonb_build_object('membership_id', p_membership_id, 'person_id', v_person));
  RETURN v_person;
END
$fn$;
COMMENT ON FUNCTION core.request_staff_setup_link(uuid, uuid) IS
  'Asks the worker to send the account setup link again (task 3 review D4, core.membership.manage).';

-- ---------------------------------------------------------------------------
-- Execute rights (FUNCTION_GRANTS) and ownership. Privileges first: the ACL
-- moves with the ownership.
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  core.staff_provisioning_target(uuid, uuid, text),
  core.record_provisioned_account(uuid, uuid, text, text),
  core.record_staff_provisioning_refused(uuid, uuid, text),
  core.account_session_target(uuid),
  core.is_session_revoked_at(text, text, text, timestamptz, timestamptz),
  core.request_staff_setup_link(uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  core.staff_provisioning_target(uuid, uuid, text),
  core.record_provisioned_account(uuid, uuid, text, text),
  core.record_staff_provisioning_refused(uuid, uuid, text),
  core.account_session_target(uuid)
  TO app_worker;
GRANT EXECUTE ON FUNCTION
  core.is_session_revoked_at(text, text, text, timestamptz, timestamptz),
  core.request_staff_setup_link(uuid, uuid)
  TO app_api, app_api_hq;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.staff_provisioning_target(uuid, uuid, text) OWNER TO fn_core_identity;
ALTER FUNCTION core.record_provisioned_account(uuid, uuid, text, text) OWNER TO fn_core_identity;
ALTER FUNCTION core.record_staff_provisioning_refused(uuid, uuid, text) OWNER TO fn_core_identity;
ALTER FUNCTION core.account_session_target(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.is_session_revoked_at(text, text, text, timestamptz, timestamptz)
  OWNER TO fn_core_identity;
ALTER FUNCTION core.request_staff_setup_link(uuid, uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
