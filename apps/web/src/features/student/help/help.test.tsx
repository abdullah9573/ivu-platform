import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ToastProvider } from '@/design-system';
import { AuthProvider } from '@/features/auth/AuthContext';
import { mockApi, resetMockStore } from '@/mocks/server';
import { setSelfServicesClock } from '@/mocks/self-services-server';
import { NotificationsPage } from '../NotificationsPage';
import { violations } from '@/test-utils/axe';
import { signInAs } from '@/test-utils/session';
import { TestRouter } from '@/test-utils/test-router';
import { MyCoursesPage } from '../MyCoursesPage';
import { ConcernPage } from './ConcernPage';
import { HelpPage } from './HelpPage';
import { TicketPage } from './TicketPage';

const ROUTES = [
  { pattern: '/app/help', element: <HelpPage /> },
  { pattern: '/app/help/concern', element: <ConcernPage /> },
  { pattern: '/app/help/tickets/:id', element: <TicketPage /> },
  { pattern: '/app/enrolment', element: <MyCoursesPage /> },
  { pattern: '/app/notifications', element: <NotificationsPage /> },
];

function open(path: string, personId = 'p-student', permissions?: string[]) {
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

beforeEach(() => resetMockStore());

describe('help: the person’s own requests (CMS-SVC-02)', () => {
  it('opens a request and shows it with its first message, then takes a reply', async () => {
    open('/app/help');
    expect(await screen.findByText('No requests yet.')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Topic'), 'fees_and_payments');
    await userEvent.type(screen.getByLabelText('What do you need?'), 'Example question, fake.');
    await userEvent.click(screen.getByRole('button', { name: 'Send my request' }));
    expect(await screen.findByRole('heading', { name: 'Fees and payments' })).toBeInTheDocument();
    expect(screen.getByText('Example question, fake.')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Your reply'), 'Example reply, fake.');
    await userEvent.click(screen.getByRole('button', { name: 'Send reply' }));
    expect(await screen.findByText('Example reply, fake.')).toBeInTheDocument();
  });

  it('withdraws an open request, and offers no reply once it is closed', async () => {
    open('/app/help');
    await userEvent.selectOptions(await screen.findByLabelText('Topic'), 'technical');
    await userEvent.type(screen.getByLabelText('What do you need?'), 'Example problem.');
    await userEvent.click(screen.getByRole('button', { name: 'Send my request' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Withdraw my request' }));
    expect(await screen.findByText('Closed')).toBeInTheDocument();
    expect(screen.queryByLabelText('Your reply')).not.toBeInTheDocument();
  });

  it('asks for an enrolment letter about an active programme', async () => {
    open('/app/help');
    await userEvent.selectOptions(await screen.findByLabelText('What is the letter for?'), 'visa');
    await userEvent.click(screen.getByRole('button', { name: 'Ask for a letter' }));
    const table = await screen.findByRole('table', { name: 'Enrolment letters' });
    expect(within(table).getByText('Asked for')).toBeInTheDocument();
  });
});

describe('letter download (ASVS V5.1.5)', () => {
  it('never follows a letter link that is not a safe address', async () => {
    const letters = mockApi.ownEnrolmentLetters;
    const link = mockApi.letterLink;
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    mockApi.ownEnrolmentLetters = async () => ({
      items: [
        {
          id: '00000000-0000-4000-8000-000000000899',
          programEnrollmentId: '00000000-0000-4000-8000-000000000880',
          purpose: 'visa',
          status: 'issued',
          requestedAt: '2026-12-01T09:00:00.000Z',
          decidedAt: '2026-12-02T09:00:00.000Z',
          issuedOn: '2026-12-02',
          rejectReason: null,
          revokedAt: null,
          downloadable: true,
          fileState: 'available',
        },
      ],
    });
    mockApi.letterLink = async () => ({
      url: 'javascript:alert(1)',
      expiresAt: '2026-12-02T10:00:00.000Z',
    });
    try {
      open('/app/help');
      await userEvent.click(await screen.findByRole('button', { name: 'Download' }));
      expect(await screen.findByText('The letter did not open.')).toBeInTheDocument();
      expect(assign).not.toHaveBeenCalled();
    } finally {
      mockApi.ownEnrolmentLetters = letters;
      mockApi.letterLink = link;
      vi.unstubAllGlobals();
    }
  });
});

describe('safeguarding concern (OPS-09)', () => {
  it('sends a report and shows only that an officer has it', async () => {
    open('/app/help/concern');
    await userEvent.type(await screen.findByLabelText('What happened?'), 'Example concern.');
    await userEvent.click(screen.getByRole('button', { name: 'Send the report' }));
    expect(
      await screen.findByRole('heading', { name: 'Your report is with a safeguarding officer' }),
    ).toBeInTheDocument();
  });
});

describe('enrolment: the student’s own courses (CMS-SIS-03)', () => {
  it('drops a course before the drop deadline; the course then shows as dropped', async () => {
    open('/app/enrolment');
    await userEvent.click(await screen.findByRole('button', { name: /Leave Example Course One/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Drop the course' }));
    expect(await screen.findByText('Dropped')).toBeInTheDocument();
  });

  it('after the drop deadline refuses a drop with the reason, and accepts a withdrawal', async () => {
    setSelfServicesClock(() => Date.parse('2027-03-01T09:00:00Z'));
    open('/app/enrolment');
    await userEvent.click(await screen.findByRole('button', { name: /Leave Example Course One/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Drop the course' }));
    expect(await screen.findByText(/The drop deadline has passed/)).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('How do you leave it?'), 'withdrawal');
    await userEvent.click(screen.getByRole('button', { name: 'Withdraw from the course' }));
    expect(await screen.findByText('Withdrawn')).toBeInTheDocument();
  });

  it('offers no change to a student who may only read their record', async () => {
    open('/app/enrolment', 'p-student', ['sis.record.read_own']);
    expect(await screen.findByText('Example Course One')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Leave/ })).not.toBeInTheDocument();
  });
});

describe('own records stay own (Decisions 17)', () => {
  it("shows another person's request as not found", async () => {
    const [opened] = [
      await mockApi.openTicket(
        { personId: 'p-other', displayName: '', tenantId: '', permissions: [] },
        { kind: 'support', topic: 'other', priority: 'standard', description: 'Example.' },
        'k-other',
      ),
    ];
    open(`/app/help/tickets/${opened!.id}`);
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });

  it('sends a complaint about the student’s own centre to HQ (REG-06)', async () => {
    const spy = vi.spyOn(mockApi, 'openTicket');
    open('/app/help');
    await userEvent.selectOptions(await screen.findByLabelText('What is it?'), 'complaint');
    await userEvent.selectOptions(screen.getByLabelText('Topic'), 'staff_conduct');
    await userEvent.click(screen.getByLabelText(/It is about my centre/));
    await userEvent.type(screen.getByLabelText('What do you need?'), 'Example complaint.');
    await userEvent.click(screen.getByRole('button', { name: 'Send my request' }));
    await screen.findByRole('heading', { name: 'How a member of staff behaved' });
    expect(spy.mock.calls[0]?.[1]).toMatchObject({ kind: 'complaint', aboutMyFranchise: true });
    spy.mockRestore();
  });
});

describe('notification preferences (task 59)', () => {
  it('marks a mandatory topic as required and saves a change to an optional one', async () => {
    const spy = vi.spyOn(mockApi, 'updateNotificationPreferences');
    open('/app/notifications');
    expect(await screen.findByText(/Your academic record \(required\)/)).toBeInTheDocument();
    const admissions = screen.getByRole('group', { name: 'Admissions' });
    await userEvent.click(within(admissions).getByLabelText('Email'));
    expect(spy).toHaveBeenCalledWith(
      { changes: [{ topic: 'admissions', channel: 'email', enabled: false }] },
      expect.any(String),
    );
    spy.mockRestore();
  });
});

describe('accessibility of the help pages', () => {
  it.each([
    ['/app/help', 'Help'],
    ['/app/help/concern', 'Report a safeguarding concern'],
    ['/app/enrolment', 'Enrolment'],
  ])('%s has no automated violations', async (path, heading) => {
    const { container } = open(path);
    await screen.findByRole('heading', { name: heading, level: 1 });
    expect(await violations(container)).toEqual([]);
  });
});
