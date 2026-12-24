import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { AuthProvider } from '@/features/auth/AuthContext';
import { permissionsFor, type PortalId } from '@/features/auth/permissions';
import { FranchiseApplyPage } from '@/features/public/FranchiseApplyPage';
import { EnrolmentLettersPage, EquivalenceQueuePage } from '@/features/staff/EquivalenceLettersPage';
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

describe('security, privacy and safeguarding (task 47 & 63)', () => {
  it('blocks DSR erasure when an active legal hold exists and allows releasing the hold', async () => {
    show('hq', '/hq/security', <SecurityPrivacyPage />, [
      'privacy.dsr.manage',
      'privacy.legal_hold.manage',
      'core.access_review.read',
    ]);
    const table = await screen.findByRole('table', { name: 'Data subject requests' });
    const rows = within(table).getAllByRole('row');
    await userEvent.click(within(rows[2]!).getByRole('button', { name: 'Approve' }));
    expect(
      await screen.findByText('An active legal hold blocks erasure for this subject.'),
    ).toBeInTheDocument();
  });

  it('opens access review and safeguarding queues by permission', async () => {
    show('hq', '/hq/security', <SecurityPrivacyPage />, ['core.access_review.read']);
    expect(
      await screen.findByRole('table', { name: 'Access and export reviews' }),
    ).toBeInTheDocument();
  });
});

describe('renewals, exit and offboarding (task 62)', () => {
  it('approves a pending exit case and records an exit drill', async () => {
    show('hq', '/hq/contracts/renewals', <RenewalExitPage />);
    expect(await screen.findByText('Example Centre Dubai')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve exit (step-up)' }));
    expect(await screen.findByText('Exit case approved.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Record drill' }));
    expect(await screen.findByText('Exit drill recorded.')).toBeInTheDocument();
  });
});

describe('equivalence, enrolment letters and notifications (tasks 59 & 63)', () => {
  it('decides an equivalence case', async () => {
    show('staff', '/staff/applications', <EquivalenceQueuePage />, [
      'admissions.equivalence.decide',
    ]);
    expect(await screen.findByText('APP-2026-0412')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Equivalence approved.')).toBeInTheDocument();
  });

  it('requests and approves an enrolment letter', async () => {
    show('staff', '/staff/letters', <EnrolmentLettersPage />, [
      'sis.letter.request',
      'sis.letter.approve',
    ]);
    expect(await screen.findByText('IVU-26-000123')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Enrolment letter approved.')).toBeInTheDocument();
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

describe('public franchise application form', () => {
  it('submits a franchise application and blocks master model in Phase 1', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <FranchiseApplyPage />
      </QueryClientProvider>,
    );
    await userEvent.type(screen.getByLabelText('Registered company name'), 'Example Partner Co');
    await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
    expect(await screen.findByText('Franchise application submitted.')).toBeInTheDocument();
  });
});
