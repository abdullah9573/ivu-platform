import {
  ChangeMessageVisibilityBatchCommand,
  DeleteMessageBatchCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import type { AlertSink } from '../alerts/alerts.js';
import {
  MAX_DELAY_SECONDS,
  type EventSource,
  type ReceivedMessage,
} from './domain-event-consumer.js';

// The SQS implementation of EventSource: the queue subscribed to the
// domain-events topic with raw message delivery (docker/aws-emulator init;
// SNS -> SQS with a dead-letter queue after 5 receives).

/** SQS accepts at most 10 messages per receive and per delete batch. */
const SQS_BATCH_LIMIT = 10;
/** Message attribute that counts how often an event was sent again. */
const DEFERRALS_ATTRIBUTE = 'ivu_deferrals';

/** The part of the SQS client the source uses (a stub in unit tests). */
export type SqsSender = Pick<SQSClient, 'send'>;

/** Long-polls one SQS queue. */
export class SqsEventSource implements EventSource {
  constructor(
    private readonly sqs: SqsSender,
    private readonly queueUrl: string,
    private readonly options: {
      readonly waitSeconds?: number;
      readonly visibilitySeconds?: number;
    } = {},
  ) {
    if (!/^https?:\/\/\S+$/.test(queueUrl)) throw new Error('queueUrl must be an SQS queue URL');
  }

  async receive(maxMessages: number = SQS_BATCH_LIMIT): Promise<readonly ReceivedMessage[]> {
    const response = await this.sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: this.queueUrl,
        MaxNumberOfMessages: Math.min(SQS_BATCH_LIMIT, Math.max(1, Math.trunc(maxMessages))),
        WaitTimeSeconds: this.options.waitSeconds ?? 10,
        VisibilityTimeout: this.options.visibilitySeconds ?? 60,
        // All attributes, so a re-sent event keeps the ones SNS set (R3-7).
        MessageAttributeNames: ['All'],
      }),
    );
    return (response.Messages ?? []).flatMap((message) => {
      if (message.ReceiptHandle === undefined || message.Body === undefined) return [];
      const deferrals = Number.parseInt(
        message.MessageAttributes?.[DEFERRALS_ATTRIBUTE]?.StringValue ?? '0',
        10,
      );
      const attributes: Record<string, { DataType: string; StringValue?: string }> = {};
      for (const [name, value] of Object.entries(message.MessageAttributes ?? {})) {
        // String and Number attributes only; the events carry no binary ones.
        if (value.DataType !== undefined && value.StringValue !== undefined) {
          attributes[name] = { DataType: value.DataType, StringValue: value.StringValue };
        }
      }
      return [
        {
          handle: message.ReceiptHandle,
          body: message.Body,
          deferrals: Number.isSafeInteger(deferrals) && deferrals > 0 ? deferrals : 0,
          attributes,
        },
      ];
    });
  }

  async hide(handles: readonly string[], seconds: number): Promise<void> {
    const timeout = Math.min(43_200, Math.max(0, Math.trunc(seconds)));
    for (let start = 0; start < handles.length; start += SQS_BATCH_LIMIT) {
      const chunk = handles.slice(start, start + SQS_BATCH_LIMIT);
      const response = await this.sqs.send(
        new ChangeMessageVisibilityBatchCommand({
          QueueUrl: this.queueUrl,
          Entries: chunk.map((handle, index) => ({
            Id: String(index),
            ReceiptHandle: handle,
            VisibilityTimeout: timeout,
          })),
        }),
      );
      // A batch call succeeds even when some entries fail (R6-N3).
      if ((response.Failed ?? []).length > 0) {
        throw new Error(`${response.Failed!.length} message(s) could not be hidden`);
      }
    }
  }

  async requeue(message: ReceivedMessage, delaySeconds: number, deferrals: number): Promise<void> {
    // Send first, delete second: a failure in between leaves a duplicate,
    // which consumers deduplicate, never a lost event.
    await this.sqs.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: message.body,
        DelaySeconds: Math.min(MAX_DELAY_SECONDS, Math.max(0, Math.trunc(delaySeconds))),
        MessageAttributes: {
          ...message.attributes,
          [DEFERRALS_ATTRIBUTE]: { DataType: 'Number', StringValue: String(Math.trunc(deferrals)) },
        },
      }),
    );
    await this.sqs.send(
      new DeleteMessageCommand({ QueueUrl: this.queueUrl, ReceiptHandle: message.handle }),
    );
  }

  async acknowledge(handles: readonly string[]): Promise<void> {
    for (let start = 0; start < handles.length; start += SQS_BATCH_LIMIT) {
      const chunk = handles.slice(start, start + SQS_BATCH_LIMIT);
      await this.sqs.send(
        new DeleteMessageBatchCommand({
          QueueUrl: this.queueUrl,
          Entries: chunk.map((handle, index) => ({ Id: String(index), ReceiptHandle: handle })),
        }),
      );
    }
  }
}

/**
 * Raises `events-dead-lettered` when the dead-letter queue holds messages
 * (reviews R2-D2, R2-S2): only invalid envelopes should ever land there.
 * Returns the approximate count. Redrive: apps/api/AGENTS.md (Jobs).
 */
export async function alertOnDeadLetters(
  sqs: SqsSender,
  deadLetterQueueUrl: string,
  alert: AlertSink,
): Promise<number> {
  const response = await sqs.send(
    new GetQueueAttributesCommand({
      QueueUrl: deadLetterQueueUrl,
      AttributeNames: ['ApproximateNumberOfMessages'],
    }),
  );
  const count = Number.parseInt(response.Attributes?.ApproximateNumberOfMessages ?? '0', 10);
  if (count > 0) {
    alert({
      source: 'events',
      code: 'events-dead-lettered',
      subject: deadLetterQueueUrl.split('/').pop() ?? 'dead-letter queue',
      message: `${count} message(s) are in the dead-letter queue`,
    });
  }
  return count;
}
