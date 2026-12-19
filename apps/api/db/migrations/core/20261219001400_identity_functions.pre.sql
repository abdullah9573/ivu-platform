-- The only write paths of persons, memberships, person links and role
-- grants, and the account lookups of the sign-in guard (database design D3
-- "Protected write paths" and "SECURITY DEFINER rules", D14, D16; data
-- model 2.19.3, 2.19.8, 4.2, 4.4; threat model IDN-4, IDN-12, PG-5, PG-6,
-- TOP-3, TOP-5, TOP-6; Milestone 0 task 12).
--
-- Every function follows the five D3 definer rules: a NOLOGIN fn_core_*
-- owner; SET search_path = pg_catalog, pg_temp and schema-qualified names;
-- EXECUTE revoked from PUBLIC and granted only to the roles in
-- FUNCTION_GRANTS (platform/db/checks/rls-manifest.ts); the caller's scope
-- and identity come from app.tenant_ids(), app.person_id() and
-- app.scope_all(), never from a parameter; and one audit event per write,
-- in the same transaction, without personal data (codes and IDs only).
--
-- Error messages start with a fixed code (`core.<code>: ...`) and never
-- echo a value: a value may be a token or personal data.
--
-- TODO(M0-10): write the matching core.outbox events (membership, grant and
-- account changes) in these functions once the outbox exists; the OpenFGA
-- sync (task 13) and the identity jobs read them.
--
-- migration-safety: allow AUDIT_SCHEMA, GRANT, SECURITY_DEFINER, OWNER_TO -- reason: the identity write functions, owned by NOLOGIN fn_core_* roles (D3), each writing its audit event; the owners get the audit writer column grants and insert policies limited to their own actions

-- ---------------------------------------------------------------------------
-- Context and audit rights of the owner roles
-- ---------------------------------------------------------------------------

-- Scope is read inside the functions (D3 rule 4).
GRANT USAGE ON SCHEMA app TO fn_core_memberships, fn_core_person_links, fn_core_grants,
  fn_core_identity;
GRANT EXECUTE ON FUNCTION app.tenant_ids(), app.person_id(), app.scope_all(), app.hq_tenant_id(),
  app.uuidv7()
  TO fn_core_memberships, fn_core_person_links, fn_core_grants, fn_core_identity;

-- Each owner writes its own audit events with the audit writer column
-- grants (never id, writer_xid or recorded_at), limited by policy to its
-- own actions.
GRANT USAGE ON SCHEMA audit TO fn_core_memberships, fn_core_person_links, fn_core_grants,
  fn_core_identity;
GRANT INSERT (tenant_id, occurred_at, schema_version, category, action, outcome, reason_code,
              severity, actor_type, actor_id, actor_session_id, auth_method, mfa_level,
              role_grant_id, on_behalf_of_actor_id, agent_config_version_id, agent_run_id,
              target_type, target_id, target_tenant_id, acting_scope_tenant_id, request_id,
              correlation_id, route, context_key_id, src_ip_enc, user_agent_enc,
              subject_person_id, details_dek_id, details)
  ON audit.events TO fn_core_memberships, fn_core_person_links, fn_core_grants, fn_core_identity;
CREATE POLICY events_insert_memberships ON audit.events FOR INSERT TO fn_core_memberships
  WITH CHECK (category IN ('admin', 'account_change')
              AND action IN ('core.person.registered', 'core.invitation.created',
                             'core.invitation.refused', 'core.invitation.revoked',
                             'core.membership.created', 'core.membership.ended'));
CREATE POLICY events_insert_person_links ON audit.events FOR INSERT TO fn_core_person_links
  WITH CHECK (category = 'authorization'
              AND action IN ('core.person_link.opened', 'core.person_link.closed'));
CREATE POLICY events_insert_grants ON audit.events FOR INSERT TO fn_core_grants
  WITH CHECK (category = 'authorization'
              AND action IN ('core.role_grant.requested', 'core.role_grant.approved',
                             'core.role_grant.rejected', 'core.role_grant.revoked'));
-- Account and session events belong to the person, not to a tenant: they
-- go to the HQ stream.
CREATE POLICY events_insert_identity ON audit.events FOR INSERT TO fn_core_identity
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND category IN ('authentication', 'account_change')
              AND action IN ('core.session.revoked', 'core.account.tokens_revoked',
                             'core.account.locked'));

-- The role-grant authority check reads a tenant's type (kind Gr).
GRANT SELECT (id, type) ON core.tenants TO fn_core_grants;
CREATE POLICY tenants_fn_grants_select ON core.tenants FOR SELECT TO fn_core_grants
  USING (true);

-- ---------------------------------------------------------------------------
-- Shared helpers (invoker rights: they run as the calling owner role)
-- ---------------------------------------------------------------------------

-- One audit event of an identity write, as the acting person (or `system`
-- when the transaction has no person, for example a job). Codes and IDs
-- only (threat model AUD-5).
CREATE FUNCTION core.write_identity_audit(
  p_tenant_id uuid,
  p_category text,
  p_action text,
  p_target_type text,
  p_target_id uuid,
  p_subject_person_id uuid,
  p_reason_code text,
  p_outcome text DEFAULT 'success'
) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_person uuid := app.person_id();
BEGIN
  INSERT INTO audit.events (tenant_id, occurred_at, schema_version, category, action, outcome,
                            reason_code, actor_type, actor_id, target_type, target_id,
                            target_tenant_id, subject_person_id)
  VALUES (p_tenant_id, pg_catalog.now(), 1, p_category, p_action, p_outcome, p_reason_code,
          CASE WHEN v_person IS NULL THEN 'system' ELSE 'person' END, v_person,
          p_target_type, p_target_id, p_tenant_id, p_subject_person_id);
END
$fn$;
COMMENT ON FUNCTION core.write_identity_audit(uuid, text, text, text, uuid, uuid, text, text) IS
  'Writes the audit event of an identity write in the same transaction (D3 rule 5).';

-- The sign-in strength a person needs now (decision log 2026-12-17): a
-- phishing-resistant factor for any HQ privileged role, a second factor for
-- any role with requires_mfa, a password otherwise. Only approved,
-- unrevoked, unexpired grants of active, unexpired memberships count; a
-- grant that starts later already counts, so enrolment happens first.
CREATE FUNCTION core.authentication_level_for(p_person_id uuid) RETURNS text
  LANGUAGE sql
  STABLE
  RETURN (
    SELECT CASE
             WHEN bool_or(r.scope_level = 'hq' AND r.is_privileged) THEN 'phishing_resistant'
             WHEN bool_or(r.requires_mfa) THEN 'mfa'
             ELSE 'password'
           END
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      JOIN core.roles r ON r.id = g.role_id
     WHERE m.person_id = p_person_id
       AND m.status = 'active'
       AND m.valid_from <= pg_catalog.now()
       AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
       AND g.status = 'approved'
       AND g.revoked_at IS NULL
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now()));
COMMENT ON FUNCTION core.authentication_level_for(uuid) IS
  'Sign-in strength a person needs from their current grants (IDN-1, decision log 2026-12-17).';

