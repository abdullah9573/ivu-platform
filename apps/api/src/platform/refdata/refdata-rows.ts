import { RefdataFileError } from './refdata-files.js';
import type { Approval, RefdataSet } from './refdata-schemas.js';
import { curriculumRows } from './refdata-curriculum-rows.js';

// Turns a validated file set into the rows of every kind R table, keyed by
// the column names of refdata-tables.ts (Milestone 1 task 1). Files name
// related rows by readable codes (a role code, a course code and version);
// here they become the fixed UUIDs the database stores (D23). Territory
// closure rows are derived from the parent links.

/** A column value as the sync writes it. */
export type RefdataValue =
  | string
  | number
  | boolean
  | null
  | Readonly<Record<string, unknown>>
  | readonly Readonly<Record<string, unknown>>[];

/** One row: column name to value. */
export type RefdataRow = Readonly<Record<string, RefdataValue>>;

/** Rows per schema-qualified table name. */
export type RefdataRows = ReadonlyMap<string, readonly RefdataRow[]>;

/** The `approval_ref` stored for a change approved on a pull request. */
export function approvalReference(approval: Approval): string {
  // Fixture rows are marked as such, so they never look like approved data.
  return approval.approver === 'test_fixture' ? 'fixture' : `pr/${approval.pullRequest}`;
}

/** Sign-offs in the database's snake_case shape (migration 20261222100000). */
function signoffRows(
  signoffs: RefdataSet['compliance']['programAuthorizations'][number]['signoffs'],
): RefdataValue {
  return signoffs.map((entry) => ({
    role: entry.role,
    signatory: entry.signatory,
    signed_on: entry.signedOn,
  }));
}

/** One row added to a table, in order. */
export type AddRow = (table: string, row: RefdataRow) => void;

/** The approval columns of a reviewed row. */
export interface ApprovalFields {
  readonly approved_by: string;
  readonly approval_ref: string;
}

/** The approval columns of the record `id` among a file's approvals. */
type ApprovalFieldsOf = (records: readonly Approval[], id: string) => ApprovalFields;

/** The shared reference tables (currencies, countries, languages, accommodation types). */
function refRows(set: RefdataSet, add: AddRow): void {
  for (const currency of set.ref.currencies) {
    add('ref.currencies', {
      code: currency.code,
      name: currency.name,
      minor_unit_exponent: currency.minorUnitExponent,
    });
  }
  for (const country of set.ref.countries) {
    add('ref.countries', {
      code: country.code,
      name: country.name,
      default_currency: country.defaultCurrency,
      default_timezone: country.defaultTimezone,
    });
  }
  for (const language of set.ref.languages) {
    add('ref.languages', {
      code: language.code,
      name: language.name,
      direction: language.direction,
    });
  }
  for (const type of set.ref.accommodationTypes ?? []) {
    add('ref.accommodation_types', {
      code: type.code,
      label: type.label,
      extra_time_bp: type.extraTimeBp,
      status: type.status,
    });
  }
}

