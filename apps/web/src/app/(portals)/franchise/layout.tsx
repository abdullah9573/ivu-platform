import type { ReactNode } from 'react';
import { RequireAccess } from '@/features/auth/RequireAccess';
import { AppShell } from '@/layouts/AppShell';

/** Frame of the pages under /franchise. */
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <RequireAccess portal="franchise">
      <AppShell>{children}</AppShell>
    </RequireAccess>
  );
}