-- Who may grant (02 D16, data model 4.4): the person holds a current,
-- approved grant without object scope of a role that role_grantability
-- lists for the target role, on the target tenant or, for a role that
-- inherits down, on one of its ancestors. A break-glass grant never
-- reaches below its own tenant (02 D3, TEN-05; review B1).
CREATE FUNCTION core.can_grant_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  RETURN EXISTS (
    SELECT 1
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      JOIN core.roles gr ON gr.id = g.role_id
      JOIN core.role_grantability x
        ON x.grantor_role_id = g.role_id AND x.grantable_role_id = p_role_id
     WHERE m.person_id = p_person_id
       AND m.status = 'active'
       AND m.valid_from <= pg_catalog.now()
       AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
       AND g.status = 'approved'
       AND g.revoked_at IS NULL
       AND g.valid_from <= pg_catalog.now()
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
       AND g.scope_object_id IS NULL
       AND gr.status = 'active'
       AND (g.tenant_id = p_tenant_id
            OR (gr.inherits_down AND g.kind <> 'break_glass' AND EXISTS (
                  SELECT 1 FROM core.tenant_closure c
                   WHERE c.ancestor_id = g.tenant_id AND c.descendant_id = p_tenant_id))));
COMMENT ON FUNCTION core.can_grant_role(uuid, uuid, uuid) IS
  'Grantability (D16, 4.4): a current grant of a grantor role on the tenant or an ancestor.';

-- The permission checks inside the identity write functions (review S1):
-- the person holds a current, approved grant without object scope whose
-- role has the permission, on the tenant or, for an inheriting role that is
-- not break-glass, on one of its ancestors. Same shape as can_grant_role.
CREATE FUNCTION core.has_permission(p_person_id uuid, p_tenant_id uuid, p_permission_code text)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  RETURN EXISTS (
    SELECT 1
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      JOIN core.roles r ON r.id = g.role_id
      JOIN core.role_permissions rp
        ON rp.role_id = g.role_id AND rp.permission_code = p_permission_code
     WHERE m.person_id = p_person_id
       AND m.status = 'active'
       AND m.valid_from <= pg_catalog.now()
       AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
       AND g.status = 'approved'
       AND g.revoked_at IS NULL
       AND g.valid_from <= pg_catalog.now()
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
       AND g.scope_object_id IS NULL
       AND r.status = 'active'
       AND (g.tenant_id = p_tenant_id
            OR (r.inherits_down AND g.kind <> 'break_glass' AND EXISTS (
                  SELECT 1 FROM core.tenant_closure c
                   WHERE c.ancestor_id = g.tenant_id AND c.descendant_id = p_tenant_id))));
COMMENT ON FUNCTION core.has_permission(uuid, uuid, text) IS
  'In-database permission check (review S1): a current grant holding the permission on the tenant or an ancestor.';

-- Who may remove (review round 3, R3-3): like core.can_grant_role(), but
-- from core.role_removability. A break-glass grant never reaches below its
-- own tenant.
CREATE FUNCTION core.can_remove_role(p_person_id uuid, p_tenant_id uuid, p_role_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  RETURN EXISTS (
    SELECT 1
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      JOIN core.roles gr ON gr.id = g.role_id
      JOIN core.role_removability x
        ON x.remover_role_id = g.role_id AND x.removable_role_id = p_role_id
     WHERE m.person_id = p_person_id
       AND m.status = 'active'
       AND m.valid_from <= pg_catalog.now()
       AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())
       AND g.status = 'approved'
       AND g.revoked_at IS NULL
       AND g.valid_from <= pg_catalog.now()
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
       AND g.scope_object_id IS NULL
       AND gr.status = 'active'
       AND (g.tenant_id = p_tenant_id
            OR (gr.inherits_down AND g.kind <> 'break_glass' AND EXISTS (
                  SELECT 1 FROM core.tenant_closure c
                   WHERE c.ancestor_id = g.tenant_id AND c.descendant_id = p_tenant_id))));
COMMENT ON FUNCTION core.can_remove_role(uuid, uuid, uuid) IS
  'Removability (R3-3): a current grant of a remover role on the tenant or an ancestor.';

-- Target protection across all of a person's grants (reviews R2-S2, R3-3):
-- true when the target holds any current grant on a role the actor may not
-- remove there. Nobody may offboard or sign out such a person, so a staff
-- administrator can never remove the auditor or privacy officer who watches
-- them. core.end_membership() checks only the grants of the membership it
-- ends (R3-1).
CREATE FUNCTION core.holds_unremovable_role(p_actor_id uuid, p_target_id uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  RETURN EXISTS (
    SELECT 1
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
     WHERE m.person_id = p_target_id
       AND m.status <> 'ended'
       AND g.status = 'approved'
       AND g.revoked_at IS NULL
       AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
       AND NOT core.can_remove_role(p_actor_id, g.tenant_id, g.role_id));
COMMENT ON FUNCTION core.holds_unremovable_role(uuid, uuid) IS
  'Target protection (R2-S2, R3-3): the target holds a current grant the actor may not remove.';

-- ---------------------------------------------------------------------------
-- Person links (owner fn_core_person_links)
-- ---------------------------------------------------------------------------

-- The only writer of core.person_tenant_links (D3, D14). Staff links follow
-- their membership: opened while it is active, closed when it ends, with
-- the membership's own validity (the date parameters are ignored for
-- staff). A staff link needs a membership created by one of the two
-- consent paths: `new_person`, or `invitation` accepted by this person
-- (V-N1). Student, applicant and guardian links need their source outbox
-- event (sis.outbox, admissions.outbox); those modules do not exist yet, so
-- they are refused (fail closed) until each module adds its source read.
-- Idempotent: a repeat call changes nothing.
CREATE FUNCTION core.apply_person_link(
  p_tenant_id uuid,
  p_person_id uuid,
  p_reason text,
  p_source_ref_id uuid,
  p_source_event_id uuid,
  p_valid_from timestamptz,
  p_valid_to timestamptz
) RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_person uuid;
  v_origin text;
  v_invitation uuid;
  v_status text;
  v_from timestamptz;
  v_to timestamptz;
  v_accepted uuid;
BEGIN
  IF p_reason IN ('student', 'applicant', 'guardian') THEN
    RAISE EXCEPTION 'core.link_source_unavailable: no source module for this link reason yet'
      USING ERRCODE = '42501';
  ELSIF p_reason IS DISTINCT FROM 'staff' THEN
    RAISE EXCEPTION 'core.link_reason_invalid: unknown link reason' USING ERRCODE = '22023';
  END IF;

  SELECT m.person_id, m.origin, m.invitation_id, m.status, m.valid_from, m.valid_to
    INTO v_person, v_origin, v_invitation, v_status, v_from, v_to
    FROM core.memberships m
   WHERE m.tenant_id = p_tenant_id AND m.id = p_source_ref_id;
  IF NOT FOUND OR v_person IS DISTINCT FROM p_person_id THEN
    RAISE EXCEPTION 'core.link_source_invalid: no valid source for this link' USING ERRCODE = '42501';
  END IF;
  IF v_origin = 'invitation' THEN
    SELECT i.accepted_person_id INTO v_accepted
      FROM core.invitations i
     WHERE i.tenant_id = p_tenant_id AND i.id = v_invitation;
    IF v_accepted IS DISTINCT FROM p_person_id THEN
      RAISE EXCEPTION 'core.link_source_invalid: no valid source for this link' USING ERRCODE = '42501';
    END IF;
  ELSIF v_origin IS DISTINCT FROM 'new_person' THEN
    RAISE EXCEPTION 'core.link_source_invalid: no valid source for this link' USING ERRCODE = '42501';
  END IF;

  IF v_status = 'ended' THEN
    UPDATE core.person_tenant_links l
       SET valid_to = v_to
     WHERE l.tenant_id = p_tenant_id AND l.person_id = p_person_id AND l.reason = 'staff'
       AND l.source_ref_id = p_source_ref_id
       AND (l.valid_to IS NULL OR l.valid_to > v_to);
    IF FOUND THEN
      PERFORM core.write_identity_audit(p_tenant_id, 'authorization', 'core.person_link.closed',
                                        'core.membership', p_source_ref_id, p_person_id, 'staff');
    END IF;
  ELSE
    PERFORM 1 FROM core.person_tenant_links l
     WHERE l.tenant_id = p_tenant_id AND l.person_id = p_person_id AND l.reason = 'staff'
       AND l.source_ref_id = p_source_ref_id;
    IF NOT FOUND THEN
      INSERT INTO core.person_tenant_links (tenant_id, person_id, reason, source_ref_id,
                                            valid_from, valid_to)
      VALUES (p_tenant_id, p_person_id, 'staff', p_source_ref_id, v_from, v_to);
      PERFORM core.write_identity_audit(p_tenant_id, 'authorization', 'core.person_link.opened',
                                        'core.membership', p_source_ref_id, p_person_id, 'staff');
    END IF;
  END IF;
