-- Staff invitation emails (Milestone 2 task 3, carry-over of the Milestone 1
-- task 7 follow-up; SRS CMS-AWARD-05, OPS-05; database design D3, D13,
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
-- two new columns, a daily limit and a token hash nobody knows; the API
-- calls the new one, and a row trigger refuses an invitation without an
-- address from the old one.
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: definers (invite_member_v2 writes its audit event through core.write_identity_audit()) owned by the NOLOGIN fn_core_memberships (D3), executable only by app_api, app_api_hq and app_worker as FUNCTION_GRANTS lists; exact column grants of the RLS manifest entry for the token and the encrypted address

-- A ciphertext always has its key; a key without a ciphertext is one whose
-- ciphertext an erasure cleared and the sweep has yet to destroy. Both
-- checks are added NOT VALID and validated after the deploy
-- (20270113500010, D20); existing rows have neither column set.
-- token_attempt: the delivery attempt that issued the current token hash
-- (0: none yet); a lower attempt never replaces it (review finding 1).
ALTER TABLE core.invitations
  ADD COLUMN email_enc bytea,
  ADD COLUMN email_dek_id uuid,
  ADD COLUMN token_attempt integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT invitations_token_attempt_nonnegative CHECK (token_attempt >= 0) NOT VALID,
  ADD CONSTRAINT invitations_email_enc_key
    CHECK (email_enc IS NULL OR email_dek_id IS NOT NULL) NOT VALID;
COMMENT ON COLUMN core.invitations.email_enc IS 'class=confidential; the invitee''s email, encrypted under email_dek_id until the invitation ends';
COMMENT ON COLUMN core.invitations.email_dek_id IS 'class=internal';
COMMENT ON COLUMN core.invitations.token_attempt IS 'class=internal';

GRANT UPDATE (token_sha256, token_attempt, email_enc, email_dek_id) ON core.invitations
  TO fn_core_memberships;

-- The API roles read invitations without the address, its key or the token
-- hash: only the email job's definers read those (security review finding
-- 3, least privilege).
REVOKE SELECT ON core.invitations FROM app_api, app_api_hq;
GRANT SELECT (tenant_id, id, kind, title, email_hmac, email_hmac_key_version, invited_by,
              expires_at, status, accepted_at, accepted_person_id, row_version, created_at,
              updated_at)
  ON core.invitations TO app_api, app_api_hq;

-- Every new invitation carries its encrypted address, for every writer:
-- the old core.invite_member() (non-replaceable, still granted) can no
-- longer make an invitation that is never emailed, with a token its caller
-- chose (security review finding 1; IDN-12).
CREATE FUNCTION core.refuse_invitation_without_address() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NEW.email_enc IS NULL OR NEW.email_dek_id IS NULL THEN
    RAISE EXCEPTION 'core.invitation_invalid: an invitation needs its encrypted address'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.refuse_invitation_without_address() IS
  'Row trigger: refuses an invitation without its encrypted address (Milestone 2 task 3).';
CREATE TRIGGER refuse_without_address BEFORE INSERT ON core.invitations
  FOR EACH ROW EXECUTE FUNCTION core.refuse_invitation_without_address();

-- An erasure replaces the invitation's email blind index (core.erase_person,
-- migration 20261223110200): the ciphertext goes in the same update, and the
-- key is left for the daily sweep to destroy (the invitation is revoked or
-- accepted by then, so it is ended). SEC-08, D14; domain review finding 2.
-- It fires on any change of email_hmac: a future blind-index key rotation
-- that re-hashes invitations would clear the address of pending ones too,
-- so that task must keep it (decision log 2026-12-25).
CREATE FUNCTION core.clear_invitation_email_on_erasure() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NEW.email_hmac IS DISTINCT FROM OLD.email_hmac THEN
    NEW.email_enc := NULL;
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.clear_invitation_email_on_erasure() IS
  'Row trigger: clears the encrypted address when an erasure replaces the email blind index (Milestone 2 task 3).';
CREATE TRIGGER clear_email_on_erasure BEFORE UPDATE OF email_hmac ON core.invitations
  FOR EACH ROW EXECUTE FUNCTION core.clear_invitation_email_on_erasure();

-- ---------------------------------------------------------------------------
-- Creating an invitation with its encrypted address (app_api, app_api_hq)
-- ---------------------------------------------------------------------------

