import { Logger } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { sql } from 'drizzle-orm';
import {
  withTransactionContext,
  type AlertSink,
  type ContextDatabase,
  type ContextTransaction,
  KeyStoreError,
  type DecryptPrincipal,
  type PersonalDataKeyStore,
  type TenantJobData,
  type TenantJobHandler,
} from '../../../../platform/index.js';
import { readPersonEmail } from '../../../identity/index.js';
import {
  EmailSendError,
  providerRefOf,
  type EmailSender,
} from '../../email/domain/email-sender.js';
import {
  EMAIL_TEMPLATES,
  templateContentHash,
  templateKey,
  type EmailTemplateContent,
} from '../../templates/domain/email-templates.js';
import { renderEmail, TemplateRenderError } from '../../templates/domain/render.js';
import {
  recipientPersonId,
  type NotificationSource,
  type NotificationTrigger,
} from '../domain/notification-trigger.js';
import {
  InAppTemplateError,
  IN_APP_TEMPLATES,
  type InAppTemplateContent,
} from '../../templates/domain/in-app-templates.js';
import {
  InAppTemplateNotFoundError,
  planInAppNotice,
} from '../../in-app/infrastructure/notice-planning.js';
import {
  claimDelivery,
  DeliveryStateError,
  leaseStillHeld,
  markFailed,
  markSent,
  planDelivery,
  readDelivery,
  TemplateNotFoundError,
  type DeliveryRow,
} from '../infrastructure/delivery-store.js';

// The email job (Milestone 1 task 7; data model 2.15; CMS-AWARD-05; database
// design D9, D13, D14; threat model VK-2, OBX-4, TOP-8). For one outbox
// event and its trigger, in the worker as app_worker:
//
// 1. load (the job's transaction, scoped to the job's tenant only): the
//    trigger re-reads its source row under RLS; a row outside the tenant
//    refuses the job (TenantJobWorker);
// 2. after that transaction, in transactions of their own (each touching one
//    module schema, D9):
//    a. plan: claim the delivery key and insert the delivery, once per key,
//       so a redelivered event, a second job or a retry never adds a second
//       message (CMS-AWARD-05); for an in-app trigger, in the same
//       transaction, the in-app notice under its own key (task 59);
//    b. claim: count the attempt and take a short lease; the attempt number
//       fences every later write of this attempt (review S1/D2); a sent,
//       rejected or skipped delivery ends the job here;
//    c. address: the person's email from core.person_pii, decrypted through
//       the key store now and never stored; or the trigger's prepareSend();
//    d. render the pinned template version; check the lease still runs with
//       a margin, else stop without sending; send through the EmailSender;
//    e. record sent (with the provider's id; once the provider accepted, the
//       delivery is never marked failed, D1) or failed (retried with
//       backoff) or rejected (never retried).
//
// Nothing personal is stored or logged: the delivery holds IDs and codes,
// and log lines name the delivery id and an error code only. The one window
// left is a worker that dies after the provider accepted a message and
// before step e: once the lease ends, a retry sends again (SES has no
// idempotency key; decision log 2026-12-20).

/** The locale of every message until persons carry a preferred language. */
export const DEFAULT_LOCALE = 'en';

/** The key-store principal of the email job; its decrypts are metered (D14). */
export const EMAIL_JOB_PRINCIPAL: DecryptPrincipal = {
  kind: 'service',
  id: 'ivu-worker:notifications',
};

/** What the email job needs. */
export interface EmailDeliveryDependencies {
  /** The app_worker writer (D17). */
  readonly db: ContextDatabase;
  readonly sender: EmailSender;
  readonly keyStore: PersonalDataKeyStore;
  readonly fromAddress: string;
  readonly alert: AlertSink;
  /** The template registry; tests pass fixture templates. */
  readonly templates?: Readonly<Record<string, EmailTemplateContent>>;
  /** The in-app template registry (Milestone 1 task 59); tests pass fixture templates. */
  readonly inAppTemplates?: Readonly<Record<string, InAppTemplateContent>>;
  /** Tests only: replace a delivery write to inject a failure. */
  readonly store?: Partial<DeliveryStore>;
}

/** What one run of the email job did. */
export type EmailDeliveryOutcome =
  'sent' | 'already-sent' | 'skipped' | 'inactive' | 'rejected' | 'busy';

/** The exactly-once key of a source and recipient (IDs and codes only). */
export function deliveryKey(templateCode: string, source: NotificationSource): string {
  const recipient = source.recipient.kind === 'person' ? source.recipient.personId : 'subject';
  return `${templateCode}:${source.subjectType}:${source.subjectId}:${recipient}`;
}