END
$fn$;
COMMENT ON FUNCTION core.apply_person_link(uuid, uuid, text, uuid, uuid, timestamptz, timestamptz) IS
  'The only writer of core.person_tenant_links (D3, D14): checks the source before writing.';

-- ---------------------------------------------------------------------------
-- Persons, invitations and memberships (owner fn_core_memberships)
-- ---------------------------------------------------------------------------

-- A self-registered person (applicant client) and their account. The email
-- comes ONLY from the identity provider's access-token claims with
-- `email_verified` true, never from a request body (IDN-3; review S3, D5):
-- the API passes it, and the function marks it verified. Only from a
-- session with no person and no scope, so a signed-in person can never
-- create a second person.
CREATE FUNCTION core.register_person(
  p_idp_issuer text,
  p_idp_subject text,
  p_identity_hmac bytea,
  p_identity_hmac_key_version integer,
  p_dek_id uuid,
  p_given_name_enc bytea,
  p_family_name_enc bytea,
  p_email_enc bytea,
  p_email_hmac bytea,
  p_hmac_key_version integer
) RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_person uuid := app.uuidv7();
BEGIN
  IF app.person_id() IS NOT NULL OR pg_catalog.cardinality(app.tenant_ids()) > 0
     OR app.scope_all() THEN
    RAISE EXCEPTION 'core.register_fresh_session: register only from a session without a person or scope'
      USING ERRCODE = '42501';
  END IF;
  IF p_email_enc IS NULL OR p_email_hmac IS NULL THEN
    RAISE EXCEPTION 'core.register_email_required: a verified email is required' USING ERRCODE = '22023';
  END IF;
  INSERT INTO core.persons (id, identity_hmac, identity_hmac_key_version)
  VALUES (v_person, p_identity_hmac, p_identity_hmac_key_version);
  INSERT INTO core.person_pii (person_id, dek_id, given_name_enc, family_name_enc, email_enc,
                               email_hmac, email_verified_at, hmac_key_version)
  VALUES (v_person, p_dek_id, p_given_name_enc, p_family_name_enc, p_email_enc, p_email_hmac,
          pg_catalog.now(), p_hmac_key_version);
  INSERT INTO core.accounts (person_id, idp_issuer, idp_subject)
  VALUES (v_person, p_idp_issuer, p_idp_subject);
  PERFORM core.write_identity_audit(app.hq_tenant_id(), 'account_change', 'core.person.registered',
                                    'core.person', v_person, v_person, NULL);
  RETURN v_person;
END
$fn$;
COMMENT ON FUNCTION core.register_person(text, text, bytea, integer, uuid, bytea, bytea, bytea, bytea, integer) IS
  'Creates a self-registered person with a verified email and their account (IDN-3).';

-- An invitation to join p_tenant_id (2.19.3). The caller needs
-- `core.membership.manage` on the tenant (review S1); inviting someone as
-- `owner` needs it on the HQ tenant. The target is a parameter, the scope
-- and the inviter are not. The token is made by the API (the lower-case
-- tenant id, a dot, 32 random bytes) and sent once; only its SHA-256 is
-- stored (IDN-12).
CREATE FUNCTION core.invite_member(
  p_tenant_id uuid,
  p_kind text,
  p_title text,
  p_email_hmac bytea,
  p_email_hmac_key_version integer,
  p_token_sha256 bytea
) RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_id uuid := app.uuidv7();
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  IF NOT core.has_permission(v_me, p_tenant_id, 'core.membership.manage')
     OR (p_kind = 'owner'
         AND NOT core.has_permission(v_me, app.hq_tenant_id(), 'core.membership.manage')) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not invite members here'
      USING ERRCODE = '42501';
  END IF;
  INSERT INTO core.invitations (tenant_id, id, kind, title, email_hmac, email_hmac_key_version,
                                token_sha256, invited_by, expires_at)
  VALUES (p_tenant_id, v_id, p_kind, p_title, p_email_hmac, p_email_hmac_key_version,
          p_token_sha256, v_me, pg_catalog.now() + interval '7 days');
  PERFORM core.write_identity_audit(p_tenant_id, 'admin', 'core.invitation.created',
                                    'core.invitation', v_id, NULL, NULL);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION core.invite_member(uuid, text, text, bytea, integer, bytea) IS
  'Creates an invitation (core.membership.manage); stores only the token hash (IDN-12).';

