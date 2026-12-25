import { createHash } from 'node:crypto';
import type { ModelCallRequest, ModelCallResponse } from '@ivu/contracts';
import { ModelCallError } from '../domain/model-call-error.js';
import { callProvider, type ProviderCallPolicy } from '../domain/provider-call.js';
import { redactMessages } from '../domain/redaction.js';
import { estimatePromptTokens, type TenantQuota } from '../domain/tenant-quota.js';
import { createUuidV7 } from '../../shared/uuidv7.js';
import type {
  AgentConfigRegistry,
  AgentRunStore,
  CallableAgentVersion,
  IdempotencyStore,
  ModelProvider,
  ModelResult,
  PayloadStore,
  StoredPayload,
} from './ports.js';
import {
  buildRunRecord,
  newProgress,
  type RunProgress,
  type VerifiedCaller,
} from './run-record.js';

export type { VerifiedCaller } from './run-record.js';

// The gateway's one call path (Milestone 2 task 17; ADR-005; SRS §18, §19):
//   1. the idempotency key is claimed, so a retry never calls the model
//      twice (AGENTS.md section 4 "retries are safe");
//   2. the agent configuration version must be approved and allow the
//      purpose; it pins the provider and the model (AI-TEACH-01, OPS-07);
//   3. the tenant's per-minute quota admits the call before any redaction
//      work (SRS §18 cost quotas, TEN-08);
//   4. personal data is redacted before anything leaves the process, and
//      the day's tokens are reserved from the redacted prompt;
//   5. the redacted prompt is stored, the provider is called with a timeout
//      and bounded retries, the tokens are settled, and the answer is stored
//      (S3, by key and hash);
//   6. one append-only ai.agent_runs row records the call, whatever its
//      outcome (AI-ASSESS-08 rule). No answer is returned without its row.
// The gateway writes nothing but ai tables: it proposes text, and services
// decide ("AI proposes, services decide").
// TODO(M2-19): check the kill switches and the tool policy before step 3.

/** Everything the call path needs. */
export interface ModelGatewayDependencies {
  readonly registry: AgentConfigRegistry;
  readonly providers: ReadonlyMap<string, ModelProvider>;
  readonly quota: TenantQuota;
  readonly idempotency: IdempotencyStore;
  readonly payloads: PayloadStore;
  readonly runs: AgentRunStore;
  readonly providerPolicy: ProviderCallPolicy;
  readonly now?: () => number;
  /** Reports a failure that does not change the answer (a missed settlement, say). */
  readonly warn?: (message: string) => void;
}

/** One call as the gateway receives it. */
export interface ModelCall {
  readonly caller: VerifiedCaller;
  readonly request: ModelCallRequest;
  readonly idempotencyKey: string;
  readonly correlationId: string;
}

/** The S3 key of a run payload: under the tenant, then the run (D11, TEN-01). */
export function payloadKey(tenantId: string, runId: string, part: 'input' | 'output'): string {
  return `ai-runs/${tenantId}/${runId}/${part}.json`;
}

/** The hash a key is bound to, so a key reused for another request is refused. */
export function requestHash(request: ModelCallRequest): string {
  return createHash('sha256').update(JSON.stringify(request)).digest('hex');
}

/** Idempotency claims that refuse the call, by what the claim found. */
const CLAIM_REFUSALS = {
  in_progress: 'idempotency_in_progress',
  replayed: 'idempotency_replayed',
  mismatch: 'idempotency_mismatch',
} as const;

/** Runs model calls through the one path. */
export class ModelGateway {
  private readonly now: () => number;

  constructor(private readonly deps: ModelGatewayDependencies) {
    this.now = deps.now ?? Date.now;
  }

  /** Makes one call; throws ModelCallError when it is refused or fails. */
  async call(call: ModelCall): Promise<ModelCallResponse> {
    const startedAt = this.now();
    const runId = createUuidV7(startedAt);
    const scope = `${call.request.tenantId}:${call.caller.clientId}:${call.idempotencyKey}`;
    const hash = requestHash(call.request);
    const progress = newProgress();
    const record = (error: ModelCallError | null) =>
      this.deps.runs.record(
        buildRunRecord({
          ...call,
          runId,
          latencyMs: this.now() - startedAt,
          progress,
          error,
        }),
      );
    try {
      await this.claim(scope, hash, progress);
      await this.run(runId, call.request, progress);
    } catch (error) {
      const failure = this.asModelCallError(error);
      progress.attempts = Math.max(progress.attempts, failure.attempts);
      await this.undo(scope, progress);
      await record(failure);
      throw failure;
    }
    try {
      await record(null);
    } catch (error) {
      // No answer without its row: the caller gets an error and may retry.
      await this.undo(scope, { ...progress, attempts: 1 });
      throw error;
    }
    await this.bestEffort('complete the idempotency key', () =>
      this.deps.idempotency.complete(scope, hash, runId),
    );
    return this.response(runId, progress);
  }

