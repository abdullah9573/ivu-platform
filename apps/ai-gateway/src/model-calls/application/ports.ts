import type { ModelCallPurpose, ModelMessage } from '@ivu/contracts';

// The ports of the gateway's call path (AGENTS.md section 4: every outside
// company sits behind one interface with a fake). The model provider is the
// outside company; the run store, payload store, quota counter and agent
// registry are ports too, so the call path is tested without PostgreSQL,
// S3 or Valkey.

/** A callable agent configuration version: what pins the provider and the model (AI-TEACH-01). */
export interface CallableAgentVersion {
  readonly id: string;
  /** The provider code, for example `fake` or (later) `bedrock`. */
  readonly provider: string;
  readonly modelId: string;
  /** True when the requested purpose fits the version's agent. */
  readonly purposeAllowed: boolean;
  /** The content revision, which an evaluation run records (task 18a); absent in fakes. */
  readonly contentRevision?: number;
}

/**
 * Finds a version that may be called for this purpose and tenant: an
 * approved one, or a draft or evaluated one for an evaluation run on the HQ
 * tenant (task 18a). Anything else (retired, unknown, not approved) is
 * null: the call is refused.
 */
export interface AgentConfigRegistry {
  findCallable(
    versionId: string,
    purpose: ModelCallPurpose,
    tenantId: string,
  ): Promise<CallableAgentVersion | null>;
}

/** What the gateway sends a provider: the redacted messages only. */
export interface ModelRequest {
  readonly modelId: string;
  readonly messages: readonly ModelMessage[];
  readonly maxOutputTokens: number;
  /** Aborted when the attempt's timeout runs out. */
  readonly signal: AbortSignal;
}

/** A provider's answer. */
export interface ModelResult {
  readonly text: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** What ran where, for the run record (01 §12 change 8). */
  readonly inferenceProfile: string | null;
  readonly inferenceGeo: string | null;
}

/** A model provider (the fake now; Bedrock in wave 7). */
export interface ModelProvider {
  /** The code an agent version names, for example `fake`. */
  readonly code: string;
  complete(request: ModelRequest): Promise<ModelResult>;
}

/**
 * A provider failure. Retryable ones (throttling, a dropped connection) are
 * tried again within the bounded attempts; the message is never sent on.
 */
export class ModelProviderError extends Error {
  override readonly name = 'ModelProviderError';

  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

/** Stores one run payload; the key names the tenant and the run. */
export interface PayloadStore {
  put(key: string, body: Buffer): Promise<void>;
}

/** Counters with an expiry, for the quotas (Valkey in the app, memory in tests). */
export interface QuotaCounter {
  /** Adds `amount` and returns the new total; a new key expires after `ttlMs`. */
  add(key: string, amount: number, ttlMs: number): Promise<number>;
  /** The current total, 0 when the key does not exist. */
  read(key: string): Promise<number>;
}

/** The outcome of a call as recorded. */
export type RunOutcome = 'succeeded' | 'failed' | 'refused';

/** One stored payload: its key, SHA-256 and size. */
export interface StoredPayload {
  readonly key: string;
  readonly sha256: Buffer;
  readonly bytes: number;
}

/** One ai.agent_runs row (data model 2.10). */
export interface AgentRunRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly studentId: string | null;
  readonly personId: string | null;
  readonly conversationId: string | null;
  readonly agentConfigVersionId: string;
  readonly purpose: ModelCallPurpose;
  readonly callerClientId: string;
  readonly outcome: RunOutcome;
  readonly errorCode: string | null;
  readonly provider: string | null;
  readonly modelId: string | null;
  readonly inferenceProfile: string | null;
  readonly inferenceGeo: string | null;
  readonly input: StoredPayload | null;
  readonly output: StoredPayload | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly attempts: number;
  readonly latencyMs: number;
  readonly correlationId: string;
}

/**
 * Writes run rows, append-only. The store binds the row's tenant and person
 * into the database context, so RLS refuses a row outside that scope.
 */
export interface AgentRunStore {
  record(run: AgentRunRecord): Promise<void>;
}

/** What a claim of an idempotency key found. */
export type IdempotencyClaim =
  | { readonly status: 'claimed' }
  | { readonly status: 'in_progress' }
  | { readonly status: 'replayed'; readonly runId: string }
  | { readonly status: 'mismatch' };

/**
 * Idempotency keys of model calls (AGENTS.md section 4 "retries are safe"):
 * a key is claimed before any work, marked done with its run when the call
 * succeeds, and released when it is refused or fails, so a retry after a
 * failure runs again and a retry after a success never calls the model again.
 * Keys are scoped by tenant and calling service, and expire.
 */
export interface IdempotencyStore {
  claim(scope: string, requestHash: string): Promise<IdempotencyClaim>;
  complete(scope: string, requestHash: string, runId: string): Promise<void>;
  release(scope: string): Promise<void>;
}
