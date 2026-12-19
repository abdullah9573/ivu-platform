-- Persons, personal data, accounts, sessions and service principals
-- (database design D2, D3, D14; data model 2.2, 2.19.3, 2.19.10, 4.1, 4.2;
-- threat model IDN-4, IDN-12, PG-6, PG-10, TOP-3; Milestone 0 task 12).
--
-- core.persons             Pn: one row per human being, no names.
-- core.person_pii          Pn: the one record of a person's personal data,
--                          encrypted per person (key store, D14) with keyed
--                          HMAC blind indexes for email and phone.
-- core.accounts            Pn: the Keycloak identity (issuer, subject) of a
--                          person, its status and its token cut-off.
-- core.person_tenant_links Pn, scope-defining: which tenants may read a
--                          person's personal data (D14). Written only by
--                          core.apply_person_link() (fn_core_person_links).
-- core.session_revocations G: the Keycloak session (sid) denylist.
-- core.service_principals  G: services and jobs that call the API (4.1).
--
-- No app role writes any of these tables: every write goes through a
-- SECURITY DEFINER function of the next migrations. The encryption keys and
-- the blind-index HMAC key never enter the database (threat model PG-10):
-- the API encrypts and hashes through the key-store interface and stores
-- only ciphertext envelopes and 32-byte HMACs.

CREATE TABLE core.persons (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  -- HMAC-SHA-256 of the identity attributes, for duplicate detection (D14);
  -- NULL after erasure. Not unique: duplicates are flagged, not refused.
  identity_hmac bytea CONSTRAINT persons_identity_hmac_size CHECK (pg_catalog.length(identity_hmac) = 32),
  -- Squawk: a key version is a small counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  identity_hmac_key_version integer
    CONSTRAINT persons_identity_key_version_positive CHECK (identity_hmac_key_version >= 1),
  status text NOT NULL DEFAULT 'active'
    CONSTRAINT persons_status_known CHECK (status IN ('active', 'deceased', 'erased')),
  erased_at timestamptz,
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1 CONSTRAINT persons_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT persons_identity_pair
    CHECK ((identity_hmac IS NULL) = (identity_hmac_key_version IS NULL)),
  -- Erasure clears the keyed hash (D14).
  CONSTRAINT persons_erased CHECK (
    (status = 'erased') = (erased_at IS NOT NULL)
    AND (status <> 'erased' OR identity_hmac IS NULL))
);
COMMENT ON TABLE core.persons IS
  'One row per human being, no names (D14). Written only by fn_core_memberships functions.';
COMMENT ON COLUMN core.persons.id IS 'class=internal';
COMMENT ON COLUMN core.persons.identity_hmac IS 'class=confidential; keyed HMAC, key outside the database';
COMMENT ON COLUMN core.persons.identity_hmac_key_version IS 'class=internal';
COMMENT ON COLUMN core.persons.status IS 'class=internal';
COMMENT ON COLUMN core.persons.erased_at IS 'class=internal';
COMMENT ON COLUMN core.persons.row_version IS 'class=internal';
COMMENT ON COLUMN core.persons.created_at IS 'class=internal';
COMMENT ON COLUMN core.persons.updated_at IS 'class=internal';
CREATE INDEX persons_identity_hmac_idx ON core.persons (identity_hmac);

