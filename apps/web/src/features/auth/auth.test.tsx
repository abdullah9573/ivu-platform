import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TestRouter } from '@/test-utils/test-router';
import { membership, signInAs } from '@/test-utils/session';
import { AuthProvider } from './AuthContext';
import { LoginPage } from './LoginPage';
import { can } from './identity';
import { HQ_OPERATIONS, permissionsFor } from './permissions';
import { canOpen, homeFor, membershipsFor, navFor, PORTALS, safeNext } from './portals';
import { RequireAccess } from './RequireAccess';

function setup(path: string) {
  render(
    <AuthProvider>
      <TestRouter
        initial={path}
        routes={[
          { pattern: '/login', element: <LoginPage /> },
          {
            pattern: '/app',
            element: (
              <RequireAccess portal="student">
                <h1>Student home</h1>
              </RequireAccess>
            ),
          },
          {
            pattern: '/staff/release',
            element: (
              <RequireAccess portal="staff">
                <h1>Grade release</h1>
              </RequireAccess>
            ),
          },
          {
            pattern: '/staff',
            element: (
              <RequireAccess portal="staff">
                <h1>Staff home</h1>
              </RequireAccess>
            ),
          },
        ]}
      />
    </AuthProvider>,
  );
}

async function signIn(email: string) {
  await userEvent.type(await screen.findByLabelText('University email'), email);
  await userEvent.type(screen.getByLabelText('Password'), 'longenough1');
  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
}

describe('auth and permission routes', () => {
  beforeEach(() => sessionStorage.clear());

  it('sends a signed-out visitor to login', async () => {
    setup('/app');
    expect(await screen.findByRole('heading', { name: 'Welcome back' })).toBeInTheDocument();
  });

  it('signs a student in and returns them to the page they wanted', async () => {
    setup('/login?next=/app');
    await signIn('student@example.com');
    expect(await screen.findByRole('heading', { name: 'Student home' })).toBeInTheDocument();
  });

  it('asks for a second step before letting staff in', async () => {
    setup('/login?next=/staff');
    await signIn('staff@example.com');
    expect(await screen.findByRole('heading', { name: 'Check it is you' })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('6-digit code'), '123456');
    await userEvent.click(screen.getByRole('button', { name: 'Confirm code' }));
    expect(await screen.findByRole('heading', { name: 'Staff home' })).toBeInTheDocument();
  });

  it('TEN-03: shows a clear no-access page without the permission', async () => {
    signInAs('student');
    setup('/staff');
    expect(
      await screen.findByRole('heading', { name: 'You do not have access to this page' }),
    ).toBeInTheDocument();
  });

  it('opens a portal from the prototype chips in mock mode', async () => {
    setup('/login?next=/app');
    await userEvent.click(await screen.findByRole('button', { name: 'Student' }));
    expect(await screen.findByRole('heading', { name: 'Student home' })).toBeInTheDocument();
  });

  it('says what to do after a wrong sign-in', async () => {
    setup('/login');
    await signIn('nobody@example.com');
    expect(await screen.findByText(/do not match/)).toBeInTheDocument();
  });

  it('SEC-05: only follows next links the person may open', () => {
    const student = signInAs('student');
    expect(safeNext('//evil.example', student)).toBe('/app');
    expect(safeNext('/staff/finance', student)).toBe('/app');
    expect(safeNext('/app/../staff/finance', student)).toBe('/app');
    expect(safeNext('/app/grades', student)).toBe('/app/grades');
  });

  it('FMS-09: builds the menu and the landing page from permissions', () => {
    const finance = signInAs('staff', { permissions: ['finance.refund.request'] });
    expect(navFor('staff', ['finance.refund.request']).map((n) => n.label)).toEqual([
      'Home',
      'Finance',
      'Help and support',
    ]);
    // The office menu's first page, which is in the person's side menu.
    expect(safeNext(null, finance)).toBe('/staff/finance');
    expect(safeNext('/staff/release', finance)).toBe('/staff/finance');
    expect(safeNext('/staff/finance', finance)).toBe('/staff/finance');
  });

  it('CMS-ADM-02: sends an applicant back to the application they were on', () => {
    const me = signInAs('student', { permissions: ['admissions.application.write_own'] });
    expect(safeNext('/apply/bsc-cs', me)).toBe('/apply/bsc-cs');
    expect(homeFor(me)).toBe('/application-status');
  });

  it('CMS-ADM-04: brings an applicant back to registering, an offer or an appeal, never elsewhere', () => {
    const me = signInAs('student', { permissions: ['admissions.application.write_own'] });
    expect(safeNext('/register?next=/apply/bsc-cs', me)).toBe('/register?next=/apply/bsc-cs');
    expect(safeNext('/offer/a-1', me)).toBe('/offer/a-1');
    expect(safeNext('/appeal/a-1', me)).toBe('/appeal/a-1');
    expect(safeNext('/registerx', me)).toBe('/application-status');
    const other = signInAs('student', { permissions: [] });
    expect(safeNext('/appeal/a-1', other)).toBe('/');
  });

  it('TEN-02: counts a permission only in the tenant that granted it', () => {
    const me = signInAs('franchise', {
      memberships: [
        membership('franchise', ['admissions.lead.manage'], 't-a'),
        // A code with a menu item of its own in the centre portal (07 design menu).
        membership('franchise', ['franchise.audit.respond'], 't-b'),
      ],
    });
    expect(can(me, 'admissions.lead.manage', 't-a')).toBe(true);
    expect(can(me, 'admissions.lead.manage', 't-b')).toBe(false);
    expect(membershipsFor('franchise', me)).toHaveLength(2);
    expect(membershipsFor('staff', me)).toHaveLength(0);
  });

  it('FMS-09: refuses a page inside the portal that the person has no permission for', async () => {
    signInAs('staff', { permissions: ['finance.refund.request'] });
    setup('/staff/release');
    expect(
      await screen.findByRole('heading', { name: 'You do not have access to this page' }),
    ).toBeInTheDocument();
  });
});

