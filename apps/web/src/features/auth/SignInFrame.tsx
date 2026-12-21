'use client';

import { useId, type ReactNode } from 'react';
import { Icon } from '@/design-system';

/** The three promises on the navy panel, word for word from the Design (sign-in, page 14). */
const PROMISES = [
  'See what to do next as soon as you sign in',
  'Ask your AI tutor anything, day or night',
  'Every important grade checked by a real academic',
];

/** The languages the pilot offers. More come with localization in Phase 3 (SRS section 27). */
const LANGUAGES = [{ value: 'en', label: 'English' }];

/** Props of SignInFrame. */
export interface SignInFrameProps {
  children: ReactNode;
  /** The calm line on the navy half; the sign-in line when left out. */
  panelLine?: string;
  /** The promises under it; the sign-in promises when left out. */
  promises?: readonly string[];
  /** The navy half's accessible name. */
  panelLabel?: string;
}

/**
 * The frame of the sign-in pages ("2. Public site and sign-in.pdf", page 14): a white half with
 * the wordmark, the Language choice, the page and the help links, and a navy half with one calm
 * line and three promises. On a phone the navy half is hidden, so the form comes first.
 */
export function SignInFrame({
  children,
  panelLine = 'Your classes, your tutor and your records, in one calm place.',
  promises = PROMISES,
  panelLabel = 'Why sign in',
}: SignInFrameProps) {
  const languageId = useId();
  return (
    <div className="sign-in">
      <div className="sign-in-side">
        <header className="sign-in-top">
          <a className="sign-in-wordmark" href="/">
            Imperial Virtual University
          </a>
          <div className="sign-in-language">
            <label htmlFor={languageId}>Language</label>
            <select id={languageId} className="ivu-input" defaultValue="en">
              {LANGUAGES.map((l) => (
                <option key={l.value} value={l.value}>
                  {l.label}
                </option>
              ))}
            </select>
          </div>
        </header>
        <main id="main" className="sign-in-main">
          {children}
        </main>
        <footer className="sign-in-footer">
          <nav aria-label="Help with signing in">
            <a href="/help">Help signing in</a>
            <a href="/policies">Accessibility</a>
            <a href="/policies">Privacy</a>
          </nav>
        </footer>
      </div>
      <aside className="sign-in-panel" aria-label={panelLabel}>
        <p className="sign-in-panel-line">{panelLine}</p>
        <ul>
          {promises.map((p) => (
            <li key={p}>
              <span className="sign-in-tick">
                <Icon name="check" size={14} />
              </span>
              {p}
            </li>
          ))}
        </ul>
      </aside>
    </div>
  );
}

/** The "or" line between the two ways to sign in. */
export function OrDivider() {
  return (
    <div className="sign-in-or" role="separator" aria-label="or">
      <span aria-hidden="true">or</span>
    </div>
  );
}

/** A building, for "Sign in with my organisation", drawn on the icon grid. */
export const BUILDING_ICON = 'M5 21V4h10v17M15 9h4v12M3 21h18M8 8h4M8 12h4M8 16h4';

/** The note under the sign-in buttons, word for word from the Design. */
export const SECOND_CHECK_NOTE =
  'Staff accounts ask for a second check, such as a code from your phone. This keeps student records safe.';