CREATE FUNCTION core.invite_member_v2(p_tenant_id uuid, p_kind text, p_title text,
                                      p_email_hmac bytea, p_email_hmac_key_version integer,
                                      p_email_enc bytea, p_email_dek_id uuid)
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
  -- The address is required now: every new invitation is emailed (the row
  -- trigger refuses it too; checked here for a clear error first).
  IF p_email_enc IS NULL OR pg_catalog.length(p_email_enc) = 0 OR p_email_dek_id IS NULL THEN
    RAISE EXCEPTION 'core.invitation_invalid: an invitation needs its encrypted address'
      USING ERRCODE = '22023';
  END IF;
  -- Every invitation now sends a mandatory email to an address the caller
  -- types in, so it is limited per day (security review finding 2, OWASP
  -- API4): per inviter, per tenant, and per address in the tenant. The
  -- lock makes concurrent invitations of one inviter count each other.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('core.invite_member:' || v_me::text, 0));
  IF (SELECT pg_catalog.count(*) FROM core.invitations i
       WHERE i.invited_by = v_me AND i.created_at > pg_catalog.now() - interval '1 day') >= 50
     OR (SELECT pg_catalog.count(*) FROM core.invitations i
          WHERE i.tenant_id = p_tenant_id
            AND i.created_at > pg_catalog.now() - interval '1 day') >= 200
     OR (SELECT pg_catalog.count(*) FROM core.invitations i
          WHERE i.tenant_id = p_tenant_id AND i.email_hmac = p_email_hmac
            AND i.created_at > pg_catalog.now() - interval '1 day') >= 3 THEN
    RAISE EXCEPTION 'core.invitation_rate_limited: too many invitations today'
      USING ERRCODE = '54000';
  END IF;
  INSERT INTO core.invitations (tenant_id, id, kind, title, email_hmac, email_hmac_key_version,
                                token_sha256, invited_by, expires_at, email_enc, email_dek_id)
  VALUES (p_tenant_id, v_id, p_kind, p_title, p_email_hmac, p_email_hmac_key_version,
          -- A token hash nobody knows: the email job replaces it with the
          -- hash of the token it sends, so the caller never picks a token.
          pg_catalog.sha256(pg_catalog.uuid_send(pg_catalog.gen_random_uuid())
                            || pg_catalog.uuid_send(pg_catalog.gen_random_uuid())),
          v_me, pg_catalog.now() + interval '7 days', p_email_enc,
          p_email_dek_id);
  PERFORM core.write_identity_audit(p_tenant_id, 'admin', 'core.invitation.created',
                                    'core.invitation', v_id, NULL, NULL);
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION core.invite_member_v2(uuid, text, text, bytea, integer, bytea, uuid) IS
  'Creates an invitation (core.membership.manage, limited per day) with its encrypted address for the invitation email; its token is made only by the email job (IDN-12; Milestone 2 task 3).';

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
-- last works. p_attempt is the delivery attempt (it only grows): an attempt
-- that lost its lease and wakes late never replaces the token a later
-- attempt sent. False when the invitation is not live or a later attempt
-- issued one (no email is sent).
CREATE FUNCTION core.issue_invitation_token(p_invitation_id uuid, p_token_sha256 bytea,
                                            p_attempt integer)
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
  IF p_attempt IS NULL OR p_attempt < 1 THEN
    RAISE EXCEPTION 'core.invitation_invalid: an attempt number is positive' USING ERRCODE = '22023';
  END IF;
  UPDATE core.invitations i
     SET token_sha256 = p_token_sha256, token_attempt = p_attempt,
         row_version = i.row_version + 1, updated_at = pg_catalog.now()
   WHERE i.id = p_invitation_id AND i.tenant_id = ANY (app.tenant_ids())
     AND i.status = 'pending' AND i.expires_at > pg_catalog.now() AND i.email_enc IS NOT NULL
     AND i.token_attempt < p_attempt;
  RETURN FOUND;
END
$fn$;
COMMENT ON FUNCTION core.issue_invitation_token(uuid, bytea, integer) IS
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
  core.refuse_invitation_without_address(),
  core.clear_invitation_email_on_erasure(),
  core.invite_member_v2(uuid, text, text, bytea, integer, bytea, uuid),
  core.invitation_email_facts(uuid),
  core.issue_invitation_token(uuid, bytea, integer),
  core.invitation_emails_to_clear(uuid, uuid, integer),
  core.clear_invitation_email(uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.invite_member_v2(uuid, text, text, bytea, integer, bytea, uuid)
  TO app_api, app_api_hq;
GRANT EXECUTE ON FUNCTION core.invitation_email_facts(uuid),
  core.issue_invitation_token(uuid, bytea, integer),
  core.invitation_emails_to_clear(uuid, uuid, integer),
  core.clear_invitation_email(uuid, uuid)
  TO app_worker;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_memberships;
ALTER FUNCTION core.invite_member_v2(uuid, text, text, bytea, integer, bytea, uuid)
  OWNER TO fn_core_memberships;
ALTER FUNCTION core.invitation_email_facts(uuid) OWNER TO fn_core_memberships;
ALTER FUNCTION core.issue_invitation_token(uuid, bytea, integer) OWNER TO fn_core_memberships;
ALTER FUNCTION core.invitation_emails_to_clear(uuid, uuid, integer) OWNER TO fn_core_memberships;
ALTER FUNCTION core.clear_invitation_email(uuid, uuid) OWNER TO fn_core_memberships;
REVOKE CREATE ON SCHEMA core FROM fn_core_memberships;
