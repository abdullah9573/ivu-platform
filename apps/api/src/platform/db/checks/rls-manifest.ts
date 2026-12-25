// The reviewed RLS manifest (database design D2, D3; threat model PG-1). Every
// table in a managed schema (schemas.ts) must be listed here with its kind
// and the exact grants each role has. The database checks fail on any table,
// grant or policy that this list does not explain.
//
// Kinds (D2): R global reference, G global HQ-operational, Gr global registry
// with RLS, Gx restricted exam content, C section-scoped, T tenant-owned,
// S student-keyed academic, H HQ-owned with a handling tenant, M mixed tenant
// and student, Pn person-keyed.
//
// Task 8 adds the first entries (`ref.*` and the tenant tree), task 9 the
// `audit` tables, task 10 the core outbox, idempotency keys and status
// history, task 12 persons, accounts, memberships, grants and the role
// catalog, Milestone 1 task 7 the notifications tables, Milestone 1 task 17
// the ledger core. Every later table adds its own entry in the same pull
// request as its migration.

export const TABLE_KINDS = ['R', 'G', 'Gr', 'Gx', 'C', 'T', 'S', 'H', 'M', 'Pn'] as const;
export type TableKind = (typeof TABLE_KINDS)[number];

/** Kinds that need no RLS (D2): access is controlled by table grants alone. */
export const KINDS_WITHOUT_RLS: readonly TableKind[] = ['R', 'G', 'Gx'];

export const TABLE_PRIVILEGES = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
] as const;
export type TablePrivilege = (typeof TABLE_PRIVILEGES)[number];

export interface ManifestTable {
  /** Schema-qualified name, for example `core.tenants`. */
  readonly table: string;
  readonly kind: TableKind;
  /**
   * Columns that decide who may see a row (D2): `tenant_id` for T,
   * `student_id` for S, the person or handling-tenant columns for H, M, Pn
   * and C. Empty for R, G, Gr and Gx unless a policy reads a column.
   */
  readonly scopeColumns: readonly string[];
  /**
   * Set when this release's post-deploy migration drops the table (expand
   * and contract, D20). The entry then passes whether or not the table
   * exists; while it exists, every RLS, policy, grant and classification
   * rule still applies to it. Remove the entry in the next release.
   */
  readonly dropping?: boolean;
  /**
   * Set for the four scope-defining tables (D2): only this NOLOGIN function
   * owner role may write them.
   */
  readonly scopeDefining?: { readonly functionOwner: string };
  /**
   * Every grant on the table, per role (the owner app_migrator excluded). A
   * policy for a role and command is valid only if the grant is listed.
   */
  readonly grants: Readonly<Record<string, readonly TablePrivilege[]>>;
  /**
   * Column-level grants (`GRANT SELECT (col) ON t TO role`), per role and
   * column. Each must be listed here; on a child partition they are never
   * allowed (D3).
   */
  /**
   * Commands for which a policy `TO app_migrator` (the table owner) is
   * allowed. Only for a FORCE RLS table that reviewed migrations must write;
   * any other owner policy fails the check.
   */
  readonly ownerPolicies?: readonly ('SELECT' | 'INSERT' | 'UPDATE' | 'DELETE')[];
  /**
   * Indexes on a kind T table that may lead with another column than
   * tenant_id, each with its exact column list. Each needs a decision-log
   * row (D3 exception); the only one is the cross-tenant relay index of an
   * outbox. The check refuses it on a table any role but app_outbox_relay
   * can read, and a unit test allows it only on core.outbox (R2-N1).
   */
  readonly tenantKeyExceptions?: readonly {
    readonly index: string;
    readonly columns: readonly string[];
  }[];
  readonly columnGrants?: Readonly<
    Record<string, Readonly<Record<string, readonly TablePrivilege[]>>>
  >;
}

/** The NOLOGIN owner of core.create_tenant() and core.reparent_tenant(). */
const TENANCY_OWNER = 'fn_core_tenancy';
/** Owner of the person, invitation and membership write functions (task 12). */
const MEMBERSHIPS_OWNER = 'fn_core_memberships';
/** Owner of core.apply_person_link(), the only writer of person links (task 12). */
const PERSON_LINKS_OWNER = 'fn_core_person_links';
/** Owner of the role-grant functions and the role-grant guard (task 12). */
const GRANTS_OWNER = 'fn_core_grants';
/** Owner of the account, session and service lookups and offboarding (task 12). */
const IDENTITY_OWNER = 'fn_core_identity';
/** Owner of the ledger write functions, the only writer of the ledger (Milestone 1 task 17). */
const LEDGER_OWNER = 'fn_finance_ledger';
/**
 * Owner of the duplicate-lead check and the lead-dispute decision, the only
 * writer of duplicate checks and disputes (Milestone 1 task 23).
 */
const DEDUPE_OWNER = 'fn_admissions_dedupe';
/** Owner of the two-officer link release definers (Milestone 1 task 28c). */
const LINK_RELEASE_OWNER = 'fn_admissions_release';
/** Owner of the admissions idempotency purge (Milestone 1 task 23). */
const ADMISSIONS_RETENTION_OWNER = 'fn_admissions_retention';
/**
 * Owner of admissions.submit_application() and the converted-lead erasure
 * step, the only writer of submissions and lead conversions (Milestone 1
 * task 24).
 */
const ADMISSIONS_SUBMIT_OWNER = 'fn_admissions_submit';
/**
 * Owner of the eligibility definers, the only writer of eligibility checks,
 * eligibility decisions and identity confirmations (Milestone 1 task 26).
 */
const ADMISSIONS_ELIGIBILITY_OWNER = 'fn_admissions_eligibility';
/**
 * Owner of the offer, waitlist and appeal definers, the only writer of
 * application decisions, offers, conditions, appeals and applicant notices
 * (Milestone 1 task 27).
 */
const ADMISSIONS_OFFERS_OWNER = 'fn_admissions_offers';
/**
 * Owner of the equivalence and transfer-credit definers, the only writer of
 * credit-transfer requests and decisions and of the result finding of a
 * decided foreign credential (Milestone 1 task 56).
 */
const ADMISSIONS_EQUIVALENCE_OWNER = 'fn_admissions_equivalence';
/**
 * Owner of admissions.set_lead_daily_cap(), the only writer of the
 * per-tenant daily lead limits (Milestone 1 task 23b).
 */
const ADMISSIONS_LEAD_CAP_OWNER = 'fn_admissions_lead_cap';
/** The NOLOGIN owner of the public website inquiry definer (Milestone 1 task 33). */
const ADMISSIONS_INQUIRIES_OWNER = 'fn_admissions_inquiries';
/**
 * Owner of the student record definers, the only writer of students,
 * program enrollments and the sis status history (Milestone 1 task 28).
 */
const SIS_ENROLLMENT_OWNER = 'fn_sis_enrollment';
/** Owner of the student link writers, the only writer of sis.student_tenant_links (task 28). */
const SIS_LINKS_OWNER = 'fn_sis_links';
/**
 * Owner of the course enrollment definers, the only writer of course
 * enrollments, section memberships, waitlist entries, enrollment overrides,
 * external credits and holds (Milestone 1 task 29).
 */
const SIS_COURSES_OWNER = 'fn_sis_courses';
/**
 * Owner of the student transfer definers, the only writer of transfers, their
 * timeline and notices (Milestone 1 task 30).
 */
const SIS_TRANSFERS_OWNER = 'fn_sis_transfers';
/**
 * Owner of the admissions exit follow-ups: the refusal trigger under an
 * ended franchise and the exit's close step (Milestone 2 task 10).
 */
const ADMISSIONS_EXIT_OWNER = 'fn_admissions_exit';
/**
 * Owner of the classroom roster definers, the only writer of the classroom
 * projections of offerings and rosters (Milestone 2 task 16).
 */
const CLASSROOM_ROSTER_OWNER = 'fn_classroom_roster';
/** Owner of the academic history read (Milestone 1 task 67). */
const SIS_RECORD_OWNER = 'fn_sis_record';
/**
 * Owner of the accommodation definers, the only reader and writer of
 * sensitive.accommodations (Milestone 1 task 67, D15).
 */
const SIS_ACCOMMODATIONS_OWNER = 'fn_sis_accommodations';
/** The NOLOGIN owner of the enrolment letter definers (Milestone 1 task 58). */
const SIS_LETTERS_OWNER = 'fn_sis_letters';
/** Owner of core.set_own_emergency_contact(), the person's own profile write (task 28). */
const SELF_PROFILE_OWNER = 'fn_core_self_profile';
/** Every function owner of the identity write paths (task 12). */
const IDENTITY_FUNCTION_OWNERS = [
  MEMBERSHIPS_OWNER,
  PERSON_LINKS_OWNER,
  GRANTS_OWNER,
  IDENTITY_OWNER,
] as const;

/**
 * Columns of audit.events that writers may insert (column grants, data model
 * 2.19.6): every column except id, writer_xid and recorded_at, whose
 * defaults must always apply. The audit writer declares exactly these.
 */
export const AUDIT_EVENT_WRITER_COLUMNS: readonly string[] = [
  'tenant_id',
  'occurred_at',
  'schema_version',
  'category',
  'action',
  'outcome',
  'reason_code',
  'severity',
  'actor_type',
  'actor_id',
  'actor_session_id',
  'auth_method',
  'mfa_level',
  'role_grant_id',
  'on_behalf_of_actor_id',
  'agent_config_version_id',
  'agent_run_id',
  'target_type',
  'target_id',
  'target_tenant_id',
  'acting_scope_tenant_id',
  'request_id',
  'correlation_id',
  'route',
  'context_key_id',
  'src_ip_enc',
  'user_agent_enc',
  'subject_person_id',
  'details_dek_id',
  'details',
];

/** Roles that write audit events in a business transaction (data model 2.19.5). */
export const AUDIT_EVENT_WRITERS: readonly string[] = ['app_api', 'app_api_hq', 'app_worker'];

/**
 * The NOLOGIN owner of the onboarding definers (Milestone 1 task 21): the
 * activation readiness read, the teach-out funding read of the enrollment
 * gate and the funding re-check job's functions.
 */
const FRANCHISE_ONBOARDING_OWNER = 'fn_franchise_onboarding';

/**
 * The NOLOGIN owner of the renewal definers (Milestone 1 task 50): the
 * reminder and escalation jobs, the renewal notices and the agreement-lapse
 * read of the expiry trigger; the only writer of reminders and notices.
 */
const FRANCHISE_RENEWAL_OWNER = 'fn_franchise_renewal';
/** The NOLOGIN owner of the franchise exit definers (Milestone 1 task 51). */
const FRANCHISE_EXIT_OWNER = 'fn_franchise_exit';
const OFFBOARDING_OWNER = 'fn_tenant_offboarding';

/**
 * The separate sensitive role of the services module (Milestone 1 task 45,
 * D15): owner of the safeguarding definers, the only reader and writer of
 * the safeguarding tickets, their timeline, designations, alerts and the
 * sensitive case notes and case access.
 */
const SAFEGUARDING_OWNER = 'fn_services_safeguarding';
/** The NOLOGIN owner of the services idempotency purge (Milestone 1 task 45). */
const SERVICES_RETENTION_OWNER = 'fn_services_retention';
/**
 * The NOLOGIN owner of the helpdesk definers (Milestone 1 task 55, D15): the
 * only reader and writer of the helpdesk kinds of services.tickets, their
 * history and messages, and the case access rows of the helpdesk's
 * sensitive cases; its policies never see a safeguarding case.
 */
const HELPDESK_OWNER = 'fn_services_helpdesk';
/** Owner of ai.callable_agent_version(), the gateway's one registry read (Milestone 2 task 18a). */
const AI_REGISTRY_OWNER = 'fn_ai_registry';

const auditWriterColumnGrants = Object.fromEntries(
  // fn_core_tenancy writes the tenant-tree events (D3 rule 5, task 9); the
  // identity function owners write their own events (task 12); fn_core_refdata
  // the reference-data runs (Milestone 1 task 1); fn_finance_ledger the
  // ledger writes (Milestone 1 task 17); fn_admissions_dedupe the duplicate
  // checks and lead disputes (Milestone 1 task 23); fn_franchise_onboarding
  // the teach-out funding re-checks (Milestone 1 task 21).
  [
    ...AUDIT_EVENT_WRITERS,
    'fn_core_tenancy',
    ...IDENTITY_FUNCTION_OWNERS,
    'fn_core_refdata',
    LEDGER_OWNER,
    DEDUPE_OWNER,
    FRANCHISE_ONBOARDING_OWNER,
    // The renewal reminders and remediation escalations (Milestone 1 task 50).
    FRANCHISE_RENEWAL_OWNER,
    // The safeguarding definers (Milestone 1 task 45): HQ stream only.
    SAFEGUARDING_OWNER,
    // The helpdesk definers (Milestone 1 task 55): HQ stream only.
    HELPDESK_OWNER,
    // The student record and its delivering link audit themselves (task 28).
    'fn_sis_enrollment',
    'fn_sis_links',
    // The course registration steps audit themselves (task 29).
    SIS_COURSES_OWNER,
    // The transfer steps audit themselves (task 30).
    SIS_TRANSFERS_OWNER,
    // The student record reads and accommodations audit themselves (task 67).
    SIS_RECORD_OWNER,
    SIS_ACCOMMODATIONS_OWNER,
    // The link release steps audit themselves (task 28c).
    LINK_RELEASE_OWNER,
  ].map((role) => [
    role,
    Object.fromEntries(AUDIT_EVENT_WRITER_COLUMNS.map((column) => [column, ['INSERT'] as const])),
  ]),
);

/**
 * Columns of every `<module>.outbox` that writers may insert (column grants,
 * data model 2.19.6): every column except id, writer_xid and created_at,
 * whose defaults must always apply. The outbox writer declares exactly these.
 */
export const OUTBOX_WRITER_COLUMNS: readonly string[] = [
  'tenant_id',
  'actor_type',
  'actor_id',
  'event_type',
  'schema_version',
  'aggregate_type',
  'aggregate_id',
  'payload',
  'correlation_id',
];

/** Roles that write core outbox events (data model 2.19.5; the tree functions, D3 rule 5). */
const CORE_OUTBOX_WRITERS: readonly string[] = [
  'app_api',
  'app_api_hq',
  'app_worker',
  TENANCY_OWNER,
  // Membership, grant and account events, from triggers inside the identity
  // functions (task 13, migration 20261219002200).
  MEMBERSHIPS_OWNER,
  GRANTS_OWNER,
  IDENTITY_OWNER,
  // The safeguarding case alert, on the HQ tenant only (Milestone 1 task 45;
  // the D9 exception of decision log 2026-12-24).
  SAFEGUARDING_OWNER,
];

/**
 * Columns of `<module>.idempotency_keys` that the API inserts: everything
 * but created_at and expires_at, so the retention period is never the
 * caller's choice (threat model OBX-6).
 */
export const IDEMPOTENCY_WRITER_COLUMNS: readonly string[] = [
  'tenant_id',
  'principal_id',
  'key',
  'route',
  'request_hash',
  'status_code',
  'resource_type',
  'resource_id',
];

function insertColumnGrants(
  roles: readonly string[],
  columns: readonly string[],
): Record<string, Record<string, readonly TablePrivilege[]>> {
  return Object.fromEntries(
    roles.map((role) => [
      role,
      Object.fromEntries(columns.map((column) => [column, ['INSERT'] as const])),
    ]),
  );
}

/** The NOLOGIN owner of core.purge_expired_idempotency_keys() (task 10). */
const IDEMPOTENCY_OWNER = 'fn_core_idempotency';

/** The NOLOGIN owner of core.record_refdata_run() (Milestone 1 task 1). */
const REFDATA_OWNER = 'fn_core_refdata';

const REFERENCE_READERS = {
  app_api: ['SELECT'],
  app_api_hq: ['SELECT'],
  app_worker: ['SELECT'],
} as const;

/** The invitation columns the API roles read (Milestone 2 task 3). */
const INVITATION_API_COLUMNS = [
  'tenant_id',
  'id',
  'kind',
  'title',
  'email_hmac',
  'email_hmac_key_version',
  'invited_by',
  'expires_at',
  'status',
  'accepted_at',
  'accepted_person_id',
  'row_version',
  'created_at',
  'updated_at',
] as const;

/** Membership columns the other identity owners read (task 12). */
const MEMBERSHIP_READ_COLUMNS = Object.fromEntries(
  [
    'tenant_id',
    'id',
    'person_id',
    'kind',
    'origin',
    'invitation_id',
    'status',
    'valid_from',
    'valid_to',
  ].map((column) => [column, ['SELECT'] as const]),
);

function columns(
  privilege: TablePrivilege,
  names: readonly string[],
): Readonly<Record<string, readonly TablePrivilege[]>> {
  return Object.fromEntries(names.map((name) => [name, [privilege]]));
}

/**
 * Column grants of several privileges, merged per column (a column may be
 * both read and updated, Milestone 1 task 46).
 */
function columnPrivileges(
  grants: readonly (readonly [TablePrivilege, readonly string[]])[],
): Readonly<Record<string, readonly TablePrivilege[]>> {
  const merged: Record<string, TablePrivilege[]> = {};
  for (const [privilege, names] of grants) {
    for (const name of names) (merged[name] ??= []).push(privilege);
  }
  return merged;
}

/**
 * Persons, accounts, memberships, grants and the role catalog (Milestone 0
 * task 12; database design D2, D3, D14, D16). App roles read; only the
 * fn_core_* owners write, and the catalog (kind R) only app_refdata_sync.
 */
const IDENTITY_TABLES: readonly ManifestTable[] = [
  {
    table: 'core.persons',
    kind: 'Pn',
    scopeColumns: ['id'],
    grants: { app_api: ['SELECT'], app_api_hq: ['SELECT'], [MEMBERSHIPS_OWNER]: ['INSERT'] },
    // The erasure step of a data-subject request (Milestone 1 task 46,
    // core.erase_person_identity(), migration 20261223110200), which also
    // sets an applicant's identity HMAC (Milestone 1 task 25,
    // core.index_applicant_identity(), migration 20261223180100); the
    // duplicate-person match reads the HMACs of active persons (task 25,
    // admissions.flag_duplicate_persons(), migration 20261223180200).
    columnGrants: {
      [DEDUPE_OWNER]: columns('SELECT', [
        'id',
        'status',
        'identity_hmac',
        'identity_hmac_key_version',
      ]),
      [IDENTITY_OWNER]: columnPrivileges([
        // The key version finds fingerprinted persons for the worker's
        // clean-up (core.unindex_withdrawn_applicants(), task 25).
        ['SELECT', ['id', 'status', 'created_at', 'row_version', 'identity_hmac_key_version']],
        [
          'UPDATE',
          [
            'status',
            'erased_at',
            'identity_hmac',
            'identity_hmac_key_version',
            'row_version',
            'updated_at',
          ],
        ],
      ]),
    },
  },
  {
    table: 'core.person_pii',
    kind: 'Pn',
    scopeColumns: ['person_id'],
    grants: { app_api: ['SELECT'], app_api_hq: ['SELECT'], [MEMBERSHIPS_OWNER]: ['INSERT'] },
    // core.accept_invitation() compares only the verified email blind index (V-N1).
    columnGrants: {
      [MEMBERSHIPS_OWNER]: columns('SELECT', [
        'person_id',
        'email_hmac',
        'email_verified_at',
        'hmac_key_version',
      ]),
      // The email job decrypts the address at send time (Milestone 1 task 7).
      app_worker: columns('SELECT', ['person_id', 'dek_id', 'email_enc']),
      // The own emergency contact (Milestone 1 task 28): the person's own
      // row only, by policy.
      [SELF_PROFILE_OWNER]: columnPrivileges([
        ['SELECT', ['person_id', 'row_version']],
        ['UPDATE', ['emergency_contact_enc', 'row_version', 'updated_at']],
      ]),
      // Staff provisioning (Milestone 1 task 3, migration 20261220000300)
      // reads only the ciphertext of the name and email it sends to Keycloak;
      // a data-subject export reads the whole encrypted record, and erasure
      // clears the keyed hashes (Milestone 1 task 46, migration
      // 20261223110200).
      [IDENTITY_OWNER]: columnPrivileges([
        [
          'SELECT',
          [
            'person_id',
            'dek_id',
            'given_name_enc',
            'family_name_enc',
            'email_enc',
            'preferred_name_enc',
            'date_of_birth_enc',
            'phone_enc',
            'address_enc',
            'emergency_contact_enc',
            'nationality_code',
            'email_hmac',
            'hmac_key_version',
            'email_verified_at',
            'row_version',
          ],
        ],
        [
          'UPDATE',
          [
            'given_name_enc',
            'family_name_enc',
            'preferred_name_enc',
            'date_of_birth_enc',
            'email_enc',
            'email_hmac',
            'email_verified_at',
            'phone_enc',
            'phone_hmac',
            'address_enc',
            'emergency_contact_enc',
            'nationality_code',
            'row_version',
            'updated_at',
          ],
        ],
      ]),
    },
  },
  {
    table: 'core.accounts',
    kind: 'Pn',
    scopeColumns: ['person_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [MEMBERSHIPS_OWNER]: ['INSERT'],
      // INSERT: the provisioned account of administrator-created staff
      // (Milestone 1 task 3, migration 20261220000300).
      [IDENTITY_OWNER]: ['SELECT', 'INSERT'],
    },
    columnGrants: {
      [IDENTITY_OWNER]: columns('UPDATE', [
        'status',
        'tokens_revoked_before',
        'row_version',
        'updated_at',
      ]),
    },
  },
  {
    table: 'core.person_tenant_links',
    kind: 'Pn',
    scopeColumns: ['tenant_id', 'person_id'],
    scopeDefining: { functionOwner: PERSON_LINKS_OWNER },
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [PERSON_LINKS_OWNER]: ['SELECT', 'INSERT'],
      [IDENTITY_OWNER]: ['SELECT'],
    },
    // A link is only ever closed.
    columnGrants: {
      [PERSON_LINKS_OWNER]: { valid_to: ['UPDATE'] },
      // Which persons belong to the email job's tenant (Milestone 1 task 7).
      app_worker: columns('SELECT', ['tenant_id', 'person_id', 'valid_from', 'valid_to']),
    },
  },
  {
    table: 'core.session_revocations',
    kind: 'G',
    scopeColumns: [],
    // DELETE for the expired-row purge (task 14, migration 20261219002800).
    grants: { [IDENTITY_OWNER]: ['SELECT', 'INSERT', 'DELETE'] },
  },
  // Offboarding requests (task 14, R2-S3): the authority of the worker's
  // offboarding job, written and read only through fn_core_identity functions.
  {
    table: 'core.offboarding_requests',
    kind: 'G',
    scopeColumns: [],
    grants: { [IDENTITY_OWNER]: ['SELECT', 'INSERT'] },
    columnGrants: {
      [IDENTITY_OWNER]: columns('UPDATE', [
        'status',
        'consumed_xid',
        'consumed_at',
        'published_at',
      ]),
    },
  },
  // Two-person removal of HQ privileged holders (Milestone 1 task 4):
  // requests and their security-auditor alerts, written and read only
  // through fn_core_identity functions; the grant and membership helpers
  // read the request to check that their transaction approved it.
  {
    table: 'core.privileged_removal_requests',
    kind: 'G',
    scopeColumns: [],
    grants: { [IDENTITY_OWNER]: ['SELECT', 'INSERT'] },
    columnGrants: {
      [IDENTITY_OWNER]: columns('UPDATE', [
        'status',
        'decided_by',
        'decided_at',
        'decision_reason',
        'decided_xid',
        'suspension_confirmed_by',
        'suspension_confirmed_at',
      ]),
      [GRANTS_OWNER]: columns('SELECT', [
        'id',
        'person_id',
        'reason_code',
        'status',
        'decided_xid',
      ]),
      [MEMBERSHIPS_OWNER]: columns('SELECT', [
        'id',
        'person_id',
        'reason_code',
        'status',
        'decided_xid',
      ]),
    },
  },
  {
    table: 'core.privileged_removal_alerts',
    kind: 'G',
    scopeColumns: [],
    grants: { [IDENTITY_OWNER]: ['SELECT', 'INSERT'] },
  },
  // HQ emergency access review and bulk-export limits (Milestone 1 task
  // 57): break-glass reviews, restricted exports and their security-auditor
  // alerts, written and read only through fn_core_identity functions.
  {
    table: 'core.break_glass_reviews',
    kind: 'G',
    scopeColumns: [],
    grants: { [IDENTITY_OWNER]: ['SELECT', 'INSERT'] },
    columnGrants: {
      [IDENTITY_OWNER]: columns('UPDATE', [
        'status',
        'outcome',
        'finding_code',
        'reviewed_by',
        'reviewed_at',
      ]),
    },
  },
  {
    table: 'core.data_exports',
    kind: 'G',
    scopeColumns: [],
    grants: { [IDENTITY_OWNER]: ['SELECT', 'INSERT'] },
    columnGrants: {
      [IDENTITY_OWNER]: columns('UPDATE', [
        'status',
        'expires_at',
        'decided_by',
        'decided_at',
        'released_at',
        'released_subject_count',
        'released_tenant_count',
        'released_row_count',
        // The offboarding export's recipient and lawful basis (task 52).
        'recipient_person_id',
        'lawful_basis',
        'lawful_basis_ref',
      ]),
    },
  },
  // The termination checklist of an exited franchise, its evidence, its
  // export package and the recipient's links (Milestone 1 task 52, TEN-09):
  // HQ writes the checklist, evidence and package under the guard triggers;
  // fn_core_identity serves the recipient's link and download.
  {
    table: 'core.tenant_offboardings',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'] },
    columnGrants: {
      // The deferred deletion lists the offboardings whose local-copies step is done.
      [TENANCY_OWNER]: columns('SELECT', ['tenant_id', 'local_copies_deleted_at']),
      app_api: {
        ...columns('INSERT', ['tenant_id', 'opened_by']),
        ...columns('UPDATE', [
          'status',
          'identities_checked_by',
          'identities_checked_at',
          'domains_revoked_by',
          'domains_revoked_at',
          'integrations_disabled_by',
          'integrations_disabled_at',
          'local_copies_deleted_by',
          'local_copies_deleted_at',
          'export_id',
          'submitted_by',
          'submitted_at',
          'reviewed_by',
          'reviewed_at',
          'row_version',
          'updated_at',
        ]),
      },
    },
  },
  {
    table: 'core.tenant_offboarding_evidence',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'] },
    columnGrants: {
      app_api: columns('INSERT', [
        'tenant_id',
        'offboarding_id',
        'step',
        'category',
        'disposition',
        'item_count',
        'basis_code',
        'recorded_by',
      ]),
    },
  },
  {
    table: 'core.tenant_offboarding_packages',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [IDENTITY_OWNER]: ['SELECT'] },
    columnGrants: {
      app_api: {
        tenant_id: ['SELECT', 'INSERT'],
        id: ['SELECT'],
        data_export_id: ['SELECT', 'INSERT'],
        package: ['INSERT'],
        package_sha256: ['SELECT', 'INSERT'],
        row_count: ['SELECT', 'INSERT'],
        subject_count: ['SELECT', 'INSERT'],
        created_by: ['SELECT', 'INSERT'],
        created_at: ['SELECT'],
      },
      // The purge clears the bytes after the recipient's 7 days.
      [IDENTITY_OWNER]: columns('UPDATE', ['package', 'purged_at']),
    },
  },
  {
    table: 'core.tenant_offboarding_export_links',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [IDENTITY_OWNER]: ['SELECT', 'INSERT'] },
    columnGrants: { [IDENTITY_OWNER]: columns('UPDATE', ['used_at']) },
  },
  {
    table: 'core.hq_access_alerts',
    kind: 'G',
    scopeColumns: [],
    grants: { [IDENTITY_OWNER]: ['SELECT', 'INSERT'] },
  },
  {
    table: 'core.service_principals',
    kind: 'G',
    scopeColumns: [],
    grants: { [IDENTITY_OWNER]: ['SELECT'] },
  },
  // The role catalog (kind R, D16, D23): synced by app_refdata_sync.
  {
    table: 'core.roles',
    kind: 'R',
    scopeColumns: [],
    grants: {
      ...REFERENCE_READERS,
      app_refdata_sync: ['SELECT', 'INSERT', 'UPDATE'],
      [GRANTS_OWNER]: ['SELECT'],
      [IDENTITY_OWNER]: ['SELECT'],
      [MEMBERSHIPS_OWNER]: ['SELECT'],
    },
  },
  {
    table: 'core.permissions',
    kind: 'R',
    scopeColumns: [],
    grants: { ...REFERENCE_READERS, app_refdata_sync: ['SELECT', 'INSERT', 'UPDATE'] },
  },
  {
    table: 'core.role_permissions',
    kind: 'R',
    scopeColumns: [],
    grants: {
      ...REFERENCE_READERS,
      app_refdata_sync: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
      // core.has_permission() runs as these owners (review S1).
      [MEMBERSHIPS_OWNER]: ['SELECT'],
      [IDENTITY_OWNER]: ['SELECT'],
    },
  },
  {
    table: 'core.role_grantability',
    kind: 'R',
    scopeColumns: [],
    grants: {
      ...REFERENCE_READERS,
      app_refdata_sync: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
      [GRANTS_OWNER]: ['SELECT'],
    },
  },
  {
    table: 'core.role_removability',
    kind: 'R',
    scopeColumns: [],
    grants: {
      ...REFERENCE_READERS,
      app_refdata_sync: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
      // Target protection and revocation run as these owners (R3-3).
      [GRANTS_OWNER]: ['SELECT'],
      [MEMBERSHIPS_OWNER]: ['SELECT'],
      [IDENTITY_OWNER]: ['SELECT'],
    },
  },
  {
    table: 'core.role_conflicts',
    kind: 'R',
    scopeColumns: [],
    grants: {
      ...REFERENCE_READERS,
      app_refdata_sync: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
      [GRANTS_OWNER]: ['SELECT'],
      // The approver's conflict check of a privileged removal (Milestone 1 task 4).
      [IDENTITY_OWNER]: ['SELECT'],
    },
  },
  // Staff memberships, invitations and grants (kind T): written only by
  // the function owners; app roles update only a membership's title.
  {
    table: 'core.invitations',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: {
      [MEMBERSHIPS_OWNER]: ['SELECT', 'INSERT'],
    },
    columnGrants: {
      // Never the encrypted address, its key or the token hash (Milestone 2
      // task 3, security review finding 3).
      app_api: columns('SELECT', INVITATION_API_COLUMNS),
      app_api_hq: columns('SELECT', INVITATION_API_COLUMNS),
      // The invitation email (Milestone 2 task 3): a fresh token hash at send
      // time, and the encrypted address cleared once the invitation ends.
      [MEMBERSHIPS_OWNER]: columns('UPDATE', [
        'status',
        'accepted_at',
        'accepted_person_id',
        'row_version',
        'updated_at',
        'token_sha256',
        'token_attempt',
        'email_enc',
        'email_dek_id',
      ]),
      [PERSON_LINKS_OWNER]: columns('SELECT', ['tenant_id', 'id', 'accepted_person_id']),
      // Erasure replaces the email blind index of every invitation of the
      // person and revokes a pending one, audited in its tenant (Milestone 1
      // task 46, migration 20261223110200).
      [IDENTITY_OWNER]: columnPrivileges([
        [
          'SELECT',
          [
            'tenant_id',
            'id',
            'accepted_person_id',
            'status',
            'email_hmac',
            'email_hmac_key_version',
            'row_version',
          ],
        ],
        ['UPDATE', ['email_hmac', 'status', 'row_version', 'updated_at']],
      ]),
    },
  },
  {
    table: 'core.memberships',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [MEMBERSHIPS_OWNER]: ['SELECT', 'INSERT'],
    },
    columnGrants: {
      app_api: columns('UPDATE', ['title', 'row_version', 'updated_at']),
      app_api_hq: columns('UPDATE', ['title', 'row_version', 'updated_at']),
      [MEMBERSHIPS_OWNER]: columns('UPDATE', [
        'status',
        'valid_to',
        'ended_reason',
        'row_version',
        'updated_at',
      ]),
      [PERSON_LINKS_OWNER]: MEMBERSHIP_READ_COLUMNS,
      // The role-grant guard locks the row FOR KEY SHARE (R3-8); its
      // policy's WITH CHECK (false) keeps it from ever changing it.
      [GRANTS_OWNER]: { ...MEMBERSHIP_READ_COLUMNS, row_version: ['UPDATE'] },
      [IDENTITY_OWNER]: MEMBERSHIP_READ_COLUMNS,
      // The OpenFGA sync jobs re-read the source row under RLS (task 13).
      app_worker: columns('SELECT', ['tenant_id', 'id', 'person_id']),
    },
  },
  {
    table: 'core.role_grants',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [GRANTS_OWNER]: ['SELECT', 'INSERT'],
      [IDENTITY_OWNER]: ['SELECT'],
      [MEMBERSHIPS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      [GRANTS_OWNER]: columns('UPDATE', [
        'status',
        'approved_by',
        'approved_at',
        'second_approver_id',
        'revoked_at',
        'revoked_by',
        'revoke_reason',
        'row_version',
        'updated_at',
      ]),
      // The OpenFGA sync jobs re-read the source row under RLS (task 13);
      // the email job also reads the role and state (Milestone 1 task 7).
      app_worker: columns('SELECT', [
        'tenant_id',
        'id',
        'membership_id',
        'role_id',
        'status',
        'revoked_at',
        'valid_to',
      ]),
    },
  },
  // OpenFGA drift check runs (task 13, D16): only the sync worker writes
  // and reads them.
  {
    table: 'core.authz_sync_runs',
    kind: 'G',
    scopeColumns: [],
    grants: { app_worker: ['SELECT', 'INSERT'] },
  },
];