/** A message that cannot be built; never retried. */
class ComposeError extends Error {
  override readonly name = 'ComposeError';
}

/** This attempt no longer holds its delivery; it must not send. */
class LeaseLostError extends Error {
  override readonly name = 'LeaseLostError';
}

/** How often recording an accepted message is tried before the job retries. */
const RECORD_SENT_TRIES = 3;

/** The delivery writes the job makes; tests replace one to inject a failure. */
export interface DeliveryStore {
  readonly claimDelivery: typeof claimDelivery;
  readonly leaseStillHeld: typeof leaseStillHeld;
  readonly markSent: typeof markSent;
  readonly markFailed: typeof markFailed;
}

/** Thrown for a retryable failure, so the job is tried again with backoff. */
export class EmailDeliveryRetryError extends Error {
  override readonly name = 'EmailDeliveryRetryError';
}

/** Runs triggers' deliveries (see the steps above). */
export class EmailDeliveryJob {
  private readonly logger = new Logger('EmailDeliveryJob');
  private readonly templates: Readonly<Record<string, EmailTemplateContent>>;
  private readonly inAppTemplates: Readonly<Record<string, InAppTemplateContent>>;
  private readonly store: DeliveryStore;

  constructor(private readonly deps: EmailDeliveryDependencies) {
    this.templates = deps.templates ?? EMAIL_TEMPLATES;
    this.inAppTemplates = deps.inAppTemplates ?? IN_APP_TEMPLATES;
    this.store = { claimDelivery, leaseStillHeld, markSent, markFailed, ...deps.store };
  }

  /** The tenant job handler of one trigger. */
  handler<Source extends NotificationSource>(
    trigger: NotificationTrigger<Source>,
  ): TenantJobHandler<Source> {
    return {
      jobName: trigger.jobName,
      load: (tx, sourceId) => trigger.load(tx, sourceId),
      // Nothing in the job's own transaction: every write is in afterCommit,
      // one module schema per transaction (D9).
      handle: () => Promise.resolve(),
      afterCommit: async (source, job) => {
        await this.deliver(trigger, source, job);
      },
    };
  }

  private inTenant<T>(tenantId: string, work: (tx: ContextTransaction) => Promise<T>): Promise<T> {
    return withTransactionContext(
      this.deps.db,
      { tenantIds: [tenantId], personId: null, scopeAll: false },
      work,
    );
  }

  /**
   * Plans and sends the trigger's message for a verified source row. Throws
   * EmailDeliveryRetryError (retried) or UnrecoverableError (not retried).
   */
  async deliver<Source extends NotificationSource>(
    trigger: NotificationTrigger<Source>,
    source: Source,
    job: Pick<TenantJobData, 'tenantId'>,
  ): Promise<EmailDeliveryOutcome> {
    const tenantId = job.tenantId;
    if (!source.active) return 'inactive';
    const delivery = await this.plan(trigger, source, tenantId);
    if (delivery.status === 'sent') return 'already-sent';
    if (delivery.status === 'skipped') return 'skipped';
    if (delivery.status === 'rejected') return 'rejected';

    const attempt = await this.inTenant(tenantId, (tx) =>
      this.store.claimDelivery(tx, tenantId, delivery.id, this.deps.sender.provider),
    );
    if (attempt === undefined) {
      const now = await this.inTenant(tenantId, (tx) => readDelivery(tx, tenantId, delivery.id));
      if (now?.status === 'sent') return 'already-sent';
      if (now?.status === 'rejected' || now?.status === 'skipped') return now.status;
      // Another attempt holds the lease: try again after it.
      throw new EmailDeliveryRetryError('notifications.delivery_busy');
    }

    let providerRef: string;
    try {
      const message = await this.compose(trigger, source, delivery, tenantId, attempt);
      // The last check before the provider: this attempt still holds the
      // delivery with time to spare, else it stops without sending (S1/D2).
      const held = await this.inTenant(tenantId, (tx) =>
        this.store.leaseStillHeld(tx, tenantId, delivery.id, attempt),
      );
      if (!held) throw new LeaseLostError('notifications.lease_lost');
      providerRef = providerRefOf(
        (await this.deps.sender.send({ ...message, deliveryId: delivery.id })).providerRef,
      );
    } catch (error) {
      if (error instanceof LeaseLostError) {
        this.logger.warn(`delivery ${delivery.id} attempt ${attempt}: ${error.message}`);
        throw new EmailDeliveryRetryError(error.message);
      }
      return this.recordFailure(tenantId, delivery.id, attempt, error);
    }
    // The provider accepted the message: from here on the delivery is never
    // marked failed, so a database hiccup can never cause a second email
    // (review D1/N1).
    return this.recordSent(tenantId, delivery.id, attempt, providerRef);
  }

