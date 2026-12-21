import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { AuthProvider } from '@/features/auth/AuthContext';
import { FranchiseDashboardPage } from '@/features/franchise/DashboardPage';
import { SAMPLE_DATA_TITLE } from '@/features/later-phase/laterPhase';
import { HqHome, StaffHome } from '@/features/portals/PortalPages';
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
      period: '2026-12-01',
      currency: 'GBP',
      territory: 'Example Territory',
      contractStatus: 'Active',
      contractEndsAt: '2027-08-31T00:00:00Z',
      activeLearners: 10,
      activeLearnersChange: 1,
      newEnrolments: 2,
      enrolmentTarget: 3,
      funnel: { newLeads: 2, enquiries: 4, applied: 3, offers: 1, enrolled: 0 },
      invoicedMinor: '100',
      collectedMinor: '50',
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
        description: 'Tuition',
        amountMinor: '10000',
        currency: 'GBP',
        dueAt: '2027-01-15T00:00:00Z',
        status: 'due-soon',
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

  it('AppShell: a staff sample page shows no records and no actions', async () => {
    show(
      '/staff/appeals',
      <AppShell>
        <Page />
      </AppShell>,
    );
    await expectComing();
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
    expect(await screen.findByText('Good morning, Sample')).toBeInTheDocument();
    expect(await screen.findByText('Next payment')).toBeInTheDocument();
    expect(screen.queryByText('Cumulative GPA')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'My courses' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Coming up' })).not.toBeInTheDocument();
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
    expect(await screen.findByText('Active franchises')).toBeInTheDocument();
    expect(screen.queryByText('Open audit findings')).not.toBeInTheDocument();
    expect([...new Set(calls)]).toEqual(['hqSummary']);
  });
});
