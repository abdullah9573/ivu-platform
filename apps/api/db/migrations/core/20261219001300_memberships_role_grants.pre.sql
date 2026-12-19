-- Staff memberships, invitations and role grants (database design D3, D4,
-- D16; data model 2.2, 2.19.3, 2.19.8, 4.4; FMS-09, TEN-04, TEN-05; threat
-- model PG-6, TOP-3, TOP-6; Milestone 0 task 12).
--
-- core.invitations  T: proof that a person agreed to join a tenant.
-- core.memberships  T: staff only (D4). No app role inserts: created only by
--                   core.accept_invitation() or core.create_staff_person()
--                   (owner fn_core_memberships, next migration).
-- core.role_grants  T: normal, delegated and break-glass grants with a
--                   lifecycle. Written only by the fn_core_grants functions;
--                   the guard trigger below repeats every approval rule and
--                   the separation-of-duties check for any writer.
--
-- Tenant-owned template (db/templates/tenant-owned-table.sql): PRIMARY KEY
-- (tenant_id, id), composite tenant foreign keys, every index leads with
-- tenant_id, per-command policies, column-level UPDATE never on tenant_id or
-- id, and the key-change trigger.

CREATE TABLE core.invitations (
  tenant_id uuid NOT NULL REFERENCES core.tenants (id),
  id uuid NOT NULL DEFAULT app.uuidv7(),
  kind text NOT NULL CONSTRAINT invitations_kind_known CHECK (kind IN ('staff', 'contractor', 'owner')),
  title text CONSTRAINT invitations_title_shape CHECK (char_length(title) BETWEEN 1 AND 200 AND title !~ '[[:cntrl:]]'),
  -- Blind index of the invitee's email; the address itself is only in the
  -- message sent to the invitee (D14).
  email_hmac bytea NOT NULL CONSTRAINT invitations_email_hmac_size CHECK (pg_catalog.length(email_hmac) = 32),
  -- HMAC key version of email_hmac: after a key rotation an open invitation
  -- no longer matches and is sent again (review N9).
  -- Squawk: a key version is a small counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  email_hmac_key_version integer NOT NULL
    CONSTRAINT invitations_key_version_positive CHECK (email_hmac_key_version >= 1),
  -- SHA-256 of the token; the token is sent once and never stored (IDN-12).
  token_sha256 bytea NOT NULL CONSTRAINT invitations_token_size CHECK (pg_catalog.length(token_sha256) = 32),
  invited_by uuid NOT NULL REFERENCES core.persons (id),
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT invitations_status_known CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  accepted_at timestamptz,
  accepted_person_id uuid REFERENCES core.persons (id),
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1 CONSTRAINT invitations_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  -- The token starts with the tenant id, so acceptance looks it up by
  -- (tenant_id, token_sha256) and the index leads with tenant_id (D3).
  CONSTRAINT invitations_token_unique UNIQUE (tenant_id, token_sha256),
  -- Tokens expire after at most 7 days (2.2).
  CONSTRAINT invitations_expiry CHECK (expires_at > created_at AND expires_at <= created_at + interval '7 days'),
  CONSTRAINT invitations_accepted_fields CHECK (
    (status = 'accepted') = (accepted_at IS NOT NULL)
    AND (accepted_at IS NULL) = (accepted_person_id IS NULL))
);
COMMENT ON TABLE core.invitations IS
  'Invitations to join a tenant as staff (D3). Written only by fn_core_memberships functions.';
COMMENT ON COLUMN core.invitations.tenant_id IS 'class=internal';
COMMENT ON COLUMN core.invitations.id IS 'class=internal';
COMMENT ON COLUMN core.invitations.kind IS 'class=internal';
COMMENT ON COLUMN core.invitations.title IS 'class=internal';
COMMENT ON COLUMN core.invitations.email_hmac IS 'class=confidential; keyed HMAC blind index, key outside the database';
COMMENT ON COLUMN core.invitations.email_hmac_key_version IS 'class=internal';
COMMENT ON COLUMN core.invitations.token_sha256 IS 'class=confidential; hash of a one-time token';
COMMENT ON COLUMN core.invitations.invited_by IS 'class=internal';
COMMENT ON COLUMN core.invitations.expires_at IS 'class=internal';
COMMENT ON COLUMN core.invitations.status IS 'class=internal';
COMMENT ON COLUMN core.invitations.accepted_at IS 'class=internal';
COMMENT ON COLUMN core.invitations.accepted_person_id IS 'class=internal';
COMMENT ON COLUMN core.invitations.row_version IS 'class=internal';
COMMENT ON COLUMN core.invitations.created_at IS 'class=internal';
COMMENT ON COLUMN core.invitations.updated_at IS 'class=internal';

