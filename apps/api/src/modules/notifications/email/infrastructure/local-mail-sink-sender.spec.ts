import { EmailSendError, LocalEmailSenderError } from '../domain/email-sender.js';
import { LocalMailSinkSender } from './local-mail-sink-sender.js';

// The local mail sink (Milestone 1 task 7): a stand-in that never runs in
// production, and the mapping of Mailpit's answers to fixed codes.

const MESSAGE = {
  from: 'notifications@example.com',
  to: 'person@example.com',
  subject: 'Subject',
  text: 'Body',
  deliveryId: '01900000-0000-7000-8000-0000000000d1',
  templateCode: 'identity.role_granted',
};

function answering(status: number, body: unknown): typeof fetch {
  return () =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
}

describe('LocalMailSinkSender (M1-7, rule "fakes never reach production")', () => {
  it('refuses to be built in production', () => {
    expect(
      () => new LocalMailSinkSender({ nodeEnv: 'production', baseUrl: 'http://localhost:8025' }),
    ).toThrow(LocalEmailSenderError);
  });

  it('posts the message to the send API with the delivery id and template as tags', async () => {
    const calls: { url: string; body: unknown }[] = [];
    const sender = new LocalMailSinkSender({
      nodeEnv: 'test',
      baseUrl: 'http://localhost:8025',
      fetch: (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return answering(200, { ID: 'mailpit-id-1' })(url, init);
      },
    });

    await expect(sender.send(MESSAGE)).resolves.toEqual({ providerRef: 'mailpit-id-1' });
    expect(calls).toEqual([
      {
        url: 'http://localhost:8025/api/v1/send',
        body: {
          From: { Email: 'notifications@example.com' },
          To: [{ Email: 'person@example.com' }],
          Subject: 'Subject',
          Text: 'Body',
          Tags: ['identity.role_granted'],
          Headers: { 'X-IVU-Delivery-Id': MESSAGE.deliveryId },
        },
      },
    ]);
  });

  it.each([
    [503, 'email.throttled', true],
    [500, 'email.unavailable', true],
    [400, 'email.rejected', false],
    [413, 'email.rejected', false],
  ])('maps HTTP %i to %s (retryable: %s)', async (status, code, retryable) => {
    const sender = new LocalMailSinkSender({
      nodeEnv: 'development',
      baseUrl: 'http://localhost:8025/',
      fetch: answering(status, { Error: 'invalid To address: person@example.com' }),
    });

    const error = await sender.send(MESSAGE).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(EmailSendError);
    expect((error as EmailSendError).code).toBe(code);
    expect((error as EmailSendError).retryable).toBe(retryable);
    // The provider's text, which can echo the address, is never kept.
    expect((error as Error).message).not.toContain('@');
  });

  it('treats an unreachable sink or an answer without an id as retryable', async () => {
    const down = new LocalMailSinkSender({
      nodeEnv: 'test',
      baseUrl: 'http://localhost:8025',
      fetch: () => Promise.reject(new TypeError('fetch failed')),
    });
    const odd = new LocalMailSinkSender({
      nodeEnv: 'test',
      baseUrl: 'http://localhost:8025',
      fetch: answering(200, {}),
    });

    await expect(down.send(MESSAGE)).rejects.toMatchObject({ code: 'email.unavailable' });
    await expect(odd.send(MESSAGE)).rejects.toMatchObject({ code: 'email.unavailable' });
  });

  it('keeps a provider id outside the stored format as its hash, so an accepted send is always recorded (N1)', async () => {
    const sender = new LocalMailSinkSender({
      nodeEnv: 'test',
      baseUrl: 'http://localhost:8025',
      fetch: answering(200, { ID: 'id with spaces' }),
    });

    const result = await sender.send(MESSAGE);
    expect(result.providerRef).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});