  /**
   * Plans the email delivery (and the in-app notice) once per key; a
   * missing template or a refused delivery state is not retried (refuse()).
   */
  private async plan<Source extends NotificationSource>(
    trigger: NotificationTrigger<Source>,
    source: Source,
    tenantId: string,
  ): Promise<DeliveryRow> {
    const personId = recipientPersonId(source);
    try {
      // The email and the in-app notice are planned in one transaction
      // (both in the notifications schema, D9), each once per key
      // (CMS-AWARD-05, Milestone 1 task 59).
      return await this.inTenant(tenantId, async (tx) => {
        const planned = await planDelivery(tx, {
          tenantId,
          key: deliveryKey(trigger.templateCode, source),
          templateCode: trigger.templateCode,
          locale: DEFAULT_LOCALE,
          subjectType: source.subjectType,
          subjectId: source.subjectId,
          personId,
        });
        if (trigger.inApp === true) {
          await this.planNoticeBesideEmail(tx, trigger, source, tenantId, personId, planned.id);
        }
        return planned;
      });
    } catch (error) {
      if (error instanceof TemplateNotFoundError || error instanceof DeliveryStateError) {
        return this.refuse(trigger.jobName, source.subjectId, error.message);
      }
      throw error;
    }
  }

  /**
   * Plans the in-app notice next to the email, in a savepoint of the planning
   * transaction (Milestone 1 task 59, review finding 1): a notice that cannot
   * be planned (no person, no reviewed in-app text, a value its kind refuses)
   * is skipped with an alert, and never takes the email, often a mandatory
   * security notice, down with it. Any other error still fails the whole
   * planning, so the job retries both.
   */
  private async planNoticeBesideEmail<Source extends NotificationSource>(
    tx: ContextTransaction,
    trigger: NotificationTrigger<Source>,
    source: Source,
    tenantId: string,
    personId: string | null,
    emailDeliveryId: string,
  ): Promise<void> {
    if (personId === null) {
      this.alertNoticeRefused(
        trigger.jobName,
        source.subjectId,
        'notifications.in_app_needs_person',
      );
      return;
    }
    await tx.execute(sql`SAVEPOINT in_app_notice`);
    try {
      await planInAppNotice(
        tx,
        {
          tenantId,
          personId,
          templateCode: trigger.templateCode,
          locale: DEFAULT_LOCALE,
          subjectType: source.subjectType,
          subjectId: source.subjectId,
          variables: source.variables,
          emailDeliveryId,
        },
        this.inAppTemplates,
      );
      await tx.execute(sql`RELEASE SAVEPOINT in_app_notice`);
    } catch (error) {
      if (error instanceof InAppTemplateNotFoundError || error instanceof InAppTemplateError) {
        // Undoes the notice's key too, so a fixed release can plan it later.
        await tx.execute(sql`ROLLBACK TO SAVEPOINT in_app_notice`);
        this.alertNoticeRefused(trigger.jobName, source.subjectId, error.message);
        return;
      }
      throw error;
    }
  }

  private alertNoticeRefused(jobName: string, subjectId: string, code: string): void {
    this.logger.warn(`${jobName}/${subjectId}: ${code}`);
    this.deps.alert({
      source: 'notifications',
      code: 'notifications-in-app-refused',
      subject: `${jobName}/${subjectId}`,
      message: `no in-app notice could be planned; the email goes on (${code})`,
    });
  }

  /** Records the accepted message, trying a few times before giving up. */
  private async recordSent(
    tenantId: string,
    deliveryId: string,
    attempt: number,
    providerRef: string,
  ): Promise<EmailDeliveryOutcome> {
    for (let round = 1; ; round += 1) {
      try {
        const recorded = await this.inTenant(tenantId, (tx) =>
          this.store.markSent(tx, tenantId, deliveryId, attempt, providerRef),
        );
        if (!recorded) {
          // Another attempt took over after this one's lease ran out; its
          // own outcome stands (the residual window, decision log 2026-12-20).
          this.logger.warn(
            `delivery ${deliveryId} attempt ${attempt}: notifications.lease_lost_after_send`,
          );
        }
        return 'sent';
      } catch {
        if (round >= RECORD_SENT_TRIES) {
          // The row stays `sending` with its lease, so no attempt sends again
          // before the lease ends.
          this.logger.warn(
            `delivery ${deliveryId} attempt ${attempt}: notifications.record_sent_failed`,
          );
          // No `cause`: a database error can carry row values (TOP-8).
          throw new EmailDeliveryRetryError('notifications.record_sent_failed');
        }
      }
    }
  }