CREATE TABLE core.memberships (
  tenant_id uuid NOT NULL REFERENCES core.tenants (id),
  id uuid NOT NULL DEFAULT app.uuidv7(),
  person_id uuid NOT NULL REFERENCES core.persons (id),
  kind text NOT NULL CONSTRAINT memberships_kind_known CHECK (kind IN ('staff', 'contractor', 'owner')),
  title text CONSTRAINT memberships_title_shape CHECK (char_length(title) BETWEEN 1 AND 200 AND title !~ '[[:cntrl:]]'),
  origin text NOT NULL CONSTRAINT memberships_origin_known CHECK (origin IN ('invitation', 'new_person', 'seed')),
  invitation_id uuid,
  valid_from timestamptz NOT NULL,
  valid_to timestamptz,
  status text NOT NULL DEFAULT 'active'
    CONSTRAINT memberships_status_known CHECK (status IN ('active', 'suspended', 'ended')),
  ended_reason text CONSTRAINT memberships_ended_reason_format CHECK (ended_reason ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1 CONSTRAINT memberships_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, invitation_id) REFERENCES core.invitations (tenant_id, id),
  -- One membership per invitation, and an invitation behind every
  -- invitation membership (2.2).
  CONSTRAINT memberships_one_per_invitation UNIQUE (tenant_id, invitation_id),
  CONSTRAINT memberships_invitation_by_origin CHECK ((origin = 'invitation') = (invitation_id IS NOT NULL)),
  CONSTRAINT memberships_valid_range CHECK (valid_to IS NULL OR valid_to > valid_from),
  CONSTRAINT memberships_ended_fields CHECK (
    (status = 'ended') = (ended_reason IS NOT NULL) AND (status <> 'ended' OR valid_to IS NOT NULL)),
  -- One membership of a kind per person and tenant at any instant (D7).
  CONSTRAINT memberships_no_overlap EXCLUDE USING gist (
    tenant_id WITH =, person_id WITH =, kind WITH =, tstzrange(valid_from, valid_to) WITH &&)
);
COMMENT ON TABLE core.memberships IS
  'Staff memberships only (D4). Created only by core.accept_invitation() or core.create_staff_person().';
COMMENT ON COLUMN core.memberships.tenant_id IS 'class=internal';
COMMENT ON COLUMN core.memberships.id IS 'class=internal';
COMMENT ON COLUMN core.memberships.person_id IS 'class=internal';
COMMENT ON COLUMN core.memberships.kind IS 'class=internal';
COMMENT ON COLUMN core.memberships.title IS 'class=internal';
COMMENT ON COLUMN core.memberships.origin IS 'class=internal';
COMMENT ON COLUMN core.memberships.invitation_id IS 'class=internal';
COMMENT ON COLUMN core.memberships.valid_from IS 'class=internal';
COMMENT ON COLUMN core.memberships.valid_to IS 'class=internal';
COMMENT ON COLUMN core.memberships.status IS 'class=internal';
COMMENT ON COLUMN core.memberships.ended_reason IS 'class=internal';
COMMENT ON COLUMN core.memberships.row_version IS 'class=internal';
COMMENT ON COLUMN core.memberships.created_at IS 'class=internal';
COMMENT ON COLUMN core.memberships.updated_at IS 'class=internal';

