import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PortalId } from '@/features/auth/permissions';
import { AuthProvider } from '@/features/auth/AuthContext';
import { resetMockStore } from '@/mocks/server';
import { TestRouter } from '@/test-utils/test-router';
import { signInAs } from '@/test-utils/session';
import { SectionPage } from './PortalPages';

function setup(
  path: string,
  personId = 'p-test',
  portal: PortalId = 'staff',
  permissions?: string[],
) {
  signInAs(portal, { personId, permissions });
  render(
    <AuthProvider>
      <QueryClientProvider client={new QueryClient()}>
        <TestRouter initial={path} routes={[{ pattern: path, element: <SectionPage /> }]} />
      </QueryClientProvider>
    </AuthProvider>,
  );
}

describe('list screens', () => {
  beforeEach(() => resetMockStore());

  it('FINF-04: lets a second person approve a refund', async () => {
    setup('/staff/finance', 'p-test');
    const row = (await screen.findByText('AED 1,200')).closest('tr') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: 'Approve request' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve request' }));
    expect(await screen.findByText('Request approved.')).toBeInTheDocument();
  });

  it('FINF-04: does not offer approval to the person who requested the refund', async () => {
    setup('/staff/finance', 'p-staff');
    const row = (await screen.findByText('AED 1,200')).closest('tr') as HTMLElement;
    expect(within(row).getByText('You requested this')).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: 'Approve request' })).not.toBeInTheDocument();
  });

  it('FMS-09: hides the approve button without the approval permission', async () => {
    setup('/staff/finance', 'p-test', 'staff', ['finance.refund.request']);
    const row = (await screen.findByText('AED 1,200')).closest('tr') as HTMLElement;
    expect(within(row).queryByRole('button', { name: 'Approve request' })).not.toBeInTheDocument();
  });

  it('CMS-FIN-03: shows money from minor units with the currency code', async () => {
    setup('/franchise/settlements', 'p-owner', 'franchise');
    expect(await screen.findByText('AED 2,450,000')).toBeInTheDocument();
  });

  it('shows a plain "not found" for an address no menu has, never hinting it exists', async () => {
    setup('/staff/unknown', 'p-test');
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(screen.queryByText(/forbidden|access/i)).not.toBeInTheDocument();
  });
});

describe('transfers', () => {
  beforeEach(() => resetMockStore());

  it('OPS-06: keeps a transfer from being accepted by its requester', async () => {
    setup('/franchise/transfers', 'p-finance', 'franchise');
    const row = (await screen.findAllByText('Student 4821'))[0]?.closest('tr') as HTMLElement;
    expect(within(row).getByText('You requested this')).toBeInTheDocument();
  });
});