  /** Records a failed attempt and throws the matching job error. */
  private async recordFailure(
    tenantId: string,
    deliveryId: string,
    attempt: number,
    error: unknown,
  ): Promise<never> {
    const failure = this.classify(error);
    const recorded = await this.inTenant(tenantId, (tx) =>
      this.store.markFailed(
        tx,
        tenantId,
        deliveryId,
        attempt,
        failure.retry ? 'failed' : 'rejected',
        failure.code,
      ),
    );
    this.logger.warn(`delivery ${deliveryId} attempt ${attempt}: ${failure.code}`);
    if (!recorded) {
      // Another attempt took over: its outcome stands; look again later.
      throw new EmailDeliveryRetryError('notifications.lease_lost');
    }
    if (failure.retry) throw new EmailDeliveryRetryError(failure.code);
    this.deps.alert({
      source: 'notifications',
      code: 'notifications-email-rejected',
      subject: deliveryId,
      message: `an email was rejected for good (${failure.code})`,
    });
    throw new UnrecoverableError(failure.code);
  }

  /** Builds the message; throws a coded error when it cannot be built. */
  private async compose<Source extends NotificationSource>(
    trigger: NotificationTrigger<Source>,
    source: Source,
    delivery: DeliveryRow,
    tenantId: string,
    attempt: number,
  ): Promise<{ from: string; to: string; subject: string; text: string; templateCode: string }> {
    const template =
      this.templates[templateKey(delivery.templateCode, delivery.versionNo, delivery.locale)];
    // The pinned version must be exactly the reviewed content in code.
    if (template === undefined || !templateContentHash(template).equals(delivery.bodySha256)) {
      throw new ComposeError('notifications.template_mismatch');
    }
    const extra = trigger.prepareSend
      ? await trigger.prepareSend(
          {
            db: this.deps.db,
            deliveryId: delivery.id,
            attempt,
            assertLeaseHeld: async () => {
              const held = await this.inTenant(tenantId, (tx) =>
                this.store.leaseStillHeld(tx, tenantId, delivery.id, attempt),
              );
              if (!held) throw new LeaseLostError('notifications.lease_lost');
            },
            // The key store only for a trigger that declares the need (N4).
            ...(trigger.decryptsRecipientAddress === true
              ? { decrypt: { keyStore: this.deps.keyStore, principal: EMAIL_JOB_PRINCIPAL } }
              : {}),
          },
          source,
        )
      : {};
    let address: string | undefined;
    if (source.recipient.kind === 'person') {
      const personId = source.recipient.personId;
      address = await this.inTenant(tenantId, (tx) =>
        readPersonEmail(tx, this.deps.keyStore, EMAIL_JOB_PRINCIPAL, personId),
      );
    } else {
      address = extra.address;
    }
    if (address === undefined) throw new ComposeError('notifications.no_address');
    let rendered;
    try {
      rendered = renderEmail(template, { ...source.variables, ...extra.variables });
    } catch (error) {
      if (error instanceof TemplateRenderError) throw new ComposeError(error.message);
      throw error;
    }
    return {
      from: this.deps.fromAddress,
      to: address,
      subject: rendered.subject,
      text: rendered.text,
      templateCode: template.code,
    };
  }

  private classify(error: unknown): { readonly code: string; readonly retry: boolean } {
    if (error instanceof EmailSendError) return { code: error.code, retry: error.retryable };
    if (error instanceof ComposeError) return { code: error.message, retry: false };
    // The production key store before the KMS store exists: the address can
    // never be read yet, so say so, and keep the delivery retryable (never
    // rejected).
    // TODO(M1-14): re-drive the `failed` deliveries with this code once the
    // KMS-backed key store is live (decision log 2026-12-20).
    if (error instanceof KeyStoreError && error.message === 'keystore.not_configured') {
      return { code: 'notifications.key_store_unavailable', retry: true };
    }
    // A database, key-store or network failure: worth another try.
    return { code: 'notifications.send_failed', retry: true };
  }

  private refuse(jobName: string, subjectId: string, code: string): never {
    this.deps.alert({
      source: 'notifications',
      code: 'notifications-delivery-refused',
      subject: `${jobName}/${subjectId}`,
      message: `no delivery could be planned (${code})`,
    });
    throw new UnrecoverableError(code);
  }
}
