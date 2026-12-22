// Public entry point of platform/idempotency (database design D13, SRS §19):
// executeIdempotent() for handlers, the interceptor and decorators for
// routes, and the retention purge for the worker.
export {
  executeIdempotent,
  idempotencyRequestHash,
  parseIdempotencyKey,
  IdempotencyError,
  IDEMPOTENCY_KEY_PATTERN,
  IDEMPOTENCY_KEY_SCHEMAS,
} from './idempotency.js';
export type {
  IdempotencyErrorCode,
  IdempotencyKeySchema,
  IdempotencyOptions,
  IdempotencyRequest,
  IdempotencyScope,
  IdempotentOutcome,
  IdempotentResult,
} from './idempotency.js';
export {
  CurrentIdempotencyRequest,
  Idempotent,
  IdempotencyInterceptor,
  idempotentResponse,
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENCY_REPLAYED_HEADER,
} from './idempotency.interceptor.js';
export type { IdempotentResponse } from './idempotency.interceptor.js';
export { purgeExpiredIdempotencyKeys, IDEMPOTENCY_PURGE_BATCH } from './retention.js';
