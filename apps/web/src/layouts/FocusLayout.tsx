'use client';

import type { ReactNode } from 'react';
import { TextSizeControl } from '@/design-system';
import { LaterPhaseGate } from '@/features/later-phase/LaterPhaseGate';
import { useLocation } from '@/lib/router';

/**
 * Live class and exam room (Design README, Layout: focus mode). No side menu and no bottom bar;
 * each page puts its one clear way out in its own header ("Leave class", "Finish exam"). The
 * Text size control stays, because it belongs on every page (principle 6). The name is plain text,
 * not a link, so nobody leaves a class or an exam by accident.
 */
export function FocusLayout({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="focus-bar">
        <span className="app-brand">Imperial Virtual University</span>
        <TextSizeControl />
      </header>
      <main id="main" className="focus-main">
        <LaterPhaseGate pathname={pathname}>{children}</LaterPhaseGate>
      </main>
    </>
  );
}
