import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { AuthProvider } from '@/features/auth/AuthContext';
import { FranchiseDashboardPage } from '@/features/franchise/DashboardPage';
import { HqHome, SectionPage, StaffHome } from '@/features/portals/PortalPages';
import { SAMPLE_DATA_TITLE } from '@/features/later-phase/laterPhase';
import { LOCKED_NOTE } from '@/features/later-phase/LaterPhaseMode';
import { StudentHome } from '@/features/student/StudentPages';
import { AppShell } from '@/layouts/AppShell';
import { FocusLayout } from '@/layouts/FocusLayout';
import { PublicLayout } from '@/layouts/PublicLayout';
import { TestRouter } from '@/test-utils/test-router';

// A real deployment: no mock server, and every API call is recorded instead of sent.
vi.mock('@/lib/mode', () => ({ USE_MOCKS: false }));
const calls = vi.hoisted(() => [] as string[]);
vi.mock('@/lib/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/api')>();
  const answers: Record<string, unknown> = {
    studentProfile: { name: 'Sample Student', cgpaX100: 300, cgpaChangeX100: 0 },
    franchiseDashboard: {
      tenantId: '00000000-0000-4000-8000-0000000000b1',
      name: 'Example Centre',
      status: 'active',
      timezone: 'UTC',
      asOf: '2026-12-20T09:00:00Z',
      month: '2026-12',
      contract: {
        status: 'active',
        effectiveFrom: null,
        expiresOn: '2027-08-31',
        renewalNoticeOn: null,
      },
      territories: [],
      upNext: [],
      figures: {
        activeLearners: 10,
        activeLearnersChange: 1,
        newEnrolments: 2,
        openTickets: 0,
        ticketsPastTimeLimit: 0,
      },
      funnel: { enquiries: 4, applied: 3, offers: 1, enrolled: 0 },
      statement: { month: '2026-12', book: 'franchise', totals: [] },
      thisWeek: [],
    },
    hqSummary: {
      applicationsReady: 1,
      activeFranchises: 2,
      onboarding: 0,
      countriesApproved: 1,
      countriesInReview: 0,
      openFindings: 3,
      overdueFindings: 1,
    },
    invoices: [
      {
        id: 'inv-1',
        invoiceNumber: 'INV-0001',
        description: 'Tuition',
        currency: 'GBP',
        issuedOn: '2026-12-01',
        dueOn: '2027-01-15',
        lines: [{ description: 'Tuition', amountMinor: '10000', taxMinor: '0' }],
        totalMinor: '10000',
        paidMinor: '0',
        balanceMinor: '10000',
        state: 'unpaid',
        payable: true,
      },
    ],
  };
  return {
    ...real,
    api: new Proxy(
      {},
      {
        get: (_target, name: string) => async () => {
          calls.push(name);
          return answers[name] ?? [];
        },
      },
    ),
  };
});

const Page = () => (
  <>
    <p>Page content</p>
    <button type="button">Approve</button>
  </>
);

function show(path: string, element: ReactNode) {
  render(
    <AuthProvider>
      <QueryClientProvider client={new QueryClient()}>
        <TestRouter initial={path} routes={[{ pattern: path, element }]} />
      </QueryClientProvider>
    </AuthProvider>,
  );
}

