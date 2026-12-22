import type { Metadata } from 'next';
import { ProgrammesPage } from '@/features/public/catalog/ProgrammesPage';

/** Title, description and canonical address of the catalogue. */
export const metadata: Metadata = {
  title: 'Programmes',
  description:
    'Degrees and short courses taught live online by AI professors, with fees, length, start dates and deadlines shown up front.',
  alternates: { canonical: '/programmes' },
};

/** Route /programmes. */
export default function Page() {
  return <ProgrammesPage />;
}
