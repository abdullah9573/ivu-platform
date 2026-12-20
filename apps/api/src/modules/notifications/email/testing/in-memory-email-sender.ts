import { randomUUID } from 'node:crypto';
import {
  EmailSendError,
  type EmailMessage,
  type EmailSendErrorCode,
  type EmailSendResult,
  type EmailSender,
} from '../domain/email-sender.js';

// In-memory EmailSender for tests (Milestone 1 task 7): keeps every
// accepted message and can fail the next sends with a chosen code, so tests
// prove retries and duplicates without a mail server.

/** A fake sender that records accepted messages. */
export class InMemoryEmailSender implements EmailSender {
  readonly provider = 'local-sink' as const;
  readonly accepted: (EmailMessage & { readonly providerRef: string })[] = [];
  private readonly failures: EmailSendErrorCode[] = [];
  /** Runs inside the next send, before it is accepted (one call only). */
  private during: (() => Promise<void>) | undefined;

  /** Runs `work` inside the next send, before the message is accepted. */
  duringNextSend(work: () => Promise<void>): this {
    this.during = work;
    return this;
  }

  /** The next `count` sends fail with `code` (in order, before any success). */
  failNext(code: EmailSendErrorCode, count = 1): this {
    for (let index = 0; index < count; index += 1) this.failures.push(code);
    return this;
  }

  async send(message: EmailMessage): Promise<EmailSendResult> {
    const failure = this.failures.shift();
    if (failure !== undefined) throw new EmailSendError(failure);
    const during = this.during;
    this.during = undefined;
    await during?.();
    const providerRef = `fake-${randomUUID()}`;
    this.accepted.push({ ...message, providerRef });
    return { providerRef };
  }

  /** Accepted messages to one address. */
  to(address: string): readonly EmailMessage[] {
    return this.accepted.filter((message) => message.to === address);
  }
}
