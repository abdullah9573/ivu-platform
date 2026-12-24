// The refusals of student transfers (Milestone 1 task 30; OPS-06; owner
// decision 2026-12-19; migrations 20261231600200 and 20261231600300). The
// rules live in the definers (owner fn_sis_transfers): who may take each
// step, the order of the steps, the comment window and four eyes. This file
// maps their fixed codes to HTTP statuses; a database message is never
// returned (PG-8).

/** Every reason a transfer step is refused, with its HTTP status. */
export const TRANSFER_ERROR_STATUS = {
  'sis.permission_denied': 403,
  // Nobody takes a step on their own transfer (security review, task 29).
  'sis.self_approval': 403,
  // HQ's final approval is a second registrar, never the requester.
  'sis.transfer_self_approval': 403,
  'sis.transfer_not_found': 404,
  'sis.program_enrollment_not_found': 404,
  'sis.request_invalid': 422,
  'sis.transfer_target_invalid': 422,
  'sis.transfer_effective_invalid': 422,
  'sis.program_enrollment_not_active': 409,
  'sis.transfer_exists': 409,
  // Another transfer moved the program enrollment meanwhile.
  'sis.transfer_stale': 409,
  // The serving franchise holds no link (it exited; HQ teaches out).
  'sis.transfer_source_not_serving': 409,
  'sis.transfer_not_open': 409,
  'sis.transfer_not_accepted': 409,
  'sis.transfer_comment_exists': 409,
  'sis.transfer_comment_closed': 409,
  'sis.transfer_comment_window_open': 409,
  'sis.transfer_settings_missing': 409,
  'sis.transfer_immutable': 409,
  'sis.transfer_transition_invalid': 409,
  // Only a code bug reaches it: the API runs the gate before the approval.
  'sis.gate_required': 409,
  'sis.link_source_invalid': 409,
} as const;

/** A transfer refusal code. */
export type TransferErrorCode = keyof typeof TRANSFER_ERROR_STATUS;

/** True for a known transfer refusal code. */
export function isTransferErrorCode(value: string): value is TransferErrorCode {
  return Object.hasOwn(TRANSFER_ERROR_STATUS, value);
}

/**
 * The refusal code behind a database error, if any: the fixed code that
 * starts the message of a transfer definer or guard (`sis.<code>: ...`).
 * Walks the `cause` chain (Drizzle wraps pg errors); never returns the
 * database message itself (threat model PG-8, API-5).
 */
export function transferErrorOf(error: unknown): TransferErrorCode | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = /^(sis\.[a-z_]+):/.exec(current.message)?.[1];
    if (code !== undefined && isTransferErrorCode(code)) return code;
    current = current.cause;
  }
  return undefined;
}
