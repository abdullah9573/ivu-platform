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
--   returned so the API destroys the key last (crypto-
--   shredding of the encrypted record and the audit details). A second
--   call changes nothing and returns the same key id.
--
-- No caller may name another person's request: privacy checks that the
-- request is about exactly this person.
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: one insert policy on audit.events for fn_core_identity limited to the HQ stream and the two privacy actions (codes and IDs only, D12); no other statement touches the audit schema
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: two definers owned by the NOLOGIN fn_core_identity (D3), executable only by app_api as FUNCTION_GRANTS lists; the grants give that owner the columns and policies of the erasure step and of the export read, as the RLS manifest lists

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

CREATE FUNCTION core.erase_person_identity(p_person_id uuid, p_request_id uuid) RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_status text;
  v_dek uuid;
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
  SELECT i.dek_id INTO v_dek FROM core.person_pii i WHERE i.person_id = p_person_id FOR UPDATE;
  IF v_status <> 'erased' THEN
    UPDATE core.persons
       SET status = 'erased', erased_at = pg_catalog.now(), identity_hmac = NULL,
           identity_hmac_key_version = NULL, row_version = row_version + 1,
           updated_at = pg_catalog.now()
     WHERE id = p_person_id;
    UPDATE core.person_pii
       SET email_hmac = NULL, phone_hmac = NULL, email_verified_at = NULL,
           row_version = row_version + 1,
           updated_at = pg_catalog.now()
     WHERE person_id = p_person_id;
    PERFORM core.write_identity_audit(app.hq_tenant_id(), 'admin', 'core.person.erased',
                                      'privacy.dsr_request', p_request_id, p_person_id,
                                      'privacy_erasure');
  END IF;
  RETURN v_dek;
END
$fn$;
COMMENT ON FUNCTION core.erase_person_identity(uuid, uuid) IS
  'Erases a person''s identity record for an approved erasure request (status erased, keyed hashes cleared); returns the key id to destroy (task 46).';

-- Their audit events, as the owner, on the HQ stream (codes and IDs only,
-- D12), like the other fn_core_identity events.
CREATE POLICY events_insert_privacy ON audit.events FOR INSERT TO fn_core_identity
  WITH CHECK (tenant_id = app.hq_tenant_id()
              AND ((category = 'data_access' AND action = 'core.person.read_for_privacy')
                   OR (category = 'admin' AND action = 'core.person.erased')));

-- The columns and rows these functions use, for their owner only.
GRANT SELECT (id, status, created_at, row_version), UPDATE (status, erased_at, identity_hmac,
              identity_hmac_key_version, row_version, updated_at)
  ON core.persons TO fn_core_identity;
GRANT SELECT (preferred_name_enc, date_of_birth_enc, phone_enc, address_enc,
              emergency_contact_enc, nationality_code, row_version),
      UPDATE (email_hmac, phone_hmac, email_verified_at, row_version, updated_at)
  ON core.person_pii TO fn_core_identity;
CREATE POLICY persons_fn_identity_select ON core.persons FOR SELECT TO fn_core_identity
  USING (true);
CREATE POLICY persons_fn_identity_erase ON core.persons FOR UPDATE TO fn_core_identity
  USING (true)
  WITH CHECK (status = 'erased' AND identity_hmac IS NULL);
CREATE POLICY person_pii_fn_identity_erase ON core.person_pii FOR UPDATE TO fn_core_identity
  USING (true)
  WITH CHECK (email_hmac IS NULL AND phone_hmac IS NULL);

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.person_record_for_privacy(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION core.erase_person_identity(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.person_record_for_privacy(uuid, uuid) TO app_api;
GRANT EXECUTE ON FUNCTION core.erase_person_identity(uuid, uuid) TO app_api;

GRANT CREATE ON SCHEMA core TO fn_core_identity;
ALTER FUNCTION core.person_record_for_privacy(uuid, uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.erase_person_identity(uuid, uuid) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity;