CREATE TABLE core.role_grants (
  tenant_id uuid NOT NULL REFERENCES core.tenants (id),
  id uuid NOT NULL DEFAULT app.uuidv7(),
  membership_id uuid NOT NULL,
  role_id uuid NOT NULL REFERENCES core.roles (id),
  scope_object_type text
    CONSTRAINT role_grants_object_type_known
    CHECK (scope_object_type IN ('course_offering', 'section', 'assessment_delivery', 'exam_sitting')),
  -- A loose reference to the scoped object in another schema (D9).
  scope_object_id uuid,
  scope_key uuid GENERATED ALWAYS AS (
    coalesce(scope_object_id, '00000000-0000-0000-0000-000000000000'::uuid)) STORED,
  kind text NOT NULL DEFAULT 'standard'
    CONSTRAINT role_grants_kind_known CHECK (kind IN ('standard', 'delegation', 'break_glass')),
  status text NOT NULL DEFAULT 'requested'
    CONSTRAINT role_grants_status_known CHECK (status IN ('requested', 'approved', 'rejected', 'revoked')),
  purpose text CONSTRAINT role_grants_purpose_shape CHECK (char_length(purpose) BETWEEN 1 AND 500 AND purpose !~ '[[:cntrl:]]'),
  reason text CONSTRAINT role_grants_reason_shape CHECK (char_length(reason) BETWEEN 1 AND 500 AND reason !~ '[[:cntrl:]]'),
  valid_from timestamptz NOT NULL,
  valid_to timestamptz,
  requested_by uuid NOT NULL REFERENCES core.persons (id),
  requested_at timestamptz NOT NULL DEFAULT now(),
  approved_by uuid REFERENCES core.persons (id),
  approved_at timestamptz,
  second_approver_id uuid REFERENCES core.persons (id),
  revoked_at timestamptz,
  revoked_by uuid REFERENCES core.persons (id),
  revoke_reason text CONSTRAINT role_grants_revoke_reason_format CHECK (revoke_reason ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- Squawk: row_version is the D8 optimistic-lock counter, not a key.
  -- squawk-ignore prefer-bigint-over-int
  row_version integer NOT NULL DEFAULT 1 CONSTRAINT role_grants_row_version_positive CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, membership_id) REFERENCES core.memberships (tenant_id, id),
  CONSTRAINT role_grants_object_pair CHECK ((scope_object_type IS NULL) = (scope_object_id IS NULL)),
  CONSTRAINT role_grants_valid_range CHECK (valid_to IS NULL OR valid_to > valid_from),
  -- Approval rules that fail on NULL (data model 2.19.8, 02 D16): an
  -- approved or revoked grant always names its approver.
  CONSTRAINT approved_has_approver CHECK (
    status IN ('requested', 'rejected') OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  CONSTRAINT revoked_has_fields CHECK (
    (status = 'revoked') = (revoked_at IS NOT NULL)
    AND (status <> 'revoked' OR (revoked_by IS NOT NULL AND revoke_reason IS NOT NULL))),
  -- Break-glass: purpose-bound, at most 24 hours (review D6), and two
  -- distinct approvers, neither of them the requester (TEN-05).
  CONSTRAINT break_glass_rules CHECK (
    kind <> 'break_glass'
    OR (purpose IS NOT NULL AND valid_to IS NOT NULL
        AND valid_to <= valid_from + interval '24 hours'
        AND (status IN ('requested', 'rejected')
             OR (second_approver_id IS NOT NULL
                 AND second_approver_id IS DISTINCT FROM approved_by
                 AND second_approver_id IS DISTINCT FROM requested_by)))),
  CONSTRAINT second_approver_only_break_glass CHECK (kind = 'break_glass' OR second_approver_id IS NULL),
  -- No two live grants of the same role and scope for one membership at the
  -- same time. Rejected and revoked grants do not block a new request.
  CONSTRAINT role_grants_no_overlap EXCLUDE USING gist (
    tenant_id WITH =, membership_id WITH =, role_id WITH =, scope_key WITH =,
    tstzrange(valid_from, valid_to) WITH &&) WHERE (status IN ('requested', 'approved'))
);
COMMENT ON TABLE core.role_grants IS
  'Role grants with a lifecycle (D16): only approved, unrevoked rows give access. Never deleted.';
COMMENT ON COLUMN core.role_grants.tenant_id IS 'class=internal';
COMMENT ON COLUMN core.role_grants.id IS 'class=internal';
COMMENT ON COLUMN core.role_grants.membership_id IS 'class=internal';
COMMENT ON COLUMN core.role_grants.role_id IS 'class=internal';
COMMENT ON COLUMN core.role_grants.scope_object_type IS 'class=internal';
COMMENT ON COLUMN core.role_grants.scope_object_id IS 'class=internal';
COMMENT ON COLUMN core.role_grants.scope_key IS 'class=internal';
COMMENT ON COLUMN core.role_grants.kind IS 'class=internal';
COMMENT ON COLUMN core.role_grants.status IS 'class=internal';
COMMENT ON COLUMN core.role_grants.purpose IS 'class=internal';
COMMENT ON COLUMN core.role_grants.reason IS 'class=internal';
COMMENT ON COLUMN core.role_grants.valid_from IS 'class=internal';
COMMENT ON COLUMN core.role_grants.valid_to IS 'class=internal';
COMMENT ON COLUMN core.role_grants.requested_by IS 'class=internal';
COMMENT ON COLUMN core.role_grants.requested_at IS 'class=internal';
COMMENT ON COLUMN core.role_grants.approved_by IS 'class=internal';
COMMENT ON COLUMN core.role_grants.approved_at IS 'class=internal';
COMMENT ON COLUMN core.role_grants.second_approver_id IS 'class=internal';
COMMENT ON COLUMN core.role_grants.revoked_at IS 'class=internal';
COMMENT ON COLUMN core.role_grants.revoked_by IS 'class=internal';
COMMENT ON COLUMN core.role_grants.revoke_reason IS 'class=internal';
COMMENT ON COLUMN core.role_grants.row_version IS 'class=internal';
COMMENT ON COLUMN core.role_grants.created_at IS 'class=internal';
COMMENT ON COLUMN core.role_grants.updated_at IS 'class=internal';

-- ---------------------------------------------------------------------------
-- The role-grant guard (data model 2.19.8; 02 D16; threat model TOP-6).
-- SECURITY DEFINER, so RLS on the writer can never hide the membership or
-- the role and turn a check into NULL. It runs for every writer, so it is
-- the backstop behind the grant functions:
--   - a grant starts as `requested`, not back-dated; break-glass never on
--     an HQ role that inherits down; status moves only requested ->
--     approved | rejected and approved -> revoked;
--   - the grant's identity (membership, role, scope, kind, validity,
--     requester) never changes; approval and revocation fields are
--     write-once;
--   - nobody approves a grant to themselves; the approver differs from the
--     requester for roles that need approval, privileged roles, delegations
--     and break-glass;
--   - when a grant becomes approved: the membership and role are active,
--     max_grant_days holds, and no approved grant of the same person on a
--     conflicting role overlaps it in time and scope (same tenant, an
--     ancestor or descendant tenant, or the same object). The check runs
--     under the role-grant advisory lock (namespace 738685, key 3) and only
--     in READ COMMITTED, so two concurrent conflicting approvals are
--     serialized and the second one sees the first (02 D16).
-- ---------------------------------------------------------------------------
CREATE FUNCTION core.role_grants_guard() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_grantee uuid;
  v_member_status text;
  v_member_to timestamptz;
  v_role_status text;
  v_role_hq_inheriting boolean;
  v_needs_two boolean;
  v_max_days integer;
  v_conflict uuid;
