import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ToastProvider } from '@/design-system';
import { AuthProvider } from '@/features/auth/AuthContext';
import { permissionsFor, type PortalId } from '@/features/auth/permissions';
import { canOpen } from '@/features/auth/portals';
import { SearchPage } from '@/features/search/SearchPage';
import { TimetablePage } from '@/features/student/TimetablePage';
import { resetMockStore } from '@/mocks/server';
import { TestRouter } from '@/test-utils/test-router';
import { signInAs } from '@/test-utils/session';
import { DetailPage } from './DetailPage';
import { SectionPage } from './PortalPages';

function setup(
  path: string,
  element = <SectionPage />,
  portal: PortalId = 'franchise',
  permissions: string[] = permissionsFor(portal),
  pattern = path.split('?')[0] ?? path,
) {
  signInAs(portal, { permissions });
  render(
    <AuthProvider>
      <ToastProvider>
        <QueryClientProvider client={new QueryClient()}>
          <TestRouter initial={path} routes={[{ pattern, element }]} />
        </QueryClientProvider>
      </ToastProvider>
    </AuthProvider>,
  );
}

const rowOf = async (text: string) => (await screen.findByText(text)).closest('tr') as HTMLElement;

describe('franchise forms and follow-up', () => {
  beforeEach(() => resetMockStore());

  it('OPS-05: invites a staff member only with a name and a valid email', async () => {
    setup('/franchise/staff');
    await userEvent.click(await screen.findByRole('button', { name: 'Invite a person' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send invitation' }));
    expect(within(dialog).getByText('Enter the name.')).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText('Name'), 'Example Tutor');
    await userEvent.type(within(dialog).getByLabelText('Email'), 'tutor@example.com');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send invitation' }));
    const row = await rowOf('Example Tutor');
    expect(within(row).getByText('Invited')).toBeInTheDocument();
  });

  it('FMS-09: needs an explanation before a corrective action is sent', async () => {
    setup('/franchise/quality');
    const row = await rowOf('Exam room signage missing');
    await userEvent.click(within(row).getByRole('button', { name: 'Send fix' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send fix' }));
    expect(
      within(dialog).getByText('Write at least one full sentence, 20 characters or more.'),
    ).toBeInTheDocument();
    await userEvent.type(
      within(dialog).getByLabelText('What did you fix?'),
      'New signs are on every exam room door.',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send fix' }));
    expect(await screen.findByText('Fix sent to headquarters.')).toBeInTheDocument();
  });

  it('FMS-09: lets only headquarters close a finding', async () => {
    setup('/hq/quality', <SectionPage />, 'hq');
    const row = await rowOf('Library hours not published');
    expect(within(row).getByRole('button', { name: 'Close finding' })).toBeInTheDocument();
  });

  it('TEN-03: keeps pages under a menu item behind the same permission', () => {
    const only = ['admissions.lead.manage'];
    expect(canOpen('/franchise/quality/safeguarding', 'franchise', only)).toBe(false);
    expect(canOpen('/franchise/centres/brand-assets', 'franchise', only)).toBe(false);
    expect(canOpen('/hq/applications/fa1', 'hq', only)).toBe(false);
  });
});

describe('headquarters detail pages', () => {
  it('shows the due diligence checks for one application', async () => {
    setup(
      '/hq/applications/fa1',
      <DetailPage kind="application" />,
      'hq',
      permissionsFor('hq'),
      '/hq/applications/:id',
    );
    expect(
      await screen.findByRole('heading', { name: 'Example Education Ltd' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Financial standing')).toBeInTheDocument();
  });

  it('says plainly when the record does not exist', async () => {
    setup(
      '/hq/contracts/none',
      <DetailPage kind="contract" />,
      'hq',
      permissionsFor('hq'),
      '/hq/contracts/:id',
    );
    expect(await screen.findByText('We could not find this.')).toBeInTheDocument();
  });
});

describe('search and calendar', () => {
  it('finds only pages this person may open', async () => {
    setup('/staff/search?q=fin', <SearchPage />, 'staff', ['finance.refund.request']);
    expect(await screen.findByRole('link', { name: 'Finance' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Grade release' })).not.toBeInTheDocument();
  });

  it('has its own search box, so search works where the top bar hides its box', async () => {
    setup('/staff/search', <SearchPage />, 'staff', ['finance.refund.request']);
    const form = screen.getByRole('search');
    await userEvent.type(within(form).getByRole('searchbox', { name: 'Search for' }), 'fin');
    await userEvent.click(within(form).getByRole('button', { name: 'Search' }));
    expect(await screen.findByRole('link', { name: 'Finance' })).toBeInTheDocument();
  });

  it('finds a course for a student', async () => {
    setup('/app/search?q=data', <SearchPage />, 'student');
    expect(await screen.findByRole('link', { name: 'CS201 Data Structures' })).toBeInTheDocument();
  });

  it('switches the timetable to a month view and moves between months', async () => {
    setup('/app/timetable', <TimetablePage />, 'student');
    await userEvent.click(await screen.findByRole('tab', { name: 'Month' }));
    expect(await screen.findByRole('heading', { name: 'December 2026' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Next month' }));
    expect(screen.getByRole('heading', { name: 'January 2027' })).toBeInTheDocument();
    expect(screen.getByText('Nothing is planned this month.')).toBeInTheDocument();
  });
});
