import type { CurriculumFacts } from './curriculum-references.js';
import type { ReferenceContext } from './reference-context.js';
import { LEGAL_REVIEW_AREAS, SIGNATORY_ROLES } from './refdata-schemas.js';

// The cross references of compliance.json, privacy.json, finance-tax.json
// and territories.json (rules 3 and 4 of refdata-files.ts).

type Signoffs = readonly { role: string; signatory: string }[];

/** Every role signed once, each by a different person (SRS §30, Decisions 20). */
function signedByAll(signoffs: Signoffs): boolean {
  return (
    SIGNATORY_ROLES.every((role) => signoffs.some((entry) => entry.role === role)) &&
    new Set(signoffs.map((entry) => entry.signatory)).size === SIGNATORY_ROLES.length
  );
}

/**
 * The authorization matrix (SRS §30, Decisions 20): one sign-off per role,
 * each by a different person; the database refuses these rows too
 * (migration 20261222100000).
 */
function checkSignoffs(ctx: ReferenceContext, name: string, signoffs: Signoffs): void {
  ctx.unique(
    'compliance.json',
    `${name} sign-off role`,
    signoffs.map((entry) => entry.role),
  );
  ctx.unique(
    'compliance.json',
    `${name} signatory`,
    signoffs.map((entry) => entry.signatory),
  );
}

type CountryPolicy = ReferenceContext['set']['compliance']['countryPolicies'][number];

/**
 * REG-01: no country is approved with a legal-review area missing or not
 * cleared (decision log 2026-12-20), nor without its five signatories.
 */
function checkApprovedPolicy(ctx: ReferenceContext, name: string, policy: CountryPolicy): void {
  const cleared = new Set(
    policy.legalReview.filter((entry) => entry.outcome === 'cleared').map((entry) => entry.area),
  );
  const missing = LEGAL_REVIEW_AREAS.filter((area) => !cleared.has(area));
  if (missing.length > 0) {
    ctx.problem(
      `compliance.json: ${name} is approved without a cleared legal review of ${missing.join(', ')}`,
    );
  }
  if (!signedByAll(policy.signoffs)) {
    ctx.problem(
      `compliance.json: ${name} is approved without five distinct signatories, one per role`,
    );
  }
}

function checkCountryPolicies(ctx: ReferenceContext): void {
  const { set, unique, needApproval, problem, countries } = ctx;
  unique(
    'compliance.json',
    'country policy version',
    set.compliance.countryPolicies.map((policy) => `${policy.countryCode}@${policy.versionNo}`),
  );
  for (const policy of set.compliance.countryPolicies) {
    const name = `policy ${policy.countryCode} v${policy.versionNo}`;
    if (!countries.has(policy.countryCode))
      problem(`compliance.json: policy for unknown country ${policy.countryCode}`);
    needApproval('compliance', name, policy.approval);
    checkSignoffs(ctx, name, policy.signoffs);
    unique(
      'compliance.json',
      `${name} legal-review area`,
      policy.legalReview.map((entry) => entry.area),
    );
    if (policy.launchStatus === 'approved') checkApprovedPolicy(ctx, name, policy);
  }
}

function checkProgramAuthorizations(ctx: ReferenceContext, curriculum: CurriculumFacts): void {
  const { set, needApproval, problem, countries } = ctx;
  for (const authorization of set.compliance.programAuthorizations) {
    const name = `authorization ${authorization.id}`;
    needApproval('compliance', name, authorization.approval);
    checkSignoffs(ctx, name, authorization.signoffs);
    if (!signedByAll(authorization.signoffs)) {
      problem(`compliance.json: ${name} needs five distinct signatories, one per role`);
    }
    if (!countries.has(authorization.countryCode))
      problem(`compliance.json: ${name} names an unknown country`);
    if (
      !curriculum.programVersions.has(
        `${authorization.program.code}@${authorization.program.version}`,
      )
    ) {
      problem(`compliance.json: ${name} names an unknown program version`);
    }
    if (
      authorization.validTo !== null &&
      Date.parse(authorization.validTo) <= Date.parse(authorization.validFrom)
    ) {
      problem(`compliance.json: ${name} ends before it starts`);
    }
  }
}

/** Purposes and their consent rule. Returns the purpose codes. */
function checkPurposes(ctx: ReferenceContext): Set<string> {
  const { set, unique, problem } = ctx;
  const purposes = new Set(set.privacy.purposes.map((purpose) => purpose.code));
  unique(
    'privacy.json',
    'purpose',
    set.privacy.purposes.map((purpose) => purpose.code),
  );
  unique(
    'privacy.json',
    'notice',
    set.privacy.notices.map((notice) => notice.code),
  );
  for (const purpose of set.privacy.purposes) {
    if (purpose.requiresConsent !== (purpose.legalBasis === 'consent')) {
      problem(
        `privacy.json: purpose ${purpose.code} needs consent exactly when its basis is consent`,
      );
    }
  }
  return purposes;
}