-- Accepts an invitation in the invitee's OWN session (2.19.3, V-N1): the
-- token matches a pending, unexpired invitation of the tenant it names, its
-- inviter still holds the permission to invite (P2-2), and
-- its email blind index (same key version) equals the signed-in person's
-- VERIFIED email (an administrator-typed email never qualifies, review
-- S3). A token held by the wrong person is not an error the caller can
-- tell apart from an invalid one (review N1): the function writes a
-- `denied` audit event, keeps the invitation pending and returns NULL; the
-- API answers both cases the same way.
CREATE FUNCTION core.accept_invitation(p_token text) RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_tenant uuid;
  v_invitation uuid;
  v_kind text;
  v_title text;
  v_email_hmac bytea;
  v_key_version integer;
  v_inviter uuid;
  v_membership uuid := app.uuidv7();
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  -- `<tenant uuid>.<43 base64url characters>` (32 random bytes).
  IF p_token IS NULL OR p_token !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$' THEN
    RAISE EXCEPTION 'core.invitation_invalid: invalid or expired invitation' USING ERRCODE = '42501';
  END IF;
  v_tenant := pg_catalog.split_part(p_token, '.', 1)::uuid;
  SELECT i.id, i.kind, i.title, i.email_hmac, i.email_hmac_key_version, i.invited_by
    INTO v_invitation, v_kind, v_title, v_email_hmac, v_key_version, v_inviter
    FROM core.invitations i
   WHERE i.tenant_id = v_tenant
     AND i.token_sha256 = pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8'))
     AND i.status = 'pending'
     AND i.expires_at > pg_catalog.now()
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.invitation_invalid: invalid or expired invitation' USING ERRCODE = '42501';
  END IF;
  -- An invitation lives no longer than its inviter's permission (review
  -- round 2, P2-2): the inviter must still hold `core.membership.manage`
  -- on the tenant, and on the HQ tenant for an owner.
  IF NOT core.has_permission(v_inviter, v_tenant, 'core.membership.manage')
     OR (v_kind = 'owner'
         AND NOT core.has_permission(v_inviter, app.hq_tenant_id(), 'core.membership.manage')) THEN
    RAISE EXCEPTION 'core.invitation_invalid: invalid or expired invitation' USING ERRCODE = '42501';
  END IF;
  -- The invitation was sent to an email address; the signed-in person must
  -- own it, proven by the identity provider.
  PERFORM 1 FROM core.person_pii p
   WHERE p.person_id = v_me AND p.email_hmac = v_email_hmac
     AND p.hmac_key_version = v_key_version AND p.email_verified_at IS NOT NULL;
  IF NOT FOUND THEN
    PERFORM core.write_identity_audit(v_tenant, 'admin', 'core.invitation.refused',
                                      'core.invitation', v_invitation, v_me, 'other_person',
                                      'denied');
    RETURN NULL;
  END IF;
  UPDATE core.invitations i
     SET status = 'accepted', accepted_at = pg_catalog.now(), accepted_person_id = v_me,
         row_version = i.row_version + 1, updated_at = pg_catalog.now()
   WHERE i.tenant_id = v_tenant AND i.id = v_invitation;
  INSERT INTO core.memberships (tenant_id, id, person_id, kind, title, origin, invitation_id,
                                valid_from, status)
  VALUES (v_tenant, v_membership, v_me, v_kind, v_title, 'invitation', v_invitation,
          pg_catalog.now(), 'active');
  PERFORM core.apply_person_link(v_tenant, v_me, 'staff', v_membership, NULL, NULL, NULL);
  PERFORM core.write_identity_audit(v_tenant, 'admin', 'core.membership.created',
                                    'core.membership', v_membership, v_me, 'invitation');
  RETURN v_membership;
END
$fn$;
COMMENT ON FUNCTION core.accept_invitation(text) IS
  'Creates a staff membership from an invitation, only in the invitee''s own verified session (V-N1, IDN-12).';

-- A new staff person, their encrypted personal data and their membership in
-- one call (2.19.3): the person is created here, so no existing person can
-- ever be attached. The caller needs `core.membership.manage` on the tenant
-- (`owner` kind: on the HQ tenant; review S1). The email is typed in by an
-- administrator, so it stays unverified and cannot accept an invitation.
-- p_valid_to ends a fixed-term membership. The Keycloak user and account
-- come with staff provisioning (decision log 2026-12-19).
CREATE FUNCTION core.create_staff_person(
  p_tenant_id uuid,
  p_kind text,
  p_title text,
  p_identity_hmac bytea,
  p_identity_hmac_key_version integer,
  p_dek_id uuid,
  p_given_name_enc bytea,
  p_family_name_enc bytea,
  p_email_enc bytea,
  p_email_hmac bytea,
  p_phone_enc bytea,
  p_phone_hmac bytea,
  p_hmac_key_version integer,
  p_valid_to timestamptz
) RETURNS TABLE (new_person_id uuid, new_membership_id uuid)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_person uuid := app.uuidv7();
  v_membership uuid := app.uuidv7();
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  IF NOT core.has_permission(v_me, p_tenant_id, 'core.membership.manage')
     OR (p_kind = 'owner'
         AND NOT core.has_permission(v_me, app.hq_tenant_id(), 'core.membership.manage')) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not create staff here'
      USING ERRCODE = '42501';
  END IF;
  INSERT INTO core.persons (id, identity_hmac, identity_hmac_key_version)
  VALUES (v_person, p_identity_hmac, p_identity_hmac_key_version);
  INSERT INTO core.person_pii (person_id, dek_id, given_name_enc, family_name_enc, email_enc,
                               email_hmac, phone_enc, phone_hmac, hmac_key_version)
  VALUES (v_person, p_dek_id, p_given_name_enc, p_family_name_enc, p_email_enc, p_email_hmac,
          p_phone_enc, p_phone_hmac, p_hmac_key_version);
  INSERT INTO core.memberships (tenant_id, id, person_id, kind, title, origin, valid_from,
                                valid_to, status)
  VALUES (p_tenant_id, v_membership, v_person, p_kind, p_title, 'new_person', pg_catalog.now(),
          p_valid_to, 'active');
  PERFORM core.apply_person_link(p_tenant_id, v_person, 'staff', v_membership, NULL, NULL, NULL);
  PERFORM core.write_identity_audit(p_tenant_id, 'admin', 'core.membership.created',
                                    'core.membership', v_membership, v_person, 'new_person');
  new_person_id := v_person;
  new_membership_id := v_membership;
  RETURN NEXT;
END
$fn$;
COMMENT ON FUNCTION core.create_staff_person(uuid, text, text, bytea, integer, uuid, bytea, bytea, bytea, bytea, bytea, bytea, integer, timestamptz) IS
  'Creates a new staff person with their membership in one call (2.19.3, core.membership.manage).';

-- Ends a membership now (or keeps an earlier end) and closes its person
-- link in the same transaction, so the tenant loses the person's personal
-- data at once (TEN-04). It also revokes the pending invitations the person
-- sent in that tenant, one audit event each (reviews N5, R2-D3). The caller
-- needs `core.membership.manage` or `core.person.offboard` on the tenant
-- (review S1), on the HQ tenant for an owner membership (P2-1), and may not
-- end a membership that carries a grant of a role the caller may not
-- remove (target protection on this membership only, R2-S2, R3-1, R3-3). The status and
-- validity of a membership change only here (app roles may update only its
-- title).
CREATE FUNCTION core.end_membership(p_tenant_id uuid, p_membership_id uuid, p_reason_code text)
  RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_person uuid;
  v_kind text;
  v_revoked uuid;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_id IS NULL
     OR NOT (core.has_permission(v_me, p_tenant_id, 'core.membership.manage')
             OR core.has_permission(v_me, p_tenant_id, 'core.person.offboard')) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not end memberships here'
      USING ERRCODE = '42501';
  END IF;
  -- FOR UPDATE: the role-grant guard's FOR KEY SHARE waits, so no grant is
  -- approved on this membership while it ends (R3-8).
  SELECT m.person_id, m.kind INTO v_person, v_kind
    FROM core.memberships m
   WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id AND m.status <> 'ended'
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.membership_not_found: no live membership with this id' USING ERRCODE = '22023';
  END IF;
  -- An owner membership needs the HQ permission, as inviting one does
  -- (review round 2, P2-1).
  IF v_kind = 'owner'
     AND NOT (core.has_permission(v_me, app.hq_tenant_id(), 'core.membership.manage')
              OR core.has_permission(v_me, app.hq_tenant_id(), 'core.person.offboard')) THEN
    RAISE EXCEPTION 'core.permission_denied: an owner membership needs the HQ permission'
      USING ERRCODE = '42501';
  END IF;
  -- Only the grants of THIS membership matter (R3-1): a franchise may end
  -- its own membership of a person who holds roles elsewhere.
  IF EXISTS (SELECT 1 FROM core.role_grants g
              WHERE g.tenant_id = p_tenant_id AND g.membership_id = p_membership_id
                AND g.status = 'approved' AND g.revoked_at IS NULL
                AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
                AND NOT core.can_remove_role(v_me, g.tenant_id, g.role_id)) THEN
    RAISE EXCEPTION 'core.target_protected: the membership holds a role the caller may not remove'
      USING ERRCODE = '42501';
  END IF;
  UPDATE core.memberships m
     SET status = 'ended',
         valid_to = CASE WHEN m.valid_to IS NULL OR m.valid_to > pg_catalog.now()
                         THEN pg_catalog.now() ELSE m.valid_to END,
         ended_reason = p_reason_code,
         row_version = m.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id AND m.status <> 'ended';
  PERFORM core.apply_person_link(p_tenant_id, v_person, 'staff', p_membership_id, NULL, NULL, NULL);
  -- One audit event per invitation revoked with its inviter (R2-D3).
  FOR v_revoked IN
    UPDATE core.invitations i
       SET status = 'revoked', row_version = i.row_version + 1, updated_at = pg_catalog.now()
     WHERE i.tenant_id = p_tenant_id AND i.invited_by = v_person AND i.status = 'pending'
    RETURNING i.id
  LOOP
    PERFORM core.write_identity_audit(p_tenant_id, 'admin', 'core.invitation.revoked',
                                      'core.invitation', v_revoked, NULL, 'inviter_left');
  END LOOP;
  PERFORM core.write_identity_audit(p_tenant_id, 'admin', 'core.membership.ended',
                                    'core.membership', p_membership_id, v_person, p_reason_code);
