// Refusals of the royalty rules and their money rules (Milestone 2 task 20;
// FINF-02). Each code is fixed and never carries a value (a rate, an
// amount): the HTTP layer maps it to a status, and a database refusal
// becomes the code its message starts with (`finance.<code>: ...`), never
// the database message itself (threat model PG-8, API-5).

/** Every reason a royalty rule step is refused, with its HTTP status. */
export const ROYALTY_ERROR_STATUS = {
  'finance.royalty_rule_not_found': 404,
  // The agreement version is not a signed version of this franchise, or the
  // rule would start outside its term.
  'finance.royalty_agreement_invalid': 422,
  'finance.royalty_terms_invalid': 422,
  'finance.royalty_rule_backdated': 422,
  'finance.royalty_rules_hq_only': 422,
  // Two people (D16), permissions and statuses.
  'finance.royalty_rules_permission': 403,
  'finance.self_approval': 403,
  'finance.royalty_rule_pending': 409,
  'finance.royalty_rule_decided': 409,
  'finance.status_step_invalid': 409,
  'finance.immutable': 409,
  // Money rules called with impossible inputs: a bug, never a user error.
  'finance.royalty_line_invalid': 500,
  'finance.royalty_facts_invalid': 500,
} as const;

/** A royalty refusal code. */
export type RoyaltyErrorCode = keyof typeof ROYALTY_ERROR_STATUS;

/** A refused royalty step; `code` is fixed and safe to return. */
export class RoyaltyError extends Error {
  override readonly name = 'RoyaltyError';

  constructor(readonly code: RoyaltyErrorCode) {
    super(code);
  }
}

/** True for a known royalty refusal code. */
export function isRoyaltyErrorCode(value: string): value is RoyaltyErrorCode {
  return Object.hasOwn(ROYALTY_ERROR_STATUS, value);
}

/**
 * The royalty refusal behind an error, if any: a RoyaltyError, or the fixed
 * code that starts the message of a guard trigger. Walks the `cause` chain
 * (Drizzle wraps pg errors).
 */
export function royaltyErrorOf(error: unknown): RoyaltyError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (current instanceof RoyaltyError) return current;
    const code = /^(finance\.[a-z_]+):/.exec(current.message)?.[1];
    if (code !== undefined && isRoyaltyErrorCode(code)) return new RoyaltyError(code);
    current = current.cause;
  }
  return undefined;
}
