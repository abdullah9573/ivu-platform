'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { Banner, Button } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { isCheckoutSessionId } from '@/lib/checkout';
import { formatDateTime, formatMinor } from '@/lib/format';
import { QueryState } from '@/lib/QueryState';
import { useQueryParams } from '@/lib/router';
import { checkoutPending, OWN_KEY, useCheckoutSession } from '@/lib/useApi';

/**
 * Where the hosted checkout sends the student back (CMS-FIN-02). Coming back proves nothing: the
 * page asks the API, and shows the payment as received only once the signed webhook has posted it
 * to the ledger. The session id in the address is only a reference; another person's answers 404.
 */
export function PaymentReturnPage({ everyMs = 1000 }: { everyMs?: number }) {
  const raw = useQueryParams().get('session') ?? '';
  const sessionId = isCheckoutSessionId(raw) ? raw : '';
  const q = useCheckoutSession(sessionId, everyMs);
  const client = useQueryClient();
  const { personId } = useViewer();
  const posted = q.data?.status === 'posted';
  // Once posted, every invoice, balance and hold the portal holds is read again, so no other
  // screen keeps showing the invoice as unpaid.
  useEffect(() => {
    if (posted)
      void client.invalidateQueries({
        queryKey: [OWN_KEY, personId],
        predicate: (query) => query.queryKey[2] !== 'checkout',
      });
  }, [posted, client, personId]);
  if (!sessionId)
    return (
      <>
        <h1>Payment</h1>
        <Banner tone="warning" title="We could not find this.">
          Check your invoices to see if your payment arrived.
        </Banner>
        <p>
          <a href="/app/fees">Go to fees and payments</a>
        </p>
      </>
    );
  return (
    <>
      <h1>Payment</h1>
      <QueryState q={q}>
        {(c) => {
          const amount = formatMinor(c.amountMinor, c.currency);
          const invoiceHref = `/app/fees/${encodeURIComponent(c.invoiceId)}`;
          if (checkoutPending(c.status))
            return (
              <section className="app-group" aria-live="polite">
                <h2>We are confirming your payment</h2>
                <p>
                  Payment of {amount} for invoice {c.invoiceNumber}. This usually takes a few
                  seconds. You do not need to pay again.
                </p>
                <p className="muted">
                  If it takes longer, you can leave this page. We email your receipt when the
                  payment is recorded, and your invoice shows it.
                </p>
              </section>
            );
          if (c.status === 'posted')
            return (
              <section className="app-group" aria-live="polite">
                <Banner tone="success" title="Payment received">
                  We recorded {amount} for invoice {c.invoiceNumber}. You will get an email receipt.
                </Banner>
                <dl className="facts" style={{ maxWidth: '40rem' }}>
                  <div>
                    <dt>Receipt</dt>
                    <dd>{c.receiptNumber}</dd>
                  </div>
                  {c.postedAt ? (
                    <div>
                      <dt>Recorded</dt>
                      <dd>{formatDateTime(c.postedAt)}</dd>
                    </div>
                  ) : null}
                  {c.balanceMinor !== null ? (
                    <div>
                      <dt>Left to pay on this invoice</dt>
                      <dd>{formatMinor(c.balanceMinor, c.currency)}</dd>
                    </div>
                  ) : null}
                </dl>
                <div>
                  <Button variant="primary" href="/app/fees">
                    Back to fees and payments
                  </Button>
                </div>
              </section>
            );
          return (
            <section className="app-group">
              <Banner tone="warning" title="The payment did not go through">
                Nothing was taken for invoice {c.invoiceNumber}. You can try again, or contact
                support if it keeps happening.
              </Banner>
              <div>
                <Button variant="primary" href={invoiceHref}>
                  Try again
                </Button>
              </div>
            </section>
          );
        }}
      </QueryState>
    </>
  );
}
