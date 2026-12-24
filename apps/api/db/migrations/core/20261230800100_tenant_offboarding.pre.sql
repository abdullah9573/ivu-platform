-- Tenant offboarding of an exited franchise (Milestone 1 task 52, go-live
-- gate (e); SRS TEN-09 "revoke identities, keys, integrations and domains;
-- preserve authoritative student records and legally required audit
-- evidence; securely delete eligible local copies; the termination
-- checklist and deletion/retention evidence are independently reviewed";
-- tasks 46, 51, 57, 65; database design D3, D9, D12, D14).
--
-- Once a franchise is `exited` (task 51), an HQ holder of
-- `core.tenant.offboard` (hq_network_admin, a standard grant only) works
-- one offboarding checklist per franchise:
--
--   core.tenant_offboardings          kind T: the checklist. Each step is
--                                     stamped once by the person who ran
--                                     it, only when done (the guard asks
--                                     the read functions below); it is
--                                     submitted once every step is done,
--                                     and closed only by an independent
--                                     reviewer (`core.offboarding.review`,
--                                     security_auditor) who ran no step,
--                                     requested no export and approved
--                                     none.
--   core.tenant_offboarding_evidence  kind T, append-only: what each step
--                                     revoked, disabled, deleted, exported
--                                     or kept, with counts and the basis
--                                     code of what is kept (codes only).
--   core.tenant_offboarding_packages  kind T: the export package of the
--                                     franchise's own operational data,
--                                     stored once when the approved export
--                                     is released (task 57 path).
--   core.tenant_offboarding_export_links  kind T: five-minute, single-use
--                                     download links for the export's
--                                     recipient only, stored as SHA-256.
--
-- The export goes only through core.data_exports (task 57: a second person
-- approves, sizes are capped, every step audited). Three new columns name
-- the recipient HQ verified (a person whose membership of the franchise
-- this exit ended) and the lawful basis of any student personal data in it;
-- a CHECK refuses the approval and the release of an offboarding export
-- without a recipient, or with personal data and no lawful basis. The
-- recipient's access is the export itself: links are issued to them only
-- while the export is ready and for 7 days after its release, so the
-- access ends with the export; no role grant is made (no role holds
-- `core.data_export.download`, task 65).
--
-- New definers, each owned by the role that already reads those rows:
--   core.offboarding_franchise_of(tenant) (fn_core_tenancy): the exited
--     franchise a tenant belongs to (the franchise or one of its centres).
--   core.caller_may_offboard_tenant(tenant) (fn_core_identity): the caller
--     holds `core.tenant.offboard` on HQ through a standard grant, has the
--     tenant in scope, and it belongs to an exited franchise.
--   core.caller_may_review_offboarding() (fn_core_identity): the caller
--     holds `core.offboarding.review` on HQ through a standard grant.
--   core.offboarding_tenants(tenant) (fn_core_tenancy): the exited
--     franchise and its centres, for the offboarding caller only.
--   core.offboarding_live_access(tenant) (fn_core_memberships): live
--     memberships, approved grants and pending invitations left there.
--   core.request_offboarding_export(...) (fn_core_identity): asks for the
--     export through core.request_data_export() and names the recipient
--     and lawful basis in the same transaction.
--   core.issue_offboarding_export_link(export, token hash) and
--   core.take_offboarding_export(export, token hash) (fn_core_identity):
--     the recipient's link (at most 10 per export in 24 hours) and
--     single-use download.
--   core.offboarding_recipient_ok(tenant, person) (fn_core_memberships):
--     a staff member or owner whose membership the exit ended.
--   core.offboarding_export_lawful(tenant) (fn_core_identity): the caller
--     holds an approved export with personal data under a lawful basis;
--     the module readers give per-record rows only then.
--   core.offboarding_export_details(export) (fn_core_identity): the
--     recipient, basis and size, for the requester or a second approver.
--   core.purge_offboarding_packages(limit) (fn_core_identity, worker):
--     clears the package bytes 7 days after the release.
--   core.refuse_offboarded_resource() (fn_core_tenancy, row trigger on
--     franchise.tenant_domains and finance.provider_accounts): no new or
--     newly verified domain and no new provider account under an ended
--     franchise; core.refuse_exited_checkout() (row trigger on
--     finance.checkout_sessions): no new checkout under an exited franchise.
--   core.offboarded_pending_tenants() and core.offboarding_set_of(tenant)
--     (fn_core_tenancy): the pending deferred lead deletion and its holds
--     check.
--   core.freeze_export_recipient() (row trigger on core.data_exports): the
--     recipient and lawful basis are set once while requested.
--
-- Squawk: row counts and row versions are small bounded integers, not keys.
-- squawk-ignore-file prefer-bigint-over-int
--
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO, AUDIT_SCHEMA -- reason: definers owned by the NOLOGIN fn_core_tenancy, fn_core_identity and fn_core_memberships (D3), executable only as FUNCTION_GRANTS lists; exact grants of the RLS manifest entries; nothing writes the audit schema here, but the gate reads the guard triggers' clauses of a file whose functions set search_path as unqualified DML

-- ---------------------------------------------------------------------------
-- 1. Who may offboard, and which tenants
-- ---------------------------------------------------------------------------

CREATE FUNCTION core.offboarding_franchise_of(p_tenant_id uuid)
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT f.id FROM core.tenants f
            JOIN core.tenant_closure c ON c.ancestor_id = f.id
            JOIN core.tenants t ON t.id = c.descendant_id
           WHERE c.descendant_id = p_tenant_id
             AND f.type = 'franchise' AND f.status = 'exited'
             AND (t.id = f.id OR t.type = 'centre')
           LIMIT 1);
COMMENT ON FUNCTION core.offboarding_franchise_of(uuid) IS
  'The exited franchise a tenant is or belongs to as a centre, else NULL (task 52).';

CREATE FUNCTION core.caller_may_offboard_tenant(p_tenant_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN p_tenant_id IS NOT NULL
    AND app.person_id() IS NOT NULL
    AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[])
    AND p_tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
    AND core.offboarding_franchise_of(p_tenant_id) IS NOT NULL
    AND core.holds_standard_permission(app.person_id(), app.hq_tenant_id(),
                                       'core.tenant.offboard');
COMMENT ON FUNCTION core.caller_may_offboard_tenant(uuid) IS
  'Whether the caller may offboard the tenant: core.tenant.offboard on HQ (standard grant), the tenant in scope and part of an exited franchise (task 52).';

CREATE FUNCTION core.caller_may_review_offboarding()
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN app.person_id() IS NOT NULL
    AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[])
    AND core.holds_standard_permission(app.person_id(), app.hq_tenant_id(),
                                       'core.offboarding.review');
COMMENT ON FUNCTION core.caller_may_review_offboarding() IS
  'Whether the caller holds core.offboarding.review on HQ through a standard grant (TEN-09; task 52).';

CREATE FUNCTION core.offboarding_tenants(p_tenant_id uuid)
  RETURNS uuid[]
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_franchise uuid := core.offboarding_franchise_of(p_tenant_id);
BEGIN
  IF v_franchise IS NULL OR v_franchise <> p_tenant_id
     OR NOT core.caller_may_offboard_tenant(p_tenant_id) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not offboard this tenant'
      USING ERRCODE = '42501';
  END IF;
  RETURN core.exit_tenants(p_tenant_id);
END
$fn$;
COMMENT ON FUNCTION core.offboarding_tenants(uuid) IS
  'The exited franchise and its centres, for the offboarding caller only (task 52).';

