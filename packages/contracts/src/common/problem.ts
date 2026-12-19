import * as z from 'zod';

// The standard error shape of every API error (RFC 9457 problem details,
// media type `application/problem+json`; Milestone 0 task 14; threat model
// API-5, PG-8). The body carries a fixed code and the request's
// correlation ID, never SQL errors, constraint names, stack traces, the
// failing value or personal data. `errors` lists the fields of a refused
// request body or query (path and code only; no values).

/** HTTP statuses the API answers with this shape. */
export const PROBLEM_STATUSES = [400, 401, 403, 404, 409, 413, 415, 422, 429, 500, 503] as const;

/** One refused field of a request: where it is and why, never its value. */
export const ProblemFieldSchema = z.strictObject({
  /** Dotted path of the field, for example `name` or `items.0.code`; empty for the whole input. */
  path: z.string().max(200),
  /** A Zod issue code such as `unrecognized_keys`, `invalid_type` or `too_big`. */
  code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
});

/** An RFC 9457 problem details body. */
export const ProblemSchema = z.strictObject({
  /** Always `about:blank`: the status and `code` say what happened. */
  type: z.literal('about:blank'),
  /** The HTTP reason phrase, for example `Not Found`. */
  title: z.string().max(100),
  status: z.int().min(400).max(599),
  /** A fixed machine code, for example `not_found` or `idempotency.request_mismatch`. */
  code: z.string().regex(/^[a-z][a-z0-9_.]{0,99}$/),
  /** The server's correlation ID of the request (also in the `x-request-id` header). */
  correlationId: z.string().max(64),
  errors: z.array(ProblemFieldSchema).max(50).optional(),
});

/** A problem details body. */
export type Problem = z.infer<typeof ProblemSchema>;
/** One refused field. */
export type ProblemField = z.infer<typeof ProblemFieldSchema>;
