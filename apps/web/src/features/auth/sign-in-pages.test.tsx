import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockApi } from '@/mocks/server';
import { violations } from '@/test-utils/axe';
import { TestRouter } from '@/test-utils/test-router';
import { NotFoundPage } from '@/features/not-found/NotFoundPage';
import { AuthCallbackPage } from './AuthCallbackPage';
import { AuthProvider } from './AuthContext';
import { LoginPage } from './LoginPage';
import type { OidcSession } from './oidc';

// These are the live pages: Keycloak, not the preview form.
vi.mock('@/lib/mode', () => ({ USE_MOCKS: false }));

const fakeSession = (overrides: Partial<OidcSession> = {}): OidcSession => ({
  signIn: vi.fn(async () => undefined),
  completeSignIn: vi.fn(async () => '/app/grades'),
  accessToken: vi.fn(async () => 'FAKE-ACCESS-1'),
  signedInWith: vi.fn(() => 'applicant' as const),
  stepUp: vi.fn(async () => undefined),
  signOut: vi.fn(async () => undefined),
  forget: vi.fn(),
  ...overrides,
});

function setup(path: string, session: OidcSession | null) {
  return render(
    <AuthProvider session={session}>
      <TestRouter
        initial={path}
        routes={[
          { pattern: '/login', element: <LoginPage /> },
          { pattern: '/applicant/auth/callback', element: <AuthCallbackPage kind="applicant" /> },
          { pattern: '/app/grades', element: <h1>Grades</h1> },
          { pattern: '/nowhere', element: <NotFoundPage /> },
        ]}
      />
    </AuthProvider>,
  );
}

describe('the sign-in pages (task 37)', () => {
  beforeEach(() => sessionStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it('keeps the Design layout and never asks for the password in the app', async () => {
    const session = fakeSession();
    const { container } = setup('/login?next=/app/grades', session);
    expect(await screen.findByRole('heading', { name: 'Welcome back' })).toBeInTheDocument();
    expect(
      screen.getByText('Your classes, your tutor and your records, in one calm place.'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Language')).toBeInTheDocument();
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('University email')).not.toBeInTheDocument();
    // The prototype chips are for mock mode only.
    expect(screen.queryByText('Prototype only: open a portal')).not.toBeInTheDocument();
    expect(await violations(container)).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(session.signIn).toHaveBeenCalledWith('applicant', { returnTo: '/app/grades' });
  });

  it('signs staff in through the staff client, from a staff page or through SSO', async () => {
    const session = fakeSession();
    setup('/login?next=/staff/release', session);
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
    expect(session.signIn).toHaveBeenCalledWith('staff', { returnTo: '/staff/release' });
  });

  it('lets staff arriving with no page in mind reach the staff client from the first screen', async () => {
    const session = fakeSession();
    setup('/login', session);
    const sso = await screen.findByRole('button', { name: 'Sign in with my organisation (SSO)' });
    expect(sso).toHaveAccessibleDescription(
      'Staff, franchise and headquarters accounts sign in here.',
    );
    await userEvent.click(sso);
    expect(session.signIn).toHaveBeenCalledWith('staff', { returnTo: '/' });
  });

  it('says plainly when sign-in is not set up', async () => {
    setup('/login', null);
    expect(await screen.findByText('Sign-in is not available right now.')).toBeInTheDocument();
  });

  it('finishes the sign-in, loads GET /v1/me and opens the page the person wanted', async () => {
    vi.spyOn(mockApi, 'me').mockResolvedValue({
      personId: 'p-student',
      displayName: 'Example Student',
      memberships: [],
      access: [
        {
          tenantId: 't-hq',
          appliesTo: 'tenant',
          object: null,
          permissions: ['sis.record.read_own'],
        },
      ],
    });
    const session = fakeSession();
    setup('/applicant/auth/callback', session);
    expect(await screen.findByRole('heading', { name: 'Grades' })).toBeInTheDocument();
    expect(session.completeSignIn).toHaveBeenCalledTimes(1);
  });

  it('forgets the tokens and says so when GET /v1/me is not the contract', async () => {
    vi.spyOn(mockApi, 'me').mockResolvedValue({ unexpected: true });
    const session = fakeSession();
    setup('/applicant/auth/callback', session);
    expect(
      await screen.findByRole('heading', { name: 'We could not sign you in' }),
    ).toBeInTheDocument();
    expect(session.forget).toHaveBeenCalled();
  });

  it('forgets the tokens when GET /v1/me fails', async () => {
    vi.spyOn(mockApi, 'me').mockRejectedValue(new Error('server error'));
    const session = fakeSession();
    setup('/applicant/auth/callback', session);
    expect(
      await screen.findByRole('heading', { name: 'We could not sign you in' }),
    ).toBeInTheDocument();
    expect(session.forget).toHaveBeenCalled();
  });

  it('shows a plain, accessible "not found" page', async () => {
    const { container } = setup('/nowhere', null);
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(await violations(container)).toEqual([]);
  });
});
