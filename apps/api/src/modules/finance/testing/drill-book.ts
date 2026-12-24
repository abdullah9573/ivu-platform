import { randomUUID } from 'node:crypto';
import { HQ_TENANT_ID, withTransactionContext } from '../../../platform/index.js';
import { MemoryCacheStore } from '../../../platform/cache/testing/memory-cache-store.js';
import type { FakePerson } from '../../../platform/db/testing/identity-fixtures.js';
import { connect } from '../../../platform/db/testing/test-database.js';
import { MIGRATOR_ROLE } from '../../../platform/db/roles.js';
import {
  createFeeSchedule,
  createFeeVersion,
  stepFeeVersion,
} from '../fees/application/fee-schedules.js';
import { draftInvoice, issueInvoice } from '../invoices/application/invoices.js';
import { openAccountingPeriod } from '../ledger/application/ledger-writes.js';
import { startCheckout } from '../payments/application/checkout.js';
import { openProviderAccount } from '../payments/application/provider-accounts.js';
import { WebhookRefusalAudit } from '../payments/application/webhook-refusals.js';
import { receiveWebhook, type WebhookDeps } from '../payments/application/webhooks.js';
import {
  FakePaymentProvider,
  signedFakeWebhook,
} from '../payments/infrastructure/fake-payment-provider.js';
import type { FinanceWriteRequest } from '../shared/application/finance-access.js';
import { idem, type DrillWorld } from './drill-world.js';

// The franchise book of the closure drill (Milestone 1 task 53): the task
// 18 fee and invoice steps and the task 31 checkout and signed webhooks of
// the fake provider, as payments.int.spec.ts and refunds.int.spec.ts drive
// them. The clock of documents and payments is injected (2099); every
// amount and reference is fake.

const XTS = 'XTS';
const SECRET = 'example-webhook-secret-for-tests-only-0000';
const CLOCK = new Date('2099-01-10T09:00:00Z');
const DAY = '2099-01-10';
/** The fixture program authorization (refdata/fixtures/compliance.json). */
const DISCLOSURE = '019b2a02-0000-7000-8000-000000000201';
/** The franchise's own application fee. */
export const FEE_MINOR = '50000';

/** The drill clock of documents and payments. */
export const drillNow = (): Date => CLOCK;

/** The fake provider of the drill (refunds succeed at once). */
export const drillProvider = new FakePaymentProvider({
  nodeEnv: 'test',
  webhookSecret: SECRET,
  toleranceSeconds: 300,
  now: drillNow,
});

/** The franchise book: its provider account and the people who set up fees. */
export interface DrillBook {
  readonly tenantId: string;
  readonly accountRef: string;
  readonly feeOfficer: string;
  readonly feeApprover: string;
}

function feeWrite(personId: string, tenantId: string): FinanceWriteRequest {
  return { caller: { personId, tenantIds: [tenantId] }, tenantId, idempotency: idem() };
}

/** Opens the franchise's book: an accounting year and the fake provider account. */
export async function openBook(world: DrillWorld, tenantId: string): Promise<DrillBook> {
  const book = {
    tenantId,
    accountRef: `acct_drill_${randomUUID().slice(0, 8)}`,
    feeOfficer: randomUUID(),
    feeApprover: randomUUID(),
  };
  await withTransactionContext(
    world.api.writer,
    { tenantIds: [tenantId], personId: book.feeOfficer, scopeAll: false },
    (tx) =>
      openAccountingPeriod(tx, { tenantId, periodStart: '2099-01-01', periodEnd: '2099-12-31' }),
  );
  await withTransactionContext(
    world.api.writer,
    { tenantIds: [HQ_TENANT_ID, tenantId], personId: book.feeOfficer, scopeAll: false },
    (tx) =>
      openProviderAccount(tx, {
        tenantId,
        provider: 'fake',
        accountRef: book.accountRef,
        currency: XTS,
        timeZone: 'UTC',
        configSecretRef: 'ivu/payments/fake/example',
      }),
  );
  return book;
}

async function approvedFeeVersion(world: DrillWorld, book: DrillBook) {
  const schedule = await createFeeSchedule(
    world.api.writer,
    feeWrite(book.feeOfficer, book.tenantId),
    {
      code: `fees-${randomUUID().slice(0, 8)}`,
      name: 'Example application fees',
    },
  );
  const draft = await createFeeVersion(
    world.api.writer,
    feeWrite(book.feeOfficer, book.tenantId),
    schedule.schedule.id,
    {
      effectiveFrom: '2099-01-01',
      currency: XTS,
      items: [
        {
          code: 'application-0',
          description: 'Example fee',
          kind: 'application',
          amountMinor: FEE_MINOR,
        },
      ],
      installmentPlans: [],
    },
  );
  await stepFeeVersion(
    world.api.writer,
    feeWrite(book.feeOfficer, book.tenantId),
    draft.version.id,
    {
      action: 'submit',
    },
  );
  const approved = await stepFeeVersion(
    world.api.writer,
    feeWrite(book.feeApprover, book.tenantId),
    draft.version.id,
    { action: 'approve' },
  );
  return approved.version;
}

