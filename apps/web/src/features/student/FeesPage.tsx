'use client';

import { Banner, Button, DataTable, EmptyState, StatusChip } from '@/design-system';
import type {
  Hold,
  InstalmentState,
  PaymentPlan,
  PaymentRecord,
  StudentInvoice,
} from '@/lib/contracts/student';
import {
  currencyName,
  formatDate,
  formatMinor,
  formatShortDay,
  formatTableDate,
} from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useInvoices, useMyHolds, useMyPaymentPlan, useMyPayments } from '@/lib/useApi';
import { PayPanel } from './PayPanel';

/** An ISO date (`2026-12-28`) as a full date, read as that calendar day wherever the person is. */
export const formatDueOn = (day: string): string => formatDate(`${day}T00:00:00Z`, 'UTC');

/** True when something is left to pay on the invoice, by the server's balance and state. */
export const isOpenInvoice = (i: StudentInvoice): boolean =>
  i.state !== 'paid' && i.state !== 'credited' && BigInt(i.balanceMinor) > 0n;

/**
 * The invoice to pay first: an overdue one before the others, then the earliest due date (the
 * answer lists invoices newest first).
 */
export const firstDue = (invoices: StudentInvoice[]): StudentInvoice | undefined =>
  invoices
    .filter(isOpenInvoice)
    .sort(
      (a, b) =>
        Number(b.state === 'overdue') - Number(a.state === 'overdue') ||
        a.dueOn.localeCompare(b.dueOn),
    )[0];

const INSTALMENT: Record<InstalmentState, string> = {
  paid: 'Paid',
  due: 'Due',
  overdue: 'Overdue',
  later: 'Later',
};

const PAYMENT: Record<
  PaymentRecord['state'],
  { label: string; tone: 'success' | 'neutral' | 'info' }
> = {
  paid: { label: 'Paid', tone: 'success' },
  refunded: { label: 'Refunded', tone: 'neutral' },
  pending: { label: 'Pending', tone: 'info' },
};

/** The payment plan: one bar per instalment with its state and day, then the plan total. */
function PlanBlock({ plan }: { plan: PaymentPlan }) {
  return (
    <section className="app-group" aria-labelledby="plan-heading">
      <h2 id="plan-heading">{plan.title}</h2>
      <ol className="plan-bar" aria-label="Instalments">
        {plan.instalments.map((i) => (
          <li key={i.dueOn} className={`plan-step plan-step-${i.state}`}>
            <span className="plan-step-bar" aria-hidden="true" />
            <strong>{INSTALMENT[i.state]}</strong>
            <span className="muted">{formatShortDay(i.dueOn)}</span>
          </li>
        ))}
      </ol>
      <dl className="facts">
        <div>
          <dt>{plan.totalLabel}</dt>
          <dd>{formatMinor(plan.totalMinor, plan.currency)}</dd>
        </div>
      </dl>
      {plan.awards.map((a) => (
        <Banner key={a.title} tone="success" title={a.title}>
          {a.note}
        </Banner>
      ))}
    </section>
  );
}

/** Asks for help with paying; finance support is reached through Help. */
function TroublePaying() {
  return (
    <div className="trouble-paying">
      <p>Having trouble paying? We can help with a new plan or financial aid.</p>
      <Button href="/app/help">Talk to finance</Button>
    </div>
  );
}

/** Payments and refunds with their receipts. Receipt files come later, so the link is locked. */
function PaymentHistory({ rows }: { rows: PaymentRecord[] }) {
  return (
    <section className="app-group" id="payment-history" aria-labelledby="history-heading">
      <h2 id="history-heading">Payment history</h2>
      {rows.length === 0 ? (
        <p className="muted">No payments yet.</p>
      ) : (
        <DataTable
          caption="Payment history"
          rows={rows as unknown as Record<string, unknown>[]}
          columns={[
            {
              key: 'receivedOn',
              label: 'Date',
              render: (r) => formatTableDate(String(r.receivedOn)),
            },
            { key: 'description', label: 'Description' },
            {
              key: 'amountMinor',
              label: 'Amount',
              align: 'right',
              render: (r) => formatMinor(String(r.amountMinor), String(r.currency)),
            },
            {
              key: 'state',
              label: 'Status',
              render: (r) => {
                const s = PAYMENT[(r as unknown as PaymentRecord).state];
                return <StatusChip tone={s.tone}>{s.label}</StatusChip>;
              },
            },
            {
              key: 'receipt',
              label: 'Receipt',
              // TODO(M1-44): offer the receipt file when task 31 lands; until then it is locked.
              render: () => (
                <span className="locked" title="Receipts to download are coming">
                  Download (coming soon)
                </span>
              ),
            },
          ]}
        />
      )}
    </section>
  );
}