/** Column grants of definer owners on reference tables (Milestone 1 tasks 28 and 58). */
const REFERENCE_COLUMN_GRANTS: Readonly<
  Record<string, Readonly<Record<string, Readonly<Record<string, readonly TablePrivilege[]>>>>>
> = {
  'compliance.program_authorizations': {
    [SIS_ENROLLMENT_OWNER]: columns('SELECT', [
      'id',
      'program_version_id',
      'country_code',
      'delivery_mode',
      'valid_from',
      'valid_to',
    ]),
    [SIS_LETTERS_OWNER]: columns('SELECT', [
      'id',
      'awarding_body',
      'qualification_level',
      'delivery_mode',
    ]),
    // The transfer approval checks the gate's authorization and reads the
    // gate's facts (task 30).
    [SIS_TRANSFERS_OWNER]: columns('SELECT', [
      'id',
      'program_version_id',
      'country_code',
      'delivery_mode',
      'valid_from',
      'valid_to',
    ]),
  },
  'curriculum.programs': { [SIS_LETTERS_OWNER]: columns('SELECT', ['id', 'code', 'name']) },
  'curriculum.program_versions': {
    [SIS_LETTERS_OWNER]: columns('SELECT', ['id', 'program_id', 'version_no', 'duration_months']),
  },
};

/**
 * The kind R tables of the reference-data sync (Milestone 1 task 1; database
 * design D2, D23): app roles read; only app_refdata_sync writes, and never
 * deletes (rows are retired or ended, app.refuse_refdata_change()).
 */
/** The curriculum tables the course enrollment definers read (task 29). */
const SIS_COURSES_CURRICULUM_READS: readonly string[] = [
  'curriculum.courses',
  'curriculum.course_versions',
  'curriculum.program_versions',
  'curriculum.program_version_courses',
  'curriculum.academic_rules_versions',
  'curriculum.prerequisite_groups',
  'curriculum.prerequisite_courses',
  'curriculum.grade_scheme_bands',
];

const REFDATA_TABLES: readonly ManifestTable[] = [
  'ref.languages',
  // Configurable accommodation types (Milestone 1 task 67, Decisions 46).
  'ref.accommodation_types',
  'curriculum.credit_types',
  'curriculum.grade_schemes',
  'curriculum.grade_scheme_versions',
  'curriculum.grade_scheme_bands',
  'curriculum.academic_rules_versions',
  'curriculum.courses',
  'curriculum.course_versions',
  'curriculum.prerequisite_groups',
  'curriculum.prerequisite_courses',
  'curriculum.programs',
  'curriculum.program_versions',
  'curriculum.program_version_courses',
  'curriculum.program_requirements',
  'curriculum.requirement_courses',
  // Entry criteria and learning outcomes of a program version (task 22).
  'curriculum.program_entry_criteria',
  'curriculum.program_outcomes',
  // Subjects that group programs for catalog search (task 22b).
  'curriculum.subjects',
  // Eligibility rules per program version (Milestone 1 task 26): the
  // eligibility definers read the rule in force as their owner.
  'curriculum.eligibility_rule_versions',
  // Versioned credit frameworks and approved equivalence mappings
  // (Milestone 1 task 56, HEF-02): the equivalence definers read them, and
  // the course facts they check, as their owner.
  'curriculum.credit_framework_versions',
  'curriculum.equivalence_mappings',
  // The course content model (Milestone 2 task 14, LMS-COURSE-01, -06).
  'curriculum.licenses',
  'curriculum.course_outcomes',
  'curriculum.outcome_mappings',
  'curriculum.units',
  'curriculum.activities',
  'curriculum.content_assets',
  'compliance.country_policies',
  'compliance.program_authorizations',
  'compliance.program_authorization_locations',
  'privacy.purposes',
  'privacy.notices',
  'privacy.notice_versions',
  'privacy.notice_version_purposes',
  // Retention rules (Milestone 1 task 46): the export purge reads them as
  // its owner, fn_privacy_retention.
  'privacy.retention_rules',
  'finance.tax_codes',
  'finance.tax_rate_versions',
  'franchise.territories',
  'franchise.territory_closure',
].map((table) => ({
  table,
  kind: 'R',
  scopeColumns: [],
  grants: {
    ...REFERENCE_READERS,
    app_refdata_sync: ['SELECT', 'INSERT', 'UPDATE'],
    // The territory-overlap check and the gate read of Milestone 1 task 20
    // walk the area tree as their owner, fn_franchise_agreements.
    ...(table.startsWith('franchise.territor')
      ? { fn_franchise_agreements: ['SELECT'] as const }
      : {}),
    ...(table === 'privacy.retention_rules' ? { fn_privacy_retention: ['SELECT'] as const } : {}),
    // The consent guard checks the notice as the inquiry definer (task 33).
    ...(['privacy.purposes', 'privacy.notice_versions', 'privacy.notice_version_purposes'].includes(
      table,
    )
      ? { [ADMISSIONS_INQUIRIES_OWNER]: ['SELECT'] as const }
      : {}),
    ...(table === 'curriculum.eligibility_rule_versions'
      ? { [ADMISSIONS_ELIGIBILITY_OWNER]: ['SELECT'] as const }
      : {}),
    // The academic history names programs and courses (task 67).
    ...(['curriculum.programs', 'curriculum.program_versions', 'curriculum.courses'].includes(table)
      ? { [SIS_RECORD_OWNER]: ['SELECT'] as const }
      : {}),
    // Accommodation types are checked by the accommodation owner (task 67).
    ...(table === 'ref.accommodation_types'
      ? { [SIS_ACCOMMODATIONS_OWNER]: ['SELECT'] as const }
      : {}),
    // The course enrollment definers enforce the curriculum rules (task 29).
    ...(SIS_COURSES_CURRICULUM_READS.includes(table)
      ? { [SIS_COURSES_OWNER]: ['SELECT'] as const }
      : {}),
    ...([
      'curriculum.credit_framework_versions',
      'curriculum.equivalence_mappings',
      'curriculum.credit_types',
      'curriculum.courses',
      'curriculum.course_versions',
      'curriculum.program_version_courses',
      'curriculum.eligibility_rule_versions',
    ].includes(table)
      ? { [ADMISSIONS_EQUIVALENCE_OWNER]: ['SELECT'] as const }
      : {}),
    // The country launch gate of activation and reinstatement runs as the
    // lifecycle functions' owner (task 21 follow-up, REG-01).
    ...(table === 'compliance.country_policies' ? { [TENANCY_OWNER]: ['SELECT'] as const } : {}),
  },
  // The enrollment definer checks the gate's authorization (Milestone 1 task
  // 28); the enrolment letter definers read the program and the awarding
  // body a letter states word for word (Milestone 1 task 58).
  ...(REFERENCE_COLUMN_GRANTS[table] === undefined
    ? {}
    : { columnGrants: REFERENCE_COLUMN_GRANTS[table] }),
}));
/** The NOLOGIN owner of notifications.purge_expired_delivery_keys() (Milestone 1 task 7). */
const NOTIFICATIONS_RETENTION_OWNER = 'fn_notifications_retention';

/**
 * The notifications module (Milestone 1 task 7; data model 2.15). Only the
 * worker plans and sends deliveries, inside the job's tenant; templates are
 * written by reviewed migrations only; preferences are self-scoped.
 */
const NOTIFICATIONS_TABLES: readonly ManifestTable[] = [
  {
    table: 'notifications.templates',
    kind: 'G',
    scopeColumns: [],
    // app_api renders in-app notices with their code, topic and flag (task 59).
    grants: { app_api: ['SELECT'], app_worker: ['SELECT'] },
  },
  {
    table: 'notifications.template_versions',
    kind: 'G',
    scopeColumns: [],
    grants: { app_worker: ['SELECT'] },
  },
  {
    table: 'notifications.preferences',
    kind: 'Pn',
    scopeColumns: ['person_id'],
    grants: { app_api: ['SELECT'], app_worker: ['SELECT'] },
    columnGrants: {
      app_api: {
        ...columns('INSERT', ['person_id', 'channel', 'topic']),
        enabled: ['INSERT', 'UPDATE'],
        row_version: ['UPDATE'],
        updated_at: ['UPDATE'],
      },
    },
  },
  {
    table: 'notifications.deliveries',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_worker: ['SELECT'] },
    columnGrants: {
      app_worker: {
        ...columns('INSERT', [
          'tenant_id',
          'id',
          'template_version_id',
          'channel',
          'subject_type',
          'subject_id',
          'person_id',
        ]),
        ...columns('UPDATE', [
          'provider_code',
          'provider_ref',
          'attempts',
          'lease_expires_at',
          'sent_at',
          'row_version',
          'updated_at',
        ]),
        status: ['INSERT', 'UPDATE'],
        last_error_code: ['INSERT', 'UPDATE'],
      },
      // The person's own delivery status (Milestone 1 task 59).
      app_api: columns('SELECT', ['tenant_id', 'id', 'person_id', 'status']),
    },
  },
  {
    table: 'notifications.delivery_keys',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_worker: ['SELECT'], [NOTIFICATIONS_RETENTION_OWNER]: ['SELECT', 'DELETE'] },
    columnGrants: insertColumnGrants(
      ['app_worker'],
      ['tenant_id', 'idempotency_key', 'delivery_id'],
    ),
  },
  // In-app notifications (Milestone 1 task 59, migration 20261222059100).
  {
    table: 'notifications.in_app_template_versions',
    kind: 'G',
    scopeColumns: [],
    grants: { app_api: ['SELECT'], app_worker: ['SELECT'] },
  },
  {
    // The worker writes in the job's tenant; the person reads and marks
    // read only their own notices (self scope).
    table: 'notifications.in_app_notices',
    kind: 'Pn',
    scopeColumns: ['person_id', 'tenant_id'],
    grants: { app_api: ['SELECT'], app_worker: ['SELECT'] },
    columnGrants: {
      app_worker: columns('INSERT', [
        'tenant_id',
        'id',
        'person_id',
        'template_version_id',
        'subject_type',
        'subject_id',
        'variables',
        'email_delivery_id',
      ]),
      app_api: columns('UPDATE', ['read_at', 'row_version', 'updated_at']),
    },
  },
  {
    // The person's own notification routes: self scope only (data model 2.18).
    table: 'notifications.idempotency_keys',
    kind: 'T',
    scopeColumns: ['tenant_id', 'principal_id'],
    grants: { app_api: ['SELECT'], [NOTIFICATIONS_RETENTION_OWNER]: ['SELECT', 'DELETE'] },
    columnGrants: insertColumnGrants(['app_api'], IDEMPOTENCY_WRITER_COLUMNS),
  },
];

/** The app roles that read the ledger in their tenant scope (Milestone 1 task 17). */
const LEDGER_READERS = { app_api: ['SELECT'], app_worker: ['SELECT'] } as const;

/** The NOLOGIN owner of franchise.purge_expired_idempotency_keys() (Milestone 1 task 19). */
const FRANCHISE_RETENTION_OWNER = 'fn_franchise_retention';
/** The NOLOGIN owner of franchise.record_application_status(), the timeline writer (task 19). */
const FRANCHISE_HISTORY_OWNER = 'fn_franchise_history';
/**
 * The NOLOGIN owner of the agreement definers (Milestone 1 task 20): the
 * territory-overlap trigger and the gate read, which see every franchise's
 * agreements and rights.
 */
const FRANCHISE_AGREEMENTS_OWNER = 'fn_franchise_agreements';

/**
 * Franchise applications and due diligence (Milestone 1 task 19; data model
 * 2.4, 2.18; FMS-05). app_api writes the declared columns under per-command
 * policies (HQ reviewers in their tenant scope, applicants in self scope on
 * the HQ tenant) and triggers that hold the status steps; fn_core_tenancy
 * reads approved applications for core.create_franchise_tenant() (02 D3
 * source reads). The module keeps its own idempotency keys and status
 * timeline (D9).
 */
const FRANCHISE_TABLES: readonly ManifestTable[] = [
  {
    table: 'franchise.idempotency_keys',
    kind: 'T',
    scopeColumns: ['tenant_id', 'principal_id'],
    grants: { app_api: ['SELECT'], [FRANCHISE_RETENTION_OWNER]: ['SELECT', 'DELETE'] },
    columnGrants: insertColumnGrants(['app_api'], IDEMPOTENCY_WRITER_COLUMNS),
  },
  {
    table: 'franchise.status_history',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'] },
    // Only the definer status trigger writes the timeline (review of task 19).
    columnGrants: {
      [FRANCHISE_HISTORY_OWNER]: columns('INSERT', [
        'tenant_id',
        'entity_type',
        'entity_id',
        'from_status',
        'to_status',
        'reason_code',
        'actor_type',
        'actor_id',
        'correlation_id',
      ]),
    },
  },
  {
    table: 'franchise.applications',
    kind: 'T',
    scopeColumns: ['tenant_id', 'applicant_person_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [TENANCY_OWNER]: ['SELECT'],
      // The activation readiness read (task 21, FMS-05).
      [FRANCHISE_ONBOARDING_OWNER]: ['SELECT'],
    },
    columnGrants: {
      app_api: {
        ...columns('INSERT', [
          'tenant_id',
          'applicant_person_id',
          'proposed_parent_tenant_id',
          'dek_id',
        ]),
        ...Object.fromEntries(
          [
            'proposed_type',
            'franchise_model',
            'legal_entity_name',
            'registration_number',
            'country_code',
            'city',
          ].map((name) => [name, ['INSERT', 'UPDATE'] as const]),
        ),
        ...columns('UPDATE', [
          'status',
          'submitted_at',
          'decided_by',
          'decided_at',
          'decision_reason_code',
          'created_tenant_id',
          'row_version',
          'updated_at',
        ]),
      },
    },
  },
  {
    table: 'franchise.application_owners',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT', 'DELETE'], app_api_hq: ['SELECT'] },
    columnGrants: {
      app_api: columns('INSERT', [
        'tenant_id',
        'application_id',
        'full_name_enc',
        'ownership_bp',
        'is_applicant',
      ]),
    },
  },
  {
    table: 'franchise.application_documents',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT', 'DELETE'], app_api_hq: ['SELECT'] },
    columnGrants: {
      app_api: columns('INSERT', ['tenant_id', 'application_id', 'kind', 'file_id', 'attached_by']),
    },
  },
  {
    table: 'franchise.due_diligence_checks',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [FRANCHISE_ONBOARDING_OWNER]: ['SELECT'],
    },
    columnGrants: {
      app_api: {
        ...columns('INSERT', ['tenant_id', 'application_id', 'check_type', 'opened_by']),
        ...columns('UPDATE', [
          'status',
          'reviewer_person_id',
          'outcome_reason_code',
          'evidence_file_id',
          'decided_at',
          'row_version',
          'updated_at',
        ]),
      },
    },
  },
  // Agreements, franchise types and territory rights (Milestone 1 task 20;
  // FMS-02, FMS-03, FMS-06). app_api writes in an HQ scope under per-command
  // policies and triggers; franchise staff read their own rows and file
  // centre requests; fn_franchise_agreements reads every franchise's
  // agreements and rights inside its definers (overlap check, gate read).
  {
    table: 'franchise.agreements',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: {
      app_api: ['SELECT'],
      [FRANCHISE_AGREEMENTS_OWNER]: ['SELECT'],
      [FRANCHISE_ONBOARDING_OWNER]: ['SELECT'],
      // The renewal job and the lapse read (Milestone 1 task 50).
      [FRANCHISE_RENEWAL_OWNER]: ['SELECT'],
    },
    columnGrants: {
      app_api: {
        ...columns('INSERT', ['tenant_id', 'application_id', 'created_by']),
        ...columns('UPDATE', ['status', 'row_version', 'updated_at']),
      },
    },
  },
  {
    table: 'franchise.agreement_versions',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: {
      app_api: ['SELECT'],
      [FRANCHISE_AGREEMENTS_OWNER]: ['SELECT'],
      [FRANCHISE_ONBOARDING_OWNER]: ['SELECT'],
      // The renewal job and the lapse read (Milestone 1 task 50).
      [FRANCHISE_RENEWAL_OWNER]: ['SELECT'],
    },
    columnGrants: {
      app_api: {
        ...columns('INSERT', ['tenant_id', 'agreement_id', 'version_no', 'prepared_by']),
        ...Object.fromEntries(
          [
            'franchise_type',
            'effective_from',
            'expires_on',
            'renewal_notice_days',
            'sub_franchising_allowed',
          ].map((name) => [name, ['INSERT', 'UPDATE'] as const]),
        ),
        ...columns('UPDATE', [
          'status',
          'signed_file_id',
          'signature_provider',
          'signature_reference',
          'evidence_recorded_by',
          'evidence_recorded_at',
          'signed_at',
          'row_version',
          'updated_at',
        ]),
      },
    },
  },
  {
    table: 'franchise.agreement_programs',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT', 'DELETE'], [FRANCHISE_AGREEMENTS_OWNER]: ['SELECT'] },
    columnGrants: {
      app_api: columns('INSERT', ['tenant_id', 'agreement_version_id', 'program_id', 'capacity']),
    },
  },
  {
    table: 'franchise.agreement_services',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT', 'DELETE'] },
    columnGrants: {
      app_api: columns('INSERT', ['tenant_id', 'agreement_version_id', 'service_code']),
    },
  },
  {
    table: 'franchise.agreement_approvals',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'] },
    columnGrants: {
      app_api: columns('INSERT', [
        'tenant_id',
        'agreement_version_id',
        'approver_person_id',
        'signed_file_id',
        'reason_code',
      ]),
    },
  },
  {
    table: 'franchise.territory_rights',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT', 'DELETE'], [FRANCHISE_AGREEMENTS_OWNER]: ['SELECT'] },
    columnGrants: {
      app_api: columns('INSERT', [
        'tenant_id',
        'agreement_version_id',
        'territory_id',
        'exclusivity',
        'online_recruitment_rule',
        'valid_from',
        'valid_to',
        'created_by',
      ]),
    },
  },
  {
    // Contributors of a version (four eyes): written only by the definer
    // trigger owned by fn_franchise_history (commit security review).
    table: 'franchise.agreement_contributors',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'], [FRANCHISE_HISTORY_OWNER]: ['SELECT'] },
    columnGrants: {
      [FRANCHISE_HISTORY_OWNER]: columns('INSERT', [
        'tenant_id',
        'agreement_version_id',
        'person_id',
      ]),
    },
  },
  {
    table: 'franchise.centre_requests',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'] },
    columnGrants: {
      app_api: columns('INSERT', ['tenant_id', 'proposed_name', 'country_code', 'requested_by']),
    },
  },
  // Onboarding and activation (Milestone 1 task 21; FMS-07, OPS-05, REG-06,
  // HEF-12). app_api writes in an HQ scope under per-command policies and
  // triggers (staff checks in the tenant's own scope); the readiness, gate
  // and re-check definers read every franchise as fn_franchise_onboarding,
  // which alone inserts re-checks.
  {
    table: 'franchise.onboarding_tasks',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'], [FRANCHISE_ONBOARDING_OWNER]: ['SELECT'] },
    columnGrants: {
      app_api: columns('INSERT', [
        'tenant_id',
        'code',
        'status',
        'evidence_file_id',
        'reason_code',
        'recorded_by',
      ]),
    },
  },
  {
    table: 'franchise.tenant_domains',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'], [FRANCHISE_ONBOARDING_OWNER]: ['SELECT'] },
    columnGrants: {
      // The offboarding of an exited franchise (task 52).
      [OFFBOARDING_OWNER]: columns('SELECT', ['tenant_id', 'status']),
      app_api: {
        ...columns('INSERT', ['tenant_id', 'domain', 'verification_token', 'added_by']),
        ...columns('UPDATE', [
          'status',
          'verified_by',
          'verified_at',
          'revoked_by',
          'revoked_at',
          'row_version',
          'updated_at',
        ]),
      },
    },
  },
  {
    table: 'franchise.staff_checks',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'], [FRANCHISE_ONBOARDING_OWNER]: ['SELECT'] },
    columnGrants: {
      app_api: columns('INSERT', [
        'tenant_id',
        'membership_id',
        'kind',
        'outcome',
        'checked_on',
        'expires_on',
        'evidence_file_id',
        'reason_code',
        'recorded_by',
      ]),
    },
  },
  {
    table: 'franchise.teach_out_plans',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'], [FRANCHISE_ONBOARDING_OWNER]: ['SELECT'] },
    columnGrants: {
      app_api: {
        ...columns('INSERT', [
          'tenant_id',
          'version_no',
          'successor_tenant_id',
          'plan_file_id',
          'prepared_by',
        ]),
        ...columns('UPDATE', ['status', 'approved_by', 'approved_at', 'row_version', 'updated_at']),
      },
      // The exit blockers read whether the plan is active (task 51).
      [FRANCHISE_EXIT_OWNER]: columns('SELECT', ['tenant_id', 'id', 'status']),
    },
  },
  // The exit case of an ended franchise (Milestone 1 task 51, ExitPlan):
  // HQ writes it under the guard trigger; the exit definers read it.
  {
    table: 'franchise.exit_cases',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'], [FRANCHISE_EXIT_OWNER]: ['SELECT'] },
    columnGrants: {
      app_api: {
        ...columns('INSERT', [
          'tenant_id',
          'teach_out_plan_id',
          'successor_tenant_id',
          'opened_by',
        ]),
        ...columns('UPDATE', [
          'access_removed_by',
          'access_removed_at',
          'students_moved_by',
          'students_moved_at',
          'row_version',
          'updated_at',
        ]),
      },
    },
  },
  {
    table: 'franchise.teach_out_funding_checks',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'], [FRANCHISE_ONBOARDING_OWNER]: ['SELECT'] },
    columnGrants: {
      app_api: {
        ...columns('INSERT', [
          'tenant_id',
          'plan_id',
          'reason',
          'recheck_id',
          'instrument',
          'currency',
          'amount_minor',
          'term_cost_minor',
          'delivery_cost_6m_minor',
          'evidence_file_id',
          'enrolled_count',
          'submitted_by',
        ]),
        ...columns('UPDATE', [
          'status',
          'checked_by',
          'checked_at',
          'check_reason_code',
          'row_version',
          'updated_at',
        ]),
      },
    },
  },
  {
    table: 'franchise.teach_out_rechecks',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'], [FRANCHISE_ONBOARDING_OWNER]: ['SELECT'] },
    columnGrants: {
      [FRANCHISE_ONBOARDING_OWNER]: columns('INSERT', [
        'tenant_id',
        'trigger',
        'trigger_ref',
        'enrolled_count',
      ]),
    },
  },
  // Renewal reminders and remediation (Milestone 1 task 50; FMS-10). app_api
  // writes cases, items and evidence in an HQ scope under per-command
  // policies and triggers; fn_franchise_renewal opens cases at the first
  // reminder, marks overdue items escalated and alone writes reminders and
  // notices (no app role reads notices).
  {
    table: 'franchise.renewal_cases',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'], [FRANCHISE_RENEWAL_OWNER]: ['SELECT'] },
    columnGrants: {
      app_api: {
        ...columns('INSERT', ['tenant_id', 'agreement_version_id', 'opened_by']),
        ...columns('UPDATE', [
          'status',
          'decided_by',
          'decided_at',
          'decision_reason_code',
          'funding_check_id',
          'renewal_version_id',
          'row_version',
          'updated_at',
        ]),
      },
      [FRANCHISE_RENEWAL_OWNER]: columns('INSERT', ['tenant_id', 'agreement_version_id']),
    },
  },
  {
    table: 'franchise.remediation_items',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'], [FRANCHISE_RENEWAL_OWNER]: ['SELECT'] },
    columnGrants: {
      app_api: {
        ...columns('INSERT', [
          'tenant_id',
          'case_id',
          'category',
          'description',
          'owner_person_id',
          'due_on',
          'created_by',
          'assigned_to',
        ]),
        ...columns('UPDATE', [
          'status',
          'closed_by',
          'closed_at',
          'close_evidence_id',
          'row_version',
          'updated_at',
        ]),
      },
      [FRANCHISE_RENEWAL_OWNER]: columns('UPDATE', ['escalated_at']),
    },
  },
  {
    table: 'franchise.remediation_evidence',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'] },
    columnGrants: {
      app_api: columns('INSERT', ['tenant_id', 'item_id', 'file_id', 'submitted_by']),
    },
  },
  {
    table: 'franchise.renewal_reminders',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'], [FRANCHISE_RENEWAL_OWNER]: ['SELECT'] },
    columnGrants: {
      [FRANCHISE_RENEWAL_OWNER]: columns('INSERT', [
        'tenant_id',
        'agreement_version_id',
        'milestone',
        'due_on',
      ]),
    },
  },
  {
    table: 'franchise.renewal_notices',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [FRANCHISE_RENEWAL_OWNER]: ['SELECT'] },
    columnGrants: {
      [FRANCHISE_RENEWAL_OWNER]: {
        ...columns('INSERT', [
          'tenant_id',
          'franchise_tenant_id',
          'kind',
          'subject_id',
          'person_id',
        ]),
        ...columns('UPDATE', ['published_at']),
      },
    },
  },
];

/** The NOLOGIN owner of sis.purge_expired_idempotency_keys() (task 22). */
const SIS_RETENTION_OWNER = 'fn_sis_retention';

/** app_api reads every academic structure table (kind G, no RLS). */
const SIS_STRUCTURE_READERS = { app_api: ['SELECT'] } as const;

/**
 * The academic structure (Milestone 1 task 22; data model 2.7; D2 kind G):
 * global, no personal data, no RLS. app_api reads and inserts the content
 * columns; the guard trigger (sis.guard_structure_write()) lets only HQ
 * staff write and sets the actors, times and row versions. Updates change
 * only what may change after creation. The module keeps its own
 * idempotency keys (D9).
 */
