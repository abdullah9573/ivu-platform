import type {
  ContextDatabase,
  ContextTransaction,
  OutboxEnvelope,
  TenantSourceRow,
} from '../../../../platform/index.js';

// An outbox event that sends an email (Milestone 1 task 7; database design
// D13; threat model VK-2, OBX-4). Each trigger names its event types, the
// job that handles them and its template, and re-reads its source row under
// row-level security in the job's tenant: the event says only which row to
// look at; the row decides whether and to whom a message goes.

/** Who receives the message. */
export type NotificationRecipient =
  /** A person: the address is their email in core.person_pii, decrypted at send time. */
  | { readonly kind: 'person'; readonly personId: string }
  /**
   * Not a person yet (an invitation): the trigger's prepareSend() gives the
   * address at send time; it is never stored.
   */
  | { readonly kind: 'subject' };

/** The source row of a notification, as the trigger loaded it. */
export interface NotificationSource extends TenantSourceRow {
  /** What the message is about, for example `core.role_grant`. */
  readonly subjectType: string;
  readonly subjectId: string;
  readonly recipient: NotificationRecipient;
  /** False when the source no longer calls for a message (a revoked grant). */
  readonly active: boolean;
  /**
   * The template values known when the job runs, for example a role name.
   * Not personal data; still never stored on the delivery.
   */
  readonly variables: Readonly<Record<string, string>>;
}

/** What prepareSend() adds for one send attempt. Never stored or logged. */
export interface SendTimeData {
  /** The address, for a `subject` recipient. */
  readonly address?: string;
  /** More template values, for example a one-time token. */
  readonly variables?: Readonly<Record<string, string>>;
}

/** Turns one outbox event type into email deliveries. */
export interface NotificationTrigger<Source extends NotificationSource = NotificationSource> {
  /** The tenant job name, a short lower-case code. */
  readonly jobName: string;
  readonly eventTypes: readonly string[];
  /** The source row id in the event (an id, never a scope). */
  sourceId(event: OutboxEnvelope): string;
  readonly templateCode: string;
  /**
   * Re-reads the source row by id in `tx`, whose RLS scope is the job's
   * tenant only (a read in the source module's schema). Null when the row
   * is not visible there: the job is refused.
   */
  load(tx: ContextTransaction, sourceId: string): Promise<Source | null>;
  /**
   * Optional work at send time, once per attempt and after the delivery is
   * claimed, in the source module's own transactions: for example creating
   * an invitation's one-time token so it exists only in the email. The
   * result is put into the message and dropped.
   */
  prepareSend?(
    context: { readonly db: ContextDatabase; readonly deliveryId: string },
    source: Source,
  ): Promise<SendTimeData>;
}
