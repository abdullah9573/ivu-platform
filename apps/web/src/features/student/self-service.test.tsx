import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ToastProvider } from '@/design-system';
import { AuthProvider } from '@/features/auth/AuthContext';
import { mockApi, resetMockStore } from '@/mocks/server';
import { setStudentClock } from '@/mocks/student-server';
import { violations } from '@/test-utils/axe';
import { signInAs } from '@/test-utils/session';
import { TestRouter } from '@/test-utils/test-router';
import { FeesPage } from './FeesPage';
import { HoldsPage } from './HoldsPage';
import { InvoicePage } from './InvoicePage';
import { PaymentReturnPage } from './PaymentReturnPage';
import { ProfilePage } from './ProfilePage';
import { ProgramPage } from './ProgramPage';

const STUDENT = 'p-student';
const OTHER = 'p-student-b';
const ROUTES = [
  { pattern: '/app/profile', element: <ProfilePage /> },
  { pattern: '/app/programme', element: <ProgramPage /> },
  { pattern: '/app/holds', element: <HoldsPage /> },
  { pattern: '/app/fees', element: <FeesPage /> },
  { pattern: '/app/fees/return', element: <PaymentReturnPage /> },
  { pattern: '/app/fees/:id', element: <InvoicePage /> },
];

function open(path: string, personId = STUDENT, permissions?: string[]) {
  signInAs('student', { personId, permissions });
  return render(
    <AuthProvider>
      <ToastProvider>
        <QueryClientProvider client={new QueryClient()}>
          <TestRouter initial={path} routes={ROUTES} />
        </QueryClientProvider>
      </ToastProvider>
    </AuthProvider>,
  );
}

/** What the student confirms before paying invoice inv-102: its balance and award text version. */
const PAY_102 = { amountMinor: '8500000', disclosureId: 'disc-ex-0001-v1' };

beforeEach(() => {
  resetMockStore();
  // Deadlines are compared with an injected clock, never the real date.
  setStudentClock(() => Date.parse('2026-12-21T09:00:00Z'));
});

