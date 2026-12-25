import type {
  ContextDatabase,
  ContextTransaction,
  DecryptPrincipal,
  OutboxEnvelope,
  PersonalDataKeyStore,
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
   * The trigger's prepareSend() gives the address at send time; it is never
   * stored. Either not a person yet (an invitation: no `personId`), or a
   * person whose address only the source module may read (a removal alert's
   * security auditor, Milestone 1 task 4): `personId` then names them, for
   * the delivery row, the preferences and the in-app notice (task 59).
   */
  | { readonly kind: 'subject'; readonly personId?: string };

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

/** What prepareSend() gets for one send attempt. */
export interface SendTimeContext {
  /** The app_worker writer, for the source module's own transactions. */
  readonly db: ContextDatabase;
  readonly deliveryId: string;
  /**
   * This attempt's number; it only grows for a delivery. A trigger that
   * writes at send time, such as a one-time token that replaces the previous
   * one, fences that write with it, so an attempt that lost its lease never
   * overwrites what a later attempt sent (Milestone 2 task 3, review
   * finding 1).
   */
  readonly attempt: number;
  /**
   * Throws (the attempt then retries without sending) unless this attempt
   * still holds the delivery with time to spare; called right before a
   * send-time write (in its own transaction: D9 keeps the notifications and
   * source modules apart).
   */
  readonly assertLeaseHeld: () => Promise<void>;
  /**
   * The job's key store and its metered principal, given only to a trigger
   * that declares `decryptsRecipientAddress` (Milestone 1 task 4: HQ holders
   * without a staff link; PR #41 review N4). The address is never stored.
   */
  readonly decrypt?: {
    readonly keyStore: PersonalDataKeyStore;
    readonly principal: DecryptPrincipal;
  };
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
  prepareSend?(context: SendTimeContext, source: Source): Promise<SendTimeData>;
  /**
   * True for a trigger whose prepareSend() reads and decrypts its
   * recipient's address itself; only such a trigger gets the key store.
   */
  readonly decryptsRecipientAddress?: true;
  /**
   * True when the message also goes to the person's in-app list (Milestone 1
   * task 59, CMS-AWARD-05): the template needs an in-app version, and the
   * recipient must be a person. Values the email gets only at send time
   * never reach the notice.
   */
  readonly inApp?: true;
}

/** The person a source's message is for, or null for a recipient who is not a person yet. */
export function recipientPersonId(source: NotificationSource): string | null {
  return source.recipient.personId ?? null;
}
