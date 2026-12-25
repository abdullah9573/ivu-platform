import type {
  AgentConfigRegistry,
  ApprovedAgentVersion,
} from '../model-calls/application/ports.js';

/**
 * The registry until the agent registry exists: no version is approved, so
 * every call is refused with `agent_config_not_approved` (fail closed,
 * AI-TEACH-01). There is no switch to approve one here on purpose.
 * TODO(M2-18): read approved versions from ai.agent_config_versions.
 */
export class PendingAgentRegistry implements AgentConfigRegistry {
  findApproved(): Promise<ApprovedAgentVersion | null> {
    return Promise.resolve(null);
  }
}
