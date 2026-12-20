import { createHash } from 'node:crypto';

// The EmailSender port (AGENTS.md section 4: every outside company sits
// behind one interface with a fake provider; Milestone 1 task 7). Amazon SES
// in AWS, the local mail sink (Mailpit) in development, an in-memory fake in
// tests. A message is rendered at send time and handed over here; nothing
// of it is stored or logged.

/** Which sender took a message (recorded on the delivery row). */
export type EmailProviderCode = 'ses' | 'local-sink';

/** One rendered plain-text message to one recipient. */
export interface EmailMessage {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  /**
   * The delivery id: passed to the provider as a tag or header, so a bounce
   * or a provider log line can be traced back without any personal data.
   */
  readonly deliveryId: string;
  /** The template code, for the same reason. */
  readonly templateCode: string;
}

/** What the provider answered for an accepted message. */
export interface EmailSendResult {
  /** The provider's message id (an id, never content). */
  readonly providerRef: string;
}

/** The format of `deliveries.provider_ref` (its CHECK constraint). */
const PROVIDER_REF = /^[A-Za-z0-9_.:@+/=<>-]{1,255}$/;

/**
 * The provider's message id as the delivery row stores it. An id outside
 * the column's format (never expected) is kept as its SHA-256, so an
 * accepted message is always recorded and never sent again (review N1).
 */
export function providerRefOf(raw: string): string {
  if (PROVIDER_REF.test(raw)) return raw;
  return `sha256:${createHash('sha256').update(raw, 'utf8').digest('hex')}`;
}

/** Sends rendered email. */
export interface EmailSender {
  readonly provider: EmailProviderCode;
  /** Sends one message; throws EmailSendError on a refusal or failure. */
  send(message: EmailMessage): Promise<EmailSendResult>;
}

/**
 * Fixed error codes. Retryable ones are tried again by the job (with
 * backoff); the others mark the delivery rejected for good.
 */
export type EmailSendErrorCode =
  | 'email.throttled'
  | 'email.unavailable'
  | 'email.timeout'
  | 'email.rejected'
  | 'email.sender_not_allowed'
  | 'email.misconfigured';

const RETRYABLE: ReadonlySet<EmailSendErrorCode> = new Set([
  'email.throttled',
  'email.unavailable',
  'email.timeout',
]);

/**
 * A send that failed. The message holds the code only, never the address or
 * any provider text that could echo it (threat model TOP-8).
 */
export class EmailSendError extends Error {
  override readonly name = 'EmailSendError';
  readonly retryable: boolean;

  constructor(readonly code: EmailSendErrorCode) {
    super(code);
    this.retryable = RETRYABLE.has(code);
  }
}

/** Thrown when a local stand-in is built outside development and test. */
export class LocalEmailSenderError extends Error {
  override readonly name = 'LocalEmailSenderError';
}
