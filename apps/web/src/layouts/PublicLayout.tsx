'use client';

import type { ReactNode } from 'react';
import { useLocation } from '@/lib/router';
import { Button, TextSizeControl } from '@/design-system';
import { useAuth } from '@/features/auth/AuthContext';
import { homeFor } from '@/features/auth/portals';
import { LaterPhaseGate } from '@/features/later-phase/LaterPhaseGate';

const LINKS = [
  { to: '/programmes', label: 'Programmes' },
  { to: '/verify', label: 'Check a certificate' },
  // Help on every page's top bar (Design README, Layout), here as on the portals' top bar.
  { to: '/help', label: 'Help' },
];

/** Header and footer of the public site. */
export function PublicLayout({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const { user } = useAuth();
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="public-header">
        <a className="app-brand" style={{ margin: 0 }} href="/">
          Imperial Virtual University
        </a>
        <nav className="public-nav" aria-label="Main">
          {LINKS.map((l) => (
            <a key={l.to} href={l.to} aria-current={pathname.startsWith(l.to) ? 'page' : undefined}>
              {l.label}
            </a>
          ))}
          <TextSizeControl />
          {/* Secondary, so the header never competes with the page's one primary button
              (Design principle 1). */}
          {user ? (
            <Button href={homeFor(user)}>Go to my portal</Button>
          ) : (
            <Button href="/login">Sign in</Button>
          )}
        </nav>
      </header>
      <main id="main" className="public-main wide">
        <LaterPhaseGate pathname={pathname}>{children}</LaterPhaseGate>
      </main>
      <footer className="public-footer">
        <div className="footer-grid">
          <div>
            <strong className="app-brand" style={{ margin: 0 }}>
              Imperial Virtual University
            </strong>
            <p className="muted">Simple enough for anyone. Serious enough for a university.</p>
          </div>
          <div>
            <h2>Study</h2>
            <ul>
              <li>
                <a href="/programmes">Programmes</a>
              </li>
              <li>
                <a href="/verify">Check a certificate</a>
              </li>
              <li>
                <a href="/application-status">Follow your application</a>
              </li>
              <li>
                <a href="/centres">Learning centres</a>
              </li>
              <li>
                <a href="/login">Sign in</a>
              </li>
            </ul>
          </div>
          <div>
            <h2>Help</h2>
            <ul>
              <li>
                <a href="/help">Get help</a>
              </li>
              <li>
                <a href="/programmes">How applying works</a>
              </li>
              <li>
                <a href="/news">News</a>
              </li>
              <li>
                <a href="/policies">Policies</a>
              </li>
              <li>
                <a href="/franchise-opportunities">Run IVU in your country</a>
              </li>
            </ul>
          </div>
        </div>
        <p className="footer-small">
          Ask about the awarding body and any limits on recognition before you pay. We do not claim
          recognition that has not been confirmed.
        </p>
      </footer>
    </>
  );
}
