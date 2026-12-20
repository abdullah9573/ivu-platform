import type { SendEmailCommand } from '@aws-sdk/client-sesv2';
import { EmailSendError } from '../domain/email-sender.js';
import { createEmailSender } from './email-sender-factory.js';
import { LocalMailSinkSender } from './local-mail-sink-sender.js';
import { SesEmailSender, sesErrorCode } from './ses-email-sender.js';

// The SES adapter (Milestone 1 task 7): a plain-text SendEmail with IDs as
// tags, and SES errors mapped to fixed codes without provider text.

const MESSAGE = {
  from: 'notifications@example.com',
  to: 'person@example.com',
  subject: 'Subject',
  text: 'Body',
  deliveryId: '01900000-0000-7000-8000-0000000000d2',
  templateCode: 'identity.role_granted',
};

function sesError(name: string, status?: number): Error {
  const error = new Error('Email address is not verified: person@example.com');
  error.name = name;
  if (status !== undefined) {
    (error as Error & { $metadata: unknown }).$metadata = { httpStatusCode: status };
  }
  return error;
}

describe('SesEmailSender (M1-7)', () => {
  it('sends one plain-text message with the delivery id and template as tags', async () => {
    const sent: SendEmailCommand[] = [];
    const sender = new SesEmailSender({
      region: 'us-east-1',
      client: {
        send: (command) => {
          sent.push(command);
          return Promise.resolve({ MessageId: '0100018c-example-message-id' });
        },
      },
    });

    await expect(sender.send(MESSAGE)).resolves.toEqual({
      providerRef: '0100018c-example-message-id',
    });
    expect(sent[0]!.input).toEqual({
      FromEmailAddress: 'notifications@example.com',
      Destination: { ToAddresses: ['person@example.com'] },
      Content: {
        Simple: {
          Subject: { Data: 'Subject', Charset: 'UTF-8' },
          Body: { Text: { Data: 'Body', Charset: 'UTF-8' } },
        },
      },
      EmailTags: [
        { Name: 'delivery_id', Value: MESSAGE.deliveryId },
        { Name: 'template', Value: 'identity_role_granted' },
      ],
    });
  });

  it.each([
    ['TooManyRequestsException', undefined, 'email.throttled', true],
    ['SendingPausedException', undefined, 'email.unavailable', true],
    ['MessageRejected', undefined, 'email.rejected', false],
    ['MailFromDomainNotVerifiedException', undefined, 'email.sender_not_allowed', false],
    ['SomethingNew', 400, 'email.rejected', false],
    ['SomethingNew', 503, 'email.unavailable', true],
    ['TypeError', undefined, 'email.unavailable', true],
  ])('maps %s (HTTP %s) to %s (retryable: %s)', async (name, status, code, retryable) => {
    expect(sesErrorCode(sesError(name, status))).toBe(code);
    const sender = new SesEmailSender({
      region: 'us-east-1',
      client: { send: () => Promise.reject(sesError(name, status)) },
    });

    const error = await sender.send(MESSAGE).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(EmailSendError);
    expect((error as EmailSendError).retryable).toBe(retryable);
    expect((error as Error).message).not.toContain('@');
  });
});

describe('createEmailSender (M1-7)', () => {
  it('builds SES or the local mail sink from the validated config', () => {
    const base = { AWS_REGION: 'us-east-1', EMAIL_LOCAL_SINK_URL: 'http://localhost:8025' };

    expect(
      createEmailSender({ ...base, NODE_ENV: 'production', EMAIL_PROVIDER: 'ses' }),
    ).toBeInstanceOf(SesEmailSender);
    expect(
      createEmailSender({ ...base, NODE_ENV: 'development', EMAIL_PROVIDER: 'local-sink' }),
    ).toBeInstanceOf(LocalMailSinkSender);
    // Even if a config slipped past validation, the sink refuses production.
    expect(() =>
      createEmailSender({ ...base, NODE_ENV: 'production', EMAIL_PROVIDER: 'local-sink' }),
    ).toThrow('notifications.local_mail_sink_outside_development');
  });
});
