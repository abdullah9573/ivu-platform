import { readFileSync } from 'node:fs';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { AuthProvider } from '@/features/auth/AuthContext';
import { PERMISSIONS } from '@/features/auth/permissions';
import { canOpen, membershipsFor, navFor, needsOf, PORTALS } from '@/features/auth/portals';
import { RequireAccess } from '@/features/auth/RequireAccess';
import { SAMPLE_DATA_TITLE, actionsLocked } from '@/features/later-phase/laterPhase';
import { PAGES } from '@/features/portals/resources';
import { api, ApiError } from '@/lib/api';
import { mockApi, resetMockStore } from '@/mocks/server';
import { violations } from '@/test-utils/axe';
import { screenPrimaryButtons } from '@/test-utils/designRules';
import { membership, signInAs } from '@/test-utils/session';
import { TestRouter } from '@/test-utils/test-router';
import { ApplicationDetailPage } from './ApplicationDetailPage';
import { ApplicationsPage } from './ApplicationsPage';
import { FranchiseDashboardPage } from './DashboardPage';
import { CentrePage } from './CentrePage';
import { CompliancePage } from './CompliancePage';
import { LeadsPage } from './LeadsPage';
import { StaffPage } from './StaffPage';
import { useWriteKey } from './ui';

/** The franchise codes of the backend role catalog (apps/api/refdata/role-catalog.json). */
const catalog = JSON.parse(
  readFileSync(
    path.resolve(import.meta.dirname, '../../../../api/refdata/role-catalog.json'),
    'utf8',
  ),
) as {
  permissions: { code: string }[];
  roles: { code: string; scopeLevel: string; permissions: string[] }[];
};
const role = (code: string) => catalog.roles.find((r) => r.code === code)?.permissions ?? [];
const COUNSELLOR = role('counsellor');
const FRANCHISE_ADMIN = role('franchise_admin');

function show(
  url: string,
  element: ReactNode,
  {
    permissions,
    pattern = url,
    personId = 'p-franchise',
    tenants,
  }: { permissions?: string[]; pattern?: string; personId?: string; tenants?: string[] } = {},
) {
  signInAs('franchise', {
    personId,
    permissions,
    memberships: tenants?.map((t) => membership('franchise', permissions, t)),
  });
  return render(
    <AuthProvider>
      <QueryClientProvider client={new QueryClient()}>
        <TestRouter initial={url} routes={[{ pattern, element }]} />
      </QueryClientProvider>
    </AuthProvider>,
  );
}

const guarded = (element: ReactNode) => <RequireAccess portal="franchise">{element}</RequireAccess>;
const rowOf = async (text: string) => (await screen.findByText(text)).closest('tr') as HTMLElement;

beforeEach(() => {
  resetMockStore();
  sessionStorage.clear();
});

