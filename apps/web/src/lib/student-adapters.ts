/**
 * Maps the API's student self-service answers (`@ivu/contracts`: the own record, the registration
 * with its holds, and the fee reads) onto the view shapes the student screens use
 * (`./contracts/student`). Only the server's values are passed on: where a contract has no such
 * field, the view field is left out or empty, never invented (decision 9). Codes become plain words
 * here; what a hold blocks comes from the API's flags only.
 */
import type {
  CheckoutDisclosure as ApiDisclosure,
  Hold as ApiHold,
  OwnStudentRecord,
  StudentInvoice as ApiInvoice,
  StudentInvoiceSummary,
  StudentPaymentList,
  StudentPaymentPlan,
} from '@ivu/contracts';
import type * as st from './contracts/student';

/** The student's programme enrollments, from `GET /v1/students/me`. */
export function programsOf(record: OwnStudentRecord): st.ProgramEnrollment[] {
  return record.enrollments.map((e) => ({
    id: e.id,
    programCode: e.program.code,
    programName: e.program.name,
    curriculumVersion: `Version ${e.program.versionNo}`,
    cohort: e.cohort.sessionName,
    status: e.status,
    startedOn: e.startedOn,
    completedOn: e.completedOn,
  }));
}

/** What to do about a hold, by its reason code (plain words for the code, not a rule). */
const CLEAR_BY_REASON: Record<ApiHold['reasonCode'], string> = {
  official_transcript_withheld: 'Contact the registrar about your official transcript.',
  award_withheld: 'Contact the registrar about your award.',
  balance_overdue: 'Pay the overdue balance on your fees page.',
  documents_missing: 'Send the documents admissions asked for.',
  conduct_review: 'The registrar will contact you about a review.',
  other_registrar_reason: 'Contact the registrar to find out more.',
};

const SOURCE_BY_TYPE: Record<ApiHold['holdType'], st.HoldSource> = {
  registrar_transcript_withholding: 'registrar',
  registrar_award_withholding: 'registrar',
  finance_overdue: 'finance',
  documents_outstanding: 'admissions',
};

/**
 * The student's open holds, from `GET /v1/students/me/registration`. No hold blocks registration,
 * exam entry, earned records or learning (FINF-07, owner decision 2026-12-21); only a manual
 * registrar hold withholds the official transcript or the award, as the API's flags say.
 */
export function holdsOf(holds: readonly ApiHold[]): st.Hold[] {
  return holds
    .filter((h) => h.releasedAt === null)
    .map((h) => ({
      id: h.id,
      typeLabel: h.label,
      placedAt: h.placedAt,
      source: SOURCE_BY_TYPE[h.holdType],
      howToClear: CLEAR_BY_REASON[h.reasonCode],
      href: h.holdType === 'finance_overdue' ? '/app/fees' : null,
      blocks: {
        registration: false,
        examEntry: false,
        award: h.withholdsAward,
        officialTranscript: h.withholdsOfficialTranscript,
      },
    }));
}

/** The view state of an invoice: the server's state, split into unpaid and part-paid. */
function stateOf(inv: StudentInvoiceSummary): st.InvoiceState {
  if (inv.state === 'open') return BigInt(inv.paidMinor) > 0n ? 'part-paid' : 'unpaid';
  return inv.state;
}

/** One issued invoice in the list (no lines: the list answer has none). */
export function invoiceOf(inv: StudentInvoiceSummary): st.StudentInvoice {
  return {
    id: inv.id,
    invoiceNumber: inv.invoiceNumber,
    description: inv.description,
    currency: inv.currency,
    issuedOn: inv.issuedOn,
    dueOn: inv.dueOn,
    lines: [],
    totalMinor: inv.totalMinor,
    creditedMinor: inv.creditedMinor,
    paidMinor: inv.paidMinor,
    balanceMinor: inv.balanceMinor,
    state: stateOf(inv),
    payable: inv.payable,
    notPayableReason: null,
  };
}

/** One invoice with its lines, from `GET /v1/students/me/invoices/{id}`. */
export function invoiceDetailOf(inv: ApiInvoice): st.StudentInvoice {
  return {
    ...invoiceOf(inv),
    lines: inv.lines.map((l) => ({ description: l.description, amountMinor: l.amountMinor })),
  };
}

/** The earliest instalment still to pay of a plan, or a far date when all are paid. */
const nextDueOf = (plan: StudentPaymentPlan['plans'][number]): string =>
  plan.instalments.find((i) => i.state !== 'paid')?.dueOn ?? '9999-12-31';

/**
 * The payment plan the fees page shows: the one with the earliest instalment still to pay (the
 * answer sets no order), or null when there is none. Awards are not part of this answer.
 */
export function planOf(answer: StudentPaymentPlan): st.PaymentPlan | null {
  const plan = [...answer.plans].sort((a, b) => nextDueOf(a).localeCompare(nextDueOf(b)))[0];
  if (!plan) return null;
  return {
    title: `Payment plan for invoice ${plan.invoiceNumber}`,
    currency: plan.currency,
    instalments: plan.instalments,
    totalLabel: 'Total',
    totalMinor: plan.totalMinor,
    awards: [],
  };
}

/** Payments and refunds, newest first, as the server lists them. */
export function paymentsOf(answer: StudentPaymentList): st.PaymentRecord[] {
  return answer.items.map((p) => ({
    id: p.id,
    receivedOn: p.receivedOn,
    description: `${p.kind === 'refund' ? 'Refund' : 'Payment'}${
      p.invoiceNumber ? ` for invoice ${p.invoiceNumber}` : ''
    }`,
    amountMinor: p.amountMinor,
    currency: p.currency,
    state: p.state,
  }));
}

/**
 * The amount and the award text shown before payment (HEF-03): recorded on the invoice, or the
 * programme's current approval when none was recorded (`source`).
 */
export function disclosureOf(d: ApiDisclosure): st.CheckoutDisclosure {
  return {
    invoiceId: d.invoiceId,
    amountMinor: d.amountMinor,
    currency: d.currency,
    award: d.award
      ? {
          disclosureId: d.award.disclosureId,
          awardingBody: d.award.awardingBody,
          recognitionNotes: d.award.recognitionNotes,
          source: d.award.source,
        }
      : null,
  };
}