CREATE FUNCTION core.offboarding_live_access(p_tenant_id uuid)
  RETURNS bigint
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_tenants uuid[];
BEGIN
  IF NOT core.caller_may_offboard_tenant(p_tenant_id) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not offboard this tenant'
      USING ERRCODE = '42501';
  END IF;
  v_tenants := core.exit_tenants(core.offboarding_franchise_of(p_tenant_id));
  RETURN (SELECT count(*) FROM core.memberships m
           WHERE m.tenant_id = ANY (v_tenants) AND m.status <> 'ended'
             AND (m.valid_to IS NULL OR m.valid_to > pg_catalog.now()))
       + (SELECT count(*) FROM core.role_grants g
           WHERE g.tenant_id = ANY (v_tenants) AND g.status = 'approved'
             AND (g.valid_to IS NULL OR g.valid_to > pg_catalog.now()))
       + (SELECT count(*) FROM core.invitations i
           WHERE i.tenant_id = ANY (v_tenants) AND i.status = 'pending');
END
$fn$;
COMMENT ON FUNCTION core.offboarding_live_access(uuid) IS
  'How many live memberships, approved grants and pending invitations an exited franchise and its centres still have (task 52).';

-- ---------------------------------------------------------------------------
-- 2. The export: recipient and lawful basis on core.data_exports
-- ---------------------------------------------------------------------------

ALTER TABLE core.data_exports
  ADD COLUMN recipient_person_id uuid,
  ADD COLUMN lawful_basis text
    CONSTRAINT data_exports_lawful_basis_known
    CHECK (lawful_basis IN ('data_processing_agreement', 'exit_agreement')),
  ADD COLUMN lawful_basis_ref text
    CONSTRAINT data_exports_lawful_basis_ref_format
    CHECK (lawful_basis_ref ~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$');
-- The recipient is a person; the reference is added NOT VALID (no long
-- lock) and validated after the deploy (20261230800110), as the
-- curriculum's program subjects are (20261222160000).
ALTER TABLE core.data_exports
  ADD CONSTRAINT data_exports_recipient_fk FOREIGN KEY (recipient_person_id)
    REFERENCES core.persons (id) NOT VALID;
COMMENT ON COLUMN core.data_exports.recipient_person_id IS 'class=internal';
COMMENT ON COLUMN core.data_exports.lawful_basis IS 'class=internal';
COMMENT ON COLUMN core.data_exports.lawful_basis_ref IS 'class=internal';
-- An offboarding export is approved and released only with the recipient
-- HQ verified, and with student personal data only under a recorded lawful
-- basis (TEN-09; task 52 "Done when"). A basis always comes with its
-- reference.
-- Added NOT VALID (every new and changed row is checked at once); the
-- post-deploy half (20261230800110) validates the existing rows, which all
-- pass (no row has a lawful basis, and no offboarding export exists yet).
ALTER TABLE core.data_exports
  ADD CONSTRAINT data_exports_lawful_basis_pair
    CHECK ((lawful_basis IS NULL) = (lawful_basis_ref IS NULL)) NOT VALID;
ALTER TABLE core.data_exports
  ADD CONSTRAINT data_exports_offboarding_recipient
    CHECK (kind <> 'tenant_offboarding' OR status IN ('requested', 'rejected', 'expired')
           OR recipient_person_id IS NOT NULL) NOT VALID;
ALTER TABLE core.data_exports
  ADD CONSTRAINT data_exports_offboarding_lawful_basis
    CHECK (kind <> 'tenant_offboarding' OR NOT contains_personal_data
           OR status IN ('requested', 'rejected', 'expired') OR lawful_basis IS NOT NULL) NOT VALID;
GRANT UPDATE (recipient_person_id, lawful_basis, lawful_basis_ref)
  ON core.data_exports TO fn_core_identity;

-- The recipient HQ may name: a staff member or owner of the franchise or
-- its centres whose membership the exit ended (task 51, `franchise_exit`),
-- never someone who left the franchise for another reason.
CREATE FUNCTION core.offboarding_recipient_ok(p_tenant_id uuid, p_person_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (SELECT 1 FROM core.memberships m
                  WHERE m.person_id = p_person_id
                    AND m.tenant_id = ANY (core.exit_tenants(p_tenant_id))
                    AND m.kind IN ('staff', 'owner') AND m.status = 'ended'
                    AND m.ended_reason = 'franchise_exit');
COMMENT ON FUNCTION core.offboarding_recipient_ok(uuid, uuid) IS
  'Whether a person''s staff or owner membership of an exited franchise was ended by its exit: the recipients HQ may name (task 52).';

-- Whether the franchise has an approved offboarding export with personal
-- data under a recorded lawful basis: the module readers give per-record
-- rows and student numbers only then (TEN-09; task 52).
CREATE FUNCTION core.offboarding_export_lawful(p_tenant_id uuid)
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN core.caller_may_offboard_tenant(p_tenant_id)
    AND EXISTS (SELECT 1 FROM core.data_exports d
                 WHERE d.tenant_id = p_tenant_id AND d.kind = 'tenant_offboarding'
                   AND d.status = 'approved' AND d.requested_by = app.person_id()
                   AND d.contains_personal_data AND d.lawful_basis IS NOT NULL
                   AND d.recipient_person_id IS NOT NULL
                   AND d.expires_at > pg_catalog.clock_timestamp());
COMMENT ON FUNCTION core.offboarding_export_lawful(uuid) IS
  'Whether the caller holds an approved offboarding export of the franchise with personal data under a lawful basis (task 52).';

-- What the second approver must see before approving an offboarding
-- export: the recipient and the lawful basis (TEN-05 four eyes on who gets
-- the data). For a holder of `core.data_export.approve` on HQ (standard
-- grant) or the requester; otherwise nothing.
CREATE FUNCTION core.offboarding_export_details(p_export_id uuid)
  RETURNS TABLE (export_id_out uuid, tenant_id_out uuid, status_out text,
                 requested_by_out uuid, recipient_person_id_out uuid,
                 contains_personal_data_out boolean, lawful_basis_out text,
                 lawful_basis_ref_out text, subject_count_out bigint, row_count_out bigint)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT d.id, d.tenant_id, d.status, d.requested_by, d.recipient_person_id,
         d.contains_personal_data, d.lawful_basis, d.lawful_basis_ref, d.subject_count,
         d.row_count
    FROM core.data_exports d
   WHERE d.id = p_export_id AND d.kind = 'tenant_offboarding' AND app.person_id() IS NOT NULL
     AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[])
     AND (d.requested_by = app.person_id()
          OR core.holds_standard_permission(app.person_id(), app.hq_tenant_id(),
                                            'core.data_export.approve'))
$fn$;
COMMENT ON FUNCTION core.offboarding_export_details(uuid) IS
  'The recipient, lawful basis and size of an offboarding export, for its requester or a second approver (task 52).';

-- The recipient and lawful basis are named once, while the export is
-- requested, and never change after (they are what the approver approved).
CREATE FUNCTION core.freeze_export_recipient() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF ROW(NEW.recipient_person_id, NEW.lawful_basis, NEW.lawful_basis_ref)
     IS DISTINCT FROM ROW(OLD.recipient_person_id, OLD.lawful_basis, OLD.lawful_basis_ref)
     AND (OLD.status <> 'requested' OR OLD.recipient_person_id IS NOT NULL
          OR OLD.lawful_basis IS NOT NULL) THEN
    RAISE EXCEPTION 'core.export_recipient_fixed: the recipient and lawful basis are named once, before the approval'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.freeze_export_recipient() IS
  'Row trigger: an export''s recipient and lawful basis are set once while requested, never changed after (task 52).';
CREATE TRIGGER freeze_recipient BEFORE UPDATE ON core.data_exports
  FOR EACH ROW EXECUTE FUNCTION core.freeze_export_recipient();

CREATE FUNCTION core.request_offboarding_export(p_tenant_id uuid, p_purpose_code text,
                                                p_recipient_person_id uuid,
                                                p_contains_personal_data boolean,
                                                p_lawful_basis text, p_lawful_basis_ref text,
                                                p_subject_count bigint, p_row_count bigint)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_id uuid;
BEGIN
  IF core.offboarding_franchise_of(p_tenant_id) IS DISTINCT FROM p_tenant_id
     OR NOT core.caller_may_offboard_tenant(p_tenant_id) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not offboard this tenant'
      USING ERRCODE = '42501';
  END IF;
  -- The recipient HQ verified: a person whose membership of this franchise
  -- or its centres the exit ended (task 51), never the requester.
  IF p_recipient_person_id IS NULL OR p_recipient_person_id = app.person_id()
     OR NOT core.offboarding_recipient_ok(p_tenant_id, p_recipient_person_id) THEN
    RAISE EXCEPTION 'core.export_recipient_invalid: the recipient must be a person of the franchise, not the requester'
      USING ERRCODE = '22023';
  END IF;
  IF p_contains_personal_data IS NULL
     OR (p_contains_personal_data AND (p_lawful_basis IS NULL OR p_lawful_basis_ref IS NULL))
     OR ((p_lawful_basis IS NULL) <> (p_lawful_basis_ref IS NULL)) THEN
    RAISE EXCEPTION 'core.export_lawful_basis_required: student personal data needs a recorded lawful basis'
      USING ERRCODE = '22023';
  END IF;
  v_id := core.request_data_export(p_tenant_id, 'tenant_offboarding', p_purpose_code,
                                   p_subject_count, 1, p_row_count, p_contains_personal_data);
  UPDATE core.data_exports
     SET recipient_person_id = p_recipient_person_id, lawful_basis = p_lawful_basis,
         lawful_basis_ref = p_lawful_basis_ref
   WHERE id = v_id;
  RETURN v_id;
END
$fn$;
COMMENT ON FUNCTION core.request_offboarding_export(uuid, text, uuid, boolean, text, text, bigint, bigint) IS
  'Asks for the export of an exited franchise''s own data (task 57 path) to a verified recipient, with the lawful basis of any student personal data (TEN-09; task 52).';

-- The recipient's view of an offboarding export (or nothing): the caller
-- is its recipient, it is ready and released less than 7 days ago.
CREATE FUNCTION core.offboarding_export_open_to_caller(p_export_id uuid)
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT d.tenant_id FROM core.data_exports d
           WHERE d.id = p_export_id AND d.kind = 'tenant_offboarding'
             AND d.status = 'ready' AND app.person_id() IS NOT NULL
             AND d.recipient_person_id = app.person_id()
             AND d.released_at > pg_catalog.now() - interval '7 days');
