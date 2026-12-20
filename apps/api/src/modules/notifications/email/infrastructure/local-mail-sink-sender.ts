import {
  EmailSendError,
  providerRefOf,
  LocalEmailSenderError,
  type EmailMessage,
  type EmailSendResult,
  type EmailSender,
} from '../domain/email-sender.js';

// The local mail sink (Milestone 1 task 7; decision log 2026-12-20): every
// message goes to Mailpit (docker/mailpit) through its send API
// (`POST /api/v1/send`) and is shown in its web page; nothing leaves the
// machine. It is a stand-in for Amazon SES and refuses to be built unless
// the validated config says development or test (Milestone 1 rule "fakes
// never reach production"); the worker config refuses EMAIL_PROVIDER
// local-sink in production too.

/** Each send waits at most this long. */
const SEND_TIMEOUT_MS = 10_000;

/** Options of the local mail sink sender. */
export interface LocalMailSinkSenderOptions {
  /** The validated NODE_ENV; anything but development or test is refused. */
  readonly nodeEnv: 'development' | 'test' | 'production';
  /** Mailpit's HTTP base URL, for example http://localhost:8025. */
  readonly baseUrl: string;
  /** For tests: the fetch to use. */
  readonly fetch?: typeof fetch;
}

/** Sends email to the local Mailpit sink (development and test only). */
export class LocalMailSinkSender implements EmailSender {
  readonly provider = 'local-sink' as const;
  private readonly endpoint: URL;
  private readonly fetch: typeof fetch;

  constructor(options: LocalMailSinkSenderOptions) {
    if (options.nodeEnv !== 'development' && options.nodeEnv !== 'test') {
      throw new LocalEmailSenderError('notifications.local_mail_sink_outside_development');
    }
    this.endpoint = new URL(
      'api/v1/send',
      options.baseUrl.endsWith('/') ? options.baseUrl : `${options.baseUrl}/`,
    );
    this.fetch = options.fetch ?? fetch;
  }

  async send(message: EmailMessage): Promise<EmailSendResult> {
    let response: Response;
    try {
      response = await this.fetch(this.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          From: { Email: message.from },
          To: [{ Email: message.to }],
          Subject: message.subject,
          Text: message.text,
          Tags: [message.templateCode],
          Headers: { 'X-IVU-Delivery-Id': message.deliveryId },
        }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
    } catch (error) {
      throw new EmailSendError(
        error instanceof Error && error.name === 'TimeoutError'
          ? 'email.timeout'
          : 'email.unavailable',
      );
    }
    if (response.status === 503 || response.status === 429)
      throw new EmailSendError('email.throttled');
    if (response.status >= 500) throw new EmailSendError('email.unavailable');
    if (!response.ok) throw new EmailSendError('email.rejected');
    const body = (await response.json().catch(() => undefined)) as { ID?: unknown } | undefined;
    if (typeof body?.ID !== 'string' || body.ID.length === 0) {
      throw new EmailSendError('email.unavailable');
    }
    return { providerRef: providerRefOf(body.ID) };
  }
}
