'use client';

import { useState } from 'react';
import { Banner, Button, Checkbox, Dialog, Skeleton, StatusChip } from '@/design-system';
import { useViewer } from '@/features/auth/useViewer';
import { api, ApiError } from '@/lib/api';
import { checkoutTarget } from '@/lib/checkout';
import type { StudentInvoice } from '@/lib/contracts/student';
import { formatDate, formatDayMonth, formatMinor } from '@/lib/format';
import { useNavigate } from '@/lib/router';
import { useCheckoutDisclosure } from '@/lib/useApi';
import { storedIdempotencyKey } from '@/lib/useIdempotencyKey';
import { AwardFacts } from './ProgramPage';

/** Sends the browser to the hosted checkout page, or back into the portal for the mock provider. */
function useGoToCheckout() {
  const navigate = useNavigate();
  return (url: string): boolean => {
    const target = checkoutTarget(url);
    if (!target) return false;
    if (target.startsWith('/')) navigate(target);
    else window.location.assign(target);
    return true;
  };
}

/**
 * The step before payment, in a dialog: the amount and the award disclosure recorded on the
 * invoice when it was issued, word for word (HEF-03 "publish awarding body and recognition
 * limitations before payment"; Milestone 1 Decisions 16). The student confirms reading it, then
 * goes to the hosted checkout.
 */
function BeforeYouPay({ invoice }: { invoice: StudentInvoice }) {
  const viewer = useViewer();
  const disclosure = useCheckoutDisclosure(invoice.id, true);
  const goTo = useGoToCheckout();
  const [read, setRead] = useState(false);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  if (disclosure.isLoading) return <Skeleton />;
  if (disclosure.error instanceof ApiError && disclosure.error.status === 409)
    return (
      <Banner tone="warning" title="You cannot pay this invoice online right now.">
        {disclosure.error.message}
      </Banner>
    );
  if (!disclosure.data)
    return (
      <Banner tone="danger" title="We could not load the payment details.">
        Refresh the page. If it keeps happening, contact support.
      </Banner>
    );
  const d = disclosure.data;
  const award = d.award;
  // Paying needs a confirmed award text version (HEF-03). With neither text recorded on the invoice
  // nor a current authorization of the programme there is nothing to confirm, so the student is
  // sent to support instead of to the checkout.
  if (!award)
    return (
      <Banner tone="warning" title="You cannot pay this invoice online right now.">
        Contact support to pay this invoice.
      </Banner>
    );

  const pay = async () => {
    if (!read) {
      setMissing(true);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const start = await api.startCheckout(
        d.invoiceId,
        // The amount shown and the award text version confirmed; the server refuses a mismatch and
        // keeps the text version as evidence (HEF-03, owner decision 2026-12-21).
        { amountMinor: d.amountMinor, disclosureId: award.disclosureId },
        viewer,
        // Kept in this tab, so a reload or Back after leaving for the provider reuses the key and
        // never opens a second checkout for the same amount (CMS-FIN-02, FINF-04). A new balance
        // after a part payment is new content and gets a new key.
        storedIdempotencyKey(`ivu-checkout-${d.invoiceId}`, {
          pay: d.invoiceId,
          amountMinor: d.amountMinor,
        }),
      );
      if (!goTo(start.checkoutUrl)) {
        setError('We could not open the payment page. Try again later or contact support.');
        setBusy(false);
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'We could not start the payment. Try again.');
      setBusy(false);
    }
  };

  return (
    <div className="app-group">
      <p>
        You are paying <strong>{formatMinor(d.amountMinor, d.currency)}</strong>
        {d.programName ? ` for ${d.programName}` : ''}. Read who awards your qualification and how
        it is recognised.
      </p>
      {/* Recorded text is the version of the issue day, never read as today's position; without
          it, the API gives the current authorization of the programme and says so (source). */}
      {award.source === 'enrollment' ? (
        <p className="muted">
          No text was recorded on this invoice: this is the current approval of your programme.
        </p>
      ) : (
        <p className="muted">
          As recorded when this invoice was issued on{' '}
          {formatDate(`${invoice.issuedOn}T00:00:00Z`, 'UTC')}.
        </p>
      )}
      <AwardFacts award={award} />
      <Checkbox
        label="I have read who awards my qualification and how it is recognised"
        checked={read}
        onChange={(v) => {
          setRead(v);
          if (v) setMissing(false);
        }}
        error={missing ? 'Confirm that you have read this before you pay.' : undefined}
      />
      {error ? (
        <Banner tone="danger" title="The payment did not start.">
          {error}
        </Banner>
      ) : null}
      <div>
        <Button variant="primary" size="lg" onClick={() => void pay()} disabled={busy}>
          Continue to secure payment
        </Button>
      </div>
    </div>
  );
}

