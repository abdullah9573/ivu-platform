import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { ToastProvider } from '@/design-system';
import { AuthProvider } from '@/features/auth/AuthContext';
import { LoginPage } from '@/features/auth/LoginPage';
import { ResourcePage } from '@/features/portals/ResourcePage';
import { PAGES } from '@/features/portals/resources';
import { ResetPasswordPage, VerifyPage } from '@/features/public/PublicPages';
import { ProfilePage } from '@/features/student/ProfilePage';
import { violations } from '@/test-utils/axe';
import { signInAs } from '@/test-utils/session';
import { TestRouter } from '@/test-utils/test-router';

function renderPage(path: string, pattern: string, element: ReactNode) {
  // A student page reads the signed-in student's own record.
  if (path.startsWith('/app/')) signInAs('student', { personId: 'p-student' });
  return render(
    <AuthProvider>
      <ToastProvider>
        <QueryClientProvider client={new QueryClient()}>
          <TestRouter initial={path} routes={[{ pattern, element }]} />
        </QueryClientProvider>
      </ToastProvider>
    </AuthProvider>,
  );
}

// The signed-in applicant journey has its own axe checks in features/applicant/applicant.test.tsx.
describe('accessibility (WCAG 2.2 AA, automated part)', () => {
  const pages: [string, string, string, ReactNode, string][] = [
    ['sign in', '/login', '/login', <LoginPage key="a" />, 'Welcome back'],
    [
      'reset password',
      '/reset-password',
      '/reset-password',
      <ResetPasswordPage key="b" />,
      'Reset your password',
    ],
    ['certificate check', '/verify', '/verify', <VerifyPage key="c" />, 'Check a certificate'],
    ['profile', '/app/profile', '/app/profile', <ProfilePage key="f" />, 'Example Student'],
  ];
  it.each(pages)('%s has no automated violations', async (_n, path, pattern, element, heading) => {
    const { container } = renderPage(path, pattern, element);
    await screen.findByRole('heading', { name: heading });
    expect(await violations(container)).toEqual([]);
  });

  it.each(Object.entries(PAGES))('%s list has no automated violations', async (path, spec) => {
    const { container } = renderPage(path, path, <ResourcePage spec={spec} />);
    await screen.findByRole('heading', { name: spec.title });
    await screen.findByRole('table').catch(() => undefined);
    expect(await violations(container)).toEqual([]);
  });
});

describe('the accessibility check itself', () => {
  it('does catch a known problem', async () => {
    const { container } = render(<img src="/x.png" />);
    expect((await violations(container)).join()).toContain('image-alt');
  });
});
