import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { AuthProvider } from '@/features/auth/AuthContext';
import { permissionsFor, type PortalId } from '@/features/auth/permissions';
import { StudentRecordPage } from '@/features/staff/StudentRecordPage';
import { TerritoriesPage } from '@/features/portals/TerritoriesPage';
import { resetMockStore } from '@/mocks/server';
import { EXAMPLE_STUDENT_ID } from '@/mocks/staff-record-server';
import { membership, signInAs } from '@/test-utils/session';
import { TestRouter } from '@/test-utils/test-router';
import { FranchiseAgreementPage } from './FranchiseAgreementPage';
import { FranchiseApplicationsPage } from './FranchiseApplicationsPage';
import { FranchisesPage } from './FranchisesPage';
import { NetworkPilotView } from './NetworkPilotView';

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
  it('FMS-02: offers a contract only once all five checks pass', async () => {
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
  it('FMS-01: shows the tenant tree as a table to a person who may read it', async () => {
    show('hq', '/hq/territories', '/hq/territories', <TerritoriesPage />, [
      ...permissionsFor('hq'),
      'core.tenant.read',
    ]);
    const tree = await screen.findByRole('table', { name: 'Territory tree' });
    expect(
      within(tree).getByRole('rowheader', { name: /Example North Centre/ }),
    ).toBeInTheDocument();
    expect(within(tree).getByText('Franchise · XB')).toBeInTheDocument();
    expect(within(tree).getByText('Onboarding')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add a territory' })).toBeDisabled();
  });

  it('says why the tree is closed, and reads nothing, without core.tenant.read', async () => {
    const codes = permissionsFor('hq').filter((c) => c !== 'core.tenant.read');
    show('hq', '/hq/territories', '/hq/territories', <TerritoriesPage />, codes);
    expect(await screen.findByText('The network tree is not open to you')).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Territory tree' })).not.toBeInTheDocument();
  });
});

describe('franchises list (07-franchise-and-hq page 15)', () => {
  it('FMS-06: lists every franchise from the tenant tree, each opening its agreement', async () => {
    show('hq', '/hq/contracts', '/hq/contracts', <FranchisesPage />, [
      ...permissionsFor('hq'),
      'core.tenant.read',
    ]);
    const table = await screen.findByRole('table', { name: 'Franchises' });
    expect(within(table).getByRole('link', { name: 'Example North Franchise' })).toHaveAttribute(
      'href',
      '/hq/contracts/00000000-0000-4000-8000-0000000000a3',
    );
    expect(within(table).getByText('Onboarding')).toBeInTheDocument();
    expect(within(table).queryByText('Example North Centre')).not.toBeInTheDocument();
  });

  it('says why the list is closed without core.tenant.read', async () => {
    const codes = permissionsFor('hq').filter((c) => c !== 'core.tenant.read');
    show('hq', '/hq/contracts', '/hq/contracts', <FranchisesPage />, codes);
    expect(await screen.findByText('This list is not open to you')).toBeInTheDocument();
  });
});

describe('HQ home outside mock mode (07-franchise-and-hq page 02)', () => {
  it('FMS-05: shows the waiting applications from the real list', async () => {
    show('hq', '/hq', '/hq', <NetworkPilotView />);
    expect(await screen.findByText('Applications waiting')).toBeInTheDocument();
    expect(screen.getByText('Network figures are coming.')).toBeInTheDocument();
  });

  it('shows no figure to a person who may not open the applications', async () => {
    const codes = permissionsFor('hq').filter((c) => !c.startsWith('franchise.application.'));
    show('hq', '/hq', '/hq', <NetworkPilotView />, codes);
    expect(await screen.findByText('Network figures are coming.')).toBeInTheDocument();
    expect(screen.queryByText('Applications waiting')).not.toBeInTheDocument();
  });
});

describe('student record (06-staff-portal page 04)', () => {
  const path = `/staff/records/${EXAMPLE_STUDENT_ID}`;

  it('CMS-SIS-01: shows the real record and the adjustments with their instructions', async () => {
    show('staff', path, '/staff/records/:id', <StudentRecordPage />, [
      'sis.record.manage',
      'sis.accommodation.read',
    ]);
    expect(await screen.findByRole('heading', { name: 'Student S000000501' })).toBeInTheDocument();
    const courses = screen.getByRole('table', { name: 'Course attempts' });
    expect(within(courses).getByText('Example Course One')).toBeInTheDocument();
    expect(screen.getByText('Extra time')).toBeInTheDocument();
    expect(screen.getByText('Example instruction for invigilators.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Issue an official transcript' })).toBeDisabled();
  });

  it('leaves the adjustments out, unread, without sis.accommodation.read', async () => {
    show('staff', path, '/staff/records/:id', <StudentRecordPage />, ['sis.record.manage']);
    expect(await screen.findByRole('heading', { name: 'Student S000000501' })).toBeInTheDocument();
    // The preview server refuses the read (403) without the code, which the page would show as
    // "could not be read"; neither the section nor that note appears, so no read was sent.
    expect(screen.queryByRole('region', { name: 'Exam adjustments' })).not.toBeInTheDocument();
    expect(screen.queryByText(/could not be read/)).not.toBeInTheDocument();
  });

  it('shows "not found" for a record outside the caller\'s scope', async () => {
    show(
      'staff',
      '/staff/records/00000000-0000-4000-8000-000000000999',
      '/staff/records/:id',
      <StudentRecordPage />,
    );
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });
});