END
$fn$;
COMMENT ON FUNCTION core.end_membership(uuid, uuid, text) IS
  'Ends a membership, closes its person link and revokes its pending invitations (TEN-04).';

-- Revokes a pending invitation (review N5, N12); needs
-- `core.membership.manage` on its tenant.
CREATE FUNCTION core.revoke_invitation(p_tenant_id uuid, p_invitation_id uuid) RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF v_me IS NULL OR p_tenant_id IS NULL
     OR NOT core.has_permission(v_me, p_tenant_id, 'core.membership.manage') THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not revoke invitations here'
      USING ERRCODE = '42501';
  END IF;
  UPDATE core.invitations i
     SET status = 'revoked', row_version = i.row_version + 1, updated_at = pg_catalog.now()
   WHERE i.tenant_id = p_tenant_id AND i.id = p_invitation_id AND i.status = 'pending';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.invitation_not_pending: no pending invitation with this id'
      USING ERRCODE = '22023';
  END IF;
  PERFORM core.write_identity_audit(p_tenant_id, 'admin', 'core.invitation.revoked',
                                    'core.invitation', p_invitation_id, NULL, NULL);
END
$fn$;
COMMENT ON FUNCTION core.revoke_invitation(uuid, uuid) IS
  'Revokes a pending invitation (core.membership.manage).';

-- ---------------------------------------------------------------------------
-- Role grants (owner fn_core_grants). The guard trigger repeats every rule.
-- ---------------------------------------------------------------------------

-- Requests a grant. The requester must be allowed to grant the role on this
-- tenant (grantability, 4.4); the role's level must match the tenant type
-- and its object scope must be given exactly when the role has one.
CREATE FUNCTION core.request_role_grant(
  p_tenant_id uuid,
  p_membership_id uuid,
  p_role_code text,
  p_scope_object_type text,
  p_scope_object_id uuid,
  p_kind text,
  p_purpose text,
  p_reason text,
  p_valid_from timestamptz,
  p_valid_to timestamptz
) RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_id uuid := app.uuidv7();
  v_role uuid;
  v_level text;
  v_object_type text;
  v_role_status text;
  v_tenant_type text;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  SELECT r.id, r.scope_level, r.object_scope_type, r.status
    INTO v_role, v_level, v_object_type, v_role_status
    FROM core.roles r
   WHERE r.code = p_role_code;
  IF NOT FOUND OR v_role_status <> 'active' OR v_level = 'self' THEN
    RAISE EXCEPTION 'core.role_not_grantable: the role cannot be granted' USING ERRCODE = '22023';
  END IF;
  SELECT t.type INTO v_tenant_type FROM core.tenants t WHERE t.id = p_tenant_id;
  IF NOT (v_level = v_tenant_type OR (v_level = 'franchise' AND v_tenant_type = 'master_franchise')) THEN
    RAISE EXCEPTION 'core.role_scope_mismatch: the role does not apply to this tenant type'
      USING ERRCODE = '22023';
  END IF;
  IF p_scope_object_type IS DISTINCT FROM v_object_type
     OR ((p_scope_object_id IS NULL) <> (v_object_type IS NULL)) THEN
    RAISE EXCEPTION 'core.role_object_scope: the object scope does not match the role'
      USING ERRCODE = '22023';
  END IF;
  IF NOT core.can_grant_role(v_me, p_tenant_id, v_role) THEN
    RAISE EXCEPTION 'core.grant_not_allowed: the caller may not grant this role here'
      USING ERRCODE = '42501';
  END IF;
  INSERT INTO core.role_grants (tenant_id, id, membership_id, role_id, scope_object_type,
                                scope_object_id, kind, purpose, reason, valid_from, valid_to,
                                requested_by)
  VALUES (p_tenant_id, v_id, p_membership_id, v_role, p_scope_object_type, p_scope_object_id,
          coalesce(p_kind, 'standard'), p_purpose, p_reason,
          coalesce(p_valid_from, pg_catalog.now()), p_valid_to, v_me);
  PERFORM core.write_identity_audit(p_tenant_id, 'authorization', 'core.role_grant.requested',
                                    'core.role_grant', v_id, NULL, NULL);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION core.request_role_grant(uuid, uuid, text, text, uuid, text, text, text, timestamptz, timestamptz) IS
  'Requests a role grant: scope, role level and grantability checked (D16, 4.4).';

