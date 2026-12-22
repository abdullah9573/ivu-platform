// The ESignatureProvider port (Milestone 1 task 20; FMS-06; milestone Q-19;
// AGENTS.md section 4: every outside company sits behind one interface with
// a fake until the real one is chosen). For the pilot the signed agreement
// is a PDF uploaded through task 6 (malware scan included) plus two HQ
// approvals; the local fake records that upload as the signed evidence.
// Dropbox Sign or DocuSign replace it when volume justifies one (Q-19):
// they will return their envelope id as the reference.
//
// The port sees ids only, never the document's content or a person's data.

/** The signed document of one agreement version. */
export interface SignedDocument {
  readonly tenantId: string;
  readonly agreementVersionId: string;
  /** A checked core.files row of purpose `franchise.agreement`. */
  readonly fileId: string;
  /**
   * The request's deduplication key (the version and file ids): a provider
   * must answer a repeated key with the same record and never create a
   * second envelope, so a retried request is safe (AGENTS.md section 4).
   */
  readonly requestKey: string;
}

/** What the provider recorded for the signed document. */
export interface SignatureRecord {
  /** The provider's code, stored with the version (`local-fake` locally). */
  readonly provider: string;
  /** The provider's reference for the signature (an envelope id). */
  readonly reference: string;
}

/**
 * Records the signed evidence of agreement versions. The API calls it
 * inside an open database transaction that holds the version's row lock and
 * the idempotency lock, so a real provider's adapter must use a short
 * request timeout and never retry inside the call: a slow provider must not
 * hold the agreement or a database connection (security review of task 20).
 */
export interface ESignatureProvider {
  readonly provider: string;
  recordSignedDocument(document: SignedDocument): Promise<SignatureRecord>;
}

/** Fixed refusal codes of the e-signature port. */
export type ESignatureErrorCode =
  'franchise.esignature_not_configured' | 'franchise.esignature_outside_development';

/** A refused signature step; the code is fixed and carries no value. */
export class ESignatureError extends Error {
  override readonly name = 'ESignatureError';

  constructor(readonly code: ESignatureErrorCode) {
    super(code);
  }
}

/** The provider of an environment without one: every call is refused (503). */
export class UnconfiguredESignatureProvider implements ESignatureProvider {
  readonly provider = 'none';

  recordSignedDocument(): Promise<SignatureRecord> {
    return Promise.reject(new ESignatureError('franchise.esignature_not_configured'));
  }
}