/**
 * Retention rules (task 46): one row per category, country and version;
 * permanent data is kept and only permanent data is (the database CHECK
 * too); a country rule names a known country.
 */
function checkRetentionRules(ctx: ReferenceContext): void {
  const { set, unique, problem, countries } = ctx;
  unique(
    'privacy.json',
    'retention rule version',
    set.privacy.retentionRules.map(
      (rule) => `${rule.dataCategory}/${rule.countryCode ?? '*'}/${rule.versionNo}`,
    ),
  );
  for (const rule of set.privacy.retentionRules) {
    if ((rule.keepForMonths === null) !== (rule.action === 'keep')) {
      problem(
        `privacy.json: retention rule ${rule.dataCategory} keeps data permanently exactly when its action is keep`,
      );
    }
    if (rule.countryCode !== null && !countries.has(rule.countryCode)) {
      problem(
        `privacy.json: retention rule ${rule.dataCategory} names unknown country ${rule.countryCode}`,
      );
    }
  }
}

function checkNotices(ctx: ReferenceContext, purposes: ReadonlySet<string>): void {
  const { set, problem, countries } = ctx;
  for (const notice of set.privacy.notices) {
    for (const version of notice.versions) {
      for (const code of version.purposes) {
        if (!purposes.has(code))
          problem(`privacy.json: notice ${notice.code} names unknown purpose ${code}`);
      }
      // D1: a published notice has its text; it waits in the files until then.
      if (version.status === 'published' && version.fileId === null) {
        problem(
          `privacy.json: notice ${notice.code} v${version.versionNo} is published without its text file`,
        );
      }
      // The text's hash pins what an applicant reads (checked against the file on load).
      if (version.status === 'published' && !version.textSha256) {
        problem(
          `privacy.json: notice ${notice.code} v${version.versionNo} is published without its textSha256`,
        );
      }
      if (version.countryCode !== null && !countries.has(version.countryCode)) {
        problem(`privacy.json: notice ${notice.code} names unknown country ${version.countryCode}`);
      }
    }
  }
}

function checkTaxCodes(ctx: ReferenceContext): void {
  const { set, unique, problem, countries } = ctx;
  unique(
    'finance-tax.json',
    'tax code',
    set.financeTax.taxCodes.map((tax) => `${tax.jurisdiction}:${tax.code}`),
  );
  for (const tax of set.financeTax.taxCodes) {
    if (!countries.has(tax.jurisdiction.slice(0, 2))) {
      problem(`finance-tax.json: tax code ${tax.code} names an unknown country`);
    }
    for (const rate of tax.rates) {
      if (rate.validTo !== null && rate.validTo <= rate.validFrom) {
        problem(`finance-tax.json: a rate of ${tax.code} ends before it starts`);
      }
    }
  }
}

function checkTerritories(ctx: ReferenceContext): void {
  const { set, unique, problem, countries } = ctx;
  const areas = new Map(
    set.territories.territories.map((territory) => [
      `${territory.countryCode}:${territory.areaCode}`,
      territory,
    ]),
  );
  unique(
    'territories.json',
    'area',
    set.territories.territories.map((t) => `${t.countryCode}:${t.areaCode}`),
  );
  for (const territory of set.territories.territories) {
    const name = `territory ${territory.countryCode}:${territory.areaCode}`;
    if (!countries.has(territory.countryCode))
      problem(`territories.json: ${name} names an unknown country`);
    if ((territory.parent === null) !== (territory.level === 'country')) {
      problem(`territories.json: ${name}: exactly the country has no parent`);
    }
    // The enrollment gate finds a country's root area by its code (Milestone
    // 1 task 20, franchise.agreement_refusal()): a country-wide, centre or
    // online sale needs a right on it.
    if (territory.level === 'country' && territory.areaCode !== territory.countryCode) {
      problem(`territories.json: ${name}: a country's area code is its country code`);
    }
    if (territory.parent !== null && !areas.has(`${territory.countryCode}:${territory.parent}`)) {
      problem(`territories.json: ${name} has an unknown parent`);
    }
  }
}

/** Every cross reference of the compliance, privacy, tax and territory files. */
export function checkPolicyReferences(ctx: ReferenceContext, curriculum: CurriculumFacts): void {
  checkCountryPolicies(ctx);
  checkProgramAuthorizations(ctx, curriculum);
  const purposes = checkPurposes(ctx);
  checkRetentionRules(ctx);
  checkNotices(ctx, purposes);
  checkTaxCodes(ctx);
  checkTerritories(ctx);
}
