// The kind R tables the reference-data sync writes, in write order
// (Milestone 1 task 1; database design D2, D9, D23). Every name here is a
// code constant: SQL is built only from these, never from file content.
//
// Each table names its key, the columns the files set, and which columns
// may change once a row exists, with the same rules as the database guard
// app.refuse_refdata_change() (migration 20261221000200): `free` (a label),
// `once` (NULL to a value, an end date) or `retire` (a status that may only
// become 'retired'). The sync refuses any other change before it writes;
// the trigger refuses it again in the database. `removal: 'delete'` marks
// the role-catalog junctions, the only rows a change may remove: removing a
// permission from a role is a real catalog change, and the catalog trigger
// turns it into `core.role.access_changed` (task 13).

/** A column type, used for the parameter cast and for comparing values. */
export type ColumnType =
  'text' | 'uuid' | 'smallint' | 'integer' | 'boolean' | 'date' | 'timestamptz' | 'jsonb';

/** How an existing row's column may change. */
export type ChangeRule = 'free' | 'once' | 'retire';

/** One table the sync writes. */
export interface RefdataTable {
  /** Schema-qualified name. */
  readonly table: string;
  /** The module schema: one transaction per schema (D9). */
  readonly schema: string;
  readonly columns: Readonly<Record<string, ColumnType>>;
  readonly key: readonly string[];
  readonly mutable: Readonly<Record<string, ChangeRule>>;
  readonly removal: 'never' | 'delete';
  /** Set `updated_at = now()` on update. */
  readonly touchesUpdatedAt?: boolean;
  /**
   * The approved row this row belongs to (fix round 1, B1): a child row is
   * inserted only together with a new parent, never added to a parent that
   * already exists (an approved version stays as approved). The database
   * refuses it too (a BEFORE INSERT trigger per module schema).
   */
  readonly parent?: { readonly table: string; readonly column: string };
}

const versioned = {
  status: 'retire',
} as const satisfies Record<string, ChangeRule>;