COMMENT ON FUNCTION core.offboarding_export_open_to_caller(uuid) IS
  'The tenant of a ready offboarding export whose recipient is the caller, within 7 days of its release, else NULL (task 52).';

-- What the checklist guards need of an offboarding export, for a caller
-- who may offboard or review its franchise only (else nothing): app_api
-- reads no core.data_exports row itself.
CREATE FUNCTION core.offboarding_export_facts(p_export_id uuid)
  RETURNS TABLE (tenant_id_out uuid, status_out text, open_out boolean,
                 requested_by_out uuid, decided_by_out uuid,
                 contains_personal_data_out boolean)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT d.tenant_id, d.status,
         d.status IN ('requested', 'approved') AND d.expires_at > pg_catalog.clock_timestamp(),
         d.requested_by, d.decided_by, d.contains_personal_data
    FROM core.data_exports d
   WHERE d.id = p_export_id AND d.kind = 'tenant_offboarding'
     AND (core.caller_may_offboard_tenant(d.tenant_id)
          OR (core.caller_may_review_offboarding()
              AND d.tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])))
$fn$;
COMMENT ON FUNCTION core.offboarding_export_facts(uuid) IS
  'Status and people of an offboarding export, for its offboarding caller or reviewer only (task 52).';

-- ---------------------------------------------------------------------------
-- 3. The checklist
-- ---------------------------------------------------------------------------

CREATE TABLE core.tenant_offboardings (
  -- The exited franchise.
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  -- `open` -> `submitted` -> `closed`; closed only by the independent review.
  status text NOT NULL DEFAULT 'open'
    CONSTRAINT tenant_offboardings_status_known CHECK (status IN ('open', 'submitted', 'closed')),
  opened_by uuid NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- Identities: no live membership, grant or invitation is left.
  identities_checked_by uuid,
  identities_checked_at timestamptz,
  -- Domains: every domain of the franchise and its centres revoked.
  domains_revoked_by uuid,
  domains_revoked_at timestamptz,
  -- Integrations and their keys: every payment provider account disabled.
  integrations_disabled_by uuid,
  integrations_disabled_at timestamptz,
  -- Local copies: eligible ones deleted by key destruction, the rest kept
  -- with their basis (evidence rows).
  local_copies_deleted_by uuid,
  local_copies_deleted_at timestamptz,
  -- The offboarding export, if one is made (core.data_exports).
  export_id uuid,
  submitted_by uuid,
  submitted_at timestamptz,
  reviewed_by uuid,
  reviewed_at timestamptz,
  row_version integer NOT NULL DEFAULT 1
    CONSTRAINT tenant_offboardings_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT tenant_offboardings_one_per_tenant UNIQUE (tenant_id),
  CONSTRAINT tenant_offboardings_export_unique UNIQUE (tenant_id, export_id),
  CONSTRAINT tenant_offboardings_identities
    CHECK ((identities_checked_by IS NULL) = (identities_checked_at IS NULL)),
  CONSTRAINT tenant_offboardings_domains
    CHECK ((domains_revoked_by IS NULL) = (domains_revoked_at IS NULL)),
  CONSTRAINT tenant_offboardings_integrations
    CHECK ((integrations_disabled_by IS NULL) = (integrations_disabled_at IS NULL)),
  CONSTRAINT tenant_offboardings_local_copies
    CHECK ((local_copies_deleted_by IS NULL) = (local_copies_deleted_at IS NULL)),
  CONSTRAINT tenant_offboardings_submitted
    CHECK ((submitted_by IS NULL) = (submitted_at IS NULL)
           AND (status = 'open') = (submitted_by IS NULL)
           AND (submitted_by IS NULL
                OR (identities_checked_by IS NOT NULL AND domains_revoked_by IS NOT NULL
                    AND integrations_disabled_by IS NOT NULL
                    AND local_copies_deleted_by IS NOT NULL))),
  -- Closed only by a reviewer who is not the submitter or the opener
  -- (the guard also excludes every step's actor and the export's people).
  CONSTRAINT tenant_offboardings_reviewed
    CHECK ((reviewed_by IS NULL) = (reviewed_at IS NULL)
           AND (status = 'closed') = (reviewed_by IS NOT NULL)
           AND (reviewed_by IS NULL
                OR (reviewed_by <> opened_by AND reviewed_by <> submitted_by)))
);
COMMENT ON TABLE core.tenant_offboardings IS
  'The termination checklist of an exited franchise, closed only by an independent review (TEN-09; Milestone 1 task 52).';
