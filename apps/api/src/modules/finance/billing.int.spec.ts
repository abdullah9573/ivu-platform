import { randomUUID } from 'node:crypto';
import type { CreateFeeVersionRequest, DraftInvoiceRequest } from '@ivu/contracts';
import { sql } from 'drizzle-orm';
import {
  HQ_TENANT_ID,
  idempotencyRequestHash,
  storedCiphertext,
  withTransactionContext,
  type ContextTransaction,
  type DatabaseClients,
  type TransactionContext,
} from '../../platform/index.js';
import { checkCrossTenantIsolation } from '../../platform/db/testing/cross-tenant-kit.js';
import {
  createNetworkTenant,
  failureOf,
  seedTestCountry,
} from '../../platform/db/testing/identity-fixtures.js';
import { connect, createTestClients } from '../../platform/db/testing/test-database.js';
import { MIGRATOR_ROLE } from '../../platform/db/roles.js';
import { FIXTURE_PROGRAM_VERSION } from '../../platform/db/testing/catalog-fixtures.js';
import { makeTestStudent } from '../../platform/db/testing/student-fixtures.js';
import { createCalendar, createIntake, createSession } from '../sis/index.js';
import { LocalKeyStore } from '../../platform/key-store/testing/local-key-store.js';
import { decideStudentAward, requestStudentAward } from './awards/application/student-awards.js';
import {
  createFeeSchedule,
  createFeeVersion,
  stepFeeVersion,
} from './fees/application/fee-schedules.js';
import {
  readBookStatement,
  type BookStatementTotal,
} from './invoices/application/book-statement.js';
import { decideCreditNote, requestCreditNote } from './invoices/application/credit-notes.js';
import {
  cancelInvoice,
  draftInvoice,
  issueInvoice,
  readInvoice,
} from './invoices/application/invoices.js';
import { openAccountingPeriod } from './ledger/application/ledger-writes.js';
import type { FinanceWriteRequest } from './shared/application/finance-access.js';

// Fees, awards, invoices and credit notes against the real database
// (Milestone 1 task 18 "Done when"; CMS-FIN-01, FINF-01, FINF-03, FINF-05;
// database design D5, D6, D8, D13, D16; AGENTS.md section 4 "Money is
// exact", "Retries are safe", "Tenant walls", "AI proposes, services
// decide"). The rules are checked through the application functions the
// routes call and directly against the tables as app_api, so the database
// guards hold even when the application's own checks are skipped. The
// clock is injected (2027-01-10, inside the fake tax rate's validity).
// scratch_billing is used only by this file. Amounts, people and tenants
// are fake; the fake tax code `XA standard` is 10 %, rounded per line.

const DB = 'scratch_billing';
const XTS = 'XTS';
const STANDARD_TAX = '019b2a04-0000-7000-8000-000000000101';
const STANDARD_RATE = '019b2a04-0000-7000-8000-000000000102';
const CLOCK = new Date('2027-01-10T09:00:00Z');
const now = (): Date => CLOCK;