BEGIN
  -- FOR KEY SHARE: a concurrent core.end_membership() (FOR UPDATE) waits,
  -- so a grant is never approved on a membership being ended (R3-8).
  SELECT m.person_id, m.status, m.valid_to
    INTO v_grantee, v_member_status, v_member_to
    FROM core.memberships m
   WHERE m.tenant_id = NEW.tenant_id AND m.id = NEW.membership_id
     FOR KEY SHARE;
  SELECT (r.requires_approval OR r.is_privileged), r.status, r.max_grant_days,
         (r.scope_level = 'hq' AND r.inherits_down)
    INTO v_needs_two, v_role_status, v_max_days, v_role_hq_inheriting
    FROM core.roles r
   WHERE r.id = NEW.role_id;
  IF v_grantee IS NULL OR v_needs_two IS NULL THEN
    RAISE EXCEPTION 'core.grant_target_missing: membership or role not found'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'requested' OR NEW.approved_by IS NOT NULL
       OR NEW.second_approver_id IS NOT NULL OR NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'core.grant_starts_requested: a grant starts as requested'
        USING ERRCODE = '23514';
    END IF;
    -- No back-dating (review D6), as for re-parenting: a small tolerance
    -- for clock and request time only.
    IF NEW.valid_from < pg_catalog.now() - interval '5 minutes' THEN
      RAISE EXCEPTION 'core.grant_backdated: a grant cannot start in the past'
        USING ERRCODE = '23514';
    END IF;
    -- Break-glass starts now, not later (review round 2, R2-D4): at most 5
    -- minutes ahead, for clock and request time only.
    IF NEW.kind = 'break_glass' AND NEW.valid_from > pg_catalog.now() + interval '5 minutes' THEN
      RAISE EXCEPTION 'core.break_glass_future: a break-glass grant starts now'
        USING ERRCODE = '23514';
    END IF;
    -- Break-glass stays narrow (02 D3, TEN-05; review B1): never on an HQ
    -- role that inherits down, which would cover every tenant.
    IF NEW.kind = 'break_glass' AND v_role_hq_inheriting THEN
      RAISE EXCEPTION 'core.break_glass_too_wide: break-glass is never on an inheriting HQ role'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    IF NEW.membership_id IS DISTINCT FROM OLD.membership_id
       OR NEW.role_id IS DISTINCT FROM OLD.role_id
       OR NEW.scope_object_type IS DISTINCT FROM OLD.scope_object_type
       OR NEW.scope_object_id IS DISTINCT FROM OLD.scope_object_id
       OR NEW.kind IS DISTINCT FROM OLD.kind
       OR NEW.purpose IS DISTINCT FROM OLD.purpose
       OR NEW.reason IS DISTINCT FROM OLD.reason
       OR NEW.valid_from IS DISTINCT FROM OLD.valid_from
       OR NEW.valid_to IS DISTINCT FROM OLD.valid_to
       OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
       OR NEW.requested_at IS DISTINCT FROM OLD.requested_at THEN
      RAISE EXCEPTION 'core.grant_immutable: a grant''s role, scope and validity never change'
        USING ERRCODE = '23514';
    END IF;
    IF (OLD.approved_by IS NOT NULL AND NEW.approved_by IS DISTINCT FROM OLD.approved_by)
       OR (OLD.approved_at IS NOT NULL AND NEW.approved_at IS DISTINCT FROM OLD.approved_at)
       OR (OLD.second_approver_id IS NOT NULL
           AND NEW.second_approver_id IS DISTINCT FROM OLD.second_approver_id)
       OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
       OR (OLD.revoked_by IS NOT NULL AND NEW.revoked_by IS DISTINCT FROM OLD.revoked_by)
       OR (OLD.revoke_reason IS NOT NULL AND NEW.revoke_reason IS DISTINCT FROM OLD.revoke_reason) THEN
      RAISE EXCEPTION 'core.grant_write_once: approval and revocation fields are written once'
        USING ERRCODE = '23514';
    END IF;
    IF NOT (NEW.status = OLD.status
            OR (OLD.status = 'requested' AND NEW.status IN ('approved', 'rejected'))
            OR (OLD.status = 'approved' AND NEW.status = 'revoked')) THEN
      RAISE EXCEPTION 'core.grant_transition: status % cannot become %', OLD.status, NEW.status
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- IS NOT DISTINCT FROM: v_grantee is never NULL here, so a NULL approver
  -- (a grant still requested) does not match, and a set one is compared
  -- exactly (2.19.8).
  IF NEW.approved_by IS NOT DISTINCT FROM v_grantee
     OR NEW.second_approver_id IS NOT DISTINCT FROM v_grantee THEN
    RAISE EXCEPTION 'core.grant_self_approval: a person cannot approve a grant to themselves'
      USING ERRCODE = '42501';
  END IF;
  IF (v_needs_two OR NEW.kind <> 'standard')
     AND NEW.approved_by IS NOT DISTINCT FROM NEW.requested_by THEN
    RAISE EXCEPTION 'core.grant_approver_is_requester: the approver must differ from the requester'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'approved' AND (TG_OP = 'INSERT' OR OLD.status <> 'approved') THEN
    IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'core.grant_isolation: grants are approved only in READ COMMITTED'
        USING ERRCODE = '25001';
    END IF;
    IF v_member_status <> 'active' OR (v_member_to IS NOT NULL AND v_member_to <= pg_catalog.now()) THEN
      RAISE EXCEPTION 'core.grant_membership_inactive: the membership is not active'
        USING ERRCODE = '42501';
    END IF;
    IF v_role_status <> 'active' THEN
      RAISE EXCEPTION 'core.grant_role_retired: the role is retired' USING ERRCODE = '42501';
    END IF;
    IF v_max_days IS NOT NULL
       AND (NEW.valid_to IS NULL
            OR NEW.valid_to > NEW.valid_from + pg_catalog.make_interval(days => v_max_days)) THEN
      RAISE EXCEPTION 'core.grant_too_long: the grant is longer than the role allows'
        USING ERRCODE = '23514';
    END IF;

    -- Two-key form: the IVU namespace and the role-grant key (apps/api/AGENTS.md,
    -- platform/db/advisory-locks.ts).
    PERFORM pg_catalog.pg_advisory_xact_lock(738685, 3);
    SELECT g.id INTO v_conflict
      FROM core.role_grants g
      JOIN core.memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
      JOIN core.role_conflicts c
        ON c.role_a_id = LEAST(g.role_id, NEW.role_id)
       AND c.role_b_id = GREATEST(g.role_id, NEW.role_id)
     WHERE m.person_id = v_grantee
       AND g.status = 'approved'
       AND g.revoked_at IS NULL
       AND NOT (g.tenant_id = NEW.tenant_id AND g.id = NEW.id)
       AND tstzrange(g.valid_from, g.valid_to) && tstzrange(NEW.valid_from, NEW.valid_to)
       AND (EXISTS (SELECT 1 FROM core.tenant_closure t
                     WHERE (t.ancestor_id = g.tenant_id AND t.descendant_id = NEW.tenant_id)
                        OR (t.ancestor_id = NEW.tenant_id AND t.descendant_id = g.tenant_id))
            OR (g.scope_object_id IS NOT NULL AND g.scope_object_id = NEW.scope_object_id))
     LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'core.grant_conflict: the role conflicts with an existing grant (separation of duties)'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION core.role_grants_guard() IS
  'Role-grant backstop (2.19.8, D16): lifecycle, approver rules and separation of duties.';

