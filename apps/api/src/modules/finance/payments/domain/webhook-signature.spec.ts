import {
  WebhookRefusedError,
  verifyWebhookSignature,
  webhookSignature,
  webhookSignatureHeader,
} from './webhook-signature.js';

// Signed webhooks (Milestone 1 task 31; CMS-FIN-02, FINF-04; threat model
// INT-1). Fake secret and body; the clock is injected.

const SECRET = 'example-webhook-secret-for-tests-only-0000';
const NOW = new Date('2027-01-10T09:00:00Z');
const T = Math.floor(NOW.getTime() / 1000);
const BODY = Buffer.from('{"id":"evt_example_1","type":"checkout.session.completed"}');

function reasonOf(work: () => void): string | undefined {
  try {
    work();
    return undefined;
  } catch (error) {
    return error instanceof WebhookRefusedError ? error.reason : 'other';
  }
}

function verify(header: string | undefined, body = BODY, now = NOW): string | undefined {
  return reasonOf(() =>
    verifyWebhookSignature({ secret: SECRET, header, body, now, toleranceSeconds: 300 }),
  );
}

describe('webhook signatures (INT-1)', () => {
  it('accepts the exact body signed with the endpoint secret', () => {
    expect(verify(webhookSignatureHeader(SECRET, T, BODY))).toBeUndefined();
  });

  it('refuses a body changed by one byte (the HMAC covers the raw bytes)', () => {
    const changed = Buffer.from(BODY.toString().replace('evt_example_1', 'evt_example_2'));
    expect(verify(webhookSignatureHeader(SECRET, T, BODY), changed)).toBe('signature_invalid');
  });

  it('refuses a body signed with another secret', () => {
    const forged = webhookSignatureHeader('another-secret-of-the-same-length-000000', T, BODY);
    expect(verify(forged)).toBe('signature_invalid');
  });

  it('refuses a missing, empty or unreadable signature header', () => {
    expect(verify(undefined)).toBe('signature_missing');
    expect(verify('')).toBe('signature_missing');
    expect(verify('v1=abc')).toBe('signature_missing');
    expect(verify(`t=${T}`)).toBe('signature_missing');
  });

  it('refuses a signature older or newer than the tolerance (replay window)', () => {
    const old = webhookSignatureHeader(SECRET, T - 301, BODY);
    const future = webhookSignatureHeader(SECRET, T + 301, BODY);
    expect(verify(old)).toBe('timestamp_out_of_range');
    expect(verify(future)).toBe('timestamp_out_of_range');
    expect(verify(webhookSignatureHeader(SECRET, T - 300, BODY))).toBeUndefined();
  });

  it('refuses a timestamp changed after signing', () => {
    const signature = webhookSignature(SECRET, T, BODY);
    expect(verify(`t=${T - 1},v1=${signature}`)).toBe('signature_invalid');
  });

  it('accepts one matching signature among several while a secret rotates', () => {
    const stale = webhookSignature('old-secret-being-rotated-out-0000000000', T, BODY);
    expect(verify(`t=${T},v1=${stale},v1=${webhookSignature(SECRET, T, BODY)}`)).toBeUndefined();
  });

  it('refuses two timestamps in one header', () => {
    expect(verify(`t=${T},t=${T},v1=${webhookSignature(SECRET, T, BODY)}`)).toBe(
      'signature_invalid',
    );
  });
});
