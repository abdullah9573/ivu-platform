import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CheckoutDisclosure, StudentInvoice } from '@/lib/contracts/student';
import { NO_NAME } from '@/features/auth/identity';
import { firstDue, isOpenInvoice } from './FeesPage';
import { PayPanel } from './PayPanel';
import { greetingName } from './StudentPages';

// The fee rules of the student screens on the real fee reads (CMS-FIN-01, HEF-03): which invoice
// is offered for payment, and what the pay step says about the award text it shows.

const disclosure = vi.hoisted(() => ({ current: null as CheckoutDisclosure | null }));
vi.mock('@/lib/useApi', () => ({
  useCheckoutDisclosure: () => ({ isLoading: false, error: null, data: disclosure.current }),
}));
vi.mock('@/features/auth/useViewer', () => ({
  useViewer: () => ({ personId: 'p-1', displayName: '', tenantId: '', permissions: [] }),
}));
vi.mock('@/lib/router', () => ({ useNavigate: () => () => undefined }));

const invoice = (over: Partial<StudentInvoice>): StudentInvoice => ({
  id: 'inv-1',
  invoiceNumber: 'INV-2026-000001',
  description: 'Example tuition',
  currency: 'XTS',
  issuedOn: '2026-12-01',
  dueOn: '2027-01-24',
  lines: [],
  totalMinor: '90000',
  paidMinor: '0',
  balanceMinor: '90000',
  state: 'unpaid',
  payable: true,
  notPayableReason: null,
  ...over,
});

describe('which invoice the student pays first', () => {
  it('takes an overdue invoice before a newer open one, whatever the list order', () => {
    const newer = invoice({ id: 'new', dueOn: '2027-02-01' });
    const overdue = invoice({ id: 'old', dueOn: '2027-03-01', state: 'overdue' });
    expect(firstDue([newer, overdue])?.id).toBe('old');
    expect(firstDue([invoice({ id: 'b', dueOn: '2027-02-01' }), invoice({ id: 'a' })])?.id).toBe(
      'a',
    );
  });

  it('never offers a credited, paid or settled invoice', () => {
    expect(isOpenInvoice(invoice({ state: 'credited', balanceMinor: '0' }))).toBe(false);
    expect(isOpenInvoice(invoice({ state: 'paid', balanceMinor: '0' }))).toBe(false);
    expect(isOpenInvoice(invoice({ state: 'part-paid', balanceMinor: '0' }))).toBe(false);
    expect(firstDue([invoice({ state: 'credited', balanceMinor: '0' })])).toBeUndefined();
  });
});

describe('the pay step (HEF-03)', () => {
  const openPay = async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <PayPanel invoice={invoice({})} />
      </QueryClientProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: /Pay XTS/ }));
  };

  it('sends the student to support when there is no award text to confirm', async () => {
    disclosure.current = { invoiceId: 'inv-1', amountMinor: '90000', currency: 'XTS', award: null };
    await openPay();
    expect(screen.getByText('You cannot pay this invoice online right now.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Continue to secure payment' })).toBeNull();
  });

  it('says when the text is the programme’s current approval, not the invoice’s record', async () => {
    disclosure.current = {
      invoiceId: 'inv-1',
      amountMinor: '90000',
      currency: 'XTS',
      award: {
        disclosureId: 'd-1',
        awardingBody: 'Example University',
        recognitionNotes: 'Example note',
        source: 'enrollment',
      },
    };
    await openPay();
    expect(screen.getByText(/current approval of your programme/)).toBeInTheDocument();
    expect(screen.queryByText(/As recorded when this invoice was issued/)).toBeNull();
  });
});

describe('the home greeting', () => {
  it('greets by first name, and with no name when GET /v1/me gave none', () => {
    expect(greetingName('Example Student')).toBe('Example');
    expect(greetingName(NO_NAME)).toBe('');
    expect(greetingName(undefined)).toBe('');
  });
});
