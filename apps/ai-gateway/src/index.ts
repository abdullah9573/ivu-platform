// The gateway's parts for the database integration test in apps/api
// (apps/api/src/ai-agent-runs.int.spec.ts): the real call path and the real
// PostgreSQL run store, run against the migrated test database (Milestone 2
// task 17 domain review: "no mocks of our own database code"). apps/api
// lists this package as a devDependency only; no production code imports it.

export { ModelGateway, type ModelCall } from './model-calls/application/model-gateway.js';
export type {
  AgentConfigRegistry,
  AgentRunRecord,
  CallableAgentVersion,
  IdempotencyClaim,
  IdempotencyStore,
  PayloadStore,
  QuotaCounter,
} from './model-calls/application/ports.js';
export { TenantQuota } from './model-calls/domain/tenant-quota.js';
export { ModelCallError } from './model-calls/domain/model-call-error.js';
export { FakeModelProvider } from './providers/fake-model-provider.js';
export { PostgresRunStore } from './infrastructure/postgres-run-store.js';
export { PostgresAgentRegistry } from './infrastructure/postgres-agent-registry.js';