const expectComing = async () => {
  expect(await screen.findByText('This feature is coming')).toBeInTheDocument();
  expect(screen.queryByText('Page content')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
};

describe('later-phase pages outside mock mode (owner decision 9)', () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it('AppShell: a staff sample page shows static samples, locked, and calls no API (task 43)', async () => {
    show(
      '/staff/finance',
      <AppShell>
        <SectionPage />
      </AppShell>,
    );
    expect(await screen.findByText(SAMPLE_DATA_TITLE)).toBeInTheDocument();
    expect(await screen.findByText(/to Sample Student 0001/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve refund' })).toBeDisabled();
    expect(screen.getAllByText(new RegExp(LOCKED_NOTE)).length).toBeGreaterThan(0);
    expect(calls).toEqual([]);
  });

  it('AppShell: royalty settlements show static samples with every action locked', async () => {
    show(
      '/hq/settlements',
      <AppShell>
        <SectionPage />
      </AppShell>,
    );
    expect(await screen.findByRole('heading', { name: 'Royalty settlements' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close November' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Pause new enrolments' })).toBeDisabled();
    expect(calls).toEqual([]);
  });

  it('AppShell: a country launch shows static samples and activation stays locked', async () => {
    show(
      '/hq/authorizations',
      <AppShell>
        <SectionPage />
      </AppShell>,
    );
    expect(await screen.findByText('Final sign-off')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Activate Sample Country' })).toBeDisabled();
    expect(calls).toEqual([]);
  });

  it('AppShell: a headquarters sample page shows static samples, locked (task 43)', async () => {
    show(
      '/hq/quality',
      <AppShell>
        <SectionPage />
      </AppShell>,
    );
    expect(await screen.findByText('Sample finding about signage')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Close finding' })[0]).toBeDisabled();
    expect(calls).not.toContain('rows');
  });

  it('AppShell: a course page shows the empty state and does not fetch the course', async () => {
    show(
      '/app/courses/c1',
      <AppShell>
        <Page />
      </AppShell>,
    );
    await expectComing();
    expect(calls).not.toContain('course');
  });

  it('FocusLayout: an exam shows the empty state', async () => {
    show(
      '/exam/e1',
      <FocusLayout>
        <Page />
      </FocusLayout>,
    );
    await expectComing();
  });

  it('PublicLayout: the certificate check shows the empty state', async () => {
    show(
      '/verify',
      <PublicLayout>
        <Page />
      </PublicLayout>,
    );
    await expectComing();
  });

  it('student home: shows real invoices without later-phase widgets or their calls', async () => {
    show('/app', <StudentHome />);
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent(
      /Good morning, .*Sample/,
    );
    expect(await screen.findByRole('region', { name: 'Up next' })).toHaveTextContent(/Pay GBP 100/);
    expect(screen.queryByText('Cumulative GPA')).not.toBeInTheDocument();
    // The design's later-phase sections keep their place but hold no records, only a note.
    const courses = screen.getByRole('heading', { name: 'My courses' }).closest('section');
    expect(courses).toHaveTextContent(/show here when learning opens/);
    expect(courses?.querySelectorAll('li')).toHaveLength(0);
    for (const name of ['courses', 'upNext', 'events']) expect(calls).not.toContain(name);
  });

  it('staff home: does not read the moderation queue', async () => {
    show('/staff', <StaffHome />);
    expect(await screen.findByText('This feature is coming')).toBeInTheDocument();
    expect(calls).not.toContain('moderationQueue');
    expect(calls).not.toContain('staffSummary');
  });

  it('franchise home: shows pilot figures without the royalty tile', async () => {
    show('/franchise', <FranchiseDashboardPage />);
    expect(await screen.findByText('Active learners')).toBeInTheDocument();
    expect(screen.queryByText('Your share, before tax')).not.toBeInTheDocument();
    expect(screen.queryByText(SAMPLE_DATA_TITLE)).not.toBeInTheDocument();
    // Only the pilot dashboard is read; no later-phase figures (royalties, audits) are called.
    expect([...new Set(calls)]).toEqual(['franchiseDashboard']);
  });

  it('headquarters home: shows pilot figures without the audit-findings tile', async () => {
    show('/hq', <HqHome />);
    expect(await screen.findByText('Active centres')).toBeInTheDocument();
    expect(screen.queryByText('Royalties collected')).not.toBeInTheDocument();
    expect(screen.queryByText('AI agents')).not.toBeInTheDocument();
    expect(screen.queryByText('Open audit findings')).not.toBeInTheDocument();
    expect([...new Set(calls)]).toEqual(['hqSummary']);
  });
});