/** An issued invoice of the franchise's application fee, billed to the student. */
export async function issuedInvoice(
  world: DrillWorld,
  book: DrillBook,
  student: FakePerson,
): Promise<string> {
  const version = await approvedFeeVersion(world, book);
  const invoice = await draftInvoice(
    world.api.writer,
    world.keyStore,
    feeWrite(book.feeOfficer, book.tenantId),
    {
      studentPersonId: student.personId,
      feeTenantId: book.tenantId,
      feeScheduleVersionId: version.id,
      dueOn: '2099-02-01',
      lines: version.items.map((item) => ({ feeItemId: item.id, quantity: 1 })),
      billTo: { legalName: 'Example Student', address: '1 Example Street, Example Land' },
    },
  );
  await issueInvoice(
    world.api.writer,
    feeWrite(book.feeOfficer, book.tenantId),
    invoice.invoice.id,
    DAY,
    drillNow,
  );
  return invoice.invoice.id;
}

/** Opens a checkout of the whole invoice as its payer; returns the session. */
export async function openCheckout(
  world: DrillWorld,
  student: FakePerson,
  invoiceId: string,
): Promise<string> {
  const { start } = await startCheckout(
    { db: world.api.writer, provider: drillProvider },
    { personId: student.personId },
    idem('POST /v1/me/invoices/{invoiceId}/checkout'),
    invoiceId,
    { amountMinor: FEE_MINOR, disclosureId: DISCLOSURE },
  );
  return start.sessionId;
}

function webhookDeps(world: DrillWorld): WebhookDeps {
  const counters = new MemoryCacheStore(drillNow);
  return {
    db: world.api.writer,
    provider: drillProvider,
    counters,
    ratePerMinute: 10_000,
    refusals: new WebhookRefusalAudit(world.api.writer, counters, drillNow),
    now: drillNow,
  };
}

/** Delivers a signed fake provider event; returns what the webhook did. */
export function deliverWebhook(
  world: DrillWorld,
  event: Parameters<typeof signedFakeWebhook>[1],
): Promise<string> {
  const { body, headers } = signedFakeWebhook(SECRET, event, CLOCK);
  return receiveWebhook(webhookDeps(world), 'fake', body, headers);
}

/** The provider closes an open checkout without a payment. */
export function expireCheckout(world: DrillWorld, book: DrillBook, sessionId: string) {
  return deliverWebhook(world, {
    id: `evt_${randomUUID()}`,
    type: 'checkout.session.expired',
    account: book.accountRef,
    data: { reference: sessionId },
  });
}

async function paymentIdOf(world: DrillWorld, tenantId: string, ref: string): Promise<string> {
  const client = await connect(MIGRATOR_ROLE, world.db);
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE finance.payments NO FORCE ROW LEVEL SECURITY');
    const found = await client.query<{ id: string }>(
      `SELECT id::text FROM finance.payments WHERE tenant_id = $1 AND provider_payment_ref = $2`,
      [tenantId, ref],
    );
    await client.query('ALTER TABLE finance.payments FORCE ROW LEVEL SECURITY');
    await client.query('COMMIT');
    return found.rows[0]!.id;
  } finally {
    await client.end();
  }
}

/** Pays the invoice in full through checkout and the signed webhook; returns the payment. */
export async function payInvoice(
  world: DrillWorld,
  book: DrillBook,
  student: FakePerson,
  invoiceId: string,
): Promise<string> {
  const sessionId = await openCheckout(world, student, invoiceId);
  const ref = `fake_pi_${randomUUID().replaceAll('-', '')}`;
  const outcome = await deliverWebhook(world, {
    id: `evt_${randomUUID()}`,
    type: 'checkout.session.completed',
    account: book.accountRef,
    data: {
      session: `fake_cs_${sessionId.replaceAll('-', '')}`,
      reference: sessionId,
      payment: ref,
      amount_minor: FEE_MINOR,
      currency: XTS,
      captured_at: String(Math.floor(CLOCK.getTime() / 1000) - 60),
    },
  });
  if (outcome !== 'posted') throw new Error(`the payment was not posted: ${outcome}`);
  return paymentIdOf(world, book.tenantId, ref);
}
