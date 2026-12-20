import { render, screen } from '@testing-library/react';
import { signInAs } from '@/test-utils/session';
import { AuthProvider, useAuth } from './AuthContext';

// A production build has no mock data and must not trust a session planted in the browser.
vi.mock('@/lib/mode', () => ({ USE_MOCKS: false }));

function Who() {
  const { user, ready } = useAuth();
  if (!ready) return null;
  return <p>{user ? user.displayName : 'Signed out'}</p>;
}

it('SEC-01: ignores a stored preview session when mocks are off', async () => {
  signInAs('hq');
  render(
    <AuthProvider>
      <Who />
    </AuthProvider>,
  );
  expect(await screen.findByText('Signed out')).toBeInTheDocument();
});
