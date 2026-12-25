import type { ModelCallRequest } from '@ivu/contracts';
import type { ModelCallError } from '../domain/model-call-error.js';
import type { TokenReservation } from '../domain/tenant-quota.js';
import type { AgentRunRecord, ApprovedAgentVersion, ModelResult, StoredPayload } from './ports.js';

/** The verified calling service (from its Keycloak token). */
export interface VerifiedCaller {
  readonly clientId: string;
}

/** What one call has done so far; a failure still records all of it. */
export interface RunProgress {
  claimed: boolean;
  version: ApprovedAgentVersion | null;
  reservation: TokenReservation | null;
  input: StoredPayload | null;
  output: StoredPayload | null;
  result: ModelResult | null;
  attempts: number;
}

/** A call that has done nothing yet. */
export function newProgress(): RunProgress {
  return {
    claimed: false,
    version: null,
    reservation: null,
    input: null,
    output: null,
    result: null,
    attempts: 0,
  };
}

/** Everything one run row is built from. */
export interface RunRecordInput {
  readonly runId: string;
  readonly caller: VerifiedCaller;
  readonly request: ModelCallRequest;
  readonly correlationId: string;
  readonly latencyMs: number;
  readonly progress: RunProgress;
  readonly error: ModelCallError | null;
}

/**
 * The ai.agent_runs row of a call (data model 2.10). Its shape matches the
 * table's checks: a refused call has no payloads, tokens or attempts; a
 * failed call has no answer; a succeeded call has everything.
 */
export function buildRunRecord(input: RunRecordInput): AgentRunRecord {
  const { request, progress, error } = input;
  const refused = error?.refused ?? false;
  return {
    id: input.runId,
    tenantId: request.tenantId,
    studentId: request.studentId,
    personId: request.personId,
    conversationId: request.conversationId,
    agentConfigVersionId: request.agentConfigVersionId,
    purpose: request.purpose,
    callerClientId: input.caller.clientId,
    outcome: error === null ? 'succeeded' : refused ? 'refused' : 'failed',
    errorCode: error?.code ?? null,
    provider: progress.version?.provider ?? null,
    modelId: progress.version?.modelId ?? null,
    inferenceProfile: progress.result?.inferenceProfile ?? null,
    inferenceGeo: progress.result?.inferenceGeo ?? null,
    input: refused ? null : progress.input,
    output: error === null ? progress.output : null,
    inputTokens: refused ? null : (progress.result?.inputTokens ?? null),
    outputTokens: refused ? null : (progress.result?.outputTokens ?? null),
    attempts: refused ? 0 : progress.attempts,
    latencyMs: Math.max(0, Math.round(input.latencyMs)),
    correlationId: input.correlationId,
  };
}
