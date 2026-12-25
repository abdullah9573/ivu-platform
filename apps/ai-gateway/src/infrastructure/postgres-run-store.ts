import pg from 'pg';
import type { GatewayConfig } from '../config/config.js';
import type { AgentRunRecord, AgentRunStore } from '../model-calls/application/ports.js';
import { buildRunContextSql } from './run-context.js';

// ai.agent_runs on PostgreSQL as app_ai_gateway (D17), the gateway's only
// login. Each run is one transaction: the context first (the run's tenant
// and acting person), then one INSERT. The row passes only the gw_insert
// policy (data model 2.19.9): a tenant in that scope, the same person, and
// a student run only in the student's own session. No RETURNING: the role
// has no SELECT, so it can never read a run back.

const INSERT_RUN = `INSERT INTO ai.agent_runs (
    id, tenant_id, student_id, person_id, conversation_id, agent_config_version_id, purpose,
    caller_client_id, outcome, error_code, provider, model_id, inference_profile, inference_geo,
    input_s3_key, input_sha256, input_bytes, output_s3_key, output_sha256, output_bytes,
    input_tokens, output_tokens, attempts, latency_ms, correlation_id)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19,
          $20, $21, $22, $23, $24, $25)`;

/** The INSERT parameters of a run, in column order. */
export function runParameters(run: AgentRunRecord): unknown[] {
  return [
    run.id,
    run.tenantId,
    run.studentId,
    run.personId,
    run.conversationId,
    run.agentConfigVersionId,
    run.purpose,
    run.callerClientId,
    run.outcome,
    run.errorCode,
    run.provider,
    run.modelId,
    run.inferenceProfile,
    run.inferenceGeo,
    run.input?.key ?? null,
    run.input?.sha256 ?? null,
    run.input?.bytes ?? null,
    run.output?.key ?? null,
    run.output?.sha256 ?? null,
    run.output?.bytes ?? null,
    run.inputTokens,
    run.outputTokens,
    run.attempts,
    run.latencyMs,
    run.correlationId,
  ];
}

/** The pool of the gateway's login role. */
export function createGatewayPool(config: GatewayConfig): pg.Pool {
  return new pg.Pool({
    host: config.DATABASE_HOST,
    port: config.DATABASE_PORT,
    database: config.DATABASE_NAME,
    user: 'app_ai_gateway',
    password: config.DATABASE_AI_GATEWAY_PASSWORD,
    ssl: config.DATABASE_SSL === true ? { rejectUnauthorized: true } : false,
    max: config.DATABASE_POOL_MAX,
    connectionTimeoutMillis: config.DATABASE_CONNECTION_TIMEOUT_MS,
    application_name: 'ivu-ai-gateway',
  });
}

/** Writes run rows under RLS. */
export class PostgresRunStore implements AgentRunStore {
  constructor(private readonly pool: pg.Pool) {}

  async record(run: AgentRunRecord): Promise<void> {
    // Validated before a connection is taken: a bad value sends nothing.
    const context = buildRunContextSql({ tenantId: run.tenantId, personId: run.personId });
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(context);
      await client.query(INSERT_RUN, runParameters(run));
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Closes the pool (application shutdown). */
  async close(): Promise<void> {
    await this.pool.end();
  }
}