const SIS_TABLES: readonly ManifestTable[] = [
  {
    table: 'sis.idempotency_keys',
    kind: 'T',
    scopeColumns: ['tenant_id', 'principal_id'],
    grants: { app_api: ['SELECT'], [SIS_RETENTION_OWNER]: ['SELECT', 'DELETE'] },
    columnGrants: insertColumnGrants(['app_api'], IDEMPOTENCY_WRITER_COLUMNS),
  },
  { table: 'sis.session_types', kind: 'G', scopeColumns: [], grants: { ...SIS_STRUCTURE_READERS } },
  {
    table: 'sis.academic_calendars',
    kind: 'G',
    scopeColumns: [],
    grants: { ...SIS_STRUCTURE_READERS },
    columnGrants: { app_api: columns('INSERT', ['code', 'name', 'level']) },
  },
  {
    table: 'sis.academic_sessions',
    kind: 'G',
    scopeColumns: [],
    // The worker's teach-out funding re-check reads term starts (task 21);
    // the enrollment definers read the cohort's start (task 28).
    grants: {
      ...SIS_STRUCTURE_READERS,
      app_worker: ['SELECT'],
      [SIS_ENROLLMENT_OWNER]: ['SELECT'],
      [SIS_COURSES_OWNER]: ['SELECT'],
      [SIS_RECORD_OWNER]: ['SELECT'],
    },
    columnGrants: {
      app_api: columns('INSERT', [
        'calendar_id',
        'parent_id',
        'session_type',
        'code',
        'name',
        'starts_on',
        'ends_on',
        'timezone',
      ]),
    },
  },
  {
    table: 'sis.session_dates',
    kind: 'G',
    scopeColumns: [],
    grants: { ...SIS_STRUCTURE_READERS, [SIS_COURSES_OWNER]: ['SELECT'] },
    columnGrants: {
      app_api: { ...columns('INSERT', ['session_id', 'kind']), at: ['INSERT', 'UPDATE'] },
      // The intake-closing alert reads the add deadline (task 28c).
      [SIS_ENROLLMENT_OWNER]: columns('SELECT', ['session_id', 'kind', 'at']),
    },
  },
  {
    table: 'sis.intakes',
    kind: 'G',
    scopeColumns: [],
    grants: {
      ...SIS_STRUCTURE_READERS,
      [SIS_ENROLLMENT_OWNER]: ['SELECT'],
      [SIS_RECORD_OWNER]: ['SELECT'],
    },
    columnGrants: {
      app_api: {
        ...columns('INSERT', ['program_version_id', 'session_id']),
        application_deadline: ['INSERT', 'UPDATE'],
        capacity: ['INSERT', 'UPDATE'],
      },
    },
  },
  {
    table: 'sis.course_offerings',
    kind: 'G',
    scopeColumns: [],
    grants: { ...SIS_STRUCTURE_READERS, [SIS_COURSES_OWNER]: ['SELECT'] },
    columnGrants: {
      app_api: {
        ...columns('INSERT', ['course_version_id', 'session_id', 'delivery_mode']),
        capacity: ['INSERT', 'UPDATE'],
      },
    },
  },
  {
    table: 'sis.sections',
    kind: 'G',
    scopeColumns: [],
    grants: { ...SIS_STRUCTURE_READERS, [SIS_COURSES_OWNER]: ['SELECT'] },
    columnGrants: {
      app_api: {
        ...columns('INSERT', ['course_offering_id', 'code', 'language', 'timezone']),
        capacity: ['INSERT', 'UPDATE'],
      },
    },
  },
  // The roster roles of a section (Milestone 2 task 13; data model 2.7,
  // 2.19.1): read by app.scope_sections for the kind C wall; person ids
  // only; no app role writes it yet.
  { table: 'sis.section_staff', kind: 'G', scopeColumns: [], grants: SIS_STRUCTURE_READERS },
];

/** app_api and app_api_hq read the student tables under the academic policy (D4). */
const STUDENT_READERS = { app_api: ['SELECT'], app_api_hq: ['SELECT'] } as const;

/**
 * The student record (Milestone 1 task 28; data model 2.7; D2 kind S, D4):
 * HQ's academic record, reached only through the academic scope (self, or
 * a current student link). App roles only read; fn_sis_enrollment writes
 * the record, enrollments and timeline, fn_sis_links the links, and
 * fn_core_person_links reads the links for the student person links.
 */
const SIS_STUDENT_TABLES: readonly ManifestTable[] = [
  {
    table: 'sis.students',
    kind: 'S',
    scopeColumns: ['student_id'],
    grants: {
      app_api_hq: ['SELECT'],
      [SIS_ENROLLMENT_OWNER]: ['SELECT', 'INSERT'],
      [SIS_COURSES_OWNER]: ['SELECT'],
      [SIS_TRANSFERS_OWNER]: ['SELECT'],
      [SIS_RECORD_OWNER]: ['SELECT'],
      [SIS_ACCOMMODATIONS_OWNER]: ['SELECT'],
    },
    // Never first_enrolled_at or created_at to app_api: a franchise never
    // learns the person studied elsewhere (task 25). The letter definers
    // read the number a letter states (task 58).
    columnGrants: {
      // The offboarding of an exited franchise (task 52).
      [OFFBOARDING_OWNER]: columns('SELECT', ['student_id', 'student_number']),
      app_api: columns('SELECT', ['student_id', 'student_number']),
      [SIS_LETTERS_OWNER]: columns('SELECT', ['student_id', 'student_number']),
    },
  },
  {
    table: 'sis.student_tenant_links',
    kind: 'S',
    scopeColumns: ['student_id', 'tenant_id'],
    scopeDefining: { functionOwner: SIS_LINKS_OWNER },
    grants: {
      ...STUDENT_READERS,
      [SIS_LINKS_OWNER]: ['SELECT', 'INSERT'],
      [PERSON_LINKS_OWNER]: ['SELECT'],
      [SIS_TRANSFERS_OWNER]: ['SELECT'],
    },
    // A link is only ever closed. The accommodation owner reads the tenants
    // whose holds keep an accommodation (task 67c).
    columnGrants: {
      [SIS_LINKS_OWNER]: { valid_to: ['UPDATE'] },
      [SIS_ACCOMMODATIONS_OWNER]: columns('SELECT', ['student_id', 'tenant_id']),
    },
  },
  {
    table: 'sis.program_enrollments',
    kind: 'S',
    scopeColumns: ['student_id'],
    grants: {
      app_api_hq: ['SELECT'],
      [SIS_ENROLLMENT_OWNER]: ['SELECT', 'INSERT'],
      [SIS_LINKS_OWNER]: ['SELECT'],
      [SIS_COURSES_OWNER]: ['SELECT'],
      [SIS_TRANSFERS_OWNER]: ['SELECT'],
      [SIS_RECORD_OWNER]: ['SELECT'],
    },
    // Column grants to app_api: the table-level grant is HQ's only (task 25
    // privacy review).
    columnGrants: {
      // The tenants an accommodation's retention asks holds of (task 67c).
      [SIS_ACCOMMODATIONS_OWNER]: columns('SELECT', ['student_id', 'enrolled_via_tenant_id']),
      // The offboarding of an exited franchise (task 52).
      [OFFBOARDING_OWNER]: columns('SELECT', [
        'id',
        'student_id',
        'enrolled_via_tenant_id',
        'status',
        'started_on',
        'completed_on',
      ]),
      app_api: columns('SELECT', [
        'id',
        'student_id',
        'program_version_id',
        'intake_id',
        'enrolled_via_tenant_id',
        'application_id',
        'program_authorization_id',
        'status',
        'started_on',
        'completed_on',
        'row_version',
        'created_at',
        'updated_at',
      ]),
      // The facts an enrolment letter states (Milestone 1 task 58).
      [SIS_LETTERS_OWNER]: columns('SELECT', [
        'id',
        'student_id',
        'program_version_id',
        'program_authorization_id',
        'status',
        'started_on',
      ]),
    },
  },
  {
    table: 'sis.status_history',
    kind: 'S',
    scopeColumns: ['student_id'],
    grants: {
      ...STUDENT_READERS,
      [SIS_ENROLLMENT_OWNER]: ['INSERT'],
      [SIS_COURSES_OWNER]: ['INSERT'],
    },
  },
  // Course registration (Milestone 1 task 29; CMS-SIS-03, FINF-07): app
  // roles only read (self, the delivering franchise for course enrollments
  // and memberships, HQ with all-tenant scope); fn_sis_courses writes
  // through its definers, and changes only the end columns its guards allow.
  {
    table: 'sis.course_enrollments',
    kind: 'S',
    scopeColumns: ['student_id', 'delivering_tenant_id'],
    grants: {
      ...STUDENT_READERS,
      [SIS_COURSES_OWNER]: ['SELECT', 'INSERT'],
      [SIS_RECORD_OWNER]: ['SELECT'],
    },
    columnGrants: {
      [SIS_COURSES_OWNER]: columns('UPDATE', ['status', 'ended_at', 'deferred_to_id']),
    },
  },
  {
    table: 'sis.section_memberships',
    kind: 'S',
    scopeColumns: ['student_id'],
    grants: { ...STUDENT_READERS, [SIS_COURSES_OWNER]: ['SELECT', 'INSERT'] },
    columnGrants: { [SIS_COURSES_OWNER]: { valid_to: ['UPDATE'] } },
  },
  {
    table: 'sis.waitlist_entries',
    kind: 'S',
    scopeColumns: ['student_id'],
    grants: { ...STUDENT_READERS, [SIS_COURSES_OWNER]: ['SELECT', 'INSERT'] },
    columnGrants: {
      [SIS_COURSES_OWNER]: columns('UPDATE', [
        'status',
        'offered_at',
        'offer_expires_at',
        'decided_at',
        'course_enrollment_id',
      ]),
    },
  },
  {
    table: 'sis.enrollment_overrides',
    kind: 'S',
    scopeColumns: ['student_id'],
    grants: { ...STUDENT_READERS, [SIS_COURSES_OWNER]: ['SELECT', 'INSERT'] },
  },
  {
    table: 'sis.external_credits',
    kind: 'S',
    scopeColumns: ['student_id'],
    grants: {
      ...STUDENT_READERS,
      [SIS_COURSES_OWNER]: ['SELECT', 'INSERT'],
      [SIS_RECORD_OWNER]: ['SELECT'],
    },
  },
  // Accommodations (Milestone 1 task 67; D15, Decisions 46): special-category
  // data in the sensitive schema; only the NOLOGIN fn_sis_accommodations reads
  // and inserts, through audited definers; no login role has a grant.
  {
    table: 'sensitive.accommodations',
    kind: 'S',
    scopeColumns: ['student_id'],
    grants: { [SIS_ACCOMMODATIONS_OWNER]: ['SELECT', 'INSERT'] },
  },
  // Their endings and key destructions (Milestone 1 task 67c): append-only,
  // the same owner only.
  {
    table: 'sensitive.accommodation_endings',
    kind: 'S',
    scopeColumns: ['student_id'],
    grants: { [SIS_ACCOMMODATIONS_OWNER]: ['SELECT', 'INSERT'] },
  },
  {
    table: 'sensitive.accommodation_key_destructions',
    kind: 'S',
    scopeColumns: ['student_id'],
    grants: { [SIS_ACCOMMODATIONS_OWNER]: ['SELECT', 'INSERT'] },
  },
  {
    table: 'sis.holds',
    kind: 'S',
    scopeColumns: ['student_id'],
    grants: { ...STUDENT_READERS, [SIS_COURSES_OWNER]: ['SELECT', 'INSERT'] },
    columnGrants: {
      [SIS_COURSES_OWNER]: columns('UPDATE', ['released_at', 'released_by', 'release_reason_code']),
    },
  },
  {
    table: 'sis.hold_types',
    kind: 'G',
    scopeColumns: [],
    grants: { app_api: ['SELECT'], app_api_hq: ['SELECT'], [SIS_COURSES_OWNER]: ['SELECT'] },
  },
  // Student transfers (Milestone 1 task 30; OPS-06): the student and HQ
  // read transfers and their timeline; a franchise reads only through a
  // definer; fn_sis_transfers writes; fn_sis_links reads completed ones.
  {
    table: 'sis.transfer_settings',
    kind: 'G',
    scopeColumns: [],
    grants: { app_api: ['SELECT'], app_api_hq: ['SELECT'], [SIS_TRANSFERS_OWNER]: ['SELECT'] },
  },
  {
    table: 'sis.transfers',
    kind: 'S',
    scopeColumns: ['student_id'],
    // No app_api grant: the student and franchises read through definers
    // that leave out the staff ids and the other franchise (security review).
    grants: {
      app_api_hq: ['SELECT'],
      [SIS_TRANSFERS_OWNER]: ['SELECT', 'INSERT'],
      [SIS_LINKS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      [SIS_TRANSFERS_OWNER]: columns('UPDATE', [
        'status',
        'sender_comment_code',
        'sender_commented_by',
        'sender_commented_at',
        'accepted_by',
        'accepted_at',
        'receiving_authorization_id',
        'approved_by',
        'approved_at',
        'effective_at',
        'completed_at',
        'completion_checked_at',
        'decided_by',
        'decided_at',
        'decision_reason_code',
      ]),
      // The offboarding export reads completed transfers (task 52 with 30).
      [OFFBOARDING_OWNER]: columns('SELECT', [
        'id',
        'program_enrollment_id',
        'from_tenant_id',
        'to_tenant_id',
        'status',
        'completed_at',
      ]),
    },
  },
  {
    table: 'sis.transfer_events',
    kind: 'S',
    scopeColumns: ['student_id'],
    grants: { app_api_hq: ['SELECT'], [SIS_TRANSFERS_OWNER]: ['SELECT', 'INSERT'] },
  },
  {
    table: 'sis.transfer_notices',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [SIS_TRANSFERS_OWNER]: ['SELECT', 'INSERT'] },
    columnGrants: { [SIS_TRANSFERS_OWNER]: { published_at: ['UPDATE'] } },
  },
  // Queued campus-to-learning events (Milestone 2 task 16, SRS §19): only
  // the course definers' owner reads and writes them, through the triggers
  // and the worker definers.
  {
    table: 'sis.lms_events',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [SIS_COURSES_OWNER]: ['SELECT', 'INSERT'] },
    columnGrants: { [SIS_COURSES_OWNER]: { published_at: ['UPDATE'] } },
  },
  // Staff told that an accepted applicant is not enrolled yet (owner
  // decision 2026-12-24): only the definers' owner reads and writes it.
  {
    table: 'sis.enrollment_alerts',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [SIS_ENROLLMENT_OWNER]: ['SELECT', 'INSERT'] },
    columnGrants: { [SIS_ENROLLMENT_OWNER]: { published_at: ['UPDATE'] } },
  },
  // HQ admissions told before a held applicant's intake closes (Milestone 1
  // task 28c): the versioned alert days, and the alerts (owner only).
  {
    table: 'sis.enrollment_window_settings',
    kind: 'G',
    scopeColumns: [],
    grants: { app_api: ['SELECT'], app_api_hq: ['SELECT'], [SIS_ENROLLMENT_OWNER]: ['SELECT'] },
  },
  {
    table: 'sis.enrollment_window_alerts',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [SIS_ENROLLMENT_OWNER]: ['SELECT', 'INSERT'] },
    columnGrants: { [SIS_ENROLLMENT_OWNER]: { published_at: ['UPDATE'] } },
  },
  // Enrolment letters (Milestone 1 task 58; CMS-SIS-06): only the letter
  // definers read and write them; no login role has a grant.
  {
    table: 'sis.enrolment_letters',
    kind: 'S',
    scopeColumns: ['student_id'],
    grants: { [SIS_LETTERS_OWNER]: ['SELECT', 'INSERT'] },
    columnGrants: {
      [SIS_LETTERS_OWNER]: columns('UPDATE', [
        'status',
        'decided_by',
        'decided_at',
        'reject_reason_code',
        'issued_on',
        'student_number',
        'program_code',
        'program_name',
        'program_version_no',
        'qualification_level',
        'awarding_body',
        'delivery_mode',
        'started_on',
        'duration_months',
        'facts_sha256',
        'file_id',
        'reference_sha256',
        'revoked_by',
        'revoked_at',
        'revoke_reason_code',
        'row_version',
      ]),
    },
  },
];

/** The NOLOGIN owner of admissions.record_catalog_entry_status(), the catalog timeline writer (task 22). */
const ADMISSIONS_HISTORY_OWNER = 'fn_admissions_history';
/** The NOLOGIN owner of the public catalog readers (task 22). */
const ADMISSIONS_CATALOG_OWNER = 'fn_admissions_catalog';
/** The NOLOGIN owner of the public catalog read model's sync trigger and repair (task 22c). */
const ADMISSIONS_LISTING_OWNER = 'fn_admissions_listing';

/**
 * Catalog entries (Milestone 1 task 22; data model 2.6; CMS-ADM-01):
 * app_api writes the declared columns in its tenant scope under a guard
 * trigger that holds the status steps; the public readers' owner sees
 * published rows only. The idempotency keys and the status timeline are
 * the module's shared tables (task 23, ADMISSIONS_TABLES).
 */
const CATALOG_TABLES: readonly ManifestTable[] = [
  {
    table: 'admissions.catalog_entries',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: {
      app_api: ['SELECT'],
      [ADMISSIONS_CATALOG_OWNER]: ['SELECT'],
      // The submission reads the published entry a draft names (task 24).
      [ADMISSIONS_SUBMIT_OWNER]: ['SELECT'],
      // The read model's sync reads published entries (task 22c).
      [ADMISSIONS_LISTING_OWNER]: ['SELECT'],
    },
    columnGrants: {
      // The exit withdraws the ended franchise's entries (Milestone 2 task 10).
      [ADMISSIONS_EXIT_OWNER]: {
        tenant_id: ['SELECT'],
        id: ['SELECT'],
        status: ['SELECT', 'UPDATE'],
        withdrawal_reason_code: ['UPDATE'],
      },
      app_api: {
        ...columns('INSERT', [
          'tenant_id',
          'program_version_id',
          'intake_id',
          'country_code',
          'delivery_mode',
        ]),
        published_from: ['INSERT', 'UPDATE'],
        published_to: ['INSERT', 'UPDATE'],
        ...columns('UPDATE', ['status', 'program_authorization_id', 'withdrawal_reason_code']),
      },
      // The eligibility gate reads the market of an application's entry
      // (Milestone 1 task 26).
      [ADMISSIONS_ELIGIBILITY_OWNER]: columns('SELECT', ['id', 'country_code', 'delivery_mode']),
      // And of the offer, acceptance and appeal steps (task 27).
      [ADMISSIONS_OFFERS_OWNER]: columns('SELECT', ['id', 'country_code', 'delivery_mode']),
      // The public inquiry finds the published entry's tenant (task 33).
      [ADMISSIONS_INQUIRIES_OWNER]: columns('SELECT', [
        'tenant_id',
        'id',
        'status',
        'published_from',
        'published_to',
      ]),
    },
  },
  // The public catalog read model (task 22c, option A of PR #87): published
  // entries only, no personal data; app_api reads it, only the sync trigger
  // and the repair (fn_admissions_listing) write it.
  {
    table: 'admissions.public_catalog_listings',
    kind: 'G',
    scopeColumns: [],
    grants: {
      app_api: ['SELECT'],
      [ADMISSIONS_LISTING_OWNER]: ['SELECT', 'INSERT', 'DELETE'],
    },
    columnGrants: {
      [ADMISSIONS_LISTING_OWNER]: columns('UPDATE', [
        'program_version_id',
        'intake_id',
        'country_code',
        'delivery_mode',
        'program_authorization_id',
        'published_from',
        'published_to',
        'synced_at',
      ]),
    },
  },
];

/**
 * The ledger core (Milestone 1 task 17; database design D6, D13; data
 * model 2.11). App roles read in their tenant scope; only fn_finance_ledger
 * writes, through its definer functions, and never the insert-time columns
 * (id, created_xid, recorded_at, created_at, computed_at). Document series
 * are the one table app roles write (+1 steps only, a guard trigger).
 */
const LEDGER_TABLES: readonly ManifestTable[] = [
  {
    table: 'finance.ledger_accounts',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...LEDGER_READERS, [LEDGER_OWNER]: ['SELECT'] },
    columnGrants: {
      [LEDGER_OWNER]: columns('INSERT', [
        'tenant_id',
        'code',
        'name',
        'type',
        'currency',
        'holder_type',
        'holder_id',
        'normal_side',
        'enforce_balance',
      ]),
    },
  },
  {
    table: 'finance.account_balances',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...LEDGER_READERS, [LEDGER_OWNER]: ['SELECT'] },
    columnGrants: {
      [LEDGER_OWNER]: {
        ...columns('INSERT', ['tenant_id', 'account_id', 'currency']),
        ...columns('UPDATE', ['posted_minor', 'version', 'updated_at']),
      },
    },
  },
  {
    table: 'finance.accounting_periods',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...LEDGER_READERS, [LEDGER_OWNER]: ['SELECT'] },
    columnGrants: {
      [LEDGER_OWNER]: {
        ...columns('INSERT', ['tenant_id', 'period_start', 'period_end']),
        ...columns('UPDATE', ['status', 'closed_by', 'closed_at', 'row_version', 'updated_at']),
      },
    },
  },
  {
    table: 'finance.journal_entries',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...LEDGER_READERS, [LEDGER_OWNER]: ['SELECT'] },
    columnGrants: {
      [LEDGER_OWNER]: columns('INSERT', [
        'tenant_id',
        'period_id',
        'effective_on',
        'kind',
        'description',
        'reason_code',
        'source_module',
        'source_type',
        'source_id',
        'idempotency_key',
        'request_hash',
        'reverses_entry_id',
        'posted_by_type',
        'posted_by',
      ]),
    },
  },
  {
    table: 'finance.journal_lines',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...LEDGER_READERS, [LEDGER_OWNER]: ['SELECT'] },
    columnGrants: {
      [LEDGER_OWNER]: columns('INSERT', [
        'tenant_id',
        'entry_id',
        'line_no',
        'account_id',
        'currency',
        'amount_minor',
        'account_version',
        'memo_code',
      ]),
    },
  },
  {
    table: 'finance.account_balance_snapshots',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...LEDGER_READERS },
    columnGrants: {
      [LEDGER_OWNER]: columns('INSERT', [
        'tenant_id',
        'account_id',
        'period_id',
        'currency',
        'closing_minor',
      ]),
    },
  },
  {
    table: 'finance.document_series',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...LEDGER_READERS },
    columnGrants: Object.fromEntries(
      ['app_api', 'app_worker'].map((role) => [
        role,
        {
          ...columns('INSERT', ['tenant_id', 'series_code', 'period_year']),
          next_value: ['INSERT', 'UPDATE'],
          updated_at: ['UPDATE'],
        },
      ]),
    ),
  },
  {
    table: 'finance.status_history',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...LEDGER_READERS },
    columnGrants: {
      [LEDGER_OWNER]: columns('INSERT', [
        'tenant_id',
        'entity_type',
        'entity_id',
        'from_status',
        'to_status',
        'effective_at',
        'reason_code',
        'reason',
        'actor_type',
        'actor_id',
        'correlation_id',
      ]),
    },
  },
];

/**
 * Leads, duplicate checks, lead disputes and the module's idempotency keys
 * (Milestone 1 task 23; OPS-02; D3, D9, D14; data model 2.6). App roles
 * write a lead's declared columns and its own status steps; only
 * fn_admissions_dedupe writes checks, disputes and the dispute steps of a
 * lead. Consent events (privacy, kind T, append-only) are written with the
 * lead.
 */