CREATE TABLE core.person_pii (
  person_id uuid PRIMARY KEY REFERENCES core.persons (id),
  -- The person's data key in the key store; the key itself never enters
  -- this database (D14).
  dek_id uuid NOT NULL,
  given_name_enc bytea,
  family_name_enc bytea,
  preferred_name_enc bytea,
  date_of_birth_enc bytea,
  email_enc bytea,
  email_hmac bytea CONSTRAINT person_pii_email_hmac_size CHECK (pg_catalog.length(email_hmac) = 32),
  -- When the email was proven to belong to the person: set only from the
  -- identity provider's verified email claim at registration (IDN-3). An
  -- email typed in by an administrator stays unverified and can never
  -- accept an invitation (review S3, D5; decision log 2026-12-19).
  email_verified_at timestamptz,
  phone_enc bytea,
  phone_hmac bytea CONSTRAINT person_pii_phone_hmac_size CHECK (pg_catalog.length(phone_hmac) = 32),
  address_enc bytea,
  emergency_contact_enc bytea,
  nationality_code text CONSTRAINT person_pii_nationality_format CHECK (nationality_code ~ '^[A-Z]{2}$'),
  -- Squawk: a key version is a small counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  hmac_key_version integer NOT NULL CONSTRAINT person_pii_key_version_positive CHECK (hmac_key_version >= 1),
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1 CONSTRAINT person_pii_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Every *_enc column holds the key-store envelope ('IVE' + version 1,
  -- 12-byte nonce, ciphertext and 16-byte tag), never plaintext (D14, as
  -- for audit details, decision log 2026-12-18).
  CONSTRAINT person_pii_given_name_envelope CHECK (
    pg_catalog.substr(given_name_enc, 1, 4) = '\x49564501'::bytea AND pg_catalog.length(given_name_enc) BETWEEN 32 AND 4096),
  CONSTRAINT person_pii_family_name_envelope CHECK (
    pg_catalog.substr(family_name_enc, 1, 4) = '\x49564501'::bytea AND pg_catalog.length(family_name_enc) BETWEEN 32 AND 4096),
  CONSTRAINT person_pii_preferred_name_envelope CHECK (
    pg_catalog.substr(preferred_name_enc, 1, 4) = '\x49564501'::bytea AND pg_catalog.length(preferred_name_enc) BETWEEN 32 AND 4096),
  CONSTRAINT person_pii_date_of_birth_envelope CHECK (
    pg_catalog.substr(date_of_birth_enc, 1, 4) = '\x49564501'::bytea AND pg_catalog.length(date_of_birth_enc) BETWEEN 32 AND 4096),
  CONSTRAINT person_pii_email_envelope CHECK (
    pg_catalog.substr(email_enc, 1, 4) = '\x49564501'::bytea AND pg_catalog.length(email_enc) BETWEEN 32 AND 4096),
  CONSTRAINT person_pii_phone_envelope CHECK (
    pg_catalog.substr(phone_enc, 1, 4) = '\x49564501'::bytea AND pg_catalog.length(phone_enc) BETWEEN 32 AND 4096),
  CONSTRAINT person_pii_address_envelope CHECK (
    pg_catalog.substr(address_enc, 1, 4) = '\x49564501'::bytea AND pg_catalog.length(address_enc) BETWEEN 32 AND 8192),
  CONSTRAINT person_pii_emergency_contact_envelope CHECK (
    pg_catalog.substr(emergency_contact_enc, 1, 4) = '\x49564501'::bytea AND pg_catalog.length(emergency_contact_enc) BETWEEN 32 AND 8192),
  -- A blind index only next to its encrypted value.
  CONSTRAINT person_pii_email_pair CHECK (email_hmac IS NULL OR email_enc IS NOT NULL),
  CONSTRAINT person_pii_verified_needs_email CHECK (email_verified_at IS NULL OR email_hmac IS NOT NULL),
  CONSTRAINT person_pii_phone_pair CHECK (phone_hmac IS NULL OR phone_enc IS NOT NULL)
);
COMMENT ON TABLE core.person_pii IS
  'The one record of a person''s personal data, encrypted per person (D14).';
COMMENT ON COLUMN core.person_pii.person_id IS 'class=internal';
COMMENT ON COLUMN core.person_pii.dek_id IS 'class=internal';
COMMENT ON COLUMN core.person_pii.given_name_enc IS 'class=pii; ciphertext under the person key';
COMMENT ON COLUMN core.person_pii.family_name_enc IS 'class=pii; ciphertext under the person key';
COMMENT ON COLUMN core.person_pii.preferred_name_enc IS 'class=pii; ciphertext under the person key';
COMMENT ON COLUMN core.person_pii.date_of_birth_enc IS 'class=pii; ciphertext under the person key';
COMMENT ON COLUMN core.person_pii.email_enc IS 'class=pii; ciphertext under the person key';
COMMENT ON COLUMN core.person_pii.email_hmac IS 'class=confidential; keyed HMAC blind index, key outside the database';
COMMENT ON COLUMN core.person_pii.email_verified_at IS 'class=internal';
COMMENT ON COLUMN core.person_pii.phone_enc IS 'class=pii; ciphertext under the person key';
COMMENT ON COLUMN core.person_pii.phone_hmac IS 'class=confidential; keyed HMAC blind index, key outside the database';
COMMENT ON COLUMN core.person_pii.address_enc IS 'class=pii; ciphertext under the person key';
COMMENT ON COLUMN core.person_pii.emergency_contact_enc IS 'class=pii; ciphertext under the person key';
COMMENT ON COLUMN core.person_pii.nationality_code IS 'class=pii';
COMMENT ON COLUMN core.person_pii.hmac_key_version IS 'class=internal';
COMMENT ON COLUMN core.person_pii.row_version IS 'class=internal';
COMMENT ON COLUMN core.person_pii.created_at IS 'class=internal';
COMMENT ON COLUMN core.person_pii.updated_at IS 'class=internal';
CREATE INDEX person_pii_email_hmac_idx ON core.person_pii (email_hmac);
CREATE INDEX person_pii_phone_hmac_idx ON core.person_pii (phone_hmac);