COMMENT ON COLUMN core.tenant_offboardings.tenant_id IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.id IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.status IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.opened_by IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.opened_at IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.identities_checked_by IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.identities_checked_at IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.domains_revoked_by IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.domains_revoked_at IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.integrations_disabled_by IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.integrations_disabled_at IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.local_copies_deleted_by IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.local_copies_deleted_at IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.export_id IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.submitted_by IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.submitted_at IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.reviewed_by IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.reviewed_at IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.row_version IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.created_at IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboardings.updated_at IS 'class=internal';

CREATE TABLE core.tenant_offboarding_evidence (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  offboarding_id uuid NOT NULL,
  step text NOT NULL CONSTRAINT tenant_offboarding_evidence_step_known
    CHECK (step IN ('identities', 'domains', 'integrations', 'local_copies', 'export')),
  -- What kind of record: a code such as `lead_personal_data`.
  category text NOT NULL CONSTRAINT tenant_offboarding_evidence_category_format
    CHECK (category ~ '^[a-z][a-z0-9_]{0,63}$'),
  disposition text NOT NULL CONSTRAINT tenant_offboarding_evidence_disposition_known
    CHECK (disposition IN ('verified', 'revoked', 'disabled', 'deleted', 'retained',
                           'exported')),
  -- How many records; NULL when the category is kept as a whole.
  item_count integer CONSTRAINT tenant_offboarding_evidence_count_range
    CHECK (item_count BETWEEN 0 AND 100000000),
  -- Why a record is kept (a retention rule, a legal hold, the authoritative
  -- record), a code; required for `retained`.
  basis_code text CONSTRAINT tenant_offboarding_evidence_basis_format
    CHECK (basis_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  recorded_by uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, offboarding_id) REFERENCES core.tenant_offboardings (tenant_id, id),
  CONSTRAINT tenant_offboarding_evidence_basis
    CHECK (disposition <> 'retained' OR basis_code IS NOT NULL)
);
COMMENT ON TABLE core.tenant_offboarding_evidence IS
  'Append-only deletion and retention evidence of a tenant offboarding: codes and counts only (TEN-09; task 52).';
COMMENT ON COLUMN core.tenant_offboarding_evidence.tenant_id IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_evidence.id IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_evidence.offboarding_id IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_evidence.step IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_evidence.category IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_evidence.disposition IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_evidence.item_count IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_evidence.basis_code IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_evidence.recorded_by IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_evidence.recorded_at IS 'class=internal';
CREATE INDEX tenant_offboarding_evidence_offboarding_idx
  ON core.tenant_offboarding_evidence (tenant_id, offboarding_id);

CREATE TABLE core.tenant_offboarding_packages (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  data_export_id uuid NOT NULL,
  -- Formula-safe CSV of the franchise's own operational records, stored
  -- once; never changes, so what is downloaded is what was released.
  package bytea CONSTRAINT tenant_offboarding_packages_size
    CHECK (octet_length(package) BETWEEN 1 AND 5242880),
  package_sha256 bytea NOT NULL CONSTRAINT tenant_offboarding_packages_sha_length
    CHECK (octet_length(package_sha256) = 32),
  row_count integer NOT NULL CONSTRAINT tenant_offboarding_packages_rows_range
    CHECK (row_count BETWEEN 0 AND 500000),
  subject_count integer NOT NULL CONSTRAINT tenant_offboarding_packages_subjects_range
    CHECK (subject_count BETWEEN 0 AND 50000),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- The bytes are purged once the recipient's 7 days are over (data
  -- minimisation); the hash and counts stay as evidence.
  purged_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT tenant_offboarding_packages_export_unique UNIQUE (tenant_id, data_export_id),
  CONSTRAINT tenant_offboarding_packages_purged CHECK ((package IS NULL) = (purged_at IS NOT NULL))
);
COMMENT ON TABLE core.tenant_offboarding_packages IS
  'The export package of an exited franchise''s own operational data, stored once at the release (TEN-09; task 52).';
COMMENT ON COLUMN core.tenant_offboarding_packages.tenant_id IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_packages.id IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_packages.data_export_id IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_packages.package IS 'class=confidential';
COMMENT ON COLUMN core.tenant_offboarding_packages.package_sha256 IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_packages.row_count IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_packages.subject_count IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_packages.created_by IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_packages.created_at IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_packages.purged_at IS 'class=internal';

CREATE TABLE core.tenant_offboarding_export_links (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT app.uuidv7(),
  data_export_id uuid NOT NULL,
  person_id uuid NOT NULL,
  token_sha256 bytea NOT NULL CONSTRAINT tenant_offboarding_export_links_sha_length
    CHECK (octet_length(token_sha256) = 32),
  expires_at timestamptz NOT NULL DEFAULT pg_catalog.now() + interval '5 minutes',
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT tenant_offboarding_export_links_token_unique UNIQUE (tenant_id, token_sha256)
);
COMMENT ON TABLE core.tenant_offboarding_export_links IS
  'Five-minute, single-use download links of an offboarding export for its recipient only (task 52).';
COMMENT ON COLUMN core.tenant_offboarding_export_links.tenant_id IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_export_links.id IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_export_links.data_export_id IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_export_links.person_id IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_export_links.token_sha256 IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_export_links.expires_at IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_export_links.used_at IS 'class=internal';
COMMENT ON COLUMN core.tenant_offboarding_export_links.created_at IS 'class=internal';
CREATE INDEX tenant_offboarding_export_links_export_idx
  ON core.tenant_offboarding_export_links (tenant_id, data_export_id);

-- ---------------------------------------------------------------------------
-- 4. Guards (invoker rights: they run as the caller; the owner passes)
-- ---------------------------------------------------------------------------

