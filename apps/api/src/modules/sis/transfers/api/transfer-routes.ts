import { type IdempotentResponse, idempotentResponse } from '../../../../platform/index.js';
import type { TransferChange } from '../application/transfer-access.js';

// Shared pieces of the student transfer routes (Milestone 1 task 30).

/** A few ids and codes (API-4). */
export const SMALL_BODY = 2 * 1024;
/** The errors of a transfer step. */
export const WRITE_ERRORS = [403, 404, 409, 422, 503] as const;

/** The idempotent answer of a step: its outcome and the transfer after it. */
export function answer<T>(change: TransferChange<T>): IdempotentResponse<T> {
  return idempotentResponse(change.outcome, change.value);
}
