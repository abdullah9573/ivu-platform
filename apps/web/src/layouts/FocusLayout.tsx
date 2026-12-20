'use client';

import type { ReactNode } from 'react';
import { LaterPhaseGate } from '@/features/later-phase/LaterPhaseGate';
import { useLocation } from '@/lib/router';

/** Live class and exam room: no side menu, one clear way out (README: focus mode). */
export function FocusLayout({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <main id="main" className="focus-main">
        <LaterPhaseGate pathname={pathname}>{children}</LaterPhaseGate>
      </main>
    </>
  );
}