CREATE FUNCTION core.guard_tenant_offboarding() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_me uuid := app.person_id();
  v_export record;
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                       FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'core.offboarding_fixed: a checklist is never deleted' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF core.offboarding_franchise_of(NEW.tenant_id) IS DISTINCT FROM NEW.tenant_id
       OR NOT core.caller_may_offboard_tenant(NEW.tenant_id) THEN
      RAISE EXCEPTION 'core.permission_denied: the caller may not offboard this tenant'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.status <> 'open' OR NEW.opened_by IS DISTINCT FROM v_me OR NEW.row_version <> 1
       OR NEW.identities_checked_by IS NOT NULL OR NEW.domains_revoked_by IS NOT NULL
       OR NEW.integrations_disabled_by IS NOT NULL OR NEW.local_copies_deleted_by IS NOT NULL
       OR NEW.export_id IS NOT NULL OR NEW.submitted_by IS NOT NULL
       OR NEW.reviewed_by IS NOT NULL THEN
      RAISE EXCEPTION 'core.offboarding_start: a checklist starts open, opened by the caller'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.opened_by IS DISTINCT FROM OLD.opened_by
     OR NEW.opened_at IS DISTINCT FROM OLD.opened_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'core.offboarding_fixed: the checklist''s identity never changes'
      USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'closed' THEN
    RAISE EXCEPTION 'core.offboarding_closed: a closed checklist never changes'
      USING ERRCODE = '55000';
  END IF;
  -- The review: the only way to close (TEN-09 "independently reviewed").
  IF NEW.status = 'closed' THEN
    IF OLD.status <> 'submitted' THEN
      RAISE EXCEPTION 'core.offboarding_not_submitted: only a submitted checklist is reviewed'
        USING ERRCODE = '55000';
    END IF;
    IF NOT core.caller_may_review_offboarding()
       OR NOT (NEW.tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])) THEN
      RAISE EXCEPTION 'core.permission_denied: the caller may not review offboardings'
        USING ERRCODE = '42501';
    END IF;
    SELECT f.requested_by_out AS requested_by, f.decided_by_out AS decided_by INTO v_export
      FROM core.offboarding_export_facts(OLD.export_id) f;
    IF NEW.reviewed_by IS DISTINCT FROM v_me OR NEW.reviewed_at IS NULL
       OR v_me IN (OLD.opened_by, OLD.identities_checked_by, OLD.domains_revoked_by,
                   OLD.integrations_disabled_by, OLD.local_copies_deleted_by, OLD.submitted_by)
       OR v_me IS NOT DISTINCT FROM v_export.requested_by
       OR v_me IS NOT DISTINCT FROM v_export.decided_by THEN
      RAISE EXCEPTION 'core.offboarding_reviewer_not_independent: the reviewer ran no step and took no part in the export'
        USING ERRCODE = '42501';
    END IF;
    IF ROW(NEW.identities_checked_by, NEW.identities_checked_at, NEW.domains_revoked_by,
           NEW.domains_revoked_at, NEW.integrations_disabled_by, NEW.integrations_disabled_at,
           NEW.local_copies_deleted_by, NEW.local_copies_deleted_at, NEW.export_id,
           NEW.submitted_by, NEW.submitted_at)
       IS DISTINCT FROM
       ROW(OLD.identities_checked_by, OLD.identities_checked_at, OLD.domains_revoked_by,
           OLD.domains_revoked_at, OLD.integrations_disabled_by, OLD.integrations_disabled_at,
           OLD.local_copies_deleted_by, OLD.local_copies_deleted_at, OLD.export_id,
           OLD.submitted_by, OLD.submitted_at) THEN
      RAISE EXCEPTION 'core.offboarding_fixed: the review changes nothing else'
        USING ERRCODE = '23514';
    END IF;
    NEW.reviewed_at := pg_catalog.now();
    RETURN NEW;
  END IF;
  -- Every other change is the offboarding caller's, while the checklist is open.
  IF NOT core.caller_may_offboard_tenant(NEW.tenant_id) THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not offboard this tenant'
      USING ERRCODE = '42501';
  END IF;
  IF OLD.status <> 'open' OR NEW.reviewed_by IS NOT NULL THEN
    RAISE EXCEPTION 'core.offboarding_submitted: a submitted checklist waits for its review'
      USING ERRCODE = '55000';
  END IF;
  -- Each stamp is set once, by the caller, and only when its step is done.
  IF NEW.identities_checked_by IS DISTINCT FROM OLD.identities_checked_by THEN
    IF OLD.identities_checked_by IS NOT NULL OR NEW.identities_checked_by IS DISTINCT FROM v_me
       OR core.offboarding_live_access(NEW.tenant_id) <> 0 THEN
      RAISE EXCEPTION 'core.offboarding_access_left: live memberships, grants or invitations remain'
        USING ERRCODE = '55000';
    END IF;
    NEW.identities_checked_at := pg_catalog.now();
  ELSIF NEW.identities_checked_at IS DISTINCT FROM OLD.identities_checked_at THEN
    RAISE EXCEPTION 'core.offboarding_fixed: a stamp changes once' USING ERRCODE = '23514';
  END IF;
  IF NEW.domains_revoked_by IS DISTINCT FROM OLD.domains_revoked_by THEN
    IF OLD.domains_revoked_by IS NOT NULL OR NEW.domains_revoked_by IS DISTINCT FROM v_me
       OR franchise.offboarding_live_domains(NEW.tenant_id) <> 0 THEN
      RAISE EXCEPTION 'core.offboarding_domains_left: a domain is not revoked'
        USING ERRCODE = '55000';
    END IF;
    NEW.domains_revoked_at := pg_catalog.now();
  ELSIF NEW.domains_revoked_at IS DISTINCT FROM OLD.domains_revoked_at THEN
    RAISE EXCEPTION 'core.offboarding_fixed: a stamp changes once' USING ERRCODE = '23514';
  END IF;
  IF NEW.integrations_disabled_by IS DISTINCT FROM OLD.integrations_disabled_by THEN
    IF OLD.integrations_disabled_by IS NOT NULL
       OR NEW.integrations_disabled_by IS DISTINCT FROM v_me
       OR finance.offboarding_active_accounts(NEW.tenant_id) <> 0 THEN
      RAISE EXCEPTION 'core.offboarding_integrations_left: a provider account is still active'
        USING ERRCODE = '55000';
    END IF;
    -- A payment, checkout or refund still in progress at the provider
    -- would land on a disabled account and be lost (money is exact).
    IF finance.offboarding_open_payments(NEW.tenant_id) <> 0 THEN
      RAISE EXCEPTION 'core.offboarding_payments_open: a payment, checkout or refund is still in progress'
        USING ERRCODE = '55000';
    END IF;
    NEW.integrations_disabled_at := pg_catalog.now();
  ELSIF NEW.integrations_disabled_at IS DISTINCT FROM OLD.integrations_disabled_at THEN
    RAISE EXCEPTION 'core.offboarding_fixed: a stamp changes once' USING ERRCODE = '23514';
  END IF;
  IF NEW.local_copies_deleted_by IS DISTINCT FROM OLD.local_copies_deleted_by THEN
    IF OLD.local_copies_deleted_by IS NOT NULL
       OR NEW.local_copies_deleted_by IS DISTINCT FROM v_me
       OR NOT EXISTS (SELECT 1 FROM core.tenant_offboarding_evidence e
                       WHERE e.tenant_id = NEW.tenant_id AND e.offboarding_id = NEW.id
                         AND e.step = 'local_copies') THEN
      RAISE EXCEPTION 'core.offboarding_evidence_missing: record the deletion and retention evidence first'
        USING ERRCODE = '55000';
    END IF;
    -- Unconverted leads left undeleted are allowed only under a legal hold
    -- (the admissions worker deletes them after its release).
    IF (SELECT c.unshredded FROM admissions.offboarding_lead_counts(NEW.tenant_id) c) <> 0
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(core.offboarding_tenants(NEW.tenant_id)) t (id)
                        WHERE privacy.tenant_on_hold(t.id)) THEN
      RAISE EXCEPTION 'core.offboarding_leads_left: leads that never became applications are not yet deleted'
        USING ERRCODE = '55000';
    END IF;
    NEW.local_copies_deleted_at := pg_catalog.now();
  ELSIF NEW.local_copies_deleted_at IS DISTINCT FROM OLD.local_copies_deleted_at THEN
    RAISE EXCEPTION 'core.offboarding_fixed: a stamp changes once' USING ERRCODE = '23514';
  END IF;
  -- The export: set once, to an offboarding export of this franchise the
  -- caller requested.
  IF NEW.export_id IS DISTINCT FROM OLD.export_id THEN
    IF OLD.export_id IS NOT NULL OR NOT EXISTS (
         SELECT 1 FROM core.offboarding_export_facts(NEW.export_id) f
          WHERE f.tenant_id_out = NEW.tenant_id AND f.requested_by_out = v_me) THEN
      RAISE EXCEPTION 'core.offboarding_export_invalid: name an offboarding export of this franchise you requested'
        USING ERRCODE = '22023';
    END IF;
  END IF;
  -- Submitting: every step done, and the export (if any) released or ended.
  IF NEW.status = 'submitted' THEN
    IF NEW.submitted_by IS DISTINCT FROM v_me OR NEW.submitted_at IS NULL THEN
      RAISE EXCEPTION 'core.offboarding_fixed: the caller submits' USING ERRCODE = '23514';
    END IF;
    NEW.submitted_at := pg_catalog.now();
    IF NEW.identities_checked_by IS NULL OR NEW.domains_revoked_by IS NULL
       OR NEW.integrations_disabled_by IS NULL OR NEW.local_copies_deleted_by IS NULL THEN
      RAISE EXCEPTION 'core.offboarding_incomplete: every step must be done before the review'
        USING ERRCODE = '55000';
    END IF;
    IF NEW.export_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM core.offboarding_export_facts(NEW.export_id) f WHERE f.open_out) THEN
      RAISE EXCEPTION 'core.offboarding_export_open: release the export or let it end first'
        USING ERRCODE = '55000';
    END IF;
  ELSIF NEW.submitted_by IS NOT NULL OR NEW.status <> 'open' THEN
    RAISE EXCEPTION 'core.offboarding_fixed: submit with status submitted' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.guard_tenant_offboarding() IS
  'Row trigger: HQ opens and works the checklist step by step; an independent reviewer closes it (TEN-09; task 52).';

