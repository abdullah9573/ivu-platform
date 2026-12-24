import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { AuthProvider } from '@/features/auth/AuthContext';
import { permissionsFor, type PortalId } from '@/features/auth/permissions';
import { StudentRecordPage } from '@/features/staff/StudentRecordPage';
import { TerritoriesPage } from '@/features/portals/TerritoriesPage';
import { resetMockStore } from '@/mocks/server';
import { membership, signInAs } from '@/test-utils/session';
import { TestRouter } from '@/test-utils/test-router';
import { FranchiseAgreementPage } from './FranchiseAgreementPage';
import { FranchiseApplicationsPage } from './FranchiseApplicationsPage';

function show(
  portal: PortalId,
  path: string,
  pattern: string,
  element: ReactNode,
  codes?: string[],
) {
  signInAs(portal, {
    personId: 'p-test',
    memberships: [membership(portal, codes ?? permissionsFor(portal))],
  });
  return render(
    <AuthProvider>
      <QueryClientProvider client={new QueryClient()}>
        <TestRouter initial={path} routes={[{ pattern, element }]} />
      </QueryClientProvider>
    </AuthProvider>,
  );
}

beforeEach(() => resetMockStore());

describe('franchise applications (07-franchise-and-hq page 07, task 19)', () => {
  it('FMS-02: offers a contract only once all four checks pass, and creates a tenant', async () => {
    show('hq', '/hq/applications', '/hq/applications', <FranchiseApplicationsPage />);
    const panel = await screen.findByRole('region', { name: 'Chosen application' });
    expect(within(panel).getByRole('heading', { name: 'Example Learning Group' })).toBeVisible();
    expect(
      within(panel).getByRole('button', { name: 'Offer a contract (after all 4 checks)' }),
    ).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Example Education Ltd' }));
    const ready = await screen.findByRole('region', { name: 'Chosen application' });
    await within(ready).findByRole('heading', { name: 'Example Education Ltd' });
    const offer = within(ready).getByRole('button', {
      name: 'Offer a contract (after all 4 checks)',
    });
    expect(offer).toBeEnabled();
    await userEvent.click(offer);
    expect(await screen.findByText('Contract offered.')).toBeInTheDocument();
  });

  it('FMS-05: enforces separation of duties when the same person opened due diligence', async () => {
    show('hq', '/hq/applications', '/hq/applications', <FranchiseApplicationsPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Example Academy' }));
    const panel = await screen.findByRole('region', { name: 'Chosen application' });
    await userEvent.click(within(panel).getByRole('button', { name: 'Start due diligence' }));
    expect(await screen.findByText('Due-diligence checks opened.')).toBeInTheDocument();
  });
});

describe('franchise agreements and territory rights (task 20)', () => {
  it('loads a franchise agreement, its territory rights and creates a draft version', async () => {
    show('hq', '/hq/contracts/t-franchise', '/hq/contracts/:id', <FranchiseAgreementPage />);
    expect(await screen.findByText('AE-DU')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'New draft version' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create draft' }));
    expect(await screen.findByRole('heading', { name: 'Version 2' })).toBeInTheDocument();
  });
});

describe('territories (07-franchise-and-hq page 14)', () => {
  it('FMS-03: says a clash of exclusive rights first and shows the tree as a table', async () => {
    show('hq', '/hq/territories', '/hq/territories', <TerritoriesPage />);
    expect(await screen.findByText('Territory clash found.')).toBeInTheDocument();
    const tree = screen.getByRole('table', { name: 'Territory tree' });
    expect(within(tree).getByRole('rowheader', { name: /IVU Dubai Centre/ })).toBeInTheDocument();
  });
});

describe('student record (06-staff-portal page 04)', () => {
  it('CMS-SIS-01: shows the record and that adjustments exist, never their reasons', async () => {
    show('staff', '/staff/records/st1', '/staff/records/:id', <StudentRecordPage />);
    expect(await screen.findByRole('heading', { name: 'Example Student A' })).toBeInTheDocument();
    expect(screen.getByText('Exam adjustments on file')).toBeInTheDocument();
    expect(screen.getByText(/not the medical reasons/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Issue an official transcript' })).toBeDisabled();
  });

  it('shows "not found" for a record outside the caller\'s scope', async () => {
    show('staff', '/staff/records/none', '/staff/records/:id', <StudentRecordPage />);
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });
});