const ADMISSIONS_TABLES: readonly ManifestTable[] = [
  {
    table: 'admissions.leads',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [DEDUPE_OWNER]: ['SELECT'],
      [ADMISSIONS_SUBMIT_OWNER]: ['SELECT'],
    },
    columnGrants: {
      // The offboarding of an exited franchise (task 52).
      [OFFBOARDING_OWNER]: {
        tenant_id: ['SELECT'],
        id: ['SELECT'],
        dek_id: ['SELECT'],
        status: ['SELECT'],
        campaign_source: ['SELECT'],
        created_at: ['SELECT'],
        pii_shredded_at: ['SELECT'],
        email_hmac: ['UPDATE'],
        phone_hmac: ['UPDATE'],
      },
      app_api: {
        ...columns('INSERT', [
          'tenant_id',
          'catalog_entry_id',
          'campaign_source',
          'dek_id',
          'given_name_enc',
          'family_name_enc',
          'email_enc',
          'phone_enc',
          'hmac_key_version',
        ]),
        // Cleared by staff only to shred a converted lead whose consent was
        // withdrawn (the lead guard, task 24).
        email_hmac: ['INSERT', 'UPDATE'],
        phone_hmac: ['INSERT', 'UPDATE'],
        pii_shredded_at: ['UPDATE'],
        matching_disabled_at: ['UPDATE'],
        status: ['UPDATE'],
        assigned_membership_id: ['INSERT', 'UPDATE'],
        first_contact_at: ['UPDATE'],
        first_contact_method: ['UPDATE'],
      },
      [DEDUPE_OWNER]: columns('UPDATE', ['status']),
      // The legal-hold check reads a lead's conversion (task 24).
      fn_privacy_requests: columns('SELECT', [
        'tenant_id',
        'id',
        'status',
        'converted_application_id',
      ]),
      // The public inquiry adds a new lead and counts the day's leads (task 33).
      [ADMISSIONS_INQUIRIES_OWNER]: {
        ...columns('INSERT', [
          'tenant_id',
          'catalog_entry_id',
          'campaign_source',
          'dek_id',
          'given_name_enc',
          'family_name_enc',
          'email_enc',
          'email_hmac',
          'phone_enc',
          'phone_hmac',
          'hmac_key_version',
        ]),
        tenant_id: ['INSERT', 'SELECT'],
        id: ['SELECT'],
        created_by: ['SELECT'],
        created_at: ['SELECT'],
      },
      // Conversion at submission and shredding at erasure (task 24).
      [ADMISSIONS_SUBMIT_OWNER]: columns('UPDATE', [
        'status',
        'converted_application_id',
        'email_hmac',
        'phone_hmac',
        'pii_shredded_at',
        'matching_disabled_at',
        'dek_destroyed_at',
      ]),
    },
  },
  // The per-tenant daily lead limits (Milestone 1 task 23b; append-only):
  // the tenant's staff read them (the lead guard runs as the caller), HQ
  // through its scope; only the lead-limit owner writes them.
  {
    table: 'admissions.lead_daily_caps',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [ADMISSIONS_LEAD_CAP_OWNER]: ['SELECT'],
    },
    columnGrants: {
      [ADMISSIONS_LEAD_CAP_OWNER]: columns('INSERT', [
        'tenant_id',
        'version',
        'daily_cap',
        'previous_cap',
        'set_by',
      ]),
      // The lead guard reads the limit as the inquiry definer (task 33).
      [ADMISSIONS_INQUIRIES_OWNER]: columns('SELECT', ['tenant_id', 'version', 'daily_cap']),
    },
  },
  {
    table: 'admissions.duplicate_checks',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'], app_api_hq: ['SELECT'], [DEDUPE_OWNER]: ['SELECT'] },
    columnGrants: {
      [DEDUPE_OWNER]: columns('INSERT', [
        'tenant_id',
        'lead_id',
        'checked_by',
        'result',
        'dispute_id',
      ]),
    },
  },
  {
    table: 'admissions.lead_disputes',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'], app_api_hq: ['SELECT'], [DEDUPE_OWNER]: ['SELECT'] },
    columnGrants: {
      [DEDUPE_OWNER]: {
        ...columns('INSERT', [
          'tenant_id',
          'lead_tenant_id',
          'lead_id',
          'other_tenant_id',
          'other_lead_id',
        ]),
        // Inserted (an open or a queued dispute) and updated (promotion, decision).
        status: ['INSERT', 'UPDATE'],
        opened_at: ['INSERT', 'UPDATE'],
        opened_by_tenant_id: ['INSERT', 'UPDATE'],
        ...columns('UPDATE', ['decision', 'decided_by', 'decided_at', 'row_version', 'updated_at']),
      },
    },
  },
  {
    table: 'admissions.lead_dispute_links',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'], app_api_hq: ['SELECT'], [DEDUPE_OWNER]: ['SELECT'] },
    columnGrants: {
      [DEDUPE_OWNER]: columns('INSERT', ['tenant_id', 'lead_id', 'dispute_id']),
    },
  },
  {
    table: 'admissions.status_history',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      // The applicant link's source read (core.link_applicant(), task 24).
      [PERSON_LINKS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      // The exit move's timeline rows (Milestone 2 task 10).
      [ADMISSIONS_EXIT_OWNER]: columns('INSERT', [
        'tenant_id',
        'entity_type',
        'entity_id',
        'from_status',
        'to_status',
        'reason_code',
        'actor_type',
        'actor_id',
        'correlation_id',
      ]),
      // Lead rows (task 23) and reassignment rows with their reason (task 24).
      [DEDUPE_OWNER]: columns('INSERT', [
        'tenant_id',
        'entity_type',
        'entity_id',
        'from_status',
        'to_status',
        'reason_code',
        'actor_type',
        'actor_id',
        'correlation_id',
      ]),
      // The catalog entry timeline (task 22; one shared table, widened by
      // migrations 20261222130310 and 20261222130320).
      [ADMISSIONS_HISTORY_OWNER]: columns('INSERT', [
        'tenant_id',
        'entity_type',
        'entity_id',
        'from_status',
        'to_status',
        'reason_code',
        'actor_type',
        'actor_id',
        'correlation_id',
      ]),
      // Offer and appeal rows (task 27).
      [ADMISSIONS_OFFERS_OWNER]: columns('INSERT', [
        'tenant_id',
        'entity_type',
        'entity_id',
        'from_status',
        'to_status',
        'reason_code',
        'actor_type',
        'actor_id',
      ]),
      // The closing time of the caller's own applications, for a report
      // after an application closes (task 45b).
      [SAFEGUARDING_OWNER]: columns('SELECT', [
        'tenant_id',
        'entity_type',
        'entity_id',
        'to_status',
        'effective_at',
      ]),
    },
  },
  {
    table: 'admissions.idempotency_keys',
    kind: 'T',
    scopeColumns: ['tenant_id', 'principal_id'],
    grants: { app_api: ['SELECT'], [ADMISSIONS_RETENTION_OWNER]: ['SELECT', 'DELETE'] },
    columnGrants: insertColumnGrants(['app_api'], IDEMPOTENCY_WRITER_COLUMNS),
  },
  // Applications and their documents (Milestone 1 task 24; data model 2.6;
  // kind H): the applicant in self scope, the handling tenant, HQ; the
  // definers' owners submit, reassign and link.
  {
    table: 'admissions.applications',
    kind: 'H',
    scopeColumns: ['person_id', 'handling_tenant_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [ADMISSIONS_SUBMIT_OWNER]: ['SELECT'],
      [DEDUPE_OWNER]: ['SELECT'],
      [PERSON_LINKS_OWNER]: ['SELECT'],
      // The eligibility definers read submitted applications (task 26).
      [ADMISSIONS_ELIGIBILITY_OWNER]: ['SELECT'],
      // The offer definers read them too (task 27).
      [ADMISSIONS_OFFERS_OWNER]: ['SELECT'],
      // And the equivalence definers (task 56).
      [ADMISSIONS_EQUIVALENCE_OWNER]: ['SELECT'],
    },
    columnGrants: {
      // The exit moves the ended franchise's live applications to HQ (task M2-10).
      [ADMISSIONS_EXIT_OWNER]: {
        id: ['SELECT'],
        person_id: ['SELECT'],
        status: ['SELECT'],
        handling_tenant_id: ['SELECT', 'UPDATE'],
      },
      // The offboarding of an exited franchise (task 52).
      [OFFBOARDING_OWNER]: columns('SELECT', [
        'id',
        'person_id',
        'handling_tenant_id',
        'status',
        'submitted_at',
      ]),
      // The offer, waitlist and appeal steps change the status (task 27).
      [ADMISSIONS_OFFERS_OWNER]: columns('UPDATE', ['status']),
      app_api: {
        ...columns('INSERT', ['person_id', 'catalog_entry_id']),
        answers_dek_id: ['INSERT', 'UPDATE'],
        form_answers_enc: ['INSERT', 'UPDATE'],
        ...columns('UPDATE', ['policy_version_id', 'status']),
      },
      [ADMISSIONS_SUBMIT_OWNER]: columns('UPDATE', [
        'status',
        'submitted_at',
        'handling_tenant_id',
        'lead_tenant_id',
        'lead_id',
        'application_number',
      ]),
      [DEDUPE_OWNER]: columns('UPDATE', ['handling_tenant_id']),
      // The legal-hold check resolves a converted lead to its person
      // and, for the duplicate-person match (task 25), a person to the
      // tenants handling their live applications.
      fn_privacy_requests: columns('SELECT', ['id', 'person_id', 'handling_tenant_id', 'status']),
      // The identity HMAC is set only for a live application of the caller
      // (core.index_applicant_identity(), task 25).
      [IDENTITY_OWNER]: columns('SELECT', ['id', 'person_id', 'status']),
      // An applicant's safeguarding report goes to the handling tenant of
      // their own latest live application (task 45, owner decision 2026-12-24).
      [SAFEGUARDING_OWNER]: columns('SELECT', [
        'id',
        'person_id',
        'handling_tenant_id',
        'status',
        'submitted_at',
      ]),
      // An applicant's ticket goes to the same tenant, or HQ (task 55).
      [HELPDESK_OWNER]: columns('SELECT', [
        'id',
        'person_id',
        'handling_tenant_id',
        'status',
        'submitted_at',
      ]),
    },
  },
  // Duplicate-person detection (Milestone 1 task 25): the HQ queue and its
  // timeline, IDs only, written only by fn_admissions_dedupe's definers and
  // the flag's status trigger.
  {
    table: 'admissions.duplicate_person_flags',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'], app_api_hq: ['SELECT'], [DEDUPE_OWNER]: ['SELECT'] },
    columnGrants: {
      // The link release reads the flag it releases (task 28c).
      [LINK_RELEASE_OWNER]: columns('SELECT', [
        'tenant_id',
        'id',
        'status',
        'row_version',
        'person_id',
        'other_person_id',
      ]),
      // Whether a person is under duplicate review, before a student record
      // is created (admissions.enrollment_facts(), Milestone 1 task 28).
      [ADMISSIONS_OFFERS_OWNER]: columns('SELECT', [
        'tenant_id',
        'person_id',
        'other_person_id',
        'status',
      ]),
      [DEDUPE_OWNER]: {
        ...columns('INSERT', ['tenant_id', 'person_id', 'other_person_id', 'application_id']),
        ...columns('UPDATE', [
          'status',
          'proposed_by',
          'proposed_at',
          'decided_by',
          'decided_at',
          'row_version',
          'updated_at',
        ]),
      },
    },
  },
  // The duplicate-person sweep's cursor (one row, kind G, IDs only).
  {
    table: 'admissions.duplicate_person_sweep',
    kind: 'G',
    scopeColumns: [],
    grants: { [DEDUPE_OWNER]: ['SELECT'] },
    columnGrants: { [DEDUPE_OWNER]: columns('UPDATE', ['last_application_id', 'updated_at']) },
  },
  // Two-officer releases of linked flags (Milestone 1 task 28c): HQ reads
  // them with the flags; only fn_admissions_release writes them.
  {
    table: 'admissions.duplicate_link_releases',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [LINK_RELEASE_OWNER]: ['SELECT', 'INSERT'],
    },
    columnGrants: {
      [LINK_RELEASE_OWNER]: columns('UPDATE', [
        'status',
        'completed_by',
        'completed_at',
        'withdrawn_at',
      ]),
    },
  },
  {
    table: 'admissions.duplicate_person_events',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'], app_api_hq: ['SELECT'] },
    columnGrants: {
      [DEDUPE_OWNER]: columns('INSERT', [
        'tenant_id',
        'flag_id',
        'from_status',
        'to_status',
        'actor_type',
        'actor_id',
      ]),
    },
  },
  {
    table: 'admissions.application_documents',
    kind: 'H',
    scopeColumns: ['application_id'],
    grants: {
      app_api: ['SELECT', 'DELETE'],
      app_api_hq: ['SELECT'],
      [ADMISSIONS_ELIGIBILITY_OWNER]: ['SELECT'],
      // An offer condition names one of the application's documents (task 27).
      [ADMISSIONS_OFFERS_OWNER]: ['SELECT'],
      // A credit-transfer request names its evidence document (task 56).
      [ADMISSIONS_EQUIVALENCE_OWNER]: ['SELECT'],
    },
    columnGrants: {
      app_api: columns('INSERT', ['application_id', 'kind', 'file_id', 'file_purpose']),
    },
  },
  // Eligibility (Milestone 1 task 26; data model 2.6; kind H children of
  // applications, append-only): readable as the application is; written
  // only by the eligibility definers (fn_admissions_eligibility).
  {
    table: 'admissions.eligibility_checks',
    kind: 'H',
    scopeColumns: ['application_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [ADMISSIONS_ELIGIBILITY_OWNER]: ['SELECT'],
      // The appeal's independence and foreign-credential checks (task 27).
      [ADMISSIONS_OFFERS_OWNER]: ['SELECT'],
      // A decided foreign credential's result finding (task 56).
      [ADMISSIONS_EQUIVALENCE_OWNER]: ['SELECT'],
    },
    columnGrants: {
      [ADMISSIONS_ELIGIBILITY_OWNER]: columns('INSERT', [
        'application_id',
        'rule_version_id',
        'check_code',
        'finding',
        'method',
        'document_id',
        'recorded_by',
        'recorded_for_tenant_id',
      ]),
      // Only the equivalence owner sets the request id of a result (task 56).
      [ADMISSIONS_EQUIVALENCE_OWNER]: columns('INSERT', [
        'application_id',
        'rule_version_id',
        'check_code',
        'finding',
        'method',
        'document_id',
        'recorded_by',
        'recorded_for_tenant_id',
        'credit_transfer_request_id',
      ]),
    },
  },
  {
    table: 'admissions.eligibility_decisions',
    kind: 'H',
    scopeColumns: ['application_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [ADMISSIONS_ELIGIBILITY_OWNER]: ['SELECT'],
      [ADMISSIONS_OFFERS_OWNER]: ['SELECT'],
      // A foreign credential's result needs a rule that has not decided (task 56).
      [ADMISSIONS_EQUIVALENCE_OWNER]: ['SELECT'],
    },
    columnGrants: {
      // An upheld appeal records `appeal_upheld` (task 27).
      [ADMISSIONS_OFFERS_OWNER]: columns('INSERT', [
        'application_id',
        'sequence_no',
        'rule_version_id',
        'outcome',
        'decided_by_kind',
        'decided_by',
        'acting_tenant_id',
        'reason_code',
        'program_authorization_id',
      ]),
      [ADMISSIONS_ELIGIBILITY_OWNER]: columns('INSERT', [
        'application_id',
        'sequence_no',
        'rule_version_id',
        'outcome',
        'decided_by_kind',
        'decided_by',
        'acting_tenant_id',
        'reason_code',
        'program_authorization_id',
        'check_ids',
      ]),
    },
  },
  {
    table: 'admissions.identity_confirmations',
    kind: 'H',
    scopeColumns: ['application_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [ADMISSIONS_ELIGIBILITY_OWNER]: ['SELECT'],
      [ADMISSIONS_OFFERS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      [ADMISSIONS_ELIGIBILITY_OWNER]: columns('INSERT', [
        'application_id',
        'method',
        'result',
        'reason_code',
        'document_id',
        'confirmed_by',
      ]),
    },
  },
  // Equivalence and transfer credit (Milestone 1 task 56; data model 2.6;
  // kind H children of applications, append-only): readable as the
  // application is; written only by the equivalence definers.
  {
    table: 'admissions.credit_transfer_requests',
    kind: 'H',
    scopeColumns: ['application_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [ADMISSIONS_EQUIVALENCE_OWNER]: ['SELECT'],
    },
    columnGrants: {
      [ADMISSIONS_EQUIVALENCE_OWNER]: columns('INSERT', [
        'application_id',
        'kind',
        'eligibility_check_id',
        'check_code',
        'rule_version_id',
        'target_course_version_id',
        'source_institution',
        'source_course_code',
        'source_course_title',
        'source_credits_x100',
        'source_credit_type',
        'method',
        'document_id',
        'requested_by',
        'requested_for_tenant_id',
      ]),
    },
  },
  {
    table: 'admissions.credit_transfer_decisions',
    kind: 'H',
    scopeColumns: ['request_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [ADMISSIONS_EQUIVALENCE_OWNER]: ['SELECT'],
    },
    columnGrants: {
      [ADMISSIONS_EQUIVALENCE_OWNER]: columns('INSERT', [
        'request_id',
        'sequence_no',
        'outcome',
        'decided_by',
        'reason_code',
        'mapping_id',
        'awarded_credits_x100',
        'awarded_credit_type',
      ]),
    },
  },
  // Offers, waitlisting and appeals (Milestone 1 task 27; data model 2.6;
  // kind H children of applications): readable as the application is;
  // written only by the offer definers (fn_admissions_offers).
  {
    table: 'admissions.application_decisions',
    kind: 'H',
    scopeColumns: ['application_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [ADMISSIONS_OFFERS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      [ADMISSIONS_OFFERS_OWNER]: columns('INSERT', [
        'application_id',
        'from_status',
        'to_status',
        'reason_code',
        'decided_by',
        'acting_tenant_id',
      ]),
    },
  },
  {
    table: 'admissions.offers',
    kind: 'H',
    scopeColumns: ['application_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [ADMISSIONS_OFFERS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      [ADMISSIONS_OFFERS_OWNER]: {
        ...columns('INSERT', [
          'application_id',
          'kind',
          'response_days',
          'expires_at',
          'issued_by',
          'issued_for_tenant_id',
          'program_authorization_id',
        ]),
        ...columns('UPDATE', [
          'status',
          'decided_by',
          'withdrawal_reason_code',
          'accepted_authorization_id',
        ]),
      },
    },
  },
  {
    table: 'admissions.offer_conditions',
    kind: 'H',
    scopeColumns: ['offer_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [ADMISSIONS_OFFERS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      [ADMISSIONS_OFFERS_OWNER]: {
        ...columns('INSERT', ['offer_id', 'code']),
        ...columns('UPDATE', ['status', 'method', 'document_id', 'decided_by', 'decided_at']),
      },
    },
  },
  // Offer condition waivers (Milestone 1 task 27b; kind H child of
  // applications): staff read them as the application is, the applicant
  // never; written only by the waiver definers (fn_admissions_offers).
  {
    table: 'admissions.condition_waiver_decisions',
    kind: 'H',
    scopeColumns: ['application_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [ADMISSIONS_OFFERS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      [ADMISSIONS_OFFERS_OWNER]: columns('INSERT', [
        'condition_id',
        'application_id',
        'sequence_no',
        'step',
        'reason_code',
        'decided_by',
        'acting_tenant_id',
        'program_authorization_id',
      ]),
    },
  },
  {
    table: 'admissions.decision_appeals',
    kind: 'H',
    scopeColumns: ['application_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [ADMISSIONS_OFFERS_OWNER]: ['SELECT'],
      // An appeal's deciders never decide the equivalence (task 56 follow-up).
      [ADMISSIONS_EQUIVALENCE_OWNER]: ['SELECT'],
    },
    columnGrants: {
      [ADMISSIONS_OFFERS_OWNER]: {
        ...columns('INSERT', ['application_id', 'decision_id', 'grounds_code', 'filed_by']),
        // The first of two officers upholding an eligibility appeal (owner
        // decision 2026-12-24).
        ...columns('UPDATE', [
          'status',
          'decided_by',
          'decided_at',
          'outcome_reason_code',
          'first_upheld_by',
          'first_upheld_reason_code',
        ]),
      },
    },
  },
  // The applicant's notices (task 27): only the owner reads and writes them;
  // the worker and the notification trigger use its definers.
  {
    table: 'admissions.applicant_notices',
    kind: 'H',
    scopeColumns: ['application_id', 'tenant_id', 'person_id'],
    grants: { [ADMISSIONS_OFFERS_OWNER]: ['SELECT'] },
    columnGrants: {
      [ADMISSIONS_OFFERS_OWNER]: {
        ...columns('INSERT', ['application_id', 'tenant_id', 'person_id', 'kind', 'subject_id']),
        ...columns('UPDATE', ['published_at']),
      },
    },
  },
  {
    table: 'privacy.consent_events',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      // The deferred shred of converted leads (task 24).
      [ADMISSIONS_SUBMIT_OWNER]: ['SELECT'],
    },
    columnGrants: {
      app_api: columns('INSERT', [
        'tenant_id',
        'subject_type',
        'subject_id',
        'purpose_code',
        'notice_version_id',
        'action',
        'method',
      ]),
      // The public inquiry records the lead's own web consent (task 33).
      [ADMISSIONS_INQUIRIES_OWNER]: columns('INSERT', [
        'tenant_id',
        'subject_type',
        'subject_id',
        'purpose_code',
        'notice_version_id',
        'action',
        'method',
      ]),
    },
  },
];

/** The NOLOGIN owner of finance.purge_expired_idempotency_keys() (Milestone 1 task 18). */
const FINANCE_RETENTION_OWNER = 'fn_finance_retention';

/** The NOLOGIN owner of the deposit readers (Milestone 2 task 5). */
const FINANCE_DEPOSITS_OWNER = 'fn_finance_deposits';

/** The NOLOGIN owner of finance.catalog_fee_items(), the public catalog's fee reader (task 22). */
const FINANCE_CATALOG_OWNER = 'fn_finance_catalog';

/**
 * The NOLOGIN owner of the provider account registry and the webhook's
 * account lookup (Milestone 1 task 31; 02 D6).
 */
const FINANCE_WEBHOOKS_OWNER = 'fn_finance_webhooks';

/** The NOLOGIN owner of the payer's own checkout definers (Milestone 1 task 31). */
const FINANCE_PAYMENTS_OWNER = 'fn_finance_payments';

/** The NOLOGIN owner of the refund notice definers (Milestone 2 task 6). */
const FINANCE_NOTICES_OWNER = 'fn_finance_notices';
/** Owner of the franchise view of the HQ book (Milestone 2 task 8b). */
const FRANCHISE_VIEW_OWNER = 'fn_finance_franchise_view';

/** The API reads finance documents in its tenant scope (Milestone 1 task 18). */
const FINANCE_DOCUMENT_READERS = { app_api: ['SELECT'] } as const;

/** app_api inserts these columns of a finance document table; defaults and guards set the rest. */
function apiInserts(
  names: readonly string[],
  updates: readonly string[] = [],
): Readonly<Record<string, Readonly<Record<string, readonly TablePrivilege[]>>>> {
  const grants: Record<string, TablePrivilege[]> = {};
  for (const name of names) grants[name] = ['INSERT'];
  for (const name of updates) grants[name] = [...(grants[name] ?? []), 'UPDATE'];
  return { app_api: grants };
}

/**
 * Fee schedules, awards, invoices and credit notes (Milestone 1 task 18;
 * database design D5, D6, D8, D13, D16; data model 2.11). app_api reads and
 * writes in its tenant scope; actors, times and the schedule scope come from
 * defaults and the guard triggers, never from an insert column, and the
 * status columns are the only ones it may update. The idempotency keys of
 * the finance routes are finance's own (data model 2.18, D9).
 */
const FEES_INVOICES_TABLES: readonly ManifestTable[] = [
  {
    table: 'finance.idempotency_keys',
    kind: 'T',
    scopeColumns: ['tenant_id', 'principal_id'],
    grants: { app_api: ['SELECT'], [FINANCE_RETENTION_OWNER]: ['SELECT', 'DELETE'] },
    columnGrants: insertColumnGrants(['app_api'], IDEMPOTENCY_WRITER_COLUMNS),
  },
  {
    table: 'finance.fee_schedules',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    // The public catalog's fee reader (task 22): approved, student-facing rows only.
    // The payer's checkout definers read the invoice's program (task 31).
    grants: {
      ...FINANCE_DOCUMENT_READERS,
      [FINANCE_CATALOG_OWNER]: ['SELECT'],
      [FINANCE_PAYMENTS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      ...apiInserts(['tenant_id', 'code', 'name', 'program_id']),
      // The deposit reader (Milestone 2 task 5).
      [FINANCE_DEPOSITS_OWNER]: columns('SELECT', ['tenant_id', 'id', 'scope']),
    },
  },
  {
    table: 'finance.fee_schedule_versions',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    // The public catalog's fee reader (task 22): approved, student-facing rows only.
    // The payer's checkout definers read the invoice's program (task 31).
    grants: {
      ...FINANCE_DOCUMENT_READERS,
      [FINANCE_CATALOG_OWNER]: ['SELECT'],
      [FINANCE_PAYMENTS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      ...apiInserts(
        ['tenant_id', 'fee_schedule_id', 'version_no', 'effective_from', 'currency'],
        ['status', 'decision_reason_code'],
      ),
      // The deposit reader (Milestone 2 task 5).
      [FINANCE_DEPOSITS_OWNER]: columns('SELECT', [
        'tenant_id',
        'id',
        'fee_schedule_id',
        'status',
        'effective_from',
        'currency',
      ]),
    },
  },
  {
    table: 'finance.fee_items',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    // The public catalog's fee reader (task 22): approved, student-facing rows only.
    grants: { ...FINANCE_DOCUMENT_READERS, [FINANCE_CATALOG_OWNER]: ['SELECT'] },
    columnGrants: {
      ...apiInserts([
        'tenant_id',
        'fee_schedule_version_id',
        'code',
        'description',
        'kind',
        'amount_minor',
        'tax_code_id',
        'intake_id',
      ]),
      // The deposit reader (Milestone 2 task 5).
      [FINANCE_DEPOSITS_OWNER]: columns('SELECT', [
        'tenant_id',
        'id',
        'fee_schedule_version_id',
        'kind',
        'intake_id',
        'amount_minor',
        'created_at',
      ]),
    },
  },
  {
    table: 'finance.installment_plans',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: apiInserts(['tenant_id', 'fee_schedule_version_id', 'code', 'name']),
  },
  {
    table: 'finance.installment_plan_lines',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: apiInserts([
      'tenant_id',
      'plan_id',
      'line_no',
      'due_offset_days',
      'due_on',
      'share_bp',
    ]),
  },
  {
    table: 'finance.student_awards',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: apiInserts(
      [
        'tenant_id',
        'student_person_id',
        'fee_tenant_id',
        'fee_schedule_version_id',
        'kind',
        'applies_to_kind',
        'amount_minor',
        'currency',
        'percent_bp',
        'reason_code',
      ],
      ['status', 'decision_reason_code'],
    ),
  },
  {
    table: 'finance.book_keys',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: apiInserts(['tenant_id', 'dek_id']),
  },
  {
    table: 'finance.invoices',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    // The payer's checkout definers read the open balance (task 31).
    grants: {
      ...FINANCE_DOCUMENT_READERS,
      [FINANCE_PAYMENTS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      // The deposit reader (Milestone 2 task 5).
      [FINANCE_DEPOSITS_OWNER]: columns('SELECT', [
        'tenant_id',
        'id',
        'bill_to_kind',
        'status',
        'deposit_condition_id',
        'due_on',
      ]),
      // The franchise view of the HQ book (task 8b): HQ-book rows, these columns only.
      [FRANCHISE_VIEW_OWNER]: columns('SELECT', [
        'tenant_id',
        'id',
        'bill_to_person_id',
        'fee_tenant_id',
        'currency',
        'status',
        'issued_on',
        'issued_at',
        'due_on',
      ]),
      ...apiInserts(
        [
          'tenant_id',
          'bill_to_person_id',
          'fee_tenant_id',
          'fee_schedule_version_id',
          'currency',
          'installment_plan_id',
          'due_on',
          'bill_to_kind',
          'deposit_condition_id',
        ],
        [
          'status',
          'invoice_number',
          'due_on',
          'tax_rounding_scope',
          'tax_rounding_mode',
          'issued_on',
          'journal_entry_id',
          // The award text recorded at issue (Milestone 2 task 7).
          'program_enrollment_id',
          'award_disclosure_id',
          'award_awarding_body',
          'award_recognition_notes',
        ],
      ),
      // The student a refund notice goes to (Milestone 2 task 6).
      [FINANCE_NOTICES_OWNER]: columns('SELECT', ['tenant_id', 'id', 'bill_to_person_id']),
      // The offboarding export of an exited franchise (task 52).
      [OFFBOARDING_OWNER]: columns('SELECT', [
        'tenant_id',
        'id',
        'invoice_number',
        'status',
        'issued_on',
        'due_on',
        'bill_to_person_id',
      ]),
    },
  },
  {
    table: 'finance.invoice_bill_to',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    // Written, never read back by the API (task 18 security review).
    grants: {},
    columnGrants: apiInserts([
      'tenant_id',
      'invoice_id',
      'dek_id',
      'legal_name_enc',
      'address_enc',
      'tax_id_enc',
    ]),
  },
  {
    table: 'finance.invoice_lines',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    // The payer's checkout definers read the open balance (task 31).
    grants: {
      ...FINANCE_DOCUMENT_READERS,
      [FINANCE_PAYMENTS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      // The deposit reader (Milestone 2 task 5).
      [FINANCE_DEPOSITS_OWNER]: columns('SELECT', [
        'tenant_id',
        'invoice_id',
        'fee_kind',
        'amount_minor',
      ]),
      ...apiInserts([
        'tenant_id',
        'invoice_id',
        'line_no',
        'fee_tenant_id',
        'fee_schedule_version_id',
        'fee_item_id',
        'fee_kind',
        'description',
        'quantity',
        'unit_amount_minor',
        'discount_minor',
        'student_award_id',
        'amount_minor',
        'tax_code_id',
      ]),
      // The franchise view of the HQ book (task 8b): HQ-book rows, these columns only.
      [FRANCHISE_VIEW_OWNER]: columns('SELECT', [
        'tenant_id',
        'invoice_id',
        'amount_minor',
        'fee_kind',
        'intake_id',
      ]),
    },
  },
  {
    table: 'finance.invoice_line_taxes',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    // The payer's checkout definers read the open balance (task 31).
    grants: {
      ...FINANCE_DOCUMENT_READERS,
      [FINANCE_PAYMENTS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      // The deposit reader (Milestone 2 task 5).
      [FINANCE_DEPOSITS_OWNER]: columns('SELECT', ['tenant_id', 'invoice_id', 'tax_minor']),
      ...apiInserts([
        'tenant_id',
        'invoice_id',
        'line_no',
        'tax_rate_version_id',
        'rate_bp',
        'rounding_scope',
        'rounding_mode',
        'base_minor',
        'tax_minor',
      ]),
      // The franchise view of the HQ book (task 8b): HQ-book rows, these columns only.
      [FRANCHISE_VIEW_OWNER]: columns('SELECT', ['tenant_id', 'invoice_id', 'tax_minor']),
    },
  },
  {
    table: 'finance.invoice_installments',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    // The payer's checkout definers read the installments (task 31).
    grants: {
      ...FINANCE_DOCUMENT_READERS,
      [FINANCE_PAYMENTS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      // The deposit reader (Milestone 2 task 5).
      [FINANCE_DEPOSITS_OWNER]: columns('SELECT', ['tenant_id', 'invoice_id', 'due_on']),
      ...apiInserts(['tenant_id', 'invoice_id', 'installment_no', 'due_on', 'amount_minor']),
      // The franchise view of the HQ book (task 8b): HQ-book rows, these columns only.
      [FRANCHISE_VIEW_OWNER]: columns('SELECT', [
        'tenant_id',
        'invoice_id',
        'installment_no',
        'due_on',
        'amount_minor',
      ]),
    },
  },
  {
    table: 'finance.credit_notes',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    // The payer's checkout definers read the open balance (task 31).
    grants: {
      ...FINANCE_DOCUMENT_READERS,
      [FINANCE_PAYMENTS_OWNER]: ['SELECT'],
    },
    // refund_id: the withdrawal refund a note belongs to (Milestone 2 task 6).
    columnGrants: {
      // The deposit reader (Milestone 2 task 5).
      [FINANCE_DEPOSITS_OWNER]: columns('SELECT', ['tenant_id', 'id', 'invoice_id', 'status']),
      ...apiInserts(
        ['tenant_id', 'invoice_id', 'reason_code', 'refund_id'],
        ['status', 'credit_note_number', 'issued_on', 'journal_entry_id'],
      ),
      // The franchise view of the HQ book (task 8b): HQ-book rows, these columns only.
      [FRANCHISE_VIEW_OWNER]: columns('SELECT', [
        'tenant_id',
        'id',
        'invoice_id',
        'status',
        'issued_on',
      ]),
    },
  },
  {
    // A withdrawal's unpaid-rest note and its facts (Milestone 2 task 6
    // follow-up), append-only; the entitlement is set by its guard.
    table: 'finance.withdrawal_rest_notes',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: FINANCE_DOCUMENT_READERS,
    columnGrants: apiInserts([
      'tenant_id',
      'credit_note_id',
      'invoice_id',
      'withdrawn_on',
      'term_starts_on',
      'term_ends_on',
    ]),
  },
  {
    table: 'finance.credit_note_lines',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    // The payer's checkout definers read the open balance (task 31).
    grants: {
      ...FINANCE_DOCUMENT_READERS,
      [FINANCE_PAYMENTS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      // The deposit reader (Milestone 2 task 5).
      [FINANCE_DEPOSITS_OWNER]: columns('SELECT', [
        'tenant_id',
        'credit_note_id',
        'invoice_id',
        'amount_minor',
      ]),
      ...apiInserts([
        'tenant_id',
        'credit_note_id',
        'invoice_id',
        'line_no',
        'invoice_line_no',
        'amount_minor',
      ]),
      // The franchise view of the HQ book (task 8b): HQ-book rows, these columns only.
      [FRANCHISE_VIEW_OWNER]: columns('SELECT', [
        'tenant_id',
        'credit_note_id',
        'invoice_id',
        'amount_minor',
      ]),
    },
  },
  {
    table: 'finance.credit_note_line_taxes',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    // The payer's checkout definers read the open balance (task 31).
    grants: {
      ...FINANCE_DOCUMENT_READERS,
      [FINANCE_PAYMENTS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      // The deposit reader (Milestone 2 task 5).
      [FINANCE_DEPOSITS_OWNER]: columns('SELECT', ['tenant_id', 'credit_note_id', 'tax_minor']),
      ...apiInserts([
        'tenant_id',
        'credit_note_id',
        'line_no',
        'tax_rate_version_id',
        'base_minor',
        'tax_minor',
      ]),
      // The franchise view of the HQ book (task 8b): HQ-book rows, these columns only.
      [FRANCHISE_VIEW_OWNER]: columns('SELECT', ['tenant_id', 'credit_note_id', 'tax_minor']),
    },
  },
];

/**
 * Hosted checkout and signed webhooks (Milestone 1 task 31; CMS-FIN-02,
 * FINF-04; database design D6 "Webhooks"; data model 2.11). app_api reads in
 * its tenant scope; the verified webhook (scope = the matched account's
 * tenant) inserts events, payments and allocations and closes checkouts. The
 * registry and the account lookup belong to fn_finance_webhooks; the payer's
 * own checkout to fn_finance_payments.
 */
const PAYMENT_TABLES: readonly ManifestTable[] = [
  {
    table: 'finance.provider_accounts',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: {
      ...FINANCE_DOCUMENT_READERS,
      [FINANCE_WEBHOOKS_OWNER]: ['SELECT'],
      [FINANCE_PAYMENTS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      // The offboarding of an exited franchise (task 52).
      [OFFBOARDING_OWNER]: { tenant_id: ['SELECT'], status: ['SELECT', 'UPDATE'] },
      [FINANCE_WEBHOOKS_OWNER]: columns('INSERT', [
        'tenant_id',
        'provider',
        'account_ref',
        'currency',
        'time_zone',
        'config_secret_ref',
        'created_by',
      ]),
    },
  },
  {
    table: 'finance.provider_account_keys',
    kind: 'G',
    scopeColumns: [],
    grants: { [FINANCE_WEBHOOKS_OWNER]: ['SELECT', 'INSERT'] },
  },
  {
    table: 'finance.checkout_sessions',
    kind: 'T',
    scopeColumns: ['tenant_id', 'payer_person_id'],
    grants: { ...FINANCE_DOCUMENT_READERS, [FINANCE_PAYMENTS_OWNER]: ['SELECT'] },
    columnGrants: {
      // The offboarding refuses to disable accounts while one is open (task 52).
      [OFFBOARDING_OWNER]: columns('SELECT', ['tenant_id', 'status']),
      app_api: columns('UPDATE', ['status']),
      [FINANCE_PAYMENTS_OWNER]: {
        ...columns('INSERT', [
          'tenant_id',
          'invoice_id',
          'payer_person_id',
          'provider_account_id',
          'amount_minor',
          'currency',
          'disclosure_id',
        ]),
        status: ['UPDATE'],
        provider_session_ref: ['UPDATE'],
        checkout_url: ['UPDATE'],
        expires_at: ['UPDATE'],
      },
    },
  },
  {
    table: 'finance.provider_events',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: apiInserts([
      'tenant_id',
      'provider_account_id',
      'provider_event_id',
      'event_type',
      'payload_sha256',
      'result',
    ]),
  },
  {
    table: 'finance.payments',
    kind: 'T',
    scopeColumns: ['tenant_id', 'payer_person_id'],
    grants: {
      ...FINANCE_DOCUMENT_READERS,
      [FINANCE_PAYMENTS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      // The deposit reader (Milestone 2 task 5).
      [FINANCE_DEPOSITS_OWNER]: columns('SELECT', [
        'tenant_id',
        'id',
        'status',
        'checkout_session_id',
      ]),
      // The franchise view of the HQ book (task 8b): HQ-book rows, these columns only.
      [FRANCHISE_VIEW_OWNER]: columns('SELECT', ['tenant_id', 'id', 'payment_date']),
      ...apiInserts([
        'tenant_id',
        'provider_account_id',
        'provider_event_row_id',
        'checkout_session_id',
        'provider_payment_ref',
        'payer_person_id',
        'amount_minor',
        'currency',
        'status',
        'receipt_number',
        'journal_entry_id',
        'captured_at',
        'payment_date',
      ]),
      // The offboarding refuses to disable accounts while one is pending (task 52).
      [OFFBOARDING_OWNER]: columns('SELECT', ['tenant_id', 'status']),
    },
  },
  {
    table: 'finance.payment_allocations',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: {
      ...FINANCE_DOCUMENT_READERS,
      [FINANCE_PAYMENTS_OWNER]: ['SELECT'],
    },
    columnGrants: {
      // The deposit reader (Milestone 2 task 5).
      [FINANCE_DEPOSITS_OWNER]: columns('SELECT', [
        'tenant_id',
        'payment_id',
        'invoice_id',
        'amount_minor',
      ]),
      ...apiInserts([
        'tenant_id',
        'payment_id',
        'invoice_id',
        'currency',
        'amount_minor',
        'reverses_allocation_id',
        'journal_entry_id',
      ]),
      // The franchise view of the HQ book (task 8b): HQ-book rows, these columns only.
      [FRANCHISE_VIEW_OWNER]: columns('SELECT', [
        'tenant_id',
        'payment_id',
        'invoice_id',
        'amount_minor',
      ]),
    },
  },
];

/**
 * The erasure record and the invitations an erasure could not match
 * (Milestone 1 task 46, commit review of PR #91): only the fn_core_identity
 * definers read and write them; no app role has a grant.
 */
const PRIVACY_CORE_TABLES: readonly ManifestTable[] = [
  {
    table: 'core.privacy_erasures',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [IDENTITY_OWNER]: ['SELECT', 'INSERT'] },
  },
  {
    table: 'core.privacy_erasure_candidates',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [IDENTITY_OWNER]: ['SELECT', 'INSERT'] },
    columnGrants: {
      [IDENTITY_OWNER]: columns('UPDATE', ['status', 'resolved_by', 'resolved_at']),
    },
  },
];

/** The NOLOGIN owner of the privacy timeline trigger and privacy.request_allows() (task 46). */
const PRIVACY_REQUESTS_OWNER = 'fn_privacy_requests';
/** The NOLOGIN owner of the privacy purges (task 46). */
const PRIVACY_RETENTION_OWNER = 'fn_privacy_retention';

/**
 * Data-subject requests, legal holds and export packages (Milestone 1 task
 * 46; SEC-08; data model 2.3). app_api writes the declared columns under
 * per-command policies (privacy officers in their HQ scope) and self
 * policies (the subject's own requests, released exports and links); the
 * guards hold every step. The module keeps its own idempotency keys and
 * timeline (D9).
 */
/**
 * The safeguarding route (Milestone 1 task 45, go-live gate (b); OPS-09,
 * REG-04; D15; migrations 20261224300100 and 20261224300500). No login role
 * reads or writes the case tables: only the separate sensitive role
 * fn_services_safeguarding, through its audited definers. The module keeps
 * its own idempotency keys (D9).
 */
const SERVICES_TABLES: readonly ManifestTable[] = [
  {
    table: 'services.idempotency_keys',
    kind: 'T',
    scopeColumns: ['tenant_id', 'principal_id'],
    grants: { app_api: ['SELECT'], [SERVICES_RETENTION_OWNER]: ['SELECT', 'DELETE'] },
    columnGrants: {
      ...insertColumnGrants(['app_api'], IDEMPOTENCY_WRITER_COLUMNS),
      // An applicant's retry keeps its first tenant (task 45): own keys only.
      [SAFEGUARDING_OWNER]: columns('SELECT', [
        'tenant_id',
        'principal_id',
        'key',
        'route',
        'expires_at',
      ]),
      // The same for an applicant's new ticket (task 55).
      [HELPDESK_OWNER]: columns('SELECT', [
        'tenant_id',
        'principal_id',
        'key',
        'route',
        'expires_at',
      ]),
    },
  },
  {
    table: 'services.tickets',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    // Each owner's policies see only its own kinds (task 55).
    grants: { [SAFEGUARDING_OWNER]: ['SELECT'], [HELPDESK_OWNER]: ['SELECT'] },
    columnGrants: {
      [SAFEGUARDING_OWNER]: columnPrivileges([
        ['INSERT', ['tenant_id', 'kind', 'priority', 'dek_id', 'over_limit']],
        ['UPDATE', ['status', 'outcome', 'closed_by', 'row_version']],
      ]),
      [HELPDESK_OWNER]: columnPrivileges([
        [
          'INSERT',
          [
            'tenant_id',
            'kind',
            'priority',
            'dek_id',
            'person_id',
            'handling_tenant_id',
            'sensitive',
            'topic',
            'about_tenant_id',
            'related_tenant_id',
            'related_ticket_id',
          ],
        ],
        [
          'UPDATE',
          [
            'status',
            'outcome',
            'closed_by',
            'row_version',
            'handling_tenant_id',
            'sensitive',
            'assigned_to',
            'first_responded_at',
          ],
        ],
      ]),
    },
  },
  {
    table: 'services.helpdesk_events',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [HELPDESK_OWNER]: ['SELECT'] },
    columnGrants: {
      [HELPDESK_OWNER]: columns('INSERT', [
        'tenant_id',
        'ticket_id',
        'event',
        'actor_type',
        'actor_id',
        'person_id',
        'reason_code',
      ]),
    },
  },
  // Helpdesk ticket keys destroyed under their retention rule (task 67c).
  {
    table: 'services.ticket_key_destructions',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [HELPDESK_OWNER]: ['SELECT', 'INSERT'] },
  },
  {
    table: 'services.helpdesk_activity',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [HELPDESK_OWNER]: ['SELECT'] },
    columnGrants: {
      [HELPDESK_OWNER]: columns('INSERT', [
        'tenant_id',
        'person_id',
        'activity',
        'ticket_tenant_id',
        'ticket_id',
      ]),
    },
  },
  {
    table: 'sensitive.ticket_messages',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [HELPDESK_OWNER]: ['SELECT'] },
    columnGrants: {
      [HELPDESK_OWNER]: columns('INSERT', [
        'tenant_id',
        'ticket_id',
        'author_person_id',
        'author_role',
        'body_enc',
      ]),
    },
  },
  {
    table: 'services.ticket_events',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [SAFEGUARDING_OWNER]: ['SELECT'] },
    columnGrants: {
      [SAFEGUARDING_OWNER]: columns('INSERT', [
        'tenant_id',
        'ticket_id',
        'event',
        'person_id',
        'actor_type',
        'actor_id',
        'reason_code',
      ]),
    },
  },
  {
    table: 'services.report_attempts',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [SAFEGUARDING_OWNER]: ['SELECT'] },
    columnGrants: { [SAFEGUARDING_OWNER]: columns('INSERT', ['tenant_id', 'reporter_index']) },
  },
  {
    table: 'services.eligible_officer_reads',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [SAFEGUARDING_OWNER]: ['SELECT'] },
    columnGrants: {
      [SAFEGUARDING_OWNER]: columns('INSERT', ['tenant_id', 'lead_person_id', 'ticket_id']),
    },
  },
  {
    table: 'services.invalid_subject_attempts',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [SAFEGUARDING_OWNER]: ['SELECT'] },
    columnGrants: { [SAFEGUARDING_OWNER]: columns('INSERT', ['tenant_id', 'reporter_index']) },
  },
  {
    table: 'sensitive.report_receipts',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [SAFEGUARDING_OWNER]: ['SELECT'] },
    columnGrants: {
      [SAFEGUARDING_OWNER]: columns('INSERT', [
        'tenant_id',
        'receipt_index',
        'ticket_id',
        'reporter_index',
      ]),
    },
  },
  {
    table: 'sensitive.case_unverified_subjects',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [SAFEGUARDING_OWNER]: ['SELECT'] },
    columnGrants: {
      [SAFEGUARDING_OWNER]: columns('INSERT', ['tenant_id', 'ticket_id', 'subject_person_id']),
    },
  },
  {
    table: 'services.safeguarding_designations',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [SAFEGUARDING_OWNER]: ['SELECT'] },
    columnGrants: {
      [SAFEGUARDING_OWNER]: columns('INSERT', [
        'tenant_id',
        'officer_person_id',
        'alternate_person_id',
        'designated_by',
      ]),
    },
  },
  {
    table: 'services.case_alerts',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [SAFEGUARDING_OWNER]: ['SELECT'] },
    columnGrants: {
      [SAFEGUARDING_OWNER]: columns('INSERT', [
        'tenant_id',
        'ticket_tenant_id',
        'ticket_id',
        'recipient_person_id',
      ]),
    },
  },
  {
    table: 'sensitive.case_notes',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [SAFEGUARDING_OWNER]: ['SELECT'] },
    columnGrants: {
      [SAFEGUARDING_OWNER]: columns('INSERT', [
        'tenant_id',
        'ticket_id',
        'kind',
        'subject_person_id',
        'author_person_id',
        'reporter_index',
        'reporter_index_key_version',
        'reporter_enc',
        'body_enc',
      ]),
    },
  },
  {
    table: 'sensitive.case_access',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    // The helpdesk's policies see only the rows of helpdesk tickets (task 55).
    grants: { [SAFEGUARDING_OWNER]: ['SELECT'], [HELPDESK_OWNER]: ['SELECT'] },
    columnGrants: {
      [SAFEGUARDING_OWNER]: columnPrivileges([
        [
          'INSERT',
          ['tenant_id', 'ticket_id', 'person_id', 'grant_kind', 'granted_by', 'reason_code'],
        ],
        ['UPDATE', ['ended_at', 'ended_by', 'end_reason']],
      ]),
      [HELPDESK_OWNER]: columnPrivileges([
        [
          'INSERT',
          ['tenant_id', 'ticket_id', 'person_id', 'grant_kind', 'granted_by', 'reason_code'],
        ],
        ['UPDATE', ['ended_at', 'ended_by', 'end_reason']],
      ]),
    },
  },
];