/**
 * The ways to pay in the design (03-student-portal page 05). The payment provider is not chosen
 * yet (Q-7), so only the card is offered and the others are shown locked.
 * TODO(M1-44): offer the provider's methods when task 31 lands.
 */
const METHODS = [
  { value: 'card', desk: 'Debit or credit card', phone: 'Card', speed: 'Instant', open: true },
  { value: 'wallet', desk: 'Mobile wallet', phone: 'Mobile wallet', speed: 'Instant', open: false },
  {
    value: 'bank',
    desk: 'Bank transfer or voucher',
    phone: 'Bank transfer',
    speed: '1 to 2 days',
    open: false,
  },
] as const;

/**
 * Amount due now and how to pay it (03-student-portal page 05, phone page 08-08). Whether a
 * checkout may open is the server's `payable` answer; the amount is its `balanceMinor`.
 */
export function PayPanel({ invoice }: { invoice: StudentInvoice }) {
  const [paying, setPaying] = useState(false);
  const amount = formatMinor(invoice.balanceMinor, invoice.currency);
  const overdue = invoice.state === 'overdue';
  return (
    <section className="app-group pay-panel" aria-labelledby={`due-${invoice.id}`}>
      <p className="muted" id={`due-${invoice.id}`}>
        Amount due now
      </p>
      <p className="amount-xl">{amount}</p>
      <p className="due-line">
        <StatusChip tone={overdue ? 'danger' : 'warning'}>
          {overdue ? 'Overdue since' : 'Due'} {formatDayMonth(invoice.dueOn)}
        </StatusChip>
        <span className="muted desk-only" title={invoice.invoiceNumber}>
          {invoice.description}
        </span>
      </p>
      {invoice.payable ? (
        <>
          <fieldset className="ivu-radio">
            <legend>
              <span className="desk-only">How would you like to pay?</span>
              <span className="phone-only">Pay with</span>
            </legend>
            {METHODS.map((m) => (
              <label
                key={m.value}
                className="ivu-check ivu-radio-row pay-method"
                data-checked={m.value === 'card'}
                data-locked={!m.open || undefined}
              >
                <input
                  type="radio"
                  name={`method-${invoice.id}`}
                  value={m.value}
                  defaultChecked={m.value === 'card'}
                  disabled={!m.open}
                />
                <span className="pay-method-name">
                  <span className="desk-only">{m.desk}</span>
                  <span className="phone-only">{m.phone}</span>
                </span>
                <span className="muted desk-only">{m.open ? m.speed : 'Coming soon'}</span>
              </label>
            ))}
          </fieldset>
          <div className="pay-sticky">
            <Button
              variant="primary"
              size="lg"
              className="pay-button"
              onClick={() => setPaying(true)}
            >
              <span className="desk-only">Pay {amount} securely</span>
              <span className="phone-only">Pay {amount}</span>
            </Button>
          </div>
          <p className="muted desk-only">
            You will finish payment on our payment partner&apos;s secure page. IVU never stores your
            card details.
          </p>
          <Dialog open={paying} title="Before you pay" onClose={() => setPaying(false)}>
            <BeforeYouPay invoice={invoice} />
          </Dialog>
        </>
      ) : invoice.notPayableReason ? (
        <Banner tone="warning" title="You cannot pay this invoice online right now.">
          {invoice.notPayableReason} <a href="/app/help">Get help</a>
        </Banner>
      ) : null}
    </section>
  );
}