CREATE TRIGGER role_grants_guard BEFORE INSERT OR UPDATE ON core.role_grants
  FOR EACH ROW EXECUTE FUNCTION core.role_grants_guard();

CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON core.invitations
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON core.memberships
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();
CREATE TRIGGER keep_tenant_key BEFORE UPDATE ON core.role_grants
  FOR EACH ROW EXECUTE FUNCTION app.refuse_tenant_key_change();

-- ---------------------------------------------------------------------------
-- Row-level security (kind T, D3)
-- ---------------------------------------------------------------------------

ALTER TABLE core.invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.invitations FORCE ROW LEVEL SECURITY;
ALTER TABLE core.memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE core.role_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.role_grants FORCE ROW LEVEL SECURITY;

CREATE POLICY t_select ON core.invitations FOR SELECT TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_select ON core.invitations FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY fn_select ON core.invitations FOR SELECT TO fn_core_memberships, fn_core_person_links
  USING (true);
CREATE POLICY fn_insert ON core.invitations FOR INSERT TO fn_core_memberships
  WITH CHECK (true);
CREATE POLICY fn_update ON core.invitations FOR UPDATE TO fn_core_memberships
  USING (true) WITH CHECK (true);

-- Staff of a tenant see its memberships; every person sees their own (the
-- server loads a caller's memberships to build their scope, TEN-04).
CREATE POLICY t_select ON core.memberships FOR SELECT TO app_api
  USING (
    tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
    OR person_id = (SELECT app.person_id()));
CREATE POLICY t_update ON core.memberships FOR UPDATE TO app_api
  USING (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]))
  WITH CHECK (tenant_id = ANY ((SELECT app.tenant_ids())::uuid[]));
