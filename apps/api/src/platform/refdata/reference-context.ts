import type { RefdataSet } from './refdata-schemas.js';

// What every cross-reference check (rule 3 of refdata-files.ts) shares: the
// file set, the problem list and the small helpers that add to it.

/** The shared state of one cross-reference run. */
export interface ReferenceContext {
  readonly set: RefdataSet;
  /** Adds one problem. */
  readonly problem: (text: string) => void;
  /** Adds a problem for every value that repeats. */
  readonly unique: (file: string, what: string, values: readonly string[]) => void;
  /** Adds a problem when a versioned row names an approval its file does not have. */
  readonly needApproval: (file: string, what: string, approval: string) => void;
  /** The country codes of ref.json. */
  readonly countries: ReadonlySet<string>;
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

/** A context that adds its problems to `problems`. */
export function referenceContext(set: RefdataSet, problems: string[]): ReferenceContext {
  const problem = (text: string) => problems.push(text);
  const curriculumApprovals = new Set(
    set.curriculum.approvals.map((approval) => `curriculum:${approval.id}`),
  );
  return {
    set,
    problem,
    unique: (file, what, values) => {
      for (const value of duplicates(values)) problem(`${file}: ${what} ${value} repeats`);
    },
    needApproval: (file, what, approval) => {
      const known =
        file === 'curriculum'
          ? curriculumApprovals.has(`curriculum:${approval}`)
          : set.compliance.approvals.some((record) => record.id === approval);
      if (!known) problem(`${file}.json: ${what} names unknown approval ${approval}`);
    },
    countries: new Set(set.ref.countries.map((country) => country.code)),
  };
}
