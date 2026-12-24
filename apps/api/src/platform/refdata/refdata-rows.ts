import { RefdataFileError } from './refdata-files.js';
import type { Approval, RefdataSet } from './refdata-schemas.js';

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

  // Curriculum (03 §2.5).
  const curriculum = set.curriculum;
  const approvedCurriculum = (id: string) => approvalFields(curriculum.approvals, id);
  const schemeVersionId = new Map<string, string>();
  for (const type of curriculum.creditTypes) {
    add('curriculum.credit_types', {
      code: type.code,
      label: type.label,
      source_standard: type.sourceStandard,
    });
  }
  for (const subject of curriculum.subjects ?? []) {
    add('curriculum.subjects', { code: subject.code, name: subject.name });
  }
  for (const scheme of curriculum.gradeSchemes) {
    add('curriculum.grade_schemes', { id: scheme.id, code: scheme.code, name: scheme.name });
    for (const version of scheme.versions) {
      schemeVersionId.set(`${scheme.code}@${version.versionNo}`, version.id);
      add('curriculum.grade_scheme_versions', {
        id: version.id,
        grade_scheme_id: scheme.id,
        version_no: version.versionNo,
        status: version.status,
        ...approvedCurriculum(version.approval),
      });
      version.bands.forEach((band, index) => {
        add('curriculum.grade_scheme_bands', {
          grade_scheme_version_id: version.id,
          code: band.code,
          min_percent_bp: band.minPercentBp,
          grade_points_x100: band.gradePointsX100,
          is_passing: band.isPassing,
          counts_in_gpa: band.countsInGpa,
          counts_as_attempted: band.countsAsAttempted,
          position: index + 1,
        });
      });
    }
  }
  const rulesVersionId = new Map<string, string>();
  for (const rules of curriculum.academicRules) {
    rulesVersionId.set(`${rules.code}@${rules.versionNo}`, rules.id);
    add('curriculum.academic_rules_versions', {
      id: rules.id,
      code: rules.code,
      version_no: rules.versionNo,
      gpa_method: rules.gpaMethod,
      repeat_policy: rules.repeatPolicy,
      probation_below_gpa_x100: rules.probationBelowGpaX100,
      max_course_attempts: rules.maxCourseAttempts,
      progression_rules: rules.progressionRules,
      status: rules.status,
      ...approvedCurriculum(rules.approval),
    });
  }
  const courseId = new Map(curriculum.courses.map((course) => [course.code, course.id]));
  const courseVersionId = new Map<string, string>();
  for (const course of curriculum.courses) {
    add('curriculum.courses', { id: course.id, code: course.code, title: course.title });
    for (const version of course.versions) {
      courseVersionId.set(`${course.code}@${version.versionNo}`, version.id);
      add('curriculum.course_versions', {
        id: version.id,
        course_id: course.id,
        version_no: version.versionNo,
        credits_x100: version.creditsX100,
        credit_type: version.creditType,
        grade_scheme_version_id:
          version.gradeScheme === null
            ? null
            : schemeVersionId.get(`${version.gradeScheme.code}@${version.gradeScheme.version}`)!,
        status: version.status,
        ...approvedCurriculum(version.approval),
      });
      for (const group of version.prerequisites) {
        add('curriculum.prerequisite_groups', {
          id: group.id,
          course_version_id: version.id,
          group_no: group.groupNo,
          kind: group.kind,
        });
        for (const prerequisite of group.courses) {
          add('curriculum.prerequisite_courses', {
            group_id: group.id,
            course_id: courseId.get(prerequisite.course)!,
            min_grade_code: prerequisite.minGradeCode,
          });
        }
      }
    }
  }
  const programVersionId = new Map<string, string>();
  for (const program of curriculum.programs) {
    add('curriculum.programs', {
      id: program.id,
      code: program.code,
      name: program.name,
      level: program.level,
      subject_code: program.subject ?? null,
      awarding_body: program.awardingBody,
    });
    for (const version of program.versions) {
      programVersionId.set(`${program.code}@${version.versionNo}`, version.id);
      add('curriculum.program_versions', {
        id: version.id,
        program_id: program.id,
        version_no: version.versionNo,
        status: version.status,
        total_credits_x100: version.totalCreditsX100,
        credit_type: version.creditType,
        duration_months: version.durationMonths,
        grade_scheme_version_id: schemeVersionId.get(
          `${version.gradeScheme.code}@${version.gradeScheme.version}`,
        )!,
        academic_rules_version_id: rulesVersionId.get(
          `${version.academicRules.code}@${version.academicRules.version}`,
        )!,
        effective_from: version.effectiveFrom,
        ...approvedCurriculum(version.approval),
      });
      for (const entry of version.courses) {
        add('curriculum.program_version_courses', {
          program_version_id: version.id,
          course_version_id: courseVersionId.get(`${entry.course.code}@${entry.course.version}`)!,
          kind: entry.kind,
          recommended_session_no: entry.recommendedSessionNo,
        });
      }
      // Parents before children: the foreign key is checked per row.
      const ordered = orderRequirements(version.requirements);
      for (const requirement of ordered) {
        add('curriculum.program_requirements', {
          id: requirement.id,
          program_version_id: version.id,
          parent_id: requirement.parentId,
          kind: requirement.kind,
          min_count: requirement.minCount,
          min_credits_x100: requirement.minCreditsX100,
          min_grade_code: requirement.minGradeCode,
          position: requirement.position,
        });
        for (const code of requirement.courses) {
          add('curriculum.requirement_courses', {
            requirement_id: requirement.id,
            course_id: courseId.get(code)!,
          });
        }
      }
      // The catalog facts of the version (CMS-ADM-01; task 22).
      for (const criterion of version.entryCriteria) {
        add('curriculum.program_entry_criteria', {
          program_version_id: version.id,
          position: criterion.position,
          kind: criterion.kind,
          description: criterion.description,
        });
      }
      for (const outcome of version.outcomes) {
        add('curriculum.program_outcomes', {
          program_version_id: version.id,
          code: outcome.code,
          description: outcome.description,
          position: outcome.position,
        });
      }
    }
  }

  // Eligibility rules (CMS-ADM-03; task 26), after their program versions.
  for (const rule of curriculum.eligibilityRules ?? []) {
    add('curriculum.eligibility_rule_versions', {
      id: rule.id,
      program_version_id: programVersionId.get(
        `${rule.programVersion.code}@${rule.programVersion.version}`,
      )!,
      version_no: rule.versionNo,
      status: rule.status,
      effective_from: rule.effectiveFrom,
      checks: rule.checks,
      ...approvedCurriculum(rule.approval),
    });
  }

  // Credit frameworks and equivalence mappings (HEF-02; task 56), after the
  // credit types and courses.
  const frameworkId = new Map<string, string>();
  for (const framework of curriculum.creditFrameworks ?? []) {
    frameworkId.set(`${framework.creditType}@${framework.versionNo}`, framework.id);
    add('curriculum.credit_framework_versions', {
      id: framework.id,
      credit_type: framework.creditType,
      version_no: framework.versionNo,
      status: framework.status,
      effective_from: framework.effectiveFrom,
      learning_hours_per_credit_x100: framework.learningHoursPerCreditX100,
      full_time_year_credits_x100: framework.fullTimeYearCreditsX100,
      ...approvedCurriculum(framework.approval),
    });
  }
  for (const mapping of curriculum.equivalenceMappings ?? []) {
    add('curriculum.equivalence_mappings', {
      id: mapping.id,
      source_institution: mapping.sourceInstitution,
      source_course_code: mapping.sourceCourseCode,
      source_framework_version_id: frameworkId.get(
        `${mapping.sourceFramework.creditType}@${mapping.sourceFramework.version}`,
      )!,
      min_source_credits_x100: mapping.minSourceCreditsX100,
      target_course_id: courseId.get(mapping.targetCourse)!,
      status: mapping.status,
      valid_from: mapping.validFrom,
      valid_to: mapping.validTo,
      ...approvedCurriculum(mapping.approval),
    });
  }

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
  return rows;
}

function orderRequirements<T extends { readonly id: string; readonly parentId: string | null }>(
  requirements: readonly T[],
): T[] {
  const ordered: T[] = [];
  const placed = new Set<string>();
  let pending = [...requirements];
  while (pending.length > 0) {
    const ready = pending.filter((r) => r.parentId === null || placed.has(r.parentId));
    if (ready.length === 0) {
      throw new RefdataFileError(['curriculum.json: program requirements form a cycle']);
    }
    for (const requirement of ready) {
      ordered.push(requirement);
      placed.add(requirement.id);
    }
    pending = pending.filter((r) => !placed.has(r.id));
  }
  return ordered;
}
