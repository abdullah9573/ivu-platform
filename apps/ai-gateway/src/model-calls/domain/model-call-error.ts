import { MODEL_CALL_ERROR_STATUS, type ModelCallErrorCode } from '@ivu/contracts';

/** Codes of calls that were refused before any provider call (run outcome `refused`). */
const REFUSAL_CODES: ReadonlySet<ModelCallErrorCode> = new Set([
  'agent_config_not_approved',
  'purpose_not_allowed',
  'provider_unavailable',
  'quota_exceeded',
  'quota_unavailable',
  'idempotency_replayed',
  'idempotency_in_progress',
  'idempotency_mismatch',
  'idempotency_unavailable',
]);

/**
 * A refused or failed model call, with its fixed code (the problem `code`
 * and the run's `error_code`). Never carries provider text or personal data.
 */
export class ModelCallError extends Error {
  override readonly name = 'ModelCallError';

  constructor(
    readonly code: ModelCallErrorCode,
    /** Provider attempts made before the failure (0 for a refusal). */
    readonly attempts = 0,
  ) {
    super(`model call ${code}`);
  }

  /** True when the call never reached a provider. */
  get refused(): boolean {
    return REFUSAL_CODES.has(this.code);
  }

  /** The HTTP status of the code. */
  get status(): number {
    return MODEL_CALL_ERROR_STATUS[this.code];
  }
}
