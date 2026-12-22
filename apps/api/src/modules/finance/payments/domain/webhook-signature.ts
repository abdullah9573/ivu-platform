import { createHmac, timingSafeEqual } from 'node:crypto';

// Signed webhook bodies (Milestone 1 task 31; CMS-FIN-02, FINF-04; threat
// model INT-1). The common provider scheme (Stripe's, which regional gateways
// copy): the header holds `t=<unix seconds>,v1=<hex HMAC-SHA256>` over
// `<t>.<raw body>` with the endpoint's signing secret. Rules:
//
// - the HMAC covers the exact raw bytes, before anything parses them;
// - the comparison is constant-time (timingSafeEqual on equal-length
//   digests), so a forger learns nothing from response times;
// - a timestamp outside the tolerance is refused (replay window); within it,
//   the provider event id kept once per account stops a replay
//   (finance.provider_events).
//
// A refusal says only which rule failed, never the expected value.

/** Why a webhook signature is refused (fixed codes; audited aggregated, AUD-7). */
export type SignatureRefusal = 'signature_missing' | 'signature_invalid' | 'timestamp_out_of_range';

/** A refused webhook: the reason code only. */
export class WebhookRefusedError extends Error {
  override readonly name = 'WebhookRefusedError';

  constructor(
    readonly reason: SignatureRefusal | 'payload_invalid' | 'account_unknown' | 'rate_limited',
  ) {
    super(`finance.webhook_refused: ${reason}`);
  }
}

/** The HMAC-SHA256 of `<timestamp>.<body>` as lower-case hex. */
export function webhookSignature(secret: string, timestamp: number, body: Buffer): string {
  return createHmac('sha256', secret).update(`${timestamp}.`, 'utf8').update(body).digest('hex');
}

/** The header value a provider sends for `body` signed at `timestamp`. */
export function webhookSignatureHeader(secret: string, timestamp: number, body: Buffer): string {
  return `t=${timestamp},v1=${webhookSignature(secret, timestamp, body)}`;
}

const HEADER_PART = /^(t|v1)=([0-9a-f]{1,64}|[0-9]{1,12})$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/;

/**
 * Verifies a signature header against the raw body; throws
 * WebhookRefusedError. Several `v1` values are accepted (a provider sends
 * two while it rotates its secret); one match is enough.
 */
export function verifyWebhookSignature(input: {
  readonly secret: string;
  readonly header: string | undefined;
  readonly body: Buffer;
  readonly now: Date;
  readonly toleranceSeconds: number;
}): void {
  const { header } = input;
  if (header === undefined || header.length === 0 || header.length > 512) {
    throw new WebhookRefusedError('signature_missing');
  }
  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const match = HEADER_PART.exec(part.trim());
    // Unknown schemes (v0, a later version) are ignored, as providers ask.
    if (match === null) continue;
    if (match[1] === 't') {
      if (timestamp !== undefined || !/^[0-9]{1,12}$/.test(match[2]!)) {
        throw new WebhookRefusedError('signature_invalid');
      }
      timestamp = Number(match[2]);
    } else if (HEX_SHA256.test(match[2]!)) {
      signatures.push(match[2]!);
    }
  }
  if (timestamp === undefined || signatures.length === 0 || signatures.length > 4) {
    throw new WebhookRefusedError('signature_missing');
  }
  const nowSeconds = Math.floor(input.now.getTime() / 1000);
  if (Math.abs(nowSeconds - timestamp) > input.toleranceSeconds) {
    throw new WebhookRefusedError('timestamp_out_of_range');
  }
  const expected = Buffer.from(webhookSignature(input.secret, timestamp, input.body), 'hex');
  let matched = false;
  for (const candidate of signatures) {
    // Every candidate is compared (no early exit), each in constant time.
    if (timingSafeEqual(expected, Buffer.from(candidate, 'hex'))) matched = true;
  }
  if (!matched) throw new WebhookRefusedError('signature_invalid');
}