CREATE FUNCTION core.guard_tenant_offboarding_evidence() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                       FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'core.offboarding_evidence_fixed: evidence is append-only'
      USING ERRCODE = '23514';
  END IF;
  IF NOT core.caller_may_offboard_tenant(NEW.tenant_id)
     OR NEW.recorded_by IS DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not offboard this tenant'
      USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM core.tenant_offboardings o
                  WHERE o.tenant_id = NEW.tenant_id AND o.id = NEW.offboarding_id
                    AND o.status = 'open') THEN
    RAISE EXCEPTION 'core.offboarding_submitted: evidence is recorded while the checklist is open'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.guard_tenant_offboarding_evidence() IS
  'Row trigger: evidence is appended by the offboarding caller while the checklist is open, never changed (task 52).';

CREATE FUNCTION core.guard_tenant_offboarding_package() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                       FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  -- The purge (fn_core_identity's core.purge_offboarding_packages()) only
  -- clears the bytes, once; nothing else ever changes a package.
  IF TG_OP = 'UPDATE' AND CURRENT_USER = 'fn_core_identity' AND OLD.purged_at IS NULL
     AND NEW.package IS NULL AND NEW.purged_at IS NOT NULL
     AND ROW(NEW.tenant_id, NEW.id, NEW.data_export_id, NEW.package_sha256, NEW.row_count,
             NEW.subject_count, NEW.created_by, NEW.created_at)
         IS NOT DISTINCT FROM
         ROW(OLD.tenant_id, OLD.id, OLD.data_export_id, OLD.package_sha256, OLD.row_count,
             OLD.subject_count, OLD.created_by, OLD.created_at) THEN
    NEW.purged_at := pg_catalog.now();
    RETURN NEW;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'core.offboarding_package_fixed: a package never changes'
      USING ERRCODE = '23514';
  END IF;
  IF NOT core.caller_may_offboard_tenant(NEW.tenant_id)
     OR NEW.created_by IS DISTINCT FROM app.person_id() THEN
    RAISE EXCEPTION 'core.permission_denied: the caller may not offboard this tenant'
      USING ERRCODE = '42501';
  END IF;
  -- Only the approved export of this franchise that the caller requested,
  -- still inside its production window, and on its open checklist.
  IF NOT EXISTS (SELECT 1 FROM core.offboarding_export_facts(NEW.data_export_id) f
                  WHERE f.tenant_id_out = NEW.tenant_id AND f.status_out = 'approved'
                    AND f.open_out AND f.requested_by_out = NEW.created_by)
     OR NOT EXISTS (SELECT 1 FROM core.tenant_offboardings o
                     WHERE o.tenant_id = NEW.tenant_id AND o.export_id = NEW.data_export_id
                       AND o.status = 'open') THEN
    RAISE EXCEPTION 'core.export_not_approved: an export needs a second person''s approval first'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.guard_tenant_offboarding_package() IS
  'Row trigger: the requester stores the package of an approved offboarding export once (task 52).';

CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON core.tenant_offboardings
  FOR EACH ROW EXECUTE FUNCTION core.guard_tenant_offboarding();
CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON core.tenant_offboarding_evidence
  FOR EACH ROW EXECUTE FUNCTION core.guard_tenant_offboarding_evidence();
CREATE TRIGGER guard_change BEFORE INSERT OR UPDATE OR DELETE ON core.tenant_offboarding_packages
  FOR EACH ROW EXECUTE FUNCTION core.guard_tenant_offboarding_package();
CREATE TRIGGER refuse_tenant_key_change BEFORE UPDATE ON core.tenant_offboardings
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON core.tenant_offboardings
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON core.tenant_offboarding_evidence
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON core.tenant_offboarding_packages
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_append_only_change();

-- ---------------------------------------------------------------------------
-- 5. Row-level security and grants
-- ---------------------------------------------------------------------------

ALTER TABLE core.tenant_offboardings ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.tenant_offboardings FORCE ROW LEVEL SECURITY;
ALTER TABLE core.tenant_offboarding_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.tenant_offboarding_evidence FORCE ROW LEVEL SECURITY;
ALTER TABLE core.tenant_offboarding_packages ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.tenant_offboarding_packages FORCE ROW LEVEL SECURITY;
ALTER TABLE core.tenant_offboarding_export_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.tenant_offboarding_export_links FORCE ROW LEVEL SECURITY;

-- HQ staff with the franchise in scope (the routes check the permission;
-- the guards check it again for every write).
CREATE POLICY hq_select ON core.tenant_offboardings FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_insert ON core.tenant_offboardings FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_update ON core.tenant_offboardings FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_select ON core.tenant_offboarding_evidence FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_insert ON core.tenant_offboarding_evidence FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
-- The package is read only by the requester's own release step (counts)
-- and by the recipient through core.take_offboarding_export().
CREATE POLICY requester_select ON core.tenant_offboarding_packages FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
         AND created_by = (SELECT app.person_id()));
CREATE POLICY requester_insert ON core.tenant_offboarding_packages FOR INSERT TO app_api
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
              AND app.hq_tenant_id() = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY fn_select ON core.tenant_offboarding_packages FOR SELECT TO fn_core_identity
  USING (true);
CREATE POLICY fn_update ON core.tenant_offboarding_packages FOR UPDATE TO fn_core_identity
  USING (purged_at IS NULL) WITH CHECK (purged_at IS NOT NULL);
CREATE POLICY fn_select ON core.tenant_offboarding_export_links FOR SELECT TO fn_core_identity
  USING (true);
CREATE POLICY fn_insert ON core.tenant_offboarding_export_links FOR INSERT TO fn_core_identity
  WITH CHECK (person_id = (SELECT app.person_id()));
CREATE POLICY fn_update ON core.tenant_offboarding_export_links FOR UPDATE TO fn_core_identity
  USING (used_at IS NULL AND person_id = (SELECT app.person_id()))
  WITH CHECK (used_at IS NOT NULL);