describe('profile (CMS-SIS-01, IDN-12)', () => {
  it('heads the page with the name and student number; the email shows only to read', async () => {
    open('/app/profile');
    expect(await screen.findByRole('heading', { name: 'Example Student' })).toBeInTheDocument();
    expect(screen.getByText(/Student number IVU-26-000123/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Edit personal details' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('student@example.com')).toBeInTheDocument();
    expect(within(dialog).queryByRole('textbox', { name: /email/i })).not.toBeInTheDocument();
  });

  it('saves the emergency contact after the server accepts it, and says why it refused', async () => {
    open('/app/profile');
    await userEvent.click(await screen.findByRole('button', { name: 'Edit personal details' }));
    const dialog = await screen.findByRole('dialog');
    const phone = within(dialog).getByRole('textbox', { name: /Phone number/ });
    await userEvent.clear(phone);
    await userEvent.type(phone, '12345');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save emergency contact' }));
    expect(await within(dialog).findByText(/with its country code/)).toBeInTheDocument();
    await userEvent.clear(phone);
    await userEvent.type(phone, '+10000000001');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save emergency contact' }));
    expect(await screen.findByText('Emergency contact saved.')).toBeInTheDocument();
  });

  it('shows the settings the pilot does not build as locked, never as working controls', async () => {
    open('/app/profile');
    await screen.findByRole('heading', { name: 'Accessibility' });
    // The privacy section works on the real routes; every other setting is locked.
    const privacy = screen.getByRole('region', { name: 'Privacy and my data' });
    for (const box of screen.getAllByRole('checkbox'))
      if (!privacy.contains(box)) expect(box).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Clear all tutor memory' })).toBeDisabled();
  });

  it('SEC-08: asks for an erasure only after a second step, and Cancel sends nothing', async () => {
    const spy = vi.spyOn(mockApi, 'askPrivacy');
    open('/app/profile');
    const privacy = await screen.findByRole('region', { name: 'Privacy and my data' });
    await userEvent.click(within(privacy).getByRole('button', { name: 'Ask to delete my data' }));
    expect(spy).not.toHaveBeenCalled();
    await userEvent.click(within(privacy).getByRole('button', { name: 'Cancel' }));
    expect(spy).not.toHaveBeenCalled();
    await userEvent.click(within(privacy).getByRole('button', { name: 'Ask to delete my data' }));
    await userEvent.click(
      within(privacy).getByRole('button', { name: 'Yes, ask to delete my data' }),
    );
    expect(await within(privacy).findByText(/Deleting my data/)).toBeInTheDocument();
    spy.mockRestore();
  });

  it('SEC-08: asks for a copy of the data and for a correction of the parts chosen', async () => {
    open('/app/profile');
    const privacy = await screen.findByRole('region', { name: 'Privacy and my data' });
    await userEvent.click(
      within(privacy).getByRole('button', { name: 'Ask for a copy of my data' }),
    );
    expect(await within(privacy).findByText(/A copy of my data/)).toBeInTheDocument();
    const correct = within(privacy).getByRole('button', { name: 'Ask for a correction' });
    expect(correct).toBeDisabled();
    await userEvent.click(within(privacy).getByLabelText('Phone'));
    await userEvent.click(correct);
    expect(await within(privacy).findByText(/A correction/)).toBeInTheDocument();
  });
});

describe('emergency contact retries', () => {
  it('a student without the own-record permission cannot save it; no extra permission is needed', async () => {
    const body = {
      name: 'Example Contact',
      relationship: 'Friend',
      phone: '+10000000002',
      rowVersion: 1,
    };
    const none = { personId: STUDENT, displayName: '', permissions: [] };
    await expect(mockApi.saveEmergencyContact(body, none, 'key-x')).rejects.toMatchObject({
      status: 403,
    });
    const own = { ...none, permissions: ['sis.record.read_own'] };
    await expect(mockApi.saveEmergencyContact(body, own, 'key-y')).resolves.toMatchObject({
      rowVersion: 2,
    });
  });

  it('a retried save with the same key returns the first answer, not a conflict', async () => {
    const viewer = { personId: STUDENT, displayName: '', permissions: ['sis.record.read_own'] };
    const body = {
      name: 'Example Contact',
      relationship: 'Friend',
      phone: '+10000000002',
      rowVersion: 1,
    };
    const first = await mockApi.saveEmergencyContact(body, viewer, 'key-ec');
    const again = await mockApi.saveEmergencyContact(body, viewer, 'key-ec');
    expect(again).toEqual(first);
  });
});

describe('programme (CMS-SIS-02, HEF-03)', () => {
  it('shows the curriculum version and the award text exactly as the API sends it', async () => {
    open('/app/programme');
    const [program] = await mockApi.myPrograms({
      personId: STUDENT,
      displayName: '',
      permissions: [],
    });
    expect(await screen.findByText('BSc Computer Science')).toBeInTheDocument();
    expect(screen.getByText('2026 version 1')).toBeInTheDocument();
    expect(screen.getByText(program?.award?.awardingBody ?? 'missing')).toBeInTheDocument();
    expect(screen.getByText(program?.award?.recognitionNotes ?? 'missing')).toBeInTheDocument();
  });

  it('says plainly when no current authorization covers the programme', async () => {
    open('/app/programme', OTHER);
    expect(await screen.findByText('BBA Business Administration')).toBeInTheDocument();
    expect(screen.getByText(/award details are being confirmed/)).toBeInTheDocument();
  });
});

describe('holds never remove access to earned records (FINF-07, FMS-08, REG-06)', () => {
  it('the holds page says what each hold stops and that records stay open', async () => {
    open('/app/holds', OTHER);
    expect(await screen.findByText('Overdue fees')).toBeInTheDocument();
    expect(screen.getByText('Choosing new courses')).toBeInTheDocument();
    expect(
      screen.getByText(/never stops you seeing the grades and records you have already earned/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /Only the registrar can withhold an official transcript or your award, by hand/,
      ),
    ).toBeInTheDocument();
  });

  it('with an overdue invoice and a hold, the fees still show', async () => {
    open('/app/fees', OTHER);
    const due = await screen.findByRole('region', { name: 'Amount due now' });
    expect(within(due).getByText('Tuition, fall term')).toBeInTheDocument();
    expect(within(due).getByText('Overdue since 1 October')).toBeInTheDocument();
  });
});

describe('fees and payment (CMS-FIN-01, CMS-FIN-02, HEF-03)', () => {
  it('shows the amount due now, the plan and the history the server computed', async () => {
    open('/app/fees');
    const due = await screen.findByRole('region', { name: 'Amount due now' });
    expect(within(due).getByText('PKR 85,000')).toBeInTheDocument();
    expect(within(due).getByText('Due 28 December')).toBeInTheDocument();
    expect(await screen.findByText('PKR 6,500 left, due Sun, 10 Jan 2027')).toBeInTheDocument();
    expect(await screen.findByText('Spring term 2027 payment plan')).toBeInTheDocument();
    expect(screen.getByText('PKR 340,000')).toBeInTheDocument();
    const history = await screen.findByRole('table', { name: 'Payment history' });
    expect(within(history).getByText('PKR -5,000')).toBeInTheDocument();
    expect(within(history).getByText('Refunded')).toBeInTheDocument();
  });

  it('offers only the card while the payment provider is not chosen (Q-7)', async () => {
    open('/app/fees');
    await screen.findByRole('region', { name: 'Amount due now' });
    expect(screen.getByRole('radio', { name: /Debit or credit card/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /Mobile wallet/ })).toBeDisabled();
    expect(screen.getByRole('radio', { name: /Bank transfer or voucher/ })).toBeDisabled();
  });

  it('shows the awarding body and recognition notes before checkout, and needs a confirmation', async () => {
    open('/app/fees/inv-102');
    await userEvent.click(await screen.findByRole('button', { name: /^Pay PKR 85,000 securely/ }));
    const dialog = await screen.findByRole('dialog');
    expect(
      await within(dialog).findByText('Imperial Virtual University (example awarding body)'),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(/Example recognition note for the preview/),
    ).toBeInTheDocument();
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Continue to secure payment' }),
    );
    expect(
      await within(dialog).findByText('Confirm that you have read this before you pay.'),
    ).toBeInTheDocument();
  });

  it('returns to the portal after paying and shows the posted payment only once posted', async () => {
    open('/app/fees');
    await userEvent.click(await screen.findByRole('button', { name: /^Pay PKR 85,000 securely/ }));
    await userEvent.click(await screen.findByLabelText(/I have read who awards/));
    await userEvent.click(screen.getByRole('button', { name: 'Continue to secure payment' }));
    expect(await screen.findByText('We are confirming your payment')).toBeInTheDocument();
    expect(await screen.findByText('Payment received')).toBeInTheDocument();
    expect(screen.getByText(/RCPT-2026-00001/)).toBeInTheDocument();
    expect(screen.getByText('PKR 0')).toBeInTheDocument();
  });

  it('a second key for the same open balance gets the same checkout, never a second one (CMS-FIN-02)', async () => {
    const viewer = { personId: STUDENT, displayName: '', permissions: [] };
    const first = await mockApi.startCheckout('inv-102', PAY_102, viewer, 'key-a');
    const second = await mockApi.startCheckout('inv-102', PAY_102, viewer, 'key-b');
    expect(second.sessionId).toBe(first.sessionId);
  });

  it('refuses a checkout for an amount other than the one left to pay (CMS-FIN-01)', async () => {
    const viewer = { personId: STUDENT, displayName: '', permissions: [] };
    await expect(
      mockApi.startCheckout('inv-102', { ...PAY_102, amountMinor: '100' }, viewer, 'key-c'),
    ).rejects.toMatchObject({
      status: 409,
    });
  });

  it('after a posted payment, the invoices are read again, so no screen shows it unpaid', async () => {
    const viewer = { personId: STUDENT, displayName: '', permissions: [] };
    const { sessionId } = await mockApi.startCheckout('inv-102', PAY_102, viewer, 'key-d');
    signInAs('student', { personId: STUDENT });
    const client = new QueryClient();
    const key = ['own', STUDENT, 'invoices', 't-hq'];
    await client.prefetchQuery({ queryKey: key, queryFn: () => mockApi.invoices(viewer) });
    render(
      <AuthProvider>
        <ToastProvider>
          <QueryClientProvider client={client}>
            <TestRouter initial={`/app/fees/return?session=${sessionId}`} routes={ROUTES} />
          </QueryClientProvider>
        </ToastProvider>
      </AuthProvider>,
    );
    expect(await screen.findByText('Payment received')).toBeInTheDocument();
    // Marked out of date, so the next screen that shows invoices reads them again.
    await vi.waitFor(() => expect(client.getQueryState(key)?.isInvalidated).toBe(true));
    expect((await mockApi.invoices(viewer)).find((i) => i.id === 'inv-102')?.state).toBe('paid');
  });

  it('keeps the checkout key in this tab, so a reload reuses it', async () => {
    open('/app/fees');
    await userEvent.click(await screen.findByRole('button', { name: /^Pay PKR 85,000 securely/ }));
    await userEvent.click(await screen.findByLabelText(/I have read who awards/));
    await userEvent.click(screen.getByRole('button', { name: 'Continue to secure payment' }));
    await screen.findByText('We are confirming your payment');
    expect(sessionStorage.getItem('ivu-checkout-inv-102')).toContain('"key"');
  });

  it('a failed payment says nothing was taken and offers to try again', async () => {
    open('/app/fees/return?session=cs_failed1');
    expect(await screen.findByText('The payment did not go through')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Try again' })).toHaveAttribute(
      'href',
      '/app/fees/inv-102',
    );
  });

  it('an issued invoice can be paid with the award text recorded at issue, even without a current authorization', async () => {
    open('/app/fees/inv-200', OTHER);
    await userEvent.click(await screen.findByRole('button', { name: /^Pay PKR 60,000 securely/ }));
    const dialog = await screen.findByRole('dialog');
    expect(
      await within(dialog).findByText(/recorded at issue for the preview/),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText('As recorded when this invoice was issued on Tue, 1 Sept 2026.'),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: 'Continue to secure payment' }),
    ).toBeInTheDocument();
  });

  it('refuses a checkout for an award text version the student did not see (HEF-03)', async () => {
    const viewer = { personId: STUDENT, displayName: '', permissions: [] };
    await expect(
      mockApi.startCheckout('inv-102', { ...PAY_102, disclosureId: 'disc-other' }, viewer, 'key-e'),
    ).rejects.toMatchObject({ status: 409 });
  });
});

