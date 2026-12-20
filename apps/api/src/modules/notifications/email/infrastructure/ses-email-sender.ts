import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import {
  EmailSendError,
  providerRefOf,
  type EmailMessage,
  type EmailSendErrorCode,
  type EmailSendResult,
  type EmailSender,
} from '../domain/email-sender.js';

// Amazon SES (approved stack, architecture 01; Milestone 1 task 7): SES v2
// SendEmail with a plain-text message. The worker's task role gives the
// right to send (wave 7, tasks 9 and 10); no key is ever in the config.
// Errors become fixed codes; SES's own message text is never logged or
// stored, because it can echo the address (threat model TOP-8).

/** Bounded SES calls, like the SNS client of the outbox relay (review SF-4). */
const SES_REQUEST_HANDLER = {
  connectionTimeout: 3_000,
  requestTimeout: 10_000,
  throwOnRequestTimeout: true,
} as const;

/** The SES call the sender makes; a test passes a fake. */
export interface SesClientLike {
  send(command: SendEmailCommand): Promise<{ readonly MessageId?: string | undefined }>;
}

/** Options of the SES sender. */
export interface SesEmailSenderOptions {
  readonly region: string;
  /** For tests: the client to use instead of a real SESv2Client. */
  readonly client?: SesClientLike;
}

/** Error names SES returns for a call that may succeed later. */
const RETRYABLE_NAMES: Readonly<Record<string, EmailSendErrorCode>> = {
  TooManyRequestsException: 'email.throttled',
  LimitExceededException: 'email.throttled',
  SendingPausedException: 'email.unavailable',
  InternalFailure: 'email.unavailable',
  ServiceUnavailable: 'email.unavailable',
  ThrottlingException: 'email.throttled',
  TimeoutError: 'email.timeout',
  RequestTimeout: 'email.timeout',
};

/** Error names SES returns for a message it will never accept. */
const PERMANENT_NAMES: Readonly<Record<string, EmailSendErrorCode>> = {
  MessageRejected: 'email.rejected',
  BadRequestException: 'email.rejected',
  MailFromDomainNotVerifiedException: 'email.sender_not_allowed',
  AccountSuspendedException: 'email.misconfigured',
  NotFoundException: 'email.misconfigured',
  AccessDeniedException: 'email.misconfigured',
};

/** Maps an SES or network error to a fixed code (TOP-8: no provider text). */
export function sesErrorCode(error: unknown): EmailSendErrorCode {
  const name = error instanceof Error ? error.name : '';
  const known = RETRYABLE_NAMES[name] ?? PERMANENT_NAMES[name];
  if (known !== undefined) return known;
  const status = (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata
    ?.httpStatusCode;
  if (status === 429) return 'email.throttled';
  if (status !== undefined && status >= 400 && status < 500) return 'email.rejected';
  // A network failure, a 5xx or anything unknown: try again later.
  return 'email.unavailable';
}

/** Sends email through Amazon SES v2. */
export class SesEmailSender implements EmailSender {
  readonly provider = 'ses' as const;
  private readonly client: SesClientLike;

  constructor(options: SesEmailSenderOptions) {
    this.client =
      options.client ??
      new SESv2Client({
        region: options.region,
        requestHandler: SES_REQUEST_HANDLER,
        // One try per call: the job retries and counts each attempt on the
        // delivery (review N2), so an SDK retry never hides a second send.
        maxAttempts: 1,
      });
  }

  async send(message: EmailMessage): Promise<EmailSendResult> {
    let result: { readonly MessageId?: string | undefined };
    try {
      result = await this.client.send(
        new SendEmailCommand({
          FromEmailAddress: message.from,
          Destination: { ToAddresses: [message.to] },
          Content: {
            Simple: {
              Subject: { Data: message.subject, Charset: 'UTF-8' },
              Body: { Text: { Data: message.text, Charset: 'UTF-8' } },
            },
          },
          // IDs and codes only, so a bounce event can be traced back.
          EmailTags: [
            { Name: 'delivery_id', Value: message.deliveryId },
            { Name: 'template', Value: message.templateCode.replace(/\./g, '_') },
          ],
        }),
      );
    } catch (error) {
      throw new EmailSendError(sesErrorCode(error));
    }
    if (result.MessageId === undefined || result.MessageId.length === 0) {
      throw new EmailSendError('email.unavailable');
    }
    return { providerRef: providerRefOf(result.MessageId) };
  }
}
