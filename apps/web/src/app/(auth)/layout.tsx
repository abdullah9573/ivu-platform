import type { ReactNode } from 'react';

/**
 * Frame of the sign-in pages, outside every portal guard and without the public site's header:
 * each page draws the split sign-in frame of the Design itself (features/auth/SignInFrame.tsx).
 */
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      {children}
    </>
  );
}