describe('franchise portal: what /v1/me permits (Decisions 22)', () => {
  it('every pilot code the franchise screens check exists in the role catalog', () => {
    const codes = new Set(catalog.permissions.map((p) => p.code));
    for (const code of [
      'franchise.dashboard.read',
      'admissions.lead.manage',
      'admissions.application.review',
      'core.membership.manage',
    ])
      expect(codes.has(code)).toBe(true);
  });

  it('a counsellor sees leads and applications only (catalog role counsellor)', () => {
    expect(navFor('franchise', COUNSELLOR).map((n) => n.label)).toEqual(['Leads and students']);
  });

  it('a franchise administrator sees the dashboard, staff and the later-phase pages it will use (catalog role franchise_admin)', () => {
    // Support cases and Compliance open read-only by the later-phase read codes of task 64
    // (Decisions 22); their actions stay locked.
    expect(navFor('franchise', FRANCHISE_ADMIN).map((n) => n.label)).toEqual([
      'Dashboard',
      'Staff',
      'Support cases',
      'Compliance',
    ]);
  });

  it('a centre manager gets the learning centres menu item and so the portal (catalog role centre_manager)', () => {
    const codes = role('centre_manager');
    expect(navFor('franchise', codes).map((n) => n.label)).toEqual([
      'Centre and rooms',
      // The later-phase read code of task 64 (OPS-09 local support).
      'Support cases',
    ]);
    const me = {
      personId: 'p-centre',
      displayName: 'Example Centre Manager',
      memberships: [membership('franchise', codes, 't-franchise')],
    };
    expect(membershipsFor('franchise', me)).toHaveLength(1);
    expect(canOpen('/franchise/centres', 'franchise', codes)).toBe(true);
    expect(canOpen('/franchise/leads', 'franchise', codes)).toBe(false);
  });

  it('every catalog role that holds a franchise page code gets one to seven menu items', () => {
    const pageCodes = new Set<string>([
      ...PORTALS.franchise.nav.flatMap(needsOf),
      ...(PORTALS.franchise.pages ?? []).flatMap(needsOf),
    ]);
    // Franchise and centre roles only. The franchise finance roles hold no franchise menu code, only
    // the settlements page code, so they get no franchise portal until their screens exist.
    const laterScreens = new Set(['finance_officer', 'finance_approver']);
    const roles = catalog.roles.filter(
      (r) =>
        (r.scopeLevel === 'franchise' || r.scopeLevel === 'centre') &&
        !laterScreens.has(r.code) &&
        r.permissions.some((c) => pageCodes.has(c)),
    );
    expect(roles.length).toBeGreaterThan(0);
    for (const r of roles) {
      const menu = navFor('franchise', r.permissions);
      expect(menu.length, r.code).toBeGreaterThan(0);
      expect(menu.length, r.code).toBeLessThanOrEqual(7);
    }
  });

  it('each page needs its own code, also the pages below it and pages with no menu item', () => {
    const leadsOnly = ['admissions.lead.manage'];
    expect(canOpen('/franchise/leads', 'franchise', leadsOnly)).toBe(true);
    expect(canOpen('/franchise/applications', 'franchise', leadsOnly)).toBe(false);
    expect(canOpen('/franchise/applications/app-1001', 'franchise', leadsOnly)).toBe(false);
    expect(canOpen('/franchise/staff', 'franchise', leadsOnly)).toBe(false);
    expect(canOpen('/franchise', 'franchise', leadsOnly)).toBe(false);
    expect(canOpen('/franchise/centres', 'franchise', leadsOnly)).toBe(false);
    expect(canOpen('/franchise/centres/brand-assets', 'franchise', leadsOnly)).toBe(false);
    expect(
      canOpen('/franchise/centres', 'franchise', [...leadsOnly, 'franchise.room.manage']),
    ).toBe(true);
    // Quality and audits has no menu item but keeps its own code.
    expect(canOpen('/franchise/quality', 'franchise', leadsOnly)).toBe(false);
    expect(
      canOpen('/franchise/quality', 'franchise', [...leadsOnly, 'franchise.audit.respond']),
    ).toBe(true);
  });

  it('denies by default a franchise page with no rule, but keeps search open (ASVS V4.1.3)', () => {
    const all = [...PERMISSIONS.franchise];
    expect(canOpen('/franchise/unknown-page', 'franchise', all)).toBe(false);
    expect(canOpen('/franchise/search', 'franchise', ['admissions.lead.manage'])).toBe(true);
    for (const page of Object.keys(PAGES).filter((p) => p.startsWith('/franchise/')))
      expect(canOpen(page, 'franchise', ['admissions.lead.manage'])).toBe(false);
  });

  it('keeps seven designed menu items at most, any other area in the second section', () => {
    expect(PORTALS.franchise.nav.filter((n) => !n.section).length).toBeLessThanOrEqual(7);
  });

  it('a page without its permission shows no access and loads nothing', async () => {
    const spy = vi.spyOn(mockApi, 'franchiseApplications');
    show('/franchise/applications', guarded(<ApplicationsPage />), {
      permissions: ['admissions.lead.manage'],
    });
    expect(
      await screen.findByRole('heading', { name: 'You do not have access to this page' }),
    ).toBeInTheDocument();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('the same page opens with its permission', async () => {
    show('/franchise/applications', guarded(<ApplicationsPage />), { permissions: COUNSELLOR });
    expect(await screen.findByRole('link', { name: 'Example Applicant A' })).toBeInTheDocument();
  });

  it('the API refuses a franchise call without the permission, whatever the screen shows', async () => {
    const viewer = {
      personId: 'p-x',
      displayName: 'Example Person',
      tenantId: 't-franchise',
      permissions: ['admissions.lead.manage'],
    };
    await expect(api.franchiseApplications(viewer)).rejects.toMatchObject({ status: 403 });
    await expect(api.staffMemberships(viewer)).rejects.toMatchObject({ status: 403 });
  });

  it('shows no action the server did not allow', async () => {
    show('/franchise/applications/app-1004', <ApplicationDetailPage />, {
      pattern: '/franchise/applications/:id',
      permissions: COUNSELLOR,
    });
    expect(await screen.findByRole('heading', { name: 'Example Applicant D' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Withdraw offer' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Make an offer' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check document' })).not.toBeInTheDocument();
  });
});

describe('franchise portal: tenant walls (TEN-01, OPS-01)', () => {
  it("a 404 from the API shows 'not found', also for another franchise's application", async () => {
    show('/franchise/applications/app-2001', <ApplicationDetailPage />, {
      pattern: '/franchise/applications/:id',
      permissions: COUNSELLOR,
    });
    expect(await screen.findByRole('heading', { name: 'Not found' })).toBeInTheDocument();
    expect(screen.queryByText('Example Applicant Other')).not.toBeInTheDocument();
  });

  it('an unknown application shows "not found"', async () => {
    show('/franchise/applications/none', <ApplicationDetailPage />, {
      pattern: '/franchise/applications/:id',
      permissions: COUNSELLOR,
    });
    expect(await screen.findByRole('heading', { name: 'Not found' })).toBeInTheDocument();
  });

  it('two franchises see only their own leads: the tenant comes from the session', async () => {
    const first = show('/franchise/leads', <LeadsPage />, { permissions: COUNSELLOR });
    expect((await screen.findAllByText('Example Lead A')).length).toBeGreaterThan(0);
    expect(screen.queryByText('Example Lead Other')).not.toBeInTheDocument();
    first.unmount();
    show('/franchise/leads', <LeadsPage />, {
      permissions: COUNSELLOR,
      tenants: ['t-franchise-b'],
    });
    expect((await screen.findAllByText('Example Lead Other')).length).toBeGreaterThan(0);
    expect(screen.queryByText('Example Lead A')).not.toBeInTheDocument();
  });

  it('two franchises see only their own dashboard figures', async () => {
    show('/franchise', <FranchiseDashboardPage laterPhase={false} />, {
      permissions: FRANCHISE_ADMIN,
      tenants: ['t-franchise-b'],
    });
    expect(await screen.findByText('Example Territory South, exclusive')).toBeInTheDocument();
    expect(screen.queryByText('Example Territory North, not exclusive')).not.toBeInTheDocument();
  });

  it('sends nothing without a tenant in the session', async () => {
    const viewer = { personId: 'p', displayName: 'P', tenantId: '', permissions: COUNSELLOR };
    await expect(api.leads(viewer)).rejects.toMatchObject({ status: 404 });
  });
});

describe('franchise portal: leads and duplicate flags (OPS-02)', () => {
  it('flags a duplicate without showing the other franchise or its record', async () => {
    show('/franchise/leads', <LeadsPage />, { permissions: COUNSELLOR });
    await userEvent.click(await screen.findByRole('button', { name: 'Example Lead C' }));
    const panel = screen.getByRole('complementary', { name: 'Selected lead' });
    await userEvent.click(within(panel).getByRole('button', { name: 'Check for duplicates' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Check for duplicates' }));
    expect(await screen.findByText('Possible duplicate. IVU HQ will decide.')).toBeInTheDocument();
    const after = (await screen.findByRole('button', { name: 'Example Lead C' })).closest(
      'tr',
    ) as HTMLElement;
    expect(await within(after).findByText('Qualified')).toBeInTheDocument();
    expect(
      await screen.findByText('This person may also be a lead elsewhere.'),
    ).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Example Lead Other|t-franchise-b/);
  });

  it('records first-contact method when marking a lead as contacted', async () => {
    show('/franchise/leads', <LeadsPage />, { permissions: COUNSELLOR });
    await userEvent.click(await screen.findByRole('button', { name: 'Example Lead A' }));
    const panel = screen.getByRole('complementary', { name: 'Selected lead' });
    await userEvent.click(within(panel).getByRole('button', { name: 'Mark contacted' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.selectOptions(
      within(dialog).getByLabelText('How you first contacted them'),
      'Phone call',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Mark contacted' }));
    expect(await screen.findByText('Lead marked as contacted.')).toBeInTheDocument();
  });

  it('says plainly when no duplicate is found', async () => {
    show('/franchise/leads', <LeadsPage />, { permissions: COUNSELLOR });
    await userEvent.click(await screen.findByRole('button', { name: 'Example Lead B' }));
    const panel = screen.getByRole('complementary', { name: 'Selected lead' });
    await userEvent.click(within(panel).getByRole('button', { name: 'Check for duplicates' }));
    await userEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', {
        name: 'Check for duplicates',
      }),
    );
    expect(await screen.findByText('No duplicate found.')).toBeInTheDocument();
  });

  it("adds a lead only with the person's consent", async () => {
    show('/franchise/leads', <LeadsPage />, { permissions: COUNSELLOR });
    await userEvent.click(await screen.findByRole('button', { name: 'Add a lead' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Given name'), 'Example');
    await userEvent.type(within(dialog).getByLabelText('Family name'), 'Newlead');
    await userEvent.type(within(dialog).getByLabelText('Email'), 'new.lead@example.com');
    await within(dialog).findByRole('option', { name: 'BSc Computer Science' });
    await userEvent.selectOptions(
      within(dialog).getByLabelText('Programme'),
      'BSc Computer Science',
    );
    await userEvent.selectOptions(
      within(dialog).getByLabelText('Where they heard of us'),
      'Website',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add lead' }));
    expect(
      within(dialog).getByText('Ask the person for consent first. Without it, do not add them.'),
    ).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('checkbox'));
    await userEvent.selectOptions(
      within(dialog).getByLabelText('How they agreed'),
      'They said yes on a recorded call',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add lead' }));
    expect(await screen.findByText('Example Newlead')).toBeInTheDocument();
  });

  it('the API refuses a lead without consent to the current notice', async () => {
    const viewer = {
      personId: 'p',
      displayName: 'P',
      tenantId: 't-franchise',
      permissions: COUNSELLOR,
    };
    await expect(
      api.createLead(
        viewer,
        {
          givenName: 'A',
          familyName: 'B',
          email: 'a@example.com',
          catalogEntryId: '00000000-0000-4000-8000-000000000ce2',
          campaignSource: 'website',
          consent: { noticeVersionId: 'old', method: 'paper' },
        },
        'k1',
      ),
    ).rejects.toMatchObject({ status: 422 });
  });
});

describe('franchise portal: application review, eligibility and offers (OPS-03, Q-16)', () => {
  const detail = (id: string) =>
    show(`/franchise/applications/${id}`, <ApplicationDetailPage />, {
      pattern: '/franchise/applications/:id',
      permissions: COUNSELLOR,
    });

  it('never offers a local override of "not eligible": only a request to headquarters', async () => {
    detail('app-1003');
    expect(await screen.findByText('You cannot override this result.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Make an offer' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /eligible/i })).not.toBeInTheDocument();
    await userEvent.click(
      screen.getAllByRole('button', {
        name: 'Ask headquarters for an exception',
      })[0] as HTMLElement,
    );
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send request' }));
    expect(
      within(dialog).getByText('Write at least one full sentence, 20 characters or more.'),
    ).toBeInTheDocument();
    await userEvent.type(
      within(dialog).getByLabelText('Why should headquarters consider this applicant?'),
      'Strong work experience in software development.',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send request' }));
    expect(await screen.findByText('Exception request sent to headquarters.')).toBeInTheDocument();
    expect(
      await screen.findByText('Waiting for headquarters to decide the exception'),
    ).toBeInTheDocument();
  });

  it('checks a document, then makes a conditional offer', async () => {
    detail('app-1001');
    expect(await screen.findByRole('heading', { name: 'Example Applicant A' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Make an offer' })).not.toBeInTheDocument();
    const row = await rowOf('id-example.pdf');
    await userEvent.click(within(row).getByRole('button', { name: 'Check document' }));
    let dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByLabelText(/Checked in a video call/));
    await userEvent.click(within(dialog).getByLabelText('It matches the application'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save check' }));
    expect(await screen.findByText('Document check recorded.')).toBeInTheDocument();

    await userEvent.click(
      screen.getAllByRole('button', { name: 'Make an offer' })[0] as HTMLElement,
    );
    dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByLabelText(/Conditional/));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send offer' }));
    expect(
      within(dialog).getByText('Write at least one condition, one per line.'),
    ).toBeInTheDocument();
    await userEvent.type(
      within(dialog).getByLabelText('Conditions, one per line'),
      'Send an English test result',
    );
    await userEvent.type(within(dialog).getByLabelText('Reply by'), '2099-01-31');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send offer' }));
    expect(await screen.findByText(/Offer sent\./)).toBeInTheDocument();
    expect(screen.getByText('Send an English test result')).toBeInTheDocument();
  });

  it('holds the offer while a foreign qualification waits for equivalence (CMS-ADM-06)', async () => {
    detail('app-1005');
    expect(
      await screen.findByText('Waiting for the equivalence check at headquarters'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Make an offer' })).not.toBeInTheDocument();
  });

  it('the API refuses an offer to an applicant who is not eligible', async () => {
    const viewer = {
      personId: 'p',
      displayName: 'P',
      tenantId: 't-franchise',
      permissions: COUNSELLOR,
    };
    await expect(
      api.applicationCommand(
        viewer,
        'app-1003',
        { command: 'make-offer', kind: 'unconditional', conditions: [], replyBy: '2099-01-01' },
        'k2',
      ),
    ).rejects.toMatchObject({ status: 409 });
  });
});

describe('franchise portal: staff invitations (OPS-05, task 3 contract)', () => {
  it('invites a person by email and can revoke the invitation', async () => {
    show('/franchise/staff', <StaffPage />, { permissions: FRANCHISE_ADMIN });
    await userEvent.click(await screen.findByRole('button', { name: 'Add a person' }));
    let dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send invitation' }));
    expect(
      within(dialog).getByText('Enter an email address, like name@example.com.'),
    ).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText('Email'), 'new.staff@example.com');
    await userEvent.type(within(dialog).getByLabelText('Job title (optional)'), 'Counsellor');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send invitation' }));
    dialog = await screen.findByRole('dialog', { name: 'Invitation created' });
    expect(within(dialog).getByText(/We emailed the invitation/)).toBeInTheDocument();
    expect(dialog.querySelector('code')).toBeNull();
    // CEN-05: revoke it at once if it went to the wrong person.
    await userEvent.click(within(dialog).getByRole('button', { name: 'Revoke this invitation' }));
    dialog = await screen.findByRole('dialog', { name: 'Invitation revoked' });
    expect(within(dialog).getByText(/no longer works/)).toBeInTheDocument();
  });

  it("ends another person's access with a reason, never the caller's own", async () => {
    show('/franchise/staff', <StaffPage />, { permissions: FRANCHISE_ADMIN });
    const own = await rowOf('Franchise owner');
    expect(within(own).queryByRole('button', { name: 'Remove access' })).not.toBeInTheDocument();
    const other = (await screen.findAllByText('Counsellor'))[0]?.closest('tr') as HTMLElement;
    await userEvent.click(within(other).getByRole('button', { name: 'Remove access' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove access' }));
    expect(within(dialog).getByText('Choose a reason.')).toBeInTheDocument();
    await userEvent.selectOptions(within(dialog).getByLabelText('Reason'), 'contract_ended');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove access' }));
    expect(
      await screen.findByText('Access removed. They are signed out everywhere.'),
    ).toBeInTheDocument();
  });
});

describe('franchise portal: staff names (OPS-05, owner decision 2026-12-21)', () => {
  it('shows each person by name, as screen design 07 page 11', async () => {
    show('/franchise/staff', <StaffPage />, { permissions: FRANCHISE_ADMIN });
    const row = await rowOf('Example Counsellor');
    expect(within(row).getByText('Counsellor')).toBeInTheDocument();
    expect(screen.queryByText('Example Other Counsellor')).not.toBeInTheDocument();
  });
});

describe('franchise portal: staff status (OPS-05, Design principle 5)', () => {
  it('shows a suspended membership as a word, not as active', async () => {
    show('/franchise/staff', <StaffPage />, { permissions: FRANCHISE_ADMIN });
    const row = await rowOf('Support staff');
    expect(within(row).getByText('Suspended')).toBeInTheDocument();
    expect(within(row).queryByText('Active')).not.toBeInTheDocument();
  });
});

describe('franchise portal: dashboard (OPS-01)', () => {
  it('shows the funnel and money from the API, and no sample figures outside mock mode', async () => {
    show('/franchise', <FranchiseDashboardPage laterPhase={false} />, {
      permissions: FRANCHISE_ADMIN,
    });
    expect(await screen.findByText('Students this month')).toBeInTheDocument();
    expect(screen.getByText('AED 154,200')).toBeInTheDocument();
    expect(screen.getByText('Tuition invoiced')).toBeInTheDocument();
    expect(screen.getByText('AED 185,000')).toBeInTheDocument();
    expect(screen.getByText('Refunds')).toBeInTheDocument();
    expect(screen.getByText('Active · contract to Jun 2028')).toBeInTheDocument();
    expect(screen.getByText('Example Territory North, not exclusive')).toBeInTheDocument();
    expect(screen.queryByText(SAMPLE_DATA_TITLE)).not.toBeInTheDocument();
    expect(screen.queryByText('Royalty due')).not.toBeInTheDocument();
    expect(screen.getByText(/Centre bookings and rooms/)).toBeInTheDocument();
  });

  it('in mock mode shows no later-phase figure without its own permission', async () => {
    const withoutSettlements = FRANCHISE_ADMIN.filter((c) => c !== 'finance.settlement.read');
    show('/franchise', <FranchiseDashboardPage laterPhase />, { permissions: withoutSettlements });
    expect(await screen.findByText('Students this month')).toBeInTheDocument();
    expect(screen.queryByText(SAMPLE_DATA_TITLE)).not.toBeInTheDocument();
    expect(screen.queryByText('Your share, before tax')).not.toBeInTheDocument();
    expect(screen.queryByText('Open day for applicants')).not.toBeInTheDocument();
  });

  it('in mock mode keeps later-phase figures apart, under the sample-data banner', async () => {
    show('/franchise', <FranchiseDashboardPage laterPhase />, {
      permissions: [...FRANCHISE_ADMIN, 'finance.settlement.read'],
    });
    const banner = await screen.findByText(SAMPLE_DATA_TITLE);
    const group = banner.closest('section') as HTMLElement;
    expect(within(group).getByText('Your share, before tax')).toBeInTheDocument();
    expect(within(group).getByRole('button', { name: 'Pay royalty' })).toBeDisabled();
    expect(within(group).getByRole('link', { name: 'All statements' })).toBeInTheDocument();
    // Centre events need the centre code, which this person does not hold.
    expect(screen.queryByText('Open day for applicants')).not.toBeInTheDocument();
  });
});

describe('franchise portal: later-phase pages are read-only (Decisions 22, 23)', () => {
  it('locks the actions of a later-phase franchise page', async () => {
    expect(actionsLocked('/franchise/quality')).toBe(true);
    expect(actionsLocked('/franchise/centres/brand-assets')).toBe(true);
    expect(actionsLocked('/franchise/quality/safeguarding')).toBe(false);
    expect(actionsLocked('/franchise/leads')).toBe(false);
    show('/franchise/quality', <CompliancePage />, {
      permissions: [...PERMISSIONS.franchise],
    });
    expect(
      await screen.findByRole('heading', { name: 'Compliance and contract' }),
    ).toBeInTheDocument();
    const uploads = screen.getAllByRole('button', { name: 'Upload' });
    expect(uploads.length).toBeGreaterThan(0);
    for (const b of uploads) expect(b).toBeDisabled();
    await userEvent.click(uploads[0] as HTMLElement);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    // The safeguarding report form (SAF-01) stays reachable from compliance.
    expect(screen.getByRole('link', { name: 'Report a safeguarding concern' })).toBeInTheDocument();
  });

  it('centre and rooms: adding rooms and bookings is locked', async () => {
    show('/franchise/centres', <CentrePage />, { permissions: role('centre_manager') });
    expect(await screen.findByRole('heading', { name: 'Centre and rooms' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add a room' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'New booking' })).toBeDisabled();
  });

  it('leads: the design actions not built yet are locked', async () => {
    show('/franchise/leads', <LeadsPage />, { permissions: COUNSELLOR });
    const panel = await screen.findByRole('complementary', { name: 'Selected lead' });
    for (const name of ['Send application link', 'Book a visit', 'Add a note'])
      expect(within(panel).getByRole('button', { name })).toBeDisabled();
  });

  it('leads and students: the applications tab shows only with its own code', async () => {
    show('/franchise/leads', <LeadsPage />, { permissions: ['admissions.lead.manage'] });
    expect(await screen.findByRole('tab', { name: /^Leads/ })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /^Applications/ })).not.toBeInTheDocument();
  });

  it('the mock API refuses a later-phase command too', async () => {
    const viewer = {
      personId: 'p',
      displayName: 'P',
      tenantId: 't-franchise',
      permissions: [...PERMISSIONS.franchise],
    };
    await expect(
      api.runAction(
        'franchise/audit-findings',
        'au1',
        'send-fix',
        { reason: 'x'.repeat(30) },
        viewer,
        'k3',
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('franchise portal: HQ keeps curriculum, grades and awards (FMS-09, OPS-06)', () => {
  it('no franchise code or menu item can change curriculum, grades or awards', () => {
    // Opening an exam session is facilitation (OPS-08); no code may write grades, rubrics,
    // moderation, curriculum or awards.
    for (const code of PERMISSIONS.franchise)
      expect(code).not.toMatch(
        /^(curriculum|credentials)\.|^assessment\.(grade|moderation|rubric|appeal)\./,
      );
    for (const item of PORTALS.franchise.nav)
      expect(item.label).not.toMatch(/grade|curriculum|award|qualification/i);
  });
});

describe('franchise portal: design and accessibility', () => {
  const pages: [string, string, string, ReactNode, string[], string][] = [
    [
      'dashboard',
      '/franchise',
      '/franchise',
      <FranchiseDashboardPage key="d" />,
      FRANCHISE_ADMIN,
      'Students this month',
    ],
    [
      'leads',
      '/franchise/leads',
      '/franchise/leads',
      <LeadsPage key="l" />,
      COUNSELLOR,
      'Example Lead A',
    ],
    [
      'applications',
      '/franchise/applications',
      '/franchise/applications',
      <ApplicationsPage key="a" />,
      COUNSELLOR,
      'Example Applicant A',
    ],
    [
      'application',
      '/franchise/applications/app-1001',
      '/franchise/applications/:id',
      <ApplicationDetailPage key="x" />,
      COUNSELLOR,
      'Example Applicant A',
    ],
    [
      'staff',
      '/franchise/staff',
      '/franchise/staff',
      <StaffPage key="s" />,
      FRANCHISE_ADMIN,
      'Franchise owner',
    ],
  ];

  it.each(pages)(
    '%s: no automated violations and one primary button at most',
    async (_n, url, pattern, el, permissions, text) => {
      const { container } = show(url, el, { pattern, permissions });
      expect((await screen.findAllByText(text)).length).toBeGreaterThan(0);
      expect(screenPrimaryButtons().length).toBeLessThanOrEqual(1);
      expect(await violations(container)).toEqual([]);
    },
  );
});

describe('franchise portal: retried writes (CMS-FIN-02)', () => {
  it('keeps the key after a network failure and renews it after a refusal', () => {
    const { result } = renderHook(() => useWriteKey());
    const first = result.current[0];
    act(() => result.current[1](new Error('network')));
    expect(result.current[0]).toBe(first);
    act(() => result.current[1](new ApiError(503, 'Try again.')));
    expect(result.current[0]).toBe(first);
    // A 409 may mean the first request is still running; a 429 asks to wait.
    act(() => result.current[1](new ApiError(409, 'In progress.')));
    expect(result.current[0]).toBe(first);
    act(() => result.current[1](new ApiError(429, 'Wait.')));
    expect(result.current[0]).toBe(first);
    act(() => result.current[1](new ApiError(422, 'Fix the form.')));
    expect(result.current[0]).not.toBe(first);
  });
});
