'use client';

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useLocation } from '@/lib/router';
import { Button } from '@/design-system';
import { useAuth } from '@/features/auth/AuthContext';
import { homeFor } from '@/features/auth/portals';
import { LaterPhaseGate } from '@/features/later-phase/LaterPhaseGate';
import { TextSizeMenu } from './TextSizeMenu';

const LINKS = [
  { to: '/programmes', label: 'Programmes' },
  { to: '/centres', label: 'Learning centres' },
  { to: '/verify', label: 'Check a certificate' },
  // Help on every page's top bar (Design README, Layout), here as on the portals' top bar.
  { to: '/help', label: 'Help' },
];

/**
 * The IVU mark: the three letters in a square. Decorative, so it is hidden from screen readers;
 * the link's name is the university's full name beside it.
 */
function BrandMark() {
  return (
    <span className="pub-mark" aria-hidden="true">
      IVU
    </span>
  );
}

/**
 * Header and footer of the public site. The `pub` class applies the public site's own palette
 * and type (owner decision 2026-12-21: public pages are not bound by the Design folder's visual
 * style; the portals keep it). Tokens: `src/styles/public-site.css`.
 */
export function PublicLayout({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const { user } = useAuth();
  const menuId = useId();
  const menuButton = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);

  // The header gains a soft shadow once the page scrolls (CSS `[data-scrolled]`).
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 8);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  // Phone menu (a disclosure): opening moves focus to its first link.
  useEffect(() => {
    if (open) menu.current?.querySelector<HTMLElement>('a, button')?.focus();
  }, [open]);

  // Escape closes the menu and gives focus back to its button.
  function onMenuKey(e: KeyboardEvent) {
    if (e.key === 'Escape' && open) {
      setOpen(false);
      menuButton.current?.focus();
    }
  }

  return (
    <div className="pub">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header
        className="public-header"
        data-scrolled={scrolled ? 'true' : 'false'}
        onKeyDown={onMenuKey}
      >
        <a className="pub-brand" href="/">
          <BrandMark />
          <span>Imperial Virtual University</span>
        </a>
        {/* On a phone the links and the Text size button fold into this menu, so the page's
            headline shows first. On wider screens the button is hidden and the menu is a row. */}
        <button
          ref={menuButton}
          type="button"
          className="pub-menu-button"
          aria-expanded={open}
          aria-controls={menuId}
          onClick={() => setOpen((o) => !o)}
        >
          <span className="pub-menu-icon" aria-hidden="true" data-open={open ? 'true' : 'false'}>
            <span />
            <span />
          </span>
          Menu
        </button>
        <div id={menuId} ref={menu} className="pub-menu" data-open={open ? 'true' : 'false'}>
          <nav className="public-nav" aria-label="Main">
            {LINKS.map((l) => (
              <a
                key={l.to}
                href={l.to}
                aria-current={pathname.startsWith(l.to) ? 'page' : undefined}
              >
                {l.label}
              </a>
            ))}
          </nav>
          <TextSizeMenu />
          {/* Secondary, so the header never competes with the page's one primary button
              (Design principle 1). */}
          {user ? (
            <Button href={homeFor(user)}>Go to my portal</Button>
          ) : (
            <Button href="/login">Sign in</Button>
          )}
        </div>
      </header>
      <main id="main" className="public-main wide">
        <LaterPhaseGate pathname={pathname}>{children}</LaterPhaseGate>
      </main>
      <footer className="public-footer">
        <div className="footer-grid">
          <div>
            <strong className="pub-brand">
              <BrandMark />
              <span>Imperial Virtual University</span>
            </strong>
            <p className="footer-tag">
              AI professors teach. Real academics oversee results and decide awards.
            </p>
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
          Read who awards a programme, and any limits on its recognition, on its page before you
          pay. We do not claim recognition that has not been confirmed.
        </p>
      </footer>
    </div>
  );
}
