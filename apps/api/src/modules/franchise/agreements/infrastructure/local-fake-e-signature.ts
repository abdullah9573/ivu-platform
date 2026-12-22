import {
  ESignatureError,
  type ESignatureProvider,
  type SignatureRecord,
  type SignedDocument,
} from '../domain/e-signature.js';

// The local fake e-signature provider (Milestone 1 task 20, Q-19). It
// accepts the uploaded signed PDF as the signature and answers a reference
// made from the version and file ids, nothing more. A stand-in: it refuses
// to be built unless the validated config says development or test, and
// the API config refuses ESIGNATURE_PROVIDER=local-fake in production too
// (Milestone 1 rule "fakes never reach production").

/** Options of the fake provider. */
export interface LocalFakeESignatureOptions {
  /** The validated NODE_ENV; anything but development or test is refused. */
  readonly nodeEnv: 'development' | 'test' | 'production';
}

/** Records an uploaded signed PDF as the signature (development and test only). */
export class LocalFakeESignatureProvider implements ESignatureProvider {
  readonly provider = 'local-fake';

  constructor(options: LocalFakeESignatureOptions) {
    if (options.nodeEnv !== 'development' && options.nodeEnv !== 'test') {
      throw new ESignatureError('franchise.esignature_outside_development');
    }
  }

  recordSignedDocument(document: SignedDocument): Promise<SignatureRecord> {
    return Promise.resolve({
      provider: this.provider,
      // Deterministic: a repeated request key answers the same record.
      reference: `fake:${document.requestKey}`,
    });
  }
}
