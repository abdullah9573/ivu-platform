'use client';

import type { ReactNode } from 'react';
import { TextSizeControl } from '@/design-system';
import { useAuth } from '@/features/auth/AuthContext';
import { useLocation } from '@/lib/router';

/**
 * Frame of the signed-in applicant pages, after the owner's design ("2. Public site and sign-in",
 * pages 17 and 18): the wordmark with "Applicant", and on the right the person's name and the way
 * back to their applications. The Text size control stays on every page (Design README, Layout).
 */
export function ApplicantLayout({ children }: { children: ReactNode }) {
  const { user, signOut } = useAuth();
  const { pathname } = useLocation();
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="applicant-header">
        <div className="applicant-brand">
          <a href="/">Imperial Virtual University</a>
          <span className="applicant-role">Applicant</span>
        </div>
        <nav className="applicant-tools" aria-label="Your account">
          {user?.displayName ? <span className="applicant-name">{user.displayName}</span> : null}
          <a
            href="/application-status"
            aria-current={pathname === '/application-status' ? 'page' : undefined}
          >
            My applications
          </a>
          <TextSizeControl />
          {user ? (
            <button type="button" className="ivu-text-btn" onClick={signOut}>
              Sign out
            </button>
          ) : null}
        </nav>
      </header>
      <main id="main" className="applicant-main">
        {children}
      </main>
      <footer className="applicant-footer">
        <a href="/help">Help</a>
        <a href="/policies">Privacy and policies</a>
        <a href="/programmes">Programmes</a>
      </footer>
    </>
  );
}
