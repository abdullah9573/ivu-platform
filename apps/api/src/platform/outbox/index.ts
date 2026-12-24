// Public entry point of platform/outbox (database design D13, ADR-009): the
// writer every module uses inside its transaction, the event registry, and
// the relay with its bus interface. The fake bus is exported only from
// ./testing/.
export { writeOutboxEvent } from './writer/outbox-writer.js';
export type { OutboxActor, OutboxEventInput, OutboxWriterOptions } from './writer/outbox-writer.js';
export {
  APPLICANT_NOTICE_KINDS,
  OUTBOX_EVENT_SCHEMAS,
  RENEWAL_NOTICE_KINDS,
  OutboxPayloadError,
  outboxEventSchema,
  validateOutboxPayload,
} from './writer/event-schemas.js';
export type {
  ApplicantNoticeKind,
  OutboxEventSchema,
  OutboxFieldKind,
  OutboxPayload,
  OutboxPayloadErrorCode,
  RenewalNoticeKind,
} from './writer/event-schemas.js';
export { OutboxRelay, OUTBOX_RELAY_LOCK } from './relay/outbox-relay.js';
export type { OutboxRelayOptions, RelayRunResult } from './relay/outbox-relay.js';
export { SnsEventPublisher } from './relay/sns-event-publisher.js';
export type { SnsSender } from './relay/sns-event-publisher.js';
export { uuidv7Time } from './relay/event-publisher.js';
export type { EventPublisher, OutboxEnvelope } from './relay/event-publisher.js';
