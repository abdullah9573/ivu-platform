import type { ReactNode } from 'react';
import { RequireAccess } from '@/features/auth/RequireAccess';
import { AppShell } from '@/layouts/AppShell';

/** Frame of the pages under /app. */
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <RequireAccess portal="student">
      <AppShell>{children}</AppShell>
    </RequireAccess>
  );
}
