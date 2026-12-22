import type { Metadata } from 'next';
import { NewsPage } from '@/features/public/PublicPages';

/** Title, description and canonical address of the news page. */
export const metadata: Metadata = {
  title: 'News',
  description: 'Announcements from Imperial Virtual University.',
  alternates: { canonical: '/news' },
};

/** Route /news. */
export default function Page() {
  return <NewsPage />;
}
