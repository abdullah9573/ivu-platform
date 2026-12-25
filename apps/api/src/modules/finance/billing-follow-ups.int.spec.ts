import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  idempotencyRequestHash,
  withTransactionContext,
  type ContextTransaction,
  type DatabaseClients,
  type IdempotencyRequest,
} from '../../platform/index.js';
import { FIXTURE_PROGRAM_VERSION } from '../../platform/db/testing/catalog-fixtures.js';
import {
  createNetworkTenant,
  seedTestCountry,
} from '../../platform/db/testing/identity-fixtures.js';
import { MIGRATOR_ROLE } from '../../platform/db/roles.js';
import { connect, createTestClients } from '../../platform/db/testing/test-database.js';
import { makeTestStudent } from '../../platform/db/testing/student-fixtures.js';
import { LocalKeyStore } from '../../platform/key-store/testing/local-key-store.js';
import { createCalendar, createIntake, createSession } from '../sis/index.js';
import {
  createFeeSchedule,
  createFeeVersion,
  stepFeeVersion,
} from './fees/application/fee-schedules.js';
import { requestStudentAward } from './awards/application/student-awards.js';
import { draftInvoice, issueInvoice } from './invoices/application/invoices.js';
import { openAccountingPeriod } from './ledger/application/ledger-writes.js';
import { startCheckout } from './payments/application/checkout.js';
import { openProviderAccount } from './payments/application/provider-accounts.js';
import { FakePaymentProvider } from './payments/infrastructure/fake-payment-provider.js';
import type { FinanceWriteRequest } from './shared/application/finance-access.js';

// Billing follow-ups against the real database (Milestone 2 task 7 "Done
// when"; CMS-FIN-01, HEF-03, TEN-01; owner decision 2026-12-21 on PR #55;
// decision log 2026-12-26, task 28b item 2). An invoice records at issue
// the award text of the student's enrollment in its program, and checkout
// refuses any other disclosure; the HQ book bills a franchise's local
// tuition only for a student who enrolled through that franchise. People,
// amounts and the second authorization are fake; the clock is injected.
// scratch_billing_follow_ups is used only by this file.

const DB = 'scratch_billing_follow_ups';
const XTS = 'XTS';
const CLOCK = new Date('2027-01-10T09:00:00Z');
const now = (): Date => CLOCK;
/** The fixture program authorization and its program (refdata/fixtures). */
const DISCLOSURE = '019b2a02-0000-7000-8000-000000000201';
const FIXTURE_PROGRAM = '019b2a01-0000-7000-8000-000000000401';
/** A second signed authorization of the same program, made below. */
const OTHER_DISCLOSURE = randomUUID();

