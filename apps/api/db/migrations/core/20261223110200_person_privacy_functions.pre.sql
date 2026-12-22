-- Core's part of data-subject requests (Milestone 1 task 46; SRS SEC-08;
-- database design D3 "SECURITY DEFINER rules", D9, D14; decision log
-- 2026-12-22). Two definers owned by fn_core_identity, each run by a
-- privacy officer on app_api in a core-only transaction (D9) and each
-- allowed only by privacy's own answer (privacy.request_allows(), a
-- function, not a foreign key):
--
-- - core.person_record_for_privacy(person, request): the person's
--   encrypted record (ciphertext and data-key id, never plaintext) for the
--   export of an access request in progress. The API decrypts it with the
--   key store, metered per officer. Audited as a sensitive read (D15).
-- - core.erase_person_identity(person, request): the identity step of an
--   approved erasure with no legal hold: the person becomes `erased`, every
--   keyed hash is cleared (D14: shredding does not reach an HMAC; the
--   verified-email mark goes with its hash), and the data-key id is
--   returned so the API destroys the key last (crypto-shredding of the
--   encrypted record and the audit details), with whether the invitations
--   to the person's address were matched (then the plan's `invitations`
--   step is done; otherwise an officer does it). A second call changes
--   nothing and returns the same key id.
--
-- No caller may name another person's request: privacy checks that the
-- request is about exactly this person.
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: one insert policy on audit.events for fn_core_identity limited to the HQ stream and the two privacy actions (codes and IDs only, D12); no other statement touches the audit schema
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: two definers owned by the NOLOGIN fn_core_identity (D3), executable only by app_api as FUNCTION_GRANTS lists; the grants give that owner the columns and policies of the erasure step and of the export read, as the RLS manifest lists

-- The erasure record and the invitations it could not match (commit
-- review of PR #91): when the person's address cannot be matched safely
-- (unverified, or held by another living person too), the IDs of the
-- unaccepted invitations with the same blind index and key version are
-- recorded before the hash is cleared, so the privacy officer can review
-- each one later (core.resolve_privacy_erasure_candidate()). IDs and codes
-- only, no personal data; written only by fn_core_identity definers;
-- append-only (a candidate changes once, from open to its resolution).
CREATE TABLE core.privacy_erasures (
  tenant_id uuid NOT NULL CONSTRAINT privacy_erasures_hq CHECK (tenant_id = app.hq_tenant_id()),
  -- The privacy request (privacy.dsr_requests, loose, D9) and its subject.
  request_id uuid NOT NULL,
  person_id uuid NOT NULL,
  -- Whether the erasure matched the invitations to the address itself.
  address_matched boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, request_id)
);
COMMENT ON TABLE core.privacy_erasures IS
  'One row per erasure identity step: whether the address invitations were matched (task 46).';
COMMENT ON COLUMN core.privacy_erasures.tenant_id IS 'class=internal';
COMMENT ON COLUMN core.privacy_erasures.request_id IS 'class=internal';
COMMENT ON COLUMN core.privacy_erasures.person_id IS 'class=internal';
COMMENT ON COLUMN core.privacy_erasures.address_matched IS 'class=internal';
COMMENT ON COLUMN core.privacy_erasures.created_at IS 'class=internal';

CREATE TABLE core.privacy_erasure_candidates (
  -- The invitation's tenant.
  tenant_id uuid NOT NULL,
  invitation_id uuid NOT NULL,
  request_id uuid NOT NULL,
  person_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'open'
    CONSTRAINT privacy_erasure_candidates_status_known
    CHECK (status IN ('open', 'scrubbed', 'not_subject')),
  resolved_by uuid,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, invitation_id, request_id),
  FOREIGN KEY (tenant_id, invitation_id) REFERENCES core.invitations (tenant_id, id),
  CONSTRAINT privacy_erasure_candidates_resolved CHECK (
    (status = 'open') = (resolved_by IS NULL) AND (resolved_by IS NULL) = (resolved_at IS NULL))
);
COMMENT ON TABLE core.privacy_erasure_candidates IS
  'Invitations an erasure could not match safely, for the privacy officer to review (task 46).';