const PRIVACY_TABLES: readonly ManifestTable[] = [
  {
    table: 'privacy.dsr_requests',
    kind: 'T',
    scopeColumns: ['tenant_id', 'subject_person_id'],
    grants: { app_api: ['SELECT'], [PRIVACY_REQUESTS_OWNER]: ['SELECT'] },
    columnGrants: {
      app_api: columnPrivileges([
        ['INSERT', ['tenant_id', 'subject_person_id', 'kind', 'rectify_fields', 'received_via']],
        [
          'UPDATE',
          [
            'status',
            'intake_approved_by',
            'due_at',
            'extended_at',
            'extension_reason_code',
            'verification_method',
            'refusal_basis',
          ],
        ],
      ]),
    },
  },
  {
    table: 'privacy.dsr_tasks',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'] },
    columnGrants: {
      app_api: columnPrivileges([
        [
          'INSERT',
          [
            'tenant_id',
            'request_id',
            'target',
            'action',
            'retention_rule_id',
            'exemption_code',
            'manual',
          ],
        ],
        ['UPDATE', ['status']],
      ]),
    },
  },
  {
    table: 'privacy.dsr_exports',
    kind: 'T',
    scopeColumns: ['tenant_id', 'subject_person_id'],
    grants: { app_api: ['SELECT'], [PRIVACY_RETENTION_OWNER]: ['SELECT'] },
    columnGrants: {
      app_api: columnPrivileges([
        [
          'INSERT',
          [
            'tenant_id',
            'request_id',
            'subject_person_id',
            'dek_id',
            'package_enc',
            'package_sha256',
            'size_bytes',
            'sections',
            'redactions',
          ],
        ],
        [
          'UPDATE',
          [
            'dek_id',
            'package_enc',
            'package_sha256',
            'size_bytes',
            'sections',
            'redactions',
            'released_at',
          ],
        ],
      ]),
      [PRIVACY_RETENTION_OWNER]: columns('UPDATE', ['package_enc', 'purged_at']),
    },
  },
  {
    table: 'privacy.dsr_export_links',
    kind: 'T',
    scopeColumns: ['tenant_id', 'person_id'],
    grants: { app_api: ['SELECT'] },
    columnGrants: {
      app_api: columnPrivileges([
        ['INSERT', ['tenant_id', 'export_id', 'token_sha256']],
        ['UPDATE', ['used_at']],
      ]),
    },
  },
  {
    table: 'privacy.legal_holds',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: {
      app_api: ['SELECT'],
      [PRIVACY_REQUESTS_OWNER]: ['SELECT'],
      [PRIVACY_RETENTION_OWNER]: ['SELECT'],
    },
    columnGrants: {
      // The deferred deletion of offboarded leads checks the tenant holds (task 52).
      [OFFBOARDING_OWNER]: columns('SELECT', [
        'tenant_id',
        'scope_type',
        'scope_id',
        'released_at',
      ]),
      app_api: columnPrivileges([
        ['INSERT', ['tenant_id', 'scope_type', 'scope_id', 'reason_code', 'case_reference']],
        ['UPDATE', ['release_requested_by', 'release_reason_code', 'released_by']],
      ]),
    },
  },
  {
    table: 'privacy.status_history',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'] },
    // Only the definer status trigger writes the timeline.
    columnGrants: {
      [PRIVACY_REQUESTS_OWNER]: columns('INSERT', [
        'tenant_id',
        'entity_type',
        'entity_id',
        'from_status',
        'to_status',
        'reason_code',
        'actor_type',
        'actor_id',
      ]),
    },
  },
  {
    table: 'privacy.idempotency_keys',
    kind: 'T',
    scopeColumns: ['tenant_id', 'principal_id'],
    grants: { app_api: ['SELECT'], [PRIVACY_RETENTION_OWNER]: ['SELECT', 'DELETE'] },
    columnGrants: insertColumnGrants(['app_api'], IDEMPOTENCY_WRITER_COLUMNS),
  },
];

/**
 * Provider statement reconciliation (Milestone 1 task 32; FINF-05; database
 * design D6 "Reconciliation"; data model 2.11). app_api reads in its tenant
 * scope and writes the declared columns; the guard triggers set actors,
 * times and the run's clearing balance, keep the statuses and the two-person
 * rule, and check each posting.
 */
const RECONCILIATION_TABLES: readonly ManifestTable[] = [
  {
    table: 'finance.provider_statements',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: apiInserts(
      [
        'tenant_id',
        'provider_account_id',
        'currency',
        'statement_ref',
        'period_start',
        'period_end',
        'format',
        'file_id',
        'file_sha256',
        'line_count',
      ],
      ['status'],
    ),
  },
  {
    table: 'finance.reconciliation_openings',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: apiInserts(['tenant_id', 'provider_account_id', 'cutoff_date'], ['status']),
  },
  {
    table: 'finance.statement_voids',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: apiInserts(['tenant_id', 'statement_id', 'reason_code'], ['status']),
  },
  {
    table: 'finance.statement_lines',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: apiInserts([
      'tenant_id',
      'statement_id',
      'line_no',
      'kind',
      'provider_ref',
      'amount_minor',
      'currency',
      'booked_on',
    ]),
  },
  {
    table: 'finance.reconciliation_runs',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: apiInserts(
      ['tenant_id', 'statement_id', 'provider_account_id', 'currency'],
      ['status'],
    ),
  },
  {
    table: 'finance.reconciliation_matches',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: apiInserts([
      'tenant_id',
      'run_id',
      'statement_id',
      'line_no',
      'matched_type',
      'payment_id',
    ]),
  },
  {
    table: 'finance.reconciliation_items',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: apiInserts([
      'tenant_id',
      'run_id',
      'statement_id',
      'kind',
      'line_no',
      'payment_id',
      'difference_minor',
    ]),
  },
  {
    table: 'finance.reconciliation_adjustments',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: apiInserts(
      [
        'tenant_id',
        'run_id',
        'item_id',
        'amount_minor',
        'currency',
        'reason_code',
        'reverses_adjustment_id',
      ],
      ['status', 'journal_entry_id'],
    ),
  },
];

/**
 * Refunds and the franchise refund rules (Milestone 1 task 54; CMS-FIN-03,
 * REG-06; database design D6, D16; data model 2.11). app_api reads in its
 * tenant scope and writes the declared columns; the guard triggers set the
 * actors, times, rules and amounts, keep the statuses and the two-person
 * rule, check each posting and check the caller's refund permission again
 * (core.caller_holds_refund_permission()). The rules sit on the HQ tenant,
 * keyed by the franchise they protect: a franchise's own staff read its rules.
 */
const REFUND_TABLES: readonly ManifestTable[] = [
  {
    table: 'finance.refund_rule_versions',
    kind: 'T',
    scopeColumns: ['tenant_id', 'rules_tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: apiInserts(
      ['tenant_id', 'rules_tenant_id', 'effective_from', 'pre_term_refund_bp', 'pro_rata_until_bp'],
      ['status'],
    ),
  },
  {
    table: 'finance.refunds',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: {
      // The payer's own refunds in their payment history (student fee reads).
      [FINANCE_PAYMENTS_OWNER]: columns('SELECT', [
        'tenant_id',
        'id',
        'invoice_id',
        'payer_person_id',
        'amount_minor',
        'currency',
        'status',
        'refund_date',
      ]),
      ...apiInserts(
        [
          'tenant_id',
          'payment_id',
          'provider_account_id',
          'amount_minor',
          'reason_code',
          'withdrawn_on',
          'term_starts_on',
          'term_ends_on',
        ],
        ['status', 'provider_refund_ref', 'refund_date', 'journal_entry_id'],
      ),
      // The exit blockers read whether a refund of the book is in flight
      // (Milestone 1 task 51).
      [FRANCHISE_EXIT_OWNER]: columns('SELECT', ['tenant_id', 'status']),
      // The offboarding refuses to disable accounts while one is in flight (task 52).
      [OFFBOARDING_OWNER]: columns('SELECT', ['tenant_id', 'status']),
    },
  },
  // One notice per succeeded refund (Milestone 2 task 6): only its NOLOGIN
  // owner reads and writes it, through the trigger and the worker definers.
  {
    table: 'finance.refund_notices',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { [FINANCE_NOTICES_OWNER]: ['SELECT', 'INSERT'] },
    columnGrants: { [FINANCE_NOTICES_OWNER]: { published_at: ['UPDATE'] } },
  },
  {
    table: 'finance.reconciliation_refund_matches',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: apiInserts(['tenant_id', 'run_id', 'statement_id', 'line_no', 'refund_id']),
  },
];

/**
 * Royalty rules (Milestone 2 task 20; FINF-01, FINF-02; database design D16;
 * data model 2.11). app_api reads in its tenant scope and writes the
 * declared columns; the guard sets the version number, actors and times,
 * keeps the two-person rule, refuses any change once decided and checks the
 * caller's fee code on HQ again (core.caller_holds_royalty_rule_permission()).
 * The rules sit on the HQ tenant, keyed by the franchise they govern: a
 * franchise's own staff read its rules.
 */
const ROYALTY_TABLES: readonly ManifestTable[] = [
  {
    table: 'finance.royalty_rules',
    kind: 'T',
    scopeColumns: ['tenant_id', 'franchise_tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: apiInserts(
      [
        'tenant_id',
        'franchise_tenant_id',
        'agreement_version_id',
        'agreement_expires_on',
        'effective_from',
        'basis',
        'rate_bp',
        'amount_minor',
        'currency',
        'rounding_mode',
        'collection_party',
      ],
      ['status'],
    ),
  },
];

/**
 * Pilot financial report exports (Milestone 1 task 66; CMS-FIN-06, TEN-05).
 * app_api reads in its tenant scope and writes the declared columns; the
 * guards set the requester, the times and the link's person, store the
 * package once and use a link once.
 */
const REPORT_EXPORT_TABLES: readonly ManifestTable[] = [
  {
    table: 'finance.report_exports',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: apiInserts(
      [
        'tenant_id',
        'data_export_id',
        'report_code',
        'period_from',
        'period_to',
        'row_count',
        'subject_count',
      ],
      ['status', 'package', 'package_sha256', 'package_row_count', 'package_subject_count'],
    ),
  },
  {
    table: 'finance.report_export_links',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { ...FINANCE_DOCUMENT_READERS },
    columnGrants: apiInserts(['tenant_id', 'report_export_id', 'token_sha256'], ['used_at']),
  },
];

/**
 * The classroom projections of the campus record (Milestone 2 task 16; SRS
 * §19, D9): app roles read; only fn_classroom_roster writes, through the
 * definers the worker calls. The roster is behind the section wall (kind C,
 * task 13).
 */
const CLASSROOM_TABLES: readonly ManifestTable[] = [
  {
    table: 'classroom.course_offerings',
    kind: 'G',
    scopeColumns: [],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [CLASSROOM_ROSTER_OWNER]: ['SELECT', 'INSERT', 'UPDATE'],
    },
  },
  {
    table: 'classroom.section_rosters',
    kind: 'C',
    scopeColumns: ['section_id', 'student_id', 'delivering_tenant_id'],
    grants: {
      app_api_hq: ['SELECT'],
      [CLASSROOM_ROSTER_OWNER]: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    },
    // Classmates never learn a student's franchise: app_api reads every
    // column but the delivering tenant (cross-tenant review, task M2-16).
    columnGrants: {
      app_api: columns('SELECT', [
        'course_enrollment_id',
        'section_id',
        'student_id',
        'course_offering_id',
        'synced_at',
      ]),
    },
  },
  {
    table: 'classroom.projection_versions',
    kind: 'G',
    scopeColumns: [],
    grants: { [CLASSROOM_ROSTER_OWNER]: ['SELECT', 'INSERT', 'UPDATE'] },
  },
];

export const RLS_MANIFEST: readonly ManifestTable[] = [
  // Global reference data (D2 kind R): app roles read, app_refdata_sync writes.
  {
    table: 'ref.currencies',
    kind: 'R',
    scopeColumns: [],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      app_worker: ['SELECT'],
      app_refdata_sync: ['SELECT', 'INSERT', 'UPDATE'],
      // An account's currency must exist (Milestone 1 task 17).
      [LEDGER_OWNER]: ['SELECT'],
    },
  },
  {
    table: 'ref.countries',
    kind: 'R',
    scopeColumns: [],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      app_worker: ['SELECT'],
      app_refdata_sync: ['SELECT', 'INSERT', 'UPDATE'],
      [TENANCY_OWNER]: ['SELECT'],
    },
  },
  // The tenant registry (Gr) and the tree (G, scope-defining). App roles
  // read; only the function owner writes (D3 protected write paths).
  {
    table: 'core.tenants',
    kind: 'Gr',
    scopeColumns: ['id'],
    scopeDefining: { functionOwner: TENANCY_OWNER },
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [TENANCY_OWNER]: ['SELECT', 'INSERT'],
    },
    // The role-grant functions check the tenant type (task 12); the
    // lifecycle functions change only the status (Milestone 1 task 15).
    columnGrants: {
      [GRANTS_OWNER]: { id: ['SELECT'], type: ['SELECT'] },
      [TENANCY_OWNER]: columns('UPDATE', ['status', 'row_version', 'updated_at']),
    },
  },
  {
    table: 'core.tenant_parents',
    kind: 'G',
    scopeColumns: [],
    scopeDefining: { functionOwner: TENANCY_OWNER },
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [TENANCY_OWNER]: ['SELECT', 'INSERT'],
    },
    // A parent row is only ever closed (review N-1).
    columnGrants: { [TENANCY_OWNER]: { valid_to: ['UPDATE'] } },
  },
  {
    table: 'core.tenant_closure',
    kind: 'G',
    scopeColumns: [],
    scopeDefining: { functionOwner: TENANCY_OWNER },
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [TENANCY_OWNER]: ['SELECT', 'INSERT', 'DELETE'],
      // Grantability, permissions and separation of duties follow the tree (D16).
      [GRANTS_OWNER]: ['SELECT'],
      [MEMBERSHIPS_OWNER]: ['SELECT'],
      [IDENTITY_OWNER]: ['SELECT'],
    },
  },
  ...IDENTITY_TABLES,
  ...REFDATA_TABLES,
  // Parents inserted per transaction, one registry per module (kind G,
  // task 1 fix rounds 2 and 4, P-xmin, D9): only the definer trigger
  // functions owned by fn_core_refdata use them.
  ...['curriculum', 'compliance', 'privacy', 'franchise'].map((schema): ManifestTable => ({
    table: `${schema}.refdata_new_parents`,
    kind: 'G',
    scopeColumns: [],
    grants: { [REFDATA_OWNER]: ['SELECT', 'INSERT', 'DELETE'] },
  })),
  // Reference-data run records (kind G, task 1): written only through
  // core.record_refdata_run(), owned by fn_core_refdata; app_refdata_sync
  // has no grant on a G table (D2).
  {
    table: 'core.refdata_sync_runs',
    kind: 'G',
    scopeColumns: [],
    grants: { [REFDATA_OWNER]: ['SELECT', 'INSERT'] },
  },
  // Audit log (database design D12; data model 2.17). One stream per tenant.
  {
    table: 'audit.events',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_audit_sealer: ['SELECT'], app_audit_reader: ['SELECT'] },
    columnGrants: auditWriterColumnGrants,
  },
  {
    table: 'audit.chain_entries',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_audit_sealer: ['SELECT', 'INSERT'], app_audit_reader: ['SELECT'] },
  },
  {
    table: 'audit.seals',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_audit_sealer: ['SELECT', 'INSERT'], app_audit_reader: ['SELECT'] },
  },
  {
    table: 'audit.sealer_state',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_audit_sealer: ['SELECT', 'INSERT', 'UPDATE'] },
  },
  {
    table: 'audit.verifications',
    kind: 'G',
    scopeColumns: [],
    grants: { app_audit_sealer: ['SELECT', 'INSERT'], app_audit_reader: ['SELECT'] },
  },
  {
    table: 'audit.detail_schemas',
    kind: 'G',
    scopeColumns: [],
    // New detail schemas arrive only through reviewed migrations (D12).
    ownerPolicies: ['SELECT', 'INSERT'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      app_worker: ['SELECT'],
      app_audit_sealer: ['SELECT'],
      app_audit_reader: ['SELECT'],
      fn_core_tenancy: ['SELECT'],
    },
  },
  // Per-module tables of core (database design D9, D13; data model 2.18).
  {
    table: 'core.outbox',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    // Only the relay reads the outbox (D13, D17).
    grants: { app_outbox_relay: ['SELECT'] },
    // The relay reads across tenants in (writer_xid, id) order (D13); the
    // D3 exception of decision log 2026-12-19.
    tenantKeyExceptions: [{ index: 'outbox_relay_idx', columns: ['writer_xid', 'id'] }],
    columnGrants: insertColumnGrants(CORE_OUTBOX_WRITERS, OUTBOX_WRITER_COLUMNS),
  },
  {
    table: 'core.outbox_relay_state',
    kind: 'G',
    scopeColumns: [],
    grants: { app_outbox_relay: ['SELECT', 'INSERT', 'UPDATE'] },
  },
  {
    table: 'core.idempotency_keys',
    kind: 'T',
    scopeColumns: ['tenant_id', 'principal_id'],
    grants: {
      app_api: ['SELECT'],
      app_api_hq: ['SELECT'],
      [IDEMPOTENCY_OWNER]: ['SELECT', 'DELETE'],
    },
    columnGrants: insertColumnGrants(['app_api', 'app_api_hq'], IDEMPOTENCY_WRITER_COLUMNS),
  },
  {
    table: 'core.status_history',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    // App roles read only; reviewed definer functions write (review S6).
    grants: { app_api: ['SELECT'], app_api_hq: ['SELECT'], app_worker: ['SELECT'] },
    // core.set_tenant_status() writes the tenant timeline, codes only, never
    // the free-text reason (Milestone 1 task 15, review S1).
    columnGrants: {
      [TENANCY_OWNER]: columns('INSERT', [
        'tenant_id',
        'entity_type',
        'entity_id',
        'from_status',
        'to_status',
        'effective_at',
        'reason_code',
        'actor_type',
        'actor_id',
        'correlation_id',
      ]),
    },
  },
  // Franchise lifecycle changes and their approval evidence (Milestone 1
  // task 15): read only by callers with HQ in scope (review S1), written
  // only by the lifecycle functions.
  {
    table: 'core.tenant_status_changes',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: {
      app_api_hq: ['SELECT'],
      [TENANCY_OWNER]: ['SELECT', 'INSERT'],
    },
    columnGrants: {
      // Every column but the free-text reason (review round 2).
      app_api: columns('SELECT', [
        'tenant_id',
        'id',
        'from_status',
        'to_status',
        'approval',
        'permission_code',
        'reason_code',
        'requested_by',
        'requested_at',
        'expires_at',
        'state',
        'decided_by',
        'decided_at',
        'decision_reason_code',
        'applied_at',
        'applied_xid',
        'review_state',
        'reviewed_by',
        'reviewed_at',
        'review_reason_code',
        'row_version',
        'updated_at',
      ]),
      [TENANCY_OWNER]: columns('UPDATE', [
        'state',
        'decided_by',
        'decided_at',
        'decision_reason_code',
        'applied_at',
        'applied_xid',
        'review_state',
        'reviewed_by',
        'reviewed_at',
        'review_reason_code',
        'row_version',
        'updated_at',
      ]),
    },
  },
  // Uploaded documents (Milestone 1 task 6; data model 2.2 `files`; D11):
  // the API inserts the declared columns and marks the upload done; only
  // the worker writes the scan result and the pinned object version. The
  // object key is a generated column, so no role ever writes it.
  {
    table: 'core.files',
    kind: 'T',
    scopeColumns: ['tenant_id'],
    grants: { app_api: ['SELECT'], app_worker: ['SELECT'] },
    columnGrants: {
      app_api: {
        ...columns('INSERT', [
          'tenant_id',
          'purpose',
          'module',
          'owner_person_id',
          'sha256',
          'size_bytes',
          'content_type',
          'classification',
          'retention_category',
          'uploaded_by',
          'upload_expires_at',
        ]),
        ...columns('UPDATE', ['status', 'uploaded_at', 'row_version', 'updated_at']),
      },
      app_worker: columns('UPDATE', [
        'status',
        'scan_status',
        'rejection_reason',
        's3_version_id',
        'scanned_at',
        'row_version',
        'updated_at',
      ]),
      // The staff document reader of applications (Milestone 1 task 26)
      // finds the applicant's checked upload and its pinned version.
      [ADMISSIONS_ELIGIBILITY_OWNER]: columns('SELECT', [
        'tenant_id',
        'id',
        'purpose',
        'uploaded_by',
        'status',
        'scan_status',
        's3_key',
        's3_version_id',
        'content_type',
      ]),
      // The equivalence approver's evidence reader (Milestone 1 task 56).
      [ADMISSIONS_EQUIVALENCE_OWNER]: columns('SELECT', [
        'tenant_id',
        'id',
        'purpose',
        'uploaded_by',
        'status',
        'scan_status',
        's3_key',
        's3_version_id',
        'content_type',
      ]),
      // The enrolment letter definers: the generated letter files only
      // (Milestone 1 task 58).
      [SIS_LETTERS_OWNER]: columns('SELECT', [
        'tenant_id',
        'id',
        'purpose',
        'owner_person_id',
        'uploaded_by',
        'status',
        'scan_status',
        's3_key',
        's3_version_id',
        'content_type',
      ]),
    },
  },
  ...NOTIFICATIONS_TABLES,
  ...LEDGER_TABLES,
  ...ADMISSIONS_TABLES,
  ...FRANCHISE_TABLES,
  ...FEES_INVOICES_TABLES,
  ...PAYMENT_TABLES,
  ...RECONCILIATION_TABLES,
  ...REFUND_TABLES,
  ...ROYALTY_TABLES,
  ...REPORT_EXPORT_TABLES,
  ...SIS_TABLES,
  ...SIS_STUDENT_TABLES,
  ...CATALOG_TABLES,
  ...PRIVACY_TABLES,
  ...PRIVACY_CORE_TABLES,
  ...SERVICES_TABLES,
  ...CLASSROOM_TABLES,
  // AI agent runs (Milestone 2 task 17; data model 2.10, 2.19.9): the
  // gateway only inserts, column by column (no created_at); no reader yet.
  {
    table: 'ai.agent_runs',
    kind: 'M',
    scopeColumns: ['tenant_id', 'student_id', 'person_id'],
    grants: {},
    columnGrants: {
      app_ai_gateway: columns('INSERT', [
        'tenant_id',
        'id',
        'student_id',
        'person_id',
        'conversation_id',
        'agent_config_version_id',
        'purpose',
        'caller_client_id',
        'outcome',
        'error_code',
        'provider',
        'model_id',
        'inference_profile',
        'inference_geo',
        'input_s3_key',
        'input_sha256',
        'input_bytes',
        'output_s3_key',
        'output_sha256',
        'output_bytes',
        'input_tokens',
        'output_tokens',
        'attempts',
        'latency_ms',
        'correlation_id',
      ]),
    },
  },
  // The AI agent registry (Milestone 2 task 18a; data model 2.10): kind G,
  // written by no app role yet (the HQ routes of task 18b); the gateway
  // reads it only through ai.callable_agent_version() (owner fn_ai_registry).
  {
    table: 'ai.agent_configs',
    kind: 'G',
    scopeColumns: [],
    grants: {},
    columnGrants: { [AI_REGISTRY_OWNER]: columns('SELECT', ['id', 'kind']) },
  },
  {
    table: 'ai.agent_config_versions',
    kind: 'G',
    scopeColumns: [],
    grants: {},
    columnGrants: {
      [AI_REGISTRY_OWNER]: columns('SELECT', [
        'id',
        'agent_config_id',
        'provider',
        'model_id',
        'status',
        'content_revision',
      ]),
    },
  },
  { table: 'ai.agent_config_tools', kind: 'G', scopeColumns: [], grants: {} },
  { table: 'ai.agent_config_sources', kind: 'G', scopeColumns: [], grants: {} },
  { table: 'ai.evaluations', kind: 'G', scopeColumns: [], grants: {} },
  { table: 'ai.agent_version_approvals', kind: 'G', scopeColumns: [], grants: {} },
];