describe('billing follow-ups (M2-7)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  const provider = new FakePaymentProvider({
    nodeEnv: 'test',
    webhookSecret: 'example-webhook-secret-for-tests-only-0000',
    toleranceSeconds: 300,
    now,
  });
  let api: DatabaseClients;
  let bookA: string;
  let bookB: string;
  let intakeId: string;
  const officer = randomUUID();
  const approver = randomUUID();

  function idem(route = 'POST /v1/tenants/{tenantId}/test'): IdempotencyRequest {
    const key = `test-${randomUUID()}`;
    return {
      key,
      route,
      requestHash: idempotencyRequestHash({ method: 'POST', route, body: key }),
    };
  }

  function writeRequest(
    personId: string,
    tenantId: string,
    scope = [tenantId],
  ): FinanceWriteRequest {
    return { caller: { personId, tenantIds: scope }, tenantId, idempotency: idem() };
  }

  function asApi<T>(tenantIds: readonly string[], work: (tx: ContextTransaction) => Promise<T>) {
    return withTransactionContext(
      api.writer,
      { tenantIds, personId: officer, scopeAll: false },
      work,
    );
  }

  /** An approved tuition version of a schedule in `tenantId`, priced for `programId`. */
  async function approvedVersion(tenantId: string, programId: string | undefined) {
    const schedule = await createFeeSchedule(api.writer, writeRequest(officer, tenantId), {
      code: `fees-${randomUUID().slice(0, 8)}`,
      name: 'Example certificate fees',
      ...(programId === undefined ? {} : { programId }),
    });
    const draft = await createFeeVersion(
      api.writer,
      writeRequest(officer, tenantId),
      schedule.schedule.id,
      {
        effectiveFrom: '2027-01-01',
        currency: XTS,
        items: [
          {
            code: 'tuition',
            description: 'Example tuition',
            kind: 'tuition',
            amountMinor: '100000',
          },
        ],
        installmentPlans: [],
      },
    );
    await stepFeeVersion(api.writer, writeRequest(officer, tenantId), draft.version.id, {
      action: 'submit',
    });
    return (
      await stepFeeVersion(api.writer, writeRequest(approver, tenantId), draft.version.id, {
        action: 'approve',
      })
    ).version;
  }

  /** Drafts (and issues) an invoice of `book` from `version` of `feeTenantId`. */
  async function invoice(
    book: string,
    scope: string[],
    student: string,
    version: Awaited<ReturnType<typeof approvedVersion>>,
    feeTenantId = book,
  ) {
    const draft = await draftInvoice(api.writer, keyStore, writeRequest(officer, book, scope), {
      studentPersonId: student,
      feeTenantId,
      feeScheduleVersionId: version.id,
      dueOn: '2027-02-01',
      lines: [{ feeItemId: version.items[0]!.id, quantity: 1 }],
      billTo: { legalName: 'Example Student', address: '1 Example Street, Example Land' },
    });
    return (
      await issueInvoice(
        api.writer,
        writeRequest(officer, book, scope),
        draft.invoice.id,
        '2027-01-10',
        now,
      )
    ).invoice;
  }

  function pay(invoiceId: string, student: string, disclosureId: string) {
    const body = { amountMinor: '100000', disclosureId };
    return startCheckout(
      { db: api.writer, provider },
      { personId: student },
      idem('POST /v1/students/me/invoices/{invoiceId}/checkout-sessions'),
      invoiceId,
      body,
    );
  }

  /** A second signed authorization of the fixture program, as the sync writes one. */
  async function secondAuthorization(): Promise<void> {
    const client = await connect(MIGRATOR_ROLE, DB);
    try {
      await client.query(
        `INSERT INTO compliance.program_authorizations
         SELECT (jsonb_populate_record(NULL::compliance.program_authorizations,
                   to_jsonb(a) || jsonb_build_object('id', $1::uuid,
                                                     'awarding_body', 'Example Second Body',
                                                     'delivery_mode', 'hybrid'))).*
           FROM compliance.program_authorizations a WHERE a.id = $2::uuid`,
        [OTHER_DISCLOSURE, DISCLOSURE],
      );
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    bookA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    bookB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');
    for (const tenantId of [bookA, HQ_TENANT_ID]) {
      await asApi([tenantId], (tx) =>
        openAccountingPeriod(tx, { tenantId, periodStart: '2027-01-01', periodEnd: '2027-12-31' }),
      );
    }
    await asApi([HQ_TENANT_ID, bookA], (tx) =>
      openProviderAccount(tx, {
        tenantId: bookA,
        provider: 'fake',
        accountRef: `acct_example_${randomUUID().slice(0, 8)}`,
        currency: XTS,
        timeZone: 'UTC',
        configSecretRef: 'ivu/payments/fake/example',
      }),
    );
    const structure = () => ({
      caller: { personId: randomUUID(), tenantIds: [HQ_TENANT_ID] },
      idempotency: idem('POST /v1/test'),
    });
    const calendar = await createCalendar(api.writer, structure(), {
      code: `CAL-${randomUUID().slice(0, 6).toUpperCase()}`,
      name: 'Example calendar',
    });
    const session = await createSession(api.writer, structure(), calendar.value.id, {
      sessionType: 'term',
      code: `T-${randomUUID().slice(0, 6).toUpperCase()}`,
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
    await secondAuthorization();
  }, 240_000);

  afterAll(async () => {
    await api?.close();
  });

  it('records the award text of the student`s enrollment at issue, and checkout accepts only it (HEF-03, CMS-FIN-01)', async () => {
    const student = randomUUID();
    await makeTestStudent(DB, {
      personId: student,
      tenantId: bookA,
      intakeId,
      programVersionId: FIXTURE_PROGRAM_VERSION,
      programAuthorizationId: DISCLOSURE,
    });
    const issued = await invoice(
      bookA,
      [bookA],
      student,
      await approvedVersion(bookA, FIXTURE_PROGRAM),
    );
    expect(issued.award).toEqual({
      disclosureId: DISCLOSURE,
      awardingBody: 'Imperial Virtual University',
      recognitionNotes: '',
    });
    expect(issued.programEnrollmentId).toMatch(/^[0-9a-f-]{36}$/);

    // Another signed authorization of the same program passed the task 31
    // check; it is not the text recorded on this invoice.
    await expect(pay(issued.id, student, OTHER_DISCLOSURE)).rejects.toMatchObject({
      response: { code: 'finance.disclosure_mismatch' },
    });
    expect((await pay(issued.id, student, DISCLOSURE)).start.sessionId).toBeDefined();
    // A live session for the same amount would be reused: still refused.
    await expect(pay(issued.id, student, OTHER_DISCLOSURE)).rejects.toMatchObject({
      response: { code: 'finance.disclosure_mismatch' },
    });

    // The recorded text never changes after issue.
    const refusal = await asApi([bookA], (tx) =>
      tx.execute(
        sql`UPDATE finance.invoices i SET award_awarding_body = 'Changed'
             WHERE i.tenant_id = ${bookA}::uuid AND i.id = ${issued.id}::uuid`,
      ),
    ).then(
      () => 'changed',
      (error: Error) => /^(finance\.[a-z_]+):/.exec(((error.cause ?? error) as Error).message)?.[1],
    );
    expect(['finance.invoice_issued', 'finance.document_immutable']).toContain(refusal);
  });

  it('records no award text without an enrollment of the program, and keeps the program check (HEF-03)', async () => {
    const student = randomUUID();
    await makeTestStudent(DB, { personId: student, tenantId: bookA });
    const issued = await invoice(
      bookA,
      [bookA],
      student,
      await approvedVersion(bookA, FIXTURE_PROGRAM),
    );
    expect(issued).toMatchObject({ award: null, programEnrollmentId: null });
    // Any signed authorization of the invoice's program, as in task 31.
    expect((await pay(issued.id, student, OTHER_DISCLOSURE)).start.sessionId).toBeDefined();

    const noProgram = await invoice(
      bookA,
      [bookA],
      student,
      await approvedVersion(bookA, undefined),
    );
    expect(noProgram).toMatchObject({ award: null, programEnrollmentId: null });
  });

  it('bills a franchise`s local tuition on the HQ book only for students who enrolled through it (CMS-FIN-01, TEN-01)', async () => {
    const version = await approvedVersion(bookA, undefined);
    const scope = [HQ_TENANT_ID, bookA, bookB];
    const throughA = randomUUID();
    await makeTestStudent(DB, { personId: throughA, tenantId: bookA, intakeId });
    const issued = await invoice(HQ_TENANT_ID, scope, throughA, version, bookA);
    expect(issued).toMatchObject({ tenantId: HQ_TENANT_ID, feeTenantId: bookA, status: 'issued' });

    // Enrolled (and active) through franchise B: not franchise A's to bill.
    const throughB = randomUUID();
    await makeTestStudent(DB, { personId: throughB, tenantId: bookB, intakeId });
    await expect(invoice(HQ_TENANT_ID, scope, throughB, version, bookA)).rejects.toMatchObject({
      response: { code: 'finance.billed_person_not_student' },
    });
    // Nor an award on franchise A's tuition.
    await expect(
      requestStudentAward(api.writer, writeRequest(officer, HQ_TENANT_ID, scope), {
        studentPersonId: throughB,
        feeTenantId: bookA,
        feeScheduleVersionId: version.id,
        kind: 'scholarship',
        appliesToKind: 'tuition',
        percentBp: 1_000,
        reasonCode: 'merit',
      }),
    ).rejects.toMatchObject({ response: { code: 'finance.billed_person_not_student' } });
    // HQ's own fees still bill any actively enrolled student.
    const hqVersion = await approvedVersion(HQ_TENANT_ID, undefined);
    const hqIssued = await invoice(HQ_TENANT_ID, scope, throughB, hqVersion, HQ_TENANT_ID);
    expect(hqIssued.status).toBe('issued');
  });

  it('ignores an enrollment made through another franchise, whoever issues (TEN-01)', async () => {
    const student = randomUUID();
    // Linked to franchise A, enrolled through franchise B.
    await makeTestStudent(DB, {
      personId: student,
      tenantId: bookA,
      intakeId,
      programVersionId: FIXTURE_PROGRAM_VERSION,
      programAuthorizationId: DISCLOSURE,
      enrolledViaTenantId: bookB,
    });
    const issued = await invoice(
      bookA,
      [bookA, bookB],
      student,
      await approvedVersion(bookA, FIXTURE_PROGRAM),
    );
    expect(issued).toMatchObject({ award: null, programEnrollmentId: null });
  });

  it('refuses part of an award text on an invoice (HEF-03)', async () => {
    const student = randomUUID();
    await makeTestStudent(DB, { personId: student, tenantId: bookA });
    const issued = await invoice(bookA, [bookA], student, await approvedVersion(bookA, undefined));
    const client = await connect(MIGRATOR_ROLE, DB);
    try {
      await client.query('BEGIN');
      await client.query('ALTER TABLE finance.invoices NO FORCE ROW LEVEL SECURITY');
      await client.query('ALTER TABLE finance.invoices DISABLE TRIGGER USER');
      const failure = await client
        .query(
          `UPDATE finance.invoices SET program_enrollment_id = gen_random_uuid(),
                                       award_disclosure_id = gen_random_uuid()
            WHERE id = $1`,
          [issued.id],
        )
        .then(
          () => 'updated',
          (error: { code?: string }) => error.code,
        );
      expect(failure).toBe('23514');
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  });
});
