import type { EventPublisher, OutboxEnvelope, PublishOptions } from '../relay/event-publisher.js';

/**
 * Test fake of the event bus: keeps every published envelope in order. It
 * can confirm fewer events than it receives (`confirmAtMost`), throw
 * (`failNext`), or deliver without confirming (`dropAcks`), which is how a
 * lost acknowledgement makes the relay publish the same events again.
 */
export class InMemoryEventPublisher implements EventPublisher {
  /** Every envelope delivered to the bus, duplicates included, in order. */
  readonly delivered: OutboxEnvelope[] = [];
  /** Confirm at most this many events of the next call (then reset). */
  confirmAtMost: number | null = null;
  /** Throw on the next call without delivering anything (then reset). */
  failNext = false;
  /** Deliver everything on the next call but confirm nothing (then reset). */
  dropAcks = false;
  /** Wait this long per event, stopping at the call's deadline (like SNS). */
  delayPerEventMs = 0;
  /** The options of every call, for assertions. */
  readonly calls: PublishOptions[] = [];

  async publish(events: readonly OutboxEnvelope[], options: PublishOptions = {}): Promise<number> {
    this.calls.push(options);
    if (this.delayPerEventMs > 0) {
      let sent = 0;
      for (const event of events) {
        if (
          options.deadline !== undefined &&
          Date.now() + this.delayPerEventMs > options.deadline
        ) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, this.delayPerEventMs));
        this.delivered.push(event);
        sent += 1;
      }
      return sent;
    }
    if (this.failNext) {
      this.failNext = false;
      throw new Error('fake bus unavailable');
    }
    const limit = this.confirmAtMost ?? events.length;
    this.confirmAtMost = null;
    const sent = events.slice(0, this.dropAcks ? events.length : limit);
    this.delivered.push(...sent);
    if (this.dropAcks) {
      this.dropAcks = false;
      return 0;
    }
    return Math.min(limit, events.length);
  }

  /** The ids delivered, in order. */
  ids(): string[] {
    return this.delivered.map((event) => event.id);
  }
}
