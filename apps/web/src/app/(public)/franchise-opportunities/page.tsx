import type { Metadata } from 'next';
import { FranchisePage } from '@/features/public/PublicPages';

/** Title, description and canonical address of the franchise opportunities page. */
export const metadata: Metadata = {
  title: 'Run IVU in your country',
  description:
    'How education groups can apply to support IVU students online or at a centre, and what the review involves.',
  alternates: { canonical: '/franchise-opportunities' },
};

/** Route /franchise-opportunities. */
export default function Page() {
  return <FranchisePage />;
}
