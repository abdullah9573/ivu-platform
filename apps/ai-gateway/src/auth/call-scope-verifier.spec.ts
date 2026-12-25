import { scopeTokenKit, testBodyDigest } from '../testing/scope-tokens.js';
import { CallScopeVerifier, InvalidCallScopeError } from './call-scope-verifier.js';

// The signed per-request scope (Milestone 2 task 18a): only a short-lived
// token signed by the API's key carries a tenant, person, student and
// purpose into the gateway. All ids are fake.

const TENANT = '019b2a00-0000-7000-8000-00000000000a';
const STUDENT = '019b2a00-0000-7000-8000-000000000002';
const tutoring = {
  tenantId: TENANT,
  personId: STUDENT,
  studentId: STUDENT,
  purpose: 'tutoring',
} as const;

async function reason(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => 'accepted',
    (error: unknown) => (error instanceof InvalidCallScopeError ? error.reason : 'other'),
  );
}

describe('call scope verifier (task 18a)', () => {
  it('returns the scope of a token signed by the API key', async () => {
    const kit = await scopeTokenKit();
    const verifier = new CallScopeVerifier({ keys: kit.jwks, clockToleranceSeconds: 5 });
    const binding = {
      callerClientId: 'ivu-ai-gateway-caller',
      idempotencyKey: 'key-00000001',
      body: { a: 1 },
    };
    const verified = await verifier.verify(
      await kit.sign(tutoring, { binding, jti: 'token-id-0001' }),
    );
    expect(verified).toEqual({
      scope: tutoring,
      binding: {
        callerClientId: 'ivu-ai-gateway-caller',
        idempotencyKey: 'key-00000001',
        bodyDigest: testBodyDigest({ a: 1 }),
      },
      tokenId: 'token-id-0001',
    });
  });

  it('refuses a token signed by another key', async () => {
    const trusted = await scopeTokenKit('scope-test-1');
    const other = await scopeTokenKit('scope-test-1');
    const verifier = new CallScopeVerifier({ keys: trusted.jwks, clockToleranceSeconds: 5 });
    expect(await reason(verifier.verify(await other.sign(tutoring)))).toBe('invalid');
  });

  it('refuses a token that lives longer than 60 seconds', async () => {
    const kit = await scopeTokenKit();
    const verifier = new CallScopeVerifier({ keys: kit.jwks, clockToleranceSeconds: 5 });
    expect(await reason(verifier.verify(await kit.sign(tutoring, { lifetimeSeconds: 3600 })))).toBe(
      'claims',
    );
  });

  it('refuses another token type and an expired token', async () => {
    const kit = await scopeTokenKit();
    const verifier = new CallScopeVerifier({ keys: kit.jwks, clockToleranceSeconds: 0 });
    expect(await reason(verifier.verify(await kit.sign(tutoring, { typ: 'at+jwt' })))).toBe(
      'invalid',
    );
    const late = new CallScopeVerifier({
      keys: kit.jwks,
      clockToleranceSeconds: 0,
      now: () => new Date(Date.now() + 120_000),
    });
    expect(await reason(late.verify(await kit.sign(tutoring)))).toBe('invalid');
  });

  it('refuses a scope that breaks the rules even when signed', async () => {
    const kit = await scopeTokenKit();
    const verifier = new CallScopeVerifier({ keys: kit.jwks, clockToleranceSeconds: 5 });
    const other = '019b2a00-0000-7000-8000-000000000009';
    expect(await reason(verifier.verify(await kit.sign({ ...tutoring, personId: other })))).toBe(
      'claims',
    );
    expect(
      await reason(verifier.verify(await kit.sign({ ...tutoring, purpose: 'evaluation' }))),
    ).toBe('claims');
  });

  it('refuses an empty or oversized token', async () => {
    const kit = await scopeTokenKit();
    const verifier = new CallScopeVerifier({ keys: kit.jwks, clockToleranceSeconds: 5 });
    expect(await reason(verifier.verify(''))).toBe('malformed');
    expect(await reason(verifier.verify('x'.repeat(4097)))).toBe('malformed');
  });
});