COMMENT ON COLUMN core.privacy_erasure_candidates.tenant_id IS 'class=internal';
COMMENT ON COLUMN core.privacy_erasure_candidates.invitation_id IS 'class=internal';
COMMENT ON COLUMN core.privacy_erasure_candidates.request_id IS 'class=internal';
COMMENT ON COLUMN core.privacy_erasure_candidates.person_id IS 'class=internal';
COMMENT ON COLUMN core.privacy_erasure_candidates.status IS 'class=internal';
COMMENT ON COLUMN core.privacy_erasure_candidates.resolved_by IS 'class=internal';
COMMENT ON COLUMN core.privacy_erasure_candidates.resolved_at IS 'class=internal';
COMMENT ON COLUMN core.privacy_erasure_candidates.created_at IS 'class=internal';
CREATE INDEX privacy_erasure_candidates_request_idx
  ON core.privacy_erasure_candidates (tenant_id, request_id);

-- Append-only: an erasure record never changes; a candidate changes once,
-- from open to its resolution, with who and when.
CREATE FUNCTION core.guard_privacy_erasure_candidate() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP <> 'UPDATE' OR OLD.status <> 'open' OR NEW.status = 'open'
     OR (NEW.tenant_id, NEW.invitation_id, NEW.request_id, NEW.person_id, NEW.created_at)
        IS DISTINCT FROM (OLD.tenant_id, OLD.invitation_id, OLD.request_id, OLD.person_id,
                          OLD.created_at) THEN
    RAISE EXCEPTION 'core.candidate_change_invalid: a candidate is resolved once and never removed'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.guard_privacy_erasure_candidate() IS
  'Erasure candidates change once, from open to their resolution (task 46).';
REVOKE ALL ON FUNCTION core.guard_privacy_erasure_candidate() FROM PUBLIC;
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON core.privacy_erasures
  FOR EACH ROW EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON core.privacy_erasures
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER guard_change BEFORE UPDATE OR DELETE ON core.privacy_erasure_candidates
  FOR EACH ROW EXECUTE FUNCTION core.guard_privacy_erasure_candidate();
CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON core.privacy_erasure_candidates
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

ALTER TABLE core.privacy_erasures ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.privacy_erasures FORCE ROW LEVEL SECURITY;
ALTER TABLE core.privacy_erasure_candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.privacy_erasure_candidates FORCE ROW LEVEL SECURITY;
-- No app role reads or writes them: only the fn_core_identity definers.
CREATE POLICY erasures_fn_identity_select ON core.privacy_erasures FOR SELECT
  TO fn_core_identity USING (true);
CREATE POLICY erasures_fn_identity_insert ON core.privacy_erasures FOR INSERT
  TO fn_core_identity WITH CHECK (true);
CREATE POLICY candidates_fn_identity_select ON core.privacy_erasure_candidates FOR SELECT
  TO fn_core_identity USING (true);
CREATE POLICY candidates_fn_identity_insert ON core.privacy_erasure_candidates FOR INSERT
  TO fn_core_identity WITH CHECK (status = 'open');
CREATE POLICY candidates_fn_identity_resolve ON core.privacy_erasure_candidates FOR UPDATE
  TO fn_core_identity USING (status = 'open') WITH CHECK (status <> 'open');
GRANT SELECT, INSERT ON core.privacy_erasures TO fn_core_identity;
GRANT SELECT, INSERT ON core.privacy_erasure_candidates TO fn_core_identity;
GRANT UPDATE (status, resolved_by, resolved_at) ON core.privacy_erasure_candidates
  TO fn_core_identity;

CREATE FUNCTION core.person_record_for_privacy(p_person_id uuid, p_request_id uuid)
  RETURNS TABLE (
    status text,
    dek_id uuid,
    given_name_enc bytea,
    family_name_enc bytea,
    preferred_name_enc bytea,
    date_of_birth_enc bytea,
    email_enc bytea,
    phone_enc bytea,
    address_enc bytea,
    emergency_contact_enc bytea,
    nationality_code text,
    created_at timestamptz
  )
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF v_me IS NULL OR NOT core.holds_hq_permission(v_me, 'privacy.dsr.manage') THEN
    RAISE EXCEPTION 'core.permission_denied: only a privacy officer reads a person for an export'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_me = p_person_id OR NOT privacy.request_allows('export', p_person_id, p_request_id) THEN
    RAISE EXCEPTION 'core.privacy_request_not_allowing: no access request in progress for this person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY
    SELECT p.status, i.dek_id, i.given_name_enc, i.family_name_enc, i.preferred_name_enc,
           i.date_of_birth_enc, i.email_enc, i.phone_enc, i.address_enc, i.emergency_contact_enc,
           i.nationality_code, p.created_at
      FROM core.persons p
      JOIN core.person_pii i ON i.person_id = p.id
     WHERE p.id = p_person_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.person_not_found: no such person'
      USING ERRCODE = 'no_data_found';
  END IF;
  -- A sensitive read (D15): who read whose record, for which request.
  PERFORM core.write_identity_audit(app.hq_tenant_id(), 'data_access', 'core.person.read_for_privacy',
                                    'privacy.dsr_request', p_request_id, p_person_id,
                                    'privacy_export');