-- Approves a requested grant. The approver must also be allowed to grant
-- the role; the guard refuses self-approval, approver = requester where two
-- people are needed, and separation-of-duties conflicts. A break-glass
-- grant needs two approvals by two different people: the first records
-- approved_by, the second sets second_approver_id and approves (TEN-05).
-- Returns the grantee and their sign-in level before and after, so the
-- caller can start the MFA enrolment job on a first MFA-role grant.
CREATE FUNCTION core.approve_role_grant(p_tenant_id uuid, p_grant_id uuid)
  RETURNS TABLE (grantee_person_id uuid, level_before text, level_after text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_role uuid;
  v_kind text;
  v_status text;
  v_first_approver uuid;
  v_person uuid;
  v_before text;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  SELECT g.role_id, g.kind, g.status, g.approved_by, m.person_id
    INTO v_role, v_kind, v_status, v_first_approver, v_person
    FROM core.role_grants g
    JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
   WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id
     FOR UPDATE OF g;
  IF NOT FOUND OR v_status <> 'requested' THEN
    RAISE EXCEPTION 'core.grant_not_pending: no pending grant with this id' USING ERRCODE = '22023';
  END IF;
  IF NOT core.can_grant_role(v_me, p_tenant_id, v_role) THEN
    RAISE EXCEPTION 'core.grant_not_allowed: the caller may not approve this role here'
      USING ERRCODE = '42501';
  END IF;
  v_before := core.authentication_level_for(v_person);
  IF v_kind = 'break_glass' AND v_first_approver IS NULL THEN
    UPDATE core.role_grants g
       SET approved_by = v_me, approved_at = pg_catalog.now(),
           row_version = g.row_version + 1, updated_at = pg_catalog.now()
     WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id;
    PERFORM core.write_identity_audit(p_tenant_id, 'authorization', 'core.role_grant.approved',
                                      'core.role_grant', p_grant_id, v_person, 'first_of_two');
  ELSIF v_kind = 'break_glass' THEN
    UPDATE core.role_grants g
       SET second_approver_id = v_me, status = 'approved',
           row_version = g.row_version + 1, updated_at = pg_catalog.now()
     WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id;
    PERFORM core.write_identity_audit(p_tenant_id, 'authorization', 'core.role_grant.approved',
                                      'core.role_grant', p_grant_id, v_person, 'second_of_two');
  ELSE
    UPDATE core.role_grants g
       SET status = 'approved', approved_by = v_me, approved_at = pg_catalog.now(),
           row_version = g.row_version + 1, updated_at = pg_catalog.now()
     WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id;
    PERFORM core.write_identity_audit(p_tenant_id, 'authorization', 'core.role_grant.approved',
                                      'core.role_grant', p_grant_id, v_person, NULL);
  END IF;
  grantee_person_id := v_person;
  level_before := v_before;
  level_after := core.authentication_level_for(v_person);
  RETURN NEXT;
END
$fn$;
COMMENT ON FUNCTION core.approve_role_grant(uuid, uuid) IS
  'Approves a requested grant (D16): grantability, approver rules and separation of duties.';

-- Rejects a requested grant: by someone allowed to grant the role, or
-- withdrawn by its requester.
CREATE FUNCTION core.reject_role_grant(p_tenant_id uuid, p_grant_id uuid) RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_role uuid;
  v_status text;
  v_requester uuid;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  SELECT g.role_id, g.status, g.requested_by INTO v_role, v_status, v_requester
    FROM core.role_grants g
   WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id
     FOR UPDATE;
  IF NOT FOUND OR v_status <> 'requested' THEN
    RAISE EXCEPTION 'core.grant_not_pending: no pending grant with this id' USING ERRCODE = '22023';
  END IF;
  IF v_requester <> v_me AND NOT core.can_grant_role(v_me, p_tenant_id, v_role) THEN
    RAISE EXCEPTION 'core.grant_not_allowed: the caller may not reject this grant'
      USING ERRCODE = '42501';
  END IF;
  UPDATE core.role_grants g
     SET status = 'rejected', row_version = g.row_version + 1, updated_at = pg_catalog.now()
   WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id;
  PERFORM core.write_identity_audit(p_tenant_id, 'authorization', 'core.role_grant.rejected',
                                    'core.role_grant', p_grant_id, NULL, NULL);
END
$fn$;
COMMENT ON FUNCTION core.reject_role_grant(uuid, uuid) IS
  'Rejects or withdraws a requested grant (D16).';

-- Revokes an approved grant (never deleted, D16). Allowed for someone who
-- may grant or remove the role (R3-2, R3-3); all-tenant scope alone is not
-- enough. Returns the grantee's sign-in level before and
-- after, so the caller can keep the Keycloak login-policy role in step.
CREATE FUNCTION core.revoke_role_grant(p_tenant_id uuid, p_grant_id uuid, p_reason_code text)
  RETURNS TABLE (grantee_person_id uuid, level_before text, level_after text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_role uuid;
  v_status text;
  v_person uuid;
  v_before text;
BEGIN
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'core.sign_in_required: sign in first' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_id IS NULL OR NOT (p_tenant_id = ANY (app.tenant_ids()) OR app.scope_all()) THEN
    RAISE EXCEPTION 'core.tenant_out_of_scope: the tenant is not in the caller''s scope'
      USING ERRCODE = '42501';
  END IF;
  SELECT g.role_id, g.status, m.person_id INTO v_role, v_status, v_person
    FROM core.role_grants g
    JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
   WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id
     FOR UPDATE OF g;
  IF NOT FOUND OR v_status <> 'approved' THEN
    RAISE EXCEPTION 'core.grant_not_active: no approved grant with this id' USING ERRCODE = '22023';
  END IF;
  -- All-tenant scope is no authority here (R3-2): only someone who may
  -- grant or remove the role revokes it.
  IF NOT (core.can_grant_role(v_me, p_tenant_id, v_role)
          OR core.can_remove_role(v_me, p_tenant_id, v_role)) THEN
    RAISE EXCEPTION 'core.grant_not_allowed: the caller may not revoke this grant'
      USING ERRCODE = '42501';
  END IF;
  v_before := core.authentication_level_for(v_person);
  UPDATE core.role_grants g
     SET status = 'revoked', revoked_at = pg_catalog.now(), revoked_by = v_me,
         revoke_reason = p_reason_code, row_version = g.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id;
  PERFORM core.write_identity_audit(p_tenant_id, 'authorization', 'core.role_grant.revoked',
                                    'core.role_grant', p_grant_id, v_person, p_reason_code);
  grantee_person_id := v_person;
  level_before := v_before;
  level_after := core.authentication_level_for(v_person);
  RETURN NEXT;
END
$fn$;
COMMENT ON FUNCTION core.revoke_role_grant(uuid, uuid, text) IS
  'Revokes an approved grant (D16); grants are never deleted.';

-- ---------------------------------------------------------------------------
-- Accounts and sessions (owner fn_core_identity)
-- ---------------------------------------------------------------------------

-- The sign-in guard's account lookup, read on every request and never from
-- a cache (4.2, IDN-4). It runs before any person context exists, so it is
-- a definer function that returns only this account's own facts.
CREATE FUNCTION core.find_account(p_idp_issuer text, p_idp_subject text)
  RETURNS TABLE (account_id uuid, account_person_id uuid, account_status text, required_level text)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT a.id, a.person_id, a.status, core.authentication_level_for(a.person_id)
      FROM core.accounts a
     WHERE a.idp_issuer = p_idp_issuer AND a.idp_subject = p_idp_subject;
END
$fn$;
COMMENT ON FUNCTION core.find_account(text, text) IS
  'Account status and needed sign-in level for the sign-in guard (4.2, IDN-4).';

-- True when the Keycloak session is on the denylist, or the token was
-- issued before the account's cut-off. Fails closed: an unknown account or
-- a missing issue time counts as revoked.
CREATE FUNCTION core.is_session_revoked(
  p_idp_issuer text,
  p_idp_subject text,
  p_session_id text,
  p_issued_at timestamptz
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
                             OR p_issued_at >= a.tokens_revoked_before));
END
$fn$;
COMMENT ON FUNCTION core.is_session_revoked(text, text, text, timestamptz) IS
  'Session denylist and per-account token cut-off (decision log 2026-12-17, IDN-4).';

-- The service principal behind a Keycloak client. The token verifier has
-- already pinned the issuer.
CREATE FUNCTION core.find_service_principal(p_idp_issuer text, p_client_id text)
  RETURNS TABLE (principal_id uuid, principal_status text)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT s.id, s.status FROM core.service_principals s WHERE s.idp_client_id = p_client_id;
END
$fn$;
COMMENT ON FUNCTION core.find_service_principal(text, text) IS
  'The service principal of a Keycloak client, for the sign-in guard (4.1, IDN-9).';

-- Records a logout from Keycloak (back-channel logout token, verified by
-- the API): a session id goes on the denylist until the session could no
-- longer be alive (realm ssoSessionMaxLifespan is 10 hours); a logout of
-- every session of a subject moves the account's cut-off to one second
-- after the token's issue time, because token `iat` values are whole
-- seconds (review N2).
CREATE FUNCTION core.record_idp_logout(
  p_idp_issuer text,
  p_idp_subject text,
  p_session_id text,
  p_issued_at timestamptz
) RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_session_id IS NOT NULL THEN
    INSERT INTO core.session_revocations (idp_issuer, session_id, expires_at)
    VALUES (p_idp_issuer, p_session_id, pg_catalog.now() + interval '11 hours')
    ON CONFLICT DO NOTHING;
  ELSIF p_idp_subject IS NOT NULL AND p_issued_at IS NOT NULL THEN
    UPDATE core.accounts a
       SET tokens_revoked_before = GREATEST(coalesce(a.tokens_revoked_before, '-infinity'),
                                            LEAST(p_issued_at, pg_catalog.now())
                                              + interval '1 second'),
           row_version = a.row_version + 1, updated_at = pg_catalog.now()
     WHERE a.idp_issuer = p_idp_issuer AND a.idp_subject = p_idp_subject;
  ELSE
    RAISE EXCEPTION 'core.logout_target_missing: a session id or a subject is required'
      USING ERRCODE = '22023';
  END IF;
  PERFORM core.write_identity_audit(app.hq_tenant_id(), 'authentication', 'core.session.revoked',
                                    'core.session', NULL, NULL, 'idp_logout');
END
$fn$;
COMMENT ON FUNCTION core.record_idp_logout(text, text, text, timestamptz) IS
  'Feeds the session denylist and token cut-off from Keycloak logouts (IDN-4).';

-- Refuses every token of the person issued before now ("sign out
-- everywhere", an administrator ending someone's sessions). Allowed for the
-- person themselves, and for a caller with `core.session.revoke` on the
-- tenant of every live staff link of the person (reviews S1, R2-N4) who
-- may remove every role the person holds (R2-S2, R3-3).
CREATE FUNCTION core.revoke_account_tokens(p_person_id uuid) RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF v_me IS NULL OR p_person_id IS NULL THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not end this person''s sessions'
      USING ERRCODE = '42501';
  END IF;
  -- Someone else's sessions: every live staff link of the target lies in a
  -- tenant where the caller holds `core.session.revoke` (R2-N4), and the
  -- target holds no role the caller may not remove (R2-S2, R3-3).
  IF p_person_id <> v_me AND (
       NOT EXISTS (SELECT 1 FROM core.person_tenant_links l
                    WHERE l.person_id = p_person_id AND l.reason = 'staff'
                      AND l.valid_from <= pg_catalog.now()
                      AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now()))
       OR EXISTS (SELECT 1 FROM core.person_tenant_links l
                   WHERE l.person_id = p_person_id AND l.reason = 'staff'
                     AND l.valid_from <= pg_catalog.now()
                     AND (l.valid_to IS NULL OR l.valid_to > pg_catalog.now())
                     AND NOT core.has_permission(v_me, l.tenant_id, 'core.session.revoke'))
       OR core.holds_unremovable_role(v_me, p_person_id)) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not end this person''s sessions'
      USING ERRCODE = '42501';
  END IF;
  UPDATE core.accounts a
     SET tokens_revoked_before = pg_catalog.now(), row_version = a.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE a.person_id = p_person_id;
  PERFORM core.write_identity_audit(app.hq_tenant_id(), 'account_change',
                                    'core.account.tokens_revoked', 'core.person', p_person_id,
                                    p_person_id, NULL);
END
$fn$;
COMMENT ON FUNCTION core.revoke_account_tokens(uuid) IS
  'Moves the token cut-off of every account of a person to now (IDN-4, core.session.revoke).';

-- Offboarding (OPS-05, TOP-5): ends every live membership of the person,
-- locks their accounts and refuses their tokens at once; returns their
-- Keycloak identities so the job can disable the user and end the sessions
-- there too. The acting person (app.person_id(), the administrator who
-- asked; the worker re-runs this with that id, never with a stored scope)
-- needs `core.person.offboard` on the tenant of EVERY live membership,
-- checked against their grants now (reviews S1, S2): a franchise cannot
-- lock someone who also works for another tenant (it ends its own
-- membership instead), and an administrator who lost the grant before the
-- job ran is refused. A person with a student, applicant or guardian link
-- is never locked out (FMS-08, FINF-07, REG-06).
CREATE FUNCTION core.offboard_person(p_person_id uuid, p_reason_code text)
  RETURNS TABLE (idp_issuer_out text, idp_subject_out text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_membership record;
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
  -- An owner needs the HQ permission (P2-1); a person holding, in any
  -- tenant, a role the actor may not remove is protected (R2-S2, R3-3).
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
  FOR v_membership IN
    SELECT m.tenant_id, m.id FROM core.memberships m
     WHERE m.person_id = p_person_id AND m.status <> 'ended'
  LOOP
    PERFORM core.end_membership(v_membership.tenant_id, v_membership.id, p_reason_code);
  END LOOP;
  UPDATE core.accounts a
     SET status = 'locked', tokens_revoked_before = pg_catalog.now(),
         row_version = a.row_version + 1, updated_at = pg_catalog.now()
   WHERE a.person_id = p_person_id;
  PERFORM core.write_identity_audit(app.hq_tenant_id(), 'account_change', 'core.account.locked',
                                    'core.person', p_person_id, p_person_id, p_reason_code);
  RETURN QUERY
    SELECT a.idp_issuer, a.idp_subject FROM core.accounts a WHERE a.person_id = p_person_id;
END
$fn$;
COMMENT ON FUNCTION core.offboard_person(uuid, text) IS
  'Offboarding (OPS-05, core.person.offboard): ends memberships, locks accounts, refuses tokens.';

-- What the grant jobs need, from the grant itself (reviews S2, D3): the
-- worker gets only the grant's ids, never a scope, and acts only on what the
-- grant row says now. `grant_current` is true while the grant is approved,
-- unrevoked and unexpired on an active membership; the MFA enrolment job
-- runs only then, the login-policy sync for any grant. The approver's later
-- loss of scope does not matter: the grant is the authority.
CREATE FUNCTION core.grant_job_target(p_tenant_id uuid, p_grant_id uuid)
  RETURNS TABLE (grantee_person_id uuid, grant_current boolean, target_issuer text,
                 target_subject text, target_status text, target_level text)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN QUERY
    SELECT m.person_id,
           (g.status = 'approved' AND g.revoked_at IS NULL
            AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now())
            AND m.status = 'active'
            AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())),
           a.idp_issuer, a.idp_subject, a.status, core.authentication_level_for(m.person_id)
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      LEFT JOIN core.accounts a ON a.person_id = m.person_id
     WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id;
