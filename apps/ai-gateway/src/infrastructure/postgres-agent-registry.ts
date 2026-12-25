import type pg from 'pg';
import type { ModelCallPurpose } from '@ivu/contracts';
import type {
  AgentConfigRegistry,
  CallableAgentVersion,
} from '../model-calls/application/ports.js';

// The agent registry as the gateway sees it (Milestone 2 task 18a): one
// call of ai.callable_agent_version() (owner fn_ai_registry), the role's
// only grant in the registry. The database decides what is callable: an
// approved version for its agent's purpose, or a draft or evaluated one for
// an HQ evaluation run; the gateway never reads registry tables.

const CALLABLE = `SELECT provider, model_id, purpose_allowed, content_revision
  FROM ai.callable_agent_version($1::uuid, $2::text, $3::uuid)`;

/** The registry read through the database. */
export class PostgresAgentRegistry implements AgentConfigRegistry {
  constructor(private readonly pool: pg.Pool) {}

  async findCallable(
    versionId: string,
    purpose: ModelCallPurpose,
    tenantId: string,
  ): Promise<CallableAgentVersion | null> {
    const { rows } = await this.pool.query<{
      provider: string;
      model_id: string;
      purpose_allowed: boolean;
      content_revision: number;
    }>(CALLABLE, [versionId, purpose, tenantId]);
    const row = rows[0];
    if (row === undefined) return null;
    return {
      id: versionId,
      provider: row.provider,
      modelId: row.model_id,
      purposeAllowed: row.purpose_allowed,
      contentRevision: row.content_revision,
    };
  }
}
