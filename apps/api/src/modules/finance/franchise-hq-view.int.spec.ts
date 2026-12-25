import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import type { CreateFeeVersionRequest } from '@ivu/contracts';
import {
  HQ_TENANT_ID,
  idempotencyRequestHash,
  withTransactionContext,
  type DatabaseClients,
} from '../../platform/index.js';
import { FIXTURE_PROGRAM_VERSION } from '../../platform/db/testing/catalog-fixtures.js';
import {
  asOwnerRole,
  bootstrapGrant,
  createNetworkTenant,
  fakeEmail,
  registerFakePerson,
  seedTestCountry,
} from '../../platform/db/testing/identity-fixtures.js';
import { connect, createTestClients } from '../../platform/db/testing/test-database.js';
import { MIGRATOR_ROLE } from '../../platform/db/roles.js';
import { makeTestStudent } from '../../platform/db/testing/student-fixtures.js';
import { LocalKeyStore } from '../../platform/key-store/testing/local-key-store.js';
import { MemoryCacheStore } from '../../platform/cache/testing/memory-cache-store.js';
import { createCalendar, createIntake, createSession } from '../sis/index.js';
import {
  createFeeSchedule,
  createFeeVersion,
  stepFeeVersion,
} from './fees/application/fee-schedules.js';
import { decideCreditNote, requestCreditNote } from './invoices/application/credit-notes.js';
import { draftInvoice, issueInvoice } from './invoices/application/invoices.js';
import { openAccountingPeriod } from './ledger/application/ledger-writes.js';
import { startCheckout } from './payments/application/checkout.js';
import { openProviderAccount } from './payments/application/provider-accounts.js';
import { WebhookRefusalAudit } from './payments/application/webhook-refusals.js';
import { receiveWebhook } from './payments/application/webhooks.js';
import {
  FakePaymentProvider,
  signedFakeWebhook,
} from './payments/infrastructure/fake-payment-provider.js';
import { readFranchiseHqView } from './reports/application/franchise-hq-view.js';
import type { FinanceWriteRequest } from './shared/application/finance-access.js';

// A franchise's view of the HQ book against the real database (Milestone 2
// task 8b; CMS-FIN-06, OPS-01, TEN-01; decision log 2026-12-27, Milestone 1
// task 66 open question 1). HQ collects tuition into its own book (Q-8);
// each franchise's finance staff see only its own linked students' HQ-book
// invoices, with HQ-default tuition counted for the franchise, and never
// another franchise's or anyone else's; the database checks the caller's
// report code again. People, amounts and tenants are fake.
// scratch_franchise_hq_view is used only by this file.

const DB = 'scratch_franchise_hq_view';
const XTS = 'XTS';
const DAY = '2027-01-10';
const CLOCK = new Date(`${DAY}T09:00:00Z`);
const YEAR = { periodFrom: '2027-01-01', periodTo: '2027-12-31' } as const;
const SECRET = 'example-webhook-secret-for-tests-only-0000';
const HQ_ACCOUNT = `acct_example_hq_${randomUUID().slice(0, 8)}`;

async function problemOf(call: Promise<unknown>): Promise<{ status: number; code: unknown }> {
  try {
    await call;
  } catch (error) {
    if (error instanceof HttpException) {
      return { status: error.getStatus(), code: (error.getResponse() as { code?: unknown }).code };
    }
    throw error;
  }
  throw new Error('expected the call to fail');
}

