import { PublishBatchCommand, type SNSClient } from '@aws-sdk/client-sns';
import type { EventPublisher, OutboxEnvelope, PublishOptions } from './event-publisher.js';

// The SNS implementation of the event bus (architecture: outbox to SNS/SQS).
// Locally it talks to the Floci emulator (docker/aws-emulator, topic
// `ivu-local-domain-events`); in AWS to the real topic with the task role.
// The message body is the JSON envelope (IDs and codes only, D13); the event
// type and tenant also go into message attributes, so a subscription can
// filter without reading the body (threat model OBX-1: consumers accept only
// their expected events).

/** SNS accepts at most 10 entries per PublishBatch call. */
const SNS_BATCH_LIMIT = 10;
const TOPIC_ARN = /^arn:aws:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]{1,256}$/;

/** The part of the SNS client the publisher uses (a stub in unit tests). */
export type SnsSender = Pick<SNSClient, 'send'>;

/** Publishes outbox envelopes to one SNS topic, in order, 10 per call. */
export class SnsEventPublisher implements EventPublisher {
  constructor(
    private readonly sns: SnsSender,
    private readonly topicArn: string,
  ) {
    if (!TOPIC_ARN.test(topicArn)) throw new Error('topicArn must be an SNS topic ARN');
  }

  async publish(events: readonly OutboxEnvelope[], options: PublishOptions = {}): Promise<number> {
    let confirmed = 0;
    for (let start = 0; start < events.length; start += SNS_BATCH_LIMIT) {
      // The relay's transaction must end within its time budget (R2-S1):
      // stop between calls, and cut a call short, when the deadline passes;
      // the cursor then moves over what was confirmed.
      const remaining = options.deadline === undefined ? undefined : options.deadline - Date.now();
      if (remaining !== undefined && remaining <= 0) return confirmed;
      const chunk = events.slice(start, start + SNS_BATCH_LIMIT);
      // Detect the deadline by the signal itself, not by the error's name,
      // which differs between SDK versions (review R3-7).
      const signal = remaining === undefined ? undefined : AbortSignal.timeout(remaining);
      let response;
      try {
        response = await this.sns.send(
          new PublishBatchCommand({
            TopicArn: this.topicArn,
            PublishBatchRequestEntries: chunk.map((event, index) => ({
              Id: String(index),
              Message: JSON.stringify(event),
              MessageAttributes: {
                event_type: { DataType: 'String', StringValue: event.eventType },
                tenant_id: { DataType: 'String', StringValue: event.tenantId },
              },
            })),
          }),
          signal === undefined ? {} : { abortSignal: signal },
        );
      } catch (error) {
        // A call aborted at the deadline confirms nothing more; any other
        // failure after a confirmed prefix also returns that prefix.
        if (confirmed > 0 || signal?.aborted === true) {
          return confirmed;
        }
        throw error;
      }
      const succeeded = new Set((response.Successful ?? []).map((entry) => entry.Id));
      // Count the gap-free prefix only: the relay must never move its cursor
      // past an event that was not published.
      for (let index = 0; index < chunk.length; index += 1) {
        if (!succeeded.has(String(index))) return confirmed;
        confirmed += 1;
      }
    }
    return confirmed;
  }
}