END
$fn$;
COMMENT ON FUNCTION core.grant_job_target(uuid, uuid) IS
  'Grantee identities and needed level for the grant jobs, from the grant itself (S2, D3).';

-- Step 2 of the MFA enrolment job: refuses every token of the grantee
-- issued before now, but only while the grant is current (S2, D3).
CREATE FUNCTION core.revoke_grantee_tokens(p_tenant_id uuid, p_grant_id uuid) RETURNS void
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_person uuid;
BEGIN
  SELECT m.person_id INTO v_person
    FROM core.role_grants g
    JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
   WHERE g.tenant_id = p_tenant_id AND g.id = p_grant_id
     AND g.status = 'approved' AND g.revoked_at IS NULL
     AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now());
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.grant_not_active: no current grant with this id' USING ERRCODE = '22023';
  END IF;
  UPDATE core.accounts a
     SET tokens_revoked_before = pg_catalog.now(), row_version = a.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE a.person_id = v_person;
  PERFORM core.write_identity_audit(app.hq_tenant_id(), 'account_change',
                                    'core.account.tokens_revoked', 'core.person', v_person,
                                    v_person, 'mfa_enrolment');
END
$fn$;
COMMENT ON FUNCTION core.revoke_grantee_tokens(uuid, uuid) IS
  'MFA enrolment job: token cut-off for the grantee of a current grant (IDN-4).';