/**
 * Every grant on a sequence in a managed schema, per sequence and role.
 * Surrogate keys are UUIDv7, so sequences are rare (student numbers, D1).
 */
export const SEQUENCE_GRANTS: Readonly<
  Record<string, Readonly<Record<string, readonly string[]>>>
> = {
  // Application numbers, made only by admissions.submit_application() (task 24).
  'admissions.application_number_seq': { [ADMISSIONS_SUBMIT_OWNER]: ['USAGE'] },
};

/** Every D17 login role, for functions that policies call. */
const ALL_LOGIN_ROLES = [
  'app_api',
  'app_api_hq',
  'app_worker',
  'app_ai_gateway',
  'app_ai_tutor',
  'app_ai_grader',
  'app_scoring',
  'app_ai_ingest',
  'app_outbox_relay',
  'app_audit_sealer',
  'app_audit_reader',
  'app_reporting',
  'app_consistency',
  'app_refdata_sync',
] as const;

/**
 * Every function in a managed schema and the exact roles with EXECUTE
 * (review SF-2, SEC-N4), keyed `schema.name(argument types)`. The database
 * checks compare this with pg_proc.proacl after every migration phase: an
 * unlisted function, an extra grantee or a stale entry fails. PUBLIC never
 * appears (checked separately); the owner is implied.
 */