describe('fees, awards, invoices and credit notes (M1-18)', () => {
  const keyStore = new LocalKeyStore({ nodeEnv: 'test' });
  let api: DatabaseClients;
  /** Reads audit events (task 28b refusals). */
  let sealer: DatabaseClients;
  let bookA: string;
  let bookB: string;
  /** The sis intake of book A's students (an intake-priced fee item, task 8). */
  let intakeId: string;
  // Two people of book A (requester and approver) and a student.
  const officer = randomUUID();
  const approver = randomUUID();
  /** Another student of book A (task 28b: only students are billed). */
  const otherStudent = randomUUID();
  const student = randomUUID();

  function context(personId: string | null, tenantIds: readonly string[]): TransactionContext {
    return { tenantIds, personId, scopeAll: false };
  }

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

  function asApi<T>(
    personId: string | null,
    tenantIds: readonly string[],
    work: (tx: ContextTransaction) => Promise<T>,
  ): Promise<T> {
    return withTransactionContext(api.writer, context(personId, tenantIds), work);
  }

  function versionBody(overrides: Partial<CreateFeeVersionRequest> = {}): CreateFeeVersionRequest {
    return {
      effectiveFrom: '2027-01-01',
      currency: XTS,
      items: [
        {
          code: 'tuition',
          description: 'Example tuition, one term',
          kind: 'tuition',
          amountMinor: '100000',
          taxCodeId: STANDARD_TAX,
        },
        {
          code: 'application',
          description: 'Example application fee',
          kind: 'application',
          amountMinor: '5000',
        },
      ],
      installmentPlans: [
        {
          code: 'three',
          name: 'Three installments',
          installments: [
            { dueOffsetDays: 0, shareBp: 3_333 },
            { dueOffsetDays: 30, shareBp: 3_333 },
            { dueOn: '2027-04-01', shareBp: 3_334 },
          ],
        },
      ],
      ...overrides,
    };
  }

  /** A schedule in `tenantId` with one approved version (two different people). */
  async function approvedVersion(
    tenantId: string,
    overrides: Partial<CreateFeeVersionRequest> = {},
    scheduleId?: string,
  ) {
    const schedule =
      scheduleId ??
      (
        await createFeeSchedule(api.writer, writeRequest(officer, tenantId), {
          code: `fees-${randomUUID().slice(0, 8)}`,
          name: 'Example certificate fees',
        })
      ).schedule.id;
    const draft = await createFeeVersion(
      api.writer,
      writeRequest(officer, tenantId),
      schedule,
      versionBody(overrides),
    );
    await stepFeeVersion(api.writer, writeRequest(officer, tenantId), draft.version.id, {
      action: 'submit',
    });
    const approved = await stepFeeVersion(
      api.writer,
      writeRequest(approver, tenantId),
      draft.version.id,
      { action: 'approve' },
    );
    return { scheduleId: schedule, version: approved.version };
  }

  function draftBody(
    tenantId: string,
    version: Awaited<ReturnType<typeof approvedVersion>>['version'],
    overrides: Partial<DraftInvoiceRequest> = {},
  ): DraftInvoiceRequest {
    const tuition = version.items.find((item) => item.code === 'tuition')!;
    const application = version.items.find((item) => item.code === 'application')!;
    return {
      studentPersonId: student,
      feeTenantId: tenantId,
      feeScheduleVersionId: version.id,
      installmentPlanId: version.installmentPlans[0]!.id,
      lines: [
        { feeItemId: tuition.id, quantity: 1 },
        { feeItemId: application.id, quantity: 1 },
      ],
      billTo: { legalName: 'Example Student', address: '1 Example Street, Example Land' },
      ...overrides,
    };
  }

  beforeAll(async () => {
    await seedTestCountry(DB);
    api = createTestClients('app_api', DB);
    sealer = createTestClients('app_audit_sealer', DB);
    bookA = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise A');
    bookB = await createNetworkTenant(DB, 'franchise', HQ_TENANT_ID, 'Example Franchise B');
    for (const tenantId of [bookA, bookB, HQ_TENANT_ID]) {
      await asApi(officer, [tenantId], (tx) =>
        openAccountingPeriod(tx, { tenantId, periodStart: '2027-01-01', periodEnd: '2027-12-31' }),
      );
    }
    // A book bills only its own students (task 28b): the people these tests
    // bill are students of book A (enrolled through it, for the HQ book)
    // and of book B.
    const registrar = { personId: randomUUID(), tenantIds: [HQ_TENANT_ID] };
    const structure = () => {
      const key = `test-${randomUUID()}`;
      return {
        caller: registrar,
        idempotency: {
          key,
          route: 'POST /v1/test',
          requestHash: idempotencyRequestHash({ method: 'POST', route: '/test', body: key }),
        },
      };
    };
    const calendar = await createCalendar(api.writer, structure(), {
      code: 'CAL-BILLING',
      name: 'Example calendar',
    });
    const session = await createSession(api.writer, structure(), calendar.value.id, {
      sessionType: 'term',
      code: 'T2027-BILLING',
      name: 'Example term 2027',
      startsOn: '2027-01-01',
      endsOn: '2027-06-30',
      timezone: 'UTC',
    });
    const intake = await createIntake(api.writer, structure(), {
      programVersionId: FIXTURE_PROGRAM_VERSION,
      sessionId: session.value.id,
      applicationDeadline: '2026-12-01T00:00:00Z',
    });
    intakeId = intake.value.id;
    for (const personId of [student, officer, approver, otherStudent]) {
      await makeTestStudent(DB, { personId, tenantId: bookA, intakeId: intake.value.id });
    }
    await makeTestStudent(DB, { personId: student, tenantId: bookB });
  });

  afterAll(async () => {
    await Promise.all([api.close(), sealer?.close()]);
  });

  describe('a book bills only its own students (task 28b, Q-8, TEN-01)', () => {
    /** Invoices and awards of a person in the book, and the book's refusals of them. */
    async function written(tenantId: string, personId: string) {
      return asApi(officer, [tenantId], async (tx) => {
        const result = await tx.execute<{ invoices: number; awards: number }>(
          sql`SELECT (SELECT count(*) FROM finance.invoices i
                       WHERE i.tenant_id = ${tenantId}::uuid
                         AND i.bill_to_person_id = ${personId}::uuid)::integer AS invoices,
                     (SELECT count(*) FROM finance.student_awards a
                       WHERE a.tenant_id = ${tenantId}::uuid
                         AND a.student_person_id = ${personId}::uuid)::integer AS awards`,
        );
        return result.rows[0]!;
      });
    }

    /** The link closes (a transfer), as fn_sis_links would close it. */
    async function closeLink(personId: string, tenantId: string): Promise<void> {
      const client = await connect(MIGRATOR_ROLE, DB);
      try {
        await client.query('BEGIN');
        await client.query('ALTER TABLE sis.student_tenant_links NO FORCE ROW LEVEL SECURITY');
        await client.query(
          `UPDATE sis.student_tenant_links SET valid_to = now()
            WHERE student_id = $1 AND tenant_id = $2 AND valid_to IS NULL`,
          [personId, tenantId],
        );
        await client.query('ALTER TABLE sis.student_tenant_links FORCE ROW LEVEL SECURITY');
        await client.query('COMMIT');
      } finally {
        await client.end();
      }
    }

    async function refusals(tenantId: string, action: string): Promise<number> {
      const { rows } = await sealer.writerPool.query(
        `SELECT 1 FROM audit.events WHERE tenant_id = $1 AND action = $2 AND outcome = 'failure'
            AND reason_code = 'billed_person_not_student'`,
        [tenantId, action],
      );
      return rows.length;
    }

    it('refuses an invoice or an award for a person without a student record, writing nothing', async () => {
      const { version } = await approvedVersion(bookA);
      const stranger = randomUUID();
      const draftsRefused = await refusals(bookA, 'finance.invoice.draft.refused');
      const awardsRefused = await refusals(bookA, 'finance.student_award.request.refused');
      await expect(
        draftInvoice(api.writer, keyStore, writeRequest(officer, bookA), {
          ...draftBody(bookA, version),
          studentPersonId: stranger,
        }),
      ).rejects.toMatchObject({ response: { code: 'finance.billed_person_not_student' } });
      await expect(
        requestStudentAward(api.writer, writeRequest(officer, bookA), {
          studentPersonId: stranger,
          feeTenantId: bookA,
          feeScheduleVersionId: version.id,
          kind: 'scholarship',
          appliesToKind: 'tuition',
          percentBp: 1_000,
          reasonCode: 'merit',
        }),
      ).rejects.toMatchObject({ response: { code: 'finance.billed_person_not_student' } });
      expect(await written(bookA, stranger)).toEqual({ invoices: 0, awards: 0 });
      // Each refusal is audited on the book's stream.
      expect(await refusals(bookA, 'finance.invoice.draft.refused')).toBe(draftsRefused + 1);
      expect(await refusals(bookA, 'finance.student_award.request.refused')).toBe(
        awardsRefused + 1,
      );
    });

    it('refuses franchise A an invoice for a student linked only to franchise B, as for a stranger', async () => {
      const onlyB = randomUUID();
      await makeTestStudent(DB, { personId: onlyB, tenantId: bookB });
      const { version } = await approvedVersion(bookA);
      await expect(
        draftInvoice(api.writer, keyStore, writeRequest(officer, bookA), {
          ...draftBody(bookA, version),
          studentPersonId: onlyB,
        }),
      ).rejects.toMatchObject({ response: { code: 'finance.billed_person_not_student' } });
      expect(await written(bookA, onlyB)).toEqual({ invoices: 0, awards: 0 });
      // Franchise B bills its own student.
      const { version: versionB } = await approvedVersion(bookB);
      const own = await draftInvoice(api.writer, keyStore, writeRequest(officer, bookB), {
        ...draftBody(bookB, versionB),
        studentPersonId: onlyB,
      });
      expect(own.invoice.status).toBe('draft');
    });

    it('bills a successor or teach-out student of the book', async () => {
      const { version } = await approvedVersion(bookA);
      for (const reason of ['successor', 'teach_out'] as const) {
        const takenOver = randomUUID();
        await makeTestStudent(DB, { personId: takenOver, tenantId: bookA, reason });
        const draft = await draftInvoice(api.writer, keyStore, writeRequest(officer, bookA), {
          ...draftBody(bookA, version),
          studentPersonId: takenOver,
        });
        expect(draft.invoice.status).toBe('draft');
      }
    });

    it('replays a draft that succeeded even after the student left the book', async () => {
      const leaving = randomUUID();
      await makeTestStudent(DB, { personId: leaving, tenantId: bookA });
      const { version } = await approvedVersion(bookA);
      const request = writeRequest(officer, bookA);
      const body = { ...draftBody(bookA, version), studentPersonId: leaving };
      const first = await draftInvoice(api.writer, keyStore, request, body);
      await closeLink(leaving, bookA);
      const refused = await refusals(bookA, 'finance.invoice.draft.refused');
      const replay = await draftInvoice(api.writer, keyStore, request, body);
      expect(replay.outcome.replayed).toBe(true);
      expect(replay.invoice.id).toBe(first.invoice.id);
      expect(await refusals(bookA, 'finance.invoice.draft.refused')).toBe(refused);
    });

    it('refuses a student whose only link to the book is an exam or support centre', async () => {
      const centreOnly = randomUUID();
      await makeTestStudent(DB, { personId: centreOnly, tenantId: bookA, reason: 'exam_centre' });
      const { version } = await approvedVersion(bookA);
      await expect(
        draftInvoice(api.writer, keyStore, writeRequest(officer, bookA), {
          ...draftBody(bookA, version),
          studentPersonId: centreOnly,
        }),
      ).rejects.toMatchObject({ response: { code: 'finance.billed_person_not_student' } });
    });

    it('accepts an HQ-book invoice for an enrolled student and refuses one without an active enrollment', async () => {
      const { version } = await approvedVersion(bookA);
      const scope = [HQ_TENANT_ID, bookA, bookB];
      const enrolled = await draftInvoice(
        api.writer,
        keyStore,
        writeRequest(officer, HQ_TENANT_ID, scope),
        draftBody(bookA, version),
      );
      expect(enrolled.invoice).toMatchObject({ tenantId: HQ_TENANT_ID, status: 'draft' });
      // Linked to franchise B but never enrolled: not the HQ book's student.
      const linkedOnly = randomUUID();
      await makeTestStudent(DB, { personId: linkedOnly, tenantId: bookB });
      const before = await refusals(HQ_TENANT_ID, 'finance.invoice.draft.refused');
      await expect(
        draftInvoice(api.writer, keyStore, writeRequest(officer, HQ_TENANT_ID, scope), {
          ...draftBody(bookA, version),
          studentPersonId: linkedOnly,
        }),
      ).rejects.toMatchObject({ response: { code: 'finance.billed_person_not_student' } });
      expect(await refusals(HQ_TENANT_ID, 'finance.invoice.draft.refused')).toBe(before + 1);
    });

    it('refuses to issue a draft once the student is no longer linked to the book', async () => {
      const leaving = randomUUID();
      await makeTestStudent(DB, { personId: leaving, tenantId: bookA });
      const { version } = await approvedVersion(bookA);
      const draft = await draftInvoice(api.writer, keyStore, writeRequest(officer, bookA), {
        ...draftBody(bookA, version),
        studentPersonId: leaving,
      });
      await closeLink(leaving, bookA);
      const issueRefusals = await refusals(bookA, 'finance.invoice.issue.refused');
      await expect(
        issueInvoice(api.writer, writeRequest(officer, bookA), draft.invoice.id, '2027-01-10', now),
      ).rejects.toMatchObject({ response: { code: 'finance.billed_person_not_student' } });
      expect(await refusals(bookA, 'finance.invoice.issue.refused')).toBe(issueRefusals + 1);
      const status = await asApi(officer, [bookA], async (tx) => {
        const result = await tx.execute<{ status: string }>(
          sql`SELECT i.status FROM finance.invoices i
               WHERE i.tenant_id = ${bookA}::uuid AND i.id = ${draft.invoice.id}::uuid`,
        );
        return result.rows[0]!.status;
      });
      expect(status).toBe('draft');
    });
  });

  describe('fee schedule versions (CMS-FIN-01, D8, D16)', () => {
    it('marks a franchise schedule local and HQ`s the default (DM-2)', async () => {
      const local = await createFeeSchedule(api.writer, writeRequest(officer, bookA), {
        code: 'local-scope',
        name: 'Example local tuition',
      });
      const hq = await createFeeSchedule(api.writer, writeRequest(officer, HQ_TENANT_ID), {
        code: 'hq-scope',
        name: 'Example HQ default',
      });
      expect(local.schedule.scope).toBe('local');
      expect(hq.schedule.scope).toBe('hq_default');
    });

    it('refuses an approval by the person who submitted the version', async () => {
      const schedule = await createFeeSchedule(api.writer, writeRequest(officer, bookA), {
        code: 'self-approve',
        name: 'Example fees',
      });
      const draft = await createFeeVersion(
        api.writer,
        writeRequest(officer, bookA),
        schedule.schedule.id,
        versionBody(),
      );
      await stepFeeVersion(api.writer, writeRequest(officer, bookA), draft.version.id, {
        action: 'submit',
      });
      await expect(
        stepFeeVersion(api.writer, writeRequest(officer, bookA), draft.version.id, {
          action: 'approve',
        }),
      ).rejects.toMatchObject({ response: { code: 'finance.self_approval' } });
    });

    it('refuses a new item once the version is submitted, and any price change', async () => {
      const { version } = await approvedVersion(bookA);
      const added = await failureOf(
        asApi(officer, [bookA], (tx) =>
          tx.execute(
            sql`INSERT INTO finance.fee_items (tenant_id, fee_schedule_version_id, code,
                                               description, kind, amount_minor)
                VALUES (${bookA}::uuid, ${version.id}::uuid, 'late', 'Example late fee',
                        'service', 100)`,
          ),
        ),
      );
      expect(added.message).toContain('finance.fee_version_sealed');
      const changed = await failureOf(
        asApi(officer, [bookA], (tx) =>
          tx.execute(sql`UPDATE finance.fee_items SET amount_minor = 1
                          WHERE tenant_id = ${bookA}::uuid`),
        ),
      );
      expect(changed.code).toBe('42501');
    });

    it('refuses shares that do not add up to 10,000 basis points', async () => {
      const schedule = await createFeeSchedule(api.writer, writeRequest(officer, bookA), {
        code: 'bad-shares',
        name: 'Example fees',
      });
      await expect(
        createFeeVersion(api.writer, writeRequest(officer, bookA), schedule.schedule.id, {
          ...versionBody(),
          installmentPlans: [
            { code: 'half', name: 'Half', installments: [{ dueOffsetDays: 0, shareBp: 5_000 }] },
          ],
        }),
      ).rejects.toMatchObject({ response: { code: 'finance.installment_shares' } });
    });
  });

  describe('awards (CMS-FIN-01, D16)', () => {
    it('refuses a self-approved award', async () => {
      const { version } = await approvedVersion(bookA);
      const award = await requestStudentAward(api.writer, writeRequest(officer, bookA), {
        studentPersonId: student,
        feeTenantId: bookA,
        feeScheduleVersionId: version.id,
        kind: 'scholarship',
        appliesToKind: 'tuition',
        percentBp: 2_500,
        reasonCode: 'merit',
      });
      await expect(
        decideStudentAward(api.writer, writeRequest(officer, bookA), award.award.id, 'approved'),
      ).rejects.toMatchObject({ response: { code: 'finance.self_approval' } });
      // The database refuses it too when the application check is skipped.
      const direct = await failureOf(
        asApi(officer, [bookA], (tx) =>
          tx.execute(sql`UPDATE finance.student_awards SET status = 'approved'
                          WHERE tenant_id = ${bookA}::uuid AND id = ${award.award.id}::uuid`),
        ),
      );
      expect(direct.message).toContain('finance.self_approval');
      const decided = await decideStudentAward(
        api.writer,
        writeRequest(approver, bookA),
        award.award.id,
        'approved',
      );
      expect(decided.award).toMatchObject({ status: 'approved', decidedBy: approver });
    });

    it('takes an approved award off the tuition line, and only that student`s', async () => {
      const { version } = await approvedVersion(bookA);
      const award = await requestStudentAward(api.writer, writeRequest(officer, bookA), {
        studentPersonId: student,
        feeTenantId: bookA,
        feeScheduleVersionId: version.id,
        kind: 'scholarship',
        appliesToKind: 'tuition',
        percentBp: 2_500,
        reasonCode: 'merit',
      });
      await decideStudentAward(
        api.writer,
        writeRequest(approver, bookA),
        award.award.id,
        'approved',
      );
      const body = draftBody(bookA, version);
      const draft = await draftInvoice(api.writer, keyStore, writeRequest(officer, bookA), {
        ...body,
        lines: [{ ...body.lines[0]!, studentAwardId: award.award.id }, body.lines[1]!],
      });
      expect(draft.invoice.lines[0]).toMatchObject({
        unitAmountMinor: '100000',
        discountMinor: '25000',
        amountMinor: '75000',
      });
      await expect(
        draftInvoice(api.writer, keyStore, writeRequest(officer, bookA), {
          ...body,
          studentPersonId: otherStudent,
          lines: [{ ...body.lines[0]!, studentAwardId: award.award.id }],
        }),
      ).rejects.toMatchObject({ response: { code: 'finance.award_not_applicable' } });
    });
  });

  describe('separation of duties beyond requester and approver (D16)', () => {
    it('refuses an award requested or approved by the student it benefits', async () => {
      const { version } = await approvedVersion(bookA);
      const body = {
        feeTenantId: bookA,
        feeScheduleVersionId: version.id,
        kind: 'waiver' as const,
        appliesToKind: 'tuition' as const,
        percentBp: 10_000,
        reasonCode: 'staff' as const,
      };
      await expect(
        requestStudentAward(api.writer, writeRequest(officer, bookA), {
          ...body,
          studentPersonId: officer,
        }),
      ).rejects.toMatchObject({ response: { code: 'finance.self_approval' } });
      const forApprover = await requestStudentAward(api.writer, writeRequest(officer, bookA), {
        ...body,
        studentPersonId: approver,
      });
      await expect(
        decideStudentAward(
          api.writer,
          writeRequest(approver, bookA),
          forApprover.award.id,
          'approved',
        ),
      ).rejects.toMatchObject({ response: { code: 'finance.self_approval' } });
    });

    it('gives an award once: a second issued invoice cannot use it again', async () => {
      const { version } = await approvedVersion(bookA);
      const award = await requestStudentAward(api.writer, writeRequest(officer, bookA), {
        studentPersonId: student,
        feeTenantId: bookA,
        feeScheduleVersionId: version.id,
        kind: 'scholarship',
        appliesToKind: 'tuition',
        amountMinor: '50000',
        reasonCode: 'merit',
      });
      await decideStudentAward(
        api.writer,
        writeRequest(approver, bookA),
        award.award.id,
        'approved',
      );
      const body = draftBody(bookA, version);
      const withAward = {
        ...body,
        lines: [{ ...body.lines[0]!, studentAwardId: award.award.id }],
      };
      const first = await draftInvoice(
        api.writer,
        keyStore,
        writeRequest(officer, bookA),
        withAward,
      );
      const second = await draftInvoice(
        api.writer,
        keyStore,
        writeRequest(officer, bookA),
        withAward,
      );
      await issueInvoice(
        api.writer,
        writeRequest(officer, bookA),
        first.invoice.id,
        '2027-01-10',
        now,
      );
      await expect(
        issueInvoice(
          api.writer,
          writeRequest(officer, bookA),
          second.invoice.id,
          '2027-01-10',
          now,
        ),
      ).rejects.toMatchObject({ response: { code: 'finance.award_used' } });
    });

    it('gives an award once even when two invoices with it are issued at the same time', async () => {
      const { version } = await approvedVersion(bookA);
      const award = await requestStudentAward(api.writer, writeRequest(officer, bookA), {
        studentPersonId: student,
        feeTenantId: bookA,
        feeScheduleVersionId: version.id,
        kind: 'discount',
        appliesToKind: 'tuition',
        amountMinor: '10000',
        reasonCode: 'sibling',
      });
      await decideStudentAward(
        api.writer,
        writeRequest(approver, bookA),
        award.award.id,
        'approved',
      );
      const body = draftBody(bookA, version);
      const withAward = {
        ...body,
        lines: [{ ...body.lines[0]!, studentAwardId: award.award.id }],
      };
      const drafts = await Promise.all([
        draftInvoice(api.writer, keyStore, writeRequest(officer, bookA), withAward),
        draftInvoice(api.writer, keyStore, writeRequest(officer, bookA), withAward),
      ]);
      const results = await Promise.allSettled(
        drafts.map((draft) =>
          issueInvoice(
            api.writer,
            writeRequest(officer, bookA),
            draft.invoice.id,
            '2027-01-10',
            now,
          ),
        ),
      );
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const refused = results.find(
        (result) => result.status === 'rejected',
      ) as PromiseRejectedResult;
      expect(refused.reason).toMatchObject({ response: { code: 'finance.award_used' } });
    });
  });

  describe('invoices', () => {
    it('reconciles an issued invoice with its approved fee version (CMS-FIN-01, FINF-03)', async () => {
      const { version } = await approvedVersion(bookA);
      const draft = await draftInvoice(
        api.writer,
        keyStore,
        writeRequest(officer, bookA),
        draftBody(bookA, version),
      );
      expect(draft.invoice.status).toBe('draft');
      expect(draft.invoice.invoiceNumber).toBeNull();
      const issued = await issueInvoice(
        api.writer,
        writeRequest(officer, bookA),
        draft.invoice.id,
        '2027-01-10',
        now,
      );
      const invoice = issued.invoice;
      // Every line is its fee item's price; tax 10 % on the tuition only.
      for (const line of invoice.lines) {
        const item = version.items.find((candidate) => candidate.id === line.feeItemId)!;
        expect(line.unitAmountMinor).toBe(item.amountMinor);
      }
      expect(invoice.lines[0]!.taxes).toEqual([
        { taxRateVersionId: STANDARD_RATE, rateBp: 1000, baseMinor: '100000', taxMinor: '10000' },
      ]);
      expect(invoice).toMatchObject({
        status: 'issued',
        issuedOn: '2027-01-10',
        subtotalMinor: '105000',
        taxMinor: '10000',
        totalMinor: '115000',
        taxRounding: { scope: 'line', mode: 'half_up' },
      });
      expect(invoice.invoiceNumber).toMatch(/^INV-2027-\d{6}$/);
      // The installments add up to the total; the first is due on the issue date.
      expect(invoice.installments.map((item) => item.amountMinor)).toEqual([
        '38329',
        '38329',
        '38342',
      ]);
      expect(invoice.dueOn).toBe('2027-01-10');
      // The posting: Dr receivable 1,150.00 / Cr deferred tuition, fee revenue, tax.
      const lines = await asApi(officer, [bookA], async (tx) => {
        const result = await tx.execute<{ code: string; amount: string }>(
          sql`SELECT a.code, l.amount_minor::text AS amount FROM finance.journal_lines l
                JOIN finance.ledger_accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
               WHERE l.tenant_id = ${bookA}::uuid AND l.entry_id = ${invoice.journalEntryId}::uuid
               ORDER BY l.line_no`,
        );
        return result.rows;
      });
      expect(lines).toEqual([
        { code: `ar.student:${student}`, amount: '115000' },
        { code: 'deferred_tuition_revenue', amount: '-100000' },
        { code: 'fee_revenue', amount: '-5000' },
        { code: 'tax_payable', amount: '-10000' },
      ]);
    });

    it('keeps issued invoices unchanged when a later fee version is approved (FINF-01)', async () => {
      const first = await approvedVersion(bookA);
      const draft = await draftInvoice(
        api.writer,
        keyStore,
        writeRequest(officer, bookA),
        draftBody(bookA, first.version),
      );
      const issued = await issueInvoice(
        api.writer,
        writeRequest(officer, bookA),
        draft.invoice.id,
        '2027-01-10',
        now,
      );
      const second = await approvedVersion(
        bookA,
        {
          effectiveFrom: '2027-01-05',
          items: [
            {
              code: 'tuition',
              description: 'Example tuition, one term',
              kind: 'tuition',
              amountMinor: '120000',
              taxCodeId: STANDARD_TAX,
            },
            {
              code: 'application',
              description: 'Example application fee',
              kind: 'application',
              amountMinor: '6000',
            },
          ],
        },
        first.scheduleId,
      );
      expect(second.version.versionNo).toBe(2);
      const after = await readInvoice(
        api.writer,
        { personId: officer, tenantIds: [bookA] },
        bookA,
        draft.invoice.id,
      );
      expect(after).toEqual(issued.invoice);
      // The first version is no longer in force: a new invoice from it is refused.
      const late = await draftInvoice(
        api.writer,
        keyStore,
        writeRequest(officer, bookA),
        draftBody(bookA, first.version),
      );
      await expect(
        issueInvoice(api.writer, writeRequest(officer, bookA), late.invoice.id, '2027-01-10', now),
      ).rejects.toMatchObject({ response: { code: 'finance.fee_version_not_in_force' } });
    });

    it('refuses every edit of an issued invoice, its lines and taxes', async () => {
      const { version } = await approvedVersion(bookA);
      const draft = await draftInvoice(
        api.writer,
        keyStore,
        writeRequest(officer, bookA),
        draftBody(bookA, version),
      );
      await issueInvoice(
        api.writer,
        writeRequest(officer, bookA),
        draft.invoice.id,
        '2027-01-10',
        now,
      );
      const id = draft.invoice.id;
      const edits = [
        sql`UPDATE finance.invoices SET due_on = '2027-06-01' WHERE tenant_id = ${bookA}::uuid AND id = ${id}::uuid`,
        sql`UPDATE finance.invoices SET status = 'cancelled' WHERE tenant_id = ${bookA}::uuid AND id = ${id}::uuid`,
      ];
      for (const edit of edits) {
        const failure = await failureOf(asApi(officer, [bookA], (tx) => tx.execute(edit)));
        expect(failure.message).toContain('finance.invoice_issued');
      }
      const line = await failureOf(
        asApi(officer, [bookA], (tx) =>
          tx.execute(sql`UPDATE finance.invoice_lines SET amount_minor = 1
                          WHERE tenant_id = ${bookA}::uuid AND invoice_id = ${id}::uuid`),
        ),
      );
      expect(line.code).toBe('42501');
      const added = await failureOf(
        asApi(officer, [bookA], (tx) =>
          tx.execute(
            sql`INSERT INTO finance.invoice_installments (tenant_id, invoice_id, installment_no,
                                                          due_on, amount_minor)
                VALUES (${bookA}::uuid, ${id}::uuid, 9, '2027-09-01', 1)`,
          ),
        ),
      );
      expect(added.message).toContain('finance.invoice_issued');
      await expect(
        cancelInvoice(api.writer, writeRequest(officer, bookA), id),
      ).rejects.toMatchObject({ response: { code: 'finance.invoice_issued' } });
    });

    it('refuses a line that is not its fee item`s price', async () => {
      const { version } = await approvedVersion(bookA);
      const draft = await draftInvoice(api.writer, keyStore, writeRequest(officer, bookA), {
        ...draftBody(bookA, version),
        lines: [{ feeItemId: version.items[0]!.id, quantity: 1 }],
      });
      const tuition = version.items.find((item) => item.code === 'tuition')!;
      const failure = await failureOf(
        asApi(officer, [bookA], (tx) =>
          tx.execute(
            sql`INSERT INTO finance.invoice_lines
                  (tenant_id, invoice_id, line_no, fee_tenant_id, fee_schedule_version_id,
                   fee_item_id, fee_kind, description, quantity, unit_amount_minor, amount_minor,
                   tax_code_id)
                VALUES (${bookA}::uuid, ${draft.invoice.id}::uuid, 9, ${bookA}::uuid,
                        ${version.id}::uuid, ${tuition.id}::uuid, 'tuition',
                        'Example tuition, one term', 1, 1, 1, ${STANDARD_TAX}::uuid)`,
          ),
        ),
      );
      expect(failure.message).toContain('finance.line_price_mismatch');
    });

    it('replays a retried issue without a second number or posting (SRS §19)', async () => {
      const { version } = await approvedVersion(bookA);
      const draft = await draftInvoice(
        api.writer,
        keyStore,
        writeRequest(officer, bookA),
        draftBody(bookA, version),
      );
      const request = writeRequest(officer, bookA);
      const first = await issueInvoice(api.writer, request, draft.invoice.id, '2027-01-10', now);
      const again = await issueInvoice(api.writer, request, draft.invoice.id, '2027-01-10', now);
      expect(again.outcome.replayed).toBe(true);
      expect(again.invoice).toEqual(first.invoice);
      const entries = await asApi(officer, [bookA], async (tx) => {
        const result = await tx.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM finance.journal_entries e
               WHERE e.tenant_id = ${bookA}::uuid AND e.source_id = ${draft.invoice.id}::uuid`,
        );
        return result.rows[0]!.n;
      });
      expect(entries).toBe(1);
    });

    it('refuses a document date away from the clock`s date', async () => {
      const { version } = await approvedVersion(bookA);
      const draft = await draftInvoice(
        api.writer,
        keyStore,
        writeRequest(officer, bookA),
        draftBody(bookA, version),
      );
      await expect(
        issueInvoice(api.writer, writeRequest(officer, bookA), draft.invoice.id, '2026-12-31', now),
      ).rejects.toMatchObject({ response: { code: 'finance.issue_date_out_of_range' } });
    });

    it('stores the bill-to copy only as ciphertext under the book key', async () => {
      const { version } = await approvedVersion(bookA);
      const draft = await draftInvoice(
        api.writer,
        keyStore,
        writeRequest(officer, bookA),
        draftBody(bookA, version),
      );
      // The API cannot read the copy back at all (no SELECT grant).
      const refused = await failureOf(
        asApi(officer, [bookA], (tx) =>
          tx.execute(sql`SELECT 1 FROM finance.invoice_bill_to WHERE tenant_id = ${bookA}::uuid`),
        ),
      );
      expect(refused.code).toBe('42501');
      // The table owner reads it through a test-only policy of this scratch copy.
      const owner = await connect('app_migrator', DB);
      let row: { name: Buffer; dek: string; book: string };
      try {
        await owner.query(`CREATE POLICY test_owner_select ON finance.invoice_bill_to FOR SELECT
                             TO app_migrator USING (true)`);
        await owner.query(`CREATE POLICY test_owner_select ON finance.book_keys FOR SELECT
                             TO app_migrator USING (true)`);
        const result = await owner.query<{ name: Buffer; dek: string; book: string }>(
          `SELECT b.legal_name_enc AS name, b.dek_id::text AS dek, k.dek_id::text AS book
             FROM finance.invoice_bill_to b
             JOIN finance.book_keys k ON k.tenant_id = b.tenant_id
            WHERE b.tenant_id = $1 AND b.invoice_id = $2`,
          [bookA, draft.invoice.id],
        );
        row = result.rows[0]!;
      } finally {
        await owner.query('DROP POLICY IF EXISTS test_owner_select ON finance.invoice_bill_to');
        await owner.query('DROP POLICY IF EXISTS test_owner_select ON finance.book_keys');
        await owner.end();
      }
      expect(row.dek).toBe(row.book);
      expect(row.name.includes(Buffer.from('Example Student'))).toBe(false);
      const plain = await keyStore.decrypt(
        { kind: 'person', id: officer },
        storedCiphertext(row.dek, row.name),
      );
      expect(plain.toString('utf8')).toBe('Example Student');
    });

    it('copies the fee item`s intake onto each invoice line, whoever reads it (M2-8, CMS-FIN-06)', async () => {
      const tuition = versionBody().items[0]!;
      const { version } = await approvedVersion(bookA, {
        items: [{ ...tuition, intakeId }, versionBody().items[1]!],
      });
      const scope = [HQ_TENANT_ID, bookA];
      const draft = await draftInvoice(
        api.writer,
        keyStore,
        writeRequest(officer, HQ_TENANT_ID, scope),
        draftBody(bookA, version),
      );
      const lines = draft.invoice.lines.map((line) => [line.feeKind, line.intakeId]);
      expect(lines).toEqual([
        ['tuition', intakeId],
        ['application', null],
      ]);
      // Stored on the line itself, from the fee item, never from the writer.
      const stored = await asApi(officer, scope, async (tx) => {
        const result = await tx.execute<{ intake_id: string | null }>(
          sql`SELECT l.intake_id::text FROM finance.invoice_lines l
               WHERE l.tenant_id = ${HQ_TENANT_ID}::uuid AND l.invoice_id = ${draft.invoice.id}::uuid
               ORDER BY l.line_no`,
        );
        return result.rows.map((row) => row.intake_id);
      });
      expect(stored).toEqual([intakeId, null]);
    });

    it('lets the HQ book invoice a franchise`s local tuition (DM-2, Q-8)', async () => {
      const { version } = await approvedVersion(bookA);
      const scope = [HQ_TENANT_ID, bookA];
      const draft = await draftInvoice(
        api.writer,
        keyStore,
        writeRequest(officer, HQ_TENANT_ID, scope),
        draftBody(bookA, version),
      );
      const issued = await issueInvoice(
        api.writer,
        writeRequest(officer, HQ_TENANT_ID, scope),
        draft.invoice.id,
        '2027-01-10',
        now,
      );
      expect(issued.invoice).toMatchObject({ tenantId: HQ_TENANT_ID, totalMinor: '115000' });
      // Book B may not price from book A's fees.
      const failure = await failureOf(
        asApi(officer, [bookB, bookA], (tx) =>
          tx.execute(
            sql`INSERT INTO finance.invoices (tenant_id, bill_to_person_id, fee_tenant_id,
                                              fee_schedule_version_id, currency, due_on)
                VALUES (${bookB}::uuid, ${student}::uuid, ${bookA}::uuid, ${version.id}::uuid,
                        ${XTS}, '2027-02-01')`,
          ),
        ),
      );
      expect(failure.message).toContain('finance.fee_owner_invalid');
    });

    it('refuses a finance write without a signed-in person (no AI or service writes)', async () => {
      const failure = await failureOf(
        asApi(null, [bookA], (tx) =>
          tx.execute(sql`INSERT INTO finance.fee_schedules (tenant_id, code, name)
                          VALUES (${bookA}::uuid, 'no-person', 'Example')`),
        ),
      );
      expect(failure.message).toContain('finance.person_required');
    });
  });

  describe('credit notes (FINF-05, D16)', () => {
    async function issuedInvoice() {
      const { version } = await approvedVersion(bookA);
      const draft = await draftInvoice(
        api.writer,
        keyStore,
        writeRequest(officer, bookA),
        draftBody(bookA, version),
      );
      return (
        await issueInvoice(
          api.writer,
          writeRequest(officer, bookA),
          draft.invoice.id,
          '2027-01-10',
          now,
        )
      ).invoice;
    }

    it('credits part of a line with its tax, by a second person, and posts it', async () => {
      const invoice = await issuedInvoice();
      const requested = await requestCreditNote(
        api.writer,
        writeRequest(officer, bookA),
        invoice.id,
        {
          reasonCode: 'withdrawal',
          lines: [{ invoiceLineNo: 1, amountMinor: '40000' }],
        },
      );
      await expect(
        decideCreditNote(
          api.writer,
          writeRequest(officer, bookA),
          requested.creditNote.id,
          { action: 'approve', issuedOn: '2027-01-10' },
          now,
        ),
      ).rejects.toMatchObject({ response: { code: 'finance.self_approval' } });
      const issued = await decideCreditNote(
        api.writer,
        writeRequest(approver, bookA),
        requested.creditNote.id,
        { action: 'approve', issuedOn: '2027-01-10' },
        now,
      );
      expect(issued.creditNote).toMatchObject({
        status: 'issued',
        totalMinor: '44000',
        lines: [{ invoiceLineNo: 1, amountMinor: '40000', taxMinor: '4000' }],
      });
      expect(issued.creditNote.creditNoteNumber).toMatch(/^CN-2027-\d{6}$/);
      const after = await readInvoice(
        api.writer,
        { personId: officer, tenantIds: [bookA] },
        bookA,
        invoice.id,
      );
      expect(after.creditedMinor).toBe('44000');
      expect(after.totalMinor).toBe(invoice.totalMinor);
    });

    it('totals the month of a book exactly for the franchise dashboard, never another book (M1-34, OPS-01)', async () => {
      const january = { from: '2027-01-01', to: '2027-02-01' };
      const totalsOf = async (scope: string): Promise<BookStatementTotal | undefined> =>
        (await readBookStatement(api.reader, context(officer, [scope]), bookA, january)).find(
          (total) => total.currency === XTS,
        );
      const before = await totalsOf(bookA);
      const invoice = await issuedInvoice();
      const requested = await requestCreditNote(
        api.writer,
        writeRequest(officer, bookA),
        invoice.id,
        { reasonCode: 'withdrawal', lines: [{ invoiceLineNo: 1, amountMinor: '40000' }] },
      );
      await decideCreditNote(
        api.writer,
        writeRequest(approver, bookA),
        requested.creditNote.id,
        { action: 'approve', issuedOn: '2027-01-10' },
        now,
      );
      const after = await totalsOf(bookA);
      // Lines plus taxes: 100000 + 10 % tax + 5000; the credit 40000 + 4000.
      expect(BigInt(after!.invoicedMinor) - BigInt(before?.invoicedMinor ?? '0')).toBe(115_000n);
      expect(BigInt(after!.creditedMinor) - BigInt(before?.creditedMinor ?? '0')).toBe(44_000n);
      expect(invoice.totalMinor).toBe('115000');
      // Outside the month, nothing; another franchise's scope never reads
      // book A, even when it names book A (TEN-01).
      expect(
        await readBookStatement(api.reader, context(officer, [bookA]), bookA, {
          from: '2027-02-01',
          to: '2027-03-01',
        }),
      ).toEqual([]);
      expect(await totalsOf(bookB)).toBeUndefined();
    });

    it('refuses a credit dated before its invoice, and one decided by the billed student', async () => {
      const { version } = await approvedVersion(bookA);
      const draft = await draftInvoice(api.writer, keyStore, writeRequest(officer, bookA), {
        ...draftBody(bookA, version),
        studentPersonId: approver,
      });
      // Dated tomorrow (the one-day window of the clock).
      const invoice = (
        await issueInvoice(
          api.writer,
          writeRequest(officer, bookA),
          draft.invoice.id,
          '2027-01-11',
          now,
        )
      ).invoice;
      const requested = await requestCreditNote(
        api.writer,
        writeRequest(officer, bookA),
        invoice.id,
        {
          reasonCode: 'billing_error',
          lines: [{ invoiceLineNo: 1, amountMinor: '1000' }],
        },
      );
      await expect(
        decideCreditNote(
          api.writer,
          writeRequest(approver, bookA),
          requested.creditNote.id,
          { action: 'approve', issuedOn: '2027-01-11' },
          now,
        ),
      ).rejects.toMatchObject({ response: { code: 'finance.self_approval' } });
      const third = randomUUID();
      await expect(
        decideCreditNote(
          api.writer,
          writeRequest(third, bookA),
          requested.creditNote.id,
          { action: 'approve', issuedOn: '2027-01-10' },
          now,
        ),
      ).rejects.toMatchObject({ response: { code: 'finance.credit_before_invoice' } });
    });

    it('credits a whole line in parts and gives back exactly its tax', async () => {
      const invoice = await issuedInvoice();
      const approve = async (amountMinor: string) => {
        const requested = await requestCreditNote(
          api.writer,
          writeRequest(officer, bookA),
          invoice.id,
          { reasonCode: 'withdrawal', lines: [{ invoiceLineNo: 1, amountMinor }] },
        );
        return decideCreditNote(
          api.writer,
          writeRequest(approver, bookA),
          requested.creditNote.id,
          { action: 'approve', issuedOn: '2027-01-10' },
          now,
        );
      };
      const parts = [await approve('33333'), await approve('33333'), await approve('33334')];
      const taxes = parts.map((part) => BigInt(part.creditNote.lines[0]!.taxMinor));
      expect(taxes.reduce((sum, tax) => sum + tax, 0n)).toBe(10_000n);
      const after = await readInvoice(
        api.writer,
        { personId: officer, tenantIds: [bookA] },
        bookA,
        invoice.id,
      );
      expect(after.creditedMinor).toBe('110000');
    });

    it('refuses a credit beyond what is left of the line', async () => {
      const invoice = await issuedInvoice();
      const first = await requestCreditNote(api.writer, writeRequest(officer, bookA), invoice.id, {
        reasonCode: 'withdrawal',
        lines: [{ invoiceLineNo: 1, amountMinor: '80000' }],
      });
      const second = await requestCreditNote(api.writer, writeRequest(officer, bookA), invoice.id, {
        reasonCode: 'withdrawal',
        lines: [{ invoiceLineNo: 1, amountMinor: '30000' }],
      });
      await decideCreditNote(
        api.writer,
        writeRequest(approver, bookA),
        first.creditNote.id,
        { action: 'approve', issuedOn: '2027-01-10' },
        now,
      );
      await expect(
        decideCreditNote(
          api.writer,
          writeRequest(approver, bookA),
          second.creditNote.id,
          { action: 'approve', issuedOn: '2027-01-10' },
          now,
        ),
      ).rejects.toMatchObject({ response: { code: 'finance.credit_exceeds_invoice' } });
    });
  });

  it('keeps every new finance table inside its tenant for every login role (TEN-01)', async () => {
    // Book B gets rows of its own, so each probe has another tenant to miss.
    const { version } = await approvedVersion(bookB);
    const award = await requestStudentAward(api.writer, writeRequest(officer, bookB), {
      studentPersonId: student,
      feeTenantId: bookB,
      feeScheduleVersionId: version.id,
      kind: 'discount',
      appliesToKind: 'tuition',
      amountMinor: '1000',
      reasonCode: 'sibling',
    });
    expect(award.award.status).toBe('requested');
    const draft = await draftInvoice(
      api.writer,
      keyStore,
      writeRequest(officer, bookB),
      draftBody(bookB, version),
    );
    await issueInvoice(
      api.writer,
      writeRequest(officer, bookB),
      draft.invoice.id,
      '2027-01-10',
      now,
    );
    const probes: [string, string, 'app_api'[]][] = [
      ['finance.fee_schedules', 'name', ['app_api']],
      ['finance.fee_schedule_versions', 'status', ['app_api']],
      ['finance.fee_items', 'amount_minor', ['app_api']],
      ['finance.installment_plans', 'name', ['app_api']],
      ['finance.installment_plan_lines', 'share_bp', ['app_api']],
      ['finance.student_awards', 'status', ['app_api']],
      ['finance.book_keys', 'dek_id', ['app_api']],
      ['finance.invoices', 'status', ['app_api']],
      // Written by the API, read by no login role.
      ['finance.invoice_bill_to', 'dek_id', []],
      ['finance.invoice_lines', 'amount_minor', ['app_api']],
      ['finance.invoice_line_taxes', 'tax_minor', ['app_api']],
      ['finance.invoice_installments', 'amount_minor', ['app_api']],
    ];
    const violations: string[] = [];
    for (const [table, updateColumn, readers] of probes) {
      violations.push(
        ...(await checkCrossTenantIsolation({
          database: DB,
          table,
          tenantColumn: 'tenant_id',
          own: bookA,
          other: bookB,
          readers,
          updateColumn,
        })),
      );
    }
    expect(violations).toEqual([]);
  });
});
