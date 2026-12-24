import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as z from 'zod';
import {
  FIXTURE_SIGNATORY_PREFIX,
  LEGAL_REVIEW_AREAS,
  REFDATA_FILES,
  SIGNATORY_ROLES,
  type Approval,
  type RefdataFileName,
  type RefdataSet,
} from './refdata-schemas.js';

// Loading and checking the reviewed reference-data files (Milestone 1 task
// 1; database design D2, D23; owner decisions 2026-12-19 on Q-13 and on
// sensitive reference data). A file set is accepted only when:
//
// 1. every file matches its Zod schema (refdata-schemas.ts);
// 2. every sensitive file's last approver record covers exactly its current
//    data (SHA-256 of the canonical JSON without `approvals`): a change to a
//    permission, grantability, removability or conflict row, a curriculum
//    row or a country policy or authorization, made without adding an
//    approver record, fails here, in the unit tests and in the sync tool;
// 3. every cross reference resolves (role codes, permission codes, course
//    and program versions, countries, credit types, purposes, territories)
//    and every versioned row names an approval of its own file;
// 4. every program authorization and every approved country policy has its
//    five distinct signatories, one per role of the authorization matrix,
//    and an approved country a cleared legal review of every REG-01 area
//    (SRS §30, milestone Decisions 20; Milestone 1 task 16); fixture
//    signatories, and only they, carry the fixture prefix.
//
// The approver record does not prove that the owner approved: the owner's
// approval on the pull request does, and merging needs it. The record makes
// every change visible, names its approver and pins what was approved.

/** apps/api/refdata, from src/platform/refdata (tests) and dist/platform/refdata (the CLI). */
export const REFDATA_DIR = fileURLToPath(new URL('../../../refdata', import.meta.url));

/**
 * Fake test rows (the test country XA, example curriculum, tax codes and
 * territories): applied only to development and test databases, never in
 * production (fix round 1, D2).
 */
export const REFDATA_FIXTURES_DIR = fileURLToPath(
  new URL('../../../refdata/fixtures', import.meta.url),
);

/** A file set that breaks a rule; the message lists every problem found. */
export class RefdataFileError extends Error {
  override readonly name = 'RefdataFileError';