CREATE POLICY hq_select ON core.memberships FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY hq_update ON core.memberships FOR UPDATE TO app_api_hq
  USING ((SELECT app.scope_all()))
  WITH CHECK ((SELECT app.scope_all()));
CREATE POLICY fn_select ON core.memberships FOR SELECT
  TO fn_core_memberships, fn_core_person_links, fn_core_grants, fn_core_identity
  USING (true);
CREATE POLICY fn_insert ON core.memberships FOR INSERT TO fn_core_memberships
  WITH CHECK (true);
CREATE POLICY fn_update ON core.memberships FOR UPDATE TO fn_core_memberships
  USING (true) WITH CHECK (true);
-- The role-grant guard only locks the membership row (FOR KEY SHARE needs an
-- UPDATE right and policy); WITH CHECK (false) means it can never change it.
CREATE POLICY fn_grants_lock ON core.memberships FOR UPDATE TO fn_core_grants
  USING (true) WITH CHECK (false);

-- Staff of a tenant see its grants; every person sees the grants of their
-- own memberships.
CREATE POLICY t_select ON core.role_grants FOR SELECT TO app_api
  USING (
    tenant_id = ANY ((SELECT app.tenant_ids())::uuid[])
    OR (tenant_id, membership_id) IN (
      SELECT m.tenant_id, m.id FROM core.memberships m
       WHERE m.person_id = (SELECT app.person_id())));
