import type { PublishBatchCommand } from '@aws-sdk/client-sns';
import type { OutboxEnvelope } from './event-publisher.js';
import { SnsEventPublisher, type SnsSender } from './sns-event-publisher.js';

// A fake SNS (outside service behind our interface, .claude/rules/tests.md):
// it records each PublishBatch call and fails the entries we choose.
const TOPIC = 'arn:aws:sns:us-east-1:000000000000:ivu-local-domain-events';

function event(index: number): OutboxEnvelope {
  const suffix = String(index).padStart(12, '0');
  return {
    id: `019b2a00-0000-7000-8000-${suffix}`,
    tenantId: '019b2a00-0000-7000-8000-00000000a001',
    eventType: 'core.tenant.created',
    schemaVersion: 1,
    aggregateType: 'core.tenant',
    aggregateId: '019b2a00-0000-7000-8000-00000000a002',
    actorType: 'system',
    actorId: null,
    correlationId: null,
    payload: { tenant_type: 'country' },
    occurredAt: '2026-12-19T00:00:00.000Z',
  };
}

class FakeSns {
  readonly calls: PublishBatchCommand['input'][] = [];
  failIds = new Set<string>();

  readonly sender: SnsSender = {
    send: (async (command: PublishBatchCommand) => {
      this.calls.push(command.input);
      const entries = command.input.PublishBatchRequestEntries ?? [];
      return {
        Successful: entries
          .filter((entry) => !this.failIds.has(entry.Id!))
          .map((entry) => ({ Id: entry.Id, MessageId: `m-${entry.Id}` })),
        Failed: entries
          .filter((entry) => this.failIds.has(entry.Id!))
          .map((entry) => ({ Id: entry.Id, Code: 'InternalError', SenderFault: false })),
      };
    }) as unknown as SnsSender['send'],
  };
}

describe('SNS event publisher (D13)', () => {
  it('publishes in order, 10 per call, with the event type and tenant as attributes', async () => {
    const sns = new FakeSns();
    const events = Array.from({ length: 23 }, (_, index) => event(index));

    const confirmed = await new SnsEventPublisher(sns.sender, TOPIC).publish(events);

    expect(confirmed).toBe(23);
    expect(sns.calls.map((call) => call.PublishBatchRequestEntries?.length)).toEqual([10, 10, 3]);
    const first = sns.calls[0]!.PublishBatchRequestEntries![0]!;
    expect(JSON.parse(first.Message!)).toEqual(events[0]);
    expect(first.MessageAttributes).toEqual({
      event_type: { DataType: 'String', StringValue: 'core.tenant.created' },
      tenant_id: { DataType: 'String', StringValue: events[0]!.tenantId },
    });
    expect(sns.calls.every((call) => call.TopicArn === TOPIC)).toBe(true);
  });

  it('confirms only the gap-free prefix when an entry fails, and sends nothing after it', async () => {
    const sns = new FakeSns();
    sns.failIds = new Set(['4']);

    const confirmed = await new SnsEventPublisher(sns.sender, TOPIC).publish(
      Array.from({ length: 15 }, (_, index) => event(index)),
    );

    expect(confirmed).toBe(4);
    expect(sns.calls).toHaveLength(1);
  });

  it('stops at the deadline and returns the prefix confirmed so far (R2-S1)', async () => {
    const sns = new FakeSns();
    const slow: SnsSender = {
      send: (async (command: PublishBatchCommand, options?: { abortSignal?: AbortSignal }) => {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 100);
          options?.abortSignal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        });
        return sns.sender.send(command);
      }) as unknown as SnsSender['send'],
    };

    const confirmed = await new SnsEventPublisher(slow, TOPIC).publish(
      Array.from({ length: 50 }, (_, index) => event(index)),
      { deadline: Date.now() + 250 },
    );

    // Two calls of 10 fit in 250 ms; the third is cut short at the deadline.
    expect(confirmed).toBe(20);
    expect(sns.calls).toHaveLength(2);
  });

  it('refuses a value that is not an SNS topic ARN', () => {
    const sns = new FakeSns();
    expect(() => new SnsEventPublisher(sns.sender, 'ivu-local-domain-events')).toThrow(/topicArn/);
  });
});
