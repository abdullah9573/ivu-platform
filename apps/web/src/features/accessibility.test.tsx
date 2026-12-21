import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { ToastProvider } from '@/design-system';
import { AuthProvider } from '@/features/auth/AuthContext';
import { LoginPage } from '@/features/auth/LoginPage';
import { ResourcePage } from '@/features/portals/ResourcePage';
import { PAGES } from '@/features/portals/resources';
import { ApplicationStatusPage } from '@/features/public/ApplicationStatusPage';
import { OfferPage } from '@/features/public/OfferPage';
import { ResetPasswordPage, VerifyPage } from '@/features/public/PublicPages';
import { ProfilePage } from '@/features/student/ProfilePage';
import { violations } from '@/test-utils/axe';
import { TestRouter } from '@/test-utils/test-router';

function renderPage(path: string, pattern: string, element: ReactNode) {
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
    [
      'application status',
      '/application-status',
      '/application-status',
      <ApplicationStatusPage key="d" />,
      'Follow your application',
    ],
    ['offer reply', '/offer/APP-3F9A2C', '/offer/:ref', <OfferPage key="e" />, 'Your offer'],
    ['profile', '/app/profile', '/app/profile', <ProfilePage key="f" />, 'Your profile'],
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
