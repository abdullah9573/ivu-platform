import type { Hold, OwnStudentRecord, StudentInvoice, StudentPaymentList } from '@ivu/contracts';
import {
  disclosureOf,
  holdsOf,
  invoiceDetailOf,
  invoiceOf,
  paymentsOf,
  planOf,
  programsOf,
} from './student-adapters';

const ID = '00000000-0000-4000-8000-000000000001';

const invoice: StudentInvoice = {
  id: ID,
  invoiceNumber: 'INV-2026-000001',
  description: 'Example tuition',
  currency: 'XTS',
  issuedOn: '2026-12-25',
  dueOn: '2027-01-24',
  totalMinor: '90000',
  creditedMinor: '0',
  paidMinor: '0',
  balanceMinor: '90000',
  state: 'open',
  payable: true,
  lines: [{ lineNo: 1, feeKind: 'tuition', description: 'Example tuition', amountMinor: '90000' }],
  installments: [],
};

const hold = (over: Partial<Hold>): Hold => ({
  id: ID,
  holdType: 'finance_overdue',
  label: 'Overdue balance',
  withholdsOfficialTranscript: false,
  withholdsAward: false,
  reasonCode: 'balance_overdue',
  placedAt: '2026-12-25T10:00:00Z',
  releasedAt: null,
  releaseReasonCode: null,
  ...over,
});

describe('student self-service answers mapped onto the screens', () => {
  it('lists the programmes of the own record without inventing a centre or award', () => {
    const record: OwnStudentRecord = {
      studentId: ID,
      studentNumber: 'S123456789',
      firstEnrolledAt: '2026-12-25T10:00:00Z',
      enrollments: [
        {
          id: ID,
          status: 'active',
          startedOn: '2027-02-01',
          completedOn: null,
          program: {
            programVersionId: ID,
            code: 'EX-CERT',
            name: 'Example Certificate',
            versionNo: 2,
          },
          cohort: {
            intakeId: ID,
            sessionName: 'Example term',
            startsOn: '2027-02-01',
            endsOn: '2027-06-30',
          },
        },
      ],
    };
    expect(programsOf(record)).toEqual([
      expect.objectContaining({
        programCode: 'EX-CERT',
        programName: 'Example Certificate',
        curriculumVersion: 'Version 2',
        cohort: 'Example term',
      }),
    ]);
    expect(programsOf(record)[0]).not.toHaveProperty('enrolledVia');
    expect(programsOf(record)[0]).not.toHaveProperty('award');
  });

  it('keeps open holds only, blocks nothing but what the API flags (FINF-07)', () => {
    const list = holdsOf([
      hold({}),
      hold({ id: 'released', releasedAt: '2026-12-26T00:00:00Z' }),
      hold({
        holdType: 'registrar_award_withholding',
        reasonCode: 'award_withheld',
        withholdsAward: true,
      }),
    ]);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ source: 'finance', href: '/app/fees' });
    expect(list[0]?.blocks).toEqual({
      registration: false,
      examEntry: false,
      award: false,
      officialTranscript: false,
    });
    expect(list[1]).toMatchObject({ source: 'registrar', href: null, blocks: { award: true } });
  });

  it('splits open invoices into unpaid and part-paid and keeps the other states', () => {
    expect(invoiceOf(invoice).state).toBe('unpaid');
    expect(invoiceOf({ ...invoice, paidMinor: '100' }).state).toBe('part-paid');
    expect(invoiceOf({ ...invoice, state: 'credited' }).state).toBe('credited');
    expect(invoiceOf(invoice).lines).toEqual([]);
    expect(invoiceDetailOf(invoice).lines).toEqual([
      { description: 'Example tuition', amountMinor: '90000' },
    ]);
  });

  it('shows the first payment plan, or none', () => {
    expect(planOf({ plans: [] })).toBeNull();
    expect(
      planOf({
        plans: [
          {
            invoiceId: ID,
            invoiceNumber: 'INV-2026-000001',
            currency: 'XTS',
            totalMinor: '90000',
            instalments: [{ dueOn: '2027-01-24', amountMinor: '90000', state: 'due' }],
          },
        ],
      }),
    ).toMatchObject({ currency: 'XTS', totalMinor: '90000', awards: [] });
  });

  it('picks the plan with the earliest instalment still to pay', () => {
    const plan = (invoiceNumber: string, dueOn: string) => ({
      invoiceId: ID,
      invoiceNumber,
      currency: 'XTS',
      totalMinor: '100',
      instalments: [{ dueOn, amountMinor: '100', state: 'due' as const }],
    });
    expect(
      planOf({ plans: [plan('LATE', '2027-05-01'), plan('SOON', '2027-02-01')] })?.title,
    ).toContain('SOON');
  });

  it('describes payments and refunds and keeps a missing award text as null', () => {
    const payments: StudentPaymentList = {
      items: [
        {
          id: ID,
          kind: 'refund',
          invoiceNumber: 'INV-2026-000001',
          receivedOn: '2026-12-25',
          amountMinor: '-100',
          currency: 'XTS',
          state: 'refunded',
        },
      ],
    };
    expect(paymentsOf(payments)[0]?.description).toBe('Refund for invoice INV-2026-000001');
    expect(
      disclosureOf({ invoiceId: ID, amountMinor: '1', currency: 'XTS', award: null }).award,
    ).toBeNull();
  });
});
