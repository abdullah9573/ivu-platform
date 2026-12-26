import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { AuthProvider } from '@/features/auth/AuthContext';
import { canOpen, navFor } from '@/features/auth/portals';
import { resetMockStore } from '@/mocks/server';
import { violations } from '@/test-utils/axe';
import { membership, signInAs } from '@/test-utils/session';
import { TestRouter } from '@/test-utils/test-router';
import { ExceptionsPage, AdmissionsHub, DuplicatesPage } from './AdmissionsPages';
import { CatalogPage } from './CatalogPage';
import { FeesPage, ReconciliationPage } from './FinancePages';
import { GrantsPage, RemovalsPage } from './PeoplePages';

function show(
  path: string,
  element: ReactNode,
  personId: string,
  permissions: string[],
  tenantId = 't-hq',
) {
  signInAs('hq', { personId, memberships: [membership('hq', permissions, tenantId)] });
  return render(
    <AuthProvider>
      <QueryClientProvider client={new QueryClient()}>
        <TestRouter initial={path} routes={[{ pattern: path, element }]} />
      </QueryClientProvider>
    </AuthProvider>,
  );
}

/** The table row that holds a text. */
const rowOf = (text: string) =>
  screen
    .getAllByText(text)
    .map((el) => el.closest('tr'))
    .find(Boolean) as HTMLElement;

/**
 * Opens a request in the side panel (the screen designs' list and panel, 06-staff-portal pages
 * 02 and 03) and answers the panel.
 */
async function open(title: string): Promise<HTMLElement> {
  const button = await screen.findByRole('button', { name: title });
  await userEvent.click(button);
  return screen.getByRole('region', {
    // A function, not a RegExp built from the title (semgrep detect-non-literal-regexp).
    name: (accessibleName) => accessibleName.endsWith(`: ${title}`),
  });
}

beforeEach(() => resetMockStore());

describe('role requests (task 3; SEC-02)', () => {
  const codes = ['core.role_grant.manage', 'core.membership.manage'];

  it('never shows the requester an approve button on their own request', async () => {
    show('/hq/people/grants', <GrantsPage />, 'p-hq', codes);
    const own = await open('Finance approver');
    expect(within(own).getByText('You asked for this', { exact: false })).toBeInTheDocument();
    expect(within(own).queryByRole('button', { name: 'Approve role' })).not.toBeInTheDocument();
    expect(within(own).getByRole('button', { name: 'Withdraw request' })).toBeInTheDocument();
    // Another admin's request is offered.
    const other = await open('Admissions officer');
    expect(within(other).getByRole('button', { name: 'Approve role' })).toBeInTheDocument();
  });

  it('labels every request with who asked and when', async () => {
    show('/hq/people/grants', <GrantsPage />, 'p-hq', codes);
    await screen.findByRole('button', { name: 'Finance approver' });
    expect(within(rowOf('Finance approver')).getByText(/Requested by you/)).toBeInTheDocument();
    expect(
      within(rowOf('Admissions officer')).getByText(/Requested by staff member/),
    ).toBeInTheDocument();
    expect(within(rowOf('Admissions officer')).getByText(/\(your time\)/)).toBeInTheDocument();
    const panel = await open('Admissions officer');
    expect(within(panel).getByText(/Requested by staff member/)).toBeInTheDocument();
  });

  it('says step-up is needed, then saves the approval', async () => {
    show('/hq/people/grants', <GrantsPage />, 'p-hq', codes);
    const panel = await open('Admissions officer');
    expect(within(panel).getByText('You will confirm it is you.')).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole('button', { name: 'Approve role' }));
    // The approved request leaves the list; its result stays above the table, never in the panel
    // of the request shown next.
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Admissions officer' })).toBeNull(),
    );
    const result = screen.getByText('Approval recorded.');
    expect(result.closest('section')).toBeNull();
  });

  it('never offers a grantee the approval of their own grant', async () => {
    // The admissions officer membership belongs to person ...9003.
    show('/hq/people/grants', <GrantsPage />, '00000000-0000-4000-8000-000000009003', codes);
    const panel = await open('Admissions officer');
    expect(within(panel).queryByRole('button', { name: 'Approve role' })).toBeNull();
  });

  it('offers no approval while it cannot tell who a grant is for (fail closed)', async () => {
    // No core.membership.manage: the grantee cannot be looked up, so nothing is offered.
    show('/hq/people/grants', <GrantsPage />, 'p-hq-approver', ['core.role_grant.manage']);
    const panel = await open('Admissions officer');
    expect(screen.queryByRole('button', { name: 'Approve role' })).toBeNull();
    expect(within(panel).getByText(/Approval closed/)).toBeInTheDocument();
  });

  it('needs two different approvers for emergency access (data model 2.19.8, TEN-05)', async () => {
    show('/hq/people/grants', <GrantsPage />, 'p-hq', codes);
    const panel = await open('Privacy officer');
    await userEvent.click(within(panel).getByRole('button', { name: 'Approve role' }));
    expect(await screen.findByText('Approval recorded.')).toBeInTheDocument();
    const again = await open('Privacy officer');
    expect(await within(again).findByText('You gave the first approval')).toBeInTheDocument();
    expect(within(again).queryByRole('button', { name: 'Approve role' })).toBeNull();
    expect(within(again).getByText(/^you, /)).toBeInTheDocument();
  });

  it('has no accessibility faults', async () => {
    const { container } = show('/hq/people/grants', <GrantsPage />, 'p-hq', codes);
    await screen.findByRole('button', { name: 'Admissions officer' });
    expect(await violations(container)).toEqual([]);
  });
});

