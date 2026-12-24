import { checkCurriculumReferences } from './curriculum-references.js';
import { checkPolicyReferences } from './policy-references.js';
import { referenceContext, type ReferenceContext } from './reference-context.js';
import type { RefdataSet } from './refdata-schemas.js';

// Rule 3 of refdata-files.ts: every cross reference resolves. This file
// holds the ids, ref.json and role-catalog.json checks and runs the rest
// (curriculum-references.ts, policy-references.ts) in file order.

/** Every row id of every file. */
function allIds(set: RefdataSet): string[] {
  return [
    ...set.roleCatalog.roles.map((role) => role.id),
    ...set.curriculum.gradeSchemes.flatMap((scheme) => [
      scheme.id,
      ...scheme.versions.map((version) => version.id),
    ]),
    ...set.curriculum.academicRules.map((rules) => rules.id),
    ...set.curriculum.courses.flatMap((course) => [
      course.id,
      ...course.versions.flatMap((version) => [
        version.id,
        ...version.prerequisites.map((group) => group.id),
      ]),
    ]),
    ...set.curriculum.programs.flatMap((program) => [
      program.id,
      ...program.versions.flatMap((version) => [
        version.id,
        ...version.requirements.map((requirement) => requirement.id),
      ]),
    ]),
    ...(set.curriculum.eligibilityRules ?? []).map((rule) => rule.id),
    ...(set.curriculum.creditFrameworks ?? []).map((framework) => framework.id),
    ...(set.curriculum.equivalenceMappings ?? []).map((mapping) => mapping.id),
    ...set.compliance.countryPolicies.map((policy) => policy.id),
    ...set.compliance.programAuthorizations.map((authorization) => authorization.id),
    ...set.privacy.notices.flatMap((notice) => [
      notice.id,
      ...notice.versions.map((version) => version.id),
    ]),
    ...set.privacy.retentionRules.map((rule) => rule.id),
    ...set.financeTax.taxCodes.flatMap((tax) => [tax.id, ...tax.rates.map((rate) => rate.id)]),
    ...set.territories.territories.map((territory) => territory.id),
  ];
}

function checkRef(ctx: ReferenceContext): void {
  const { set, unique, problem } = ctx;
  const currencies = new Set(set.ref.currencies.map((currency) => currency.code));
  unique('ref.json', 'currency', [...set.ref.currencies.map((currency) => currency.code)]);
  unique('ref.json', 'country', [...set.ref.countries.map((country) => country.code)]);
  unique('ref.json', 'language', [...set.ref.languages.map((language) => language.code)]);
  unique('ref.json', 'accommodation type', [
    ...(set.ref.accommodationTypes ?? []).map((type) => type.code),
  ]);
  for (const country of set.ref.countries) {
    if (!currencies.has(country.defaultCurrency)) {
      problem(
        `ref.json: country ${country.code} names unknown currency ${country.defaultCurrency}`,
      );
    }
  }
}

function checkRoles(ctx: ReferenceContext): void {
  const { set, unique, problem } = ctx;
  const catalog = set.roleCatalog;
  const permissions = new Set(catalog.permissions.map((permission) => permission.code));
  const roles = new Set(catalog.roles.map((role) => role.code));
  unique('role-catalog.json', 'permission', [...catalog.permissions.map((p) => p.code)]);
  unique('role-catalog.json', 'role', [...catalog.roles.map((role) => role.code)]);
  for (const role of catalog.roles) {
    for (const code of role.permissions) {
      if (!permissions.has(code))
        problem(`role-catalog.json: ${role.code} holds unknown permission ${code}`);
    }
    for (const code of [...role.grants, ...role.removes]) {
      if (!roles.has(code)) problem(`role-catalog.json: ${role.code} names unknown role ${code}`);
    }
    unique('role-catalog.json', `${role.code} permission`, role.permissions);
    unique('role-catalog.json', `${role.code} grant`, role.grants);
    unique('role-catalog.json', `${role.code} removal`, role.removes);
    // The database refuses these too (core.roles checks, migration 20261221000400).
    if (role.grantNeedsSecondApprover && !role.isPrivileged) {
      problem(`role-catalog.json: ${role.code} needs a second approver but is not privileged`);
    }
  }
}

function checkConflicts(ctx: ReferenceContext): void {
  const { set, unique, problem } = ctx;
  const roles = new Set(set.roleCatalog.roles.map((role) => role.code));
  const pairs: string[] = [];
  for (const conflict of set.roleCatalog.conflicts) {
    const [a, b] = conflict.roles;
    if (a === b) problem(`role-catalog.json: ${a} conflicts with itself`);
    for (const code of conflict.roles) {
      if (!roles.has(code)) problem(`role-catalog.json: a conflict names unknown role ${code}`);
    }
    pairs.push([a, b].sort().join('+'));
  }
  unique('role-catalog.json', 'conflict', pairs);
}

/** Adds a problem for every cross reference of `set` that does not resolve. */
export function checkReferences(set: RefdataSet, problems: string[]): void {
  const ctx = referenceContext(set, problems);
  // Ids are unique across every file: the same UUID never names two rows (D23).
  ctx.unique('refdata', 'id', allIds(set));
  checkRef(ctx);
  checkRoles(ctx);
  checkConflicts(ctx);
  const curriculum = checkCurriculumReferences(ctx);
  checkPolicyReferences(ctx, curriculum);
}
