import type { ModelCallPurpose } from '@ivu/contracts';
import type {
  AgentConfigRegistry,
  AgentRunRecord,
  AgentRunStore,
  ApprovedAgentVersion,
  ModelProvider,
  ModelRequest,
  ModelResult,
  PayloadStore,
} from '../model-calls/application/ports.js';

/** Run rows kept in memory, for tests. */
export class MemoryRunStore implements AgentRunStore {
  readonly runs: AgentRunRecord[] = [];

  record(run: AgentRunRecord): Promise<void> {
    this.runs.push(run);
    return Promise.resolve();
  }
}

/** Payloads kept in memory, for tests; `failing` makes every put throw. */
export class MemoryPayloadStore implements PayloadStore {
  readonly objects = new Map<string, Buffer>();
  failing = false;

  put(key: string, body: Buffer): Promise<void> {
    if (this.failing) return Promise.reject(new Error('store down'));
    this.objects.set(key, body);
    return Promise.resolve();
  }
}

/** One version of the static registry: approved, with the purposes its agent allows. */
export interface StaticAgentVersion {
  readonly id: string;
  readonly provider: string;
  readonly modelId: string;
  readonly purposes: readonly ModelCallPurpose[];
}

/** A registry of fixed approved versions, for tests (the real one reads ai.callable_agent_version()). */
export class StaticAgentRegistry implements AgentConfigRegistry {
  constructor(private readonly versions: readonly StaticAgentVersion[]) {}

  findCallable(versionId: string, purpose: ModelCallPurpose): Promise<ApprovedAgentVersion | null> {
    const found = this.versions.find((version) => version.id === versionId);
    if (found === undefined) return Promise.resolve(null);
    return Promise.resolve({
      id: found.id,
      provider: found.provider,
      modelId: found.modelId,
      purposeAllowed: found.purposes.includes(purpose),
    });
  }
}

/** Wraps a provider and keeps every request it received, for tests. */
export class RecordingProvider implements ModelProvider {
  readonly requests: Omit<ModelRequest, 'signal'>[] = [];

  constructor(private readonly inner: ModelProvider) {}

  get code(): string {
    return this.inner.code;
  }

  complete(request: ModelRequest): Promise<ModelResult> {
    this.requests.push({
      modelId: request.modelId,
      messages: request.messages,
      maxOutputTokens: request.maxOutputTokens,
    });
    return this.inner.complete(request);
  }
}
