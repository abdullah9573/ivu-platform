import type { SessionDateKind } from '@ivu/contracts';

// Rules of the academic structure that need no database (Milestone 1 task
// 22; CMS-SIS-03; data model 2.7). The database holds the rest for every
// writer (sis.guard_structure_write(), sis.check_structure_row(),
// migration 20261222130200): only HQ staff write, a session lies inside its
// parent, an intake's deadline falls before its session ends, time zones
// and languages exist.

/** Every reason a structure write is refused, with its HTTP status. */
export const STRUCTURE_ERROR_STATUS = {
  'sis.permission_denied': 403,
  'sis.row_fixed': 409,
  'sis.version_conflict': 409,
  'sis.code_taken': 409,
  'sis.timezone_unknown': 422,
  'sis.language_unknown': 422,
  'sis.session_outside_parent': 422,
  'sis.session_dates_out_of_order': 422,
  'sis.deadline_after_session': 422,
  'sis.program_version_unknown': 422,
  'sis.program_version_retired': 422,
  'sis.course_version_unknown': 422,
  'sis.course_version_retired': 422,
  'sis.reference_unknown': 422,
} as const;

/** A structure refusal code. */
export type StructureErrorCode = keyof typeof STRUCTURE_ERROR_STATUS;

/** A refused structure write; `code` is fixed and safe to return to the caller. */
export class StructureError extends Error {
  override readonly name = 'StructureError';

  constructor(readonly code: StructureErrorCode) {
    super(code);
  }
}

/** True for a known structure refusal code. */
export function isStructureErrorCode(value: string): value is StructureErrorCode {
  return Object.hasOwn(STRUCTURE_ERROR_STATUS, value);
}

/**
 * The structure refusal behind a database error, if any: the fixed code
 * that starts the message of a sis trigger (`sis.<code>: ...`). Walks the
 * `cause` chain (Drizzle wraps pg errors); never returns the database
 * message itself (threat model PG-8, API-5).
 */
export function structureErrorOf(error: unknown): StructureError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (current instanceof StructureError) return current;
    const code = /^(sis\.[a-z_]+):/.exec(current.message)?.[1];
    if (code !== undefined && isStructureErrorCode(code)) return new StructureError(code);
    current = current.cause;
  }
  return undefined;
}

/**
 * The order the key dates of a session keep (CMS-SIS-03): each pair is
 * (earlier, later). Registration closes after it opens; the add deadline
 * comes before the drop deadline, which comes before the census and the
 * withdrawal deadlines (census and withdrawal dates drive refunds and W
 * grades); grades are due before they are released, and released before
 * the award is conferred. Equal instants are allowed except for the
 * registration window, which must be open for some time.
 */
export const SESSION_DATE_ORDER: readonly {
  readonly earlier: SessionDateKind;
  readonly later: SessionDateKind;
  readonly strict: boolean;
}[] = [
  { earlier: 'registration_open', later: 'registration_close', strict: true },
  { earlier: 'add_deadline', later: 'drop_deadline', strict: false },
  { earlier: 'drop_deadline', later: 'census', strict: false },
  { earlier: 'drop_deadline', later: 'withdraw_with_w', strict: false },
  { earlier: 'withdraw_with_w', later: 'last_withdrawal', strict: false },
  { earlier: 'grades_due', later: 'grade_release', strict: false },
  { earlier: 'grade_release', later: 'conferral', strict: false },
];

/**
 * Every ordered pair the chain above implies, also through a date that is
 * not set (add before census even without a drop deadline): (earlier,
 * later, strict), strict when any step on the way is strict.
 */
export const SESSION_DATE_PAIRS: readonly {
  readonly earlier: SessionDateKind;
  readonly later: SessionDateKind;
  readonly strict: boolean;
}[] = (() => {
  const pairs = new Map<
    string,
    { earlier: SessionDateKind; later: SessionDateKind; strict: boolean }
  >();
  const walk = (from: SessionDateKind, at: SessionDateKind, strict: boolean): void => {
    for (const step of SESSION_DATE_ORDER) {
      if (step.earlier !== at) continue;
      const key = `${from}>${step.later}`;
      const isStrict = strict || step.strict;
      const known = pairs.get(key);
      if (known === undefined || (isStrict && !known.strict)) {
        pairs.set(key, { earlier: from, later: step.later, strict: isStrict });
      }
      walk(from, step.later, isStrict);
    }
  };
  for (const kind of new Set(SESSION_DATE_ORDER.map((step) => step.earlier)))
    walk(kind, kind, false);
  return [...pairs.values()];
})();

/**
 * Whether a session's key dates (kind to instant) keep their order; every
 * implied pair is checked when both dates are set, so a missing middle date
 * never lets the outer two cross (review of task 22). Used on the whole set
 * after a change, so a new date can never break an existing pair.
 */
export function sessionDatesInOrder(dates: ReadonlyMap<SessionDateKind, Date>): boolean {
  for (const { earlier, later, strict } of SESSION_DATE_PAIRS) {
    const first = dates.get(earlier);
    const second = dates.get(later);
    if (first === undefined || second === undefined) continue;
    if (strict ? first.getTime() >= second.getTime() : first.getTime() > second.getTime()) {
      return false;
    }
  }
  return true;
}

/** The fixed display order of key dates (the contract's enum order). */
export const SESSION_DATE_KINDS: readonly SessionDateKind[] = [
  'registration_open',
  'registration_close',
  'add_deadline',
  'drop_deadline',
  'census',
  'withdraw_with_w',
  'last_withdrawal',
  'grades_due',
  'grade_release',
  'conferral',
];
