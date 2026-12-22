import { ESignatureError } from '../domain/e-signature.js';
import { createESignatureProvider } from './e-signature-factory.js';
import { LocalFakeESignatureProvider } from './local-fake-e-signature.js';

// The e-signature port (Milestone 1 task 20, Q-19): the fake never runs in
// production, and an environment without a provider refuses every signature.

const DOCUMENT = {
  tenantId: '019b2a01-0000-7000-8000-000000000001',
  agreementVersionId: '019b2a01-0000-7000-8000-000000000002',
  fileId: '019b2a01-0000-7000-8000-000000000003',
  requestKey: '019b2a01-0000-7000-8000-000000000002:019b2a01-0000-7000-8000-000000000003',
};

describe('ESignatureProvider (FMS-06, Q-19)', () => {
  it('refuses to build the fake outside development and test', () => {
    expect(() => new LocalFakeESignatureProvider({ nodeEnv: 'production' })).toThrow(
      ESignatureError,
    );
  });

  it('records the uploaded signed document with ids only, and the same record on a retry', async () => {
    const provider = createESignatureProvider({
      NODE_ENV: 'test',
      ESIGNATURE_PROVIDER: 'local-fake',
    });
    const first = await provider.recordSignedDocument(DOCUMENT);
    expect(first).toEqual({ provider: 'local-fake', reference: `fake:${DOCUMENT.requestKey}` });
    await expect(provider.recordSignedDocument(DOCUMENT)).resolves.toEqual(first);
  });

  it('refuses every signature when no provider is configured', async () => {
    const provider = createESignatureProvider({
      NODE_ENV: 'production',
      ESIGNATURE_PROVIDER: 'none',
    });
    await expect(provider.recordSignedDocument(DOCUMENT)).rejects.toMatchObject({
      code: 'franchise.esignature_not_configured',
    });
  });
});