END
$fn$;
COMMENT ON FUNCTION core.person_record_for_privacy(uuid, uuid) IS
  'The encrypted person record for the export of an access request in progress; privacy officers only, audited (task 46).';

-- Whether an erasure may match the person's invitations by their address
-- (commit review of PR #91, cross-person match): only a verified address,
-- and only when no other person who is not erased holds the same verified
-- address (the same blind index and key version). Otherwise the address
-- invitations are left alone and listed on the plan as a manual step.
-- Runs only as its owner, inside the two functions below.
CREATE FUNCTION core.privacy_address_matchable(p_person_id uuid) RETURNS boolean
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (
    SELECT 1 FROM core.person_pii i
     WHERE i.person_id = p_person_id AND i.email_hmac IS NOT NULL
       AND i.email_verified_at IS NOT NULL
       AND NOT EXISTS (
             SELECT 1 FROM core.person_pii o
               JOIN core.persons q ON q.id = o.person_id
              WHERE o.person_id <> p_person_id AND o.email_hmac = i.email_hmac
                AND o.hmac_key_version = i.hmac_key_version
                AND o.email_verified_at IS NOT NULL AND q.status <> 'erased'));
COMMENT ON FUNCTION core.privacy_address_matchable(uuid) IS
  'Whether erasure may match invitations by the person''s address: verified and not shared (task 46).';

CREATE FUNCTION core.erase_person_identity(p_person_id uuid, p_request_id uuid)
  RETURNS TABLE (erased_dek_id uuid, address_matched boolean)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_status text;
  v_dek uuid;
  v_email_hmac bytea;
  v_email_key_version integer;
  v_revoked record;
  v_match_address boolean;
BEGIN
  IF v_me IS NULL OR NOT core.holds_hq_permission(v_me, 'privacy.dsr.manage') THEN
    RAISE EXCEPTION 'core.permission_denied: only a privacy officer erases a person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- An approved erasure of exactly this person, with a second approver and
  -- no legal hold (checked under the privacy holds lock, held to commit).
  IF v_me = p_person_id OR NOT privacy.request_allows('erase', p_person_id, p_request_id) THEN
    RAISE EXCEPTION 'core.privacy_request_not_allowing: no approved erasure for this person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.status INTO v_status FROM core.persons p WHERE p.id = p_person_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.person_not_found: no such person'
      USING ERRCODE = 'no_data_found';
  END IF;
  SELECT i.dek_id, i.email_hmac, i.hmac_key_version INTO v_dek, v_email_hmac, v_email_key_version
    FROM core.person_pii i WHERE i.person_id = p_person_id FOR UPDATE;
  -- The address branch only for a verified address no other living person
  -- holds (commit review of PR #91); read before the hashes are cleared.
  v_match_address := core.privacy_address_matchable(p_person_id);
  IF v_status <> 'erased' THEN
    -- A person who still holds a staff membership (active or suspended,
    -- not ended) is offboarded first (owner decision 2026-12-23). Checked
    -- only before the first erasure, so a resumed erasure always reaches
    -- the key step; core.erased_membership_guard() refuses any membership
    -- for an erased person, waiting on the person row lock held here.
    IF EXISTS (SELECT 1 FROM core.memberships m
                WHERE m.person_id = p_person_id AND m.status <> 'ended'
                  AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now())) THEN
      RAISE EXCEPTION 'core.person_has_memberships: offboard the person before erasure'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Recorded before any hash is cleared, in this transaction, so a resume
    -- reads the same answer and the officer can review what was not
    -- matched (commit review of PR #91).
    INSERT INTO core.privacy_erasures (tenant_id, request_id, person_id, address_matched)
    VALUES (app.hq_tenant_id(), p_request_id, p_person_id, v_match_address)
    ON CONFLICT DO NOTHING;
    IF NOT v_match_address AND v_email_hmac IS NOT NULL THEN
      INSERT INTO core.privacy_erasure_candidates (tenant_id, invitation_id, request_id, person_id)
      SELECT i.tenant_id, i.id, p_request_id, p_person_id
        FROM core.invitations i
       WHERE i.accepted_person_id IS NULL AND i.email_hmac = v_email_hmac
         AND i.email_hmac_key_version = v_email_key_version
      ON CONFLICT DO NOTHING;
    END IF;
    UPDATE core.persons
       SET status = 'erased', erased_at = pg_catalog.now(), identity_hmac = NULL,
           identity_hmac_key_version = NULL, row_version = row_version + 1,
           updated_at = pg_catalog.now()
     WHERE id = p_person_id;
    UPDATE core.person_pii
       -- No personal value survives (push review of PR #91): the plaintext
       -- nationality, the keyed hashes and the verified-email mark, and
       -- the ciphertexts too, although the key destruction already makes
       -- them unreadable.
       SET given_name_enc = NULL, family_name_enc = NULL, preferred_name_enc = NULL,
           date_of_birth_enc = NULL, email_enc = NULL, email_hmac = NULL,
           email_verified_at = NULL, phone_enc = NULL, phone_hmac = NULL, address_enc = NULL,
           emergency_contact_enc = NULL, nationality_code = NULL,
           row_version = row_version + 1,
           updated_at = pg_catalog.now()
     WHERE person_id = p_person_id;
    -- Every account of the person closes and its sessions end at once
    -- (security review of PR #91): status `closed` makes the sign-in guard
    -- refuse it (core.find_account() reports the status; the guard admits
    -- only `active`), and the token cut-off moves to now; the outbox events
    -- end the identity-provider sessions. core.erased_account_guard() keeps
    -- an erased person's account from ever becoming active again.
    UPDATE core.accounts
       SET status = 'closed',
           tokens_revoked_before = GREATEST(COALESCE(tokens_revoked_before, pg_catalog.now()),
                                            pg_catalog.now()),
           row_version = row_version + 1, updated_at = pg_catalog.now()
     WHERE person_id = p_person_id;
    -- The email blind index of every invitation of the person is a keyed
    -- hash the key destruction does not reach (D14; security reviews of
    -- PR #91): the ones they accepted and every one sent to their address
    -- (matched by the blind index and key version read before it is
    -- cleared, only for a verified address no other living person holds,
    -- and never a row another person accepted) get random bytes instead
    -- (the column is NOT NULL), so none can be matched to an address again;
    -- a pending one is revoked. When the address is not matched, the plan's
    -- `invitations` step stays for the privacy officer.
    -- A pending one is revoked first, each with its own audit event in its
    -- tenant, as every other revocation path writes (reason
    -- `subject_erased`, codes and IDs only, D12).
    FOR v_revoked IN
      UPDATE core.invitations i
         SET email_hmac = pg_catalog.sha256(pg_catalog.convert_to(
               pg_catalog.gen_random_uuid()::text || pg_catalog.clock_timestamp()::text, 'UTF8')),
             status = 'revoked', row_version = i.row_version + 1, updated_at = pg_catalog.now()
       WHERE i.status = 'pending'
         AND (i.accepted_person_id = p_person_id
              OR (v_match_address AND i.accepted_person_id IS NULL
                  AND i.email_hmac = v_email_hmac
                  AND i.email_hmac_key_version = v_email_key_version))
      RETURNING i.tenant_id, i.id
    LOOP
      PERFORM core.write_identity_audit(v_revoked.tenant_id, 'admin', 'core.invitation.revoked',
                                        'core.invitation', v_revoked.id, NULL, 'subject_erased');
    END LOOP;
    UPDATE core.invitations i
       SET email_hmac = pg_catalog.sha256(pg_catalog.convert_to(
             pg_catalog.gen_random_uuid()::text || pg_catalog.clock_timestamp()::text, 'UTF8')),
           row_version = i.row_version + 1, updated_at = pg_catalog.now()
     WHERE i.status <> 'pending'
       AND (i.accepted_person_id = p_person_id
            OR (v_match_address AND i.accepted_person_id IS NULL
                AND i.email_hmac = v_email_hmac
                AND i.email_hmac_key_version = v_email_key_version));
    -- Known limits, recorded in the decision log (2026-12-22, task 46):
    -- an invitation hashed under an older HMAC key version, or sent to an
    -- address the person used before, is not matched; the HMAC key
    -- rotation must re-hash or randomise invitation rows when it is built
    -- (the local key store has one key version today).
    PERFORM core.write_identity_audit(app.hq_tenant_id(), 'admin', 'core.person.erased',
                                      'privacy.dsr_request', p_request_id, p_person_id,
                                      'privacy_erasure');
  END IF;
  -- address_matched: true when this call matched the invitations to the
  -- person's address itself, so the plan's `invitations` step is done;
  -- false leaves that step to the officer (with the recorded candidates).
  -- Read from the erasure record, so a resume gets the same answer.
  erased_dek_id := v_dek;
  SELECT e.address_matched INTO address_matched FROM core.privacy_erasures e
   WHERE e.tenant_id = app.hq_tenant_id() AND e.request_id = p_request_id
     AND e.person_id = p_person_id;
  RETURN NEXT;
END
$fn$;
COMMENT ON FUNCTION core.erase_person_identity(uuid, uuid) IS
  'Erases a person''s identity record for an approved erasure request (status erased, keyed hashes cleared); returns the key id to destroy and whether the address invitations were matched (task 46).';

-- The invitations an erasure recorded for review (IDs and status only),
-- for privacy officers.
CREATE FUNCTION core.privacy_erasure_candidate_list(p_request_id uuid)
  RETURNS TABLE (
    tenant_id uuid,
    invitation_id uuid,
    status text,
    resolved_by uuid,
    resolved_at timestamptz,
    created_at timestamptz
  )
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
BEGIN
  IF v_me IS NULL OR NOT core.holds_hq_permission(v_me, 'privacy.dsr.manage') THEN
    RAISE EXCEPTION 'core.permission_denied: only a privacy officer reviews erasure invitations'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY
    SELECT c.tenant_id, c.invitation_id, c.status, c.resolved_by, c.resolved_at, c.created_at
      FROM core.privacy_erasure_candidates c
     WHERE c.request_id = p_request_id
     ORDER BY c.created_at, c.tenant_id, c.invitation_id;
END
$fn$;
COMMENT ON FUNCTION core.privacy_erasure_candidate_list(uuid) IS
  'The invitations an erasure recorded for review, IDs and status only; privacy officers (task 46).';

-- A privacy officer resolves one recorded invitation: `scrubbed` (it was
-- the subject's: its hash is replaced and, when pending, it is revoked
-- with an audit event in its tenant) or `not_subject` (left as it is).
-- Only for the approved erasure of that person with no legal hold, never
-- by the subject, once per candidate; audited on HQ.
CREATE FUNCTION core.resolve_privacy_erasure_candidate(p_request_id uuid, p_tenant_id uuid,
                                                       p_invitation_id uuid, p_resolution text)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_person uuid;
  v_status text;
  v_invitation_status text;
  v_accepted uuid;
BEGIN
  IF v_me IS NULL OR NOT core.holds_hq_permission(v_me, 'privacy.dsr.manage') THEN
    RAISE EXCEPTION 'core.permission_denied: only a privacy officer resolves erasure invitations'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_resolution IS NULL OR p_resolution NOT IN ('scrubbed', 'not_subject') THEN
    RAISE EXCEPTION 'core.candidate_resolution_invalid: scrubbed or not_subject'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT c.person_id, c.status INTO v_person, v_status
    FROM core.privacy_erasure_candidates c
   WHERE c.request_id = p_request_id AND c.tenant_id = p_tenant_id
     AND c.invitation_id = p_invitation_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'core.candidate_not_found: no such recorded invitation'
      USING ERRCODE = 'no_data_found';
  END IF;
  -- Lock it while open (the update policy sees open rows only): a
  -- concurrent resolution that won leaves nothing to lock.
  IF v_status = 'open' THEN
    PERFORM 1 FROM core.privacy_erasure_candidates c
      WHERE c.request_id = p_request_id AND c.tenant_id = p_tenant_id
        AND c.invitation_id = p_invitation_id
        FOR UPDATE;
    IF NOT FOUND THEN
      v_status := 'resolved';
    END IF;
  END IF;
  IF v_status <> 'open' THEN
    RAISE EXCEPTION 'core.candidate_resolved: the invitation was already resolved'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_me = v_person OR NOT privacy.request_allows('erase', v_person, p_request_id) THEN
    RAISE EXCEPTION 'core.privacy_request_not_allowing: no approved erasure for this person'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_resolution = 'scrubbed' THEN
    SELECT i.status, i.accepted_person_id INTO v_invitation_status, v_accepted
      FROM core.invitations i
     WHERE i.tenant_id = p_tenant_id AND i.id = p_invitation_id
       FOR UPDATE;
    -- Accepted since it was recorded: someone's account now; not scrubbed.
    IF v_accepted IS NOT NULL THEN
      RAISE EXCEPTION 'core.candidate_accepted: the invitation was accepted; mark it not_subject'
        USING ERRCODE = 'check_violation';
    END IF;
    UPDATE core.invitations i
       SET email_hmac = pg_catalog.sha256(pg_catalog.convert_to(
             pg_catalog.gen_random_uuid()::text || pg_catalog.clock_timestamp()::text, 'UTF8')),
           status = CASE WHEN i.status = 'pending' THEN 'revoked' ELSE i.status END,
           row_version = i.row_version + 1, updated_at = pg_catalog.now()
     WHERE i.tenant_id = p_tenant_id AND i.id = p_invitation_id;
    IF v_invitation_status = 'pending' THEN
      PERFORM core.write_identity_audit(p_tenant_id, 'admin', 'core.invitation.revoked',
                                        'core.invitation', p_invitation_id, NULL, 'subject_erased');
    END IF;
  END IF;
  UPDATE core.privacy_erasure_candidates c
     SET status = p_resolution, resolved_by = v_me, resolved_at = pg_catalog.now()
   WHERE c.request_id = p_request_id AND c.tenant_id = p_tenant_id
     AND c.invitation_id = p_invitation_id;
  PERFORM core.write_identity_audit(app.hq_tenant_id(), 'admin',
                                    'core.privacy_candidate.resolved', 'privacy.dsr_request',
                                    p_request_id, NULL, p_resolution);
END
$fn$;
COMMENT ON FUNCTION core.resolve_privacy_erasure_candidate(uuid, uuid, uuid, text) IS
  'A privacy officer resolves one invitation an erasure recorded: scrubbed or not_subject; audited (task 46).';

-- An erased person never signs in again (security review of PR #91).
-- core.find_account() is an existing definer of fn_core_identity and is
-- not replaced (decision log 2026-12-18 rule on fn_* functions): it returns
-- the account status, and the sign-in guard admits only `active`. Erasure
-- closes the accounts (above); this trigger refuses, for every writer, an
-- account that is active (inserted or set active again) for an erased
-- person. A definer owned by fn_core_identity, which reads core.persons.
CREATE FUNCTION core.erased_account_guard() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NEW.status = 'active' AND EXISTS (
       SELECT 1 FROM core.persons p WHERE p.id = NEW.person_id AND p.status = 'erased') THEN
    RAISE EXCEPTION 'core.person_erased: an erased person has no active account'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.erased_account_guard() IS
  'Refuses an active account for an erased person (task 46, security review of PR #91).';
REVOKE ALL ON FUNCTION core.erased_account_guard() FROM PUBLIC;
CREATE TRIGGER erased_account_guard BEFORE INSERT OR UPDATE ON core.accounts
  FOR EACH ROW EXECUTE FUNCTION core.erased_account_guard();

-- No membership for an erased person (security review of PR #91): a
-- membership written while an erasure runs waits on the erasure's person
-- row lock (FOR SHARE) and is then refused, so an erased person never gets
-- access back and a resumed erasure is never blocked. A definer owned by
-- fn_core_identity, which reads and locks core.persons.
CREATE FUNCTION core.erased_membership_guard() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_status text;
BEGIN
  IF NEW.status = 'ended' THEN
    RETURN NEW;
  END IF;
  -- Lock the person row whatever its status, so a running erasure is waited
  -- for and its committed status is read (a filter on the status would skip
  -- the lock).
  SELECT p.status INTO v_status FROM core.persons p WHERE p.id = NEW.person_id FOR SHARE;
  IF v_status = 'erased' THEN
    RAISE EXCEPTION 'core.person_erased: an erased person has no membership'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.erased_membership_guard() IS
  'Refuses a membership for an erased person (task 46, security review of PR #91).';
REVOKE ALL ON FUNCTION core.erased_membership_guard() FROM PUBLIC;
CREATE TRIGGER erased_membership_guard BEFORE INSERT OR UPDATE ON core.memberships
  FOR EACH ROW EXECUTE FUNCTION core.erased_membership_guard();

-- Their audit events, as the owner, on the HQ stream (codes and IDs only,
-- D12), like the other fn_core_identity events.
CREATE POLICY events_insert_privacy ON audit.events FOR INSERT TO fn_core_identity
  WITH CHECK ((tenant_id = app.hq_tenant_id()
               AND ((category = 'data_access' AND action = 'core.person.read_for_privacy')
                    OR (category = 'admin' AND action = 'core.person.erased')
                    OR (category = 'admin' AND action = 'core.privacy_candidate.resolved')))
              -- An invitation revoked by an erasure, in its own tenant.
              OR (category = 'admin' AND action = 'core.invitation.revoked'
                  AND reason_code = 'subject_erased' AND target_type = 'core.invitation'
                  AND subject_person_id IS NULL));

-- The columns and rows these functions use, for their owner only.
GRANT SELECT (id, status, created_at, row_version), UPDATE (status, erased_at, identity_hmac,
              identity_hmac_key_version, row_version, updated_at)
  ON core.persons TO fn_core_identity;
GRANT SELECT (preferred_name_enc, date_of_birth_enc, phone_enc, address_enc,
              emergency_contact_enc, nationality_code, email_hmac, hmac_key_version,
              email_verified_at, row_version),
      UPDATE (given_name_enc, family_name_enc, preferred_name_enc, date_of_birth_enc, email_enc,
              email_hmac, email_verified_at, phone_enc, phone_hmac, address_enc,
              emergency_contact_enc, nationality_code, row_version, updated_at)
  ON core.person_pii TO fn_core_identity;
GRANT SELECT (tenant_id, id, accepted_person_id, status, email_hmac, email_hmac_key_version,
              row_version),
      UPDATE (email_hmac, status, row_version, updated_at)
  ON core.invitations TO fn_core_identity;
-- Every invitation row: an erasure matches the person's address in any
-- tenant. It never leaves a pending invitation behind (revoked instead).
CREATE POLICY invitations_fn_identity_select ON core.invitations FOR SELECT TO fn_core_identity
  USING (true);
CREATE POLICY invitations_fn_identity_erase ON core.invitations FOR UPDATE TO fn_core_identity
  USING (true)
  WITH CHECK (status <> 'pending');
CREATE POLICY persons_fn_identity_select ON core.persons FOR SELECT TO fn_core_identity
  USING (true);
CREATE POLICY persons_fn_identity_erase ON core.persons FOR UPDATE TO fn_core_identity
  USING (true)
  WITH CHECK (status = 'erased' AND identity_hmac IS NULL);
CREATE POLICY person_pii_fn_identity_erase ON core.person_pii FOR UPDATE TO fn_core_identity
  USING (true)
  WITH CHECK (email_hmac IS NULL AND phone_hmac IS NULL AND nationality_code IS NULL
              AND given_name_enc IS NULL AND family_name_enc IS NULL
              AND preferred_name_enc IS NULL AND date_of_birth_enc IS NULL AND email_enc IS NULL
              AND phone_enc IS NULL AND address_enc IS NULL AND emergency_contact_enc IS NULL
              AND email_verified_at IS NULL);

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.person_record_for_privacy(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION core.erase_person_identity(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION core.privacy_address_matchable(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION core.privacy_erasure_candidate_list(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION core.resolve_privacy_erasure_candidate(uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.privacy_erasure_candidate_list(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION core.resolve_privacy_erasure_candidate(uuid, uuid, uuid, text) TO app_api;

GRANT EXECUTE ON FUNCTION core.person_record_for_privacy(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION core.erase_person_identity(uuid, uuid) TO app_api;

GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.person_record_for_privacy(uuid, uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.erase_person_identity(uuid, uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.privacy_address_matchable(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.privacy_erasure_candidate_list(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.resolve_privacy_erasure_candidate(uuid, uuid, uuid, text) OWNER TO fn_core_identity;
ALTER FUNCTION core.erased_account_guard() OWNER TO fn_core_identity;
ALTER FUNCTION core.erased_membership_guard() OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