/** The role catalog (D16): permissions, roles and their conflicts. */
function roleCatalogRows(set: RefdataSet, add: AddRow): void {
  // Role catalog (D16). Conflicts are stored once per pair, lower id first.
  const catalog = set.roleCatalog;
  const roleId = new Map(catalog.roles.map((role) => [role.code, role.id]));
  for (const permission of catalog.permissions) {
    add('core.permissions', {
      code: permission.code,
      module: permission.code.split('.')[0]!,
      description: permission.description,
      is_sensitive: permission.isSensitive,
    });
  }
  for (const role of catalog.roles) {
    add('core.roles', {
      id: role.id,
      code: role.code,
      name: role.name,
      description: role.description,
      scope_level: role.scopeLevel,
      object_scope_type: role.objectScopeType,
      inherits_down: role.inheritsDown,
      allows_global_scope: role.allowsGlobalScope,
      requires_mfa: role.requiresMfa,
      is_privileged: role.isPrivileged,
      requires_approval: role.requiresApproval,
      grant_needs_second_approver: role.grantNeedsSecondApprover,
      max_grant_days: role.maxGrantDays,
      status: role.status,
    });
    for (const code of role.permissions) {
      add('core.role_permissions', { role_id: role.id, permission_code: code });
    }
    for (const code of role.grants) {
      add('core.role_grantability', {
        grantor_role_id: role.id,
        grantable_role_id: roleId.get(code)!,
      });
    }
    for (const code of role.removes) {
      add('core.role_removability', {
        remover_role_id: role.id,
        removable_role_id: roleId.get(code)!,
      });
    }
  }
  for (const conflict of catalog.conflicts) {
    const [a, b] = conflict.roles.map((code) => roleId.get(code)!).sort() as [string, string];
    add('core.role_conflicts', { role_a_id: a, role_b_id: b, reason: conflict.reason });
  }
}

/** Country policies and program authorizations (REG-01, REG-02, HEF-01). */
function complianceRows(
  set: RefdataSet,
  add: AddRow,
  approvalFields: ApprovalFieldsOf,
  programVersionId: ReadonlyMap<string, string>,
): void {
  // Compliance (REG-01, REG-02, HEF-01).
  const compliance = set.compliance;
  const approvedCompliance = (id: string) => approvalFields(compliance.approvals, id);
  for (const policy of compliance.countryPolicies) {
    add('compliance.country_policies', {
      id: policy.id,
      country_code: policy.countryCode,
      version_no: policy.versionNo,
      launch_status: policy.launchStatus,
      residency_rule: policy.residencyRule,
      ai_rules: policy.aiRules,
      guardian_consent_age: policy.guardianConsentAge,
      effective_from: policy.effectiveFrom,
      ...approvedCompliance(policy.approval),
      // Stored in the database's snake_case shape (migration 20261222100000).
      legal_review: policy.legalReview.map((entry) => ({
        area: entry.area,
        outcome: entry.outcome,
        evidence_ref: entry.evidenceRef,
        reviewed_on: entry.reviewedOn,
      })),
      signoffs: signoffRows(policy.signoffs),
    });
  }
  for (const authorization of compliance.programAuthorizations) {
    add('compliance.program_authorizations', {
      id: authorization.id,
      program_version_id: programVersionId.get(
        `${authorization.program.code}@${authorization.program.version}`,
      )!,
      country_code: authorization.countryCode,
      delivery_mode: authorization.deliveryMode,
      awarding_body: authorization.awardingBody,
      qualification_level: authorization.qualificationLevel,
      accreditation_scope: authorization.accreditationScope,
      assessment_rules: authorization.assessmentRules,
      recognition_notes: authorization.recognitionNotes,
      valid_from: authorization.validFrom,
      valid_to: authorization.validTo,
      ...approvedCompliance(authorization.approval),
      signoffs: signoffRows(authorization.signoffs),
    });
    for (const location of authorization.locations) {
      add('compliance.program_authorization_locations', {
        program_authorization_id: authorization.id,
        location_type: location.type,
        location_ref: location.ref,
      });
    }
  }
}