describe('a franchise view of the HQ book (M2-8b, CMS-FIN-06, OPS-01)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  const provider = new FakePaymentProvider({
    nodeEnv: 'test',
    webhookSecret: SECRET,
    toleranceSeconds: 300,
    now: () => CLOCK,
  });
  let api: DatabaseClients;
  let franchiseA: string;
  let franchiseB: string;
  let officerA: string;
  let officerB: string;
  let studentA: string;
  let studentB: string;
  let intakeId: string;
  const feeOfficer = randomUUID();
  const feeApprover = randomUUID();
  let hqDefault: Awaited<ReturnType<typeof tuitionVersion>>;
  let localA: Awaited<ReturnType<typeof tuitionVersion>>;

  function writeRequest(
    personId: string,
    tenantId: string,
    scope = [tenantId],
  ): FinanceWriteRequest {
    const key = `test-${randomUUID()}`;
    return {
      caller: { personId, tenantIds: scope },
      tenantId,
      idempotency: {
        key,
        route: 'POST /v1/tenants/{tenantId}/test',
        requestHash: idempotencyRequestHash({ method: 'POST', route: '/test', body: key }),
      },
    };
  }

  /** A person with an approved grant of `roleCode` on `tenantId` (standard unless `breakGlass`). */
  async function staff(tenantId: string, roleCode: string, breakGlass = false): Promise<string> {
    const person = await registerFakePerson(api, keyStore, fakeEmail(roleCode));
    const runbook = await registerFakePerson(api, keyStore, fakeEmail('runbook'));
    const second = await registerFakePerson(api, keyStore, fakeEmail('runbook-b'));
    const membershipId = randomUUID();
    await asOwnerRole(DB, 'fn_core_memberships', (client) =>
      client.query(
        `INSERT INTO core.memberships (tenant_id, id, person_id, kind, origin, valid_from)
         VALUES ($1, $2, $3, 'staff', 'seed', now() - interval '1 day')`,
        [tenantId, membershipId, person.personId],
      ),
    );
    await bootstrapGrant(DB, {
      tenantId,
      membershipId,
      roleCode,
      requestedBy: runbook.personId,
      approvedBy: second.personId,
      ...(breakGlass
        ? {
            breakGlass: {
              secondApprovedBy: (await registerFakePerson(api, keyStore, fakeEmail('runbook-c')))
                .personId,
              validTo: new Date(Date.now() + 3_600_000),
            },
          }
        : {}),
    });
    return person.personId;
  }

  /** An approved tuition version of `amount` for the intake, owned by `owner`. */
  async function tuitionVersion(owner: string, amount: string) {
    const schedule = await createFeeSchedule(api.writer, writeRequest(feeOfficer, owner), {
      code: `fees-${randomUUID().slice(0, 8)}`,
      name: 'Example tuition',
    });
    const body: CreateFeeVersionRequest = {
      effectiveFrom: '2027-01-01',
      currency: XTS,
      items: [
        {
          code: 'tuition',
          description: 'Example tuition',
          kind: 'tuition',
          amountMinor: amount,
          intakeId,
        },
      ],
      installmentPlans: [],
    };
    const draft = await createFeeVersion(
      api.writer,
      writeRequest(feeOfficer, owner),
      schedule.schedule.id,
      body,
    );
    await stepFeeVersion(api.writer, writeRequest(feeOfficer, owner), draft.version.id, {
      action: 'submit',
    });
    return (
      await stepFeeVersion(api.writer, writeRequest(feeApprover, owner), draft.version.id, {
        action: 'approve',
      })
    ).version;
  }

  /** An HQ-book invoice for `student` priced from `version` of `feeOwner`. */
  async function hqInvoice(
    student: string,
    feeOwner: string,
    version: Awaited<ReturnType<typeof tuitionVersion>>,
  ): Promise<string> {
    const scope = [HQ_TENANT_ID, franchiseA, franchiseB];
    const draft = await draftInvoice(
      api.writer,
      keyStore,
      writeRequest(feeOfficer, HQ_TENANT_ID, scope),
      {
        studentPersonId: student,
        feeTenantId: feeOwner,
        feeScheduleVersionId: version.id,
        dueOn: '2027-02-01',
        lines: [{ feeItemId: version.items[0]!.id, quantity: 1 }],
        billTo: { legalName: 'Example Student', address: '1 Example Street, Example Land' },
      },
    );
    await issueInvoice(
      api.writer,
      writeRequest(feeOfficer, HQ_TENANT_ID, scope),
      draft.invoice.id,
      DAY,
      () => CLOCK,
    );
    return draft.invoice.id;
  }

  const view = (
    personId: string,
    scope: string[],
    tenantId: string,
    reportCode: 'receivables_ageing' | 'invoices_collected',
  ) =>
    readFranchiseHqView(api.writer, { personId, tenantIds: scope }, { tenantId, reportCode }, YEAR);

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    franchiseA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    franchiseB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');
    await withTransactionContext(
      api.writer,
      { tenantIds: [HQ_TENANT_ID], personId: feeOfficer, scopeAll: false },
      (tx) =>
        openAccountingPeriod(tx, {
          tenantId: HQ_TENANT_ID,
          periodStart: '2027-01-01',
          periodEnd: '2027-12-31',
        }),
    );
    await withTransactionContext(
      api.writer,
      { tenantIds: [HQ_TENANT_ID], personId: feeOfficer, scopeAll: false },
      (tx) =>
        openProviderAccount(tx, {
          tenantId: HQ_TENANT_ID,
          provider: 'fake',
          accountRef: HQ_ACCOUNT,
          currency: XTS,
          timeZone: 'UTC',
          configSecretRef: 'ivu/payments/fake/example',
        }),
    );
    const structure = () => {
      const key = `test-${randomUUID()}`;
      return {
        caller: { personId: randomUUID(), tenantIds: [HQ_TENANT_ID] },
        idempotency: {
          key,
          route: 'POST /v1/test',
          requestHash: idempotencyRequestHash({ method: 'POST', route: '/test', body: key }),
        },
      };
    };
    const calendar = await createCalendar(api.writer, structure(), {
      code: 'CAL-HQVIEW',
      name: 'Example calendar',
    });
    const session = await createSession(api.writer, structure(), calendar.value.id, {
      sessionType: 'term',
      code: 'T2027-HQVIEW',
      name: 'Example term 2027',
      startsOn: '2027-01-01',
      endsOn: '2027-06-30',
      timezone: 'UTC',
    });
    intakeId = (
      await createIntake(api.writer, structure(), {
        programVersionId: FIXTURE_PROGRAM_VERSION,
        sessionId: session.value.id,
        applicationDeadline: '2026-12-01T00:00:00Z',
      })
    ).value.id;
    studentA = randomUUID();
    studentB = randomUUID();
    await makeTestStudent(DB, { personId: studentA, tenantId: franchiseA, intakeId });
    await makeTestStudent(DB, { personId: studentB, tenantId: franchiseB, intakeId });
    officerA = await staff(franchiseA, 'finance_officer');
    officerB = await staff(franchiseB, 'finance_officer');
    hqDefault = await tuitionVersion(HQ_TENANT_ID, '100000');
    localA = await tuitionVersion(franchiseA, '30000');
    await hqInvoice(studentA, HQ_TENANT_ID, hqDefault);
    await hqInvoice(studentA, franchiseA, localA);
    await hqInvoice(studentB, HQ_TENANT_ID, hqDefault);
  }, 240_000);

  afterAll(async () => {
    await api?.close();
  });

  it('shows each franchise only its own students, with HQ-default tuition counted for it (OPS-01)', async () => {
    const collectedA = await view(officerA, [franchiseA], franchiseA, 'invoices_collected');
    expect(collectedA.rows).toEqual([[franchiseA, intakeId, XTS, '2', '130000', '0']]);
    const ageingA = await view(officerA, [franchiseA], franchiseA, 'receivables_ageing');
    // Due 2027-02-01: more than 90 days late at the end of 2027.
    expect(ageingA.rows).toEqual([[studentA, XTS, '0', '0', '0', '0', '130000', '130000']]);

    const collectedB = await view(officerB, [franchiseB], franchiseB, 'invoices_collected');
    expect(collectedB.rows).toEqual([[franchiseB, intakeId, XTS, '1', '100000', '0']]);
    const ageingB = await view(officerB, [franchiseB], franchiseB, 'receivables_ageing');
    expect(ageingB.rows.map((row) => row[0])).toEqual([studentB]);
  });

  it('refuses another franchise, HQ itself and a person without the report code, in the database (TEN-01)', async () => {
    // A route bug that let officer A ask for franchise B: refused below.
    expect(await problemOf(view(officerA, [franchiseA], franchiseB, 'invoices_collected'))).toEqual(
      {
        status: 403,
        code: 'finance.report_permission',
      },
    );
    expect(
      await problemOf(
        view(officerA, [franchiseA, HQ_TENANT_ID], HQ_TENANT_ID, 'invoices_collected'),
      ),
    ).toEqual({ status: 403, code: 'finance.report_permission' });
    expect(
      await problemOf(view(randomUUID(), [franchiseA], franchiseA, 'receivables_ageing')),
    ).toEqual({
      status: 403,
      code: 'finance.report_permission',
    });
  });

  it('refuses a period longer than a year', async () => {
    expect(
      await problemOf(
        readFranchiseHqView(
          api.writer,
          { personId: officerA, tenantIds: [franchiseA] },
          { tenantId: franchiseA, reportCode: 'invoices_collected' },
          { periodFrom: '2026-01-01', periodTo: '2027-12-31' },
        ),
      ),
    ).toEqual({ status: 422, code: 'finance.report_period_invalid' });
  });

  /** Runs `sql` on sis links as the table owner, past its guards (test fixture only). */
  async function asLinkOwner(statements: readonly [string, unknown[]][]): Promise<void> {
    const client = await connect(MIGRATOR_ROLE, DB);
    try {
      await client.query('BEGIN');
      await client.query('ALTER TABLE sis.student_tenant_links NO FORCE ROW LEVEL SECURITY');
      // A repair past the link guard (test fixture only): it lets the test
      // move a link's start so that two franchises' eras meet exactly.
      await client.query('ALTER TABLE sis.student_tenant_links DISABLE TRIGGER USER');
      for (const [text, values] of statements) await client.query(text, values);
      await client.query('ALTER TABLE sis.student_tenant_links ENABLE TRIGGER USER');
      await client.query('ALTER TABLE sis.student_tenant_links FORCE ROW LEVEL SECURITY');
      await client.query('COMMIT');
    } finally {
      await client.end();
    }
  }

  it('counts each invoice only for the franchise that held the student when it was issued (TEN-01)', async () => {
    const mover = randomUUID();
    await makeTestStudent(DB, { personId: mover, tenantId: franchiseA, intakeId });
    const beforeA = await view(officerA, [franchiseA], franchiseA, 'invoices_collected');
    const beforeB = await view(officerB, [franchiseB], franchiseB, 'invoices_collected');
    // At franchise A: HQ-default and A's local tuition.
    await hqInvoice(mover, HQ_TENANT_ID, hqDefault);
    await hqInvoice(mover, franchiseA, localA);
    // The move: A's link closes, then the student studies through B (its own
    // enrollment and link, opened only now, so the eras never overlap).
    await asLinkOwner([
      [
        `UPDATE sis.student_tenant_links SET valid_to = now()
          WHERE student_id = $1 AND tenant_id = $2 AND valid_to IS NULL`,
        [mover, franchiseA],
      ],
    ]);
    await makeTestStudent(DB, { personId: mover, tenantId: franchiseB, intakeId });
    await asLinkOwner([
      [
        `UPDATE sis.student_tenant_links SET valid_from = now()
          WHERE student_id = $1 AND tenant_id = $2 AND valid_to IS NULL`,
        [mover, franchiseB],
      ],
    ]);
    // At franchise B: HQ-default tuition only.
    await hqInvoice(mover, HQ_TENANT_ID, hqDefault);
    const afterA = await view(officerA, [franchiseA], franchiseA, 'invoices_collected');
    const afterB = await view(officerB, [franchiseB], franchiseB, 'invoices_collected');
    const issued = (report: typeof afterA) => BigInt(report.rows[0]?.[4] ?? '0');
    // A gains its two invoices (100000 + 30000), B only the one after the move.
    expect(issued(afterA) - issued(beforeA)).toBe(130000n);
    expect(issued(afterB) - issued(beforeB)).toBe(100000n);
    const ageingB = await view(officerB, [franchiseB], franchiseB, 'receivables_ageing');
    expect(ageingB.rows.find((row) => row[0] === mover)?.[7]).toBe('100000');
  });

  it('ignores exam and support centre links (task 28b)', async () => {
    const visitor = randomUUID();
    await makeTestStudent(DB, { personId: visitor, tenantId: franchiseA, intakeId });
    await makeTestStudent(DB, { personId: visitor, tenantId: franchiseB, reason: 'exam_centre' });
    await hqInvoice(visitor, HQ_TENANT_ID, hqDefault);
    const ageingB = await view(officerB, [franchiseB], franchiseB, 'receivables_ageing');
    expect(ageingB.rows.map((row) => row[0])).not.toContain(visitor);
    const ageingA = await view(officerA, [franchiseA], franchiseA, 'receivables_ageing');
    expect(ageingA.rows.map((row) => row[0])).toContain(visitor);
  });

  it('takes credit notes off what the franchise sees as owed (CMS-FIN-06)', async () => {
    const credited = randomUUID();
    await makeTestStudent(DB, { personId: credited, tenantId: franchiseA, intakeId });
    const invoiceId = await hqInvoice(credited, HQ_TENANT_ID, hqDefault);
    const scope = [HQ_TENANT_ID, franchiseA, franchiseB];
    const requested = await requestCreditNote(
      api.writer,
      writeRequest(feeOfficer, HQ_TENANT_ID, scope),
      invoiceId,
      {
        reasonCode: 'withdrawal',
        lines: [{ invoiceLineNo: 1, amountMinor: '40000' }],
      },
    );
    await decideCreditNote(
      api.writer,
      writeRequest(feeApprover, HQ_TENANT_ID, scope),
      requested.creditNote.id,
      { action: 'approve', issuedOn: DAY },
      () => CLOCK,
    );
    const ageingA = await view(officerA, [franchiseA], franchiseA, 'receivables_ageing');
    expect(ageingA.rows.find((row) => row[0] === credited)?.[7]).toBe('60000');
  });

  it('refuses a break-glass grant: only a standard grant reads the HQ book (TEN-05)', async () => {
    const person = await staff(franchiseA, 'finance_officer', true);
    expect(await problemOf(view(person, [franchiseA], franchiseA, 'receivables_ageing'))).toEqual({
      status: 403,
      code: 'finance.report_permission',
    });
  });

  it('reads one invoice past its cap and refuses a larger report (M2-8 cap rule)', async () => {
    expect(
      await problemOf(
        readFranchiseHqView(
          api.writer,
          { personId: officerA, tenantIds: [franchiseA] },
          { tenantId: franchiseA, reportCode: 'invoices_collected' },
          YEAR,
          0,
        ),
      ),
    ).toEqual({ status: 422, code: 'finance.report_too_large' });
  });

  /** The student pays `amount` of an HQ-book invoice through checkout and the signed webhook. */
  async function pay(student: string, invoiceId: string, amount: string): Promise<void> {
    const key = `test-${randomUUID()}`;
    const { start } = await startCheckout(
      { db: api.writer, provider },
      { personId: student },
      {
        key,
        route: 'POST /v1/students/me/invoices/{invoiceId}/checkout-sessions',
        requestHash: idempotencyRequestHash({ method: 'POST', route: '/pay', body: key }),
      },
      invoiceId,
      { amountMinor: amount, disclosureId: '019b2a02-0000-7000-8000-000000000201' },
    );
    const { body, headers } = signedFakeWebhook(
      SECRET,
      {
        id: `evt_${randomUUID()}`,
        type: 'checkout.session.completed',
        account: HQ_ACCOUNT,
        data: {
          session: `fake_cs_${start.sessionId.replaceAll('-', '')}`,
          reference: start.sessionId,
          payment: `fake_pi_${randomUUID().replaceAll('-', '')}`,
          amount_minor: amount,
          currency: XTS,
          captured_at: String(Math.floor(CLOCK.getTime() / 1000) - 60),
        },
      },
      CLOCK,
    );
    const counters = new MemoryCacheStore(() => CLOCK);
    const deps = {
      db: api.writer,
      provider,
      counters,
      ratePerMinute: 10_000,
      refusals: new WebhookRefusalAudit(api.writer, counters, () => CLOCK),
      now: () => CLOCK,
    };
    expect(await receiveWebhook(deps, 'fake', body, headers)).toBe('posted');
  }

  it('shows the money HQ collected for the franchise`s students (CMS-FIN-06)', async () => {
    const payer = randomUUID();
    await makeTestStudent(DB, { personId: payer, tenantId: franchiseA, intakeId });
    const invoiceId = await hqInvoice(payer, HQ_TENANT_ID, hqDefault);
    const before = await view(officerA, [franchiseA], franchiseA, 'invoices_collected');
    // Without a plan the whole invoice is the next installment (task 31).
    await pay(payer, invoiceId, '100000');
    const after = await view(officerA, [franchiseA], franchiseA, 'invoices_collected');
    const collected = (report: typeof after) => BigInt(report.rows[0]?.[5] ?? '0');
    expect(collected(after) - collected(before)).toBe(100000n);
    const ageing = await view(officerA, [franchiseA], franchiseA, 'receivables_ageing');
    // Paid in full: nothing of it is owed any more.
    expect(ageing.rows.find((row) => row[0] === payer)).toBeUndefined();
  });
});
