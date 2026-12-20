import type { ReactNode } from 'react';
import { RequireAccess } from '@/features/auth/RequireAccess';
import { AppShell } from '@/layouts/AppShell';

/** Frame of the pages under /staff. */
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <RequireAccess portal="staff">
      <AppShell>{children}</AppShell>
    </RequireAccess>
  );
}