GRANT SELECT ON core.tenant_offboardings, core.tenant_offboarding_evidence TO app_api;
GRANT INSERT (tenant_id, opened_by) ON core.tenant_offboardings TO app_api;
GRANT UPDATE (status, identities_checked_by, identities_checked_at, domains_revoked_by,
              domains_revoked_at, integrations_disabled_by, integrations_disabled_at,
              local_copies_deleted_by, local_copies_deleted_at, export_id, submitted_by,
              submitted_at, reviewed_by, reviewed_at, row_version, updated_at)
  ON core.tenant_offboardings TO app_api;
GRANT INSERT (tenant_id, offboarding_id, step, category, disposition, item_count, basis_code,
              recorded_by)
  ON core.tenant_offboarding_evidence TO app_api;
GRANT SELECT (tenant_id, id, data_export_id, package_sha256, row_count, subject_count,
              created_by, created_at)
  ON core.tenant_offboarding_packages TO app_api;
GRANT INSERT (tenant_id, data_export_id, package, package_sha256, row_count, subject_count,
              created_by)
  ON core.tenant_offboarding_packages TO app_api;
GRANT SELECT ON core.tenant_offboarding_packages TO fn_core_identity;
GRANT UPDATE (package, purged_at) ON core.tenant_offboarding_packages TO fn_core_identity;
GRANT SELECT, INSERT ON core.tenant_offboarding_export_links TO fn_core_identity;
GRANT UPDATE (used_at) ON core.tenant_offboarding_export_links TO fn_core_identity;

-- ---------------------------------------------------------------------------
-- 6. The recipient's link and download
-- ---------------------------------------------------------------------------

-- Issues a five-minute, single-use link for the caller, who must be the
-- export's recipient while it is open to them. Returns its end, or NULL.
CREATE FUNCTION core.issue_offboarding_export_link(p_export_id uuid, p_token_sha256 bytea)
  RETURNS timestamptz
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_tenant uuid := core.offboarding_export_open_to_caller(p_export_id);
  v_expires timestamptz;