/** A fees hold, said where the fees are. Records stay open whatever it says (FINF-07). */
function FeesHold({ holds }: { holds: Hold[] }) {
  const hold = holds.find((h) => h.source === 'finance');
  if (!hold) return null;
  // What clears it is the server's word (`howToClear`), never decided here.
  return (
    <Banner tone="warning" title="A fees hold is on your account.">
      {hold.howToClear} <a href="/app/holds">See your holds</a>
    </Banner>
  );
}

/** Other open invoices, after the one due now. */
function AlsoOpen({ invoices, current }: { invoices: StudentInvoice[]; current: string }) {
  const rest = invoices.filter((i) => isOpenInvoice(i) && i.id !== current);
  if (rest.length === 0) return null;
  return (
    <section className="app-group" aria-labelledby="also-heading">
      <h2 id="also-heading">Also to pay</h2>
      <ul className="link-list">
        {rest.map((i) => (
          <li key={i.id}>
            <a href={`/app/fees/${encodeURIComponent(i.id)}`}>
              {i.invoiceNumber}, {i.description}
            </a>{' '}
            <span className="muted">
              {formatMinor(i.balanceMinor, i.currency)} left, due {formatDueOn(i.dueOn)}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Fees and payments (03-student-portal page 05; phone page 08-08): what is due now and how to pay
 * it, the payment plan, and the payment history (CMS-FIN-01, CMS-FIN-02). Every amount and state
 * comes from the server as minor units and words; the page adds nothing up (CMS-FIN-03).
 */
export function FeesPage() {
  const invoices = useInvoices();
  const plan = useMyPaymentPlan();
  const payments = useMyPayments();
  const holds = useMyHolds();
  const currency = invoices.data?.[0]?.currency ?? plan.data?.currency;
  return (
    <>
      <header className="page-head">
        <h1>Fees and payments</h1>
        {currency ? (
          <p className="page-sub">
            <span className="desk-only">
              What you owe, what you have paid, and your receipts. Amounts in{' '}
              {currencyName(currency)} ({currency}).
            </span>
            <span className="phone-only">Amounts in {currency}</span>
          </p>
        ) : null}
      </header>
      {holds.data ? <FeesHold holds={holds.data} /> : null}
      <QueryState q={invoices}>
        {(rows) => {
          const due = firstDue(rows);
          return (
            <div className="fees-grid">
              <div className="fees-main">
                {due ? (
                  <>
                    <PayPanel invoice={due} />
                    <AlsoOpen invoices={rows} current={due.id} />
                  </>
                ) : (
                  <EmptyState
                    icon="check"
                    title="Nothing to pay right now"
                    text="Your next instalment shows here when it is issued."
                  />
                )}
                {plan.data && plan.data.awards.length > 0 ? (
                  <p className="phone-only scholarship-note">
                    {plan.data.awards.map((a) => a.title).join('. ')}.
                  </p>
                ) : null}
                <p className="phone-only">
                  <a href="#payment-history">Payment history and receipts</a>
                </p>
              </div>
              <aside className="fees-side desk-only" aria-label="Payment plan">
                {plan.data ? <PlanBlock plan={plan.data} /> : null}
                <TroublePaying />
              </aside>
            </div>
          );
        }}
      </QueryState>
      <QueryState q={payments}>{(rows) => <PaymentHistory rows={rows} />}</QueryState>
    </>
  );
}
