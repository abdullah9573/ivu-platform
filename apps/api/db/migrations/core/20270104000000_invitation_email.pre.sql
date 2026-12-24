-- Staff invitation emails (Milestone 2 task 3, carry-over of the Milestone 1
-- task 7 `TODO(M1-7)`; SRS CMS-AWARD-05, OPS-05; database design D3, D13,
-- D14; threat model IDN-12; decision log 2026-12-20, task 7 review DN3).
--
-- Until now the API made an invitation's one-time token and answered it to
-- the inviter, who passed it on by hand. Now the invitation is emailed by
-- the notification module, exactly once, and the token exists only in that
-- email: the notification job makes a fresh token at send time and stores
-- only its SHA-256 here (core.issue_invitation_token()); the API never
-- answers a token again. The token is never in a log, a URL or a stored
-- body (the email carries a code to type in, not a link).
--
-- To send the email the address must be kept until then: the invitee is
-- not a person yet, so it is encrypted under a data key of its own
-- (`email_enc` under `email_dek_id`, D14). Once the invitation is no longer
-- live (accepted, revoked or expired) the worker's daily key sweep clears
-- both columns and destroys that key (core.invitation_emails_to_clear() and
-- core.clear_invitation_email(), run by runRowKeySweep()), so the address
-- lives at most about a day longer than the invitation (7 days). Invitations made before this change have no
-- address and are never emailed.
--
-- core.invite_member() is owned by the NOINHERIT fn_core_memberships and
-- cannot be replaced, so core.invite_member_v2() sits beside it with the
-- two new columns; the API calls the new one.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: definers (invite_member_v2 writes its audit event through core.write_identity_audit()) owned by the NOLOGIN fn_core_memberships (D3), executable only by app_api, app_api_hq and app_worker as FUNCTION_GRANTS lists; exact column grants of the RLS manifest entry for the token and the encrypted address

ALTER TABLE core.invitations
  ADD COLUMN email_enc bytea,
  ADD COLUMN email_dek_id uuid,
  ADD CONSTRAINT invitations_email_enc_pair
    CHECK ((email_enc IS NULL) = (email_dek_id IS NULL));
COMMENT ON COLUMN core.invitations.email_enc IS 'class=confidential; the invitee''s email, encrypted under email_dek_id until the invitation ends';
COMMENT ON COLUMN core.invitations.email_dek_id IS 'class=internal';

GRANT UPDATE (token_sha256, email_enc, email_dek_id) ON core.invitations TO fn_core_memberships;

-- ---------------------------------------------------------------------------
-- Creating an invitation with its encrypted address (app_api, app_api_hq)
-- ---------------------------------------------------------------------------

CREATE FUNCTION core.invite_member_v2(p_tenant_id uuid, p_kind text, p_title text,
                                      p_email_hmac bytea, p_email_hmac_key_version integer,
                                      p_token_sha256 bytea, p_email_enc bytea,
                                      p_email_dek_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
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
  -- The address is required now: every new invitation is emailed.
  IF p_email_enc IS NULL OR pg_catalog.length(p_email_enc) = 0 OR p_email_dek_id IS NULL THEN
    RAISE EXCEPTION 'core.invitation_invalid: an invitation needs its encrypted address'
      USING ERRCODE = '22023';
  END IF;
  INSERT INTO core.invitations (tenant_id, id, kind, title, email_hmac, email_hmac_key_version,
                                token_sha256, invited_by, expires_at, email_enc, email_dek_id)
  VALUES (p_tenant_id, v_id, p_kind, p_title, p_email_hmac, p_email_hmac_key_version,
          p_token_sha256, v_me, pg_catalog.now() + interval '7 days', p_email_enc,
          p_email_dek_id);
  PERFORM core.write_identity_audit(p_tenant_id, 'admin', 'core.invitation.created',
                                    'core.invitation', v_id, NULL, NULL);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION core.invite_member_v2(uuid, text, text, bytea, integer, bytea, bytea, uuid) IS
  'Creates an invitation (core.membership.manage) with its encrypted address for the invitation email; stores only a token hash (IDN-12; Milestone 2 task 3).';

-- ---------------------------------------------------------------------------
-- The invitation email (app_worker, in the job's tenant)
-- ---------------------------------------------------------------------------

-- The invitation's sending facts in the job's tenant, or no row outside it:
-- whether it is still live (pending, not expired, with an address) and the
-- encrypted address. Ids, a flag and ciphertext only.
CREATE FUNCTION core.invitation_email_facts(p_invitation_id uuid)
  RETURNS TABLE (tenant_id_out uuid, live_out boolean, email_enc_out bytea,
                 email_dek_id_out uuid)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT i.tenant_id,
         i.status = 'pending' AND i.expires_at > pg_catalog.now() AND i.email_enc IS NOT NULL,
         i.email_enc, i.email_dek_id
    FROM core.invitations i
   WHERE i.id = p_invitation_id AND i.tenant_id = ANY (app.tenant_ids())
$fn$;
COMMENT ON FUNCTION core.invitation_email_facts(uuid) IS
  'Whether an invitation in the job''s tenant is still live, and its encrypted address (Milestone 2 task 3).';

-- A fresh one-time token for a live invitation: only its SHA-256 is stored,
-- replacing the previous one, so only the token in the email that was sent
-- last works. False when the invitation is not live (no email is sent).
CREATE FUNCTION core.issue_invitation_token(p_invitation_id uuid, p_token_sha256 bytea)
  RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_token_sha256 IS NULL OR pg_catalog.length(p_token_sha256) <> 32 THEN
    RAISE EXCEPTION 'core.invitation_invalid: a token hash is 32 bytes' USING ERRCODE = '22023';
  END IF;
  UPDATE core.invitations i
     SET token_sha256 = p_token_sha256, row_version = i.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE i.id = p_invitation_id AND i.tenant_id = ANY (app.tenant_ids())
     AND i.status = 'pending' AND i.expires_at > pg_catalog.now() AND i.email_enc IS NOT NULL;
  RETURN FOUND;
END
$fn$;
COMMENT ON FUNCTION core.issue_invitation_token(uuid, bytea) IS
  'Stores the SHA-256 of a fresh one-time token for a live invitation in the job''s tenant (Milestone 2 task 3).';

-- ---------------------------------------------------------------------------
-- Clearing an ended invitation's address (app_worker, daily)
-- ---------------------------------------------------------------------------

-- Ended invitations (accepted, revoked or expired) that still hold an
-- address, in key order after (p_after_tenant, p_after_id), at most p_limit
-- (1 to 500): the key columns only (runRowKeySweep(), task 67c).
CREATE FUNCTION core.invitation_emails_to_clear(p_after_tenant uuid, p_after_id uuid,
                                                p_limit integer)
  RETURNS TABLE (tenant_id uuid, invitation_id uuid)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT i.tenant_id, i.id
    FROM core.invitations i
   WHERE i.email_dek_id IS NOT NULL
     AND (i.status <> 'pending' OR i.expires_at <= pg_catalog.now())
     AND (p_after_tenant IS NULL OR (i.tenant_id, i.id) > (p_after_tenant, p_after_id))
   ORDER BY i.tenant_id, i.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 0), 1), 500)
