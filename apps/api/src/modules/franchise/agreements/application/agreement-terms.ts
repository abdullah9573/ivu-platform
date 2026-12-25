import type { ContextTransaction } from '../../../../platform/index.js';
import { readVersion } from '../infrastructure/agreement-store.js';

// The term of a signed agreement version, for other modules that attach
// terms to it (Milestone 2 task 20: finance's royalty rules reference a
// signed version loosely, D9). Read in the caller's transaction and scope,
// so a version the caller cannot see is simply not found.

/** The term of a signed agreement version (civil dates, inclusive). */
export interface SignedAgreementTerm {
  readonly effectiveFrom: string;
  readonly expiresOn: string;
}

/**
 * The term of `versionId` when it is a signed version of the franchise
 * `franchiseId`; null for a draft, a withdrawn version, another franchise's
 * version or one outside the caller's scope.
 */
export async function signedAgreementTerm(
  tx: ContextTransaction,
  franchiseId: string,
  versionId: string,
): Promise<SignedAgreementTerm | null> {
  const version = await readVersion(tx, franchiseId, versionId);
  if (version?.status !== 'signed') return null;
  return { effectiveFrom: version.effectiveFrom, expiresOn: version.expiresOn };
}
