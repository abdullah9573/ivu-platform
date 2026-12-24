import type * as z from 'zod';
import { approvedDataHash } from './refdata-hash.js';
import {
  FIXTURE_SIGNATORY_PREFIX,
  REFDATA_FILES,
  type Approval,
  type RefdataFileName,
  type RefdataSet,
} from './refdata-schemas.js';

// Parsing one reference-data file set (rules 1, 2 and 4 of refdata-files.ts):
// each file against its schema, the approver records of the sensitive files
// and the fixture prefix of the signatories.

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

/** A parsed file set and the approver status of its sensitive files. */
export interface ParsedSet {
  readonly set: RefdataSet;
  readonly approvals: readonly ApprovalStatus[];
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

/** Every file of the set against its schema; undefined when any fails. */
function parseFiles(
  raw: RawRefdataFiles,
  label: string,
  problems: string[],
): RefdataSet | undefined {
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
  return { ref, roleCatalog, curriculum, compliance, privacy, financeTax, territories };
}

/** The approver records of one sensitive file: covering its data, named and four-eyed. */
function checkApprovals(
  raw: RawRefdataFiles,
  name: RefdataFileName,
  approver: Approval['approver'],
  label: string,
  problems: string[],
): ApprovalStatus {
  const content = raw[name] as Record<string, unknown>;
  const records = (content['approvals'] ?? []) as Approval[];
  const latest = records.at(-1)!;
  const dataSha256 = approvedDataHash(content);
  const covered = latest.dataSha256 === dataSha256;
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
  return { file: `${label}${name}`, dataSha256, latest, covered };
}

/**
 * Fixture sign-offs carry the fixture prefix and production ones never do,
 * so fake signatories can never pass as real ones (Decisions 25, Q-29).
 */
function checkSignatoryPrefixes(
  compliance: RefdataSet['compliance'],
  approver: Approval['approver'],
  label: string,
  problems: string[],
): void {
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
}

/**
 * Parses one file set with its approver records: `approver` is the party
 * every record must name, `label` prefixes each file name in a problem.
 * Undefined when any problem was found.
 */
export function parseSet(
  raw: RawRefdataFiles,
  approver: Approval['approver'],
  label: string,
  problems: string[],
): ParsedSet | undefined {
  const before = problems.length;
  const set = parseFiles(raw, label, problems);
  if (set === undefined) return undefined;
  const approvals: ApprovalStatus[] = [];
  for (const name of Object.keys(REFDATA_FILES) as RefdataFileName[]) {
    if (!REFDATA_FILES[name].sensitive) continue;
    approvals.push(checkApprovals(raw, name, approver, label, problems));
  }
  checkSignatoryPrefixes(set.compliance, approver, label, problems);
  if (problems.length > before) return undefined;
  return { set, approvals };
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

/** The production set with the fixture rows added to each file's lists. */
export function mergeSets(production: RefdataSet, extra: RefdataSet): RefdataSet {
  return Object.fromEntries(
    Object.entries(production).map(([key, value]) => [
      key,
      mergeFile(value as object, extra[key as keyof RefdataSet] as object),
    ]),
  ) as unknown as RefdataSet;
}