-- ---------------------------------------------------------------------------
-- Execute rights (FUNCTION_GRANTS) and ownership. Privileges first: the ACL
-- moves with the ownership, and app_migrator cannot change it afterwards.
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  core.write_identity_audit(uuid, text, text, text, uuid, uuid, text, text),
  core.authentication_level_for(uuid),
  core.can_grant_role(uuid, uuid, uuid),
  core.apply_person_link(uuid, uuid, text, uuid, uuid, timestamptz, timestamptz),
  core.register_person(text, text, bytea, integer, uuid, bytea, bytea, bytea, bytea, integer),
  core.invite_member(uuid, text, text, bytea, integer, bytea),
  core.accept_invitation(text),
  core.create_staff_person(uuid, text, text, bytea, integer, uuid, bytea, bytea, bytea, bytea, bytea, bytea, integer, timestamptz),
  core.end_membership(uuid, uuid, text),
  core.request_role_grant(uuid, uuid, text, text, uuid, text, text, text, timestamptz, timestamptz),
  core.approve_role_grant(uuid, uuid),
  core.reject_role_grant(uuid, uuid),
  core.revoke_role_grant(uuid, uuid, text),
  core.find_account(text, text),
  core.is_session_revoked(text, text, text, timestamptz),
  core.find_service_principal(text, text),
  core.record_idp_logout(text, text, text, timestamptz),
  core.revoke_account_tokens(uuid),
  core.offboard_person(uuid, text),
  core.revoke_invitation(uuid, uuid),
  core.has_permission(uuid, uuid, text),
  core.holds_unremovable_role(uuid, uuid),
  core.can_remove_role(uuid, uuid, uuid),
  core.grant_job_target(uuid, uuid),
  core.revoke_grantee_tokens(uuid, uuid)
  FROM PUBLIC;

GRANT EXECUTE ON FUNCTION core.write_identity_audit(uuid, text, text, text, uuid, uuid, text, text)
  TO fn_core_memberships, fn_core_person_links, fn_core_grants, fn_core_identity;
GRANT EXECUTE ON FUNCTION core.authentication_level_for(uuid) TO fn_core_grants, fn_core_identity;
GRANT EXECUTE ON FUNCTION core.can_grant_role(uuid, uuid, uuid) TO fn_core_grants;
GRANT EXECUTE ON FUNCTION core.can_remove_role(uuid, uuid, uuid)
  TO fn_core_grants, fn_core_memberships, fn_core_identity;
GRANT EXECUTE ON FUNCTION core.holds_unremovable_role(uuid, uuid)
  TO fn_core_memberships, fn_core_identity;
GRANT EXECUTE ON FUNCTION core.has_permission(uuid, uuid, text)
  TO fn_core_memberships, fn_core_identity;
-- Staff links come from the membership functions; student and applicant
-- links will come from the worker's event consumers (2.19.3).
GRANT EXECUTE ON FUNCTION
  core.apply_person_link(uuid, uuid, text, uuid, uuid, timestamptz, timestamptz)
  TO fn_core_memberships, app_worker;
GRANT EXECUTE ON FUNCTION
  core.register_person(text, text, bytea, integer, uuid, bytea, bytea, bytea, bytea, integer),
  core.accept_invitation(text)
  TO app_api;
GRANT EXECUTE ON FUNCTION
  core.invite_member(uuid, text, text, bytea, integer, bytea),
  core.revoke_invitation(uuid, uuid),
  core.create_staff_person(uuid, text, text, bytea, integer, uuid, bytea, bytea, bytea, bytea, bytea, bytea, integer, timestamptz),
  core.request_role_grant(uuid, uuid, text, text, uuid, text, text, text, timestamptz, timestamptz),
  core.approve_role_grant(uuid, uuid),
  core.reject_role_grant(uuid, uuid),
  core.revoke_role_grant(uuid, uuid, text),
  core.find_account(text, text),
  core.is_session_revoked(text, text, text, timestamptz),
  core.find_service_principal(text, text)
  TO app_api, app_api_hq;
GRANT EXECUTE ON FUNCTION core.end_membership(uuid, uuid, text)
  TO app_api, app_api_hq, fn_core_identity;
GRANT EXECUTE ON FUNCTION core.record_idp_logout(text, text, text, timestamptz) TO app_api;
GRANT EXECUTE ON FUNCTION core.revoke_account_tokens(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION core.offboard_person(uuid, text) TO app_worker;
GRANT EXECUTE ON FUNCTION core.grant_job_target(uuid, uuid), core.revoke_grantee_tokens(uuid, uuid)
  TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; it is
-- granted only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_memberships, fn_core_person_links, fn_core_grants,
  fn_core_identity;
ALTER FUNCTION core.apply_person_link(uuid, uuid, text, uuid, uuid, timestamptz, timestamptz)
  OWNER TO fn_core_person_links;
ALTER FUNCTION core.register_person(text, text, bytea, integer, uuid, bytea, bytea, bytea, bytea, integer)
  OWNER TO fn_core_memberships;
ALTER FUNCTION core.invite_member(uuid, text, text, bytea, integer, bytea)
  OWNER TO fn_core_memberships;
ALTER FUNCTION core.revoke_invitation(uuid, uuid) OWNER TO fn_core_memberships;
ALTER FUNCTION core.accept_invitation(text) OWNER TO fn_core_memberships;
ALTER FUNCTION core.create_staff_person(uuid, text, text, bytea, integer, uuid, bytea, bytea, bytea, bytea, bytea, bytea, integer, timestamptz)
  OWNER TO fn_core_memberships;
ALTER FUNCTION core.end_membership(uuid, uuid, text) OWNER TO fn_core_memberships;
ALTER FUNCTION core.request_role_grant(uuid, uuid, text, text, uuid, text, text, text, timestamptz, timestamptz)
  OWNER TO fn_core_grants;
ALTER FUNCTION core.approve_role_grant(uuid, uuid) OWNER TO fn_core_grants;
ALTER FUNCTION core.reject_role_grant(uuid, uuid) OWNER TO fn_core_grants;
ALTER FUNCTION core.revoke_role_grant(uuid, uuid, text) OWNER TO fn_core_grants;
ALTER FUNCTION core.find_account(text, text) OWNER TO fn_core_identity;
ALTER FUNCTION core.is_session_revoked(text, text, text, timestamptz) OWNER TO fn_core_identity;
ALTER FUNCTION core.find_service_principal(text, text) OWNER TO fn_core_identity;
ALTER FUNCTION core.record_idp_logout(text, text, text, timestamptz) OWNER TO fn_core_identity;
ALTER FUNCTION core.revoke_account_tokens(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.offboard_person(uuid, text) OWNER TO fn_core_identity;
ALTER FUNCTION core.grant_job_target(uuid, uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.revoke_grantee_tokens(uuid, uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_memberships, fn_core_person_links, fn_core_grants,
  fn_core_identity;
