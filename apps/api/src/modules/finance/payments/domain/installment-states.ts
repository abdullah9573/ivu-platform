// A student's installments and invoice state on a day (student fee reads;
// CMS-FIN-01, CMS-FIN-02). Everything settled (payments and issued credit
// notes) covers the installments in due order, the rule the checkout's
// minimum payment uses (finance.invoice_min_payment_minor(), task 31), so
// what the student sees as due is what the checkout asks for at least.
// What is left of each installment is paid (nothing left), overdue (its
// date has passed), due (the earliest open one whose date has not passed)
// or later. Amounts are bigints of minor units (D5).

/** One installment of an invoice. */
export interface PlanInstallment {
  /** A civil date, `YYYY-MM-DD`. */
  readonly dueOn: string;
  readonly amountMinor: bigint;
}

/** What was credited and paid on the invoice. */
export interface PlanSettlement {
  readonly creditedMinor: bigint;
  readonly paidMinor: bigint;
}

/** One installment with what is left of it and its state. */
export interface InstallmentWithState extends PlanInstallment {
  readonly state: 'paid' | 'due' | 'overdue' | 'later';
}

function takeOff(parts: bigint[], order: readonly number[], amount: bigint): bigint {
  let left = amount;
  for (const index of order) {
    if (left <= 0n) break;
    const part = parts[index]! < left ? parts[index]! : left;
    parts[index]! -= part;
    left -= part;
  }
  return left;
}

/** Each installment, earliest first, with what is left of it and its state on `today`. */
export function installmentStates(
  installments: readonly PlanInstallment[],
  settlement: PlanSettlement,
  today: string,
): InstallmentWithState[] {
  const plan = [...installments].sort((a, b) => a.dueOn.localeCompare(b.dueOn));
  const parts = plan.map((item) => item.amountMinor);
  const earliestFirst = parts.map((_, index) => index);
  takeOff(parts, earliestFirst, settlement.paidMinor + settlement.creditedMinor);
  let dueGiven = false;
  return plan.map((item, index) => {
    const left = parts[index]!;
    let state: InstallmentWithState['state'] = 'paid';
    if (left > 0n && item.dueOn < today) state = 'overdue';
    else if (left > 0n && !dueGiven) state = 'due';
    else if (left > 0n) state = 'later';
    if (state === 'due') dueGiven = true;
    return { dueOn: item.dueOn, amountMinor: left, state };
  });
}

/**
 * The invoice's state on `today`: credited (settled by credit notes alone,
 * nothing paid), paid, overdue (an installment past its date) or open.
 */
export function invoiceState(
  installments: readonly PlanInstallment[],
  settlement: PlanSettlement,
  today: string,
): 'open' | 'overdue' | 'paid' | 'credited' {
  const states = installmentStates(installments, settlement, today);
  if (states.every((item) => item.state === 'paid')) {
    return settlement.paidMinor === 0n && settlement.creditedMinor > 0n ? 'credited' : 'paid';
  }
  return states.some((item) => item.state === 'overdue') ? 'overdue' : 'open';
}
