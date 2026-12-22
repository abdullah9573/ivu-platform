import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TestRouter } from '@/test-utils/test-router';
import { membership, signInAs } from '@/test-utils/session';
import { AuthProvider } from './AuthContext';
import { LoginPage } from './LoginPage';
import { can } from './identity';
import { homeFor, membershipsFor, navFor, safeNext } from './portals';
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