describe('deny by default in the student, staff and HQ portals (ASVS V4.1.3)', () => {
  // Every code a staff or HQ menu item, page rule or page needs, so only the missing rule refuses.
  const everyCode = (portal: 'student' | 'staff' | 'hq') => [
    ...new Set(
      [...PORTALS[portal].nav, ...(PORTALS[portal].pages ?? [])].flatMap((n) =>
        typeof n.needs === 'string' ? [n.needs] : [...n.needs],
      ),
    ),
  ];

  it.each(['student', 'staff', 'hq'] as const)(
    '%s: refuses a page with no menu item or page rule, even with every code',
    (portal) => {
      const base = PORTALS[portal].base;
      const all = everyCode(portal);
      expect(canOpen(`${base}/unlisted-page`, portal, all)).toBe(false);
      expect(canOpen(`${base}/search/extra`, portal, all)).toBe(false);
      expect(canOpen(`${base}/notificationsx`, portal, all)).toBe(false);
    },
  );

  it.each(['staff', 'hq'] as const)(
    '%s: keeps its own search, help and notifications open to any member',
    (portal) => {
      const base = PORTALS[portal].base;
      const one = portal === 'staff' ? ['finance.refund.request'] : ['franchise.agreement.approve'];
      for (const page of ['search', 'help', 'notifications']) {
        expect(canOpen(`${base}/${page}`, portal, one)).toBe(true);
      }
    },
  );

  it('opens every built student page, and its search and notifications, to a student', () => {
    const student = everyCode('student');
    for (const page of [
      '/app',
      '/app/timetable',
      '/app/courses',
      '/app/courses/c1/lessons/l1',
      '/app/courses/library',
      '/app/tutor',
      '/app/assignments',
      '/app/grades',
      '/app/fees/inv1',
      '/app/fees/return',
      '/app/help',
      '/app/requests',
      '/app/enrolment',
      '/app/holds',
      '/app/profile',
      '/app/programme',
      '/app/search',
      '/app/notifications',
    ]) {
      expect(canOpen(page, 'student', student), page).toBe(true);
    }
  });

  it('still opens every built staff and HQ page for a person who holds its code', () => {
    const staff = everyCode('staff');
    for (const page of [
      '/staff',
      '/staff/moderation/m1',
      '/staff/appeals/a1',
      '/staff/release',
      '/staff/records/r1',
      '/staff/finance',
      '/staff/support',
      '/staff/courses',
      '/staff/awards',
      '/staff/curriculum',
      '/staff/applications',
      '/staff/website',
    ]) {
      expect(canOpen(page, 'staff', staff), page).toBe(true);
    }
    const hq = [...permissionsFor('hq'), ...HQ_OPERATIONS, ...everyCode('hq')];
    for (const page of [
      '/hq',
      '/hq/territories',
      '/hq/applications/fa1',
      '/hq/contracts/c1',
      '/hq/authorizations',
      '/hq/settlements',
      '/hq/quality',
      '/hq/brand',
      '/hq/security',
      '/hq/people/grants',
      '/hq/admissions/duplicates',
      '/hq/catalog',
      '/hq/finance/reconciliation',
    ]) {
      expect(canOpen(page, 'hq', hq), page).toBe(true);
    }
  });
});

describe('the HQ network admin (screen plan HQ-02, decision log 2026-12-26)', () => {
  it('opens the HQ portal on Territories with its catalog codes', () => {
    const codes = ['core.tenant.create', 'core.tenant.read', 'core.tenant.offboard'];
    expect(navFor('hq', codes).map((n) => n.label)).toEqual(['Territories']);
    expect(canOpen('/hq/territories', 'hq', codes)).toBe(true);
  });

  it('gives a person with only core.tenant.read no Territories item', () => {
    expect(navFor('hq', ['core.tenant.read']).map((n) => n.label)).not.toContain('Territories');
  });
});
