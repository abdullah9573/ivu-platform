'use client';

import { DataTable, StatusChip } from '@/design-system';
import { formatMinor } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useParams } from '@/lib/router';
import { useInvoice } from '@/lib/useApi';
import { formatDueOn, isOpenInvoice } from './FeesPage';
import { INVOICE_STATE } from './labels';
import { PayPanel } from './PayPanel';

/** One of the student's invoices, and payment when something is left to pay (CMS-FIN-01, -02). */
export function InvoicePage() {
  const { id = '' } = useParams();
  const q = useInvoice(id);
  return (
    <QueryState q={q}>
      {(inv) => {
        const s = INVOICE_STATE[inv.state];
        return (
          <>
            <header className="page-head">
              <h1>Invoice {inv.invoiceNumber}</h1>
              <p className="page-sub">
                <a href="/app/fees">Back to fees and payments</a>
              </p>
            </header>
            {/* The same pay block as Fees and payments; the server decides if it may open. */}
            {isOpenInvoice(inv) ? <PayPanel invoice={inv} /> : null}
            <section className="app-group" aria-labelledby="inv-details">
              <h2 id="inv-details">{inv.description}</h2>
              <dl className="facts" style={{ maxWidth: '40rem' }}>
                <div>
                  <dt>Status</dt>
                  <dd>
                    <StatusChip tone={s.tone}>{s.label}</StatusChip>
                  </dd>
                </div>
                <div>
                  <dt>Issued</dt>
                  <dd>{formatDueOn(inv.issuedOn)}</dd>
                </div>
                <div>
                  <dt>Due</dt>
                  <dd>{formatDueOn(inv.dueOn)}</dd>
                </div>
              </dl>
              <DataTable
                caption="Invoice lines"
                rows={inv.lines as unknown as Record<string, unknown>[]}
                columns={[
                  { key: 'description', label: 'Item' },
                  {
                    key: 'amountMinor',
                    label: 'Amount',
                    align: 'right',
                    render: (r) => formatMinor(String(r.amountMinor), inv.currency),
                  },
                  // The tax column only where the answer carries a tax per line.
                  ...(inv.lines.some((l) => l.taxMinor !== undefined)
                    ? [
                        {
                          key: 'taxMinor',
                          label: 'Tax',
                          align: 'right' as const,
                          render: (r: Record<string, unknown>) =>
                            formatMinor(String(r.taxMinor ?? '0'), inv.currency),
                        },
                      ]
                    : []),
                ]}
              />
              <dl className="facts" style={{ maxWidth: '40rem' }}>
                <div>
                  <dt>Total</dt>
                  <dd>{formatMinor(inv.totalMinor, inv.currency)}</dd>
                </div>
                {inv.creditedMinor && BigInt(inv.creditedMinor) > 0n ? (
                  <div>
                    <dt>Credited</dt>
                    <dd>{formatMinor(inv.creditedMinor, inv.currency)}</dd>
                  </div>
                ) : null}
                <div>
                  <dt>Paid so far</dt>
                  <dd>{formatMinor(inv.paidMinor, inv.currency)}</dd>
                </div>
                <div>
                  <dt>Left to pay</dt>
                  <dd>{formatMinor(inv.balanceMinor, inv.currency)}</dd>
                </div>
              </dl>
            </section>
          </>
        );
      }}
    </QueryState>
  );
}
