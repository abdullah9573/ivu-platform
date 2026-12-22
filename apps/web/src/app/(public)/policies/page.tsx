import type { Metadata } from 'next';
import { PoliciesPage } from '@/features/public/PublicPages';

/** Title, description and canonical address of the policies page. */
export const metadata: Metadata = {
  title: 'Policies',
  description:
    'The rules that apply to applicants and students at Imperial Virtual University: admissions, fees and refunds, appeals, privacy and more.',
  alternates: { canonical: '/policies' },
};

/** Route /policies. */
export default function Page() {
  return <PoliciesPage />;
}
