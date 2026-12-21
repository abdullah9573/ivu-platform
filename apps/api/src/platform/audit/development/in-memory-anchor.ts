import {
  AnchorRegressionError,
  type AnchoredHead,
  type AuditAnchor,
} from '../anchoring/audit-anchor.js';
import { ALLOWED_FAKE_SIGNER_ENVIRONMENTS } from './local-fake-signer.js';

// Local fake of the audit anchor: an append-only list in memory that keeps
// the AuditAnchor contract (heads only move forward). The real
// anchor (S3 Object Lock, compliance mode) comes in Milestone 1 task 13.

/**
 * In-memory AuditAnchor for development and tests. Heads are lost on
 * restart, so it proves the contract, not tamper evidence. Refuses to run
 * outside development and test, like the fake signer (review R2-D5).
 */
export class InMemoryAuditAnchor implements AuditAnchor {
  private readonly entries: { clusterCode: string; head: AnchoredHead }[] = [];

  constructor(options: { readonly environment: string }) {
    if (!ALLOWED_FAKE_SIGNER_ENVIRONMENTS.includes(options.environment)) {
      throw new Error(
        'the in-memory audit anchor runs only in development or test, never in production; use the S3 anchor',
      );
    }
  }

  async publish(clusterCode: string, heads: readonly AnchoredHead[]): Promise<void> {
    // All or nothing: check every head first (the port contract).
    const latest = new Map(await this.latestHeads(clusterCode));
    for (const head of heads) {
      const known = latest.get(head.tenantId);
      if (known !== undefined && head.sealNo <= known.sealNo) {
        throw new AnchorRegressionError(head.tenantId);
      }
      latest.set(head.tenantId, head);
    }
    for (const head of heads) this.entries.push({ clusterCode, head });
  }

  latestHeads(clusterCode: string): Promise<ReadonlyMap<string, AnchoredHead>> {
    const latest = new Map<string, AnchoredHead>();
    for (const { clusterCode: cluster, head } of this.entries) {
      if (cluster !== clusterCode) continue;
      const known = latest.get(head.tenantId);
      if (known === undefined || head.sealNo > known.sealNo) latest.set(head.tenantId, head);
    }
    return Promise.resolve(latest);
  }
}
