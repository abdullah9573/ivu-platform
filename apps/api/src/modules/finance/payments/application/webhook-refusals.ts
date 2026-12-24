import { Logger } from '@nestjs/common';
import {
  HQ_TENANT_ID,
  webhookRefusalKey,
  withTransactionContext,
  writeAuditEvent,
  type CounterStore,
  type Database,
} from '../../../../platform/index.js';
import type { WebhookRefusedError } from '../domain/webhook-signature.js';
import { PAYMENT_WEBHOOK_SERVICE_PRINCIPAL_ID } from './payment-access.js';

// Refused webhooks, audited aggregated (Milestone 1 task 31; database design
// D6 "Webhooks", D12; threat model INT-1, AUD-7). A refused webhook has no
// tenant and is never stored, so it is audited on the HQ stream as
// `finance.webhook.refused`. A forger can send any number of them, so the
// refusals of one provider and reason are counted per one-minute window and
// an audit event is written only at the 1st, 10th, 100th, ... refusal of
// the window, carrying the count so far: a flood costs a handful of audit
// rows and still shows its size. The counter lives in Valkey (shared by
// every API instance); if Valkey fails, a per-process counter takes over.

/** The window of one aggregate. */
export const REFUSAL_WINDOW_MS = 60_000;

/** True at 1, 10, 100, ...: the counts that are audited. */
export function isAuditedCount(count: number): boolean {
  if (!Number.isSafeInteger(count) || count < 1) return false;
  let value = count;
  while (value % 10 === 0) value /= 10;
  return value === 1;
}

/** Counts and audits refused webhooks. */
export class WebhookRefusalAudit {
  private readonly logger = new Logger('PaymentWebhooks');
  private readonly local = new Map<string, number>();
  private localWindow = 0;

  constructor(
    private readonly db: Database,
    private readonly counters: CounterStore,
    private readonly now: () => Date,
  ) {}

  /** Counts one refusal; writes the aggregate audit event when the count calls for one. */
  async record(provider: string, reason: WebhookRefusedError['reason']): Promise<void> {
    const at = this.now();
    const windowStart = at.getTime() - (at.getTime() % REFUSAL_WINDOW_MS);
    let count: number;
    try {
      ({ count } = await this.counters.increment(
        webhookRefusalKey(provider, reason, windowStart),
        REFUSAL_WINDOW_MS + 5_000,
      ));
    } catch {
      count = this.countLocally(`${provider}:${reason}`, windowStart);
    }
    // The reason is logged, never the request (it may be forged content).
    if (!isAuditedCount(count)) return;
    this.logger.warn({ provider, reason, count }, 'Payment webhook refused');
    await withTransactionContext(
      this.db,
      {
        tenantIds: [HQ_TENANT_ID],
        personId: null,
        servicePrincipalId: PAYMENT_WEBHOOK_SERVICE_PRINCIPAL_ID,
        scopeAll: false,
      },
      (tx) =>
        writeAuditEvent(tx, {
          tenantId: HQ_TENANT_ID,
          occurredAt: at,
          category: 'finance',
          action: 'finance.webhook.refused',
          outcome: 'denied',
          reasonCode: `finance.webhook.${reason}`,
          severity: count >= 100 ? 'high' : 'medium',
          actor: { type: 'service', id: PAYMENT_WEBHOOK_SERVICE_PRINCIPAL_ID },
          route: '/v1/payment-webhooks/:provider',
          details: {
            kind: 'plain',
            schemaVersion: 1,
            values: {
              count,
              provider,
              reason,
              window_start: new Date(windowStart).toISOString(),
            },
          },
        }),
    );
  }

  private countLocally(key: string, windowStart: number): number {
    if (windowStart !== this.localWindow) {
      this.local.clear();
      this.localWindow = windowStart;
    }
    const count = (this.local.get(key) ?? 0) + 1;
    this.local.set(key, count);
    return count;
  }
}
