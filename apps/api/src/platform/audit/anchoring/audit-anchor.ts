import { createHash } from 'node:crypto';

// Stream-head anchoring outside the database (database design D12, threat
// model AUD-3). After each sealing run the sealer publishes the signed head
// (tenant, seal_no, seal_hash) of every stream it sealed. The verifier
// compares the database with the latest anchored heads and fails when a head
// is missing or older, so deleting the tail of a stream (or a whole stream,
// with its state) is detected even by someone who can rewrite every audit
// table. The real anchor is S3 Object Lock in compliance mode, with the KMS
// signing key (Milestone 1 task 13); development/in-memory-anchor.ts is the
// local fake (development and test only).

export interface AnchoredHead {
  readonly tenantId: string;
  readonly sealNo: bigint;
  readonly sealHash: Buffer;
  readonly keyId: string;
  /** Signature over anchorHeadMessage(...) by the audit signer. */
  readonly signature: Buffer;
}

/**
 * Thrown by `publish` when a head's seal number is not above the last
 * anchored seal number of its stream.
 */
export class AnchorRegressionError extends Error {
  override readonly name = 'AnchorRegressionError';

  constructor(readonly tenantId: string) {
    super('audit.anchor_regression: a stream head must move forward');
  }
}

/**
 * The anchor contract, for every implementation (the in-memory fake now,
 * the S3 Object Lock anchor in Milestone 1 task 13):
 *
 * - `publish` appends heads and never overwrites earlier ones;
 * - per cluster and stream, a head's seal number must be strictly above the
 *   last anchored one; otherwise `publish` rejects with
 *   AnchorRegressionError and anchors none of the heads in that call. A
 *   rewritten tail therefore cannot be re-anchored behind a newer head;
 * - `latestHeads` returns the head with the highest seal number per stream.
 */
export interface AuditAnchor {
  /** Appends heads (see the contract above). */
  publish(clusterCode: string, heads: readonly AnchoredHead[]): Promise<void>;
  /** The newest anchored head per stream of the cluster. */
  latestHeads(clusterCode: string): Promise<ReadonlyMap<string, AnchoredHead>>;
}

const HEAD_DOMAIN = Buffer.from('IVU-AUDIT-HEAD\0', 'ascii');

/** The bytes the signer signs for one anchored head. */
export function anchorHeadMessage(
  clusterCode: string,
  tenantId: string,
  sealNo: bigint,
  sealHash: Buffer,
): Buffer {
  const seal = Buffer.alloc(8);
  seal.writeBigUInt64BE(sealNo);
  const cluster = Buffer.from(clusterCode, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(cluster.length);
  return createHash('sha256')
    .update(HEAD_DOMAIN)
    .update(length)
    .update(cluster)
    .update(Buffer.from(tenantId.replace(/-/g, ''), 'hex'))
    .update(seal)
    .update(sealHash)
    .digest();
}
