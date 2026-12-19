import type { OperationalAlert } from '../alerts/alerts.js';
import { alertOnDeadLetters, SqsEventSource, type SqsSender } from './sqs-event-source.js';

// A fake SQS (an outside service behind our interface): it records the
// commands and answers with fixed data. Fake queue URLs only.
const QUEUE = 'http://localhost:4566/000000000000/ivu-local-domain-events';
const DLQ = 'http://localhost:4566/000000000000/ivu-local-domain-events-dlq';

function fakeSqs(answer: (name: string, input: Record<string, unknown>) => unknown) {
  const calls: { name: string; input: Record<string, unknown> }[] = [];
  const sender = {
    send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      calls.push({ name: command.constructor.name, input: command.input });
      return answer(command.constructor.name, command.input);
    },
  } as unknown as SqsSender;
  return { sender, calls };
}

describe('SQS event source (R2-D2, R2-S2)', () => {
  it('reads the deferral count of each message', async () => {
    const { sender } = fakeSqs(() => ({
      Messages: [
        { ReceiptHandle: 'h1', Body: '{}' },
        {
          ReceiptHandle: 'h2',
          Body: '{}',
          MessageAttributes: { ivu_deferrals: { DataType: 'Number', StringValue: '3' } },
        },
        {
          ReceiptHandle: 'h3',
          Body: '{}',
          MessageAttributes: { ivu_deferrals: { StringValue: '-1' } },
        },
      ],
    }));

    const messages = await new SqsEventSource(sender, QUEUE).receive();

    expect(messages.map((message) => message.deferrals)).toEqual([0, 3, 0]);
  });

  it('sends an event again with its delay, count and original attributes, then deletes the original (R3-7)', async () => {
    const { sender, calls } = fakeSqs(() => ({}));

    await new SqsEventSource(sender, QUEUE).requeue(
      {
        handle: 'h1',
        body: '{"a":1}',
        deferrals: 1,
        attributes: {
          event_type: { DataType: 'String', StringValue: 'core.tenant.created' },
          ivu_deferrals: { DataType: 'Number', StringValue: '1' },
        },
      },
      5_000,
      2,
    );

    expect(calls).toEqual([
      {
        name: 'SendMessageCommand',
        input: {
          QueueUrl: QUEUE,
          MessageBody: '{"a":1}',
          DelaySeconds: 900,
          MessageAttributes: {
            event_type: { DataType: 'String', StringValue: 'core.tenant.created' },
            ivu_deferrals: { DataType: 'Number', StringValue: '2' },
          },
        },
      },
      { name: 'DeleteMessageCommand', input: { QueueUrl: QUEUE, ReceiptHandle: 'h1' } },
    ]);
  });

  it('receives a probe of one message and hides messages for a pause (P5-1)', async () => {
    const { sender, calls } = fakeSqs(() => ({ Messages: [] }));
    const source = new SqsEventSource(sender, QUEUE, { waitSeconds: 1 });

    await source.receive(1);
    await source.hide(['h1', 'h2'], 120);

    expect(calls[0]).toMatchObject({
      name: 'ReceiveMessageCommand',
      input: { MaxNumberOfMessages: 1 },
    });
    expect(calls[1]).toEqual({
      name: 'ChangeMessageVisibilityBatchCommand',
      input: {
        QueueUrl: QUEUE,
        Entries: [
          { Id: '0', ReceiptHandle: 'h1', VisibilityTimeout: 120 },
          { Id: '1', ReceiptHandle: 'h2', VisibilityTimeout: 120 },
        ],
      },
    });
  });

  it('treats Failed entries of a visibility change as a failure (R6-N3)', async () => {
    const { sender } = fakeSqs(() => ({
      Successful: [{ Id: '0' }],
      Failed: [{ Id: '1', Code: 'ReceiptHandleIsInvalid', SenderFault: true }],
    }));

    await expect(new SqsEventSource(sender, QUEUE).hide(['h1', 'h2'], 30)).rejects.toThrow(
      /could not be hidden/,
    );
  });

  it('alerts when the dead-letter queue holds messages', async () => {
    const alerts: OperationalAlert[] = [];
    let count = '0';
    const { sender } = fakeSqs(() => ({ Attributes: { ApproximateNumberOfMessages: count } }));

    expect(await alertOnDeadLetters(sender, DLQ, (alert) => alerts.push(alert))).toBe(0);
    count = '2';
    expect(await alertOnDeadLetters(sender, DLQ, (alert) => alerts.push(alert))).toBe(2);

    expect(alerts).toEqual([
      {
        source: 'events',
        code: 'events-dead-lettered',
        subject: 'ivu-local-domain-events-dlq',
        message: '2 message(s) are in the dead-letter queue',
      },
    ]);
  });
});
