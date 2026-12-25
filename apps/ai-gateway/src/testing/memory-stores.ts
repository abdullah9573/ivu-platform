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

/** A registry of fixed approved versions, for tests (the real one is task 18). */
export class StaticAgentRegistry implements AgentConfigRegistry {
  constructor(private readonly versions: readonly ApprovedAgentVersion[]) {}

  findApproved(versionId: string): Promise<ApprovedAgentVersion | null> {
    return Promise.resolve(this.versions.find((version) => version.id === versionId) ?? null);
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