describe('a student sees only their own data (CMS-SIS-01)', () => {
  it("another student's invoice reads as not found", async () => {
    open('/app/fees/inv-102', OTHER);
    expect(await screen.findByText('We could not find this.')).toBeInTheDocument();
    expect(screen.queryByText('INV-2026-000102')).not.toBeInTheDocument();
  });

  it("another student's checkout reads as not found", async () => {
    open('/app/fees/return?session=cs_failed1', OTHER);
    expect(await screen.findByText('We could not find this.')).toBeInTheDocument();
  });

  it('the fees page holds only the signed-in student’s invoices', async () => {
    open('/app/fees', OTHER);
    await screen.findByText('Tuition, fall term');
    expect(screen.queryByText(/spring term, instalment 2 of 4/)).not.toBeInTheDocument();
  });

  it('a person who is not a student gets not found, never someone else’s record', async () => {
    await expect(
      mockApi.myRecord({ personId: 'p-staff', displayName: '', permissions: [] }),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe('accessibility of the student portal screens', () => {
  const pages: [string, string, string][] = [
    ['profile', '/app/profile', 'Example Student'],
    ['programme', '/app/programme', 'Your programme'],
    ['holds', '/app/holds', 'Holds on your account'],
    ['fees', '/app/fees', 'Fees and payments'],
    ['invoice', '/app/fees/inv-102', 'Invoice INV-2026-000102'],
  ];
  it.each(pages)('%s has no automated violations', async (_n, path, heading) => {
    const { container } = open(path);
    await screen.findByRole('heading', { name: heading });
    await screen.findByRole('table').catch(() => undefined);
    expect(await violations(container)).toEqual([]);
  });

  it('the payment return page has no automated violations', async () => {
    const { container } = open('/app/fees/return?session=cs_failed1');
    await screen.findByText('The payment did not go through');
    expect(await violations(container)).toEqual([]);
  });
});
