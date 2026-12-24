import * as z from 'zod';

// The shared building blocks of the reference-data file schemas (Milestone 1
// task 1; D2, D23): identifiers, codes, labels and the approvals list of the
// sensitive files. The file schemas are in refdata-schemas.ts and
// refdata-curriculum-schema.ts.

/** A lowercase canonical UUID, as PostgreSQL prints it (fixed ids, D23). */
export const id = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'lowercase UUID');
/** A short lowercase code: role codes, reasons, purposes. */
export const code = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'lowercase code');
/** An upper-case catalog code: programs, courses, schemes. */
export const catalogCode = z.string().regex(/^[A-Z0-9][A-Z0-9_-]{0,39}$/, 'upper-case code');
/** A grade code of a grade scheme (A, B+, P, F). */
export const gradeCode = z.string().regex(/^[A-Z][A-Z0-9+-]{0,7}$/, 'grade code');
/** Shared schema part `countryCode` of the reference-data files. */
export const countryCode = z.string().regex(/^[A-Z]{2}$/, 'ISO 3166-1 alpha-2 code');
/** A subject code (curriculum.subjects, task 22b). */
export const subjectCode = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'lower-case subject code');
/** Visible text: no control characters (they hide content in reviews). */
export const label = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    // eslint-disable-next-line no-control-regex -- the check is for control characters
    .regex(/^[^\u0000-\u001f\u007f]*$/, 'no control characters');
/** Shared schema part `description` of the reference-data files. */
export const description = z.string().max(2000);
/** Shared schema part `positive` of the reference-data files. */
export const positive = z.int().min(1);
/** Shared schema part `date` of the reference-data files. */
export const date = z.iso.date();
/** Shared schema part `instant` of the reference-data files. */
export const instant = z.iso.datetime({ offset: true });
/** A JSON object read whole by its module (progression rules, AI rules). */
export const jsonObject = z.record(z.string(), z.json());

/**
 * One approver record of a sensitive file (owner decision 2026-12-19). The
 * last record's `dataSha256` must equal the hash of the file's data, so a
 * change without a new record fails CI (refdata-parse.ts).
 */
export const approvalSchema = z.strictObject({
  /** Change id, referenced by the rows the change approved. */
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'change id'),
  summary: label(500),
  /** Who prepared the change (an agent or a person's role), never the approver. */
  preparedBy: code,
  /**
   * Sensitive reference data is approved by the owner only (decision log
   * 2026-12-19); `test_fixture` marks the fake rows of fixtures/, which only
   * development and test databases get. Each set accepts only its own value.
   */
  approver: z.enum(['owner', 'test_fixture']),
  /** The pull request on which the approver approves the change. */
  pullRequest: positive,
  /** SHA-256 (hex) of the canonical JSON of the file without `approvals`. */
  dataSha256: z.string().regex(/^[0-9a-f]{64}$/, 'SHA-256 hex'),
});

/** An approver record of a sensitive file. */
export type Approval = z.infer<typeof approvalSchema>;

/** Shared schema part `approvals` of the reference-data files. */
export const approvals = z.array(approvalSchema).min(1);
/** The approval (change id) a versioned row belongs to. */
export const approvalRef = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'change id');