CREATE TABLE core.accounts (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  person_id uuid NOT NULL REFERENCES core.persons (id),
  -- `sub` is unique only per issuer (realm), so the key is the pair (4.2).
  idp_issuer text NOT NULL CONSTRAINT accounts_issuer_format CHECK (idp_issuer ~ '^https?://[^[:space:][:cntrl:]]{1,250}$'),
  idp_subject text NOT NULL CONSTRAINT accounts_subject_format CHECK (idp_subject ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  status text NOT NULL DEFAULT 'active'
    CONSTRAINT accounts_status_known CHECK (status IN ('active', 'locked', 'closed')),
  -- Per-account cut-off (decision log 2026-12-17, threat model IDN-4):
  -- every token issued before it is refused.
  tokens_revoked_before timestamptz,
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1 CONSTRAINT accounts_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT accounts_identity UNIQUE (idp_issuer, idp_subject)
);
COMMENT ON TABLE core.accounts IS
  'Keycloak identities of a person (4.2). Status and cut-off read on every request (IDN-4).';
COMMENT ON COLUMN core.accounts.id IS 'class=internal';
COMMENT ON COLUMN core.accounts.person_id IS 'class=internal';
COMMENT ON COLUMN core.accounts.idp_issuer IS 'class=internal';
COMMENT ON COLUMN core.accounts.idp_subject IS 'class=internal';
COMMENT ON COLUMN core.accounts.status IS 'class=internal';
COMMENT ON COLUMN core.accounts.tokens_revoked_before IS 'class=internal';
COMMENT ON COLUMN core.accounts.row_version IS 'class=internal';
COMMENT ON COLUMN core.accounts.created_at IS 'class=internal';
COMMENT ON COLUMN core.accounts.updated_at IS 'class=internal';
CREATE INDEX accounts_person_idx ON core.accounts (person_id);

CREATE TABLE core.person_tenant_links (
  tenant_id uuid NOT NULL REFERENCES core.tenants (id),
  person_id uuid NOT NULL REFERENCES core.persons (id),
  reason text NOT NULL
    CONSTRAINT person_tenant_links_reason_known
    CHECK (reason IN ('staff', 'student', 'applicant', 'guardian')),
  -- The membership (staff) or source row (student, applicant) behind the link.
  source_ref_id uuid NOT NULL,
  -- The source outbox event (student, applicant); NULL for staff, whose
  -- links are written in the membership's own transaction.
  source_event_id uuid CONSTRAINT person_tenant_links_one_per_event UNIQUE,
  valid_from timestamptz NOT NULL,
  valid_to timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, person_id, reason, valid_from),
  CONSTRAINT person_tenant_links_valid_range CHECK (valid_to IS NULL OR valid_to > valid_from),
  CONSTRAINT person_tenant_links_event_by_reason
    CHECK ((reason = 'staff') = (source_event_id IS NULL))
);
COMMENT ON TABLE core.person_tenant_links IS
  'Personal-data scope (D14), a projection. Scope-defining: written only by core.apply_person_link().';
COMMENT ON COLUMN core.person_tenant_links.tenant_id IS 'class=internal';
COMMENT ON COLUMN core.person_tenant_links.person_id IS 'class=internal';
COMMENT ON COLUMN core.person_tenant_links.reason IS 'class=internal';
COMMENT ON COLUMN core.person_tenant_links.source_ref_id IS 'class=internal';
COMMENT ON COLUMN core.person_tenant_links.source_event_id IS 'class=internal';
COMMENT ON COLUMN core.person_tenant_links.valid_from IS 'class=internal';
COMMENT ON COLUMN core.person_tenant_links.valid_to IS 'class=internal';
COMMENT ON COLUMN core.person_tenant_links.created_at IS 'class=internal';
CREATE INDEX person_tenant_links_person_idx ON core.person_tenant_links (person_id);
CREATE INDEX person_tenant_links_source_idx ON core.person_tenant_links (source_ref_id);

