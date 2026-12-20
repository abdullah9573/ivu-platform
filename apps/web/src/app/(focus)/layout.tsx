import type { ReactNode } from 'react';
import { RequireAccess } from '@/features/auth/RequireAccess';
import { FocusLayout } from '@/layouts/FocusLayout';

/** Frame of the pages under /. */
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <RequireAccess portal="student">
      <FocusLayout>{children}</FocusLayout>
    </RequireAccess>
  );
}
