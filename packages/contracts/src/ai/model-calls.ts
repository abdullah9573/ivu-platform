import * as z from 'zod';

// The AI gateway's one call path (Milestone 2 task 17; ADR-005; SRS §18,
// §19 "model gateway with timeout, version pinning, redaction and audit").
// Internal only: callers are IVU services with a Keycloak service token
// whose client is on the gateway's allow-list (the tutor runtime in the API
// worker, task 35, is the first); browsers never reach the gateway.
//
// - POST /v1/model-calls   one model call, recorded as one ai.agent_runs row.
//   Header `Idempotency-Key` is required: a retry with the same key after a
//   finished call is refused with 409 `idempotency_replayed` and never calls
//   the model again; after a refused or failed call the key may be used again.
//
// What the caller cannot choose: the provider and the model (pinned by the
// approved agent configuration version), the quotas, and the run record.
// The scope (tenant, person, student, purpose) comes only from a scope token
// the API signs per request with a key the gateway can verify but not use
// (task 18a); the gateway binds it into the database context, the quota and
// the payload keys. A student run is accepted only for the student's own
// session.

/** Lower-case UUID text, the only form the database context accepts (D21). */
const UuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/**
 * Why a model call is made. `grading` is not here: grading runs come with
 * the grading workers and their own role (data model 2.19.9).
 */
export const MODEL_CALL_PURPOSES = [
  'tutoring',
  'advising',
  'admissions_summary',
  'lesson_draft',
  'evaluation',
] as const;

/** One purpose of a model call. */
export type ModelCallPurpose = (typeof MODEL_CALL_PURPOSES)[number];

/** Purposes whose runs are about a student and must name one (DM-6, data model 2.10). */
export const STUDENT_PURPOSES: readonly ModelCallPurpose[] = ['tutoring', 'advising'];

/** Longest text of one message; a prompt is bounded so cost and logs stay bounded. */
export const MAX_MESSAGE_LENGTH = 20_000;

/** One message of the conversation sent to the model. */
export const ModelMessageSchema = z.strictObject({
  role: z.enum(['system', 'user', 'assistant']),
  content: z.string().min(1).max(MAX_MESSAGE_LENGTH),
});

/** One message. */
export type ModelMessage = z.infer<typeof ModelMessageSchema>;

/** The scope rules: a student run only in the student's own session; evaluations about no one. */
function checkScope(
  scope: { personId: string | null; studentId: string | null; purpose: ModelCallPurpose },
  ctx: z.RefinementCtx,
): void {
  if (scope.studentId !== null && scope.studentId !== scope.personId) {
    ctx.addIssue({
      code: 'custom',
      path: ['studentId'],
      message: 'a student run is accepted only in the student session itself',
    });
  }
  if (STUDENT_PURPOSES.includes(scope.purpose) && scope.studentId === null) {
    ctx.addIssue({ code: 'custom', path: ['studentId'], message: 'this purpose needs a student' });
  }
  if (scope.purpose === 'evaluation' && (scope.studentId !== null || scope.personId !== null)) {
    ctx.addIssue({
      code: 'custom',
      path: ['purpose'],
      message: 'an evaluation runs on synthetic data, about no person',
    });
  }
}

const scopeFields = {
  /** The tenant the call acts for. */
  tenantId: UuidSchema,
  /** The person whose session caused the call; null for service work. */
  personId: UuidSchema.nullable(),
  /** The student the run is about; only the student's own session (personId). */
  studentId: UuidSchema.nullable(),
  purpose: z.enum(MODEL_CALL_PURPOSES),
};

const bodyFields = {
  /** The agent configuration version that pins the provider and model. */
  agentConfigVersionId: UuidSchema,
  conversationId: UuidSchema.nullable().default(null),
  messages: z.array(ModelMessageSchema).min(1).max(50),
  /**
   * Personal values the caller knows are in the messages (a name, say),
   * removed before the provider together with the pattern matches. Never
   * stored or logged.
   */
  redactTerms: z.array(z.string().min(2).max(200)).max(50).default([]),
  maxOutputTokens: z.int().min(1).max(4096).default(1024),
};

