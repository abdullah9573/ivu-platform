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
// The scope fields (tenant, person, student) are the caller's verified
// request scope, which the gateway binds into the database context; a
// student run is accepted only for the student's own session.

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

/** The body of `POST /v1/model-calls`. Strict: an unknown key (a model id, say) is refused. */
export const ModelCallRequestSchema = z
  .strictObject({
    /** The tenant the call acts for, from the caller's verified scope. */
    tenantId: UuidSchema,
    /** The person whose session caused the call; null for service work. */
    personId: UuidSchema.nullable(),
    /** The student the run is about; only the student's own session (personId). */
    studentId: UuidSchema.nullable(),
    purpose: z.enum(MODEL_CALL_PURPOSES),
    /** The approved agent configuration version that pins the provider and model. */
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
  })
  .superRefine((request, ctx) => {
    if (request.studentId !== null && request.studentId !== request.personId) {
      ctx.addIssue({
        code: 'custom',
        path: ['studentId'],
        message: 'a student run is accepted only in the student session itself',
      });
    }
    if (STUDENT_PURPOSES.includes(request.purpose) && request.studentId === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['studentId'],
        message: 'this purpose needs a student',
      });
    }
  });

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
