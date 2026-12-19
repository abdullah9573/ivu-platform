-- The role catalog (database design D2 kind R, D16, D23; data model 2.2,
-- 4.4, 4.5, DM-12; FMS-09; Milestone 0 task 12).
--
-- core.roles, core.permissions, core.role_permissions,
-- core.role_grantability, core.role_removability and core.role_conflicts
-- are HQ-defined reference
-- data: authored and second-approved in the control plane and pushed to
-- every cell, with the same UUIDs, by app_refdata_sync. App roles and the
-- function owners only read them; no other role writes them (the RLS
-- manifest check fails otherwise).
--
-- The starter catalog of data model 4.5 is seeded here by the owner (the
-- manifest allows app_migrator seeds on R tables). It is "to be confirmed
-- with HQ" (DM-5); the control plane replaces it through app_refdata_sync.
-- core.sod_rules (object-level separation as data) comes with the first
-- workflow that needs it.
--
-- migration-safety: allow AUDIT_SCHEMA -- reason: the seeded permission code 'audit.event.read' (data model 4.5) looks like an audit-schema name to the text gate; no statement here touches the audit schema

CREATE TABLE core.roles (
  id uuid PRIMARY KEY,
  code text NOT NULL CONSTRAINT roles_code_format CHECK (code ~ '^[a-z][a-z0-9_]{0,63}$'),
  name text NOT NULL CONSTRAINT roles_name_shape CHECK (char_length(name) BETWEEN 1 AND 200 AND name !~ '[[:cntrl:]]'),
  description text NOT NULL DEFAULT ''
    CONSTRAINT roles_description_shape CHECK (char_length(description) <= 2000),
  scope_level text NOT NULL
    CONSTRAINT roles_scope_level_known
    CHECK (scope_level IN ('hq', 'region', 'country', 'franchise', 'centre', 'self')),
  object_scope_type text
    CONSTRAINT roles_object_scope_known
    CHECK (object_scope_type IN ('course_offering', 'section', 'assessment_delivery', 'exam_sitting')),
  inherits_down boolean NOT NULL DEFAULT false,
  -- 02 D3: false by default; only an HQ-root grant on a role with this flag
  -- may give all-tenant scope.
  allows_global_scope boolean NOT NULL DEFAULT false,
  requires_mfa boolean NOT NULL DEFAULT true,
  is_privileged boolean NOT NULL DEFAULT false,
  requires_approval boolean NOT NULL DEFAULT false,
  -- Squawk: a day count, not a key.
  -- squawk-ignore prefer-bigint-over-int
  max_grant_days integer CONSTRAINT roles_max_grant_days_positive CHECK (max_grant_days BETWEEN 1 AND 3660),
  status text NOT NULL DEFAULT 'active' CONSTRAINT roles_status_known CHECK (status IN ('active', 'retired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT roles_code_unique UNIQUE (code),
  -- 02 D3 rule 3: platform_admin never gets all-tenant scope; global scope
  -- also needs inherits_down, and self roles are never granted.
  CONSTRAINT roles_platform_admin_not_global CHECK (code <> 'platform_admin' OR NOT allows_global_scope),
  CONSTRAINT roles_global_needs_inherit CHECK (NOT allows_global_scope OR (inherits_down AND scope_level = 'hq' AND object_scope_type IS NULL)),
  CONSTRAINT roles_privileged_needs_mfa CHECK (NOT is_privileged OR requires_mfa)
);
COMMENT ON TABLE core.roles IS
  'Role catalog (D16, kind R): HQ-defined, synced by app_refdata_sync.';
COMMENT ON COLUMN core.roles.id IS 'class=public';
COMMENT ON COLUMN core.roles.code IS 'class=public';
COMMENT ON COLUMN core.roles.name IS 'class=public';
COMMENT ON COLUMN core.roles.description IS 'class=public';
COMMENT ON COLUMN core.roles.scope_level IS 'class=public';
COMMENT ON COLUMN core.roles.object_scope_type IS 'class=public';
COMMENT ON COLUMN core.roles.inherits_down IS 'class=public';
COMMENT ON COLUMN core.roles.allows_global_scope IS 'class=internal';
COMMENT ON COLUMN core.roles.requires_mfa IS 'class=public';
COMMENT ON COLUMN core.roles.is_privileged IS 'class=internal';
COMMENT ON COLUMN core.roles.requires_approval IS 'class=internal';
COMMENT ON COLUMN core.roles.max_grant_days IS 'class=internal';
COMMENT ON COLUMN core.roles.status IS 'class=public';
COMMENT ON COLUMN core.roles.created_at IS 'class=internal';
COMMENT ON COLUMN core.roles.updated_at IS 'class=internal';

CREATE TABLE core.permissions (
  code text PRIMARY KEY
    CONSTRAINT permissions_code_format
    CHECK (code ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$'),
  module text NOT NULL CONSTRAINT permissions_module_format CHECK (module ~ '^[a-z][a-z0-9_]{0,63}$'),
  description text NOT NULL DEFAULT ''
    CONSTRAINT permissions_description_shape CHECK (char_length(description) <= 2000),
  is_sensitive boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT permissions_module_prefix CHECK (pg_catalog.split_part(code, '.', 1) = module)
);
COMMENT ON TABLE core.permissions IS
  'Permission codes module.resource.action (D16, kind R), defined in code next to the endpoints.';
COMMENT ON COLUMN core.permissions.code IS 'class=public';
COMMENT ON COLUMN core.permissions.module IS 'class=public';
COMMENT ON COLUMN core.permissions.description IS 'class=public';
COMMENT ON COLUMN core.permissions.is_sensitive IS 'class=internal';
COMMENT ON COLUMN core.permissions.created_at IS 'class=internal';

CREATE TABLE core.role_permissions (
  role_id uuid NOT NULL REFERENCES core.roles (id),
  permission_code text NOT NULL REFERENCES core.permissions (code),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (role_id, permission_code)
);
COMMENT ON TABLE core.role_permissions IS 'Permissions of each role (kind R).';
COMMENT ON COLUMN core.role_permissions.role_id IS 'class=public';
COMMENT ON COLUMN core.role_permissions.permission_code IS 'class=public';
COMMENT ON COLUMN core.role_permissions.created_at IS 'class=internal';
CREATE INDEX role_permissions_permission_idx ON core.role_permissions (permission_code);

CREATE TABLE core.role_grantability (
  grantor_role_id uuid NOT NULL REFERENCES core.roles (id),
  grantable_role_id uuid NOT NULL REFERENCES core.roles (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (grantor_role_id, grantable_role_id)
);
COMMENT ON TABLE core.role_grantability IS
  'Which role may grant which role (D16, kind R); replaces the v1 uuid[] array.';
COMMENT ON COLUMN core.role_grantability.grantor_role_id IS 'class=public';
COMMENT ON COLUMN core.role_grantability.grantable_role_id IS 'class=public';
COMMENT ON COLUMN core.role_grantability.created_at IS 'class=internal';
CREATE INDEX role_grantability_grantable_idx ON core.role_grantability (grantable_role_id);

-- Who may take a role away (review round 3, R3-3): ending a membership,
-- offboarding or signing out a person who holds a role needs a current
-- grant of a role listed here as its remover. Separate from grantability,
-- because appointing (for example academic staff, by the registrar) and
-- removing (by the HQ staff administrator) are different duties.
CREATE TABLE core.role_removability (
  remover_role_id uuid NOT NULL REFERENCES core.roles (id),
  removable_role_id uuid NOT NULL REFERENCES core.roles (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (remover_role_id, removable_role_id)
);
COMMENT ON TABLE core.role_removability IS
  'Which role may remove holders of which role (target protection, R3-3; kind R).';
COMMENT ON COLUMN core.role_removability.remover_role_id IS 'class=public';
COMMENT ON COLUMN core.role_removability.removable_role_id IS 'class=public';
COMMENT ON COLUMN core.role_removability.created_at IS 'class=internal';
CREATE INDEX role_removability_removable_idx ON core.role_removability (removable_role_id);

CREATE TABLE core.role_conflicts (
  role_a_id uuid NOT NULL REFERENCES core.roles (id),
  role_b_id uuid NOT NULL REFERENCES core.roles (id),
  reason text NOT NULL CONSTRAINT role_conflicts_reason_format CHECK (reason ~ '^[a-z][a-z0-9_]{0,63}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (role_a_id, role_b_id),
  -- Each pair is stored once (D16).
  CONSTRAINT role_conflicts_ordered CHECK (role_a_id < role_b_id)
);
COMMENT ON TABLE core.role_conflicts IS
  'Static separation of duties (D16, kind R), checked across overlapping scopes.';
COMMENT ON COLUMN core.role_conflicts.role_a_id IS 'class=public';
COMMENT ON COLUMN core.role_conflicts.role_b_id IS 'class=public';
COMMENT ON COLUMN core.role_conflicts.reason IS 'class=public';
COMMENT ON COLUMN core.role_conflicts.created_at IS 'class=internal';
CREATE INDEX role_conflicts_b_idx ON core.role_conflicts (role_b_id);

-- ---------------------------------------------------------------------------
-- Starter catalog (data model 4.5; DM-5: to be confirmed with HQ). Fixed
-- UUIDv7-shaped ids, the same in every cell (D23). MFA for every staff
-- role; HQ privileged roles need phishing-resistant MFA (decision log
-- 2026-12-17), derived from scope_level = 'hq' AND is_privileged.
-- ---------------------------------------------------------------------------

INSERT INTO core.roles (id, code, name, scope_level, object_scope_type, inherits_down,
                        allows_global_scope, requires_mfa, is_privileged, requires_approval)
VALUES
  ('019b2a00-0000-7000-8000-000000000101', 'student', 'Student', 'self', NULL, false, false, false, false, false),
  ('019b2a00-0000-7000-8000-000000000102', 'applicant', 'Applicant', 'self', NULL, false, false, false, false, false),
  ('019b2a00-0000-7000-8000-000000000103', 'counsellor', 'Counsellor', 'franchise', NULL, false, false, true, false, false),
  ('019b2a00-0000-7000-8000-000000000104', 'centre_manager', 'Centre manager', 'centre', NULL, false, false, true, false, false),
  ('019b2a00-0000-7000-8000-000000000105', 'invigilator', 'Invigilator', 'centre', 'exam_sitting', false, false, true, false, false),
  ('019b2a00-0000-7000-8000-000000000106', 'franchise_admin', 'Franchise administrator', 'franchise', NULL, true, false, true, true, true),
  ('019b2a00-0000-7000-8000-000000000107', 'finance_officer', 'Finance officer', 'franchise', NULL, false, false, true, false, false),
  ('019b2a00-0000-7000-8000-000000000108', 'finance_approver', 'Finance approver', 'franchise', NULL, false, false, true, true, true),
  ('019b2a00-0000-7000-8000-000000000109', 'registrar', 'Registrar', 'hq', NULL, true, true, true, true, true),
  ('019b2a00-0000-7000-8000-00000000010a', 'academic_reviewer', 'Academic reviewer', 'hq', NULL, true, false, true, false, false),
  ('019b2a00-0000-7000-8000-00000000010b', 'examiner', 'Examiner', 'hq', 'course_offering', false, false, true, true, true),
  ('019b2a00-0000-7000-8000-00000000010c', 'marker', 'Marker', 'hq', 'section', false, false, true, false, false),
  ('019b2a00-0000-7000-8000-00000000010d', 'academic_board', 'Academic board member', 'hq', NULL, true, false, true, true, true),
  ('019b2a00-0000-7000-8000-00000000010e', 'privacy_officer', 'Privacy officer', 'hq', NULL, true, false, true, true, true),
  ('019b2a00-0000-7000-8000-00000000010f', 'security_auditor', 'Security auditor', 'hq', NULL, true, false, true, true, true),
  ('019b2a00-0000-7000-8000-000000000110', 'platform_admin', 'Platform administrator', 'hq', NULL, true, false, true, true, true),
  -- HQ staff administration (review round 2, flagged for owner review):
  -- the three staff-management permissions live here, not with the
  -- registrar, so the people who manage staff are not the people who
  -- manage academic records or audit them.
  ('019b2a00-0000-7000-8000-000000000111', 'hq_staff_admin', 'HQ staff administrator', 'hq', NULL, true, false, true, true, true);

INSERT INTO core.permissions (code, module, is_sensitive)
VALUES
  ('classroom.session.join', 'classroom', false),
  ('assessment.attempt.submit', 'assessment', false),
  ('sis.record.read_own', 'sis', false),
  ('admissions.application.write_own', 'admissions', false),
  ('admissions.lead.manage', 'admissions', false),
  ('admissions.application.review', 'admissions', false),
  ('franchise.room.manage', 'franchise', false),
  ('franchise.booking.manage', 'franchise', false),
  ('assessment.session.open', 'assessment', false),
  ('assessment.incident.record', 'assessment', false),
  ('core.role_grant.manage', 'core', false),
  ('franchise.dashboard.read', 'franchise', false),
  ('finance.invoice.issue', 'finance', false),
  ('finance.refund.approve', 'finance', false),
  ('sis.record.manage', 'sis', false),
  ('assessment.grade.release', 'assessment', false),
  ('credentials.credential.issue', 'credentials', false),
  ('curriculum.version.review', 'curriculum', false),
  ('assessment.moderation.resolve', 'assessment', false),
  ('assessment.grade.propose', 'assessment', false),
  ('curriculum.version.approve', 'curriculum', false),
  ('credentials.award.approve', 'credentials', false),
  ('privacy.dsr.manage', 'privacy', true),
  ('privacy.legal_hold.manage', 'privacy', true),
  ('audit.event.read', 'audit', true),
  ('core.access_review.read', 'core', false),
  -- Checked inside the identity write functions (review S1, N11).
  ('core.membership.manage', 'core', false),
  ('core.person.offboard', 'core', false),
  ('core.session.revoke', 'core', false);

INSERT INTO core.role_permissions (role_id, permission_code)
SELECT r.id, p.code
  FROM (VALUES
    ('student', 'classroom.session.join'),
    ('student', 'assessment.attempt.submit'),
    ('student', 'sis.record.read_own'),
    ('applicant', 'admissions.application.write_own'),
    ('counsellor', 'admissions.lead.manage'),
    ('counsellor', 'admissions.application.review'),
    ('centre_manager', 'franchise.room.manage'),
    ('centre_manager', 'franchise.booking.manage'),
    ('invigilator', 'assessment.session.open'),
    ('invigilator', 'assessment.incident.record'),
    ('franchise_admin', 'core.role_grant.manage'),
    ('franchise_admin', 'franchise.dashboard.read'),
    ('franchise_admin', 'core.membership.manage'),
    ('franchise_admin', 'core.person.offboard'),
    ('franchise_admin', 'core.session.revoke'),
    ('hq_staff_admin', 'core.membership.manage'),
    ('hq_staff_admin', 'core.person.offboard'),
    ('hq_staff_admin', 'core.session.revoke'),
    ('finance_officer', 'finance.invoice.issue'),
    ('finance_approver', 'finance.refund.approve'),
    ('registrar', 'sis.record.manage'),
    ('registrar', 'assessment.grade.release'),
    ('registrar', 'credentials.credential.issue'),
    ('academic_reviewer', 'curriculum.version.review'),
    ('examiner', 'assessment.moderation.resolve'),
    ('marker', 'assessment.grade.propose'),
    ('academic_board', 'curriculum.version.approve'),
    ('academic_board', 'credentials.award.approve'),
    ('privacy_officer', 'privacy.dsr.manage'),
    ('privacy_officer', 'privacy.legal_hold.manage'),
    ('security_auditor', 'audit.event.read'),
    ('security_auditor', 'core.access_review.read')
  ) AS v (role_code, permission_code)
  JOIN core.roles r ON r.code = v.role_code
  JOIN core.permissions p ON p.code = v.permission_code;

-- Who may grant what (4.4). Franchise admins grant local roles only; the
-- registrar appoints academic staff; only the HQ staff administrator
-- appoints franchise admins, and it also grants the local roles (review
-- round 4, R4-D3). HQ privileged roles (hq_staff_admin included) have no
-- grantor in the starter catalog: their first holders are set up by the
-- bootstrap runbook (DM-5, docs/runbooks/hq-bootstrap-grants.md).
INSERT INTO core.role_grantability (grantor_role_id, grantable_role_id)
SELECT g.id, t.id
  FROM (VALUES
    ('franchise_admin', 'counsellor'),
    ('franchise_admin', 'centre_manager'),
    ('franchise_admin', 'invigilator'),
    ('franchise_admin', 'finance_officer'),
    ('franchise_admin', 'finance_approver'),
    ('registrar', 'academic_reviewer'),
    ('registrar', 'examiner'),
    ('registrar', 'marker'),
    -- The HQ staff administrator appoints franchise admins and local staff;
    -- academic staff stay with the registrar (R3-3, R4-D3).
    ('hq_staff_admin', 'franchise_admin'),
    ('hq_staff_admin', 'counsellor'),
    ('hq_staff_admin', 'centre_manager'),
    ('hq_staff_admin', 'invigilator'),
    ('hq_staff_admin', 'finance_officer')
  ) AS v (grantor, grantable)
  JOIN core.roles g ON g.code = v.grantor
  JOIN core.roles t ON t.code = v.grantable;

-- Who may remove what (R3-3): the HQ staff administrator removes franchise
-- and local staff and academic staff; a franchise admin removes its local
-- staff. Nobody removes an HQ privileged holder in the application yet: the
-- runbook does (docs/runbooks/hq-bootstrap-grants.md).
INSERT INTO core.role_removability (remover_role_id, removable_role_id)
SELECT g.id, t.id
  FROM (VALUES
    ('franchise_admin', 'counsellor'),
    ('franchise_admin', 'centre_manager'),
    ('franchise_admin', 'invigilator'),
    ('franchise_admin', 'finance_officer'),
    ('franchise_admin', 'finance_approver'),
    ('hq_staff_admin', 'franchise_admin'),
    ('hq_staff_admin', 'counsellor'),
    ('hq_staff_admin', 'centre_manager'),
    ('hq_staff_admin', 'invigilator'),
    ('hq_staff_admin', 'finance_officer'),
    ('hq_staff_admin', 'finance_approver'),
    ('hq_staff_admin', 'academic_reviewer'),
    ('hq_staff_admin', 'examiner'),
    ('hq_staff_admin', 'marker')
  ) AS v (grantor, grantable)
  JOIN core.roles g ON g.code = v.grantor
  JOIN core.roles t ON t.code = v.grantable;

-- Static separation of duties (4.4, 4.5): issuing and approving money,
-- marking and moderating, administering and auditing.
INSERT INTO core.role_conflicts (role_a_id, role_b_id, reason)
SELECT LEAST(a.id, b.id), GREATEST(a.id, b.id), v.reason
  FROM (VALUES
    ('finance_officer', 'finance_approver', 'issue_and_approve_money'),
    ('marker', 'examiner', 'mark_and_moderate'),
    ('platform_admin', 'security_auditor', 'administer_and_audit'),
    ('hq_staff_admin', 'registrar', 'staff_and_records'),
    ('hq_staff_admin', 'security_auditor', 'administer_and_audit'),
    ('hq_staff_admin', 'examiner', 'staff_and_assessment'),
    ('hq_staff_admin', 'marker', 'staff_and_assessment'),
    ('hq_staff_admin', 'academic_reviewer', 'staff_and_assessment'),
    ('hq_staff_admin', 'finance_approver', 'staff_and_money')
  ) AS v (role_a, role_b, reason)
  JOIN core.roles a ON a.code = v.role_a
  JOIN core.roles b ON b.code = v.role_b;

-- ---------------------------------------------------------------------------
-- Grants (they must match apps/api/src/platform/db/checks/rls-manifest.ts).
-- Kind R: app roles and the function owners read; only app_refdata_sync
-- writes (D2). Junction rows can be removed by the sync, catalog rows only
-- retired (status), never deleted.
-- ---------------------------------------------------------------------------

-- migration-safety: allow GRANT -- reason: R tables are read by app roles and the identity function owners and written only by app_refdata_sync (D2, D16)
GRANT USAGE ON SCHEMA core TO app_worker, app_refdata_sync;
GRANT SELECT ON core.roles, core.permissions, core.role_permissions, core.role_grantability,
  core.role_removability, core.role_conflicts TO app_api, app_api_hq, app_worker;
GRANT SELECT, INSERT, UPDATE ON core.roles, core.permissions TO app_refdata_sync;
GRANT SELECT, INSERT, UPDATE, DELETE ON core.role_permissions, core.role_grantability,
  core.role_removability, core.role_conflicts TO app_refdata_sync;
GRANT SELECT ON core.roles, core.role_grantability, core.role_conflicts TO fn_core_grants;
-- Target protection (core.holds_unremovable_role) and revocation read who
-- may remove what (R3-3).
GRANT SELECT ON core.role_removability TO fn_core_memberships, fn_core_identity, fn_core_grants;
GRANT SELECT ON core.roles TO fn_core_identity, fn_core_memberships;
-- core.has_permission() runs as the function owners that check permissions.
GRANT SELECT ON core.role_permissions TO fn_core_memberships, fn_core_identity;
