import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ToastProvider } from '@/design-system';
import { AuthProvider } from '@/features/auth/AuthContext';
import { ApiError } from '@/lib/errors';
import { mockApi, resetMockStore } from '@/mocks/server';
import { setStudentClock } from '@/mocks/student-server';
import { violations } from '@/test-utils/axe';
import { signInAs } from '@/test-utils/session';
import { TestRouter } from '@/test-utils/test-router';
import { EnrolmentPage } from './EnrolmentPage';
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
  { pattern: '/app/enrolment', element: <EnrolmentPage /> },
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
    for (const box of screen.getAllByRole('checkbox')) expect(box).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Clear all tutor memory' })).toBeDisabled();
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

/** Moves through the fees step to the confirm step of the enrolment flow. */
async function toConfirm() {
  await userEvent.click(screen.getByRole('button', { name: 'Continue to fees' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Continue to confirm' }));
}

describe('course enrolment (CMS-SIS-03)', () => {
  it('heads the flow with the open session and its closing day, on the choose-courses step', async () => {
    open('/app/enrolment');
    expect(
      await screen.findByRole('heading', { name: 'Enrol for Spring term 2027' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/enrolment closes 15 January/)).toBeInTheDocument();
    expect(screen.getByText('Choose courses')).toHaveAttribute('aria-current', 'step');
  });

  it('adds a chosen course only after the student confirms', async () => {
    open('/app/enrolment');
    await userEvent.click(await screen.findByRole('checkbox', { name: /^Data Structures/ }));
    await toConfirm();
    expect(screen.getByText('Add CS201 Data Structures, 3 credits')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Confirm my courses' }));
    expect(await screen.findByText('Your courses are saved.')).toBeInTheDocument();
    await vi.waitFor(async () =>
      expect(await screen.findByRole('checkbox', { name: /^Data Structures/ })).toBeChecked(),
    );
  });

  it('shows why a course with an unmet prerequisite cannot be chosen, and locks it', async () => {
    open('/app/enrolment');
    const radio = await screen.findByRole('radio', { name: /^Algorithms/ });
    expect(radio).toBeDisabled();
    expect(screen.getByText(/Not available: You need to pass CS201 first/)).toBeInTheDocument();
  });

  it('marks the AI adviser suggestion with the AI label (Design principle 7)', async () => {
    open('/app/enrolment');
    const label = (await screen.findByText(/Good fit: it builds on/)).closest(
      'span',
    ) as HTMLElement;
    expect(within(label).getByText('AI')).toBeInTheDocument();
  });

  it('sends no drop when an add fails, and retries each change with the same key', async () => {
    const add = vi
      .spyOn(mockApi, 'addCourse')
      .mockRejectedValueOnce(new ApiError(422, 'This course is full.'));
    const change = vi.spyOn(mockApi, 'changeCourse');
    open('/app/enrolment');
    await userEvent.click(await screen.findByRole('checkbox', { name: /^Data Structures/ }));
    await userEvent.click(screen.getByRole('checkbox', { name: /^Databases/ }));
    await toConfirm();
    await userEvent.click(screen.getByRole('button', { name: 'Confirm my courses' }));
    expect(await screen.findByText(/Your drops were not sent/)).toBeInTheDocument();
    expect(change).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Confirm my courses' }));
    expect(await screen.findByText('Your courses are saved.')).toBeInTheDocument();
    expect(add.mock.calls[1]?.[2]).toBe(add.mock.calls[0]?.[2]);
    add.mockRestore();
    change.mockRestore();
  });

  it('drops a course before the drop deadline after the student confirms', async () => {
    open('/app/enrolment');
    await userEvent.click(await screen.findByRole('checkbox', { name: /^Databases/ }));
    await toConfirm();
    expect(screen.getByText(/Drop CS210 Databases/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Confirm my courses' }));
    expect(await screen.findByText('Your courses are saved.')).toBeInTheDocument();
  });

  it('offers withdrawal, not drop, after the drop deadline, and keeps the course as W', async () => {
    open('/app/enrolment');
    await userEvent.click(await screen.findByRole('button', { name: 'Withdraw from MA110' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Your record shows W/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Withdraw from course' }));
    expect(await screen.findByText('You withdrew from MA110.')).toBeInTheDocument();
    expect(await screen.findByText('Withdrawn (W)')).toBeInTheDocument();
  });

  it('a retried drop with the same key returns the first answer, not a deadline error', async () => {
    const viewer = {
      personId: STUDENT,
      displayName: '',
      permissions: ['sis.enrolment.change_own'],
    };
    const first = await mockApi.changeCourse('ce-cs210', 'drop', viewer, 'key-drop');
    const again = await mockApi.changeCourse('ce-cs210', 'drop', viewer, 'key-drop');
    expect(again).toEqual(first);
  });

  it('offers no changes to a student who may only read their record', async () => {
    open('/app/enrolment', STUDENT, ['sis.record.read_own']);
    await screen.findByRole('checkbox', { name: /^Data Structures/ });
    for (const c of [...screen.getAllByRole('checkbox'), ...screen.getAllByRole('radio')])
      expect(c).toBeDisabled();
    expect(screen.queryByRole('button', { name: /^Withdraw/ })).not.toBeInTheDocument();
  });
});

describe('holds never remove access to earned records (FINF-07, FMS-08, REG-06)', () => {
  it('a registration hold locks adding courses but the courses taken stay visible', async () => {
    open('/app/enrolment', OTHER);
    expect(await screen.findByText(/A hold stops new course choices/)).toBeInTheDocument();
    expect(await screen.findByText('Web Development')).toBeInTheDocument();
    for (const c of [...screen.getAllByRole('checkbox'), ...screen.getAllByRole('radio')])
      expect(c).toBeDisabled();
  });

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
    ['enrolment', '/app/enrolment', 'Enrol for Spring term 2027'],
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