export const FUNCTION_GRANTS: Readonly<Record<string, readonly string[]>> = {
  'app.uuidv7()': [
    ADMISSIONS_EXIT_OWNER,
    ADMISSIONS_INQUIRIES_OWNER,
    ...ALL_LOGIN_ROLES,
    FINANCE_NOTICES_OWNER,
    TENANCY_OWNER,
    ...IDENTITY_FUNCTION_OWNERS,
    REFDATA_OWNER,
    LEDGER_OWNER,
    'fn_franchise_history',
    DEDUPE_OWNER,
    ADMISSIONS_HISTORY_OWNER,
    FINANCE_WEBHOOKS_OWNER,
    FINANCE_PAYMENTS_OWNER,
    FRANCHISE_ONBOARDING_OWNER,
    PRIVACY_REQUESTS_OWNER,
    ADMISSIONS_ELIGIBILITY_OWNER,
    SAFEGUARDING_OWNER,
    HELPDESK_OWNER,
    ADMISSIONS_OFFERS_OWNER,
    ADMISSIONS_EQUIVALENCE_OWNER,
    ADMISSIONS_LEAD_CAP_OWNER,
    SIS_ENROLLMENT_OWNER,
    SIS_LINKS_OWNER,
    SIS_COURSES_OWNER,
    FRANCHISE_RENEWAL_OWNER,
    SIS_LETTERS_OWNER,
    SIS_TRANSFERS_OWNER,
    SIS_RECORD_OWNER,
    SIS_ACCOMMODATIONS_OWNER,
    LINK_RELEASE_OWNER,
  ],
  'app.tenant_ids()': [
    ADMISSIONS_INQUIRIES_OWNER,
    ...ALL_LOGIN_ROLES,
    FINANCE_NOTICES_OWNER,
    TENANCY_OWNER,
    ...IDENTITY_FUNCTION_OWNERS,
    LEDGER_OWNER,
    DEDUPE_OWNER,
    FINANCE_WEBHOOKS_OWNER,
    FRANCHISE_ONBOARDING_OWNER,
    ADMISSIONS_SUBMIT_OWNER,
    PRIVACY_REQUESTS_OWNER,
    ADMISSIONS_ELIGIBILITY_OWNER,
    SAFEGUARDING_OWNER,
    HELPDESK_OWNER,
    ADMISSIONS_OFFERS_OWNER,
    ADMISSIONS_EQUIVALENCE_OWNER,
    ADMISSIONS_LEAD_CAP_OWNER,
    SIS_ENROLLMENT_OWNER,
    SIS_LINKS_OWNER,
    SIS_COURSES_OWNER,
    FRANCHISE_RENEWAL_OWNER,
    FRANCHISE_EXIT_OWNER,
    SIS_LETTERS_OWNER,
    SIS_TRANSFERS_OWNER,
    OFFBOARDING_OWNER,
    LINK_RELEASE_OWNER,
  ],
  'app.person_id()': [
    ADMISSIONS_EXIT_OWNER,
    FRANCHISE_VIEW_OWNER,
    ADMISSIONS_INQUIRIES_OWNER,
    ...ALL_LOGIN_ROLES,
    TENANCY_OWNER,
    ...IDENTITY_FUNCTION_OWNERS,
    LEDGER_OWNER,
    'fn_franchise_history',
    DEDUPE_OWNER,
    ADMISSIONS_HISTORY_OWNER,
    ADMISSIONS_SUBMIT_OWNER,
    FINANCE_WEBHOOKS_OWNER,
    FINANCE_PAYMENTS_OWNER,
    PRIVACY_REQUESTS_OWNER,
    ADMISSIONS_ELIGIBILITY_OWNER,
    SAFEGUARDING_OWNER,
    HELPDESK_OWNER,
    ADMISSIONS_OFFERS_OWNER,
    ADMISSIONS_EQUIVALENCE_OWNER,
    ADMISSIONS_LEAD_CAP_OWNER,
    SIS_ENROLLMENT_OWNER,
    SIS_LINKS_OWNER,
    SELF_PROFILE_OWNER,
    SIS_COURSES_OWNER,
    FRANCHISE_RENEWAL_OWNER,
    FRANCHISE_EXIT_OWNER,
    SIS_LETTERS_OWNER,
    SIS_TRANSFERS_OWNER,
    OFFBOARDING_OWNER,
    SIS_RECORD_OWNER,
    SIS_ACCOMMODATIONS_OWNER,
    LINK_RELEASE_OWNER,
  ],
  'app.scope_all()': [
    ...ALL_LOGIN_ROLES,
    TENANCY_OWNER,
    ...IDENTITY_FUNCTION_OWNERS,
    FRANCHISE_ONBOARDING_OWNER,
    SIS_ENROLLMENT_OWNER,
  ],
  'app.hq_tenant_id()': [
    ADMISSIONS_EXIT_OWNER,
    FRANCHISE_VIEW_OWNER,
    ...ALL_LOGIN_ROLES,
    AI_REGISTRY_OWNER,
    TENANCY_OWNER,
    ...IDENTITY_FUNCTION_OWNERS,
    REFDATA_OWNER,
    FINANCE_CATALOG_OWNER,
    FINANCE_DEPOSITS_OWNER,
    DEDUPE_OWNER,
    ADMISSIONS_HISTORY_OWNER,
    ADMISSIONS_SUBMIT_OWNER,
    FINANCE_WEBHOOKS_OWNER,
    FRANCHISE_ONBOARDING_OWNER,
    PRIVACY_REQUESTS_OWNER,
    ADMISSIONS_ELIGIBILITY_OWNER,
    SAFEGUARDING_OWNER,
    HELPDESK_OWNER,
    ADMISSIONS_OFFERS_OWNER,
    ADMISSIONS_EQUIVALENCE_OWNER,
    SIS_ENROLLMENT_OWNER,
    SIS_LINKS_OWNER,
    SIS_COURSES_OWNER,
    FRANCHISE_RENEWAL_OWNER,
    FRANCHISE_EXIT_OWNER,
    SIS_LETTERS_OWNER,
    SIS_TRANSFERS_OWNER,
    OFFBOARDING_OWNER,
    SIS_RECORD_OWNER,
    SIS_ACCOMMODATIONS_OWNER,
    LINK_RELEASE_OWNER,
  ],
  // The acting service principal (task 13): every login role, as policies need it.
  'app.service_principal_id()': [...ALL_LOGIN_ROLES, LEDGER_OWNER],
  // A trigger function: triggers run it without an EXECUTE check.
  'app.refuse_tenant_key_change()': [],
  'core.tenant_parent_type_allowed(text, text)': [TENANCY_OWNER],
  'core.create_tenant(text, uuid, text, text, uuid, text, text, text)': ['app_api_hq'],
  'core.reparent_tenant(uuid, uuid, timestamp with time zone)': ['app_api_hq'],
  // Audit (task 9): trigger functions run without an EXECUTE check; the
  // partition helpers run only as the owner.
  'audit.refuse_change()': [],
  'audit.events_insert_guard()': [],
  'audit.add_truncate_guards()': [],
  'audit.maintain_partitions()': [],
  // AI agent runs (Milestone 2 task 17): partition helpers, owner only.
  'ai.add_truncate_guards()': [],
  'ai.maintain_partitions()': [],
  // The agent registry (Milestone 2 task 18a): lifecycle triggers run
  // without an EXECUTE check; the gateway's one read.
  'ai.guard_agent_config()': [],
  'ai.guard_version_insert()': [],
  'ai.guard_version_update()': [],
  'ai.guard_version_part()': [],
  'ai.guard_version_fact()': [],
  'ai.callable_agent_version(uuid, text, uuid)': ['app_ai_gateway'],
  // Tenant-tree audit events (task 9): a trigger function.
  'core.audit_tenant_tree_change()': [],
  // Outbox, idempotency and status history (task 10). Trigger functions run
  // without an EXECUTE check; the partition helpers run only as the owner.
  'app.refuse_append_only_change()': [],
  'app.outbox_insert_guard()': [],
  'core.outbox_tenant_tree_change()': [],
  'core.add_outbox_truncate_guards()': [],
  'core.drop_published_outbox_partitions(interval, integer)': [],
  'core.maintain_outbox(interval)': [],
  // The retention purge, a definer function owned by fn_core_idempotency.
  'core.purge_expired_idempotency_keys(integer)': ['app_worker'],
  // Identity (task 12). Helpers run with the calling owner's rights.
  'core.write_identity_audit(uuid, text, text, text, uuid, uuid, text, text)': [
    ...IDENTITY_FUNCTION_OWNERS,
  ],
  'core.authentication_level_for(uuid)': [GRANTS_OWNER, IDENTITY_OWNER],
  'core.can_grant_role(uuid, uuid, uuid)': [GRANTS_OWNER],
  'core.can_remove_role(uuid, uuid, uuid)': [GRANTS_OWNER, MEMBERSHIPS_OWNER, IDENTITY_OWNER],
  'core.holds_unremovable_role(uuid, uuid)': [MEMBERSHIPS_OWNER, IDENTITY_OWNER],
  'core.has_permission(uuid, uuid, text)': [MEMBERSHIPS_OWNER, IDENTITY_OWNER],
  // A trigger function: the role-grant guard.
  'core.role_grants_guard()': [],
  'core.apply_person_link(uuid, uuid, text, uuid, uuid, timestamp with time zone, timestamp with time zone)':
    [MEMBERSHIPS_OWNER, 'app_worker'],
  'core.register_person(text, text, bytea, integer, uuid, bytea, bytea, bytea, bytea, integer)': [
    'app_api',
  ],
  'core.accept_invitation(text)': ['app_api'],
  'core.invite_member(uuid, text, text, bytea, integer, bytea)': ['app_api', 'app_api_hq'],
  // The invitation email (Milestone 2 task 3): the API creates with the
  // encrypted address; the worker reads, re-tokens and clears it.
  'core.invite_member_v2(uuid, text, text, bytea, integer, bytea, uuid)': ['app_api', 'app_api_hq'],
  'core.invitation_email_facts(uuid)': ['app_worker'],
  'core.issue_invitation_token(uuid, bytea, integer)': ['app_worker'],
  'core.invitation_emails_to_clear(uuid, uuid, integer)': ['app_worker'],
  'core.clear_invitation_email(uuid, uuid)': ['app_worker'],
  // Row triggers on core.invitations (Milestone 2 task 3): nobody calls them.
  'core.refuse_invitation_without_address()': [],
  'core.clear_invitation_email_on_erasure()': [],
  'core.revoke_invitation(uuid, uuid)': ['app_api', 'app_api_hq'],
  'core.create_staff_person(uuid, text, text, bytea, integer, uuid, bytea, bytea, bytea, bytea, bytea, bytea, integer, timestamp with time zone)':
    ['app_api', 'app_api_hq'],
  'core.end_membership(uuid, uuid, text)': ['app_api', 'app_api_hq', IDENTITY_OWNER],
  'core.request_role_grant(uuid, uuid, text, text, uuid, text, text, text, timestamp with time zone, timestamp with time zone)':
    ['app_api', 'app_api_hq'],
  'core.approve_role_grant(uuid, uuid)': ['app_api', 'app_api_hq'],
  'core.reject_role_grant(uuid, uuid)': ['app_api', 'app_api_hq'],
  'core.revoke_role_grant(uuid, uuid, text)': ['app_api', 'app_api_hq'],
  'core.find_account(text, text)': ['app_api', 'app_api_hq'],
  'core.is_session_revoked(text, text, text, timestamp with time zone)': ['app_api', 'app_api_hq'],
  // The registration route's session check before an account exists
  // (Milestone 1 task 2, migration 20261220000600).
  'core.is_session_denylisted(text, text)': ['app_api'],
  'core.find_service_principal(text, text)': ['app_api', 'app_api_hq'],
  'core.record_idp_logout(text, text, text, timestamp with time zone)': ['app_api'],
  'core.revoke_account_tokens(uuid)': ['app_api'],
  'core.offboard_person(uuid, text)': ['app_worker'],
  'core.grant_job_target(uuid, uuid)': ['app_worker'],
  'core.revoke_grantee_tokens(uuid, uuid)': ['app_worker'],
  // OpenFGA tuple sync (task 13): cross-tenant reads for the sync worker only.
  'core.authz_grant_facts(uuid)': ['app_worker'],
  // A trigger function: identity outbox events (task 13).
  'core.outbox_identity_change()': [],
  'core.outbox_role_catalog_change()': [],
  // Runs only inside the catalog trigger, as its owner.
  'core.write_role_access_changed(uuid)': [],
  'core.authz_role_holders(uuid)': ['app_worker'],
  'core.authz_tenant_edges(uuid)': ['app_worker'],
  // Identity jobs in the worker (task 14, migration 20261219002800, R2-S3).
  'core.request_offboarding(uuid, text)': ['app_api', 'app_api_hq'],
  'core.offboarding_request(uuid)': ['app_worker'],
  'core.consume_offboarding_request(uuid)': ['app_worker'],
  'core.offboarding_request_identities(uuid)': ['app_worker'],
  'core.grant_needs_enrolment(uuid, uuid)': ['app_worker'],
  'core.purge_expired_session_revocations(integer)': ['app_worker'],
  // Evidence of the owner's finish-offboarding command (task 14 review R2-S3).
  'core.record_offboarding_finished(uuid, boolean)': ['app_worker'],
  // A trigger function: the offboarding write guard.
  'core.offboarding_write_guard()': [],
  // Reference-data sync (Milestone 1 task 1). Trigger functions run without
  // an EXECUTE check; the run record is a definer owned by fn_core_refdata.
  'app.refuse_refdata_change()': [],
  // Parents inserted in this transaction, one registry per module (fix
  // rounds 2 and 4, P-xmin, D9): a trigger function and a helper the
  // definer child triggers call as their owner, fn_core_refdata.
  'curriculum.refdata_register_parent()': [],
  'curriculum.refdata_parent_is_new(text, uuid)': [],
  'compliance.refdata_register_parent()': [],
  'compliance.refdata_parent_is_new(text, uuid)': [],
  'privacy.refdata_register_parent()': [],
  'privacy.refdata_parent_is_new(text, uuid)': [],
  'franchise.refdata_register_parent()': [],
  'franchise.refdata_parent_is_new(text, uuid)': [],
  // Child rows only with a new parent (fix round 1, B1): trigger functions.
  'curriculum.refuse_late_child_row()': [],
  'compliance.refuse_late_child_row()': [],
  'privacy.refuse_late_child_row()': [],
  'franchise.refuse_late_child_row()': [],
  'core.role_grants_catalog_guard()': [],
  'core.record_refdata_run(text, text, bigint, bigint, bigint, timestamp with time zone, boolean)':
    ['app_refdata_sync'],
  // Notifications (Milestone 1 task 7): the delivery status trigger, the
  // owner-run partition maintenance, and the delivery-key purge owned by
  // fn_notifications_retention.
  'notifications.check_delivery_change()': [],
  'notifications.maintain_partitions()': [],
  'notifications.purge_expired_delivery_keys(integer)': ['app_worker'],
  // In-app notifications (Milestone 1 task 59): the notice trigger and the
  // idempotency-key purge owned by fn_notifications_retention.
  'notifications.check_in_app_notice_change()': [],
  'notifications.purge_expired_idempotency_keys(integer)': ['app_worker'],
  // Staff provisioning and the sign-out job (Milestone 1 task 3, migration
  // 20261220000300): the worker's identity jobs only.
  'core.staff_provisioning_target(uuid, uuid, text)': ['app_worker'],
  'core.record_provisioned_account(uuid, uuid, text, text)': ['app_worker'],
  'core.record_staff_provisioning_refused(uuid, uuid, text)': ['app_worker'],
  'core.account_session_target(uuid)': ['app_worker'],
  // The sign-in guard's session-start revocation check (task 3 review B1)
  // and the setup-link request (task 3 review D4).
  'core.is_session_revoked_at(text, text, text, timestamp with time zone, timestamp with time zone)':
    ['app_api', 'app_api_hq'],
  'core.request_staff_setup_link(uuid, uuid)': ['app_api', 'app_api_hq'],
  // A trigger function: the token cut-off never moves backwards (task 3 review R2-N1).
  'core.keep_token_cutoff()': [],
  // Franchise lifecycle (Milestone 1 task 15, migration 20261221150000).
  // The transition table: the change-row checks run it as fn_core_tenancy.
  'core.tenant_status_approval(text, text)': [TENANCY_OWNER],
  'core.tenant_status_permission(text, text)': [TENANCY_OWNER],
  // A definer owned by fn_core_identity: the lifecycle approvals' permission check.
  'core.holds_hq_permission(uuid, text)': [TENANCY_OWNER],
  // The pending lifecycle change list (task 15b): the caller's own HQ
  // lifecycle code, for app_api.
  'core.caller_holds_lifecycle_permission(text)': ['app_api'],
  // Trigger functions: the tenant status wall and the franchise birth status.
  'core.tenant_status_guard()': [],
  'core.tenant_birth_status_guard()': [],
  // Helpers that only their owner, fn_core_tenancy, runs.
  'core.apply_tenant_status_change(uuid, uuid)': [],
  'core.lock_lifecycle_tenant(uuid)': [],
  'core.lifecycle_change_tenant(uuid)': [],
  'core.set_tenant_status(uuid, text, text, text)': ['app_api', 'app_api_hq'],
  'core.approve_tenant_status_change(uuid)': ['app_api', 'app_api_hq'],
  'core.reject_tenant_status_change(uuid, text)': ['app_api', 'app_api_hq'],
  'core.review_tenant_suspension(uuid, text, text)': ['app_api', 'app_api_hq'],
  'core.tenant_lifecycle_refusal(uuid, text)': ['app_api', 'app_api_hq', 'app_worker'],
  // The enrollment gate's tenant facts (Milestone 1 task 16, migration
  // 20261222095000): code-only definers owned by fn_core_tenancy.
  'core.tenant_country_code(uuid)': ['app_api', 'app_api_hq', 'app_worker'],
  'core.centre_country_code(uuid, uuid)': ['app_api', 'app_api_hq', 'app_worker'],
  // The enrollment gate (Milestone 1 task 16, migration 20261222100000):
  // the matrix checks run inside the constraints as the writer
  // (app_refdata_sync) and inside the gate as the calling app role.
  'compliance.signoffs_valid(jsonb)': [
    'app_api',
    'app_api_hq',
    'app_worker',
    'app_refdata_sync',
    TENANCY_OWNER,
  ],
  'compliance.signoffs_complete(jsonb)': [
    'app_api',
    'app_api_hq',
    'app_worker',
    'app_refdata_sync',
    TENANCY_OWNER,
  ],
  'compliance.legal_review_valid(jsonb)': [
    'app_api',
    'app_api_hq',
    'app_worker',
    'app_refdata_sync',
    TENANCY_OWNER,
  ],
  'compliance.legal_review_complete(jsonb)': [
    'app_api',
    'app_api_hq',
    'app_worker',
    'app_refdata_sync',
    TENANCY_OWNER,
  ],
  'compliance.enrollment_refusal(uuid, text, text, text, text, text, text, text)': [
    'app_api',
    'app_api_hq',
    'app_worker',
  ],
  // Two-person removal of HQ privileged holders (Milestone 1 task 4,
  // migration 20261221040000): the requests and decisions on app_api; the
  // checks and the grant and membership helpers only inside the
  // fn_core_identity functions; the alert email's reads for the worker.
  'core.privileged_grants_suspended(uuid)': [
    MEMBERSHIPS_OWNER,
    GRANTS_OWNER,
    IDENTITY_OWNER,
    'app_api',
  ],
  'core.holds_hq_privileged_role(uuid)': ['fn_core_identity'],
  'core.privileged_removal_refusal(uuid, uuid)': ['fn_core_identity'],
  'core.privileged_removal_memberships(uuid, boolean)': ['fn_core_identity'],
  'core.privileged_removal_grants(uuid)': ['fn_core_identity'],
  'core.request_privileged_removal(uuid, text)': ['app_api'],
  'core.approve_privileged_removal(uuid)': ['app_api'],
  'core.reject_privileged_removal(uuid)': ['app_api'],
  'core.privileged_removal_requests_view(uuid, uuid, integer)': ['app_api'],
  'core.privileged_removal_alert(uuid)': ['app_worker'],
  'core.privileged_removal_alert_address(uuid)': ['app_worker'],
  'core.confirm_privileged_removal_suspension(uuid)': ['app_api'],
  'core.expire_privileged_removals(integer)': ['app_worker'],
  'core.is_eligible_removal_approver(uuid)': ['fn_core_identity'],
  'core.removal_approver_conflicted(uuid)': ['fn_core_identity'],
  'core.privileged_removal_unanswered(uuid)': ['app_worker'],
  // HQ emergency access review and bulk-export limits (Milestone 1 task 57,
  // migration 20261223170000): reviews and export decisions on app_api; the
  // shared checks only inside the fn_core_identity functions; the sweep and
  // the alert email's reads for the worker.
  'core.holds_standard_permission(uuid, uuid, text)': [IDENTITY_OWNER],
  'core.current_security_auditors()': [IDENTITY_OWNER],
  'core.break_glass_review_refusal(uuid, uuid)': [IDENTITY_OWNER],
  'core.data_export_permission(text)': [IDENTITY_OWNER],
  'core.record_break_glass_review(uuid, text, text)': ['app_api'],
  'core.break_glass_reviews_view(uuid, uuid, text, integer)': ['app_api'],
  'core.request_data_export(uuid, text, text, bigint, bigint, bigint, boolean)': ['app_api'],
  'core.decide_data_export(uuid, boolean)': ['app_api'],
  'core.release_data_export(uuid, bigint, bigint, bigint)': ['app_api'],
  'core.data_exports_view(uuid, uuid, text, integer)': ['app_api'],
  'core.open_break_glass_reviews(integer)': ['app_worker'],
  'core.expire_data_exports(integer)': ['app_worker'],
  'core.hq_access_alert(uuid)': ['app_worker'],
  'core.hq_access_alert_address(uuid)': ['app_worker'],
  // A trigger function: no decision on a request past its end by the clock
  // at the write (migration 20261222000100).
  'core.privileged_removal_expiry_guard()': [],
  // A trigger function: the file status steps (Milestone 1 task 6).
  'core.check_file_change()': [],
  // The ledger core (Milestone 1 task 17). Trigger functions run without an
  // EXECUTE check; the helpers and the shared writer run only as their
  // owner, fn_finance_ledger; the API and the worker call the write paths.
  'finance.guard_ledger_account_change()': [],
  'finance.guard_account_balance_change()': [],
  'finance.guard_accounting_period_change()': [],
  'finance.guard_document_series_change()': [],
  'finance.check_journal_entry_insert()': [],
  'finance.lines_same_tx()': [],
  'finance.entry_balanced()': [],
  'finance.entry_has_lines()': [],
  'finance.ledger_actor()': [],
  'finance.require_book_in_scope(uuid)': [],
  'finance.write_ledger_audit(uuid, text, text, text, uuid, uuid)': [],
  'finance.lock_book_periods(uuid)': [],
  'finance.write_journal_entry(uuid, text, date, text, text, text, text, text, uuid, uuid, uuid[], text[], bigint[], text[], uuid)':
    [],
  'finance.open_ledger_account(uuid, text, text, text, text, text, text, uuid, boolean, uuid)': [
    'app_api',
    'app_worker',
  ],
  'finance.open_accounting_period(uuid, date, date, uuid)': ['app_api', 'app_worker'],
  'finance.set_accounting_period_status(uuid, uuid, text, text, uuid)': ['app_api', 'app_worker'],
  'finance.post_journal_entry(uuid, text, date, text, text, text, text, uuid, uuid[], text[], bigint[], text[], uuid)':
    ['app_api', 'app_worker'],
  'finance.reverse_journal_entry(uuid, uuid, text, date, text, uuid)': ['app_api', 'app_worker'],
  // Franchise applications (Milestone 1 task 19). Trigger functions run
  // without an EXECUTE check; the idempotency purge is owned by
  // fn_franchise_retention; core.create_franchise_tenant() is the only
  // franchise-tenant write path, owned by fn_core_tenancy.
  'franchise.check_application_change()': [],
  'franchise.record_application_status()': [],
  'franchise.check_application_part_change()': [],
  'franchise.check_due_diligence_change()': [],
  'franchise.purge_expired_idempotency_keys(integer)': ['app_worker'],
  'core.create_franchise_tenant(uuid, text)': ['app_api', 'app_api_hq'],
  // Agreements and territory rights (Milestone 1 task 20). Trigger functions
  // run without an EXECUTE check; their two helpers run as the writing role;
  // the overlap trigger and the gate read are definers owned by
  // fn_franchise_agreements, the timeline trigger by fn_franchise_history;
  // core.governing_franchise_id() is a read-only definer of fn_core_tenancy.
  'franchise.agreement_writer(oid, uuid)': ['app_api'],
  'franchise.lock_open_version(uuid, uuid)': ['app_api'],
  // The current version: the centre-request trigger and the gate definer.
  'franchise.current_agreement_version(uuid)': [
    'app_api',
    'fn_franchise_agreements',
    FRANCHISE_ONBOARDING_OWNER,
    FRANCHISE_RENEWAL_OWNER,
  ],
  'franchise.check_agreement_change()': [],
  'franchise.check_agreement_version_change()': [],
  'franchise.check_agreement_part_change()': [],
  'franchise.check_agreement_approval()': [],
  'franchise.check_centre_request()': [],
  'franchise.check_territory_overlap()': [],
  'franchise.record_agreement_status()': [],
  'franchise.record_agreement_contributor()': [],
  'franchise.agreement_refusal(uuid, uuid, text, text, text, text)': [
    'app_api',
    'app_api_hq',
    'app_worker',
  ],
  'core.governing_franchise_id(uuid)': ['app_api', 'app_api_hq', 'app_worker'],
  // Onboarding and activation (Milestone 1 task 21). Trigger functions run
  // without an EXECUTE check; the helpers run as the writing role and as
  // the definers' owner; the readiness read runs inside the lifecycle
  // trigger as fn_core_tenancy and for the readiness route on app_api; the
  // gate read for every gate caller; the re-check functions for the worker.
  'franchise.onboarding_task_codes()': ['app_api', FRANCHISE_ONBOARDING_OWNER],
  'franchise.current_onboarding_tasks(uuid)': ['app_api', FRANCHISE_ONBOARDING_OWNER],
  'franchise.current_staff_checks(uuid)': ['app_api', FRANCHISE_ONBOARDING_OWNER],
  'franchise.teach_out_funded(uuid)': ['app_api', FRANCHISE_ONBOARDING_OWNER],
  'franchise.teach_out_recheck_overdue(uuid)': ['app_api', FRANCHISE_ONBOARDING_OWNER],
  'franchise.check_onboarding_task()': [],
  'franchise.check_staff_check()': [],
  'franchise.check_tenant_domain()': [],
  'franchise.check_domain_unique()': [],
  'franchise.check_teach_out_plan()': [],
  'franchise.check_funding_check()': [],
  'franchise.record_onboarding_status()': [],
  'franchise.onboarding_writer(oid, uuid)': ['app_api'],
  'franchise.lifecycle_blockers(uuid, text, uuid, uuid)': ['app_api', TENANCY_OWNER],
  // The caller's own onboarding or staff-administration code on one tenant
  // (a definer of fn_core_identity) and the country launch check.
  'core.caller_holds_franchise_permission(uuid, text)': ['app_api'],
  'core.membership_is_callers(uuid, uuid)': ['app_api'],
  'core.current_staff_membership_ids(uuid)': [FRANCHISE_ONBOARDING_OWNER],
  // The caller's own funding-check code on one franchise (owner decision
  // 2026-12-23: HQ finance checks teach-out funding; a definer of
  // fn_core_identity, for the funding-check trigger).
  'core.caller_holds_funding_check_permission(uuid)': ['app_api'],
  'compliance.country_launch_refusal(text)': ['app_api', 'app_api_hq', 'app_worker', TENANCY_OWNER],
  'core.check_country_launch()': [],
  'franchise.teach_out_refusal(uuid)': ['app_api', 'app_api_hq', 'app_worker'],
  'franchise.teach_out_recheck_candidates()': ['app_worker'],
  'franchise.open_teach_out_recheck(uuid, text, uuid, integer)': ['app_worker'],
  'core.check_lifecycle_preconditions()': [],
  'core.overdue_suspension_reviews(interval)': ['app_worker'],
  // Renewal reminders and remediation (Milestone 1 task 50). Trigger
  // functions run without an EXECUTE check; the helpers run as the writing
  // role; the worker definers for app_worker; the lapse read for the API
  // and inside the expiry trigger as fn_core_tenancy; the core reads are
  // code-only definers of fn_core_identity and fn_core_tenancy.
  'franchise.renewal_writer(oid, uuid)': ['app_api'],
  'franchise.renewal_tenant_status(uuid)': ['app_api'],
  'franchise.lock_open_renewal_case(uuid, uuid)': ['app_api'],
  'franchise.check_renewal_case()': [],
  'franchise.check_remediation_item()': [],
  'franchise.check_remediation_evidence()': [],
  'franchise.check_renewal_signing()': [],
  'franchise.reopen_withdrawn_renewal()': [],
  'franchise.record_renewal_status()': [],
  'franchise.renewal_milestone_due(date, date, date)': [FRANCHISE_RENEWAL_OWNER],
  'franchise.run_renewal_reminders(date)': ['app_worker'],
  'franchise.escalate_overdue_remediation(date)': ['app_worker'],
  'franchise.unrecorded_expiries(date, integer)': ['app_worker'],
  'franchise.pending_renewal_notices(integer)': ['app_worker'],
  'franchise.mark_renewal_notice_published(uuid)': ['app_worker'],
  'franchise.renewal_notice(uuid)': ['app_worker'],
  'franchise.agreement_lapsed(uuid)': ['app_api', TENANCY_OWNER],
  'core.caller_holds_renewal_permission(uuid)': ['app_api'],
  // The franchise's side of remediation (owner decision 2026-12-24): core's
  // check of the two franchise codes and the invoker helper of the
  // triggers, for app_api (policies and triggers run as the caller).
  'core.caller_holds_remediation_permission(uuid, text)': ['app_api'],
  // The staff list's display names (Milestone 2 task 4).
  'core.caller_reads_staff_names(uuid)': ['app_api'],
  'franchise.remediation_franchise_writer(oid, uuid)': ['app_api'],
  'core.renewal_notice_recipients(uuid, text, uuid)': [FRANCHISE_RENEWAL_OWNER],
  'core.franchise_lifecycle_status(uuid)': [FRANCHISE_RENEWAL_OWNER],
  'core.check_expiry_preconditions()': [],
  // Fees, awards, invoices and credit notes (Milestone 1 task 18). Trigger
  // functions run without an EXECUTE check; the helpers they call run as the
  // caller (app_api); the status-history trigger is a definer owned by
  // fn_finance_ledger; the idempotency purge is owned by fn_finance_retention.
  'finance.divide_rounded(numeric, numeric, text)': ['app_api'],
  'finance.document_actor()': ['app_api'],
  'finance.invoice_total_minor(uuid, uuid)': [
    'app_api',
    FINANCE_PAYMENTS_OWNER,
    FRANCHISE_VIEW_OWNER,
  ],
  'finance.check_invoice_issue(finance.invoices)': ['app_api'],
  'finance.check_credit_note_issue(finance.credit_notes)': ['app_api'],
  'finance.number_is_allocated(uuid, text, text, text, date)': ['app_api'],
  'finance.billing_entry_accounts_valid(uuid, uuid, uuid, integer)': ['app_api'],
  'finance.guard_fee_schedule_insert()': [],
  'finance.guard_fee_version_change()': [],
  'finance.guard_fee_version_content()': [],
  'finance.guard_student_award_change()': [],
  'finance.guard_invoice_change()': [],
  'finance.guard_invoice_content()': [],
  'finance.guard_credit_note_change()': [],
  'finance.guard_credit_note_content()': [],
  'finance.record_document_status()': [],
  'finance.purge_expired_idempotency_keys(integer)': ['app_worker'],
  // Hosted checkout and signed webhooks (Milestone 1 task 31). Trigger
  // functions run without an EXECUTE check; the open balance runs as the
  // caller; the registry and lookup are definers owned by
  // fn_finance_webhooks, the payer's checkout functions by fn_finance_payments.
  'finance.invoice_open_minor(uuid, uuid)': ['app_api', FINANCE_PAYMENTS_OWNER],
  'finance.invoice_min_payment_minor(uuid, uuid)': [FINANCE_PAYMENTS_OWNER],
  'finance.require_payment_webhook()': ['app_api'],
  'finance.two_line_entry_valid(uuid, uuid, text, text, bigint)': ['app_api'],
  'finance.guard_checkout_session_change()': [],
  'finance.guard_payment_allocation_insert()': [],
  'finance.guard_payment_insert()': [],
  'finance.guard_provider_event_insert()': [],
  'finance.open_provider_account(uuid, text, text, text, text, text)': ['app_api'],
  'finance.lookup_provider_account(text, text)': ['app_api'],
  'finance.open_checkout_session(uuid, bigint, uuid, uuid, text)': ['app_api'],
  'finance.record_checkout_opened(uuid, text, text, timestamp with time zone)': ['app_api'],
  'finance.payer_checkout_session(uuid)': ['app_api'],
  // A student's own fee reads: invoices, one invoice, payments.
  'finance.payer_invoices()': ['app_api'],
  'finance.payer_invoice(uuid)': ['app_api'],
  'finance.payer_payments()': ['app_api'],
  'finance.payer_plans()': ['app_api'],
  'finance.payer_invoice_credited_minor(uuid, uuid)': [],
  // Provider statement reconciliation (Milestone 1 task 32). Trigger
  // functions run without an EXECUTE check; the lock, the clearing balance,
  // the item status and the posting check run as the caller (app_api).
  'finance.lock_reconciliation(uuid)': ['app_api'],
  'finance.clearing_balance_through(uuid, uuid, date)': ['app_api'],
  'finance.reconciliation_item_open(uuid, uuid)': ['app_api'],
  'finance.run_postings_valid(uuid, uuid, text)': ['app_api'],
  'finance.guard_provider_statement_insert()': [],
  'finance.guard_provider_statement_change()': [],
  'finance.guard_statement_void_change()': [],
  'finance.guard_reconciliation_opening_change()': [],
  'finance.reconciliation_cutoff(uuid, uuid)': ['app_api'],
  'finance.require_cutoff_before_payments(finance.reconciliation_openings)': ['app_api'],
  'finance.guard_statement_line_insert()': [],
  'finance.guard_reconciliation_run_change()': [],
  'finance.guard_reconciliation_match_insert()': [],
  'finance.guard_reconciliation_item_insert()': [],
  'finance.guard_reconciliation_adjustment_change()': [],
  // Refunds and refund rules (Milestone 1 task 54). Trigger functions run
  // without an EXECUTE check; the rule, amount and posting checks run as the
  // caller (app_api); the permission check is a definer owned by
  // fn_core_identity that only app_api runs.
  'finance.refund_rule_in_force(uuid, date)': ['app_api'],
  'finance.refund_entitlement_minor(uuid, uuid, text, date, date, date, integer, integer)': [
    'app_api',
  ],
  'finance.refund_allowance_minor(uuid, uuid, bigint, uuid)': ['app_api'],
  'finance.refund_payment_left_minor(uuid, uuid, uuid)': ['app_api'],
  'finance.invoice_has_credit_note(uuid, uuid)': ['app_api'],
  'finance.refund_line_queued(uuid, uuid, text, boolean)': ['app_api'],
  'finance.refund_posting_split(uuid, uuid)': ['app_api'],
  'finance.refund_posting_valid(uuid, uuid, uuid, date)': ['app_api'],
  'finance.guard_refund_rule_version_change()': [],
  'finance.guard_refund_change()': [],
  'finance.guard_reconciliation_refund_match_insert()': [],
  'finance.guard_reconciliation_run_refunds()': [],
  'finance.require_refund_sender(uuid, uuid)': ['app_api'],
  'core.caller_holds_refund_permission(uuid, text)': ['app_api'],
  // The franchise view of the HQ book (Milestone 2 task 8b): the definer for
  // app_api, the student list and the caller check for its owner only.
  'finance.franchise_hq_invoices(uuid, date, date, integer)': ['app_api'],
  'sis.franchise_billing_students(uuid, date)': [FRANCHISE_VIEW_OWNER],
  'core.caller_holds_finance_report_permission(uuid)': [FRANCHISE_VIEW_OWNER],
  // Billing follow-ups (Milestone 2 task 7): trigger functions.
  'finance.guard_invoice_award_text()': [],
  'finance.match_checkout_award()': [],
  'finance.payer_invoice_award(uuid)': ['app_api'],
  // Pilot report follow-ups (Milestone 2 task 8): a trigger function.
  'finance.copy_invoice_line_intake()': [],
  // Royalty rules (Milestone 2 task 20): the rule in force for app_api, the
  // guard (a trigger function) and the caller's fee code on HQ.
  'finance.royalty_rule_in_force(uuid, date)': ['app_api'],
  'finance.guard_royalty_rule_change()': [],
  'core.caller_holds_royalty_rule_permission(text)': ['app_api'],
  // Refund follow-ups (Milestone 2 task 6): the unpaid-rest credit lines for
  // app_api, the credit note link guard and the notice trigger (trigger
  // functions), the worker's notice definers.
  'finance.withdrawal_credit_lines(uuid, uuid)': ['app_api'],
  // The unpaid rest of a withdrawal with nothing to refund (task 6 follow-up).
  'finance.tuition_credit_lines(uuid, uuid, bigint)': ['app_api'],
  'finance.withdrawal_rest_lines(uuid, uuid, date, date, date)': ['app_api'],
  'finance.withdrawal_entitlement_minor(uuid, uuid, date, date, date)': ['app_api'],
  'finance.guard_withdrawal_rest_note()': [],
  'finance.guard_withdrawal_rest_issue()': [],
  'finance.guard_refund_rest_note()': [],
  'finance.guard_refund_credit_note()': [],
  'finance.queue_refund_notice()': [],
  'finance.pending_refund_notices(integer)': ['app_worker'],
  'finance.mark_refund_notice_published(uuid)': ['app_worker'],
  'finance.refund_notice(uuid)': ['app_worker'],
  // Pilot financial report exports (Milestone 1 task 66): trigger functions.
  'finance.guard_report_export_change()': [],
  'finance.guard_report_export_link_change()': [],
  // Leads and consent (Milestone 1 task 23). Trigger functions run without
  // an EXECUTE check; the API calls the check and the decision; the worker
  // runs the purge.
  'admissions.guard_lead_change()': [],
  // The public inquiry (Milestone 1 task 33): the second guard versions
  // (trigger functions) and the inquiry definer.
  'admissions.guard_lead_change_v2()': [],
  'admissions.inquiry_entry_tenant(uuid)': ['app_api'],
  'admissions.create_inquiry_lead(uuid, text, uuid, bytea, bytea, bytea, bytea, bytea, bytea, integer, uuid)':
    ['app_api'],
  'admissions.record_lead_status()': [],
  'privacy.check_consent_event_insert()': [],
  'privacy.check_consent_event_insert_v2()': [],
  'admissions.check_duplicate_lead(uuid, uuid)': ['app_api'],
  'admissions.decide_lead_dispute(uuid, text, uuid)': ['app_api'],
  'admissions.purge_expired_idempotency_keys(integer)': ['app_worker'],
  // The dispute decision needs admissions.lead_dispute.decide in the
  // database (task 23 security review, migrations 20261222141000 and
  // 20261222141100): a trigger function, and a definer owned by
  // fn_core_identity that only the dispute functions' owner runs.
  'admissions.lead_dispute_decision_guard()': [],
  'core.caller_holds_hq_admissions_permission(text)': [DEDUPE_OWNER],
  // Academic structure, intakes and the catalog (Milestone 1 task 22).
  // Trigger functions run without an EXECUTE check; the sis purge, the public
  // catalog readers and the fee reader are definers owned by NOLOGIN roles;
  // the child-row trigger of the catalog facts is owned by fn_core_refdata.
  'curriculum.refuse_late_catalog_child_row()': [],
  // The course content model (Milestone 2 task 14): the child-row trigger
  // of the content tables (owned by fn_core_refdata), the deferred
  // LMS-COURSE-01 trace check and the asset license and variant check, all
  // trigger functions.
  'curriculum.refuse_late_content_row()': [],
  'curriculum.check_outcome_traced()': [],
  'curriculum.check_content_asset()': [],
  'sis.guard_structure_write()': [],
  'sis.check_structure_row()': [],
  'sis.purge_expired_idempotency_keys(integer)': ['app_worker'],
  'admissions.check_catalog_entry_change()': [],
  'admissions.record_catalog_entry_status()': [],
  'admissions.published_catalog_entries(text, uuid, integer)': ['app_api'],
  'admissions.published_catalog_entry(uuid)': ['app_api'],
  // Public catalog search and markets (task 22b): definers owned by
  // fn_admissions_catalog.
  'admissions.search_published_catalog_entries(text, uuid[], text[], uuid, integer)': ['app_api'],
  'admissions.published_catalog_countries()': ['app_api'],
  // The public catalog read model (task 22c): the trigger and the copy
  // step have no grantee (owner fn_admissions_listing); the worker runs the
  // repair.
  'admissions.refresh_public_catalog_listing(uuid, uuid)': [],
  'admissions.sync_public_catalog_listing()': [],
  'admissions.reconcile_public_catalog_listings(integer)': ['app_worker'],
  'finance.catalog_fee_items(uuid, uuid, uuid, date)': ['app_api'],
  // Data-subject requests, retention and legal holds (Milestone 1 task 46).
  // The guards are trigger functions; the privacy permission check is a
  // definer of fn_core_identity the guards run as app_api; the timeline
  // trigger and privacy.request_allows() belong to fn_privacy_requests (core's
  // privacy definers ask the latter); the purges belong to
  // fn_privacy_retention and the worker runs them.
  'core.caller_holds_hq_privacy_permission(text)': ['app_api'],
  'privacy.guard_dsr_request_change()': [],
  'privacy.guard_dsr_task_change()': [],
  'privacy.guard_dsr_export_change()': [],
  'privacy.guard_dsr_export_link_change()': [],
  'privacy.guard_legal_hold_change()': [],
  'privacy.record_privacy_status()': [],
  'privacy.request_allows(text, uuid, uuid)': [IDENTITY_OWNER],
  'privacy.purge_expired_idempotency_keys(integer)': ['app_worker'],
  'privacy.purge_expired_export_packages(integer)': ['app_worker'],
  'core.person_record_for_privacy(uuid, uuid)': ['app_api'],
  'core.erase_person_identity(uuid, uuid)': ['app_api'],
  // A trigger function: no active account for an erased person.
  'core.erased_account_guard()': [],
  // A trigger function: no membership for an erased person.
  'core.erased_membership_guard()': [],
  // Whether erasure may match invitations by address: runs only as its owner.
  'core.privacy_address_matchable(uuid)': [],
  // The erasure candidates (commit review of PR #91): the append-only
  // trigger, and the officer's list and resolution definers.
  'core.guard_privacy_erasure_candidate()': [],
  'core.privacy_erasure_candidate_list(uuid)': ['app_api'],
  'core.resolve_privacy_erasure_candidate(uuid, uuid, uuid, text)': ['app_api'],
  // Applications (Milestone 1 task 24). Trigger functions run without an
  // EXECUTE check (the lead guard is task 23's, replaced); the API calls the
  // submission, the HQ reassignment, the converted-lead erasure step and the
  // applicant links; privacy answers the erasure step's owner only.
  'admissions.guard_application_change()': [],
  'admissions.guard_application_document_change()': [],
  'admissions.record_application_status()': [],
  'admissions.submit_application(uuid, bytea, integer)': ['app_api'],
  'admissions.reassign_application(uuid, uuid, text, uuid)': ['app_api'],
  // The exit follow-ups (Milestone 2 task 10): the refusal trigger runs
  // without an EXECUTE check; the close step is the exit operator's.
  'admissions.refuse_recruitment_under_ended_franchise()': [],
  'core.franchise_ended_for(uuid)': [ADMISSIONS_EXIT_OWNER],
  'core.caller_exit_tenants(uuid)': [ADMISSIONS_EXIT_OWNER, SIS_ENROLLMENT_OWNER],
  'core.person_held_for_admissions(uuid)': [ADMISSIONS_EXIT_OWNER],
  'admissions.close_ended_franchise_admissions(uuid, uuid, uuid[])': ['app_api'],
  'admissions.exit_accepted_applications(uuid, uuid)': ['app_api'],
  'sis.enrolled_application_ids(uuid, uuid[])': ['app_api'],
  'admissions.shred_converted_leads(uuid, uuid)': ['app_api'],
  'privacy.erasure_allows_admissions(uuid, uuid)': [ADMISSIONS_SUBMIT_OWNER],
  'core.link_applicant(uuid)': ['app_api'],
  'core.reconcile_applicant_links(integer)': ['app_worker'],
  // The current notice of a market, the deferred shred after a legal hold,
  // and privacy's hold check for one converted lead (commit review of task 24).
  'admissions.current_application_notice(text)': ['app_api'],
  'admissions.shred_released_converted_leads(integer)': ['app_worker'],
  'admissions.pending_lead_key_destructions(timestamp with time zone, uuid, integer)': [
    'app_worker',
  ],
  'admissions.claim_lead_key_destruction(uuid, uuid)': ['app_worker'],
  'admissions.mark_lead_key_destroyed(uuid, uuid)': ['app_worker'],
  'admissions.person_lead_keys_pending(uuid)': ['app_api'],
  'privacy.lead_on_hold(uuid, uuid)': ['app_api', ADMISSIONS_SUBMIT_OWNER],
  // Duplicate-person detection (Milestone 1 task 25): core sets and clears
  // the applicant's own identity HMAC; admissions flags matches and HQ
  // decides them (definers of fn_admissions_dedupe); the flag's guard and
  // timeline are trigger functions; privacy answers the hold check to the
  // dedupe owner only.
  'core.index_applicant_identity(uuid, bytea, integer)': ['app_api'],
  'core.unindex_applicant_identity()': ['app_api'],
  'admissions.guard_duplicate_person_flag()': [],
  'admissions.record_duplicate_person_status()': [],
  'core.person_has_live_application(uuid)': [DEDUPE_OWNER],
  'core.refuse_person_unerase()': [],
  // The match runs only as its owner; the worker repeats it for every open
  // application, one page after the saved cursor per call.
  'admissions.match_duplicate_person(uuid, uuid, uuid)': [],
  // A trigger function: no reassignment away from a legal hold.
  'admissions.guard_application_reassignment_hold()': [],
  'admissions.flag_duplicate_persons(uuid, uuid)': ['app_api'],
  'admissions.flag_open_duplicate_persons(integer)': ['app_worker'],
  'admissions.decide_duplicate_person(uuid, text, integer, uuid)': ['app_api'],
  // Two-officer release of a linked flag (Milestone 1 task 28c).
  'core.caller_holds_link_release_permission()': [LINK_RELEASE_OWNER],
  'admissions.guard_link_release_change()': [],
  'admissions.require_release_caller()': [],
  'admissions.link_release_flag(uuid)': [],
  'admissions.link_release_audit(text, uuid, uuid)': [],
  'admissions.link_was_released(uuid)': [],
  'admissions.request_link_release(uuid, integer, uuid)': ['app_api'],
  'admissions.complete_link_release(uuid, uuid)': ['app_api'],
  'admissions.withdraw_link_release(uuid, uuid)': ['app_api'],
  'admissions.require_link_release()': [],
  'privacy.person_on_hold(uuid)': [DEDUPE_OWNER, IDENTITY_OWNER],
  // The worker clears the fingerprints of withdrawn, unheld applicants.
  'core.unindex_withdrawn_applicants(integer)': ['app_worker'],
  // Eligibility (Milestone 1 task 26): core answers the caller's admissions
  // permission to the eligibility owner only; the owner-only helpers run as
  // that owner; the API calls the steps, the rule read, the staff document
  // reader and the offer blockers (an invoker function under the caller's RLS).
  'core.caller_holds_admissions_permission(uuid, text)': [ADMISSIONS_ELIGIBILITY_OWNER],
  'admissions.guard_eligibility_decision()': [],
  'admissions.eligibility_application(uuid)': [],
  'admissions.assert_counsellor(admissions.applications)': [],
  'admissions.assert_hq_officer(admissions.applications, text)': [],
  'admissions.assert_open_for_eligibility(admissions.applications)': [],
  'admissions.eligibility_rule_in_force(uuid)': ['app_api'],
  'admissions.eligibility_gate_facts(uuid)': ['app_api'],
  'admissions.record_eligibility_check(uuid, text, text, text, uuid)': ['app_api'],
  'admissions.evaluate_eligibility(uuid, uuid)': ['app_api'],
  'admissions.request_eligibility_exception(uuid, text)': ['app_api'],
  'admissions.decide_eligibility_exception(uuid, boolean, text, uuid)': ['app_api'],
  'admissions.confirm_applicant_identity(uuid, text, text, text, uuid)': ['app_api'],
  'admissions.staff_document_file(uuid, uuid)': ['app_api'],
  'admissions.offer_blockers(uuid)': ['app_api', ADMISSIONS_OFFERS_OWNER],
  // Offers, waitlisting and appeals (Milestone 1 task 27): core answers the
  // caller's offer permission to the offer owner only; the guards and the
  // timeline are trigger functions; the owner-only helpers run as that
  // owner; the API calls the steps, the worker the expiry and the notices.
  'core.caller_holds_offer_permission(uuid, text)': [ADMISSIONS_OFFERS_OWNER],
  'admissions.guard_offer_change()': [],
  'admissions.guard_offer_condition_change()': [],
  'admissions.guard_decision_appeal_change()': [],
  'admissions.record_offer_status()': [],
  'admissions.offers_application(uuid)': [],
  'admissions.assert_offer_counsellor(admissions.applications)': [],
  'admissions.has_live_offer(uuid)': [],
  'admissions.queue_applicant_notice(admissions.applications, text, uuid)': [],
  'admissions.offer_application_id(uuid)': [],
  'admissions.application_gate_facts(uuid)': ['app_api'],
  'admissions.decide_application(uuid, text, text)': ['app_api'],
  'admissions.issue_offer(uuid, text[], integer, uuid)': ['app_api'],
  // The deposit condition (Milestone 2 task 5).
  'admissions.issue_offer_v2(uuid, text[], integer, uuid, boolean)': ['app_api'],
  'admissions.deposit_billing_facts(uuid)': ['app_api'],
  'admissions.overdue_deposit_conditions(uuid[], integer)': ['app_worker'],
  'admissions.fail_unpaid_deposit(uuid)': ['app_worker'],
  'admissions.ended_deposit_conditions(integer)': ['app_worker'],
  'admissions.guard_offer_withdrawal()': [],
  'admissions.pending_deposit_conditions(uuid, integer)': ['app_worker'],
  'admissions.meet_deposit_condition(uuid)': ['app_worker'],
  'admissions.guard_deposit_condition()': [],
  'finance.intake_deposit(uuid, date)': ['app_api'],
  'finance.deposit_invoice_states(uuid[])': ['app_worker'],
  'finance.guard_deposit_invoice()': [],
  'finance.guard_deposit_invoice_line()': [],
  'admissions.withdraw_offer(uuid, text)': ['app_api'],
  'admissions.decide_offer_condition(uuid, text, text, uuid)': ['app_api'],
  'admissions.respond_to_offer(uuid, boolean, uuid)': ['app_api'],
  'admissions.file_appeal(uuid, text)': ['app_api'],
  'admissions.decide_appeal(uuid, boolean, text, uuid)': ['app_api'],
  'admissions.expire_offers(integer)': ['app_worker'],
  'admissions.pending_applicant_notices(integer)': ['app_worker'],
  'admissions.mark_applicant_notice_published(uuid)': ['app_worker'],
  'admissions.applicant_notice(uuid)': ['app_worker'],
  // Offer condition waivers (Milestone 1 task 27b): core answers the
  // caller's waiver permission to the offer owner only; the guards are
  // trigger functions; the owner-only helpers run as that owner; the API
  // calls the steps.
  'core.caller_holds_waiver_permission(uuid, text)': [ADMISSIONS_OFFERS_OWNER],
  'admissions.guard_condition_waiver_decision()': [],
  'admissions.guard_condition_waiver_method()': [],
  'admissions.guard_appeal_waiver_independence()': [],
  'admissions.waiver_application(uuid)': [],
  'admissions.assert_waivable(uuid)': [],
  'admissions.request_condition_waiver(uuid, text)': ['app_api'],
  'admissions.decide_condition_waiver(uuid, boolean, text, uuid)': ['app_api'],
  // Equivalence and transfer credit (Milestone 1 task 56): core answers the
  // caller's equivalence permission to the equivalence owner only; the
  // guards and the routing trigger are trigger functions; the owner-only
  // helpers run as that owner; the settled check runs in the restrictive
  // policy as the eligibility and offer owners; the API calls the steps,
  // the curriculum reads and the evidence reader.
  'core.caller_holds_equivalence_permission(uuid, text)': [ADMISSIONS_EQUIVALENCE_OWNER],
  'admissions.guard_credit_transfer_decision()': [],
  'admissions.route_foreign_credential()': [],
  'admissions.guard_equivalence_result()': [],
  'admissions.guard_appeal_equivalence_independence()': [],
  // The exception's independence from the equivalence (push review of PR #109).
  'admissions.guard_exception_equivalence_independence()': [],
  'admissions.guard_transfer_exception_independence()': [],
  'admissions.equivalence_application(uuid)': [],
  'admissions.assert_equivalence_approver(admissions.applications)': [],
  'admissions.foreign_credential_settled(uuid)': [
    ADMISSIONS_ELIGIBILITY_OWNER,
    ADMISSIONS_OFFERS_OWNER,
  ],
  'admissions.source_course_key(text, text)': ['app_api', ADMISSIONS_EQUIVALENCE_OWNER],
  'admissions.credit_transfer_course(uuid)': ['app_api'],
  'admissions.matching_equivalence_mappings(text, text, text, integer, uuid)': ['app_api'],
  'admissions.request_credit_transfer(uuid, text, uuid, text, text, text, integer, text, text, uuid)':
    ['app_api'],
  'admissions.decide_credit_transfer(uuid, boolean, text, uuid)': ['app_api'],
  'admissions.credit_transfer_document_file(uuid)': ['app_api'],
  // The per-tenant daily lead limit (Milestone 1 task 23b): core answers the
  // caller's HQ permission to the lead-limit owner only; the API sets it.
  'core.caller_may_set_lead_cap(uuid)': [ADMISSIONS_LEAD_CAP_OWNER],
  'admissions.set_lead_daily_cap(uuid, integer, integer)': ['app_api'],
  // The safeguarding route (Milestone 1 task 45): core answers the caller's
  // safeguarding permission and whether a person is a current officer to the
  // safeguarding owner only, and the officer's address to the email job; the
  // privacy hold check is the safeguarding owner's; the owner-only helpers
  // and guards run as that owner; the API calls the steps and reads, the
  // worker the alert read and the idempotency purge.
  'core.caller_holds_safeguarding_permission(uuid, text)': [SAFEGUARDING_OWNER],
  'core.person_holds_safeguarding_handle(uuid)': [SAFEGUARDING_OWNER],
  'core.person_related_to_tenant(uuid, uuid)': [SAFEGUARDING_OWNER],
  'core.current_safeguarding_officers()': [SAFEGUARDING_OWNER],
  'core.safeguarding_officer_address(uuid)': ['app_worker'],
  'privacy.case_on_hold(uuid, uuid)': [SAFEGUARDING_OWNER],
  // The helpdesk's deletion guard (Milestone 1 task 55).
  'privacy.ticket_on_hold(uuid, uuid)': [HELPDESK_OWNER],
  'services.purge_expired_idempotency_keys(integer)': ['app_worker'],
  'services.guard_ticket_change()': [],
  'services.guard_case_access_change()': [],
  'services.guard_ticket_delete()': [],
  'services.guard_case_record_delete()': [],
  'services.audit_safeguarding(text, text, text, text, text, uuid, text, uuid, uuid, uuid)': [],
  'services.assert_safeguarding_caller(uuid, text)': [],
  'services.audit_reporter_event(text, text, text, text, uuid, uuid, uuid, bytea, uuid)': [],
  'services.recent_report_attempts(uuid, bytea)': [],
  'services.safeguarding_report_allowed(uuid, bytea, uuid, text, uuid)': ['app_api'],
  'services.applicant_report_tenant()': [],
  'services.my_report_tenant()': ['app_api'],
  'services.my_report_key_tenant(text)': ['app_api'],
  'services.my_own_report(uuid, bytea, uuid)': ['app_api'],
  'core.applicant_may_report()': [SAFEGUARDING_OWNER],
  'services.lead_case(uuid)': [],
  'services.officer_eligible(services.tickets, uuid, bytea, integer)': [],
  'services.case_officer_candidates(uuid)': ['app_api'],
  'services.eligible_case_officers(uuid, uuid[], bytea[], integer, uuid)': ['app_api'],
  'services.record_refused_assignment(uuid, uuid)': ['app_api'],
  'services.grant_case_access(uuid, uuid, uuid, text, text, boolean, uuid)': [],
  'services.assigned_case(uuid)': [],
  'services.report_safeguarding_concern(uuid, text, uuid, bytea, integer, bytea, bytea, uuid, uuid)':
    ['app_api'],
  'services.own_safeguarding_report(uuid, uuid, bytea, uuid)': ['app_api'],
  'services.officer_safeguarding_cases(integer, uuid, uuid)': ['app_api'],
  'services.officer_safeguarding_case(uuid, uuid)': ['app_api'],
  'services.officer_case_key(uuid)': ['app_api'],
  'services.add_safeguarding_note(uuid, bytea, uuid)': ['app_api'],
  'services.close_safeguarding_case(uuid, text, integer, uuid)': ['app_api'],
  'services.lead_safeguarding_cases(integer, uuid, uuid)': ['app_api'],
  'services.grant_safeguarding_case(uuid, uuid, text, bytea, integer, uuid)': ['app_api'],
  'services.designate_safeguarding_officers(uuid, uuid, uuid)': ['app_api'],
  'services.current_safeguarding_designation()': ['app_api'],
  'services.safeguarding_case_alert(uuid)': ['app_worker'],
  // Hardening of the safeguarding route (task 45 follow-up, 20261226300000).
  'services.safeguarding_report_precheck(uuid, bytea, uuid, text, uuid)': ['app_api'],
  'services.own_new_case(uuid, uuid, bytea)': [],
  'services.issue_report_receipt(uuid, uuid, bytea, bytea)': ['app_api'],
  'services.report_receipt_case(uuid, bytea, bytea)': ['app_api'],
  'services.guard_unverified_subject_access()': [],
  'services.guard_hardening_record_delete()': [],
  'services.blur_report_key_times()': [],
  'services.lead_case_v2(uuid)': [],
  'services.officer_eligible_v2(services.tickets, uuid, bytea, integer)': [],
  'services.case_officer_candidates_v2(uuid)': ['app_api'],
  'services.eligible_case_officers_v2(uuid, uuid[], bytea[], integer, uuid)': ['app_api'],
  'services.grant_safeguarding_case_v2(uuid, uuid, text, bytea, integer, uuid)': ['app_api'],
  'services.record_refused_assignment_v2(uuid, uuid)': ['app_api'],
  'services.lead_safeguarding_cases_v2(integer, uuid, uuid)': ['app_api'],
  'services.guard_ticket_delete_unverified()': [],
  'services.record_unverified_subject(uuid, uuid, bytea, uuid)': ['app_api'],
  'services.officer_case_unverified_subject(uuid, uuid)': ['app_api'],
  // Reports after an application closes (task 45b, 20261227600000).
  'services.applicant_report_tenant_v2()': [],
  'services.my_report_tenant_v2()': ['app_api'],
  'services.assert_safeguarding_caller_v2(uuid, text)': [],
  'services.safeguarding_report_precheck_v2(uuid, bytea, uuid, text, uuid)': ['app_api'],
  'services.report_safeguarding_concern_v2(uuid, text, uuid, bytea, integer, bytea, bytea, uuid, uuid)':
    ['app_api'],
  // A student's own report and help ticket (Milestone 2 task 2,
  // 20270102000000 to 20270102000300): sis answers the student's case
  // tenant and core the student's catalog codes to the services owners; the
  // v3/v2 copies take the student or applicant self tenant rule.
  'sis.caller_case_tenant()': [SAFEGUARDING_OWNER, HELPDESK_OWNER],
  'core.student_may_report()': [SAFEGUARDING_OWNER],
  'core.student_may_open_ticket()': [HELPDESK_OWNER],
  'core.tenant_no_longer_active(uuid)': [SIS_LINKS_OWNER],
  'services.self_report_tenant()': [],
  'services.my_report_tenant_v3()': ['app_api'],
  'services.assert_safeguarding_caller_v3(uuid, text)': [],
  'services.safeguarding_report_precheck_v3(uuid, bytea, uuid, text, uuid)': ['app_api'],
  'services.report_safeguarding_concern_v3(uuid, text, uuid, bytea, integer, bytea, bytea, uuid, uuid)':
    ['app_api'],
  'services.my_own_report_v2(uuid, bytea, uuid)': ['app_api'],
  'services.self_ticket_tenant()': [],
  'services.my_ticket_tenant_v2()': ['app_api'],
  'services.helpdesk_open_plan_v2(uuid, boolean, text, text, text, boolean, boolean, uuid)': [],
  'services.check_open_ticket_v2(uuid, boolean, text, text, text, boolean, boolean, uuid)': [
    'app_api',
  ],
  'services.open_ticket_v2(uuid, boolean, text, text, text, boolean, boolean, uuid, uuid, bytea, uuid)':
    ['app_api'],
  // The helpdesk (Milestone 1 task 55): core answers the helpdesk codes and
  // the routing questions to the helpdesk owner only; the guards, helpers
  // and the deletion guards run as that owner; the API calls the steps and
  // reads, the worker the routing of waiting sensitive cases.
  // No grant: only the helpdesk checks of its owner call it.
  'core.holds_own_tenant_permission(uuid, uuid, text)': [],
  'core.caller_holds_ticket_permission(uuid, text)': [HELPDESK_OWNER],
  'core.person_holds_ticket_manage(uuid, uuid)': [HELPDESK_OWNER],
  'core.person_holds_sensitive_case_handle(uuid)': [HELPDESK_OWNER],
  'core.current_support_specialists()': [HELPDESK_OWNER],
  'core.applicant_may_open_ticket()': [HELPDESK_OWNER],
  'core.tenant_subtree(uuid)': [HELPDESK_OWNER],
  'core.ticket_handling_tenant(uuid)': [HELPDESK_OWNER],
  'services.guard_helpdesk_ticket_change()': [],
  'services.helpdesk_sla(text, text)': [],
  'services.helpdesk_topic_valid(text, text)': [],
  'services.guard_helpdesk_ticket_delete()': [],
  'services.guard_helpdesk_record_delete()': [],
  'services.audit_helpdesk(text, text, text, text, uuid, uuid, uuid, uuid)': [],
  'services.helpdesk_lock_person(uuid)': [],
  'services.helpdesk_conflicted_person(services.tickets)': [],
  'services.helpdesk_route(services.tickets, uuid, boolean)': [],
  'services.helpdesk_holds_case(services.tickets, uuid)': [],
  'services.helpdesk_staff_ticket(uuid, uuid, boolean)': [],
  'services.helpdesk_open_plan(uuid, boolean, text, text, text, boolean, boolean, uuid)': [],
  'services.check_open_ticket(uuid, boolean, text, text, text, boolean, boolean, uuid)': [
    'app_api',
  ],
  'services.helpdesk_own_ticket(uuid, boolean)': [],
  'services.helpdesk_add_message(services.tickets, text, bytea, uuid)': [],
  'services.applicant_ticket_tenant()': [],
  'services.my_ticket_tenant()': ['app_api'],
  'services.my_ticket_key_tenant(text)': ['app_api'],
  'services.open_ticket(uuid, boolean, text, text, text, boolean, boolean, uuid, uuid, bytea, uuid)':
    ['app_api'],
  'services.my_tickets(integer, uuid, uuid)': ['app_api'],
  'services.my_ticket(uuid, uuid)': ['app_api'],
  'services.helpdesk_ticket_key(uuid, uuid, text)': ['app_api'],
  'services.add_my_ticket_message(uuid, bytea, uuid)': ['app_api'],
  'services.withdraw_my_ticket(uuid, integer, uuid)': ['app_api'],
  'services.staff_tickets(uuid, integer, uuid, uuid)': ['app_api'],
  'services.staff_ticket(uuid, uuid, uuid)': ['app_api'],
  'services.add_staff_message(uuid, uuid, bytea, uuid)': ['app_api'],
  'services.assign_ticket(uuid, uuid, uuid, integer, uuid)': ['app_api'],
  'services.refer_ticket(uuid, uuid, text, integer, uuid)': ['app_api'],
  'services.hand_over_case(uuid, uuid, uuid)': ['app_api'],
  'services.close_ticket(uuid, uuid, text, integer, uuid)': ['app_api'],
  'services.route_waiting_sensitive_cases(integer)': ['app_worker'],
  // The franchise dashboard (Milestone 1 task 34): core answers the
  // dashboard code to the helpdesk owner only; the API reads two counts.
  'core.caller_holds_dashboard_permission(uuid)': [HELPDESK_OWNER],
  'services.franchise_ticket_counts(uuid)': ['app_api'],
  // The student record (Milestone 1 task 28): the admissions facts are
  // definers of fn_admissions_offers for fn_sis_enrollment only; the
  // enrollment, the sweep and the withdrawal guard are fn_sis_enrollment's,
  // the delivering link fn_sis_links', the student person links
  // fn_core_person_links' and the own emergency contact
  // fn_core_self_profile's. The guards are trigger functions.
  'admissions.enrollment_facts(uuid)': [SIS_ENROLLMENT_OWNER],
  'admissions.enrollment_candidates(uuid, integer, timestamp with time zone)': [
    SIS_ENROLLMENT_OWNER,
  ],
  'sis.guard_program_enrollment_change()': [],
  'sis.guard_student_link_change()': [],
  'sis.open_enrollment_link(uuid, uuid)': [SIS_ENROLLMENT_OWNER],
  'sis.enroll_accepted_application(uuid, uuid, uuid)': ['app_api', 'app_worker'],
  'sis.pending_enrollments(uuid, integer, timestamp with time zone)': ['app_worker'],
  'sis.refuse_enrolled_offer_withdrawal()': [],
  'admissions.linked_persons(uuid)': [],
  'core.link_student(uuid)': ['app_api', 'app_worker'],
  'core.reconcile_student_links(integer)': ['app_worker'],
  'core.set_own_emergency_contact(bytea, integer)': ['app_api'],
  // The enrollment-on-hold alerts (owner decision 2026-12-24).
  'core.enrollment_alert_recipients(uuid)': [SIS_ENROLLMENT_OWNER],
  'sis.raise_enrollment_alert(uuid)': ['app_api', 'app_worker'],
  'sis.pending_enrollment_alerts(integer)': ['app_worker'],
  'sis.mark_enrollment_alert_published(uuid)': ['app_worker'],
  'sis.enrollment_alert(uuid)': ['app_worker'],
  // The intake-closing alerts (Milestone 1 task 28c).
  'sis.enrollment_window_closes_at(uuid)': [],
  'sis.enrollment_still_held(uuid)': [],
  'sis.raise_enrollment_window_alert(uuid)': ['app_worker'],
  'sis.pending_enrollment_window_alerts(integer)': ['app_worker'],
  'sis.mark_enrollment_window_alert_published(uuid)': ['app_worker'],
  'sis.enrollment_window_alert(uuid)': ['app_worker'],
  // The franchise exit (Milestone 1 task 51): core ends the franchise's
  // access through definers of the owners that write those rows; sis closes
  // the student links; the exit definers read the counts they check.
  'core.franchise_has_ended(uuid)': [IDENTITY_OWNER],
  'core.caller_may_exit_franchise(uuid)': [
    MEMBERSHIPS_OWNER,
    GRANTS_OWNER,
    IDENTITY_OWNER,
    SIS_LINKS_OWNER,
    FRANCHISE_EXIT_OWNER,
    'app_api',
  ],
  'core.end_franchise_memberships(uuid)': ['app_api'],
  'core.exit_tenants(uuid)': [MEMBERSHIPS_OWNER, GRANTS_OWNER, IDENTITY_OWNER, SIS_LINKS_OWNER],
  'core.franchise_exit_members(uuid)': [IDENTITY_OWNER],
  'core.tenant_under_ended_franchise(uuid)': [],
  'core.refuse_access_under_ended_franchise()': [],
  'core.franchise_live_staff(uuid)': [FRANCHISE_EXIT_OWNER],
  'core.revoke_franchise_role_grants(uuid)': ['app_api'],
  'core.revoke_franchise_tokens(uuid)': ['app_api'],
  'core.check_exit_preconditions()': [],
  'sis.open_student_link(uuid, uuid, text, text, uuid, uuid)': [],
  'sis.close_student_link(uuid, text, uuid)': [],
  'sis.end_franchise_student_links(uuid, uuid, uuid, uuid)': ['app_api'],
  // Student transfers (Milestone 1 task 30): the steps and reads for
  // app_api, the notices for the worker, the link move for its caller only;
  // the helpers, the guard and the delivering-tenant trigger run inside.
  'core.caller_holds_transfer_permission(uuid, text)': [SIS_TRANSFERS_OWNER],
  'sis.guard_transfer_change()': [],
  'sis.transfer_comment_deadline(timestamp with time zone)': [],
  'sis.serving_tenant(uuid)': [],
  'sis.transfer_step(sis.transfers, text, text, uuid)': [],
  'sis.locked_transfer(uuid)': [],
  'sis.request_transfer(uuid, uuid, uuid)': ['app_api'],
  'sis.answer_transfer(uuid, boolean, text, uuid)': ['app_api'],
  'sis.comment_on_transfer(uuid, text, uuid)': ['app_api'],
  'sis.move_transfer_links(uuid, uuid)': [SIS_TRANSFERS_OWNER],
  'sis.tenant_serves_student(uuid, uuid)': [],
  'sis.repair_transfer_links(integer)': ['app_worker'],
  'sis.transfer_completion_refusal(sis.transfers, uuid)': [],
  'sis.complete_transfer(uuid, uuid)': [],
  'sis.approve_transfer(sis.transfers, uuid, timestamp with time zone, uuid)': [],
  'sis.transfer_source(uuid, uuid, uuid)': [],
  'sis.decide_transfer(uuid, boolean, uuid, timestamp with time zone, text, uuid)': ['app_api'],
  'sis.due_transfers(timestamp with time zone, uuid, integer)': ['app_worker'],
  'sis.complete_due_transfer(uuid, uuid)': ['app_worker'],
  'sis.note_transfer_refusal(uuid)': ['app_worker'],
  'sis.current_serving_enrollment_count(uuid)': ['app_worker'],
  'sis.student_transfers(uuid, uuid)': ['app_api'],
  'sis.tenant_transfers(uuid, uuid, integer)': ['app_api'],
  'sis.transfer_gate_facts(uuid)': ['app_api'],
  'sis.transferred_away_from_caller(uuid)': ['app_api'],
  'sis.set_transfer_delivering_tenant()': [],
  'sis.pending_transfer_notices(integer)': ['app_worker'],
  // Campus-to-learning events (Milestone 2 task 16): the queue trigger runs
  // without an EXECUTE check; the worker publishes and reads the state; the
  // classroom definers apply it (the version claim only as their owner).
  'sis.queue_lms_event()': [],
  'sis.pending_lms_events(integer)': ['app_worker'],
  'sis.mark_lms_event_published(uuid, uuid)': ['app_worker'],
  'sis.course_enrollment_roster_state(uuid)': ['app_worker'],
  'sis.course_offering_lms_state(uuid)': ['app_worker'],
  'classroom.claim_projection_version(text, uuid, bigint)': [],
  'classroom.apply_roster_state(uuid, bigint, uuid, uuid, uuid, text, uuid)': ['app_worker'],
  'classroom.apply_offering_state(uuid, bigint, uuid, uuid, text)': ['app_worker'],
  'sis.mark_transfer_notice_published(uuid)': ['app_worker'],
  'sis.transfer_notice(uuid)': ['app_worker'],
  'sis.franchise_open_links(uuid)': [FRANCHISE_EXIT_OWNER],
  'franchise.exit_step_ready(uuid, text)': ['app_api'],
  'franchise.exit_case_plan(uuid)': [SIS_LINKS_OWNER],
  'franchise.exit_blockers(uuid)': ['app_api', TENANCY_OWNER],
  'franchise.check_exit_case()': [],
  // Tenant offboarding (Milestone 1 task 52, TEN-09): core decides who may
  // offboard and review, and serves the recipient's link and download; each
  // module's definer (owner fn_tenant_offboarding) revokes, disables or
  // reads for the offboarding caller only.
  'core.offboarding_franchise_of(uuid)': [IDENTITY_OWNER, MEMBERSHIPS_OWNER, 'app_api'],
  'core.caller_may_offboard_tenant(uuid)': [
    TENANCY_OWNER,
    MEMBERSHIPS_OWNER,
    OFFBOARDING_OWNER,
    PRIVACY_REQUESTS_OWNER,
    'app_api',
  ],
  'core.caller_may_review_offboarding()': ['app_api'],
  'core.offboarding_tenants(uuid)': [OFFBOARDING_OWNER, 'app_api'],
  'core.offboarding_live_access(uuid)': ['app_api'],
  'core.request_offboarding_export(uuid, text, uuid, boolean, text, text, bigint, bigint)': [
    'app_api',
  ],
  'core.offboarding_export_open_to_caller(uuid)': [],
  'core.offboarding_export_facts(uuid)': ['app_api'],
  'core.issue_offboarding_export_link(uuid, bytea)': ['app_api'],
  'core.take_offboarding_export(uuid, bytea)': ['app_api'],
  'core.guard_tenant_offboarding()': [],
  'core.guard_tenant_offboarding_evidence()': [],
  'core.guard_tenant_offboarding_package()': [],
  'core.offboarding_recipient_ok(uuid, uuid)': [IDENTITY_OWNER],
  'core.offboarding_export_lawful(uuid)': [OFFBOARDING_OWNER],
  'core.offboarding_export_details(uuid)': ['app_api'],
  'core.freeze_export_recipient()': [],
  'core.refuse_offboarded_resource()': [],
  'core.refuse_exited_checkout()': [],
  'core.offboarded_pending_tenants()': [OFFBOARDING_OWNER],
  'core.offboarding_set_of(uuid)': [OFFBOARDING_OWNER],
  'admissions.pending_offboarded_leads(integer)': ['app_worker'],
  'admissions.claim_offboarded_lead(uuid, uuid)': ['app_worker'],
  'admissions.mark_offboarded_lead_shredded(uuid, uuid)': ['app_worker'],
  'core.purge_offboarding_packages(integer)': ['app_worker'],
  'franchise.offboarding_live_domains(uuid)': ['app_api'],
  'finance.guard_provider_account_change()': [],
  'finance.disable_offboarded_accounts(uuid)': ['app_api'],
  'finance.offboarding_active_accounts(uuid)': ['app_api'],
  'finance.offboarding_open_payments(uuid)': ['app_api'],
  'finance.offboarding_export_rows(uuid, boolean)': ['app_api'],
  'privacy.tenant_on_hold(uuid)': ['app_api'],
  'admissions.offboarding_leads(uuid)': ['app_api'],
  'admissions.claim_offboarding_lead(uuid, uuid)': ['app_api'],
  'admissions.mark_offboarding_lead_shredded(uuid, uuid)': ['app_api'],
  'admissions.offboarding_lead_counts(uuid)': ['app_api'],
  'admissions.offboarding_export_rows(uuid, boolean)': ['app_api'],
  'sis.offboarding_export_rows(uuid, boolean)': ['app_api'],
  // Task 30: the export by the serving tenant (the caller switched to it).
  'sis.offboarding_export_rows_v2(uuid, boolean)': ['app_api'],
  // Course registration (Milestone 1 task 29): the registrar's definers for
  // app_api, the waitlist expiry and the enrolment count for the worker;
  // the helpers and the guards run only inside them (owner or trigger).
  'core.caller_holds_sis_permission(uuid, text)': [SIS_COURSES_OWNER],
  'sis.guard_course_enrollment_change()': [],
  'sis.guard_section_membership_change()': [],
  'sis.guard_waitlist_entry_change()': [],
  'sis.guard_hold_change()': [],
  'sis.require_registrar()': [],
  'sis.refuse_own_record(uuid)': [],
  'sis.course_session_date(uuid, text)': [],
  'sis.course_history(uuid, text, uuid, text, text, text)': [],
  'sis.course_audit(text, text, text, uuid, uuid, uuid, uuid)': [],
  'sis.offering_seats_taken(uuid, uuid)': [],
  'sis.course_of_version(uuid)': [],
  'sis.course_in_program(uuid, uuid)': [],
  'sis.earned_course_grades(uuid)': [SIS_COURSES_OWNER],
  'sis.unmet_requisite_groups(uuid, uuid, uuid)': [],
  'sis.offer_waitlist_seats(uuid, uuid)': [],
  'sis.settle_course_waitlist(uuid, uuid, uuid, uuid, uuid, uuid)': [],
  'sis.approve_enrollment_override(uuid, uuid, text, text, uuid)': ['app_api'],
  'sis.add_course_enrollment(uuid, uuid, uuid, uuid, uuid)': ['app_api'],
  'sis.end_course_enrollment(uuid, text, text, uuid)': ['app_api'],
  'sis.defer_course_enrollment(uuid, uuid, uuid, text, uuid)': ['app_api'],
  'sis.join_course_waitlist(uuid, uuid, uuid, uuid)': ['app_api'],
  'sis.withdraw_waitlist_entry(uuid, uuid)': ['app_api'],
  'sis.expire_waitlist_offers(integer)': ['app_worker'],
  'sis.place_hold(uuid, text, text, uuid)': ['app_api'],
  'sis.release_hold(uuid, text, uuid)': ['app_api'],
  'sis.student_registration(uuid)': ['app_api'],
  'sis.continuing_study_facts(uuid)': ['app_api'],
  'sis.current_enrollment_count(uuid)': ['app_worker'],
  // A student's own course changes (task 29b, owner decision 2026-12-24):
  // core's catalog check for the course owner, the owner's self check, and
  // the self steps for app_api.
  'core.student_may_change_own_enrolment()': [SIS_COURSES_OWNER],
  'sis.require_own_change()': [],
  'sis.refuse_self_change_flood()': [],
  'sis.add_own_course_enrollment(uuid, uuid, uuid, uuid, uuid)': ['app_api'],
  'sis.end_own_course_enrollment(uuid, text, uuid)': ['app_api'],
  'sis.join_own_course_waitlist(uuid, uuid, uuid, uuid)': ['app_api'],
  'sis.withdraw_own_waitlist_entry(uuid, uuid)': ['app_api'],
  // Approved transfer credit on the record (task 56's hand-over).
  'admissions.approved_transfer_credits(uuid, uuid, integer)': [SIS_COURSES_OWNER],
  'sis.copy_external_credits(uuid, uuid, integer, uuid)': [],
  'sis.record_external_credits(uuid, uuid)': ['app_api', 'app_worker'],
  'sis.sync_external_credits(uuid, integer)': ['app_worker'],
  // The student record (Milestone 1 task 67): the history and accommodation
  // definers for app_api; core's caller check, services' agreed case and
  // admissions' evidence summary for their owners only.
  'core.caller_holds_record_permission(text)': [SIS_RECORD_OWNER, SIS_ACCOMMODATIONS_OWNER],
  'services.agreed_accessibility_case(uuid)': [SIS_ACCOMMODATIONS_OWNER],
  'admissions.admission_evidence(uuid)': [SIS_RECORD_OWNER],
  'sis.academic_history(uuid, uuid)': ['app_api'],
  'sis.record_accommodation(uuid, text, uuid, bytea, timestamp with time zone, uuid)': ['app_api'],
  'sis.student_accommodations(uuid, uuid)': ['app_api'],
  // Accommodation lifecycle and privacy (Milestone 1 task 67c): privacy's
  // answers for their owners only; the changes, read and erasure steps for
  // app_api; the retention sweeps for app_worker.
  'core.caller_holds_privacy_request_permission()': [PRIVACY_REQUESTS_OWNER],
  'privacy.erasure_allows_sis(uuid, uuid)': [SIS_ACCOMMODATIONS_OWNER],
  'privacy.export_allows_sis(uuid, uuid)': [SIS_ACCOMMODATIONS_OWNER],
  'privacy.retention_on_hold(uuid, uuid[])': [SIS_ACCOMMODATIONS_OWNER],
  'privacy.erasure_started(uuid)': [SIS_ACCOMMODATIONS_OWNER],
  'privacy.retention_cutoff(text)': [SIS_ACCOMMODATIONS_OWNER, HELPDESK_OWNER],
  'sis.accommodation_for_change(uuid, uuid, uuid)': [],
  'sis.end_accommodation(uuid, uuid, uuid, text, uuid)': ['app_api'],
  'sis.replace_accommodation(uuid, uuid, uuid, text, uuid, bytea, timestamp with time zone, uuid)':
    ['app_api'],
  'sis.student_accommodations_v2(uuid, uuid)': ['app_api'],
  'sis.accommodation_hold_tenants(uuid, uuid)': [],
  'sis.erasure_accommodation_keys(uuid, uuid)': ['app_api'],
  'sis.destroy_accommodation_key(uuid, uuid, uuid)': ['app_api'],
  'sis.export_accommodations(uuid, uuid)': ['app_api'],
  'sis.guard_accommodation_insert()': [],
  'sis.retention_accommodation_keys(uuid, integer)': ['app_worker'],
  'sis.destroy_accommodation_key_for_retention(uuid)': ['app_worker'],
  'services.ticket_key_due(services.tickets, timestamp with time zone)': [],
  'services.helpdesk_ticket_held(services.tickets)': [],
  'services.guard_helpdesk_ticket_delete_v2()': [],
  'services.retention_ticket_keys(uuid, uuid, integer)': ['app_worker'],
  'services.destroy_ticket_key_for_retention(uuid, uuid)': ['app_worker'],
  // Task 67c follow-ups: privacy's and sis's answers for the helpdesk owner
  // only; the erasure of a person's ticket keys for app_api; the retention
  // v2 pair (an accessibility case kept while its accommodation applies) for
  // app_worker; the request guard's v2 copy.
  'privacy.erasure_allows_services(uuid, uuid)': [HELPDESK_OWNER],
  'privacy.person_erasure_started(uuid)': [HELPDESK_OWNER],
  'services.guard_ticket_requester_erasure()': [],
  'privacy.guard_dsr_request_change_v2()': [],
  'sis.case_accommodation_applies(uuid, uuid)': [HELPDESK_OWNER],
  'services.ticket_key_due_v2(services.tickets, timestamp with time zone)': [],
  'services.retention_ticket_keys_v2(uuid, uuid, integer)': ['app_worker'],
  'services.destroy_ticket_key_for_retention_v2(uuid, uuid)': ['app_worker'],
  'services.erasure_ticket_keys(uuid, uuid)': ['app_api'],
  'services.destroy_ticket_key_for_erasure(uuid, uuid, uuid, uuid)': ['app_api'],
  // Enrolment letters (Milestone 1 task 58): core answers the two letter
  // checks to the letter owner only; the helpers run as that owner; the
  // API calls the steps, the reads and the public verification.
  'core.student_may_request_letter()': [SIS_LETTERS_OWNER],
  'core.caller_may_approve_letters()': [SIS_LETTERS_OWNER],
  'sis.guard_enrolment_letter_change()': [],
  'sis.letter_live_facts(uuid, uuid)': [],
  'sis.letter_facts_sha256(uuid, text, text, text, integer, text, text, text, date, integer, date)':
    [],
  'sis.letter_issue_date()': [],
  'sis.letter_file_state(uuid)': [],
  'sis.letter_for_registrar(uuid, boolean)': [],
  'sis.request_enrolment_letter(uuid, text)': ['app_api'],
  'sis.my_enrolment_letters()': ['app_api'],
  'sis.own_enrolment_letter_file(uuid)': ['app_api'],
  'sis.enrolment_letter_queue(text, integer, uuid)': ['app_api'],
  'sis.enrolment_letter_for_registrar(uuid)': ['app_api'],
  'sis.issue_enrolment_letter(uuid, integer, bytea, uuid, bytea)': ['app_api'],
  'sis.reject_enrolment_letter(uuid, integer, text)': ['app_api'],
  'sis.revoke_enrolment_letter(uuid, integer, text)': ['app_api'],
  'sis.verify_enrolment_letter(bytea)': ['app_api'],
};

/**
 * Functions that this release creates in its post-deploy phase (D20), so
 * they are missing between the pre and post phases. Like `dropping` on a
 * table, an entry only relaxes the "stale" rule while the function is
 * absent; once it exists, its grants are checked as usual. Remove each entry
 * in the next release.
 */
export const POST_DEPLOY_FUNCTIONS: readonly string[] = [
  // Their bodies hold DROP TABLE, which pre-deploy files may not (task 10).
  'core.drop_published_outbox_partitions(interval, integer)',
  'core.maintain_outbox(interval)',
];