-- The Keycloak session denylist (decision log 2026-12-17, IDN-4). Rows are
-- kept until the session could no longer be alive; the purge job comes with
-- the worker. No personal data: an issuer URL and an opaque session id.
CREATE TABLE core.session_revocations (
  idp_issuer text NOT NULL CONSTRAINT session_revocations_issuer_format CHECK (idp_issuer ~ '^https?://[^[:space:][:cntrl:]]{1,250}$'),
  session_id text NOT NULL CONSTRAINT session_revocations_session_format CHECK (session_id ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  revoked_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (idp_issuer, session_id),
  CONSTRAINT session_revocations_expiry CHECK (expires_at > revoked_at)
);
COMMENT ON TABLE core.session_revocations IS
  'Revoked Keycloak sessions (sid denylist, IDN-4). Written only by fn_core_identity functions.';
COMMENT ON COLUMN core.session_revocations.idp_issuer IS 'class=internal';
COMMENT ON COLUMN core.session_revocations.session_id IS 'class=internal';
COMMENT ON COLUMN core.session_revocations.revoked_at IS 'class=internal';
COMMENT ON COLUMN core.session_revocations.expires_at IS 'class=internal';
COMMENT ON COLUMN core.session_revocations.created_at IS 'class=internal';

CREATE TABLE core.service_principals (
  id uuid PRIMARY KEY DEFAULT app.uuidv7(),
  code text NOT NULL CONSTRAINT service_principals_code_format CHECK (code ~ '^[a-z][a-z0-9_-]{0,63}$'),
  kind text NOT NULL CONSTRAINT service_principals_kind_known CHECK (kind IN ('service', 'agent_runtime', 'job')),
  db_role text CONSTRAINT service_principals_db_role_format CHECK (db_role ~ '^app_[a-z_]{1,60}$'),
  owner_team text NOT NULL CONSTRAINT service_principals_owner_format CHECK (owner_team ~ '^[a-z][a-z0-9_-]{0,63}$'),
  status text NOT NULL DEFAULT 'active'
    CONSTRAINT service_principals_status_known CHECK (status IN ('active', 'disabled')),
  -- The Keycloak client (`azp`) of the service. The token verifier already
  -- pins the issuer, so the client id alone identifies the service.
  idp_client_id text CONSTRAINT service_principals_client_format CHECK (idp_client_id ~ '^[a-z][a-z0-9_-]{0,63}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT service_principals_code_unique UNIQUE (code),
  CONSTRAINT service_principals_client_unique UNIQUE (idp_client_id)
);
COMMENT ON TABLE core.service_principals IS
  'Services, agent runtimes and jobs (4.1): the audit actor of non-person callers.';
COMMENT ON COLUMN core.service_principals.id IS 'class=internal';
COMMENT ON COLUMN core.service_principals.code IS 'class=internal';
COMMENT ON COLUMN core.service_principals.kind IS 'class=internal';
COMMENT ON COLUMN core.service_principals.db_role IS 'class=internal';
COMMENT ON COLUMN core.service_principals.owner_team IS 'class=internal';
COMMENT ON COLUMN core.service_principals.status IS 'class=internal';
COMMENT ON COLUMN core.service_principals.idp_client_id IS 'class=internal';
COMMENT ON COLUMN core.service_principals.created_at IS 'class=internal';
COMMENT ON COLUMN core.service_principals.updated_at IS 'class=internal';

-- The worker client of the realm (docker/keycloak/realm-ivu.json). A fixed
-- id, so every cell names the same service in its audit events.
INSERT INTO core.service_principals (id, code, kind, db_role, owner_team, status, idp_client_id)
VALUES ('019b2a00-0000-7000-8000-0000000000a1', 'worker', 'service', 'app_worker', 'platform',
        'active', 'ivu-worker');

-- ---------------------------------------------------------------------------
-- Row-level security (kind Pn, D2; data model 2.19.10)
-- ---------------------------------------------------------------------------

ALTER TABLE core.persons ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.persons FORCE ROW LEVEL SECURITY;
ALTER TABLE core.person_pii ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.person_pii FORCE ROW LEVEL SECURITY;
ALTER TABLE core.accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.accounts FORCE ROW LEVEL SECURITY;
ALTER TABLE core.person_tenant_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.person_tenant_links FORCE ROW LEVEL SECURITY;

-- A person is visible to themselves, to staff of a tenant with a current
-- link to them, and to the HQ pool with all-tenant scope (2.19.10). The
-- link subquery runs under the caller's own policy on the link table.
CREATE POLICY persons_select ON core.persons FOR SELECT TO app_api
  USING (
    id = (SELECT app.person_id())
    OR id IN (SELECT l.person_id FROM core.person_tenant_links l
               WHERE l.tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
                 AND l.valid_from <= now()
                 AND (l.valid_to IS NULL OR l.valid_to > now())));
CREATE POLICY persons_hq_select ON core.persons FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY persons_fn_insert ON core.persons FOR INSERT TO fn_core_memberships
  WITH CHECK (true);

CREATE POLICY person_pii_select ON core.person_pii FOR SELECT TO app_api
  USING (
    person_id = (SELECT app.person_id())
    OR person_id IN (SELECT l.person_id FROM core.person_tenant_links l
                      WHERE l.tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
                        AND l.valid_from <= now()
                        AND (l.valid_to IS NULL OR l.valid_to > now())));
CREATE POLICY person_pii_hq_select ON core.person_pii FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
-- core.accept_invitation() compares the invitee's verified email blind
-- index; it reads only those columns (column grant below).
CREATE POLICY person_pii_fn_select ON core.person_pii FOR SELECT TO fn_core_memberships
  USING (true);
CREATE POLICY person_pii_fn_insert ON core.person_pii FOR INSERT TO fn_core_memberships
  WITH CHECK (true);

-- An account is visible to its own person and to the HQ pool. The sign-in
-- guard reads accounts through core.find_account() (fn_core_identity),
-- before any person context exists.
CREATE POLICY accounts_select ON core.accounts FOR SELECT TO app_api
  USING (person_id = (SELECT app.person_id()));
CREATE POLICY accounts_hq_select ON core.accounts FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY accounts_fn_insert ON core.accounts FOR INSERT TO fn_core_memberships
  WITH CHECK (true);
CREATE POLICY accounts_fn_identity_select ON core.accounts FOR SELECT TO fn_core_identity
  USING (true);
CREATE POLICY accounts_fn_identity_update ON core.accounts FOR UPDATE TO fn_core_identity
  USING (true) WITH CHECK (true);

-- Links of the caller's tenants, and the caller's own links.
CREATE POLICY person_tenant_links_select ON core.person_tenant_links FOR SELECT TO app_api
  USING (
    tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
    OR person_id = (SELECT app.person_id()));
CREATE POLICY person_tenant_links_hq_select ON core.person_tenant_links FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY person_tenant_links_fn_select ON core.person_tenant_links FOR SELECT
  TO fn_core_person_links, fn_core_identity
  USING (true);
CREATE POLICY person_tenant_links_fn_insert ON core.person_tenant_links FOR INSERT
  TO fn_core_person_links
  WITH CHECK (true);
CREATE POLICY person_tenant_links_fn_update ON core.person_tenant_links FOR UPDATE
  TO fn_core_person_links
  USING (true) WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts)
-- ---------------------------------------------------------------------------

-- migration-safety: allow GRANT -- reason: exact grants of the RLS manifest; app roles read, only the fn_core_* owners write (D3, D14)
GRANT USAGE ON SCHEMA core TO fn_core_memberships, fn_core_person_links, fn_core_grants,
  fn_core_identity;
GRANT SELECT ON core.persons, core.person_pii, core.accounts, core.person_tenant_links
  TO app_api, app_api_hq;
GRANT INSERT ON core.persons, core.person_pii, core.accounts TO fn_core_memberships;
GRANT SELECT (person_id, email_hmac, email_verified_at, hmac_key_version) ON core.person_pii
  TO fn_core_memberships;
GRANT SELECT ON core.accounts TO fn_core_identity;
GRANT UPDATE (status, tokens_revoked_before, row_version, updated_at) ON core.accounts
  TO fn_core_identity;
GRANT SELECT, INSERT ON core.person_tenant_links TO fn_core_person_links;
-- A link is only ever closed: valid_to is the one column it updates.
GRANT UPDATE (valid_to) ON core.person_tenant_links TO fn_core_person_links;
GRANT SELECT ON core.person_tenant_links TO fn_core_identity;
GRANT SELECT, INSERT ON core.session_revocations TO fn_core_identity;
GRANT SELECT ON core.service_principals TO fn_core_identity;