BEGIN
  IF v_tenant IS NULL OR p_token_sha256 IS NULL OR octet_length(p_token_sha256) <> 32
     OR NOT EXISTS (SELECT 1 FROM core.tenant_offboarding_packages p
                     WHERE p.tenant_id = v_tenant AND p.data_export_id = p_export_id
                       AND p.purged_at IS NULL) THEN
    RETURN NULL;
  END IF;
  -- At most 10 links per export in 24 hours (as task 46's export links),
  -- counted under the export row's lock so parallel requests cannot pass.
  PERFORM 1 FROM core.data_exports d WHERE d.id = p_export_id FOR UPDATE;
  IF (SELECT count(*) FROM core.tenant_offboarding_export_links l
       WHERE l.tenant_id = v_tenant AND l.data_export_id = p_export_id
         AND l.created_at > pg_catalog.now() - interval '24 hours') >= 10 THEN
    RAISE EXCEPTION 'core.export_link_limit: at most 10 links per export in 24 hours'
      USING ERRCODE = '55000';
  END IF;
  INSERT INTO core.tenant_offboarding_export_links (tenant_id, data_export_id, person_id,
                                                    token_sha256)
  VALUES (v_tenant, p_export_id, app.person_id(), p_token_sha256)
  RETURNING expires_at INTO v_expires;
  RETURN v_expires;
END
$fn$;
COMMENT ON FUNCTION core.issue_offboarding_export_link(uuid, bytea) IS
  'A five-minute, single-use link of an offboarding export for its recipient while it is open to them, else NULL (task 52).';

-- Uses the caller's link once and returns the package, or nothing.
CREATE FUNCTION core.take_offboarding_export(p_export_id uuid, p_token_sha256 bytea)
  RETURNS TABLE (tenant_id_out uuid, package_out bytea, package_sha256_out bytea)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_tenant uuid := core.offboarding_export_open_to_caller(p_export_id);
  v_link uuid;
BEGIN
  IF v_tenant IS NULL THEN
    RETURN;
  END IF;
  SELECT l.id INTO v_link FROM core.tenant_offboarding_export_links l
   WHERE l.tenant_id = v_tenant AND l.data_export_id = p_export_id
     AND l.token_sha256 = p_token_sha256 AND l.person_id = app.person_id()
     AND l.used_at IS NULL AND l.expires_at > pg_catalog.now()
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  UPDATE core.tenant_offboarding_export_links SET used_at = pg_catalog.now()
   WHERE tenant_id = v_tenant AND id = v_link;
  RETURN QUERY SELECT p.tenant_id, p.package, p.package_sha256
                 FROM core.tenant_offboarding_packages p
                WHERE p.tenant_id = v_tenant AND p.data_export_id = p_export_id
                  AND p.purged_at IS NULL;
END
$fn$;
COMMENT ON FUNCTION core.take_offboarding_export(uuid, bytea) IS
  'Uses the recipient''s single-use link and returns the offboarding export package, else nothing (task 52).';

-- Purges the package bytes of offboarding exports released more than 7
-- days ago (the recipient's window is over); returns how many. The worker
-- runs it with the HQ access sweep.
CREATE FUNCTION core.purge_offboarding_packages(p_limit integer)
  RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_count integer;
BEGIN
  UPDATE core.tenant_offboarding_packages p
     SET package = NULL, purged_at = pg_catalog.now()
   WHERE (p.tenant_id, p.id) IN (
           SELECT q.tenant_id, q.id FROM core.tenant_offboarding_packages q
             JOIN core.data_exports d ON d.id = q.data_export_id
            WHERE q.purged_at IS NULL
              AND (d.status <> 'ready' OR d.released_at <= pg_catalog.now() - interval '7 days')
            ORDER BY q.created_at
            LIMIT LEAST(GREATEST(COALESCE(p_limit, 0), 0), 1000));
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END
$fn$;
COMMENT ON FUNCTION core.purge_offboarding_packages(integer) IS
  'Purges the bytes of offboarding export packages past the recipient''s 7 days; the hash and counts stay (task 52).';

-- No domain is added to or verified for, and no payment provider account
-- is opened for, a franchise that has ended or a centre below it (the
-- task 51 rule for memberships, invitations and grants), so the domains
-- and integrations stay off after the offboarding (TEN-09). A definer
-- owned by fn_core_tenancy, which reads the tenant tree; the triggers are
-- created here, before the hand-over, because only the function's owner
-- may attach it.
CREATE FUNCTION core.refuse_offboarded_resource() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF core.tenant_under_ended_franchise(NEW.tenant_id) THEN
    RAISE EXCEPTION 'core.tenant_ended: no new domain or integration under an ended franchise'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.refuse_offboarded_resource() IS
  'Row trigger: refuses a new or newly verified domain and a new provider account under an ended franchise (task 52).';
CREATE TRIGGER refuse_under_ended_franchise BEFORE INSERT ON franchise.tenant_domains
  FOR EACH ROW EXECUTE FUNCTION core.refuse_offboarded_resource();
CREATE TRIGGER refuse_verify_under_ended_franchise BEFORE UPDATE OF status
  ON franchise.tenant_domains
  FOR EACH ROW WHEN (NEW.status = 'verified')
  EXECUTE FUNCTION core.refuse_offboarded_resource();
CREATE TRIGGER refuse_under_ended_franchise BEFORE INSERT ON finance.provider_accounts
  FOR EACH ROW EXECUTE FUNCTION core.refuse_offboarded_resource();
-- No checkout opens on a franchise that has exited (only then can its
-- accounts be disabled), so none can open while they are being disabled
-- and a captured payment is never lost. A terminated or expired franchise
-- still takes payments during its exit (task 51).
CREATE FUNCTION core.refuse_exited_checkout() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF core.offboarding_franchise_of(NEW.tenant_id) IS NOT NULL THEN
    RAISE EXCEPTION 'core.tenant_ended: no new checkout under an exited franchise'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.refuse_exited_checkout() IS
  'Row trigger: refuses a new checkout under an exited franchise (task 52).';
CREATE TRIGGER refuse_under_exited_franchise BEFORE INSERT ON finance.checkout_sessions
  FOR EACH ROW EXECUTE FUNCTION core.refuse_exited_checkout();

-- The tenants whose unconverted leads still wait for their deletion: the
-- exited franchises (and their centres) whose local-copies step is done.
-- A lead kept under a legal hold at that step is deleted by the admissions
-- worker once the hold is released (durable pending state, D14).
CREATE FUNCTION core.offboarded_pending_tenants()
  RETURNS uuid[]
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  RETURN (SELECT COALESCE(pg_catalog.array_agg(t.tenant), ARRAY[]::uuid[])
            FROM core.tenant_offboardings o
           CROSS JOIN LATERAL pg_catalog.unnest(core.exit_tenants(o.tenant_id)) AS t (tenant)
           WHERE o.local_copies_deleted_at IS NOT NULL);
COMMENT ON FUNCTION core.offboarded_pending_tenants() IS
  'The exited franchises and centres whose local-copies step is done, for the deferred lead deletion (task 52).';

-- The exit set a tenant belongs to (the exited franchise and its centres),
-- for the holds check of the deferred deletion.
CREATE FUNCTION core.offboarding_set_of(p_tenant_id uuid)
  RETURNS uuid[]
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  -- Never empty (fail closed): without an exited franchise, the tenant itself.
  RETURN CASE WHEN core.offboarding_franchise_of(p_tenant_id) IS NULL THEN ARRAY[p_tenant_id]
              ELSE core.exit_tenants(core.offboarding_franchise_of(p_tenant_id)) || p_tenant_id
         END;
COMMENT ON FUNCTION core.offboarding_set_of(uuid) IS
  'The exited franchise and its centres that a tenant belongs to (task 52).';

GRANT SELECT (tenant_id, local_copies_deleted_at) ON core.tenant_offboardings TO fn_core_tenancy;
CREATE POLICY fn_select ON core.tenant_offboardings FOR SELECT TO fn_core_tenancy USING (true);

-- ---------------------------------------------------------------------------
-- 7. Privileges and owners
-- ---------------------------------------------------------------------------

-- Privileges first: the ACL moves with the ownership.
REVOKE ALL ON FUNCTION core.offboarding_franchise_of(uuid), core.caller_may_offboard_tenant(uuid),
  core.caller_may_review_offboarding(), core.offboarding_tenants(uuid),
  core.offboarding_live_access(uuid),
  core.request_offboarding_export(uuid, text, uuid, boolean, text, text, bigint, bigint),
  core.offboarding_export_open_to_caller(uuid), core.offboarding_export_facts(uuid),
  core.issue_offboarding_export_link(uuid, bytea),
  core.take_offboarding_export(uuid, bytea), core.guard_tenant_offboarding(),
  core.offboarding_recipient_ok(uuid, uuid), core.offboarding_export_lawful(uuid),
  core.offboarding_export_details(uuid), core.freeze_export_recipient(),
  core.purge_offboarding_packages(integer), core.refuse_offboarded_resource(),
  core.offboarded_pending_tenants(), core.offboarding_set_of(uuid), core.refuse_exited_checkout(),
  core.guard_tenant_offboarding_evidence(), core.guard_tenant_offboarding_package()
  FROM PUBLIC;
GRANT USAGE ON SCHEMA core TO fn_tenant_offboarding;
GRANT EXECUTE ON FUNCTION core.offboarding_franchise_of(uuid)
  TO fn_core_identity, fn_core_memberships, app_api;
GRANT EXECUTE ON FUNCTION core.caller_may_offboard_tenant(uuid)
  TO fn_core_tenancy, fn_core_memberships, fn_tenant_offboarding, fn_privacy_requests, app_api;
GRANT USAGE ON SCHEMA core TO fn_privacy_requests;
GRANT EXECUTE ON FUNCTION core.offboarding_recipient_ok(uuid, uuid) TO fn_core_identity;
GRANT EXECUTE ON FUNCTION core.offboarding_export_lawful(uuid) TO fn_tenant_offboarding;
GRANT EXECUTE ON FUNCTION core.offboarding_export_details(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION core.purge_offboarding_packages(integer) TO app_worker;
GRANT EXECUTE ON FUNCTION core.offboarded_pending_tenants(), core.offboarding_set_of(uuid)
  TO fn_tenant_offboarding;
GRANT EXECUTE ON FUNCTION core.caller_may_review_offboarding() TO app_api;
GRANT EXECUTE ON FUNCTION core.offboarding_export_facts(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION core.offboarding_tenants(uuid) TO fn_tenant_offboarding, app_api;
GRANT EXECUTE ON FUNCTION core.offboarding_live_access(uuid) TO app_api;
GRANT EXECUTE ON FUNCTION core.request_offboarding_export(uuid, text, uuid, boolean, text, text,
                                                          bigint, bigint)
  TO app_api;
GRANT EXECUTE ON FUNCTION core.issue_offboarding_export_link(uuid, bytea),
  core.take_offboarding_export(uuid, bytea)
  TO app_api;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner; granted
-- only for the hand-over and revoked right after.
GRANT CREATE ON SCHEMA core TO fn_core_identity, fn_core_memberships, fn_core_tenancy;
ALTER FUNCTION core.offboarding_franchise_of(uuid) OWNER TO fn_core_tenancy;
ALTER FUNCTION core.offboarding_tenants(uuid) OWNER TO fn_core_tenancy;
ALTER FUNCTION core.refuse_offboarded_resource() OWNER TO fn_core_tenancy;
ALTER FUNCTION core.refuse_exited_checkout() OWNER TO fn_core_tenancy;
ALTER FUNCTION core.offboarded_pending_tenants() OWNER TO fn_core_tenancy;
ALTER FUNCTION core.offboarding_set_of(uuid) OWNER TO fn_core_tenancy;
ALTER FUNCTION core.caller_may_offboard_tenant(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.caller_may_review_offboarding() OWNER TO fn_core_identity;
ALTER FUNCTION core.request_offboarding_export(uuid, text, uuid, boolean, text, text, bigint,
                                               bigint)
  OWNER TO fn_core_identity;
ALTER FUNCTION core.offboarding_export_open_to_caller(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.offboarding_export_facts(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.issue_offboarding_export_link(uuid, bytea) OWNER TO fn_core_identity;
ALTER FUNCTION core.take_offboarding_export(uuid, bytea) OWNER TO fn_core_identity;
ALTER FUNCTION core.offboarding_live_access(uuid) OWNER TO fn_core_memberships;
ALTER FUNCTION core.offboarding_recipient_ok(uuid, uuid) OWNER TO fn_core_memberships;
ALTER FUNCTION core.offboarding_export_lawful(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.offboarding_export_details(uuid) OWNER TO fn_core_identity;
ALTER FUNCTION core.purge_offboarding_packages(integer) OWNER TO fn_core_identity;
REVOKE CREATE ON SCHEMA core FROM fn_core_identity, fn_core_memberships, fn_core_tenancy;