  constructor(readonly problems: readonly string[]) {
    super(`reference data is invalid:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
  }
}

/** JSON with object keys sorted at every level, so equal data hashes equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** SHA-256 (hex) of a string. */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The hash an approver record pins: the file's data without its approvals. */
export function approvedDataHash(content: Readonly<Record<string, unknown>>): string {
  const data: Record<string, unknown> = { ...content };
  delete data['approvals'];
  return sha256Hex(canonicalJson(data));
}

/** The status of one sensitive file's approver records. */
export interface ApprovalStatus {
  /** The file name, prefixed with `fixtures/` for a fixture file. */
  readonly file: string;
  /** Hash of the current data, for the next approver record. */
  readonly dataSha256: string;
  readonly latest: Approval;
  readonly covered: boolean;
}

/** The raw (unparsed) content of every file, by file name. */
export type RawRefdataFiles = Readonly<Record<RefdataFileName, unknown>>;

/** Reads every file of the directory as JSON (no validation yet). */
export async function readRefdataFiles(dir: string = REFDATA_DIR): Promise<RawRefdataFiles> {
  const entries = await Promise.all(
    (Object.keys(REFDATA_FILES) as RefdataFileName[]).map(async (name) => {
      const text = await readFile(join(dir, name), 'utf8');
      try {
        return [name, JSON.parse(text) as unknown] as const;
      } catch {
        throw new RefdataFileError([`${name}: not valid JSON`]);
      }
    }),
  );
  return Object.fromEntries(entries) as Record<RefdataFileName, unknown>;
}

/** A validated file set and its checksum. */
export interface LoadedRefdata {
  readonly set: RefdataSet;
  /** SHA-256 of the canonical JSON of every file: the run record's checksum. */
  readonly checksum: string;
  readonly approvals: readonly ApprovalStatus[];
  /** True when the fake test rows of fixtures/ are included. */
  readonly includesFixtures: boolean;
}

function parseFile<Name extends RefdataFileName>(
  name: Name,
  raw: unknown,
  problems: string[],
): z.infer<(typeof REFDATA_FILES)[Name]['schema']> | undefined {
  const result = REFDATA_FILES[name].schema.safeParse(raw);
  if (result.success) return result.data as z.infer<(typeof REFDATA_FILES)[Name]['schema']>;
  for (const issue of result.error.issues) {
    problems.push(`${name}: ${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`);
  }
  return undefined;
}

/** A parsed file set and the approver status of its sensitive files. */
interface ParsedSet {
  readonly set: RefdataSet;
  readonly approvals: readonly ApprovalStatus[];
}

function parseSet(
  raw: RawRefdataFiles,
  approver: Approval['approver'],
  label: string,
  problems: string[],
): ParsedSet | undefined {
  const before = problems.length;
  const tag = (name: RefdataFileName) => `${label}${name}`;
  const at = <Name extends RefdataFileName>(name: Name) => {
    const local: string[] = [];
    const parsed = parseFile(name, raw[name], local);
    problems.push(...local.map((problem) => `${label}${problem}`));
    return parsed;
  };
  const ref = at('ref.json');
  const roleCatalog = at('role-catalog.json');
  const curriculum = at('curriculum.json');
  const compliance = at('compliance.json');
  const privacy = at('privacy.json');
  const financeTax = at('finance-tax.json');
  const territories = at('territories.json');
  if (
    ref === undefined ||
    roleCatalog === undefined ||
    curriculum === undefined ||
    compliance === undefined ||
    privacy === undefined ||
    financeTax === undefined ||
    territories === undefined
  ) {
    return undefined;
  }

  const approvals: ApprovalStatus[] = [];
  for (const name of Object.keys(REFDATA_FILES) as RefdataFileName[]) {
    if (!REFDATA_FILES[name].sensitive) continue;
    const content = raw[name] as Record<string, unknown>;
    const records = (content['approvals'] ?? []) as Approval[];
    const latest = records.at(-1)!;
    const dataSha256 = approvedDataHash(content);
    const covered = latest.dataSha256 === dataSha256;
    approvals.push({ file: tag(name), dataSha256, latest, covered });
    if (!covered) {
      problems.push(
        `${label}${name}: the data changed without a new approver record (owner decision 2026-12-19): add an approvals entry with dataSha256 ${dataSha256}`,
      );
    }
    const ids = records.map((record) => record.id);
    if (new Set(ids).size !== ids.length) problems.push(`${label}${name}: approval ids repeat`);
    for (const record of records) {
      // Production files are approved by the owner only; fixture files are
      // marked as test data, so they can never pass as approved data.
      if (record.approver !== approver) {
        problems.push(`${label}${name}: approval ${record.id} must name the approver ${approver}`);
      }
      if (record.preparedBy === record.approver) {
        problems.push(
          `${label}${name}: approval ${record.id} is prepared and approved by the same party`,
        );
      }
    }
  }
  // Fixture sign-offs carry the fixture prefix and production ones never do,
  // so fake signatories can never pass as real ones (Decisions 25, Q-29).
  const signatories = [
    ...compliance.countryPolicies.flatMap((policy) => policy.signoffs),
    ...compliance.programAuthorizations.flatMap((authorization) => authorization.signoffs),
  ].map((entry) => entry.signatory);
  for (const signatory of new Set(signatories)) {
    const isFixture = signatory.startsWith(FIXTURE_SIGNATORY_PREFIX);
    if (isFixture !== (approver === 'test_fixture')) {
      problems.push(
        approver === 'test_fixture'
          ? `${label}compliance.json: fixture signatory ${signatory} must start with ${FIXTURE_SIGNATORY_PREFIX}`
          : `${label}compliance.json: signatory ${signatory} uses the fixture prefix ${FIXTURE_SIGNATORY_PREFIX}`,
      );
    }
  }
  if (problems.length > before) return undefined;
  return {
    set: { ref, roleCatalog, curriculum, compliance, privacy, financeTax, territories },
    approvals,
  };
}

/** Concatenates the arrays of two parsed files with the same shape. */
function mergeFile<T extends object>(base: T, extra: T): T {
  const merged: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(extra)) {
    const current = merged[key];
    // A list the base file leaves out (an optional one, such as the
    // curriculum subjects of task 22b) takes the extra file's rows.
    const base = current === undefined && Array.isArray(value) ? [] : current;
    merged[key] = Array.isArray(base) && Array.isArray(value) ? [...base, ...value] : base;
  }
  return merged as T;
}

/**
 * Validates a raw file set: schemas, approver records and cross references.
 * With `fixtures`, the fake test rows (apps/api/refdata/fixtures/) are added
 * to the production rows; only development and test databases get them
 * (loadRefdata checks the environment). Throws RefdataFileError with every
 * problem found.
 */
export function validateRefdata(raw: RawRefdataFiles, fixtures?: RawRefdataFiles): LoadedRefdata {
  const problems: string[] = [];
  const production = parseSet(raw, 'owner', '', problems);
  const extra =
    fixtures === undefined ? undefined : parseSet(fixtures, 'test_fixture', 'fixtures/', problems);
  if (production === undefined || (fixtures !== undefined && extra === undefined)) {
    throw new RefdataFileError(problems);
  }
  const set: RefdataSet =
    extra === undefined
      ? production.set
      : (Object.fromEntries(
          Object.entries(production.set).map(([key, value]) => [
            key,
            mergeFile(value as object, extra.set[key as keyof RefdataSet] as object),
          ]),
        ) as unknown as RefdataSet);

  checkReferences(set, problems);
  if (problems.length > 0) throw new RefdataFileError(problems);
  const files = (source: RawRefdataFiles) =>
    Object.fromEntries(
      (Object.keys(REFDATA_FILES) as RefdataFileName[]).map((name) => [name, source[name]]),
    );
  return {
    set,
    checksum: sha256Hex(
      canonicalJson(
        fixtures === undefined ? files(raw) : { production: files(raw), fixtures: files(fixtures) },
      ),
    ),
    approvals: [...production.approvals, ...(extra?.approvals ?? [])],
    includesFixtures: fixtures !== undefined,
  };
}

/** The fixture files were asked for outside development or test. */
export class RefdataFixturesRefusedError extends Error {
  override readonly name = 'RefdataFixturesRefusedError';

  constructor(nodeEnv: string) {
    super(
      `the fake test rows in apps/api/refdata/fixtures/ are applied only in development or test, not in ${nodeEnv} (D2 fix round)`,
    );
  }
}

/** Refuses the fixture rows unless the validated config says development or test. */
export function assertFixturesAllowed(nodeEnv: string): void {
  if (nodeEnv !== 'development' && nodeEnv !== 'test') {
    throw new RefdataFixturesRefusedError(nodeEnv);
  }
}

/** Options of loadRefdata. */
export interface LoadRefdataOptions {
  readonly dir?: string;
  /** Add the fake test rows; refused unless `nodeEnv` is development or test. */
  readonly fixtures?: { readonly nodeEnv: string; readonly dir?: string };
}

/** Reads and validates the files (the committed production set by default). */
export async function loadRefdata(options: LoadRefdataOptions = {}): Promise<LoadedRefdata> {
  if (options.fixtures !== undefined) assertFixturesAllowed(options.fixtures.nodeEnv);
  const raw = await readRefdataFiles(options.dir ?? REFDATA_DIR);
  const fixtures =
    options.fixtures === undefined
      ? undefined
      : await readRefdataFiles(options.fixtures.dir ?? REFDATA_FIXTURES_DIR);
  return validateRefdata(raw, fixtures);
}

function duplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return [...repeated];
}

function checkReferences(set: RefdataSet, problems: string[]): void {
  const problem = (text: string) => problems.push(text);
  const unique = (file: string, what: string, values: readonly string[]) => {
    for (const value of duplicates(values)) problem(`${file}: ${what} ${value} repeats`);
  };

  // Ids are unique across every file: the same UUID never names two rows (D23).
  const ids = [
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
  unique('refdata', 'id', ids);

  // ref.json
  const currencies = new Set(set.ref.currencies.map((currency) => currency.code));
  const countries = new Set(set.ref.countries.map((country) => country.code));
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

  // role-catalog.json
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
  const pairs: string[] = [];
  for (const conflict of catalog.conflicts) {
    const [a, b] = conflict.roles;
    if (a === b) problem(`role-catalog.json: ${a} conflicts with itself`);
    for (const code of conflict.roles) {
      if (!roles.has(code)) problem(`role-catalog.json: a conflict names unknown role ${code}`);
    }
    pairs.push([a, b].sort().join('+'));
  }
  unique('role-catalog.json', 'conflict', pairs);

  // curriculum.json
  const curriculum = set.curriculum;
  const approvalsOf = (file: string, ids: readonly string[]) =>
    new Set(ids.map((x) => `${file}:${x}`));
  const curriculumApprovals = approvalsOf(
    'curriculum',
    curriculum.approvals.map((approval) => approval.id),
  );
  const needApproval = (file: string, what: string, approval: string) => {
    const known =
      file === 'curriculum'
        ? curriculumApprovals.has(`curriculum:${approval}`)
        : set.compliance.approvals.some((record) => record.id === approval);
    if (!known) problem(`${file}.json: ${what} names unknown approval ${approval}`);
  };
  const creditTypes = new Set(curriculum.creditTypes.map((type) => type.code));
  unique(
    'curriculum.json',
    'credit type',
    curriculum.creditTypes.map((type) => type.code),
  );
  const schemeVersions = new Map<string, Set<string>>();
  for (const scheme of curriculum.gradeSchemes) {
    unique(
      'curriculum.json',
      `${scheme.code} version`,
      scheme.versions.map((v) => String(v.versionNo)),
    );
    for (const version of scheme.versions) {
      needApproval(
        'curriculum',
        `grade scheme ${scheme.code} v${version.versionNo}`,
        version.approval,
      );
      const codes = version.bands.map((band) => band.code);
      unique('curriculum.json', `${scheme.code} v${version.versionNo} band`, codes);
      schemeVersions.set(`${scheme.code}@${version.versionNo}`, new Set(codes));
    }
  }
  unique(
    'curriculum.json',
    'grade scheme',
    curriculum.gradeSchemes.map((scheme) => scheme.code),
  );
  const rulesVersions = new Set<string>();
  for (const rules of curriculum.academicRules) {
    needApproval('curriculum', `academic rules ${rules.code} v${rules.versionNo}`, rules.approval);
    rulesVersions.add(`${rules.code}@${rules.versionNo}`);
  }
  unique('curriculum.json', 'academic rules version', [
    ...curriculum.academicRules.map((r) => `${r.code}@${r.versionNo}`),
  ]);
  const courses = new Set(curriculum.courses.map((course) => course.code));
  const courseVersions = new Set<string>();
  unique(
    'curriculum.json',
    'course',
    curriculum.courses.map((course) => course.code),
  );
  for (const course of curriculum.courses) {
    unique(
      'curriculum.json',
      `${course.code} version`,
      course.versions.map((v) => String(v.versionNo)),
    );
    for (const version of course.versions) {
      const name = `course ${course.code} v${version.versionNo}`;
      courseVersions.add(`${course.code}@${version.versionNo}`);
      needApproval('curriculum', name, version.approval);
      if (!creditTypes.has(version.creditType))
        problem(`curriculum.json: ${name} names unknown credit type`);
      if (
        version.gradeScheme !== null &&
        !schemeVersions.has(`${version.gradeScheme.code}@${version.gradeScheme.version}`)
      ) {
        problem(`curriculum.json: ${name} names an unknown grade scheme version`);
      }
      unique(
        'curriculum.json',
        `${name} prerequisite group`,
        version.prerequisites.map((g) => String(g.groupNo)),
      );
      for (const group of version.prerequisites) {
        for (const prerequisite of group.courses) {
          if (!courses.has(prerequisite.course)) {
            problem(`curriculum.json: ${name} needs unknown course ${prerequisite.course}`);
          }
          if (prerequisite.course === course.code) problem(`curriculum.json: ${name} needs itself`);
        }
      }
    }
  }
  const programVersions = new Map<string, { level: string; awardingBody: string }>();
  const subjects = new Set((curriculum.subjects ?? []).map((subject) => subject.code));
  unique(
    'curriculum.json',
    'subject',
    (curriculum.subjects ?? []).map((subject) => subject.code),
  );
  unique(
    'curriculum.json',
    'program',
    curriculum.programs.map((program) => program.code),
  );
  for (const program of curriculum.programs) {
    if (program.subject !== undefined && !subjects.has(program.subject)) {
      problem(`curriculum.json: program ${program.code} names unknown subject ${program.subject}`);
    }
    unique(
      'curriculum.json',
      `${program.code} version`,
      program.versions.map((v) => String(v.versionNo)),
    );
    for (const version of program.versions) {
      const name = `program ${program.code} v${version.versionNo}`;
      programVersions.set(`${program.code}@${version.versionNo}`, program);
      needApproval('curriculum', name, version.approval);
      if (!creditTypes.has(version.creditType))
        problem(`curriculum.json: ${name} names unknown credit type`);
      if (!schemeVersions.has(`${version.gradeScheme.code}@${version.gradeScheme.version}`)) {
        problem(`curriculum.json: ${name} names an unknown grade scheme version`);
      }
      if (!rulesVersions.has(`${version.academicRules.code}@${version.academicRules.version}`)) {
        problem(`curriculum.json: ${name} names an unknown academic rules version`);
      }
      for (const entry of version.courses) {
        if (!courseVersions.has(`${entry.course.code}@${entry.course.version}`)) {
          problem(`curriculum.json: ${name} names an unknown course version ${entry.course.code}`);
        }
      }
      unique(
        'curriculum.json',
        `${name} course`,
        version.courses.map((entry) => entry.course.code),
      );
      const requirementIds = new Set(version.requirements.map((requirement) => requirement.id));
      for (const requirement of version.requirements) {
        if (requirement.parentId !== null && !requirementIds.has(requirement.parentId)) {
          problem(`curriculum.json: ${name} requirement ${requirement.id} has an unknown parent`);
        }
        for (const code of requirement.courses) {
          if (!courses.has(code))
            problem(`curriculum.json: ${name} requirement names unknown course ${code}`);
        }
      }
      unique(
        'curriculum.json',
        `${name} entry criterion position`,
        version.entryCriteria.map((criterion) => String(criterion.position)),
      );
      unique(
        'curriculum.json',
        `${name} outcome`,
        version.outcomes.map((outcome) => outcome.code),
      );
      unique(
        'curriculum.json',
        `${name} outcome position`,
        version.outcomes.map((outcome) => String(outcome.position)),
      );
    }
  }

  // Eligibility rules (task 26): each names a known program version, its
  // version numbers and check codes are unique, and it is approved.
  const rules = curriculum.eligibilityRules ?? [];
  unique(
    'curriculum.json',
    'eligibility rule version',
    rules.map(
      (rule) => `${rule.programVersion.code}@${rule.programVersion.version}#${rule.versionNo}`,
    ),
  );
  for (const rule of rules) {
    const name = `eligibility rule ${rule.programVersion.code} v${rule.programVersion.version} #${rule.versionNo}`;
    needApproval('curriculum', name, rule.approval);
    if (!programVersions.has(`${rule.programVersion.code}@${rule.programVersion.version}`)) {
      problem(`curriculum.json: ${name} names an unknown program version`);
    }
    unique(
      'curriculum.json',
      `${name} check`,
      rule.checks.map((check) => check.code),
    );
  }

  // Credit frameworks and equivalence mappings (task 56, HEF-02): each
  // framework names a known credit type, once per version; each mapping
  // names a known framework version and course, with an end after its start.
  const frameworks = curriculum.creditFrameworks ?? [];
  unique(
    'curriculum.json',
    'credit framework version',
    frameworks.map((framework) => `${framework.creditType}@${framework.versionNo}`),
  );
  const frameworkVersions = new Set<string>();
  for (const framework of frameworks) {
    const name = `credit framework ${framework.creditType} v${framework.versionNo}`;
    needApproval('curriculum', name, framework.approval);
    if (!creditTypes.has(framework.creditType)) {
      problem(`curriculum.json: ${name} names an unknown credit type`);
    }
    frameworkVersions.add(`${framework.creditType}@${framework.versionNo}`);
  }
  for (const mapping of curriculum.equivalenceMappings ?? []) {
    const name = `equivalence mapping ${mapping.id}`;
    needApproval('curriculum', name, mapping.approval);
    if (
      !frameworkVersions.has(
        `${mapping.sourceFramework.creditType}@${mapping.sourceFramework.version}`,
      )
    ) {
      problem(`curriculum.json: ${name} names an unknown credit framework version`);
    }
    if (!courses.has(mapping.targetCourse)) {
      problem(`curriculum.json: ${name} names an unknown course`);
    }
    if (mapping.validTo !== null && mapping.validTo <= mapping.validFrom) {
      problem(`curriculum.json: ${name} ends before it starts`);
    }
  }

  // compliance.json
  unique(
    'compliance.json',
    'country policy version',
    set.compliance.countryPolicies.map((policy) => `${policy.countryCode}@${policy.versionNo}`),
  );
  // The authorization matrix (SRS §30, Decisions 20): one sign-off per role,
  // each by a different person; the database refuses these rows too
  // (migration 20261222100000).
  const checkSignoffs = (
    name: string,
    signoffs: readonly { role: string; signatory: string }[],
  ) => {
    unique(
      'compliance.json',
      `${name} sign-off role`,
      signoffs.map((entry) => entry.role),
    );
    unique(
      'compliance.json',
      `${name} signatory`,
      signoffs.map((entry) => entry.signatory),
    );
  };
  const signedByAll = (signoffs: readonly { role: string; signatory: string }[]) =>
    SIGNATORY_ROLES.every((role) => signoffs.some((entry) => entry.role === role)) &&
    new Set(signoffs.map((entry) => entry.signatory)).size === SIGNATORY_ROLES.length;
  for (const policy of set.compliance.countryPolicies) {
    const name = `policy ${policy.countryCode} v${policy.versionNo}`;
    if (!countries.has(policy.countryCode))
      problem(`compliance.json: policy for unknown country ${policy.countryCode}`);
    needApproval('compliance', name, policy.approval);
    checkSignoffs(name, policy.signoffs);
    unique(
      'compliance.json',
      `${name} legal-review area`,
      policy.legalReview.map((entry) => entry.area),
    );
    if (policy.launchStatus === 'approved') {
      // REG-01: no country is approved with a legal-review area missing or
      // not cleared (decision log 2026-12-20).
      const cleared = new Set(
        policy.legalReview
          .filter((entry) => entry.outcome === 'cleared')
          .map((entry) => entry.area),
      );
      const missing = LEGAL_REVIEW_AREAS.filter((area) => !cleared.has(area));
      if (missing.length > 0) {
        problem(
          `compliance.json: ${name} is approved without a cleared legal review of ${missing.join(', ')}`,
        );
      }
      if (!signedByAll(policy.signoffs)) {
        problem(
          `compliance.json: ${name} is approved without five distinct signatories, one per role`,
        );
      }
    }
  }
  for (const authorization of set.compliance.programAuthorizations) {
    const name = `authorization ${authorization.id}`;
    needApproval('compliance', name, authorization.approval);
    checkSignoffs(name, authorization.signoffs);
    if (!signedByAll(authorization.signoffs)) {
      problem(`compliance.json: ${name} needs five distinct signatories, one per role`);
    }
    if (!countries.has(authorization.countryCode))
      problem(`compliance.json: ${name} names an unknown country`);
    if (!programVersions.has(`${authorization.program.code}@${authorization.program.version}`)) {
      problem(`compliance.json: ${name} names an unknown program version`);
    }
    if (
      authorization.validTo !== null &&
      Date.parse(authorization.validTo) <= Date.parse(authorization.validFrom)
    ) {
      problem(`compliance.json: ${name} ends before it starts`);
    }
  }

  // privacy.json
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
  // Retention rules (task 46): one row per category, country and version;
  // permanent data is kept and only permanent data is (the database CHECK
  // too); a country rule names a known country.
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
      if (version.countryCode !== null && !countries.has(version.countryCode)) {
        problem(`privacy.json: notice ${notice.code} names unknown country ${version.countryCode}`);
      }
    }
  }

  // finance-tax.json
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

  // territories.json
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