/**
 * The verified scope of one call (Milestone 2 task 18a): the tenant,
 * person, student and purpose, taken only from the signed scope token the
 * API sends in {@link CALL_SCOPE_HEADER}, never from the body.
 */
export const CallScopeSchema = z.strictObject(scopeFields).superRefine(checkScope);

/** A verified call scope. */
export type CallScope = z.infer<typeof CallScopeSchema>;

/**
 * The header that carries the scope token: a compact JWS (EdDSA) the API
 * signs per request with its own key, `aud` `ivu-ai-gateway`, `iss`
 * `ivu-api`, at most 60 seconds valid, with the claims of
 * {@link CallScopeClaimsSchema}.
 */
export const CALL_SCOPE_HEADER = 'x-ivu-call-scope';

/** The JWS header `typ` of a scope token, so no other token can pass as one. */
export const CALL_SCOPE_TOKEN_TYPE = 'ivu-call-scope+jwt';

/**
 * The claims of the token (short names keep the header small): the scope,
 * and what binds the token to one request (commit review of task 18a): the
 * calling service's client id, the request's idempotency key and the
 * SHA-256 (base64url) of {@link canonicalJson} of the request body. The
 * gateway also accepts each token id (`jti`) once.
 */
export const CallScopeClaimsSchema = z.object({
  tid: UuidSchema,
  pid: UuidSchema.nullable(),
  sid: UuidSchema.nullable(),
  pur: z.enum(MODEL_CALL_PURPOSES),
  cli: z.string().regex(/^[a-z][a-z0-9-]{1,63}$/),
  idk: z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/),
  bsh: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

/**
 * The canonical JSON text of a request body, which the body digest of the
 * scope token covers: object keys sorted at every level, no whitespace. The
 * API hashes the body it sends, the gateway the body it parsed, so the
 * digest does not depend on key order or spacing.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** The scope token's claims. */
export type CallScopeClaims = z.infer<typeof CallScopeClaimsSchema>;

/** The body of `POST /v1/model-calls`. Strict: no scope, model or provider field. */
export const ModelCallBodySchema = z.strictObject(bodyFields);

/** A parsed body. */
export type ModelCallBody = z.infer<typeof ModelCallBodySchema>;

/** One whole call inside the gateway: the verified scope and the body. */
export const ModelCallRequestSchema = z
  .strictObject({ ...scopeFields, ...bodyFields })
  .superRefine(checkScope);

/** A parsed model call request. */
export type ModelCallRequest = z.infer<typeof ModelCallRequestSchema>;

/** The answer of a successful call (201). */
export const ModelCallResponseSchema = z.strictObject({
  /** The ai.agent_runs row of this call. */
  runId: UuidSchema,
  provider: z.string().max(32),
  modelId: z.string().max(200),
  output: z.strictObject({ text: z.string() }),
  usage: z.strictObject({
    inputTokens: z.int().min(0),
    outputTokens: z.int().min(0),
  }),
});

/** A successful call's answer. */
export type ModelCallResponse = z.infer<typeof ModelCallResponseSchema>;

/**
 * The fixed codes of a refused or failed call (problem `code`), each with
 * its HTTP status. Every one of them is also the run row's `error_code`.
 */
export const MODEL_CALL_ERROR_STATUS = {
  agent_config_not_approved: 403,
  purpose_not_allowed: 403,
  provider_unavailable: 503,
  quota_exceeded: 429,
  quota_unavailable: 503,
  provider_timeout: 504,
  provider_failed: 502,
  payload_store_failed: 503,
  /** An unexpected failure inside the gateway (the registry or another store). */
  gateway_unavailable: 503,
  /** This idempotency key already has a finished call (the answer is not stored). */
  idempotency_replayed: 409,
  /** A call with this idempotency key is still running. */
  idempotency_in_progress: 409,
  /** This idempotency key was used for a different request. */
  idempotency_mismatch: 422,
  /** The idempotency store did not answer (fails closed). */
  idempotency_unavailable: 503,
} as const;

/**
 * The `Idempotency-Key` header every call must carry (AGENTS.md section 4
 * "retries are safe"): an opaque token such as a UUID, never personal data.
 */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

/** One refusal or failure code. */
export type ModelCallErrorCode = keyof typeof MODEL_CALL_ERROR_STATUS;
