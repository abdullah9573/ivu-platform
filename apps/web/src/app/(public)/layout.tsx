import type { ReactNode } from 'react';
import { PublicLayout } from '@/layouts/PublicLayout';

/** Frame of the pages under /. */
export default function Layout({ children }: { children: ReactNode }) {
  return <PublicLayout>{children}</PublicLayout>;
}
