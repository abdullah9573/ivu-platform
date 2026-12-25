import { AGEING_BUCKETS, ageInvoice, type AgeingInstallment } from '../domain/ageing.js';
import type { ComputedReport } from './report-common.js';

// The shapes the invoice reports share (Milestone 1 task 66; Milestone 2
// tasks 8 and 8b): the book's own receivables ageing and invoices and
// collections, and a franchise's view of the HQ book, build their rows here,
// so the columns, buckets and money rules never drift apart (task 8b domain
// review). Amounts are bigints of minor units (D5).

/** The columns of the receivables_ageing report. */
export const AGEING_COLUMNS: readonly string[] = [
  'student_person_id',
  'currency',
  ...AGEING_BUCKETS.map((bucket) => `${bucket}_minor`),
  'total_minor',
];

/** The columns of the invoices_collected report. */
export const COLLECTED_COLUMNS: readonly string[] = [
  'franchise_tenant_id',
  'intake_id',
  'currency',
  'invoice_count',
  'issued_minor',
  'collected_minor',
];

/** One issued invoice as the ageing reads it at the period's end. */
export interface AgeableInvoice {
  readonly person: string;
  readonly currency: string;
  readonly creditedMinor: bigint;
  readonly paidMinor: bigint;
  /** The plan's installments, or the total on the invoice's due date. */
  readonly installments: readonly AgeingInstallment[];
}

/** The installments as the queries send them (amounts as text, never JSON numbers). */
export function installmentsOf(
  items: readonly { readonly due: string; readonly amount: string }[],
): AgeingInstallment[] {
  return items.map((item) => ({ dueOn: item.due, amountMinor: BigInt(item.amount) }));
}

/**
 * The receivables_ageing report: each student's open invoices by bucket
 * on `asOf` (credits off the latest installments, payments off the
 * earliest, task 8), one row per student and currency.
 */
export function ageingReport(invoices: readonly AgeableInvoice[], asOf: string): ComputedReport {
  const byStudent = new Map<string, bigint[]>();
  for (const invoice of invoices) {
    const key = `${invoice.person}|${invoice.currency}`;
    const buckets = byStudent.get(key) ?? AGEING_BUCKETS.map(() => 0n);
    const aged = ageInvoice(
      invoice.installments,
      { creditedMinor: invoice.creditedMinor, paidMinor: invoice.paidMinor },
      asOf,
    );
    aged.forEach((value, index) => {
      buckets[index]! += value;
    });
    byStudent.set(key, buckets);
  }
  const rows = [...byStudent]
    .map(([key, buckets]) => {
      const [person, currency] = key.split('|') as [string, string];
      const total = buckets.reduce((sum, value) => sum + value, 0n);
      return [person, currency, ...buckets.map((value) => value.toString()), total.toString()];
    })
    .filter((row) => row[row.length - 1] !== '0');
  return {
    columns: AGEING_COLUMNS,
    rows,
    subjectCount: new Set(rows.map((row) => row[0])).size,
  };
}