  /** Step 1: claims the key, or refuses a replay, a call in progress or a reused key. */
  private async claim(scope: string, hash: string, progress: RunProgress): Promise<void> {
    let claim;
    try {
      claim = await this.deps.idempotency.claim(scope, hash);
    } catch {
      throw new ModelCallError('idempotency_unavailable');
    }
    if (claim.status !== 'claimed') throw new ModelCallError(CLAIM_REFUSALS[claim.status]);
    progress.claimed = true;
  }

  /** Steps 2 to 5; fills `progress` as it goes, so a failure still records what happened. */
  private async run(runId: string, request: ModelCallRequest, progress: RunProgress) {
    const version = await this.approvedVersion(request);
    progress.version = version;
    const provider = this.deps.providers.get(version.provider);
    if (provider === undefined) throw new ModelCallError('provider_unavailable');

    // The per-minute limit first, before any redaction work (commit review
    // of task 17); the day's tokens are reserved from the redacted prompt,
    // right before the provider call.
    await this.deps.quota.admitCall(request.tenantId);
    const messages = redactMessages(request.messages, request.redactTerms);
    const characters = messages.reduce((total, message) => total + message.content.length, 0);
    progress.reservation = await this.deps.quota.reserve(
      request.tenantId,
      estimatePromptTokens(characters) + request.maxOutputTokens,
    );
    const call = { modelId: version.modelId, messages, maxOutputTokens: request.maxOutputTokens };
    progress.input = await this.store(payloadKey(request.tenantId, runId, 'input'), call);
    const { result, attempts } = await callProvider(provider, call, this.deps.providerPolicy);
    progress.result = result;
    progress.attempts = attempts;
    // Settled before the answer is stored, so the spend counts even when
    // storing fails (domain review of task 17).
    await this.settle(progress, result.inputTokens + result.outputTokens);
    progress.output = await this.store(payloadKey(request.tenantId, runId, 'output'), {
      text: result.text,
    });
  }

  /** The callable version (approved, or a draft for an HQ evaluation) that allows this purpose, or a refusal. */
  private async approvedVersion(request: ModelCallRequest): Promise<CallableAgentVersion> {
    const version = await this.deps.registry.findCallable(
      request.agentConfigVersionId,
      request.purpose,
      request.tenantId,
    );
    if (version === null) throw new ModelCallError('agent_config_not_approved');
    if (!version.purposeAllowed) {
      throw new ModelCallError('purpose_not_allowed');
    }
    return version;
  }

  /** Stores one payload as JSON and returns its key, hash and size. */
  private async store(key: string, payload: unknown): Promise<StoredPayload> {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    try {
      await this.deps.payloads.put(key, body);
    } catch {
      throw new ModelCallError('payload_store_failed');
    }
    return { key, sha256: createHash('sha256').update(body).digest(), bytes: body.length };
  }

  /** Replaces the token reservation by the real count; a failure is reported, not fatal. */
  private async settle(progress: RunProgress, tokens: number): Promise<void> {
    const reservation = progress.reservation;
    if (reservation === null) return;
    progress.reservation = null;
    await this.bestEffort('settle the token quota', () =>
      this.deps.quota.settle(reservation, tokens),
    );
  }

  /**
   * After a refusal or failure: gives back the tokens of a call that never
   * reached the provider (a failed provider call keeps them: the attempts
   * may have been billed) and releases the key, so the caller may retry.
   */
  private async undo(scope: string, progress: RunProgress): Promise<void> {
    if (progress.attempts === 0) await this.settle(progress, 0);
    if (progress.claimed) {
      await this.bestEffort('release the idempotency key', () =>
        this.deps.idempotency.release(scope),
      );
    }
  }

  /** A known refusal as it is; anything else becomes `gateway_unavailable`. */
  private asModelCallError(error: unknown): ModelCallError {
    if (error instanceof ModelCallError) return error;
    // Logged by class name only: the message may quote a query or a payload.
    this.deps.warn?.(`unexpected failure in the call path: ${(error as Error)?.name ?? 'unknown'}`);
    return new ModelCallError('gateway_unavailable');
  }

  /** Runs a step whose failure must not change the answer, and reports it. */
  private async bestEffort(what: string, step: () => Promise<void>): Promise<void> {
    try {
      await step();
    } catch {
      this.deps.warn?.(`could not ${what}`);
    }
  }

  /** The answer of a succeeded call. */
  private response(runId: string, progress: RunProgress): ModelCallResponse {
    const version = progress.version as CallableAgentVersion;
    const result = progress.result as ModelResult;
    return {
      runId,
      provider: version.provider,
      modelId: version.modelId,
      output: { text: result.text },
      usage: { inputTokens: result.inputTokens, outputTokens: result.outputTokens },
    };
  }
}
