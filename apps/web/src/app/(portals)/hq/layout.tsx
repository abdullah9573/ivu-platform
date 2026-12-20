import type { ReactNode } from 'react';
import { RequireAccess } from '@/features/auth/RequireAccess';
import { AppShell } from '@/layouts/AppShell';

/** Frame of the pages under /hq. */
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <RequireAccess portal="hq">
      <AppShell>{children}</AppShell>
    </RequireAccess>
  );
}