describe('HQ privileged removal (task 4; two people)', () => {
  const approverCodes = ['core.privileged_removal.read', 'core.privileged_removal.approve'];
  const first = 'Remove staff member 00009004';
  const second = 'Remove staff member 00009003';

  it('lets the requester ask, but never approve', async () => {
    show('/hq/people/removals', <RemovalsPage />, 'p-hq', [
      'core.person.offboard',
      'core.privileged_removal.read',
      'core.membership.manage',
    ]);
    expect(await screen.findByRole('button', { name: 'Ask to remove a person' })).toBeVisible();
    await open(second);
    expect(screen.queryByRole('button', { name: 'Approve removal' })).not.toBeInTheDocument();
  });

  it('offers an approver the decision, but never on their own removal', async () => {
    // The approver is the target of the first request (...9004).
    show('/hq/people/removals', <RemovalsPage />, '00000000-0000-4000-8000-000000009004', [
      ...approverCodes,
    ]);
    const target = await open('Remove you');
    expect(within(target).queryByRole('button', { name: 'Approve removal' })).toBeNull();
    const other = await open(second);
    expect(within(other).getByRole('button', { name: 'Approve removal' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ask to remove a person' })).toBeNull();
  });

  it('never offers a holder of core.person.offboard a removal decision (task 4)', async () => {
    show('/hq/people/removals', <RemovalsPage />, 'p-hq-approver', [
      ...approverCodes,
      'core.person.offboard',
    ]);
    const panel = await open(first);
    expect(screen.queryByRole('button', { name: 'Approve removal' })).toBeNull();
    expect(within(panel).getByText('Waiting for another person')).toBeInTheDocument();
  });

  it('approves with step-up and records the decision', async () => {
    show('/hq/people/removals', <RemovalsPage />, 'p-hq-approver', approverCodes);
    const panel = await open(first);
    expect(within(panel).getByText('You will confirm it is you.')).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole('button', { name: 'Approve removal' }));
    expect(await screen.findByText('Removal approved.')).toBeInTheDocument();
    expect(await within(rowOf(first)).findByText('Removed')).toBeInTheDocument();
  });
});

describe('eligibility exceptions (HQ-24; task 26; CMS-ADM-03, Q-16)', () => {
  const codes = ['admissions.eligibility_exception.decide'];

  it('decides with a reason code, needs two officers and never offers the requester', async () => {
    show('/hq/admissions/exceptions', <ExceptionsPage />, 'p-hq', codes);
    const own = await open('APP-SAMPLE-0002');
    expect(within(own).queryByRole('button', { name: /^Approve:/ })).toBeNull();
    const panel = await open('APP-SAMPLE-0001');
    expect(within(panel).getByText('Borderline')).toBeInTheDocument();
    expect(within(panel).getByText('Equivalent experience')).toBeInTheDocument();
    await userEvent.click(
      within(panel).getByRole('button', { name: 'Approve: equivalent experience' }),
    );
    expect(await screen.findByText('Approval recorded.')).toBeInTheDocument();
    expect(
      await within(rowOf('APP-SAMPLE-0001')).findByText('Waiting for a second approval'),
    ).toBeInTheDocument();
    const again = await open('APP-SAMPLE-0001');
    expect(within(again).queryByRole('button', { name: /^Approve:/ })).toBeNull();
  });
});

describe('eligibility exceptions: refusals and the first approver (HQ-24)', () => {
  const codes = ['admissions.eligibility_exception.decide'];

  it('lets another officer refuse, which ends the request', async () => {
    show('/hq/admissions/exceptions', <ExceptionsPage />, 'p-hq-2', codes);
    const panel = await open('APP-SAMPLE-0002');
    await userEvent.click(
      within(panel).getByRole('button', { name: 'Refuse: not enough evidence' }),
    );
    expect(await screen.findByRole('status')).toHaveTextContent('Exception refused.');
    await waitFor(() => expect(screen.queryByText('APP-SAMPLE-0002')).toBeNull());
  });

  it('offers the first approver neither the second approval nor a refusal', async () => {
    show('/hq/admissions/exceptions', <ExceptionsPage />, 'p-hq-2', codes);
    const panel = await open('APP-SAMPLE-0001');
    await userEvent.click(
      within(panel).getByRole('button', { name: 'Approve: equivalent experience' }),
    );
    await within(rowOf('APP-SAMPLE-0001')).findByText('Waiting for a second approval');
    const again = await open('APP-SAMPLE-0001');
    expect(within(again).queryByRole('button', { name: /^(Approve|Refuse):/ })).toBeNull();
    expect(within(again).getByText('You gave the first approval')).toBeInTheDocument();
  });
});

describe('duplicate persons (HQ-25; task 25)', () => {
  const codes = ['admissions.duplicate_person.review'];

  it('shows references only and lets the reviewer keep the persons apart', async () => {
    show('/hq/admissions/duplicates', <DuplicatesPage />, 'p-hq', codes);
    await screen.findByRole('button', { name: 'Application 00005301' });
    expect(within(rowOf('Application 00005301')).getAllByText(/^person /)).toHaveLength(2);
    const panel = await open('Application 00005301');
    await userEvent.click(within(panel).getByRole('button', { name: 'Keep separate' }));
    // The decided flag leaves the open queue; the saved message stays.
    expect(await screen.findByRole('status')).toHaveTextContent('Kept separate.');
  });

  it('lets the proposer withdraw their own proposal', async () => {
    show('/hq/admissions/duplicates', <DuplicatesPage />, 'p-hq', codes);
    const own = await open('Application 00005302');
    await userEvent.click(within(own).getByRole('button', { name: 'Withdraw the proposal' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Proposal withdrawn.');
    // The flag is back in the open queue for a new decision.
    expect(
      await within(screen.getByRole('table', { name: 'Possible duplicate persons' })).findByText(
        'Application 00005302',
      ),
    ).toBeInTheDocument();
  });

  it('never lists a flag to a matched person', async () => {
    show(
      '/hq/admissions/duplicates',
      <DuplicatesPage />,
      '00000000-0000-4000-8000-000000005101',
      codes,
    );
    await screen.findByRole('button', { name: 'Application 00005302' });
    expect(screen.queryByText('Application 00005301')).toBeNull();
  });

  it('never lets the proposer approve their own link; another officer may', async () => {
    show('/hq/admissions/duplicates', <DuplicatesPage />, 'p-hq', codes);
    const own = await open('Application 00005302');
    expect(within(own).queryByRole('button', { name: 'Approve the link' })).toBeNull();
    cleanup();
    show('/hq/admissions/duplicates', <DuplicatesPage />, 'p-hq-2', codes);
    const panel = await open('Application 00005302');
    await userEvent.click(within(panel).getByRole('button', { name: 'Approve the link' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Linked to the existing person.');
  });
});

describe('fee approval (task 18; FINF-01, CMS-FIN-03)', () => {
  const codes = ['finance.fee_schedule.approve'];

  it('shows exact amounts with their currency', async () => {
    show('/hq/finance/fees', <FeesPage />, 'p-hq', codes);
    expect(await screen.findByText('Tuition: AED 41,200')).toBeInTheDocument();
    expect(screen.getByText('Application fee: AED 250.50')).toBeInTheDocument();
    expect(screen.getByText('Tuition: PKR 85,000')).toBeInTheDocument();
    const panel = await open('Local tuition, version 2');
    expect(within(panel).getByText('AED 41,200')).toBeInTheDocument();
  });

  it('never offers the person who submitted a version its approval', async () => {
    show('/hq/finance/fees', <FeesPage />, 'p-hq', codes);
    const own = await open('Headquarters default, version 4');
    expect(within(own).queryByRole('button', { name: 'Approve fees' })).toBeNull();
    expect(within(own).getByText('You asked for this')).toBeInTheDocument();
    const other = await open('Local tuition, version 2');
    expect(within(other).getByRole('button', { name: 'Approve fees' })).toBeInTheDocument();
  });

  it('lets a finance officer read the queue without any decision button', async () => {
    show('/hq/finance/fees', <FeesPage />, 'p-other', ['finance.invoice.issue']);
    await screen.findByText('Tuition: AED 41,200');
    expect(screen.queryByRole('button', { name: 'Approve fees' })).toBeNull();
  });
});

describe('reconciliation (task 32)', () => {
  it('raises the alert when a clearing account does not net to zero', async () => {
    show('/hq/finance/reconciliation', <ReconciliationPage />, 'p-hq', [
      'finance.reconciliation.manage',
    ]);
    expect(await screen.findByText('A clearing account does not balance.')).toBeInTheDocument();
    expect(screen.getAllByText(/AED -250\.50/).length).toBeGreaterThan(0);
    expect(screen.getByText('AED -7.31')).toBeInTheDocument();
  });

  it('marks a line to check', async () => {
    show('/hq/finance/reconciliation', <ReconciliationPage />, 'p-hq', [
      'finance.reconciliation.manage',
    ]);
    await screen.findByText('AED -7.31');
    const row = screen.getByText('AED -7.31').closest('tr') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: 'Mark to check' }));
    expect(await within(row).findByText('Being checked')).toBeInTheDocument();
  });
});

describe('what /v1/me permits (deny by default)', () => {
  it('shows a duplicate reviewer only the Admissions menu and the duplicates page', async () => {
    const codes = ['admissions.duplicate_person.review'];
    expect(navFor('hq', codes).map((n) => n.label)).toEqual(['Admissions']);
    expect(canOpen('/hq/admissions/duplicates', 'hq', codes)).toBe(true);
    expect(canOpen('/hq/admissions/exceptions', 'hq', codes)).toBe(false);
    expect(canOpen('/hq/finance/fees', 'hq', codes)).toBe(false);
    show('/hq/admissions', <AdmissionsHub />, 'p-hq', codes);
    expect(await screen.findByRole('link', { name: 'Possible duplicate persons' })).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Eligibility exceptions' })).toBeNull();
  });

  it('shows only the catalog group the person may manage', async () => {
    show('/hq/catalog', <CatalogPage />, 'p-hq', ['admissions.catalog_entry.manage']);
    expect(await screen.findByText('Catalog entries', { selector: 'h2' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add an intake' })).toBeNull();
  });

  it('keeps a page closed without its code, even under an open area', () => {
    expect(canOpen('/hq/people/removals', 'hq', ['core.role_grant.manage'])).toBe(false);
    expect(canOpen('/hq/people/grants', 'hq', ['core.role_grant.manage'])).toBe(true);
    expect(canOpen('/hq/settlements', 'hq', ['finance.invoice.issue'])).toBe(false);
  });
});

describe('a 404 shows "not found" (data model 4.3)', () => {
  it('shows the plain not-found page and no rows when the tenant is out of scope', async () => {
    show(
      '/hq/admissions/exceptions',
      <ExceptionsPage />,
      'p-hq',
      ['admissions.eligibility_exception.decide'],
      't-other',
    );
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(screen.queryByText('APP-SAMPLE-0001')).toBeNull();
  });
});
