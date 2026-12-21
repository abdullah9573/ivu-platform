import type { ReactNode } from 'react';
import { ApplicantLayout } from '@/layouts/ApplicantLayout';

/** Frame of the signed-in applicant pages (task 40). */
export default function Layout({ children }: { children: ReactNode }) {
  return <ApplicantLayout>{children}</ApplicantLayout>;
}