/** Every table, in insert order; deletes run in reverse order. */
export const REFDATA_TABLES: readonly RefdataTable[] = [
  {
    table: 'ref.currencies',
    schema: 'ref',
    columns: { code: 'text', name: 'text', minor_unit_exponent: 'smallint' },
    key: ['code'],
    mutable: { name: 'free' },
    removal: 'never',
  },
  {
    table: 'ref.countries',
    schema: 'ref',
    columns: { code: 'text', name: 'text', default_currency: 'text', default_timezone: 'text' },
    key: ['code'],
    mutable: { name: 'free', default_timezone: 'free' },
    removal: 'never',
  },
  {
    table: 'ref.languages',
    schema: 'ref',
    columns: { code: 'text', name: 'text', direction: 'text' },
    key: ['code'],
    mutable: { name: 'free' },
    removal: 'never',
  },
  {
    // Configurable accommodation types (Milestone 1 task 67, Decisions 46):
    // the label changes, a type only retires.
    table: 'ref.accommodation_types',
    schema: 'ref',
    columns: { code: 'text', label: 'text', extra_time_bp: 'integer', status: 'text' },
    key: ['code'],
    mutable: { label: 'free', status: 'retire' },
    removal: 'never',
  },
  {
    table: 'core.permissions',
    schema: 'core',
    columns: { code: 'text', module: 'text', description: 'text', is_sensitive: 'boolean' },
    key: ['code'],
    mutable: { description: 'free', is_sensitive: 'free' },
    removal: 'never',
  },
  {
    table: 'core.roles',
    schema: 'core',
    columns: {
      id: 'uuid',
      code: 'text',
      name: 'text',
      description: 'text',
      scope_level: 'text',
      object_scope_type: 'text',
      inherits_down: 'boolean',
      allows_global_scope: 'boolean',
      requires_mfa: 'boolean',
      is_privileged: 'boolean',
      requires_approval: 'boolean',
      grant_needs_second_approver: 'boolean',
      max_grant_days: 'integer',
      status: 'text',
    },
    key: ['id'],
    // A role's code, level and object scope were checked when its grants
    // were requested, so they never change (migration 20261221000400).
    mutable: {
      name: 'free',
      description: 'free',
      inherits_down: 'free',
      allows_global_scope: 'free',
      requires_mfa: 'free',
      is_privileged: 'free',
      requires_approval: 'free',
      grant_needs_second_approver: 'free',
      max_grant_days: 'free',
      status: 'free',
    },
    removal: 'never',
    touchesUpdatedAt: true,
  },
  {
    table: 'core.role_permissions',
    schema: 'core',
    columns: { role_id: 'uuid', permission_code: 'text' },
    key: ['role_id', 'permission_code'],
    mutable: {},
    removal: 'delete',
  },
  {
    table: 'core.role_grantability',
    schema: 'core',
    columns: { grantor_role_id: 'uuid', grantable_role_id: 'uuid' },
    key: ['grantor_role_id', 'grantable_role_id'],
    mutable: {},
    removal: 'delete',
  },
  {
    table: 'core.role_removability',
    schema: 'core',
    columns: { remover_role_id: 'uuid', removable_role_id: 'uuid' },
    key: ['remover_role_id', 'removable_role_id'],
    mutable: {},
    removal: 'delete',
  },
  {
    table: 'core.role_conflicts',
    schema: 'core',
    columns: { role_a_id: 'uuid', role_b_id: 'uuid', reason: 'text' },
    key: ['role_a_id', 'role_b_id'],
    mutable: { reason: 'free' },
    removal: 'delete',
  },
  {
    table: 'curriculum.credit_types',
    schema: 'curriculum',
    columns: { code: 'text', label: 'text', source_standard: 'text' },
    key: ['code'],
    mutable: { label: 'free', source_standard: 'free' },
    removal: 'never',
  },
  {
    table: 'curriculum.subjects',
    schema: 'curriculum',
    columns: { code: 'text', name: 'text' },
    key: ['code'],
    mutable: { name: 'free' },
    removal: 'never',
  },
  {
    table: 'curriculum.grade_schemes',
    schema: 'curriculum',
    columns: { id: 'uuid', code: 'text', name: 'text' },
    key: ['id'],
    mutable: { name: 'free' },
    removal: 'never',
  },
  {
    table: 'curriculum.grade_scheme_versions',
    schema: 'curriculum',
    columns: {
      id: 'uuid',
      grade_scheme_id: 'uuid',
      version_no: 'integer',
      status: 'text',
      approved_by: 'text',
      approval_ref: 'text',
    },
    key: ['id'],
    mutable: versioned,
    removal: 'never',
  },
  {
    table: 'curriculum.grade_scheme_bands',
    schema: 'curriculum',
    columns: {
      grade_scheme_version_id: 'uuid',
      code: 'text',
      min_percent_bp: 'integer',
      grade_points_x100: 'integer',
      is_passing: 'boolean',
      counts_in_gpa: 'boolean',
      counts_as_attempted: 'boolean',
      position: 'integer',
    },
    key: ['grade_scheme_version_id', 'code'],
    mutable: {},
    removal: 'never',
    parent: { table: 'curriculum.grade_scheme_versions', column: 'grade_scheme_version_id' },
  },
  {
    table: 'curriculum.academic_rules_versions',
    schema: 'curriculum',
    columns: {
      id: 'uuid',
      code: 'text',
      version_no: 'integer',
      gpa_method: 'text',
      repeat_policy: 'text',
      probation_below_gpa_x100: 'integer',
      max_course_attempts: 'integer',
      progression_rules: 'jsonb',
      status: 'text',
      approved_by: 'text',
      approval_ref: 'text',
    },
    key: ['id'],
    mutable: versioned,
    removal: 'never',
  },
  {
    table: 'curriculum.courses',
    schema: 'curriculum',
    columns: { id: 'uuid', code: 'text', title: 'text' },
    key: ['id'],
    mutable: { title: 'free' },
    removal: 'never',
  },
  {
    table: 'curriculum.course_versions',
    schema: 'curriculum',
    columns: {
      id: 'uuid',
      course_id: 'uuid',
      version_no: 'integer',
      credits_x100: 'integer',
      credit_type: 'text',
      grade_scheme_version_id: 'uuid',
      status: 'text',
      approved_by: 'text',
      approval_ref: 'text',
    },
    key: ['id'],
    mutable: versioned,
    removal: 'never',
  },
  {
    table: 'curriculum.prerequisite_groups',
    schema: 'curriculum',
    columns: { id: 'uuid', course_version_id: 'uuid', group_no: 'integer', kind: 'text' },
    key: ['id'],
    mutable: {},
    removal: 'never',
    parent: { table: 'curriculum.course_versions', column: 'course_version_id' },
  },
  {
    table: 'curriculum.prerequisite_courses',
    schema: 'curriculum',
    columns: { group_id: 'uuid', course_id: 'uuid', min_grade_code: 'text' },
    key: ['group_id', 'course_id'],
    mutable: {},
    removal: 'never',
    parent: { table: 'curriculum.prerequisite_groups', column: 'group_id' },
  },
  {
    table: 'curriculum.programs',
    schema: 'curriculum',
    columns: {
      id: 'uuid',
      code: 'text',
      name: 'text',
      level: 'text',
      subject_code: 'text',
      awarding_body: 'text',
    },
    key: ['id'],
    // The subject is set once (task 22b, migration 20261222160040).
    mutable: { name: 'free', subject_code: 'once' },
    removal: 'never',
  },
  {
    table: 'curriculum.program_versions',
    schema: 'curriculum',
    columns: {
      id: 'uuid',
      program_id: 'uuid',
      version_no: 'integer',
      status: 'text',
      total_credits_x100: 'integer',
      credit_type: 'text',
      duration_months: 'integer',
      grade_scheme_version_id: 'uuid',
      academic_rules_version_id: 'uuid',
      effective_from: 'date',
      approved_by: 'text',
      approval_ref: 'text',
    },
    key: ['id'],
    mutable: versioned,
    removal: 'never',
  },
  {
    // Eligibility rules (Milestone 1 task 26): versioned on their own, not a
    // child of the program version (a new rule version may follow it).
    table: 'curriculum.eligibility_rule_versions',
    schema: 'curriculum',
    columns: {
      id: 'uuid',
      program_version_id: 'uuid',
      version_no: 'integer',
      status: 'text',
      effective_from: 'date',
      checks: 'jsonb',
      approved_by: 'text',
      approval_ref: 'text',
    },
    key: ['id'],
    mutable: versioned,
    removal: 'never',
  },
  {
    // Versioned credit frameworks (Milestone 1 task 56, HEF-02).
    table: 'curriculum.credit_framework_versions',
    schema: 'curriculum',
    columns: {
      id: 'uuid',
      credit_type: 'text',
      version_no: 'integer',
      status: 'text',
      effective_from: 'date',
      learning_hours_per_credit_x100: 'integer',
      full_time_year_credits_x100: 'integer',
      approved_by: 'text',
      approval_ref: 'text',
    },
    key: ['id'],
    mutable: versioned,
    removal: 'never',
  },
  {
    // Approved equivalence mappings (Milestone 1 task 56, HEF-02): they
    // retire or end once, never change.
    table: 'curriculum.equivalence_mappings',
    schema: 'curriculum',
    columns: {
      id: 'uuid',
      source_institution: 'text',
      source_course_code: 'text',
      source_framework_version_id: 'uuid',
      min_source_credits_x100: 'integer',
      target_course_id: 'uuid',
      status: 'text',
      valid_from: 'date',
      valid_to: 'date',
      approved_by: 'text',
      approval_ref: 'text',
    },
    key: ['id'],
    mutable: { status: 'retire', valid_to: 'once' },
    removal: 'never',
  },
  {
    table: 'curriculum.program_version_courses',
    schema: 'curriculum',
    columns: {
      program_version_id: 'uuid',
      course_version_id: 'uuid',
      kind: 'text',
      recommended_session_no: 'integer',
    },
    key: ['program_version_id', 'course_version_id'],
    mutable: {},
    removal: 'never',
    parent: { table: 'curriculum.program_versions', column: 'program_version_id' },
  },
  {
    table: 'curriculum.program_requirements',
    schema: 'curriculum',
    columns: {
      id: 'uuid',
      program_version_id: 'uuid',
      parent_id: 'uuid',
      kind: 'text',
      min_count: 'integer',
      min_credits_x100: 'integer',
      min_grade_code: 'text',
      position: 'integer',
    },
    key: ['id'],
    mutable: {},
    removal: 'never',
    parent: { table: 'curriculum.program_versions', column: 'program_version_id' },
  },
  {
    table: 'curriculum.program_entry_criteria',
    schema: 'curriculum',
    columns: { program_version_id: 'uuid', position: 'integer', kind: 'text', description: 'text' },
    key: ['program_version_id', 'position'],
    mutable: {},
    removal: 'never',
    parent: { table: 'curriculum.program_versions', column: 'program_version_id' },
  },
  {
    table: 'curriculum.program_outcomes',
    schema: 'curriculum',
    columns: { program_version_id: 'uuid', code: 'text', description: 'text', position: 'integer' },
    key: ['program_version_id', 'code'],
    mutable: {},
    removal: 'never',
    parent: { table: 'curriculum.program_versions', column: 'program_version_id' },
  },
  {
    table: 'curriculum.requirement_courses',
    schema: 'curriculum',
    columns: { requirement_id: 'uuid', course_id: 'uuid' },
    key: ['requirement_id', 'course_id'],
    mutable: {},
    removal: 'never',
    parent: { table: 'curriculum.program_requirements', column: 'requirement_id' },
  },
  {
    table: 'compliance.country_policies',
    schema: 'compliance',
    columns: {
      id: 'uuid',
      country_code: 'text',
      version_no: 'integer',
      launch_status: 'text',
      residency_rule: 'text',
      ai_rules: 'jsonb',
      guardian_consent_age: 'smallint',
      effective_from: 'date',
      approved_by: 'text',
      approval_ref: 'text',
      legal_review: 'jsonb',
      signoffs: 'jsonb',
    },
    key: ['id'],
    // A policy change is a new version (REG-01).
    mutable: {},
    removal: 'never',
  },
  {
    table: 'compliance.program_authorizations',
    schema: 'compliance',
    columns: {
      id: 'uuid',
      program_version_id: 'uuid',
      country_code: 'text',
      delivery_mode: 'text',
      awarding_body: 'text',
      qualification_level: 'text',
      accreditation_scope: 'text',
      assessment_rules: 'text',
      recognition_notes: 'text',
      valid_from: 'timestamptz',
      valid_to: 'timestamptz',
      approved_by: 'text',
      approval_ref: 'text',
      signoffs: 'jsonb',
    },
    key: ['id'],
    mutable: { valid_to: 'once' },
    removal: 'never',
  },
  {
    table: 'compliance.program_authorization_locations',
    schema: 'compliance',
    columns: { program_authorization_id: 'uuid', location_type: 'text', location_ref: 'text' },
    key: ['program_authorization_id', 'location_type', 'location_ref'],
    mutable: {},
    removal: 'never',
    parent: { table: 'compliance.program_authorizations', column: 'program_authorization_id' },
  },
  {
    table: 'privacy.purposes',
    schema: 'privacy',
    columns: {
      code: 'text',
      description: 'text',
      legal_basis: 'text',
      requires_consent: 'boolean',
    },
    key: ['code'],
    mutable: { description: 'free' },
    removal: 'never',
  },
  {
    table: 'privacy.notices',
    schema: 'privacy',
    columns: { id: 'uuid', code: 'text', title: 'text' },
    key: ['id'],
    mutable: { title: 'free' },
    removal: 'never',
  },
  {
    table: 'privacy.notice_versions',
    schema: 'privacy',
    columns: {
      id: 'uuid',
      notice_id: 'uuid',
      version_no: 'integer',
      locale: 'text',
      country_code: 'text',
      file_id: 'uuid',
      effective_from: 'date',
      status: 'text',
    },
    key: ['id'],
    mutable: versioned,
    removal: 'never',
  },
  {
    table: 'privacy.notice_version_purposes',
    schema: 'privacy',
    columns: { notice_version_id: 'uuid', purpose_code: 'text' },
    key: ['notice_version_id', 'purpose_code'],
    mutable: {},
    removal: 'never',
    parent: { table: 'privacy.notice_versions', column: 'notice_version_id' },
  },
  {
    table: 'privacy.retention_rules',
    schema: 'privacy',
    columns: {
      id: 'uuid',
      data_category: 'text',
      country_code: 'text',
      version_no: 'integer',
      legal_basis: 'text',
      keep_for_months: 'integer',
      trigger_event: 'text',
      action: 'text',
      legal_review: 'text',
      valid_from: 'date',
      status: 'text',
    },
    key: ['id'],
    mutable: versioned,
    removal: 'never',
  },
  {
    table: 'finance.tax_codes',
    schema: 'finance',
    columns: { id: 'uuid', jurisdiction: 'text', code: 'text', description: 'text' },
    key: ['id'],
    mutable: { description: 'free' },
    removal: 'never',
  },
  {
    table: 'finance.tax_rate_versions',
    schema: 'finance',
    columns: {
      id: 'uuid',
      tax_code_id: 'uuid',
      rate_bp: 'integer',
      rounding_scope: 'text',
      rounding_mode: 'text',
      valid_from: 'date',
      valid_to: 'date',
    },
    key: ['id'],
    mutable: { valid_to: 'once' },
    removal: 'never',
  },
  {
    table: 'franchise.territories',
    schema: 'franchise',
    columns: {
      id: 'uuid',
      country_code: 'text',
      parent_id: 'uuid',
      area_code: 'text',
      level: 'text',
      name: 'text',
    },
    key: ['id'],
    mutable: { name: 'free' },
    removal: 'never',
  },
  {
    table: 'franchise.territory_closure',
    schema: 'franchise',
    columns: { ancestor_id: 'uuid', descendant_id: 'uuid', depth: 'integer' },
    key: ['ancestor_id', 'descendant_id'],
    mutable: {},
    removal: 'never',
    parent: { table: 'franchise.territories', column: 'descendant_id' },
  },
];

/** The module schemas in apply order: one transaction each (D9). */
export const REFDATA_SCHEMAS: readonly string[] = [
  ...new Set(REFDATA_TABLES.map((table) => table.schema)),
];