/** Privacy purposes, notices and retention rules (03 §2.3). */
function privacyRows(set: RefdataSet, add: AddRow): void {
  // Privacy (03 §2.3).
  for (const purpose of set.privacy.purposes) {
    add('privacy.purposes', {
      code: purpose.code,
      description: purpose.description,
      legal_basis: purpose.legalBasis,
      requires_consent: purpose.requiresConsent,
    });
  }
  for (const notice of set.privacy.notices) {
    add('privacy.notices', { id: notice.id, code: notice.code, title: notice.title });
    for (const version of notice.versions) {
      add('privacy.notice_versions', {
        id: version.id,
        notice_id: notice.id,
        version_no: version.versionNo,
        locale: version.locale,
        country_code: version.countryCode,
        file_id: version.fileId,
        effective_from: version.effectiveFrom,
        status: version.status,
      });
      for (const code of version.purposes) {
        add('privacy.notice_version_purposes', {
          notice_version_id: version.id,
          purpose_code: code,
        });
      }
    }
  }

  for (const rule of set.privacy.retentionRules) {
    add('privacy.retention_rules', {
      id: rule.id,
      data_category: rule.dataCategory,
      country_code: rule.countryCode,
      version_no: rule.versionNo,
      legal_basis: rule.legalBasis,
      keep_for_months: rule.keepForMonths,
      trigger_event: rule.triggerEvent,
      action: rule.action,
      legal_review: rule.legalReview,
      valid_from: rule.validFrom,
      status: rule.status,
    });
  }
}

/** Tax codes and their rate versions (FINF-03). */
function taxRows(set: RefdataSet, add: AddRow): void {
  // Tax (FINF-03).
  for (const tax of set.financeTax.taxCodes) {
    add('finance.tax_codes', {
      id: tax.id,
      jurisdiction: tax.jurisdiction,
      code: tax.code,
      description: tax.description,
    });
    for (const rate of tax.rates) {
      add('finance.tax_rate_versions', {
        id: rate.id,
        tax_code_id: tax.id,
        rate_bp: rate.rateBp,
        rounding_scope: rate.roundingScope,
        rounding_mode: rate.roundingMode,
        valid_from: rate.validFrom,
        valid_to: rate.validTo,
      });
    }
  }
}

/** Territories, parents first, and their closure (DB-19). */
function territoryRows(set: RefdataSet, add: AddRow): void {
  // Territories and their closure (DB-19).
  const territories = set.territories.territories;
  const byArea = new Map(territories.map((t) => [`${t.countryCode}:${t.areaCode}`, t]));
  const parentOf = (t: (typeof territories)[number]) =>
    t.parent === null ? undefined : byArea.get(`${t.countryCode}:${t.parent}`);
  const depthOf = (t: (typeof territories)[number]) => {
    let depth = 0;
    for (let parent = parentOf(t); parent !== undefined; parent = parentOf(parent)) {
      depth += 1;
      if (depth > 10) throw new RefdataFileError([`territories.json: ${t.areaCode} is in a cycle`]);
    }
    return depth;
  };
  // Parents first, so the foreign key holds row by row.
  for (const territory of [...territories].sort((a, b) => depthOf(a) - depthOf(b))) {
    add('franchise.territories', {
      id: territory.id,
      country_code: territory.countryCode,
      parent_id: parentOf(territory)?.id ?? null,
      area_code: territory.areaCode,
      level: territory.level,
      name: territory.name,
    });
  }
  for (const territory of territories) {
    let depth = 0;
    for (
      let ancestor: (typeof territories)[number] | undefined = territory;
      ancestor !== undefined;
      ancestor = parentOf(ancestor)
    ) {
      add('franchise.territory_closure', {
        ancestor_id: ancestor.id,
        descendant_id: territory.id,
        depth,
      });
      depth += 1;
    }
  }
}

/** Every table's rows from a validated file set. */
export function refdataRows(set: RefdataSet): RefdataRows {
  const rows = new Map<string, RefdataRow[]>();
  const add = (table: string, row: RefdataRow) => {
    const list = rows.get(table) ?? [];
    list.push(row);
    rows.set(table, list);
  };
  const approvalFields = (records: readonly Approval[], id: string) => {
    const approval = records.find((record) => record.id === id)!;
    return { approved_by: approval.approver, approval_ref: approvalReference(approval) };
  };
  refRows(set, add);
  roleCatalogRows(set, add);
  const { programVersionId } = curriculumRows(set, add, approvalFields);
  complianceRows(set, add, approvalFields, programVersionId);
  privacyRows(set, add);
  taxRows(set, add);
  territoryRows(set, add);
  return rows;
}