CREATE POLICY hq_select ON core.role_grants FOR SELECT TO app_api_hq
  USING ((SELECT app.scope_all()));
CREATE POLICY fn_select ON core.role_grants FOR SELECT
  TO fn_core_grants, fn_core_identity, fn_core_memberships
  USING (true);
CREATE POLICY fn_insert ON core.role_grants FOR INSERT TO fn_core_grants
  WITH CHECK (true);
CREATE POLICY fn_update ON core.role_grants FOR UPDATE TO fn_core_grants
  USING (true) WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts).
-- No app role inserts any of these tables (D3); app roles update only a
-- membership's title. Status and validity change only through the functions.
-- ---------------------------------------------------------------------------

-- migration-safety: allow AUDIT_SCHEMA -- reason: the text gate reads the guard's `TG_OP = 'INSERT'` and the trigger's `INSERT OR UPDATE ON` as unqualified DML in a file whose function sets search_path; no statement here touches the audit schema
-- migration-safety: allow GRANT, SECURITY_DEFINER, OWNER_TO -- reason: exact manifest grants; the role-grant guard is owned by the NOLOGIN fn_core_grants (D3, 2.19.8)
GRANT SELECT ON core.invitations, core.memberships, core.role_grants TO app_api, app_api_hq;
GRANT UPDATE (title, row_version, updated_at) ON core.memberships TO app_api, app_api_hq;
GRANT SELECT, INSERT ON core.invitations, core.memberships TO fn_core_memberships;
GRANT UPDATE (status, accepted_at, accepted_person_id, row_version, updated_at)
  ON core.invitations TO fn_core_memberships;
GRANT UPDATE (status, valid_to, ended_reason, row_version, updated_at)
  ON core.memberships TO fn_core_memberships;
GRANT SELECT (tenant_id, id, person_id, kind, origin, invitation_id, status, valid_from,
              valid_to)
  ON core.memberships TO fn_core_person_links, fn_core_grants, fn_core_identity;
GRANT SELECT (tenant_id, id, accepted_person_id) ON core.invitations TO fn_core_person_links;
GRANT UPDATE (row_version) ON core.memberships TO fn_core_grants;
GRANT SELECT, INSERT ON core.role_grants TO fn_core_grants;
GRANT UPDATE (status, approved_by, approved_at, second_approver_id, revoked_at, revoked_by,
              revoke_reason, row_version, updated_at)
  ON core.role_grants TO fn_core_grants;
GRANT SELECT ON core.role_grants TO fn_core_identity, fn_core_memberships;
-- The conflict and permission checks read the tree (kind G, read-only).
GRANT SELECT ON core.tenant_closure TO fn_core_grants, fn_core_memberships, fn_core_identity;

-- The guard runs as fn_core_grants. Trigger functions run without an
-- EXECUTE check, so nobody gets EXECUTE. Privileges first: the ACL moves
-- with the ownership.
REVOKE ALL ON FUNCTION core.role_grants_guard() FROM PUBLIC;
GRANT CREATE ON SCHEMA core TO fn_core_grants;
ALTER FUNCTION core.role_grants_guard() OWNER TO fn_core_grants;
REVOKE CREATE ON SCHEMA core FROM fn_core_grants;