$fn$;
COMMENT ON FUNCTION core.invitation_emails_to_clear(uuid, uuid, integer) IS
  'Ended invitations that still hold an encrypted address, in key order (Milestone 2 task 3).';

-- Clears an ended invitation's address and returns its key id for the
-- caller to destroy in the same transaction (a failed destruction rolls the
-- clearing back); NULL for a live invitation or one cleared before.
CREATE FUNCTION core.clear_invitation_email(p_tenant_id uuid, p_invitation_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_dek uuid;
BEGIN
  SELECT i.email_dek_id INTO v_dek
    FROM core.invitations i
   WHERE i.tenant_id = p_tenant_id AND i.id = p_invitation_id AND i.email_dek_id IS NOT NULL
     AND (i.status <> 'pending' OR i.expires_at <= pg_catalog.now())
     FOR UPDATE;
  IF v_dek IS NULL THEN
    RETURN NULL;
  END IF;
  UPDATE core.invitations i
     SET email_enc = NULL, email_dek_id = NULL, row_version = i.row_version + 1,
         updated_at = pg_catalog.now()
   WHERE i.tenant_id = p_tenant_id AND i.id = p_invitation_id;
  RETURN v_dek;
END
$fn$;
COMMENT ON FUNCTION core.clear_invitation_email(uuid, uuid) IS
  'Clears an ended invitation''s encrypted address and returns its key id to destroy (Milestone 2 task 3).';

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  core.invite_member_v2(uuid, text, text, bytea, integer, bytea, bytea, uuid),
  core.invitation_email_facts(uuid),
  core.issue_invitation_token(uuid, bytea),
  core.invitation_emails_to_clear(uuid, uuid, integer),
  core.clear_invitation_email(uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.invite_member_v2(uuid, text, text, bytea, integer, bytea, bytea, uuid)
  TO app_api, app_api_hq;
GRANT EXECUTE ON FUNCTION core.invitation_email_facts(uuid),
  core.issue_invitation_token(uuid, bytea),
  core.invitation_emails_to_clear(uuid, uuid, integer),
  core.clear_invitation_email(uuid, uuid)
  TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_memberships;
ALTER FUNCTION core.invite_member_v2(uuid, text, text, bytea, integer, bytea, bytea, uuid)
  OWNER TO fn_core_memberships;
ALTER FUNCTION core.invitation_email_facts(uuid) OWNER TO fn_core_memberships;
ALTER FUNCTION core.issue_invitation_token(uuid, bytea) OWNER TO fn_core_memberships;
ALTER FUNCTION core.invitation_emails_to_clear(uuid, uuid, integer) OWNER TO fn_core_memberships;
ALTER FUNCTION core.clear_invitation_email(uuid, uuid) OWNER TO fn_core_memberships;
REVOKE CREATE ON SCHEMA core FROM fn_core_memberships;
