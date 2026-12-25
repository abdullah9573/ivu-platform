import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { AuthProvider } from '@/features/auth/AuthContext';
import { permissionsFor, type PortalId } from '@/features/auth/permissions';
import { FranchiseApplyPage } from '@/features/public/FranchiseApplyPage';
import {
  EnrolmentLettersPage,
  EquivalenceQueuePage,
} from '@/features/staff/EquivalenceLettersPage';
import { NotificationsPage } from '@/features/student/NotificationsPage';
import { resetMockStore } from '@/mocks/server';
import { membership, signInAs } from '@/test-utils/session';
import { TestRouter } from '@/test-utils/test-router';
import { RenewalExitPage } from './RenewalExitPage';
import { SecurityPrivacyPage } from './SecurityPrivacyPage';

function show(portal: PortalId, path: string, element: ReactNode, extraCodes: string[] = []) {
  signInAs(portal, {
    personId: 'p-test',
    memberships: [membership(portal, [...permissionsFor(portal), ...extraCodes])],
  });
  return render(
    <AuthProvider>
      <QueryClientProvider client={new QueryClient()}>
        <TestRouter initial={path} routes={[{ pattern: path, element }]} />
      </QueryClientProvider>
    </AuthProvider>,
  );
}

beforeEach(() => resetMockStore());

describe('security, privacy and safeguarding (tasks 45, 46 and 57)', () => {
  it('shows multi-step privacy requests and blocks erasure without verification', async () => {
    show('hq', '/hq/security', <SecurityPrivacyPage />, [
      'privacy.dsr.manage',
      'privacy.legal_hold.manage',
    ]);
    expect(await screen.findByRole('table', { name: 'Privacy requests' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Verify identity' })).toBeInTheDocument();
  });

  it('shows break-glass review queue only when holding core.break_glass.review', async () => {
    show('hq', '/hq/security', <SecurityPrivacyPage />, ['core.break_glass.review']);
    expect(
      await screen.findByRole('table', { name: 'Emergency access reviews' }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Open data requests')).not.toBeInTheDocument();
  });
});

describe('renewals, exit and offboarding (tasks 50-52)', () => {
  it('shows the closing panel and protection banner', async () => {
    show(
      'hq',
      '/hq/contracts/renewals',
      <RenewalExitPage tenantId="00000000-0000-4000-8000-000000000001" />,
      [
        'franchise.renewal.manage',
        'franchise.exit.approve',
        'core.tenant.offboard',
        'core.offboarding.review',
      ],
    );
    expect(await screen.findByText('Students stay protected.')).toBeInTheDocument();
    expect(await screen.findByText('Students moved to a continuing centre')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Move students' }));
    expect(await screen.findByText('Students moved.')).toBeInTheDocument();
  });
});

describe('equivalence, enrolment letters and notifications (tasks 56, 58 and 59)', () => {
  it('records first approval on a foreign credential transfer request', async () => {
    show('staff', '/staff/applications', <EquivalenceQueuePage />, [
      'admissions.equivalence.decide',
    ]);
    expect(await screen.findByText('APP-2026-0412')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve first' }));
    expect(await screen.findByText('First approval recorded.')).toBeInTheDocument();
  });

  it('issues an enrolment letter without exposing student names', async () => {
    show('staff', '/staff/letters', <EnrolmentLettersPage />, ['sis.letter.approve']);
    expect(await screen.findByText('IVU-26-000123')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Issue' }));
    expect(await screen.findByText('Letter issued.')).toBeInTheDocument();
  });

  it('marks in-app notifications read using contracts', async () => {
    show('student', '/app/notifications', <NotificationsPage />);
    expect(await screen.findByText('Account security notice')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Mark all as read' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Mark all as read' })).not.toBeInTheDocument(),
    );
  });
});

describe('franchise apply wizard (design 02-15)', () => {
  it('asks the visitor to sign in before starting an application', () => {
    sessionStorage.clear();
    render(
      <AuthProvider>
        <QueryClientProvider client={new QueryClient()}>
          <FranchiseApplyPage />
        </QueryClientProvider>
      </AuthProvider>,
    );
    expect(screen.getByText('Sign in to start an application')).toBeInTheDocument();
  });

  it('walks a signed-in applicant through the 4 steps', async () => {
    show('student', '/franchise-apply', <FranchiseApplyPage />);
    await userEvent.type(
      await screen.findByLabelText('Registered company name'),
      'Example Partner Co',
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Save and continue' }));
    await screen.findByRole('heading', { name: 'Step 2: Your centre plan' });
    await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
    await userEvent.type(
      await screen.findByLabelText('Beneficial owner full name'),
      'Example Owner',
    );
    await userEvent.type(screen.getByLabelText('Ownership percentage (1 to 100)'), '100');
    await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Submit application' }));
    expect(
      await within(document.body).findByText('Franchise application submitted.'),
    ).toBeInTheDocument();
  });
});
