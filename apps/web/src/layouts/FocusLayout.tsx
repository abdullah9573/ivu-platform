'use client';

import type { ReactNode } from 'react';

/** Live class and exam room: no side menu, one clear way out (README: focus mode). */
export function FocusLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <main id="main" className="focus-main">
        {children}
      </main>
    </>
  );
}
